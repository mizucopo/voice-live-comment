use crate::{Desktop, lock, settings::Settings, worker};
use semver::Version;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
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
    available: Option<PendingUpdate>,
}

enum PendingUpdate {
    ReleasePage(String),
    Install(Box<Update>),
}

impl PendingUpdate {
    fn version(&self) -> &str {
        match self {
            Self::ReleasePage(version) => version,
            Self::Install(update) => &update.version,
        }
    }
}

impl CheckState {
    fn offer(
        &mut self,
        current: &Version,
        update: PendingUpdate,
        path: &Path,
    ) -> Option<AvailableUpdate> {
        if was_skipped(path, update.version()) {
            return None;
        }
        let action = match &update {
            PendingUpdate::ReleasePage(_) => UpdateAction::OpenReleasePage,
            PendingUpdate::Install(_) => UpdateAction::Install,
        };
        let available = AvailableUpdate {
            current_version: current.to_string(),
            version: update.version().to_owned(),
            macos_launch_approval: cfg!(target_os = "macos")
                && matches!(action, UpdateAction::Install),
            action,
        };
        self.available = Some(update);
        Some(available)
    }

    fn for_version(&self, version: &str) -> Result<&PendingUpdate, String> {
        self.available
            .as_ref()
            .filter(|update| update.version() == version)
            .ok_or_else(|| UNAVAILABLE.into())
    }

    fn skip(&mut self, path: &Path, version: &str) -> Result<(), String> {
        self.for_version(version)?;
        save_skipped_version(path, version)?;
        self.available = None;
        Ok(())
    }

    #[cfg(any(windows, test))]
    fn release_url(&self, version: &str) -> Result<String, String> {
        let PendingUpdate::ReleasePage(tag) = self.for_version(version)? else {
            return Err(UNAVAILABLE.into());
        };
        Ok(format!("{RELEASES}/tag/{tag}"))
    }

    fn installer(&self, version: &str) -> Result<Update, String> {
        let PendingUpdate::Install(update) = self.for_version(version)? else {
            return Err(UNAVAILABLE.into());
        };
        Ok(update.as_ref().clone())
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
    if window.label() != "main" || tauri::is_dev() {
        return None;
    }
    {
        let mut state = updater.state.lock().ok()?;
        if std::mem::replace(&mut state.checked, true) {
            return None;
        }
    }

    let current = app.package_info().version.clone();
    let update = if cfg!(windows) {
        check_windows_release(&current).await?
    } else {
        check_signed_update(app).await?
    };
    let path = skip_path(app).ok()?;
    let state = Arc::clone(&updater.state);
    worker(move || Ok(lock(&state)?.offer(&current, update, &path)))
        .await
        .ok()?
}

async fn check_windows_release(current: &Version) -> Option<PendingUpdate> {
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
    windows_release(current, &bytes)
}

fn windows_release(current: &Version, bytes: &[u8]) -> Option<PendingUpdate> {
    #[derive(Deserialize)]
    struct Manifest {
        version: String,
    }
    let manifest: Manifest = serde_json::from_slice(bytes).ok()?;
    let version = Version::parse(&manifest.version).ok()?;
    is_new_stable_version(current, &version)
        .then(|| PendingUpdate::ReleasePage(version.to_string()))
}

async fn check_signed_update(app: &AppHandle) -> Option<PendingUpdate> {
    if !supports_installation(app.config()) {
        return None;
    }
    #[cfg(target_os = "linux")]
    if app.env().appimage.is_none() {
        return None;
    }
    let update = app
        .updater_builder()
        .timeout(CHECK_TIMEOUT)
        .configure_client(|client| client.https_only(true))
        .version_comparator(|current, remote| is_new_stable_version(&current, &remote.version))
        .build()
        .ok()?
        .check()
        .await
        .ok()??;
    (update.download_url.scheme() == "https").then(|| PendingUpdate::Install(Box::new(update)))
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
    let activity = desktop.begin_activity()?;
    let path = skip_path(window.app_handle()).map_err(|_| SAVE_FAILED)?;
    let state = Arc::clone(&updater.state);
    worker(move || {
        let _activity = activity;
        lock(&state)?.skip(&path, &version)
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
        #[cfg(target_os = "linux")]
        {
            let path = PathBuf::from(app.env().appimage.ok_or(UNAVAILABLE)?);
            replace_appimage(&path, |staged| {
                app.updater_builder()
                    .executable_path(staged)
                    .build()?
                    .restore_update(update.raw_json)?
                    .ok_or(UNAVAILABLE)?
                    .install(bytes)?;
                Ok(())
            })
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

// The updater moves its target aside before writing. Keep the running AppImage in
// place even if the user quits during that write, then replace it in one rename.
#[cfg(any(target_os = "linux", all(test, unix)))]
fn replace_appimage(
    path: &Path,
    install: impl FnOnce(&Path) -> Result<(), Box<dyn std::error::Error>>,
) -> Result<(), Box<dyn std::error::Error>> {
    let directory = tempfile::tempdir_in(path.parent().ok_or(UNAVAILABLE)?)?;
    let staged = directory.path().join("update.AppImage");
    fs::File::create(&staged)?.set_permissions(fs::metadata(path)?.permissions())?;
    install(&staged)?;
    fs::File::open(&staged)?.sync_all()?;
    fs::rename(staged, path)?;
    Ok(())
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
    fn windows_opens_only_the_displayed_release_without_an_installer() {
        let current = Version::new(4, 1, 3);
        for tag in [
            "4.1.3",
            "4.1.2",
            "4.1.4-rc.1",
            "4.1.4/../../other",
            "4.1.4?x",
        ] {
            assert!(
                windows_release(&current, json!({"version": tag}).to_string().as_bytes()).is_none()
            );
        }
        let manifest = br#"{"version":"4.1.4","url":"https://example.invalid/","platforms":{}}"#;
        let update = windows_release(&current, manifest).unwrap();
        let data = tempfile::tempdir().unwrap();
        let mut state = CheckState::default();
        let offer = state
            .offer(&current, update, &data.path().join("skipped"))
            .unwrap();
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
                    return windows_release(&current, manifest.to_string().as_bytes()).unwrap();
                }
                let update = app
                    .updater_builder()
                    .target(platform)
                    .build()
                    .unwrap()
                    .restore_update(manifest)
                    .unwrap()
                    .unwrap();
                PendingUpdate::Install(Box::new(update))
            };
            let data = tempfile::tempdir().unwrap();
            let preferences = data.path().join("preferences.json");
            fs::write(&preferences, b"{}").unwrap();
            let path = data.path().join("skipped-update-version");

            let mut state = CheckState::default();
            let offer = state.offer(&current, candidate("4.1.4"), &path).unwrap();
            if platform != "windows" {
                assert!(matches!(offer.action, UpdateAction::Install));
                assert!(state.release_url(&offer.version).is_err());
                assert!(state.installer(&offer.version).is_ok());
            }
            assert!(state.skip(&path, "4.1.5").is_err());
            assert!(!path.exists());
            state.skip(&path, &offer.version).unwrap();
            assert!(state.for_version("4.1.4").is_err());
            let mut restarted = CheckState::default();
            assert!(
                restarted
                    .offer(&current, candidate("4.1.4"), &path)
                    .is_none()
            );
            assert!(
                restarted
                    .offer(&current, candidate("4.1.5"), &path)
                    .is_some()
            );
            restarted.skip(&path, "4.1.5").unwrap();
            assert!(was_skipped(&path, "4.1.5"));
            assert_eq!(fs::read(&preferences).unwrap(), b"{}");
        }
    }

    #[test]
    #[cfg(unix)]
    fn appimage_is_replaced_only_after_a_successful_install() {
        use std::os::unix::fs::PermissionsExt;

        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("installed.AppImage");
        fs::write(&path, b"old").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        let failed = replace_appimage(&path, |target| {
            fs::write(target, b"incomplete")?;
            assert_eq!(fs::read(&path)?, b"old");
            Err("interrupted".into())
        });
        assert!(failed.is_err());
        assert_eq!(fs::read(&path).unwrap(), b"old");

        replace_appimage(&path, |target| {
            fs::write(target, b"new")?;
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
