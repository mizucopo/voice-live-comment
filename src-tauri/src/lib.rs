mod api_test;
mod app_update;
#[cfg(target_os = "linux")]
mod appimage;
mod apple_speech;
mod chat_avatar;
mod chrome;
mod gemini_live;
mod jev;
#[cfg(target_os = "macos")]
mod macos_app_update;
mod settings;
mod speech;
#[cfg(not(test))]
mod update_policy;

#[cfg(test)]
mod update_policy {
    // The shared constructor requires a real desktop AppHandle. Use the same
    // policy with a temporary directory in tests that run on Tauri's mock runtime.
    pub(super) fn test_offer(current: &Version, version: &str, dir: &Path) -> Option<UpdateOffer> {
        UpdateOffer::for_app(current, version, Some(dir), None)
    }

    include!("update_policy.rs");
}

#[cfg(feature = "credential-contract-test")]
#[doc(hidden)]
pub use settings::credential_contract::CredentialHarness;

use chrome::{AccountStatus, ChatSnapshot, Chrome, SendOutcome};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::{
    Arc, Mutex, MutexGuard, TryLockError,
    atomic::{AtomicBool, Ordering},
};
#[cfg(target_os = "linux")]
use tauri::webview::{PermissionKind, PermissionResponse};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

#[derive(Default)]
struct Desktop {
    browser: Mutex<Chrome>,
    posting: Mutex<Posting>,
    speech: speech::Speech,
    shortcut_available: AtomicBool,
    update_gate: update_policy::UpdateGate,
}

#[derive(Default)]
struct Posting {
    session: u32,
    revision: u32,
    automatic: bool,
}

impl Posting {
    fn replace_session(&mut self) -> u32 {
        self.session += 1;
        self.revision = 0;
        self.automatic = false;
        self.session
    }

    fn check(&self, session: u32) -> Result<(), String> {
        if self.session == session {
            Ok(())
        } else {
            Err("接続先が切り替わりました。".into())
        }
    }

    fn set_automatic(&mut self, session: u32, revision: u32, enabled: bool) -> Result<(), String> {
        self.check(session)?;
        if revision > self.revision {
            self.revision = revision;
            self.automatic = enabled;
        }
        Ok(())
    }
}

#[derive(Serialize)]
struct Connection {
    session: u32,
    target: String,
    #[serde(rename = "targetFingerprint")]
    target_fingerprint: String,
}

fn lock<T>(mutex: &Mutex<T>) -> Result<MutexGuard<'_, T>, String> {
    mutex
        .lock()
        .map_err(|_| "アプリの接続状態を取得できません。アプリを再起動してください。".into())
}

async fn worker<T: Send + 'static>(
    task: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|_| "処理が中断されました。".to_owned())?
}

fn chrome_profile(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .map(|directory| directory.join("chrome"))
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn open_login(app: AppHandle, state: State<'_, Arc<Desktop>>) -> Result<(), String> {
    let activity = state.update_gate.begin_work()?;
    let profile = chrome_profile(&app)?;
    let state = Arc::clone(&state);
    lock(&state.posting)?.automatic = false;
    worker(move || {
        let _activity = activity;
        lock(&state.browser)?.open_login(&profile)
    })
    .await
}

#[tauri::command]
async fn logout_youtube(app: AppHandle, state: State<'_, Arc<Desktop>>) -> Result<(), String> {
    let activity = state.update_gate.begin_work()?;
    let profile = chrome_profile(&app)?;
    let state = Arc::clone(&state);
    lock(&state.posting)?.automatic = false;
    worker(move || {
        let _activity = activity;
        lock(&state.browser)?.logout(&profile)
    })
    .await
}

#[tauri::command]
async fn youtube_account(
    app: AppHandle,
    state: State<'_, Arc<Desktop>>,
    request_id: u32,
    include_handle: bool,
) -> Result<AccountStatus, String> {
    let profile = chrome_profile(&app)?;
    let state = Arc::clone(&state);
    worker(move || match state.browser.try_lock() {
        Ok(mut browser) => {
            // Background polls yield to updates. An update starting during a poll
            // waits for this browser lock in ready_to_restart before downloading.
            if state.update_gate.begin_work().is_err() {
                return Ok(AccountStatus::Busy);
            }
            browser.account(&profile, request_id, include_handle)
        }
        Err(TryLockError::WouldBlock) => Ok(AccountStatus::Busy),
        Err(TryLockError::Poisoned(_)) => Err("専用 Chrome の状態を確認できません。".into()),
    })
    .await
}

#[tauri::command]
async fn connect_chat(
    app: AppHandle,
    state: State<'_, Arc<Desktop>>,
    url: String,
) -> Result<Connection, String> {
    let activity = state.update_gate.begin_work()?;
    let profile = chrome_profile(&app)?;
    let state = Arc::clone(&state);
    let session = lock(&state.posting)?.replace_session();
    worker(move || {
        let _activity = activity;
        let mut browser = lock(&state.browser)?;
        lock(&state.posting)?.check(session)?;
        browser.disconnect();
        let target = browser.connect(&profile, &url)?;
        Ok(Connection {
            session,
            target_fingerprint: settings::fingerprint(&target),
            target,
        })
    })
    .await
}

#[tauri::command]
fn posting_destination_fingerprint(target: String) -> Result<String, String> {
    chrome::posting_fingerprint(&target)
}

#[tauri::command]
async fn disconnect_chat(state: State<'_, Arc<Desktop>>, session: u32) -> Result<(), String> {
    let activity = state.update_gate.begin_work()?;
    let state = Arc::clone(&state);
    let next_session = {
        let mut posting = lock(&state.posting)?;
        posting.check(session)?;
        posting.replace_session()
    };
    worker(move || {
        let _activity = activity;
        let mut browser = lock(&state.browser)?;
        if lock(&state.posting)?.session == next_session {
            browser.disconnect();
        }
        Ok(())
    })
    .await
}

#[tauri::command]
async fn chat_snapshot(
    state: State<'_, Arc<Desktop>>,
    session: u32,
) -> Result<ChatSnapshot, String> {
    let state = Arc::clone(&state);
    worker(move || {
        let mut browser = lock(&state.browser)?;
        lock(&state.posting)?.check(session)?;
        browser.snapshot()
    })
    .await
}

#[tauri::command]
fn set_automatic(
    state: State<'_, Arc<Desktop>>,
    session: u32,
    revision: u32,
    enabled: bool,
) -> Result<(), String> {
    lock(&state.posting)?.set_automatic(session, revision, enabled)
}

#[tauri::command]
async fn submit_comment(
    state: State<'_, Arc<Desktop>>,
    session: u32,
    automatic: bool,
    revision: u32,
    expected_epoch: String,
    text: String,
    attempted: tauri::ipc::Channel<()>,
) -> Result<SendOutcome, String> {
    let activity = state.update_gate.begin_work()?;
    let state = Arc::clone(&state);
    let text = text.trim().to_owned();
    if text.is_empty() || text.encode_utf16().count() > 200 {
        return Err("コメントを 1〜200 文字で入力してください。".into());
    }

    worker(move || {
        let _activity = activity;
        let mut browser = lock(&state.browser)?;
        browser.send(
            &text,
            &expected_epoch,
            || {
                state.posting.lock().is_ok_and(|posting| {
                    posting.session == session
                        && (!automatic || (posting.automatic && posting.revision == revision))
                })
            },
            || {
                let _ = attempted.send(());
            },
        )
    })
    .await
}

#[tauri::command]
async fn speak_comment(
    state: State<'_, Arc<Desktop>>,
    revision: u32,
    text: String,
    volume: u8,
) -> Result<(), String> {
    let state = Arc::clone(&state);
    worker(move || state.speech.speak(revision, &text, volume)).await
}

#[tauri::command]
fn cancel_speech(state: State<'_, Arc<Desktop>>, revision: u32) -> Result<(), String> {
    state.speech.cancel(revision)
}

#[tauri::command]
fn global_shortcut_available(state: State<'_, Arc<Desktop>>) -> bool {
    state.shortcut_available.load(Ordering::Relaxed)
}

#[cfg(target_os = "linux")]
fn microphone_permission(
    label: &str,
    url: &url::Url,
    dev_url: Option<&url::Url>,
    kind: PermissionKind,
) -> PermissionResponse {
    let bundled =
        url.scheme() == "tauri" && url.host_str() == Some("localhost") && url.port().is_none();
    let development = tauri::is_dev() && dev_url.is_some_and(|dev| dev.origin() == url.origin());
    if label == "main" && kind == PermissionKind::Microphone && (bundled || development) {
        PermissionResponse::Allow
    } else {
        PermissionResponse::Deny
    }
}

pub fn run() {
    let state = Arc::new(Desktop::default());
    let context = tauri::generate_context!();
    let builder = app_update::with_updater(tauri::Builder::default(), context.config());
    #[cfg(target_os = "linux")]
    let builder = builder.on_permission_request(|webview, kind| {
        let Ok(url) = webview.url() else {
            return PermissionResponse::Deny;
        };
        microphone_permission(
            webview.label(),
            &url,
            webview.app_handle().config().build.dev_url.as_ref(),
            kind,
        )
    });
    builder
        .manage(Arc::clone(&state))
        .manage(app_update::AppUpdate::default())
        .manage(Arc::new(settings::Settings::default()))
        .manage(apple_speech::Native::default())
        .manage(gemini_live::Sessions::default())
        .plugin(tauri_plugin_http::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _, event| {
                    if event.state() == ShortcutState::Pressed {
                        let _ = app.emit_to("main", "toggle-recognition", ());
                    }
                })
                .build(),
        )
        .setup(|app| {
            let available = app
                .global_shortcut()
                .register("CommandOrControl+Shift+9")
                .is_ok();
            app.state::<Arc<Desktop>>()
                .shortcut_available
                .store(available, Ordering::Relaxed);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_update::check_app_update,
            #[cfg(windows)]
            app_update::open_app_release_page,
            app_update::install_app_update,
            app_update::skip_app_update,
            apple_speech::apple_model,
            apple_speech::apple_start,
            apple_speech::apple_feed,
            apple_speech::apple_stop,
            gemini_live::gemini_live_open,
            gemini_live::gemini_live_send,
            gemini_live::gemini_live_close,
            connect_chat,
            posting_destination_fingerprint,
            open_login,
            logout_youtube,
            youtube_account,
            disconnect_chat,
            chat_snapshot,
            chat_avatar::load_chat_avatar,
            set_automatic,
            submit_comment,
            speak_comment,
            cancel_speech,
            jev::score_chat_comment,
            settings::load_settings,
            settings::save_recognition_settings,
            settings::save_recognition_log,
            settings::save_recognition_threshold,
            settings::save_score_settings,
            settings::select_score_engine,
            settings::reset_score_criteria,
            settings::set_score_enabled,
            settings::ban_user,
            settings::load_banned_user_avatar,
            settings::unban_user,
            settings::set_recognition_active,
            settings::test_api,
            settings::accept_api_test,
            settings::discard_api_test,
            global_shortcut_available
        ])
        .build(context)
        .expect("could not initialize Voice Live Comment")
        .run(move |_app, event| {
            if let RunEvent::Exit = event {
                #[cfg(target_os = "macos")]
                _app.state::<apple_speech::Native>().shutdown();
                let _ = state.speech.cancel(u32::MAX);
                if let Ok(mut posting) = state.posting.lock() {
                    posting.replace_session();
                }
                if let Ok(mut browser) = state.browser.lock() {
                    browser.disconnect();
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::Posting;

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_webview_grants_only_microphone_access_to_the_app() {
        use super::microphone_permission;
        use tauri::webview::{PermissionKind, PermissionResponse};
        use url::Url;

        let bundled = Url::parse("tauri://localhost/").unwrap();
        let remote = Url::parse("https://localhost/").unwrap();
        let dev = Url::parse("http://localhost:1420/").unwrap();
        assert_eq!(
            microphone_permission("main", &bundled, Some(&dev), PermissionKind::Microphone),
            PermissionResponse::Allow
        );
        for (label, url, permission) in [
            ("other", &bundled, PermissionKind::Microphone),
            ("main", &remote, PermissionKind::Microphone),
            ("main", &bundled, PermissionKind::Camera),
            ("main", &bundled, PermissionKind::DisplayCapture),
        ] {
            assert_eq!(
                microphone_permission(label, url, Some(&dev), permission),
                PermissionResponse::Deny
            );
        }
        assert_eq!(
            microphone_permission("main", &dev, Some(&dev), PermissionKind::Microphone),
            if tauri::is_dev() {
                PermissionResponse::Allow
            } else {
                PermissionResponse::Deny
            }
        );
    }

    #[test]
    fn delayed_enable_cannot_rearm_after_stop() {
        let mut posting = Posting::default();
        let session = posting.replace_session();
        posting.set_automatic(session, 2, false).unwrap();
        posting.set_automatic(session, 1, true).unwrap();
        assert!(!posting.automatic);
    }

    #[test]
    fn replacing_the_target_disables_auto_and_rejects_stale_arming() {
        let mut posting = Posting::default();
        let first = posting.replace_session();
        posting.set_automatic(first, 1, true).unwrap();
        let second = posting.replace_session();
        assert!(!posting.automatic);
        assert!(posting.set_automatic(first, 2, true).is_err());
        posting.set_automatic(second, 1, true).unwrap();
        assert!(posting.automatic);
    }
}
