use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    env,
    ffi::OsString,
    fs::{self, File, OpenOptions, TryLockError},
    net::{Ipv4Addr, SocketAddr, TcpStream},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};
use tungstenite::{Message, WebSocket};
use url::Url;

mod login;
use login::LoginWindow;

const BRIDGE: &str = include_str!("youtube_chat.js");
const ACCOUNT_PROBE: &str = include_str!("youtube_account.js");
const ACCOUNT_URL: &str = "https://www.youtube.com/feed/you";
const ACCOUNT_LOAD_TIMEOUT: Duration = Duration::from_secs(8);
const START_TIMEOUT: Duration = Duration::from_secs(8);
const CDP_TIMEOUT: Duration = Duration::from_secs(2);
const CONFIRM_TIMEOUT: Duration = Duration::from_secs(3);
const WATCH_EVALUATION_FAILURE_LIMIT: u8 = 3;

#[derive(Default)]
pub struct Chrome {
    session: Option<Session>,
    pending_watch: Option<PendingWatch>,
    account_browser: Option<HeadlessChrome>,
    login: Option<LoginWindow>,
}

struct PendingWatch {
    session: Session,
    evaluation_failures: u8,
}

#[derive(Deserialize, Serialize)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum AccountStatus {
    Checking,
    Busy,
    LoginWindowOpen,
    SignedOut,
    SignedIn {
        handle: Option<String>,
        #[serde(skip_deserializing)]
        account_key: Option<String>,
        channel_pending: bool,
    },
    Unavailable,
}

#[derive(Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ChatSnapshot {
    pub ready: bool,
    pub can_post: bool,
    pub identity_known: bool,
    pub signed_out: bool,
    pub epoch: String,
    pub title: String,
    pub account: String,
    pub account_photo: String,
    pub message: String,
    pub messages: Vec<ChatMessage>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub existing_super_chat_ids: Vec<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    pub id: String,
    pub author: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author_channel_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author_avatar_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author_avatar_matches_channel: Option<bool>,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub super_chat_amount: Option<String>,
    pub timestamp: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub posted_at: Option<u64>,
    pub first_seen_at: u64,
    pub own: bool,
    pub ownership_known: bool,
}

impl ChatMessage {
    fn confirms_post(&self, text: &str, before: &HashSet<String>) -> bool {
        self.own
            && self.super_chat_amount.is_none()
            && self.text == text
            && !before.contains(&self.id)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SendStatus {
    Sent,
    Unknown,
    Blocked,
}

#[derive(Serialize)]
pub struct SendOutcome {
    pub status: SendStatus,
    pub message: String,
}

impl SendOutcome {
    fn blocked(message: impl Into<String>) -> Self {
        Self {
            status: SendStatus::Blocked,
            message: message.into(),
        }
    }

    fn unknown() -> Self {
        Self {
            status: SendStatus::Unknown,
            message: "送信結果を確認できません。配信のライブチャットで投稿を確認してください。"
                .into(),
        }
    }
}

#[derive(Deserialize)]
struct DraftResult {
    status: DraftStatus,
    message: String,
    #[serde(default)]
    before: HashSet<String>,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
enum DraftStatus {
    Blocked,
    Prepared,
    Submitted,
}

impl Chrome {
    pub fn open_login(&mut self, profile: &Path) -> Result<(), String> {
        let previous_lock = self.take_exited_login()?;
        if self.login.is_some() {
            return Ok(());
        }
        let profile_lock = self.release_account_profile(profile, previous_lock)?;
        if profile_browser_running(profile) {
            return Err("以前の専用 Chrome を終了してから、ログイン画面を開いてください。".into());
        }

        self.login = Some(LoginWindow::start(profile, profile_lock)?);
        // A launch forwarded to an already running Chrome process exits immediately.
        thread::sleep(Duration::from_millis(300));
        if self.take_exited_login()?.is_some() {
            return Err("ログイン用の専用 Chrome を確認できません。以前の専用ウィンドウを終了してから開き直してください。".into());
        }
        Ok(())
    }

    pub fn connect(&mut self, profile: &Path, url: &str) -> Result<String, String> {
        let video_id = video_id(url)?;
        let previous_lock = self.take_exited_login()?;
        let target = youtube_watch_url(&video_id);
        self.disconnect();
        let mut session = if self.login.is_some() {
            Session::guest(video_id)?
        } else {
            Session::start(HeadlessChrome::start(profile, previous_lock)?, video_id)?
        };
        session.open(&target)?;
        self.session = Some(session);
        Ok(target)
    }

    pub fn logout(&mut self, profile: &Path) -> Result<(), String> {
        let previous_lock = self.take_exited_login()?;
        if self.login.is_some() {
            return Err("ログイン用の専用 Chrome を終了してから、ログアウトしてください。".into());
        }
        let _profile_lock = self.release_account_profile(profile, previous_lock)?;
        reset_profile(profile)
            .map_err(|error| format!("専用 Chrome からログアウトできません。({error})"))
    }

    fn release_account_profile(
        &mut self,
        profile: &Path,
        previous_lock: Option<ProfileLock>,
    ) -> Result<ProfileLock, String> {
        if let Some(session) = &self.session
            && !session.is_guest()
        {
            let mut guest = Session::guest(session.video_id.clone())?;
            guest.resume_watch(&session.last_title)?;
            return Ok(self
                .session
                .replace(guest)
                .unwrap()
                .browser
                .into_profile_lock());
        }
        if let Some(watch) = self.pending_watch.take() {
            return Ok(watch.session.browser.into_profile_lock());
        }
        match (self.account_browser.take(), previous_lock) {
            (Some(browser), _) => Ok(browser.into_profile_lock()),
            (None, Some(lock)) => Ok(lock),
            (None, None) => lock_profile(profile),
        }
    }

    pub fn disconnect(&mut self) {
        drop(self.session.take());
        drop(self.pending_watch.take());
        drop(self.account_browser.take());
    }

    pub fn ready_for_restart(&mut self) -> Result<bool, String> {
        if self.session.is_some() {
            return Ok(false);
        }
        // Leave the profile lock available for the next account check if the update is cancelled.
        match &mut self.login {
            Some(login) => login.has_exited(),
            None => Ok(true),
        }
    }

    pub fn account(
        &mut self,
        profile: &Path,
        request_id: u32,
        include_handle: bool,
    ) -> Result<AccountStatus, String> {
        let previous_lock = self.take_exited_login()?;
        if let Some(login) = &mut self.login {
            login.poll();
            return Ok(AccountStatus::LoginWindowOpen);
        }
        if let Some(session) = &mut self.session
            && !session.is_guest()
        {
            return session.browser.account(request_id, include_handle);
        }
        if let Some(watch) = &mut self.pending_watch {
            let result = watch.session.browser.account(request_id, include_handle);
            if matches!(result, Ok(AccountStatus::SignedOut)) {
                self.pending_watch = None;
            }
            return result;
        }
        let mut browser = match self.account_browser.take() {
            Some(browser) => browser,
            None => HeadlessChrome::start(profile, previous_lock)?,
        };
        let result = browser.account(request_id, include_handle);
        if matches!(result, Ok(AccountStatus::SignedIn { .. }))
            && let Some(guest) = &self.session
        {
            // The guest watch stays active until its replacement verifies the live chat.
            if let Ok(mut watch) = Session::start(browser, guest.video_id.clone())
                && watch.resume_watch(&guest.last_title).is_ok()
            {
                self.pending_watch = Some(PendingWatch {
                    session: watch,
                    evaluation_failures: 0,
                });
            }
            return result;
        }
        if result.is_ok() {
            self.account_browser = Some(browser);
        }
        result
    }

    fn take_exited_login(&mut self) -> Result<Option<ProfileLock>, String> {
        if let Some(login) = &mut self.login
            && login.has_exited()?
        {
            return Ok(self.login.take().map(LoginWindow::into_profile_lock));
        }
        Ok(None)
    }

    pub fn snapshot(&mut self) -> Result<ChatSnapshot, String> {
        if let Some(watch) = &mut self.pending_watch {
            match watch.session.snapshot() {
                Ok(snapshot) if snapshot.ready && !snapshot.signed_out => {
                    self.session = self.pending_watch.take().map(|watch| watch.session);
                    return Ok(snapshot);
                }
                Ok(_) => watch.evaluation_failures = 0,
                Err(_) => {
                    // A navigation can replace the execution context between polls.
                    watch.evaluation_failures += 1;
                    if watch.evaluation_failures >= WATCH_EVALUATION_FAILURE_LIMIT {
                        self.pending_watch = None;
                    }
                }
            }
        }
        let Some(session) = self.session.as_mut() else {
            return Ok(ChatSnapshot::default());
        };
        session.snapshot().map_err(chrome_error)
    }

    pub fn send(
        &mut self,
        text: &str,
        expected_epoch: &str,
        still_allowed: impl Fn() -> bool,
        on_attempt: impl FnOnce(),
    ) -> Result<SendOutcome, String> {
        let Some(session) = self.session.as_mut() else {
            return Ok(SendOutcome::blocked("配信に接続してください。"));
        };
        session.send(text, expected_epoch, still_allowed, on_attempt)
    }
}

fn video_id(value: &str) -> Result<String, String> {
    let invalid = || "YouTube の配信 URL を入力してください。".to_owned();
    let url = Url::parse(value.trim()).map_err(|_| invalid())?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
    {
        return Err(invalid());
    }

    let path = url.path().trim_end_matches('/');
    let id = match url.host_str() {
        Some("www.youtube.com" | "youtube.com" | "m.youtube.com") if path == "/watch" => {
            let mut ids = url.query_pairs().filter(|(key, _)| key == "v");
            let (_, id) = ids.next().ok_or_else(invalid)?;
            if ids.next().is_some() {
                return Err(invalid());
            }
            id.into_owned()
        }
        Some("www.youtube.com" | "youtube.com" | "m.youtube.com") => {
            path.strip_prefix("/live/").ok_or_else(invalid)?.into()
        }
        Some("youtu.be") => path.strip_prefix('/').ok_or_else(invalid)?.into(),
        _ => return Err(invalid()),
    };
    if id.len() != 11
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte))
    {
        return Err(invalid());
    }
    Ok(id)
}

fn youtube_watch_url(id: &str) -> String {
    format!("https://www.youtube.com/watch?v={id}")
}

pub fn posting_fingerprint(value: &str) -> Result<String, String> {
    let target = youtube_watch_url(&video_id(value)?);
    Ok(crate::settings::fingerprint(&target))
}

fn chrome_executable() -> Option<PathBuf> {
    let candidates: Vec<PathBuf> = if cfg!(target_os = "macos") {
        let relative = "Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
        let mut paths = vec![Path::new("/").join(relative)];
        if let Some(home) = env::var_os("HOME") {
            paths.push(PathBuf::from(home).join(relative));
        }
        paths
    } else if cfg!(windows) {
        [
            "LOCALAPPDATA",
            "ProgramW6432",
            "ProgramFiles",
            "ProgramFiles(x86)",
        ]
        .into_iter()
        .filter_map(env::var_os)
        .map(|directory| PathBuf::from(directory).join("Google/Chrome/Application/chrome.exe"))
        .collect()
    } else {
        ["/usr/bin/google-chrome", "/opt/google/chrome/google-chrome"]
            .into_iter()
            .map(PathBuf::from)
            .collect()
    };
    candidates.into_iter().find(|path| path.is_file())
}

fn chrome_error(error: impl std::fmt::Display) -> String {
    format!("専用 Chrome と通信できません。接続し直してください。({error})")
}

struct ProfileLock(File);

impl ProfileLock {
    fn try_acquire(file: File) -> Result<Self, TryLockError> {
        file.try_lock()?;
        Ok(Self(file))
    }
}

impl Drop for ProfileLock {
    fn drop(&mut self) {
        // Closing this descriptor alone can leave the lock held by a child before exec.
        let _ = self.0.unlock();
    }
}

fn lock_profile(profile: &Path) -> Result<ProfileLock, String> {
    fs::create_dir_all(
        profile
            .parent()
            .ok_or_else(|| chrome_error("プロファイルの場所が不正です。"))?,
    )
    .map_err(chrome_error)?;
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(profile.with_extension("lock"))
        .map_err(chrome_error)?;
    ProfileLock::try_acquire(file)
        .map_err(|_| "別の Voice Live Comment が専用 Chrome を使っています。".to_owned())
}

fn reset_profile(profile: &Path) -> std::io::Result<()> {
    let metadata = match fs::symlink_metadata(profile) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    if !metadata.is_dir() {
        return Err(std::io::Error::other("プロファイルの場所が不正です。"));
    }
    let mut previous_app_lock = match OpenOptions::new()
        .read(true)
        .write(true)
        .open(profile.join("voice-live-comment.lock"))
    {
        Ok(file) => Some(ProfileLock::try_acquire(file).map_err(std::io::Error::other)?),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(error),
    };
    if profile_browser_running(profile) {
        return Err(std::io::Error::other(
            "以前の専用 Chrome を終了してください。",
        ));
    }
    // Retire the whole profile atomically, including Chrome's own account tokens.
    // A restarted app can only open the now-empty original path.
    let parent = profile
        .parent()
        .ok_or_else(|| std::io::Error::other("プロファイルの場所が不正です。"))?;
    let retired = tempfile::tempdir_in(parent)?;
    // Windows refuses to move a directory with an open handle to a child file.
    if cfg!(windows) {
        drop(previous_app_lock.take());
    }
    fs::rename(profile, retired.path().join("chrome"))
}

fn profile_browser_running(profile: &Path) -> bool {
    fs::read_to_string(profile.join("DevToolsActivePort"))
        .ok()
        .as_deref()
        .and_then(read_endpoint)
        .is_some_and(|endpoint| Cdp::connect(endpoint).is_ok())
}

fn start_chrome(profile: &Path, args: &[&str]) -> Result<Child, String> {
    let executable = chrome_executable().ok_or("Google Chrome をインストールしてください。")?;
    let mut profile_arg = OsString::from("--user-data-dir=");
    profile_arg.push(profile);
    Command::new(executable)
        .arg(profile_arg)
        .args([
            "--disable-background-mode",
            "--disable-extensions",
            "--no-first-run",
            "--no-default-browser-check",
        ])
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(chrome_error)
}

struct HeadlessChrome {
    process: Child,
    cdp: Option<Cdp>,
    account: Option<AccountPage>,
    profile_lock: Option<ProfileLock>,
}

impl HeadlessChrome {
    fn start(profile: &Path, previous_lock: Option<ProfileLock>) -> Result<Self, String> {
        let profile_lock = match previous_lock {
            Some(lock) => lock,
            None => lock_profile(profile)?,
        };
        let port_file = profile.join("DevToolsActivePort");
        let previous = fs::read_to_string(&port_file).ok();
        let process = start_chrome(
            profile,
            &[
                "--headless",
                // Keep the desktop watch layout with room for live chat.
                "--window-size=1280,900",
                "--remote-debugging-port=0",
                "--no-startup-window",
            ],
        )?;
        let mut browser = Self {
            process,
            cdp: None,
            account: None,
            profile_lock: Some(profile_lock),
        };

        let deadline = Instant::now() + START_TIMEOUT;
        let endpoint = loop {
            if browser.process.try_wait().map_err(chrome_error)?.is_some() {
                return Err("専用 Chrome を起動できません。既に開いている専用ウィンドウがあれば終了してください。".into());
            }
            if let Ok(data) = fs::read_to_string(&port_file)
                && previous.as_deref() != Some(&data)
                && let Some(endpoint) = read_endpoint(&data)
            {
                break endpoint;
            }
            if Instant::now() >= deadline {
                return Err("専用 Chrome の起動がタイムアウトしました。".into());
            }
            thread::sleep(Duration::from_millis(50));
        };

        browser.cdp = Some(Cdp::connect(endpoint).map_err(chrome_error)?);
        Ok(browser)
    }

    fn into_profile_lock(mut self) -> ProfileLock {
        self.profile_lock.take().unwrap()
    }

    fn cdp(&mut self) -> Result<&mut Cdp, String> {
        self.cdp
            .as_mut()
            .ok_or("Chrome の接続がありません。".into())
    }

    fn account(&mut self, request_id: u32, include_handle: bool) -> Result<AccountStatus, String> {
        let previous = self.account.take();
        let cdp = self.cdp()?;
        if let Some(account) = previous {
            if account.request_id == request_id {
                let result = account.read(cdp, include_handle);
                if result.is_ok() {
                    self.account = Some(account);
                } else {
                    account.page.close(cdp);
                }
                return result;
            }
            account.page.close(cdp);
        }

        // A new target cannot expose the menu from a previous account check.
        let page = attach_page(cdp, true)?;
        // Do not hold up the watch tab waiting for an account page to load.
        if let Err(error) = cdp.dispatch(
            "Page.navigate",
            json!({ "url": ACCOUNT_URL }),
            Some(&page.attached),
        ) {
            page.close(cdp);
            return Err(error);
        }
        self.account = Some(AccountPage {
            page,
            request_id,
            started: Instant::now(),
        });
        Ok(AccountStatus::Checking)
    }
}

struct Page {
    id: String,
    attached: String,
}

impl Page {
    fn close(&self, cdp: &mut Cdp) {
        let _ = cdp.dispatch("Target.closeTarget", json!({ "targetId": self.id }), None);
    }
}

fn attach_page(cdp: &mut Cdp, background: bool) -> Result<Page, String> {
    let version: BrowserVersion = cdp.call("Browser.getVersion", json!({}), None)?;
    // A background tab in the watch window is hidden and Chrome suspends animation
    // frames needed to render the account menu. Give both pages their own headless
    // window, including when the watch opens after the account check during login.
    let target: CreatedTarget = cdp.call(
        "Target.createTarget",
        json!({ "url": "about:blank", "background": background, "newWindow": true }),
        None,
    )?;
    let result: Result<String, String> = (|| {
        let attached: Attached = cdp.call(
            "Target.attachToTarget",
            json!({ "targetId": target.target_id, "flatten": true }),
            None,
        )?;
        // YouTube Live Chat rejects the HeadlessChrome product name even on current Chrome.
        cdp.call::<Value>(
            "Emulation.setUserAgentOverride",
            json!({ "userAgent": version.user_agent.replace("HeadlessChrome/", "Chrome/") }),
            Some(&attached.session_id),
        )?;
        Ok(attached.session_id)
    })();
    if result.is_err() {
        let _ = cdp.dispatch(
            "Target.closeTarget",
            json!({ "targetId": target.target_id }),
            None,
        );
    }
    Ok(Page {
        id: target.target_id,
        attached: result?,
    })
}

struct AccountPage {
    page: Page,
    request_id: u32,
    started: Instant,
}

impl AccountPage {
    fn read(&self, cdp: &mut Cdp, include_handle: bool) -> Result<AccountStatus, String> {
        let attached = Some(self.page.attached.as_str());
        let tree: Value = cdp.call("Page.getFrameTree", json!({}), attached)?;
        let url = tree["frameTree"]["frame"]["url"]
            .as_str()
            .unwrap_or_default();
        if url.split(['?', '#']).next() != Some(ACCOUNT_URL) {
            return Ok(self.pending());
        }
        let probe = ACCOUNT_PROBE.trim_end().trim_end_matches(';');
        let result: Value = cdp.call(
            "Runtime.evaluate",
            json!({
                "expression": format!("((includeHandle) => ({probe}))({include_handle})"),
                "returnByValue": true,
                "timeout": 1500,
            }),
            attached,
        )?;
        let value = &result["result"]["value"];
        let mut status = serde_json::from_value::<AccountStatus>(value.clone())
            .map_err(|error| error.to_string())?;
        match &mut status {
            AccountStatus::Checking => return Ok(self.pending()),
            AccountStatus::SignedIn {
                handle,
                account_key,
                ..
            } => {
                if !include_handle {
                    *handle = None;
                }
                *account_key = value["identity"].as_str().map(crate::settings::fingerprint);
            }
            _ => {}
        }
        Ok(status)
    }

    fn pending(&self) -> AccountStatus {
        if self.started.elapsed() >= ACCOUNT_LOAD_TIMEOUT {
            AccountStatus::Unavailable
        } else {
            AccountStatus::Checking
        }
    }
}

struct Session {
    browser: HeadlessChrome,
    guest_profile: Option<tempfile::TempDir>,
    attached: String,
    video_id: String,
    last_title: String,
    loading_watch_until: Option<Instant>,
    last_posting_epoch: String,
    next_draft: u64,
}

impl Session {
    fn start(mut browser: HeadlessChrome, video_id: String) -> Result<Self, String> {
        let page = attach_page(browser.cdp()?, false).map_err(chrome_error)?;
        let mut session = Self {
            browser,
            guest_profile: None,
            attached: page.attached,
            video_id,
            last_title: String::new(),
            loading_watch_until: None,
            last_posting_epoch: String::new(),
            next_draft: 0,
        };
        session
            .call::<Value>(
                "Page.addScriptToEvaluateOnNewDocument",
                json!({ "source": expression("guard", &session.video_id, &Value::Null) }),
            )
            .map_err(chrome_error)?;
        Ok(session)
    }

    fn guest(video_id: String) -> Result<Self, String> {
        let profile = tempfile::tempdir().map_err(chrome_error)?;
        let mut session = Self::start(
            HeadlessChrome::start(&profile.path().join("chrome"), None)?,
            video_id,
        )?;
        session.guest_profile = Some(profile);
        Ok(session)
    }

    fn is_guest(&self) -> bool {
        self.guest_profile.is_some()
    }

    fn call<T: DeserializeOwned>(&mut self, method: &str, parameters: Value) -> Result<T, String> {
        self.browser
            .cdp()?
            .call(method, parameters, Some(&self.attached))
    }

    fn resume_watch(&mut self, previous_title: &str) -> Result<(), String> {
        self.open(&youtube_watch_url(&self.video_id))?;
        self.last_title = previous_title.to_owned();
        self.loading_watch_until = Some(Instant::now() + ACCOUNT_LOAD_TIMEOUT);
        Ok(())
    }

    fn open(&mut self, target: &str) -> Result<(), String> {
        let result: Value = self
            .call("Page.navigate", json!({ "url": target }))
            .map_err(chrome_error)?;
        if let Some(error) = result["errorText"].as_str() {
            return Err(chrome_error(error));
        }
        Ok(())
    }

    fn evaluate<T: DeserializeOwned>(&mut self, action: &str, data: &Value) -> Result<T, String> {
        let result: Value = self.call(
            "Runtime.evaluate",
            json!({
                "expression": expression(action, &self.video_id, data),
                "returnByValue": true,
                "timeout": 1500,
            }),
        )?;
        if result.get("exceptionDetails").is_some() {
            return Err("ライブチャットの表示を読み取れません。".into());
        }
        serde_json::from_value(result["result"]["value"].clone()).map_err(|error| error.to_string())
    }

    fn snapshot(&mut self) -> Result<ChatSnapshot, String> {
        self.last_posting_epoch.clear();
        let result: Option<ChatSnapshot> = self.evaluate("snapshot", &Value::Null)?;
        let mut snapshot = result.unwrap_or_else(|| ChatSnapshot {
            message: "接続先の配信ページを確認できません。配信 URL を確認してください。".into(),
            ..ChatSnapshot::default()
        });
        if snapshot.ready {
            self.loading_watch_until = None;
        }
        if self
            .loading_watch_until
            .is_some_and(|until| Instant::now() < until)
        {
            snapshot.message = "ライブチャットを読み込んでいます。".into();
            snapshot.title.clone_from(&self.last_title);
        } else {
            self.last_title.clone_from(&snapshot.title);
        }
        if self.is_guest() {
            snapshot.can_post = false;
        } else if snapshot.can_post {
            self.last_posting_epoch.clone_from(&snapshot.epoch);
        }
        Ok(snapshot)
    }

    fn send(
        &mut self,
        text: &str,
        expected_epoch: &str,
        still_allowed: impl Fn() -> bool,
        on_attempt: impl FnOnce(),
    ) -> Result<SendOutcome, String> {
        if !still_allowed() {
            return Ok(SendOutcome::blocked("投稿を停止しました。"));
        }
        if expected_epoch.is_empty() || self.last_posting_epoch != expected_epoch {
            return Ok(SendOutcome::blocked(
                "接続先の配信または投稿アカウントを確認できません。",
            ));
        }
        self.next_draft += 1;
        let data =
            json!({ "text": text, "token": self.next_draft.to_string(), "epoch": expected_epoch });
        match self.evaluate::<Option<DraftResult>>("prepare", &data) {
            Ok(Some(prepared)) if prepared.status == DraftStatus::Prepared => {}
            Ok(Some(blocked)) => return Ok(SendOutcome::blocked(blocked.message)),
            Ok(None) => return Ok(SendOutcome::blocked("接続先の配信を確認できません。")),
            Err(error) => {
                // The preparation may have reached Chrome, but it cannot click Send.
                let _ = self.evaluate::<Value>("cancel", &data);
                return Err(chrome_error(error));
            }
        }

        // YouTube's input listener needs a turn to enable its send control.
        thread::sleep(Duration::from_millis(100));
        if !still_allowed() {
            let _ = self.evaluate::<Value>("cancel", &data);
            return Ok(SendOutcome::blocked("投稿を停止しました。"));
        }
        let submitted = match self.evaluate::<Option<DraftResult>>("send", &data) {
            Ok(Some(result)) if result.status == DraftStatus::Submitted => result,
            Ok(Some(blocked)) => {
                let _ = self.evaluate::<Value>("cancel", &data);
                return Ok(SendOutcome::blocked(blocked.message));
            }
            Ok(None) => return Ok(SendOutcome::blocked("接続先の配信を確認できません。")),
            // Losing the reply does not establish whether Chrome clicked Send. Never repeat it.
            Err(_) => {
                on_attempt();
                return Ok(SendOutcome::unknown());
            }
        };

        on_attempt();
        let deadline = Instant::now() + CONFIRM_TIMEOUT;
        while Instant::now() < deadline {
            let Ok(snapshot) = self.snapshot() else {
                break;
            };
            if snapshot.epoch != expected_epoch {
                break;
            }
            if snapshot
                .messages
                .iter()
                .any(|message| message.confirms_post(text, &submitted.before))
            {
                return Ok(SendOutcome {
                    status: SendStatus::Sent,
                    message: "送信したコメントがチャットに表示されました。".into(),
                });
            }
            thread::sleep(Duration::from_millis(120));
        }
        Ok(SendOutcome::unknown())
    }
}

impl Drop for HeadlessChrome {
    fn drop(&mut self) {
        if let Some(cdp) = &mut self.cdp {
            let _ = cdp.dispatch("Browser.close", json!({}), None);
            let deadline = Instant::now() + Duration::from_secs(2);
            while Instant::now() < deadline {
                if self.process.try_wait().is_ok_and(|status| status.is_some()) {
                    return;
                }
                thread::sleep(Duration::from_millis(40));
            }
        }
        let _ = self.process.kill();
        let _ = self.process.wait();
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BrowserVersion {
    user_agent: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreatedTarget {
    target_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Attached {
    session_id: String,
}

struct Cdp {
    socket: WebSocket<TcpStream>,
    sequence: u64,
}

impl Cdp {
    fn connect((port, path): (u16, String)) -> Result<Self, String> {
        let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
        let stream =
            TcpStream::connect_timeout(&address, CDP_TIMEOUT).map_err(|error| error.to_string())?;
        stream
            .set_nodelay(true)
            .map_err(|error| error.to_string())?;
        stream
            .set_read_timeout(Some(CDP_TIMEOUT))
            .map_err(|error| error.to_string())?;
        stream
            .set_write_timeout(Some(CDP_TIMEOUT))
            .map_err(|error| error.to_string())?;
        let (socket, _) = tungstenite::client(format!("ws://{address}{path}"), stream)
            .map_err(|error| error.to_string())?;
        Ok(Self {
            socket,
            sequence: 0,
        })
    }

    fn dispatch(
        &mut self,
        method: &str,
        parameters: Value,
        session: Option<&str>,
    ) -> Result<u64, String> {
        self.sequence += 1;
        let mut request = json!({ "id": self.sequence, "method": method, "params": parameters });
        if let Some(session) = session {
            request["sessionId"] = json!(session);
        }
        self.socket
            .send(Message::Text(request.to_string().into()))
            .map_err(|error| error.to_string())?;
        Ok(self.sequence)
    }

    fn call<T: DeserializeOwned>(
        &mut self,
        method: &str,
        parameters: Value,
        session: Option<&str>,
    ) -> Result<T, String> {
        self.call_with_events(method, parameters, session, |_| {})
    }

    fn call_with_events<T: DeserializeOwned>(
        &mut self,
        method: &str,
        parameters: Value,
        session: Option<&str>,
        mut event: impl FnMut(&Value),
    ) -> Result<T, String> {
        let id = self.dispatch(method, parameters, session)?;
        let deadline = Instant::now() + CDP_TIMEOUT;
        while Instant::now() < deadline {
            let message = self.socket.read().map_err(|error| error.to_string())?;
            if let Message::Text(message) = message {
                let mut response: Value =
                    serde_json::from_str(message.as_str()).map_err(|error| error.to_string())?;
                if response["id"].as_u64() != Some(id) {
                    if response["sessionId"].as_str() == session {
                        event(&response);
                    }
                    continue;
                }
                if let Some(error) = response["error"]["message"].as_str() {
                    return Err(error.to_owned());
                }
                return serde_json::from_value(response["result"].take())
                    .map_err(|error| error.to_string());
            }
        }
        Err("Chrome の応答がタイムアウトしました。".into())
    }
}

fn read_endpoint(contents: &str) -> Option<(u16, String)> {
    let mut lines = contents.lines();
    let port = lines.next()?.parse::<u16>().ok().filter(|port| *port > 0)?;
    let path = lines.next()?;
    let id = path.strip_prefix("/devtools/browser/")?;
    if id.is_empty()
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
    {
        return None;
    }
    Some((port, path.into()))
}

fn expression(action: &str, video_id: &str, data: &Value) -> String {
    let bridge = BRIDGE.trim_end().trim_end_matches(';');
    format!("({bridge})({}, {}, {data})", json!(action), json!(video_id))
}

#[cfg(test)]
mod tests {
    use super::{
        ACCOUNT_LOAD_TIMEOUT, AccountPage, AccountStatus, Cdp, ChatSnapshot, Chrome,
        HeadlessChrome, PendingWatch, ProfileLock, Session, attach_page, lock_profile,
        read_endpoint, video_id,
    };
    use serde_json::{Value, json};
    use std::{
        fs,
        net::TcpListener,
        process::{Command, Stdio},
        thread,
        time::Instant,
    };
    use tungstenite::{Message, accept};

    #[test]
    fn super_chat_preserves_the_display_amount_without_confirming_an_ordinary_post() {
        let mut row = json!({
            "id": "new", "author": "@me", "text": "応援しています", "timestamp": "12:10",
            "own": true, "ownershipKnown": true, "firstSeenAt": 100,
        });
        let ordinary: super::ChatMessage = serde_json::from_value(row.clone()).unwrap();
        assert!(ordinary.confirms_post("応援しています", &Default::default()));
        assert_eq!(json!(ordinary), row);

        row["superChatAmount"] = json!("CA$ 12.34");
        let paid: super::ChatMessage = serde_json::from_value(row.clone()).unwrap();
        assert_eq!(json!(paid), row);
        assert!(!paid.confirms_post("応援しています", &Default::default()));
    }

    #[test]
    fn accepts_watch_live_and_share_links_to_the_same_video() {
        let canonical_fingerprint =
            crate::settings::fingerprint("https://www.youtube.com/watch?v=rFZHOHl-L8A");
        for url in [
            "https://www.youtube.com/watch?v=rFZHOHl-L8A&t=1",
            "https://m.youtube.com/live/rFZHOHl-L8A?si=share",
            "https://youtu.be/rFZHOHl-L8A",
        ] {
            assert_eq!(video_id(url).unwrap(), "rFZHOHl-L8A");
            assert_eq!(
                super::posting_fingerprint(url).unwrap(),
                canonical_fingerprint
            );
        }
    }

    #[test]
    fn rejects_non_watch_or_ambiguous_destinations() {
        for url in [
            "https://studio.youtube.com/watch?v=rFZHOHl-L8A",
            "https://www.youtube.com/watch?v=rFZHOHl-L8A&v=jfKfPfyJRdk",
            "https://www.youtube.com/live/rFZHOHl-L8A/other",
            "https://youtube.com.example.com/watch?v=rFZHOHl-L8A",
            "https://www.youtube.com/@LofiGirl/live",
            "http://youtu.be/rFZHOHl-L8A",
        ] {
            assert!(video_id(url).is_err(), "{url}");
        }
    }

    #[test]
    fn discovery_accepts_only_browser_paths_from_the_chrome_port_file() {
        assert_eq!(
            read_endpoint("42190\n/devtools/browser/012a-df09\n"),
            Some((42190, "/devtools/browser/012a-df09".into()))
        );
        assert!(read_endpoint("42190\nws://external.invalid/devtools/browser/a").is_none());
        assert!(read_endpoint("42190\n/devtools/page/a").is_none());
        assert!(read_endpoint("0\n/devtools/browser/a").is_none());
    }

    #[test]
    fn logout_removes_the_persistent_profile_and_leaves_other_profiles_alone() {
        let root = tempfile::tempdir().unwrap();
        let profile = root.path().join("chrome");
        let normal_chrome = root.path().join("normal-chrome");
        for directory in [&profile, &normal_chrome] {
            fs::create_dir_all(directory.join("Default")).unwrap();
            fs::write(directory.join("Default/Web Data"), "mock account token").unwrap();
            fs::write(directory.join("Local State"), "mock persistent account").unwrap();
        }

        // A different app instance holding the same profile prevents a reset.
        let profile_lock = lock_profile(&profile).unwrap();
        assert!(Chrome::default().logout(&profile).is_err());
        assert!(profile.join("Local State").is_file());
        drop(profile_lock);

        let previous_app_lock = ProfileLock::try_acquire(
            fs::File::create(profile.join("voice-live-comment.lock")).unwrap(),
        )
        .unwrap();
        assert!(Chrome::default().logout(&profile).is_err());
        assert!(profile.join("Local State").is_file());
        drop(previous_app_lock);

        Chrome::default().logout(&profile).unwrap();
        // A fresh instance cannot pick up the old login, and another logout is safe.
        assert!(!profile.exists());
        Chrome::default().logout(&profile).unwrap();
        assert!(normal_chrome.join("Default/Web Data").is_file());
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 2);
    }

    #[cfg(unix)]
    #[test]
    fn logout_refuses_a_profile_path_linked_to_another_directory() {
        let root = tempfile::tempdir().unwrap();
        let normal_chrome = root.path().join("normal-chrome");
        fs::create_dir(&normal_chrome).unwrap();
        let profile = root.path().join("chrome");
        std::os::unix::fs::symlink(&normal_chrome, &profile).unwrap();
        assert!(Chrome::default().logout(&profile).is_err());
        assert!(profile.is_symlink());
        assert!(normal_chrome.is_dir());
    }

    #[test]
    fn keeps_pending_watch_until_its_chat_is_ready_and_signed_in() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            let mut socket = accept(listener.accept().unwrap().0).unwrap();
            for state in [
                Some((false, false)),
                None,
                Some((true, true)),
                Some((true, false)),
            ] {
                let request: Value =
                    serde_json::from_str(socket.read().unwrap().to_text().unwrap()).unwrap();
                assert_eq!(request["method"], "Runtime.evaluate");
                assert_eq!(request["sessionId"], "pending-watch");
                let response = if let Some((ready, signed_out)) = state {
                    let snapshot = ChatSnapshot {
                        ready,
                        signed_out,
                        can_post: ready && !signed_out,
                        epoch: "signed-in-epoch".into(),
                        ..ChatSnapshot::default()
                    };
                    json!({ "id": request["id"], "result": { "result": { "value": snapshot } } })
                } else {
                    json!({ "id": request["id"], "error": { "message": "Execution context was destroyed." } })
                };
                socket
                    .send(Message::Text(response.to_string().into()))
                    .unwrap();
            }
        });
        let process = Command::new(std::env::current_exe().unwrap())
            .arg("--list")
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let cdp = Cdp::connect((port, "/devtools/browser/abcdef".into())).unwrap();
        let mut chrome = Chrome {
            pending_watch: Some(PendingWatch {
                session: Session {
                    browser: HeadlessChrome {
                        process,
                        cdp: Some(cdp),
                        account: None,
                        profile_lock: None,
                    },
                    guest_profile: None,
                    attached: "pending-watch".into(),
                    video_id: "abcdefghijk".into(),
                    last_title: "配信タイトル".into(),
                    loading_watch_until: Some(Instant::now() - ACCOUNT_LOAD_TIMEOUT),
                    last_posting_epoch: String::new(),
                    next_draft: 0,
                },
                evaluation_failures: 0,
            }),
            ..Chrome::default()
        };

        assert!(!chrome.snapshot().unwrap().ready);
        assert!(!chrome.snapshot().unwrap().ready);
        assert!(!chrome.snapshot().unwrap().ready);
        assert!(chrome.snapshot().unwrap().can_post);
        assert!(chrome.pending_watch.is_none());
        assert_eq!(
            chrome.session.as_ref().unwrap().last_posting_epoch,
            "signed-in-epoch"
        );
        server.join().unwrap();
    }

    #[test]
    fn probes_only_the_account_page_and_bounds_an_unavailable_document() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            let mut socket = accept(listener.accept().unwrap().0).unwrap();
            let mut reply = |method: &str, result: Value| {
                let request: Value =
                    serde_json::from_str(socket.read().unwrap().to_text().unwrap()).unwrap();
                assert_eq!(request["method"], method);
                socket
                    .send(Message::Text(
                        json!({ "id": request["id"], "result": result })
                            .to_string()
                            .into(),
                    ))
                    .unwrap();
                request
            };
            for (page, background) in [("watch", false), ("account", true)] {
                reply(
                    "Browser.getVersion",
                    json!({ "userAgent": "HeadlessChrome/1" }),
                );
                let create = reply("Target.createTarget", json!({ "targetId": page }));
                assert_eq!(create["params"]["newWindow"], true);
                assert_eq!(create["params"]["background"], background);
                let attach = reply(
                    "Target.attachToTarget",
                    json!({ "sessionId": format!("{page}-session") }),
                );
                assert_eq!(attach["params"]["targetId"], page);
                reply("Emulation.setUserAgentOverride", json!({}));
            }
            for (method, result) in [
                (
                    "Page.getFrameTree",
                    json!({ "frameTree": { "frame": { "url": "about:blank" } } }),
                ),
                (
                    "Page.getFrameTree",
                    json!({ "frameTree": { "frame": { "url": "https://accounts.google.com/" } } }),
                ),
                (
                    "Page.getFrameTree",
                    json!({ "frameTree": { "frame": { "url": "https://www.youtube.com/feed/you?hl=ja" } } }),
                ),
                (
                    "Runtime.evaluate",
                    json!({ "result": { "value": {
                        "status": "signedIn", "handle": "@選択中",
                        "identity": "mock-account", "channelPending": false,
                    } } }),
                ),
            ] {
                let request = reply(method, result);
                assert_eq!(request["sessionId"], "account-session");
                if method == "Runtime.evaluate" {
                    assert!(
                        request["params"]["expression"]
                            .as_str()
                            .unwrap()
                            .ends_with("(false)")
                    );
                }
            }
        });
        let mut cdp = Cdp::connect((port, "/devtools/browser/abcdef".into())).unwrap();
        let _watch = attach_page(&mut cdp, false).unwrap();
        let mut account = AccountPage {
            page: attach_page(&mut cdp, true).unwrap(),
            request_id: 1,
            started: Instant::now(),
        };
        assert!(matches!(
            account.read(&mut cdp, false),
            Ok(AccountStatus::Checking)
        ));
        account.started -= ACCOUNT_LOAD_TIMEOUT;
        assert!(matches!(
            account.read(&mut cdp, false),
            Ok(AccountStatus::Unavailable)
        ));
        account.started = Instant::now();
        assert_eq!(
            serde_json::to_value(account.read(&mut cdp, false).unwrap()).unwrap(),
            json!({
                "status": "signedIn",
                "handle": null,
                "channelPending": false,
                "accountKey": crate::settings::fingerprint("mock-account"),
            }),
        );
        server.join().unwrap();
    }
}
