use super::{
    ACCOUNT_URL, CDP_TIMEOUT, Cdp, ProfileLock, START_TIMEOUT, chrome_error, read_endpoint,
    start_chrome,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    net::{Ipv4Addr, TcpListener},
    path::Path,
    process::Child,
    time::Instant,
};
use tauri_plugin_http::reqwest::{Client, redirect};
use url::Url;
use uuid::Uuid;

const YOUTUBE: &str = "www.youtube.com";
const GOOGLE: &str = "accounts.google.com";
const SIGN_IN: &str = "https://www.youtube.com/signin";
const ATTEMPT_PARAMETER: &str = "vlc_login";

pub(super) struct LoginWindow {
    process: Child,
    profile_lock: ProfileLock,
    monitor: Option<LoginMonitor>,
}

struct LoginMonitor {
    port: u16,
    started: Instant,
    destination: Destination,
    page: Option<LoginPage>,
}

impl LoginWindow {
    pub(super) fn start(profile: &Path, profile_lock: ProfileLock) -> Result<Self, String> {
        let destination = Destination::new();
        let mut sign_in = Url::parse(SIGN_IN).expect("valid sign-in URL");
        sign_in
            .query_pairs_mut()
            .append_pair("next", &destination.next);
        // An explicit nonzero port lets us attach without enabling Chrome's WebDriver mode.
        let port = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .and_then(|listener| listener.local_addr())
            .ok()
            .map(|address| address.port());
        let debug_arg = port.map(|port| format!("--remote-debugging-port={port}"));
        let mut args = vec!["--new-window", sign_in.as_str()];
        if let Some(arg) = debug_arg.as_deref() {
            args.insert(0, arg);
        }
        let process = start_chrome(profile, &args)?;
        Ok(Self {
            process,
            profile_lock,
            monitor: port.map(|port| LoginMonitor {
                port,
                started: Instant::now(),
                destination,
                page: None,
            }),
        })
    }

    pub(super) fn has_exited(&mut self) -> Result<bool, String> {
        Ok(self.process.try_wait().map_err(chrome_error)?.is_some())
    }

    pub(super) fn into_profile_lock(self) -> ProfileLock {
        self.profile_lock
    }

    pub(super) fn poll(&mut self) {
        let Some(monitor) = self.monitor.as_mut() else {
            return;
        };
        if monitor.page.is_none() {
            if monitor.started.elapsed() >= START_TIMEOUT {
                self.monitor = None;
                return;
            }
            monitor.page = LoginPage::attach(monitor.port, self.process.id(), &monitor.destination);
        }
        if let Some(page) = &mut monitor.page {
            match page.completed(&monitor.destination) {
                Ok(false) => {}
                Ok(true) => {
                    if self.process.try_wait().is_ok_and(|status| status.is_none()) {
                        let _ = page.cdp.call::<Value>("Browser.close", json!({}), None);
                    }
                    // Keep the process and profile lock until it actually exits. If the close
                    // request fails, the user can still close the window manually.
                    self.monitor = None;
                }
                Err(_) => self.monitor = None,
            }
        }
    }
}

struct Destination {
    next: String,
    marker: String,
}

impl Destination {
    fn new() -> Self {
        let marker = Uuid::new_v4().simple().to_string();
        let next = format!("/feed/you?{ATTEMPT_PARAMETER}={marker}");
        Self { next, marker }
    }

    fn sign_in(&self, url: &Url) -> bool {
        at_host(url, YOUTUBE) && url.path() == "/signin" && query_is(url, "next", &self.next)
    }

    fn callback(&self, url: &Url) -> bool {
        self.sign_in(url)
            && query_is(url, "action_handle_signin", "true")
            && !url.query_pairs().any(|(key, _)| key == "error")
    }

    fn google_entry(&self, url: &Url) -> bool {
        google_sign_in(url)
            && query_is(url, "service", "youtube")
            && url
                .query_pairs()
                .find(|(key, _)| key == "continue")
                .and_then(|(_, value)| Url::parse(&value).ok())
                .is_some_and(|callback| self.callback(&callback))
    }

    fn marked_return(&self, url: &Url) -> bool {
        at_host(url, YOUTUBE)
            && url.path() == "/feed/you"
            && query_is(url, ATTEMPT_PARAMETER, &self.marker)
    }

    // YouTube can remove the query on return. Only accept the bare account URL
    // after the redirect chain has established this attempt's marked callback.
    fn return_page(&self, url: &Url) -> bool {
        url.as_str() == ACCOUNT_URL || self.marked_return(url)
    }
}

fn at_host(url: &Url, host: &str) -> bool {
    url.scheme() == "https"
        && url.host_str() == Some(host)
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
}

fn query_is(url: &Url, name: &str, expected: &str) -> bool {
    let mut values = url.query_pairs().filter(|(key, _)| key == name);
    values.next().is_some_and(|(_, actual)| actual == expected) && values.next().is_none()
}

fn google_sign_in(url: &Url) -> bool {
    at_host(url, GOOGLE)
        && (url.path().starts_with("/v3/signin/") || url.path().starts_with("/signin/v2/"))
}

fn google_session_redirect(url: &Url) -> bool {
    (at_host(url, GOOGLE) || at_host(url, "accounts.youtube.com"))
        && matches!(url.path(), "/SetSID" | "/accounts/SetSID")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Frame {
    id: String,
    loader_id: String,
    url: String,
    unreachable_url: Option<String>,
}

#[derive(Default)]
enum LoginFlow {
    #[default]
    Waiting,
    Google,
    Callback(String),
    Returning {
        request_id: String,
        loader_id: String,
    },
}

impl LoginFlow {
    fn document(&mut self, destination: &Destination, frame: &Frame) {
        let Ok(url) = Url::parse(&frame.url) else {
            *self = Self::Waiting;
            return;
        };
        if frame.unreachable_url.is_none() && destination.google_entry(&url) {
            *self = Self::Google;
        } else if !(self.returned(destination, frame)
            || matches!(self, Self::Google)
                && google_sign_in(&url)
                && frame.unreachable_url.is_none())
        {
            *self = Self::Waiting;
        }
    }

    fn navigation(&mut self, destination: &Destination, event: &Value) {
        let Some(url) = event["request"]["url"]
            .as_str()
            .and_then(|url| Url::parse(url).ok())
        else {
            *self = Self::Waiting;
            return;
        };
        let request = event["requestId"].as_str();
        let redirect = &event["redirectResponse"];
        let from = redirect["url"]
            .as_str()
            .and_then(|url| Url::parse(url).ok())
            .filter(|_| {
                redirect["status"]
                    .as_f64()
                    .is_some_and(|status| (300.0..400.0).contains(&status))
            });
        // Require both HTTP redirects on the login tab. Back, direct navigation, and a
        // signed-in page from saved cookies cannot establish this sequence.
        match self {
            Self::Google
                if destination.callback(&url)
                    && from.as_ref().is_some_and(google_session_redirect) =>
            {
                *self = request.map_or(Self::Waiting, |id| Self::Callback(id.to_owned()));
            }
            Self::Google if at_host(&url, GOOGLE) || google_session_redirect(&url) => {}
            Self::Callback(id)
                if request == Some(id.as_str())
                    && destination.return_page(&url)
                    && from.as_ref().is_some_and(|url| destination.callback(url)) =>
            {
                *self = match event["loaderId"].as_str() {
                    Some(loader) => Self::Returning {
                        request_id: std::mem::take(id),
                        loader_id: loader.to_owned(),
                    },
                    None => Self::Waiting,
                };
            }
            // A final HTTP redirect may strip the query before the document commits.
            Self::Returning {
                request_id,
                loader_id,
            } if request == Some(request_id.as_str())
                && event["loaderId"] == loader_id.as_str()
                && from
                    .as_ref()
                    .is_some_and(|url| destination.marked_return(url))
                && url.as_str() == ACCOUNT_URL => {}
            _ => *self = Self::Waiting,
        }
    }

    fn returned(&self, destination: &Destination, frame: &Frame) -> bool {
        matches!(self, Self::Returning { loader_id, .. } if *loader_id == frame.loader_id)
            && frame.unreachable_url.is_none()
            && Url::parse(&frame.url).is_ok_and(|url| destination.return_page(&url))
    }
}

struct LoginPage {
    cdp: Cdp,
    attached: String,
    frame_id: String,
    flow: LoginFlow,
}

impl LoginPage {
    fn attach(port: u16, pid: u32, destination: &Destination) -> Option<Self> {
        let mut cdp = Cdp::connect(discover_endpoint(port)?).ok()?;
        let processes: Value = cdp
            .call("SystemInfo.getProcessInfo", json!({}), None)
            .ok()?;
        let owned = processes["processInfo"].as_array()?.iter().any(|process| {
            process["type"] == "browser" && process["id"].as_u64() == Some(u64::from(pid))
        });
        if !owned {
            return None;
        }
        let targets: Value = cdp.call("Target.getTargets", json!({}), None).ok()?;
        let mut candidates = targets["targetInfos"].as_array()?.iter().filter(|target| {
            target["type"] == "page"
                && target["url"]
                    .as_str()
                    .and_then(|url| Url::parse(url).ok())
                    .is_some_and(|url| {
                        destination.sign_in(&url)
                            || destination.google_entry(&url)
                            || destination.marked_return(&url)
                    })
        });
        let target = candidates.next()?["targetId"].as_str()?;
        if candidates.next().is_some() {
            return None;
        }
        let attached: super::Attached = cdp
            .call(
                "Target.attachToTarget",
                json!({ "targetId": target, "flatten": true }),
                None,
            )
            .ok()?;
        let attached = attached.session_id;
        cdp.call::<Value>("Page.enable", json!({}), Some(&attached))
            .ok()?;
        let tree: Value = cdp
            .call("Page.getFrameTree", json!({}), Some(&attached))
            .ok()?;
        let frame: Frame = serde_json::from_value(tree["frameTree"]["frame"].clone()).ok()?;
        let mut flow = LoginFlow::Waiting;
        flow.document(destination, &frame);
        let mut page = Self {
            cdp,
            attached,
            frame_id: frame.id,
            flow,
        };
        page.call(
            "Network.enable",
            json!({ "maxPostDataSize": 0 }),
            destination,
        )
        .ok()?;
        Some(page)
    }

    fn completed(&mut self, destination: &Destination) -> Result<bool, String> {
        let frame = self.frame(destination)?;
        if frame.id != self.frame_id || !self.flow.returned(destination, &frame) {
            return Ok(false);
        }

        // No account menu, handle, credentials or cookies are needed for this check.
        let expression = format!(
            "window === window.top && location.href === {} && window.ytcfg?.get?.('LOGGED_IN') === true",
            json!(frame.url)
        );
        let value = self.call(
            "Runtime.evaluate",
            json!({ "expression": expression, "returnByValue": true, "timeout": 1500 }),
            destination,
        )?;
        if value["result"]["value"] != true {
            return Ok(false);
        }
        let current = self.frame(destination)?;
        Ok(current.id == frame.id
            && current.loader_id == frame.loader_id
            && self.flow.returned(destination, &current))
    }

    fn frame(&mut self, destination: &Destination) -> Result<Frame, String> {
        let tree = self.call("Page.getFrameTree", json!({}), destination)?;
        serde_json::from_value(tree["frameTree"]["frame"].clone())
            .map_err(|error| error.to_string())
    }

    fn call(
        &mut self,
        method: &str,
        params: Value,
        destination: &Destination,
    ) -> Result<Value, String> {
        let flow = &mut self.flow;
        let frame_id = self.frame_id.as_str();
        self.cdp
            .call_with_events(method, params, Some(&self.attached), |event| {
                let params = &event["params"];
                match event["method"].as_str() {
                    Some("Page.frameNavigated") if params["frame"]["id"] == frame_id => {
                        if let Ok(frame) = serde_json::from_value(params["frame"].clone()) {
                            flow.document(destination, &frame);
                        } else {
                            *flow = LoginFlow::Waiting;
                        }
                    }
                    Some("Network.requestWillBeSent")
                        if params["type"] == "Document" && params["frameId"] == frame_id =>
                    {
                        flow.navigation(destination, params);
                    }
                    _ => {}
                }
            })
    }
}

fn discover_endpoint(port: u16) -> Option<(u16, String)> {
    let url = format!("http://127.0.0.1:{port}/json/version");
    let text = tauri::async_runtime::block_on(async {
        let client = Client::builder()
            .no_proxy()
            .redirect(redirect::Policy::none())
            .timeout(CDP_TIMEOUT)
            .build()
            .ok()?;
        let response = client.get(url).send().await.ok()?.error_for_status().ok()?;
        if response.content_length()? > 4096 {
            return None;
        }
        response.text().await.ok()
    })?;
    let value: Value = serde_json::from_str(&text).ok()?;
    let prefix = format!("ws://127.0.0.1:{port}");
    let path = value["webSocketDebuggerUrl"]
        .as_str()?
        .strip_prefix(&prefix)?;
    read_endpoint(&format!("{port}\n{path}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chrome::{Chrome, lock_profile};
    use tungstenite::{Message, accept};

    struct Attempt {
        destination: Destination,
        google: Frame,
        callback: String,
        returned: Frame,
    }

    impl Attempt {
        fn new() -> Self {
            let destination = Destination::new();
            let mut callback = Url::parse(SIGN_IN).unwrap();
            callback
                .query_pairs_mut()
                .append_pair("action_handle_signin", "true")
                .append_pair("next", &destination.next);
            let mut google =
                Url::parse("https://accounts.google.com/v3/signin/identifier").unwrap();
            google
                .query_pairs_mut()
                .append_pair("service", "youtube")
                .append_pair("continue", callback.as_str());
            let returned = Frame {
                id: "login-frame".into(),
                loader_id: "new-document".into(),
                url: format!("https://{YOUTUBE}{}", destination.next),
                unreachable_url: None,
            };
            Self {
                destination,
                google: Frame {
                    id: returned.id.clone(),
                    loader_id: "google-document".into(),
                    url: google.to_string(),
                    unreachable_url: None,
                },
                callback: callback.to_string(),
                returned,
            }
        }

        fn navigate(&self, flow: &mut LoginFlow, request: &str, from: &str, to: &str) {
            flow.navigation(
                &self.destination,
                &json!({
                    "requestId": request,
                    "loaderId": self.returned.loader_id,
                    "redirectResponse": { "url": from, "status": 303 },
                    "request": { "url": to },
                }),
            );
        }

        fn redirected(&self, flow: &mut LoginFlow, session_setter: &str) {
            self.navigate(
                flow,
                "return-request",
                "https://accounts.google.com/CheckCookie",
                session_setter,
            );
            self.navigate(flow, "return-request", session_setter, &self.callback);
            self.navigate(flow, "return-request", &self.callback, &self.returned.url);
        }
    }

    #[test]
    fn authenticates_the_fresh_return_after_a_google_challenge() {
        let attempt = Attempt::new();
        let mut flow = LoginFlow::Waiting;
        flow.document(&attempt.destination, &attempt.google);
        let challenge = Frame {
            id: attempt.google.id.clone(),
            loader_id: "challenge-document".into(),
            url: "https://accounts.google.com/v3/signin/challenge/totp".into(),
            unreachable_url: None,
        };
        flow.document(&attempt.destination, &challenge);
        assert!(!flow.returned(&attempt.destination, &challenge));

        attempt.redirected(&mut flow, "https://accounts.youtube.com/accounts/SetSID");
        flow.document(&attempt.destination, &attempt.returned);
        assert!(flow.returned(&attempt.destination, &attempt.returned));

        let mut old_document = attempt.returned;
        old_document.loader_id = "old-document".into();
        assert!(!flow.returned(&attempt.destination, &old_document));
    }

    #[test]
    fn recognizes_a_clean_account_url_only_after_the_current_callback() {
        let mut attempt = Attempt::new();
        attempt.returned.url = ACCOUNT_URL.into();
        let mut flow = LoginFlow::Waiting;
        flow.document(&attempt.destination, &attempt.google);
        attempt.redirected(&mut flow, "https://accounts.youtube.com/accounts/SetSID");
        flow.document(&attempt.destination, &attempt.returned);
        assert!(flow.returned(&attempt.destination, &attempt.returned));

        for invalid in [
            "https://www.youtube.com/feed/you?vlc_login=other",
            "https://www.youtube.com/feed/you?error=cancelled",
            "https://www.youtube.com/feed/you#other",
            "https://m.youtube.com/feed/you",
        ] {
            attempt.returned.url = invalid.into();
            assert!(!flow.returned(&attempt.destination, &attempt.returned));
        }
        attempt.returned.url = ACCOUNT_URL.into();
        attempt.returned.loader_id = "different-document".into();
        assert!(!flow.returned(&attempt.destination, &attempt.returned));
    }

    #[test]
    fn follows_a_redirect_stripping_the_marker_only_in_the_same_request() {
        for (request, loader, expected) in [
            ("return-request", "new-document", true),
            ("other-request", "new-document", false),
            ("return-request", "other-document", false),
        ] {
            let mut attempt = Attempt::new();
            let mut flow = LoginFlow::Waiting;
            flow.document(&attempt.destination, &attempt.google);
            attempt.redirected(&mut flow, "https://accounts.google.com/SetSID");
            attempt.returned.loader_id = loader.into();
            attempt.navigate(&mut flow, request, &attempt.returned.url, ACCOUNT_URL);
            attempt.returned.url = ACCOUNT_URL.into();
            flow.document(&attempt.destination, &attempt.returned);
            assert_eq!(
                flow.returned(&attempt.destination, &attempt.returned),
                expected
            );
        }
    }

    #[test]
    fn a_clean_url_does_not_prove_a_login_on_its_own() {
        let mut attempt = Attempt::new();
        attempt.returned.url = ACCOUNT_URL.into();
        let mut flow = LoginFlow::Waiting;
        attempt.redirected(&mut flow, "https://accounts.google.com/SetSID");
        assert!(!flow.returned(&attempt.destination, &attempt.returned));

        flow.document(&attempt.destination, &attempt.google);
        flow.document(&attempt.destination, &attempt.returned);
        assert!(!flow.returned(&attempt.destination, &attempt.returned));

        flow.document(&attempt.destination, &attempt.google);
        attempt.callback = Attempt::new().callback;
        attempt.redirected(&mut flow, "https://accounts.google.com/SetSID");
        assert!(!flow.returned(&attempt.destination, &attempt.returned));
    }

    #[test]
    fn saved_session_and_cancellation_cannot_close_the_browser() {
        let attempt = Attempt::new();
        let mut flow = LoginFlow::Waiting;
        attempt.redirected(&mut flow, "https://accounts.youtube.com/SetSID");
        assert!(!flow.returned(&attempt.destination, &attempt.returned));

        flow.document(&attempt.destination, &attempt.google);
        attempt.navigate(
            &mut flow,
            "cancel-request",
            "https://accounts.google.com/v3/signin/cancel",
            &attempt.callback,
        );
        attempt.navigate(
            &mut flow,
            "cancel-request",
            &attempt.callback,
            &attempt.returned.url,
        );
        assert!(!flow.returned(&attempt.destination, &attempt.returned));

        flow.document(&attempt.destination, &attempt.google);
        flow.document(&attempt.destination, &attempt.returned);
        assert!(!flow.returned(&attempt.destination, &attempt.returned));
    }

    #[test]
    fn unrelated_attempts_and_failed_callbacks_do_not_establish_a_return() {
        let attempt = Attempt::new();
        let other = Attempt::new();
        let mut flow = LoginFlow::Waiting;
        flow.document(&attempt.destination, &other.google);
        attempt.redirected(&mut flow, "https://accounts.google.com/SetSID");
        assert!(!flow.returned(&attempt.destination, &attempt.returned));

        flow.document(&attempt.destination, &attempt.google);
        attempt.navigate(
            &mut flow,
            "failed-request",
            "https://accounts.google.com/SetSID",
            &attempt.callback,
        );
        attempt.navigate(
            &mut flow,
            "failed-request",
            &attempt.callback,
            "https://www.youtube.com/oops",
        );
        assert!(!flow.returned(&attempt.destination, &attempt.returned));
    }

    #[test]
    fn requires_a_signed_in_youtube_document_without_requiring_a_channel() {
        let attempt = Attempt::new();
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let frame = json!({ "frameTree": { "frame": {
            "id": attempt.returned.id,
            "loaderId": attempt.returned.loader_id,
            // The same document can drop the attempt query before the next poll.
            "url": ACCOUNT_URL,
        } }});
        let mut navigated_away = frame.clone();
        navigated_away["frameTree"]["frame"]["loaderId"] = json!("different-loader");
        let server = std::thread::spawn(move || {
            let mut socket = accept(listener.accept().unwrap().0).unwrap();
            for (method, result) in [
                ("Page.getFrameTree", frame.clone()),
                ("Runtime.evaluate", json!({ "result": { "value": false } })),
                ("Page.getFrameTree", frame.clone()),
                ("Runtime.evaluate", json!({ "result": { "value": true } })),
                ("Page.getFrameTree", navigated_away),
                ("Page.getFrameTree", frame.clone()),
                ("Runtime.evaluate", json!({ "result": { "value": true } })),
                ("Page.getFrameTree", frame),
            ] {
                let request: Value =
                    serde_json::from_str(socket.read().unwrap().to_text().unwrap()).unwrap();
                assert_eq!(request["method"], method);
                assert_eq!(request["sessionId"], "login-session");
                socket
                    .send(Message::Text(
                        json!({ "id": request["id"], "result": result })
                            .to_string()
                            .into(),
                    ))
                    .unwrap();
            }
        });
        let mut flow = LoginFlow::Waiting;
        flow.document(&attempt.destination, &attempt.google);
        attempt.redirected(&mut flow, "https://accounts.google.com/SetSID");
        let mut page = LoginPage {
            cdp: Cdp::connect((port, "/devtools/browser/abcdef".into())).unwrap(),
            attached: "login-session".into(),
            frame_id: attempt.returned.id,
            flow,
        };
        assert!(!page.completed(&attempt.destination).unwrap());
        assert!(!page.completed(&attempt.destination).unwrap());
        assert!(page.completed(&attempt.destination).unwrap());
        server.join().unwrap();
    }

    #[test]
    fn transfers_the_same_lock_only_after_reaping_the_login_process() {
        let profile = tempfile::tempdir().unwrap();
        let path = &profile.path().join("chrome");
        let profile_lock = lock_profile(path).unwrap();
        // A concurrent Unix spawn can retain a duplicate until exec closes it.
        #[cfg(unix)]
        let inherited_file = profile_lock.0.try_clone().unwrap();
        #[cfg(windows)]
        let process = std::process::Command::new("cmd.exe")
            .args(["/C", "exit 0"])
            .spawn()
            .unwrap();
        #[cfg(not(windows))]
        let process = std::process::Command::new("/bin/sh")
            .args(["-c", "exit 0"])
            .spawn()
            .unwrap();
        let mut chrome = Chrome {
            login: Some(LoginWindow {
                profile_lock,
                process,
                monitor: None,
            }),
            ..Chrome::default()
        };
        assert!(lock_profile(path).is_err());
        chrome.login.as_mut().unwrap().process.wait().unwrap();
        assert!(chrome.ready_for_restart().unwrap());
        assert!(lock_profile(path).is_err());
        let handed_off = chrome.take_exited_login().unwrap().unwrap();
        assert!(chrome.login.is_none());
        assert!(lock_profile(path).is_err());
        drop(handed_off);
        assert!(lock_profile(path).is_ok());
        #[cfg(unix)]
        drop(inherited_file);
    }
}
