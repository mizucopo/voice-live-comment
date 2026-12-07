use crate::{Desktop, lock, settings::Settings, worker};
use semver::Version;
use serde::Serialize;
use serde_json::Value;
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{AppHandle, Builder, Manager, State, WebviewWindow, Wry};
#[cfg(not(target_os = "macos"))]
use tauri_plugin_updater::Error;
use tauri_plugin_updater::{Config, Update, UpdaterExt};

const UNAVAILABLE: &str = "このバージョンのアップデートは利用できません。";
const BUSY: &str = "配信への接続や音声認識、送信、ログインが終了してから更新してください。";
const DOWNLOAD_FAILED: &str =
    "アップデートを取得または検証できませんでした。現在のバージョンを引き続き使用できます。";
const INSTALL_FAILED: &str = "アップデートを適用できませんでした。";
const SAVE_FAILED: &str = "スキップするバージョンを保存できませんでした。";
const CHECK_TIMEOUT: Duration = Duration::from_secs(5);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Default)]
pub struct AppUpdate {
    state: Arc<Mutex<CheckState>>,
}

#[derive(Default)]
struct CheckState {
    checked: bool,
    available: Option<Update>,
}

impl CheckState {
    fn for_version(&self, version: &str) -> Result<&Update, String> {
        self.available
            .as_ref()
            .filter(|update| update.version == version)
            .ok_or_else(|| UNAVAILABLE.into())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AvailableUpdate {
    current_version: String,
    version: String,
    macos_launch_approval: bool,
}

fn has_signed_endpoint(config: Option<&Value>) -> bool {
    config
        .and_then(|value| serde_json::from_value::<Config>(value.clone()).ok())
        .is_some_and(|config| {
            !config.pubkey.trim().is_empty()
                && !config.endpoints.is_empty()
                && config.endpoints.iter().all(|url| url.scheme() == "https")
                && config.require_signed_version
                && !config.dangerous_insecure_transport_protocol
                && !config.dangerous_accept_invalid_certs
                && !config.dangerous_accept_invalid_hostnames
        })
}

fn supports_updates(config: &tauri::Config) -> bool {
    // The release workflow supplies an endpoint only to updater-enabled distributions.
    cfg!(any(
        all(target_os = "windows", target_arch = "x86_64"),
        all(target_os = "macos", target_arch = "aarch64")
    )) && !tauri::is_dev()
        && has_signed_endpoint(config.plugins.0.get("updater"))
}

pub fn with_updater(builder: Builder<Wry>, config: &tauri::Config) -> Builder<Wry> {
    if !supports_updates(config) {
        return builder;
    }
    // A second process must not update an installation that is in use by the first.
    builder
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_updater::Builder::new().build())
}

fn skip_path(app: &AppHandle) -> tauri::Result<PathBuf> {
    Ok(app
        .path()
        .app_local_data_dir()?
        .join("skipped-update-version"))
}

fn was_skipped(path: &Path, version: &str) -> bool {
    fs::read_to_string(path).is_ok_and(|saved| saved == version)
}

fn is_new_stable_version(current: &Version, offered: &Version) -> bool {
    offered.pre.is_empty() && offered.cmp_precedence(current).is_gt()
}

fn save_skipped_version(path: &Path, version: &str) -> Result<(), String> {
    let parent = path.parent().ok_or(SAVE_FAILED)?;
    fs::create_dir_all(parent).map_err(|_| SAVE_FAILED)?;
    let mut staged = tempfile::NamedTempFile::new_in(parent).map_err(|_| SAVE_FAILED)?;
    staged
        .write_all(version.as_bytes())
        .map_err(|_| SAVE_FAILED)?;
    staged.persist(path).map_err(|_| SAVE_FAILED)?;
    Ok(())
}

#[tauri::command]
pub async fn check_app_update(
    window: WebviewWindow,
    updater: State<'_, AppUpdate>,
) -> Result<Option<AvailableUpdate>, String> {
    Ok(available_update(window, updater.inner()).await)
}

async fn available_update(window: WebviewWindow, updater: &AppUpdate) -> Option<AvailableUpdate> {
    let app = window.app_handle();
    if window.label() != "main" || !supports_updates(app.config()) {
        return None;
    }
    {
        let mut state = updater.state.lock().ok()?;
        if std::mem::replace(&mut state.checked, true) {
            return None;
        }
    }

    let desktop = Arc::clone(app.state::<Arc<Desktop>>().inner());
    let update = app
        .updater_builder()
        .timeout(CHECK_TIMEOUT)
        .configure_client(|client| client.https_only(true))
        .version_comparator(|current, remote| is_new_stable_version(&current, &remote.version))
        // The default Windows callback hides the window before installer launch, which can fail.
        .on_before_exit(move || {
            if let Ok(mut browser) = desktop.browser.lock() {
                browser.disconnect();
            }
        })
        .build()
        .ok()?
        .check()
        .await
        .ok()??;
    if update.download_url.scheme() != "https" {
        return None;
    }

    let path = skip_path(app).ok()?;
    let version = update.version.clone();
    if worker(move || Ok(was_skipped(&path, &version)))
        .await
        .ok()?
    {
        return None;
    }

    let available = AvailableUpdate {
        current_version: update.current_version.clone(),
        version: update.version.clone(),
        macos_launch_approval: cfg!(target_os = "macos"),
    };
    updater.state.lock().ok()?.available = Some(update);
    Some(available)
}

#[tauri::command]
pub async fn skip_app_update(
    window: WebviewWindow,
    updater: State<'_, AppUpdate>,
    desktop: State<'_, Arc<Desktop>>,
    version: String,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err(UNAVAILABLE.into());
    }
    let activity = desktop.begin_activity()?;
    let path = skip_path(window.app_handle()).map_err(|_| SAVE_FAILED)?;
    let state = Arc::clone(&updater.state);
    worker(move || {
        let _activity = activity;
        let mut state = lock(&state)?;
        state.for_version(&version)?;
        save_skipped_version(&path, &version)?;
        state.available = None;
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn install_app_update(
    window: WebviewWindow,
    updater: State<'_, AppUpdate>,
    desktop: State<'_, Arc<Desktop>>,
    settings: State<'_, Arc<Settings>>,
    version: String,
) -> Result<bool, String> {
    if window.label() != "main" {
        return Err(UNAVAILABLE.into());
    }
    let activity = Arc::clone(&desktop.update_activity)
        .try_write_owned()
        .map_err(|_| BUSY)?;
    let mut update = lock(&updater.state)?.for_version(&version)?.clone();
    let desktop = Arc::clone(desktop.inner());
    let settings = Arc::clone(settings.inner());
    worker({
        let desktop = Arc::clone(&desktop);
        let settings = Arc::clone(&settings);
        move || ready_to_restart(&desktop, &settings)
    })
    .await?;

    update.timeout = Some(DOWNLOAD_TIMEOUT);
    let bytes = update
        .download(|_, _| {}, || {})
        .await
        .map_err(|_| DOWNLOAD_FAILED)?;

    let app = window.app_handle().clone();
    #[cfg(target_os = "macos")]
    let update_state = Arc::clone(&updater.state);
    worker(move || {
        let _activity = activity;
        ready_to_restart(&desktop, &settings)?;
        #[cfg(target_os = "macos")]
        {
            let bundle = crate::macos_app_update::install(&app, &update, &bytes)
                .map_err(|error| format!("{INSTALL_FAILED} {error}"))?;
            if let Ok(mut state) = update_state.lock() {
                state.available = None;
            }
            if crate::macos_app_update::schedule_relaunch(&bundle).is_err() {
                return Ok(false);
            }
            app.exit(0);
            Ok(true)
        }
        #[cfg(not(target_os = "macos"))]
        {
            update.install(bytes).map_err(|error| match error {
                Error::PreviousAppNotRestored(path) => {
                    format!(
                        "{INSTALL_FAILED} 更新前のアプリの保存先は {} です。",
                        path.display()
                    )
                }
                _ => INSTALL_FAILED.into(),
            })?;
            app.restart()
        }
    })
    .await
}

fn ready_to_restart(desktop: &Desktop, settings: &Settings) -> Result<(), String> {
    if settings.recognition_active()? || !lock(&desktop.browser)?.ready_for_restart()? {
        return Err(BUSY.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn updater_requires_a_bundle_with_signed_version_and_tls() {
        let mut config =
            json!({"pubkey": "fixture-key", "endpoints": [], "requireSignedVersion": true});
        assert!(!has_signed_endpoint(None));
        assert!(!has_signed_endpoint(Some(&config)));
        config["endpoints"] = json!(["https://example.com/latest.json"]);
        assert!(has_signed_endpoint(Some(&config)));
        config["endpoints"] = json!(["http://example.com/latest.json"]);
        assert!(!has_signed_endpoint(Some(&config)));
        config["endpoints"] = json!(["https://example.com/latest.json"]);
        config["requireSignedVersion"] = json!(false);
        assert!(!has_signed_endpoint(Some(&config)));
        config["requireSignedVersion"] = json!(true);
        config["dangerousAcceptInvalidCerts"] = json!(true);
        assert!(!has_signed_endpoint(Some(&config)));
    }

    #[test]
    fn advertises_only_strictly_newer_stable_versions() {
        let current = Version::parse("3.13.1").unwrap();
        for unchanged in ["3.13.0", "3.13.1", "3.13.1+rebuild", "3.14.0-rc.1"] {
            assert!(!is_new_stable_version(
                &current,
                &Version::parse(unchanged).unwrap()
            ));
        }
        assert!(is_new_stable_version(&current, &Version::new(3, 14, 0)));
    }

    #[test]
    fn skipping_persists_only_the_selected_version_in_app_data() {
        let data = tempfile::tempdir().unwrap();
        let preferences = data.path().join("preferences.json");
        fs::write(&preferences, b"{}").unwrap();
        let path = data.path().join("skipped-update-version");

        assert!(!was_skipped(&path, "3.14.0"));
        save_skipped_version(&path, "3.14.0").unwrap();
        assert!(was_skipped(&path, "3.14.0"));
        assert!(!was_skipped(&path, "3.15.0"));
        save_skipped_version(&path, "3.15.0").unwrap();
        assert!(!was_skipped(&path, "3.14.0"));
        assert!(was_skipped(&path, "3.15.0"));
        assert_eq!(fs::read(&preferences).unwrap(), b"{}");
    }

    #[test]
    fn update_and_live_operations_cannot_take_the_gate_at_the_same_time() {
        let desktop = Desktop::default();
        let sending = desktop.begin_activity().unwrap();
        let connecting = desktop.begin_activity().unwrap();
        assert!(desktop.update_activity.try_write().is_err());
        drop(sending);
        assert!(desktop.update_activity.try_write().is_err());
        drop(connecting);

        let applying = desktop.update_activity.try_write().unwrap();
        assert!(desktop.begin_activity().is_err());
        drop(applying);
        assert!(desktop.begin_activity().is_ok());
    }
}
