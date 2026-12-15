use crate::{Desktop, lock, settings::Settings, update_policy::UpdateOffer, worker};
use semver::Version;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{AppHandle, Builder, Manager, State, WebviewWindow, Wry};
use tauri_plugin_http::reqwest::Client;
use tauri_plugin_updater::{Config, Error, Update, UpdaterExt};

const RELEASES: &str = "https://github.com/mizucopo/voice-live-comment/releases";
const UNAVAILABLE: &str = "このバージョンのアップデートは利用できません。";
const BUSY: &str = "配信への接続や音声認識、送信、ログインが終了してから更新してください。";
const DOWNLOAD_FAILED: &str =
    "アップデートを取得または検証できませんでした。現在のバージョンを引き続き使用できます。";
#[cfg(any(target_os = "macos", target_os = "linux"))]
const INSTALL_FAILED: &str = "アップデートを適用できませんでした。";
const CHECK_TIMEOUT: Duration = Duration::from_secs(5);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Default)]
pub struct AppUpdate {
    state: Arc<Mutex<CheckState>>,
}

#[derive(Default)]
struct CheckState {
    checked: bool,
    available: Option<PendingUpdate>,
}

enum Candidate {
    ReleasePage(String),
    Install(Box<Update>),
}

struct PendingUpdate {
    offer: UpdateOffer,
    installer: Option<Box<Update>>,
}

impl CheckState {
    fn offer(
        &mut self,
        current: &Version,
        candidate: Candidate,
        select: impl FnOnce(&str) -> Option<UpdateOffer>,
    ) -> Option<AvailableUpdate> {
        let (offer, installer) = match candidate {
            Candidate::ReleasePage(version) => (select(&version)?, None),
            Candidate::Install(update) => (select(&update.version)?, Some(update)),
        };
        let available = AvailableUpdate {
            current_version: current.to_string(),
            version: offer.version().to_owned(),
            macos_launch_approval: cfg!(target_os = "macos") && installer.is_some(),
            action: if installer.is_some() {
                UpdateAction::Install
            } else {
                UpdateAction::OpenReleasePage
            },
        };
        self.available = Some(PendingUpdate { offer, installer });
        Some(available)
    }

    fn for_version(&self, version: &str) -> Result<&PendingUpdate, String> {
        self.available
            .as_ref()
            .filter(|pending| pending.offer.version() == version)
            .ok_or_else(|| UNAVAILABLE.into())
    }

    fn skip(&mut self, version: &str) -> Result<(), String> {
        let pending = self.available.as_ref().ok_or(UNAVAILABLE)?;
        pending.offer.skip(version)?;
        self.available = None;
        Ok(())
    }

    #[cfg(any(windows, test))]
    fn release_url(&self, version: &str) -> Result<String, String> {
        let pending = self.for_version(version)?;
        if pending.installer.is_some() {
            return Err(UNAVAILABLE.into());
        }
        Ok(format!("{RELEASES}/tag/{}", pending.offer.version()))
    }

    fn installer(&self, version: &str) -> Result<Update, String> {
        self.for_version(version)?
            .installer
            .as_deref()
            .cloned()
            .ok_or_else(|| UNAVAILABLE.into())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
enum UpdateAction {
    OpenReleasePage,
    Install,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AvailableUpdate {
    current_version: String,
    version: String,
    action: UpdateAction,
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

fn supports_installation(config: &tauri::Config) -> bool {
    // The release workflow supplies an endpoint only to updater-enabled distributions.
    cfg!(any(
        all(target_os = "linux", target_arch = "x86_64"),
        all(target_os = "macos", target_arch = "aarch64")
    )) && !tauri::is_dev()
        && has_signed_endpoint(config.plugins.0.get("updater"))
}

pub fn with_updater(builder: Builder<Wry>, config: &tauri::Config) -> Builder<Wry> {
    if !supports_installation(config) {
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

#[tauri::command]
pub async fn check_app_update(
    window: WebviewWindow,
    updater: State<'_, AppUpdate>,
) -> Result<Option<AvailableUpdate>, String> {
    Ok(available_update(window, updater.inner()).await)
}

async fn available_update(window: WebviewWindow, updater: &AppUpdate) -> Option<AvailableUpdate> {
    let app = window.app_handle();
    if window.label() != "main" || tauri::is_dev() {
        return None;
    }
    {
        let mut state = updater.state.lock().ok()?;
        if std::mem::replace(&mut state.checked, true) {
            return None;
        }
    }

    let candidate = if cfg!(windows) {
        check_windows_release().await?
    } else {
        check_signed_update(app).await?
    };
    let app = app.clone();
    let state = Arc::clone(&updater.state);
    worker(move || {
        Ok(
            lock(&state)?.offer(&app.package_info().version, candidate, |version| {
                UpdateOffer::new(&app, version, None)
            }),
        )
    })
    .await
    .ok()?
}

async fn check_windows_release() -> Option<Candidate> {
    // The stable manifest has no Windows installer. Only use its version, never a remote URL.
    let bytes = Client::builder()
        .https_only(true)
        .timeout(CHECK_TIMEOUT)
        .build()
        .ok()?
        .get(format!("{RELEASES}/latest/download/latest.json"))
        .send()
        .await
        .ok()?
        .error_for_status()
        .ok()?
        .bytes()
        .await
        .ok()?;
    windows_release(&bytes)
}

fn windows_release(bytes: &[u8]) -> Option<Candidate> {
    #[derive(Deserialize)]
    struct Manifest {
        version: String,
    }
    let manifest: Manifest = serde_json::from_slice(bytes).ok()?;
    Some(Candidate::ReleasePage(manifest.version))
}

async fn check_signed_update(app: &AppHandle) -> Option<Candidate> {
    if !supports_installation(app.config()) {
        return None;
    }
    #[cfg(target_os = "linux")]
    app.env().appimage.as_ref()?;
    let update = app
        .updater_builder()
        .timeout(CHECK_TIMEOUT)
        .configure_client(|client| client.https_only(true))
        .build()
        .ok()?
        .check()
        .await
        .ok()??;
    (update.download_url.scheme() == "https").then(|| Candidate::Install(Box::new(update)))
}

#[cfg(windows)]
#[tauri::command]
pub async fn open_app_release_page(
    window: WebviewWindow,
    updater: State<'_, AppUpdate>,
    version: String,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err(UNAVAILABLE.into());
    }
    let url = lock(&updater.state)?.release_url(&version)?;
    worker(move || {
        open::that_detached(url).map_err(|_| {
            "リリースページを開けませんでした。既定のブラウザを確認してください。".into()
        })
    })
    .await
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
    let activity = desktop.update_gate.begin_work()?;
    let state = Arc::clone(&updater.state);
    worker(move || {
        let _activity = activity;
        lock(&state)?.skip(&version)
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
    let activity = desktop.update_gate.begin_update().map_err(|_| BUSY)?;
    let mut update = lock(&updater.state)?.installer(&version)?;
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
        .map_err(|error| download_error(&error))?;

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    let app = window.app_handle().clone();
    #[cfg(target_os = "macos")]
    let update_state = Arc::clone(&updater.state);
    worker(move || {
        let _activity = activity;
        ready_to_restart(&desktop, &settings)?;
        #[cfg(target_os = "macos")]
        {
            let bundle = crate::macos_app_update::install(&app, &update, &bytes)
                .map_err(|error| macos_install_error(error.as_ref()))?;
            if let Ok(mut state) = update_state.lock() {
                state.available = None;
            }
            if crate::macos_app_update::schedule_relaunch(&bundle).is_err() {
                return Ok(false);
            }
            app.exit(0);
            Ok(true)
        }
        #[cfg(target_os = "linux")]
        {
            crate::appimage::install(&app, update.raw_json, &bytes)
                .map_err(|error| format!("{INSTALL_FAILED} {error}"))?;
            app.restart()
        }
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = bytes;
            Err(UNAVAILABLE.into())
        }
    })
    .await
}

fn download_error(error: &Error) -> &'static str {
    match error {
        Error::Minisign(_) | Error::Base64(_) | Error::SignatureUtf8(_) => {
            "更新ファイルの署名を確認できませんでした。現在のバージョンを引き続き使用できます。"
        }
        Error::SignedVersionMismatch { .. } | Error::MissingSignedVersion => {
            "署名されたバージョンを確認できませんでした。現在のバージョンを引き続き使用できます。"
        }
        _ => DOWNLOAD_FAILED,
    }
}

#[cfg(target_os = "macos")]
fn macos_install_error(error: &(dyn std::error::Error + 'static)) -> String {
    if error
        .downcast_ref::<std::io::Error>()
        .is_some_and(|cause| cause.kind() == std::io::ErrorKind::ReadOnlyFilesystem)
    {
        // The staging error already explains both the Homebrew and ZIP update steps.
        return format!("{INSTALL_FAILED} {error}");
    }
    format!(
        "{INSTALL_FAILED} アプリを終了し、管理者に公式リリースの macOS 用 ZIP からの手動更新を依頼してください。 {error}"
    )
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
    use crate::update_policy::test_offer;
    use serde_json::json;
    use std::fs;

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_install_failures_keep_recovery_details_and_explain_manual_updates() {
        let failure = std::io::Error::other("backup retained at /tmp/previous.app");
        let message = macos_install_error(&failure);
        assert!(message.contains("手動更新"));
        assert!(message.contains("/tmp/previous.app"));
        let read_only = std::io::Error::new(
            std::io::ErrorKind::ReadOnlyFilesystem,
            "brew upgrade --cask voice-live-comment",
        );
        let message = macos_install_error(&read_only);
        assert!(message.contains("brew upgrade"));
        assert!(!message.contains("管理者"));
    }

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
    fn windows_opens_only_the_displayed_release_without_an_installer() {
        let current = Version::new(4, 1, 3);
        let data = tempfile::tempdir().unwrap();
        let select = |version: &str| test_offer(&current, version, data.path());
        let mut state = CheckState::default();
        for tag in [
            "4.1.3",
            "4.1.3+rebuild",
            "4.1.2",
            "4.1.4-rc.1",
            "4.1.4/../../other",
            "4.1.4?x",
        ] {
            let manifest = json!({"version": tag}).to_string();
            let candidate = windows_release(manifest.as_bytes()).unwrap();
            assert!(state.offer(&current, candidate, select).is_none());
            assert!(state.release_url(tag).is_err());
        }
        let manifest = br#"{"version":"4.1.4","url":"https://example.invalid/","platforms":{}}"#;
        let update = windows_release(manifest).unwrap();
        let offer = state.offer(&current, update, select).unwrap();
        assert_eq!(
            serde_json::to_value(offer).unwrap(),
            json!({
                "currentVersion": "4.1.3", "version": "4.1.4",
                "action": "openReleasePage", "macosLaunchApproval": false,
            })
        );
        assert!(state.installer("4.1.4").is_err());
        assert!(state.release_url("4.1.5").is_err());
        assert_eq!(
            state.release_url("4.1.4").unwrap(),
            "https://github.com/mizucopo/voice-live-comment/releases/tag/4.1.4"
        );
    }

    #[test]
    fn skipping_survives_restart_for_release_pages_and_signed_updates() {
        use tauri::test::{mock_builder, mock_context, noop_assets};

        let current = Version::new(4, 1, 3);
        let mut context = mock_context(noop_assets());
        context.package_info_mut().version = current.clone();
        context.config_mut().plugins.0.insert(
            "updater".into(),
            json!({
                "pubkey": "fixture", "requireSignedVersion": true,
                "endpoints": ["https://example.invalid/latest.json"]
            }),
        );
        let app = mock_builder()
            .plugin(tauri_plugin_updater::Builder::new().build())
            .build(context)
            .unwrap();
        for platform in ["windows", "linux-x86_64", "darwin-aarch64"] {
            let candidate = |version: &str| {
                let manifest = json!({
                    "version": version,
                    "platforms": {
                        "linux-x86_64": {"url": "https://example.invalid/app.AppImage", "signature": "fixture"},
                        "darwin-aarch64": {"url": "https://example.invalid/app.tar.gz", "signature": "fixture"}
                    }
                });
                if platform == "windows" {
                    return windows_release(manifest.to_string().as_bytes()).unwrap();
                }
                let update = app
                    .updater_builder()
                    .target(platform)
                    .build()
                    .unwrap()
                    .restore_update(manifest)
                    .unwrap()
                    .unwrap();
                Candidate::Install(Box::new(update))
            };
            let data = tempfile::tempdir().unwrap();
            let preferences = data.path().join("preferences.json");
            fs::write(&preferences, b"{}").unwrap();
            let path = data.path().join("skipped-update-version");

            let select = |version: &str| test_offer(&current, version, data.path());
            let mut state = CheckState::default();
            let offer = state.offer(&current, candidate("4.1.4"), select).unwrap();
            if platform != "windows" {
                assert!(matches!(offer.action, UpdateAction::Install));
                assert!(state.release_url(&offer.version).is_err());
                assert!(state.installer(&offer.version).is_ok());
            }
            assert!(state.skip("4.1.5").is_err());
            assert!(!path.exists());
            state.skip(&offer.version).unwrap();
            assert!(state.for_version("4.1.4").is_err());
            let mut restarted = CheckState::default();
            assert!(
                restarted
                    .offer(&current, candidate("4.1.4"), select)
                    .is_none()
            );
            assert!(
                restarted
                    .offer(&current, candidate("4.1.5"), select)
                    .is_some()
            );
            restarted.skip("4.1.5").unwrap();
            assert_eq!(fs::read_to_string(&path).unwrap(), "4.1.5");
            assert_eq!(fs::read(&preferences).unwrap(), b"{}");
        }
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn appimage_is_replaced_only_after_a_successful_install() {
        use std::os::unix::fs::PermissionsExt;

        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("installed.AppImage");
        fs::write(&path, b"old").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        let failed = crate::appimage::replace(&path, |target| {
            fs::write(target, b"incomplete")?;
            assert_eq!(fs::read(&path)?, b"old");
            Err(std::io::Error::other("interrupted").into())
        });
        assert!(failed.is_err());
        assert_eq!(fs::read(&path).unwrap(), b"old");

        crate::appimage::replace(&path, |target| {
            fs::write(target, b"new")?;
            fs::set_permissions(target, fs::Permissions::from_mode(0o600))?;
            assert_eq!(fs::read(&path)?, b"old");
            Ok(())
        })
        .unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"new");
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o755
        );
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);
    }

    #[test]
    fn existing_skip_survives_migration_and_a_failed_save_keeps_the_offer() {
        let data = tempfile::tempdir().unwrap();
        let path = data.path().join("skipped-update-version");
        fs::write(&path, "5.0.1").unwrap();
        let current = Version::new(5, 0, 0);
        let select = |version: &str| test_offer(&current, version, data.path());
        let mut state = CheckState::default();
        let candidate = |v: &str| Candidate::ReleasePage(v.into());
        assert!(state.offer(&current, candidate("5.0.1"), select).is_none());
        let offer = state.offer(&current, candidate("5.0.2"), select).unwrap();

        fs::remove_file(&path).unwrap();
        fs::create_dir(&path).unwrap();
        assert!(state.skip(&offer.version).is_err());
        assert!(state.release_url(&offer.version).is_ok());
        fs::remove_dir(&path).unwrap();
        state.skip(&offer.version).unwrap();
        assert!(state.release_url(&offer.version).is_err());
        assert_eq!(fs::read_to_string(path).unwrap(), "5.0.2");
    }

    #[tokio::test]
    async fn an_update_blocks_comment_submission_until_the_guard_is_released() {
        let app = tauri::test::mock_app();
        let desktop = Arc::new(Desktop::default());
        app.manage(Arc::clone(&desktop));
        // An empty comment exercises validation without sending anything.
        let submit = || {
            crate::submit_comment(
                app.state(),
                0,
                false,
                0,
                String::new(),
                String::new(),
                tauri::ipc::Channel::new(|_| panic!("validation must not trigger a send attempt")),
            )
        };
        let update = desktop.update_gate.begin_update().unwrap();
        assert!(matches!(submit().await, Err(message) if message == "アップデート中です。"));
        drop(update);
        assert!(matches!(submit().await, Err(message) if message.contains("1〜200")));
        assert!(desktop.update_gate.begin_update().is_ok());
    }
}
