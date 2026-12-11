use base64::{Engine as _, engine::general_purpose::STANDARD};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{State, ipc::Channel};
use tokio::{
    net::TcpStream,
    sync::{mpsc, oneshot},
    time::timeout,
};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async_with_config};
use tungstenite::{
    Error, Message, client::IntoClientRequest, http::HeaderValue, protocol::WebSocketConfig,
};

const LIVE_URL: &str = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const MODEL: &str = "models/gemini-transcribe-live-1";
const PCM_FORMAT: &str = "audio/pcm;rate=16000";
const OPEN_TIMEOUT: Duration = Duration::from_secs(8);
const WRITE_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_SESSION_DURATION: Duration = Duration::from_secs(10 * 60);
const MAX_AUDIO_BASE64_BYTES: usize = 64 * 1024;
const MAX_SERVER_MESSAGE_BYTES: usize = 512 * 1024;
const MAX_CONNECTIONS: usize = 2;
const MAX_PENDING_INPUTS: usize = 8;
const DISCONNECTED: &str = "Gemini Transcribe Live 1 の接続が切れました。";

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProbeError {
    InvalidSettings,
    AuthenticationFailed,
    RateLimited,
    Timeout,
    ConnectionFailed,
}

impl ProbeError {
    fn from_status(status: u16) -> Self {
        match status {
            400 => Self::InvalidSettings,
            401 | 403 => Self::AuthenticationFailed,
            408 | 504 => Self::Timeout,
            429 => Self::RateLimited,
            _ => Self::ConnectionFailed,
        }
    }

    fn message(self) -> &'static str {
        match self {
            Self::InvalidSettings => "Gemini Transcribe Live 1 の設定を確認してください。",
            Self::AuthenticationFailed => "Gemini Transcribe Live 1 の認証に失敗しました。",
            Self::RateLimited => "Gemini Transcribe Live 1 のリクエスト上限に達しました。",
            Self::Timeout => "Gemini Transcribe Live 1 の応答がタイムアウトしました。",
            Self::ConnectionFailed => DISCONNECTED,
        }
    }
}

impl From<Error> for ProbeError {
    fn from(error: Error) -> Self {
        match error {
            Error::Http(response) => Self::from_status(response.status().as_u16()),
            _ => Self::ConnectionFailed,
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Input {
    ActivityStart,
    Audio { data: String },
    ActivityEnd,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Delivery {
    Sent,
    NotSent,
}

impl Input {
    fn into_message(self) -> Result<Message, String> {
        let input = match self {
            Self::ActivityStart => json!({ "activityStart": {} }),
            Self::ActivityEnd => json!({ "activityEnd": {} }),
            Self::Audio { data } => {
                if data.is_empty()
                    || data.len() > MAX_AUDIO_BASE64_BYTES
                    || STANDARD
                        .decode(&data)
                        .map_or(true, |pcm| pcm.len() % 2 != 0)
                {
                    return Err("Gemini Transcribe Live 1 に送る音声形式が無効です。".into());
                }
                json!({ "audio": { "mimeType": PCM_FORMAT, "data": data } })
            }
        };
        Ok(Message::text(json!({ "realtimeInput": input }).to_string()))
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Event {
    Final {
        text: String,
        after_activity_end: bool,
    },
    TurnComplete {
        after_activity_end: bool,
    },
    GoAway {
        time_left_ms: Option<u64>,
    },
    Closed {
        message: &'static str,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ServerMessage {
    setup_complete: Option<serde_json::Map<String, Value>>,
    server_content: Option<Content>,
    go_away: Option<GoAway>,
    error: Option<ServerError>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Content {
    input_transcription: Option<Transcription>,
    turn_complete: Option<bool>,
    generation_complete: Option<bool>,
}

#[derive(Deserialize)]
struct Transcription {
    #[serde(default)]
    text: String,
    finished: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoAway {
    time_left: Option<String>,
}

#[derive(Deserialize)]
struct ServerError {
    code: Option<u16>,
}

fn go_away_time(time_left: &str) -> Option<u64> {
    let seconds = time_left.strip_suffix('s')?.parse::<f64>().ok()?;
    let duration = Duration::try_from_secs_f64(seconds).ok()?;
    let millis = u64::try_from(duration.as_millis()).ok()?;
    (duration <= MAX_SESSION_DURATION).then_some(millis)
}

impl ServerMessage {
    fn events(self, after_activity_end: bool) -> impl Iterator<Item = Event> {
        let complete = self
            .server_content
            .as_ref()
            .is_some_and(|content| {
                content.turn_complete == Some(true) || content.generation_complete == Some(true)
            })
            .then_some(Event::TurnComplete { after_activity_end });
        let final_text = self
            .server_content
            .and_then(|content| content.input_transcription)
            .filter(|transcription| transcription.finished != Some(false))
            .map(|transcription| Event::Final {
                text: transcription.text,
                after_activity_end,
            });
        let go_away = self.go_away.map(|go_away| Event::GoAway {
            time_left_ms: go_away.time_left.as_deref().and_then(go_away_time),
        });
        final_text.into_iter().chain(complete).chain(go_away)
    }
}

fn setup_message(language: &str) -> Message {
    Message::text(
        json!({ "setup": {
            "model": MODEL,
            "generationConfig": { "responseModalities": ["TEXT"] },
            "realtimeInputConfig": { "automaticActivityDetection": { "disabled": true } },
            "inputAudioTranscription": { "mode": "SMART", "languageCodes": [language] }
        } })
        .to_string(),
    )
}

async fn connect(api_key: &str, language: &str) -> Result<Socket, ProbeError> {
    if api_key.trim().is_empty() || language.trim().is_empty() {
        return Err(ProbeError::InvalidSettings);
    }
    let mut request = LIVE_URL.into_client_request()?;
    let mut key = HeaderValue::from_str(api_key).map_err(|_| ProbeError::InvalidSettings)?;
    key.set_sensitive(true);
    request.headers_mut().insert("x-goog-api-key", key);
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_SERVER_MESSAGE_BYTES))
        .max_frame_size(Some(MAX_SERVER_MESSAGE_BYTES));
    timeout(OPEN_TIMEOUT, async {
        let (mut socket, _) = connect_async_with_config(request, Some(config), true).await?;
        socket.send(setup_message(language)).await?;
        loop {
            if read_server_message(&mut socket)
                .await?
                .setup_complete
                .is_some()
            {
                return Ok(socket);
            }
        }
    })
    .await
    .map_err(|_| ProbeError::Timeout)?
}

async fn read_server_message<S>(
    socket: &mut WebSocketStream<S>,
) -> Result<ServerMessage, ProbeError>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    while let Some(message) = socket.next().await {
        let message = message?;
        let bytes = match &message {
            Message::Text(text) => text.as_bytes(),
            Message::Binary(bytes) => bytes.as_ref(),
            Message::Close(_) => break,
            _ => continue,
        };
        let response: ServerMessage =
            serde_json::from_slice(bytes).map_err(|_| ProbeError::ConnectionFailed)?;
        if let Some(error) = response.error {
            return Err(error
                .code
                .map_or(ProbeError::ConnectionFailed, ProbeError::from_status));
        }
        return Ok(response);
    }
    Err(ProbeError::ConnectionFailed)
}

pub async fn verify(api_key: &str) -> Result<(), ProbeError> {
    let mut socket = connect(api_key, "ja-JP").await?;
    let _ = timeout(WRITE_TIMEOUT, socket.close(None)).await;
    Ok(())
}

struct Outbound {
    message: Message,
    activity_ended: Option<bool>,
    sent: oneshot::Sender<Result<(), ProbeError>>,
}

struct Session {
    inputs: mpsc::Sender<Outbound>,
    cancel: oneshot::Sender<()>,
}

#[derive(Clone, Default)]
pub struct Sessions(Arc<Mutex<HashMap<String, Session>>>);

impl Sessions {
    fn remove_if_current(&self, session_id: &str, inputs: &mpsc::Sender<Outbound>) {
        if let Ok(mut sessions) = self.0.lock()
            && sessions
                .get(session_id)
                .is_some_and(|session| session.inputs.same_channel(inputs))
        {
            sessions.remove(session_id);
        }
    }
}

async fn run_session<S>(
    socket: &mut WebSocketStream<S>,
    inputs: &mut mpsc::Receiver<Outbound>,
    events: &Channel<Event>,
) -> Result<(), ProbeError>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let mut after_activity_end = false;
    loop {
        tokio::select! {
            // Attribute already-readable transcripts to the current activity phase.
            biased;
            response = read_server_message(socket) => {
                for event in response?.events(after_activity_end) {
                    events.send(event).map_err(|_| ProbeError::ConnectionFailed)?;
                }
            }
            input = inputs.recv() => {
                let Some(Outbound { message, activity_ended, sent }) = input else { return Ok(()); };
                let result = timeout(WRITE_TIMEOUT, socket.send(message)).await
                    .map_err(|_| ProbeError::Timeout)
                    .and_then(|result| result.map_err(ProbeError::from));
                let _ = sent.send(result);
                result?;
                if let Some(ended) = activity_ended {
                    after_activity_end = ended;
                }
            }
        }
    }
}

#[tauri::command]
pub async fn gemini_live_open(
    sessions: State<'_, Sessions>,
    session_id: String,
    api_key: String,
    language: String,
    events: Channel<Event>,
) -> Result<(), String> {
    if session_id.is_empty() || session_id.len() > 64 {
        return Err("Gemini Transcribe Live 1 の接続 ID が無効です。".into());
    }
    let sessions = sessions.inner().clone();
    let (inputs, mut outgoing) = mpsc::channel(MAX_PENDING_INPUTS);
    let (cancel, mut cancelled) = oneshot::channel();
    {
        let mut registered = sessions.0.lock().map_err(|_| DISCONNECTED)?;
        if registered.len() >= MAX_CONNECTIONS || registered.contains_key(&session_id) {
            return Err("Gemini Transcribe Live 1 の接続を準備できませんでした。".into());
        }
        registered.insert(
            session_id.clone(),
            Session {
                inputs: inputs.clone(),
                cancel,
            },
        );
    }
    let socket = tokio::select! {
        biased;
        _ = &mut cancelled => Err(ProbeError::ConnectionFailed),
        result = connect(&api_key, &language) => result,
    };
    let mut socket = match socket {
        Ok(socket) => socket,
        Err(error) => {
            sessions.remove_if_current(&session_id, &inputs);
            return Err(error.message().into());
        }
    };
    tauri::async_runtime::spawn(async move {
        let result = tokio::select! {
            biased;
            _ = &mut cancelled => Ok(()),
            result = run_session(&mut socket, &mut outgoing, &events) => result,
        };
        sessions.remove_if_current(&session_id, &inputs);
        if let Err(error) = result {
            let _ = events.send(Event::Closed {
                message: error.message(),
            });
        }
    });
    Ok(())
}

#[tauri::command]
pub async fn gemini_live_send(
    sessions: State<'_, Sessions>,
    session_id: String,
    input: Input,
) -> Result<Delivery, String> {
    let activity_ended = match input {
        Input::ActivityStart => Some(false),
        Input::Audio { .. } => None,
        Input::ActivityEnd => Some(true),
    };
    let message = input.into_message()?;
    let (sent, result) = oneshot::channel();
    {
        let registered = sessions.0.lock().map_err(|_| DISCONNECTED)?;
        let Some(session) = registered.get(&session_id) else {
            return Ok(Delivery::NotSent);
        };
        if session
            .inputs
            .try_send(Outbound {
                message,
                activity_ended,
                sent,
            })
            .is_err()
        {
            return Ok(Delivery::NotSent);
        }
    }
    result
        .await
        .map_err(|_| DISCONNECTED)?
        .map(|()| Delivery::Sent)
        .map_err(|error| error.message().into())
}

#[tauri::command]
pub fn gemini_live_close(sessions: State<'_, Sessions>, session_id: String) -> Result<(), String> {
    if let Some(session) = sessions
        .0
        .lock()
        .map_err(|_| DISCONNECTED)?
        .remove(&session_id)
    {
        let _ = session.cancel.send(());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_message(message: &Message) -> Value {
        serde_json::from_str(message.to_text().unwrap()).unwrap()
    }

    #[test]
    fn uses_smart_manual_vad_with_the_chosen_language_and_pcm_format() {
        let setup = parse_message(&setup_message("ja-JP"));
        assert_eq!(setup["setup"]["model"], "models/gemini-transcribe-live-1");
        assert_eq!(
            setup["setup"]["generationConfig"]["responseModalities"],
            json!(["TEXT"])
        );
        assert_eq!(
            setup["setup"]["realtimeInputConfig"]["automaticActivityDetection"]["disabled"],
            true
        );
        assert_eq!(
            setup["setup"]["inputAudioTranscription"],
            json!({ "mode": "SMART", "languageCodes": ["ja-JP"] })
        );
        assert_eq!(
            parse_message(&Input::ActivityStart.into_message().unwrap()),
            json!({"realtimeInput":{"activityStart":{}}})
        );
        assert_eq!(
            parse_message(
                &Input::Audio {
                    data: "AAA=".into()
                }
                .into_message()
                .unwrap()
            ),
            json!({"realtimeInput":{"audio":{"mimeType":"audio/pcm;rate=16000","data":"AAA="}}})
        );
        assert_eq!(
            parse_message(&Input::ActivityEnd.into_message().unwrap()),
            json!({"realtimeInput":{"activityEnd":{}}})
        );
        assert!(
            Input::Audio {
                data: "AA==".into()
            }
            .into_message()
            .is_err()
        );
    }

    #[tokio::test]
    async fn reads_binary_and_text_messages_without_forwarding_interim_transcripts() {
        let (client, server) = tokio::io::duplex(4096);
        let mut client =
            WebSocketStream::from_raw_socket(client, tungstenite::protocol::Role::Client, None)
                .await;
        let mut server =
            WebSocketStream::from_raw_socket(server, tungstenite::protocol::Role::Server, None)
                .await;
        server
            .send(Message::binary(br#"{"setupComplete":{}}"#.to_vec()))
            .await
            .unwrap();
        assert!(
            read_server_message(&mut client)
                .await
                .unwrap()
                .setup_complete
                .is_some()
        );
        server.send(Message::text(r#"{"serverContent":{"interimInputTranscription":{"text":"暫定"},"inputTranscription":{"text":"未確定","finished":false}}}"#)).await.unwrap();
        assert_eq!(
            read_server_message(&mut client)
                .await
                .unwrap()
                .events(false)
                .next(),
            None
        );
        server.send(Message::text(r#"{"serverContent":{"inputTranscription":{"text":"確定した文"},"turnComplete":true},"goAway":{"timeLeft":"2.250s"}}"#)).await.unwrap();
        assert_eq!(
            read_server_message(&mut client)
                .await
                .unwrap()
                .events(true)
                .collect::<Vec<_>>(),
            vec![
                Event::Final {
                    text: "確定した文".into(),
                    after_activity_end: true,
                },
                Event::TurnComplete {
                    after_activity_end: true,
                },
                Event::GoAway {
                    time_left_ms: Some(2_250)
                }
            ]
        );
        server
            .send(Message::text(
                r#"{"serverContent":{"inputTranscription":{}},"goAway":{"timeLeft":"-2s"}}"#,
            ))
            .await
            .unwrap();
        assert_eq!(
            read_server_message(&mut client)
                .await
                .unwrap()
                .events(false)
                .collect::<Vec<_>>(),
            vec![
                Event::Final {
                    text: String::new(),
                    after_activity_end: false,
                },
                Event::GoAway { time_left_ms: None }
            ]
        );
        server.close(None).await.unwrap();
        assert_eq!(
            read_server_message(&mut client).await.err(),
            Some(ProbeError::ConnectionFailed)
        );
    }

    #[tokio::test]
    async fn final_events_track_activity_transitions_written_to_the_socket() {
        let (client, server) = tokio::io::duplex(4096);
        let mut client =
            WebSocketStream::from_raw_socket(client, tungstenite::protocol::Role::Client, None)
                .await;
        let mut server =
            WebSocketStream::from_raw_socket(server, tungstenite::protocol::Role::Server, None)
                .await;
        let (inputs, mut outgoing) = mpsc::channel(1);
        let (observed, mut events) = mpsc::unbounded_channel();
        let channel = Channel::new(move |message| {
            let _ = observed.send(message.deserialize::<Value>().unwrap());
            Ok(())
        });
        let worker =
            tokio::spawn(async move { run_session(&mut client, &mut outgoing, &channel).await });
        timeout(Duration::from_secs(2), async {
            for (input, event_type, ended) in [
                (Input::ActivityEnd, "activityEnd", true),
                (Input::ActivityStart, "activityStart", false),
            ] {
                let (sent, result) = oneshot::channel();
                inputs
                    .send(Outbound {
                        message: input.into_message().unwrap(),
                        activity_ended: Some(ended),
                        sent,
                    })
                    .await
                    .ok()
                    .unwrap();
                result.await.unwrap().unwrap();
                let message = server.next().await.unwrap().unwrap();
                assert_eq!(
                    parse_message(&message)["realtimeInput"][event_type],
                    json!({})
                );
                server
                    .send(Message::text(
                        r#"{"serverContent":{"inputTranscription":{"text":"確定した文"}}}"#,
                    ))
                    .await
                    .unwrap();
                assert_eq!(
                    events.recv().await.unwrap(),
                    json!({ "type": "final", "text": "確定した文", "afterActivityEnd": ended })
                );
            }
            drop(inputs);
            assert_eq!(worker.await.unwrap(), Ok(()));
        })
        .await
        .unwrap();
    }
}
