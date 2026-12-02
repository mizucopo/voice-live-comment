use serde::Serialize;
use tauri::ipc::Channel;

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ModelStatus {
    Unsupported {
        reason: String,
    },
    #[cfg(target_os = "macos")]
    DownloadRequired,
    #[cfg(target_os = "macos")]
    Downloading,
    #[cfg(target_os = "macos")]
    Ready,
    #[cfg(target_os = "macos")]
    Failed,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum RecognitionEvent {
    #[cfg(target_os = "macos")]
    Ready,
    #[cfg(target_os = "macos")]
    Final { text: String, from: f64, to: f64 },
    #[cfg(target_os = "macos")]
    Error { message: String },
}

#[cfg(target_os = "macos")]
mod native {
    use std::{
        ffi::{CStr, c_char, c_void},
        ptr::NonNull,
        sync::Mutex,
    };

    use tauri::{async_runtime::channel, ipc::Channel};

    use super::{ModelStatus, RecognitionEvent};

    type Report = unsafe extern "C" fn(*mut c_void, i32, *const c_char, f64, f64);
    type Release = unsafe extern "C" fn(*mut c_void);

    unsafe extern "C" {
        fn vlc_apple_model(install: bool, context: *mut c_void, report: Report, release: Release);
        fn vlc_apple_start(context: *mut c_void, report: Report, release: Release) -> *mut c_void;
        fn vlc_apple_feed(handle: *mut c_void, samples: *const i16, count: isize) -> bool;
        fn vlc_apple_stop(
            handle: *mut c_void,
            context: *mut c_void,
            report: Option<Report>,
            release: Option<Release>,
        );
    }

    struct Listener(Box<dyn Fn(i32, String, f64, f64) + Send + Sync>);

    impl Listener {
        fn context(handler: impl Fn(i32, String, f64, f64) + Send + Sync + 'static) -> *mut c_void {
            Box::into_raw(Box::new(Self(Box::new(handler)))).cast()
        }
    }

    unsafe extern "C" fn report(
        ctx: *mut c_void,
        kind: i32,
        text: *const c_char,
        from: f64,
        to: f64,
    ) {
        // Swift's Listener owns ctx and keeps the C string alive for this call.
        let listener = unsafe { &*ctx.cast::<Listener>() };
        let text = unsafe { CStr::from_ptr(text) }
            .to_string_lossy()
            .into_owned();
        (listener.0)(kind, text, from, to);
    }

    unsafe extern "C" fn release(ctx: *mut c_void) {
        // Each context comes from Listener::context and is released once by Swift.
        drop(unsafe { Box::from_raw(ctx.cast::<Listener>()) });
    }

    pub async fn model(install: bool) -> Result<ModelStatus, String> {
        let (send, mut receive) = channel(1);
        let context = Listener::context(move |kind, reason, _, _| {
            let status = match kind {
                0 => ModelStatus::Unsupported { reason },
                1 => ModelStatus::DownloadRequired,
                2 => ModelStatus::Downloading,
                3 => ModelStatus::Ready,
                _ => ModelStatus::Failed,
            };
            let _ = send.try_send(status);
        });
        // Swift takes ownership of context, including when the runtime is unsupported.
        unsafe { vlc_apple_model(install, context, report, release) };
        receive
            .recv()
            .await
            .ok_or_else(|| "日本語モデルの状態を確認できませんでした。".into())
    }

    struct Session(Option<NonNull<c_void>>);

    // The Swift handle exposes a thread-safe stream continuation. Rust serializes feed and stop.
    unsafe impl Send for Session {}

    impl Session {
        fn start(events: Channel<RecognitionEvent>) -> Result<Self, String> {
            let context = Listener::context(move |kind, text, from, to| {
                let event = match kind {
                    5 => RecognitionEvent::Ready,
                    6 if from.is_finite() && to.is_finite() => {
                        RecognitionEvent::Final { text, from, to }
                    }
                    7 => RecognitionEvent::Error { message: text },
                    _ => return,
                };
                let _ = events.send(event);
            });
            // Swift takes ownership of context and returns one retained handle on success.
            let handle = unsafe { vlc_apple_start(context, report, release) };
            NonNull::new(handle)
                .map(|handle| Self(Some(handle)))
                .ok_or_else(|| "Apple（ローカル）には macOS 26 以降が必要です。".into())
        }

        fn feed(&self, samples: &[i16]) -> Result<(), String> {
            let handle = self.0.expect("active Apple speech session");
            // Swift copies the validated, nonempty slice before returning.
            let accepted = unsafe {
                vlc_apple_feed(handle.as_ptr(), samples.as_ptr(), samples.len() as isize)
            };
            if accepted {
                Ok(())
            } else {
                Err("Apple（ローカル）がマイク入力を処理できなくなりました。".into())
            }
        }

        async fn finish(mut self) -> Result<(), String> {
            let handle = self.0.take().expect("active Apple speech session");
            let (send, mut receive) = channel(1);
            let context = Listener::context(move |_, _, _, _| {
                let _ = send.try_send(());
            });
            // Swift consumes the handle and reports completion after its recognition task exits.
            unsafe { vlc_apple_stop(handle.as_ptr(), context, Some(report), Some(release)) };
            receive
                .recv()
                .await
                .ok_or_else(|| "Apple（ローカル）を停止できませんでした。".into())
        }
    }

    impl Drop for Session {
        fn drop(&mut self) {
            if let Some(handle) = self.0.take() {
                // Shutdown consumes the retained handle. There is no waiter during app exit.
                unsafe { vlc_apple_stop(handle.as_ptr(), std::ptr::null_mut(), None, None) };
            }
        }
    }

    #[derive(Default)]
    pub struct Native {
        recognition: Mutex<Recognition>,
    }

    #[derive(Default)]
    struct Recognition {
        revision: u32,
        session: Option<Session>,
    }

    impl Native {
        pub fn start(&self, events: Channel<RecognitionEvent>) -> Result<u32, String> {
            let mut active = super::super::lock(&self.recognition)?;
            if active.session.is_some() {
                return Err("Apple（ローカル）はすでに認識中です。".into());
            }
            active.session = Some(Session::start(events)?);
            active.revision = active.revision.wrapping_add(1);
            Ok(active.revision)
        }

        pub fn feed(&self, revision: u32, samples: &[i16]) -> Result<(), String> {
            if samples.is_empty() || samples.len() > 4096 {
                return Err("マイクから無効な音声データを受け取りました。".into());
            }
            let active = super::super::lock(&self.recognition)?;
            match &active.session {
                Some(session) if active.revision == revision => session.feed(samples),
                _ => Err("Apple（ローカル）の認識は終了しています。".into()),
            }
        }

        pub async fn stop(&self, revision: u32) -> Result<(), String> {
            let session = {
                let mut active = super::super::lock(&self.recognition)?;
                if active.revision != revision {
                    return Ok(());
                }
                active.session.take()
            };
            if let Some(session) = session {
                session.finish().await?;
            }
            Ok(())
        }

        pub fn shutdown(&self) {
            if let Ok(mut active) = self.recognition.lock() {
                active.session.take();
            }
        }
    }
}

#[cfg(target_os = "macos")]
pub use native::Native;
#[cfg(not(target_os = "macos"))]
#[derive(Default)]
pub struct Native {}

#[cfg(not(target_os = "macos"))]
const UNSUPPORTED: &str = "Apple（ローカル）は対応する Mac で利用できます。";

#[tauri::command]
pub async fn apple_model(install: bool) -> Result<ModelStatus, String> {
    #[cfg(target_os = "macos")]
    return native::model(install).await;
    #[cfg(not(target_os = "macos"))]
    {
        let _ = install;
        Ok(ModelStatus::Unsupported {
            reason: UNSUPPORTED.into(),
        })
    }
}

#[tauri::command]
pub fn apple_start(
    state: tauri::State<'_, Native>,
    events: Channel<RecognitionEvent>,
) -> Result<u32, String> {
    #[cfg(target_os = "macos")]
    return state.start(events);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (state, events);
        Err(UNSUPPORTED.into())
    }
}

#[tauri::command]
pub fn apple_feed(
    state: tauri::State<'_, Native>,
    revision: u32,
    samples: Vec<i16>,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    return state.feed(revision, &samples);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (state, revision, samples);
        Err(UNSUPPORTED.into())
    }
}

#[tauri::command]
pub async fn apple_stop(state: tauri::State<'_, Native>, revision: u32) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    return state.stop(revision).await;
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (state, revision);
        Err(UNSUPPORTED.into())
    }
}
