use crate::{
    gemini_live::{self, ProbeError},
    scoring::{self, Engine, ScoreError, ScoreRequest},
};
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tauri_plugin_http::reqwest::{self, Response, StatusCode};
use url::Url;

const TIMEOUT: Duration = Duration::from_secs(5);
const MAX_METADATA_BYTES: usize = 64 * 1024;
const GROK_KEY_INFO: &str = "https://api.x.ai/v1/api-key";

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Service {
    #[serde(rename = "gemini-live")]
    GeminiLive,
    Grok,
    Gemini,
    Openai,
}

impl Service {
    pub const COUNT: usize = 4;

    pub fn index(self) -> usize {
        match self {
            Self::GeminiLive => 0,
            Self::Grok => 1,
            Self::Gemini => 2,
            Self::Openai => 3,
        }
    }
}

#[derive(Clone, Deserialize, PartialEq)]
#[serde(
    tag = "service",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum Config {
    #[serde(rename = "gemini-live")]
    GeminiLive {
        api_key: String,
    },
    Grok {
        api_key: String,
    },
    Gemini {
        api_key: String,
    },
    Openai {
        api_key: String,
    },
}

impl Config {
    pub fn service(&self) -> Service {
        match self {
            Self::GeminiLive { .. } => Service::GeminiLive,
            Self::Grok { .. } => Service::Grok,
            Self::Gemini { .. } => Service::Gemini,
            Self::Openai { .. } => Service::Openai,
        }
    }

    pub fn normalized(self) -> Self {
        match self {
            Self::GeminiLive { api_key } => Self::GeminiLive {
                api_key: api_key.trim().into(),
            },
            Self::Grok { api_key } => Self::Grok {
                api_key: api_key.trim().into(),
            },
            Self::Gemini { api_key } => Self::Gemini {
                api_key: api_key.trim().into(),
            },
            Self::Openai { api_key } => Self::Openai {
                api_key: api_key.trim().into(),
            },
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Verification {
    Authenticated,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TestResult {
    Authenticated,
    ConnectionFailed,
    AuthenticationFailed,
    InvalidSettings,
    Timeout,
    RateLimited,
}

impl TestResult {
    pub fn verification(self) -> Option<Verification> {
        match self {
            Self::Authenticated => Some(Verification::Authenticated),
            _ => None,
        }
    }
}

struct Probe<'a> {
    url: Url,
    key: &'a str,
}

impl<'a> Probe<'a> {
    fn new(key: &'a str) -> Result<Self, TestResult> {
        if key.is_empty() {
            return Err(TestResult::InvalidSettings);
        }
        let url = Url::parse(GROK_KEY_INFO).map_err(|_| TestResult::InvalidSettings)?;
        Ok(Self { url, key })
    }

    async fn run(self, client: &reqwest::Client) -> Result<TestResult, TestResult> {
        let response = client
            .get(self.url)
            .bearer_auth(self.key)
            .send()
            .await
            .map_err(request_error)?;
        let status = response.status();
        if matches!(
            status,
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN | StatusCode::BAD_REQUEST
        ) {
            return Ok(TestResult::AuthenticationFailed);
        }

        if status == StatusCode::TOO_MANY_REQUESTS {
            return Ok(TestResult::RateLimited);
        }

        if !status.is_success() {
            return Ok(TestResult::ConnectionFailed);
        }

        let info: GrokKey = metadata(response).await?;
        if info.api_key_blocked || info.api_key_disabled || info.team_blocked {
            Ok(TestResult::AuthenticationFailed)
        } else {
            Ok(TestResult::Authenticated)
        }
    }
}

#[derive(Deserialize)]
struct GrokKey {
    api_key_blocked: bool,
    api_key_disabled: bool,
    team_blocked: bool,
}

async fn metadata<T: serde::de::DeserializeOwned>(mut response: Response) -> Result<T, TestResult> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(request_error)? {
        if bytes.len() + chunk.len() > MAX_METADATA_BYTES {
            return Err(TestResult::ConnectionFailed);
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| TestResult::ConnectionFailed)
}

fn request_error(error: reqwest::Error) -> TestResult {
    if error.is_timeout() {
        TestResult::Timeout
    } else if error.is_builder() {
        TestResult::InvalidSettings
    } else {
        TestResult::ConnectionFailed
    }
}

pub async fn check(config: &Config) -> TestResult {
    match config {
        Config::GeminiLive { api_key } => match gemini_live::verify(api_key).await {
            Ok(()) => TestResult::Authenticated,
            Err(ProbeError::InvalidSettings) => TestResult::InvalidSettings,
            Err(ProbeError::AuthenticationFailed) => TestResult::AuthenticationFailed,
            Err(ProbeError::Timeout) => TestResult::Timeout,
            Err(ProbeError::RateLimited) => TestResult::RateLimited,
            Err(ProbeError::ConnectionFailed) => TestResult::ConnectionFailed,
        },
        Config::Grok { api_key } => check_grok(api_key).await,
        Config::Gemini { api_key } => check_score(Engine::Gemini, api_key).await,
        Config::Openai { api_key } => check_score(Engine::Openai, api_key).await,
    }
}

async fn check_grok(api_key: &str) -> TestResult {
    let probe = match Probe::new(api_key) {
        Ok(probe) => probe,
        Err(result) => return result,
    };
    let Ok(client) = scoring::client(TIMEOUT) else {
        return TestResult::ConnectionFailed;
    };
    probe.run(&client).await.unwrap_or_else(|result| result)
}

async fn check_score(engine: Engine, api_key: &str) -> TestResult {
    let result = match ScoreRequest::new(engine, api_key) {
        Ok(request) => request.probe(TIMEOUT).await,
        Err(error) => Err(error),
    };
    match result {
        Ok(()) => TestResult::Authenticated,
        Err(ScoreError::Settings) => TestResult::InvalidSettings,
        Err(ScoreError::AuthenticationFailed) => TestResult::AuthenticationFailed,
        Err(ScoreError::Timeout) => TestResult::Timeout,
        Err(ScoreError::RateLimited) => TestResult::RateLimited,
        Err(ScoreError::InvalidResponse | ScoreError::RequestFailed) => {
            TestResult::ConnectionFailed
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader, Read, Write},
        net::{Ipv4Addr, TcpListener},
        thread,
    };

    fn mock_endpoint() -> (Url, TcpListener) {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let url = Url::parse(&format!(
            "http://{}/v1/api-key",
            listener.local_addr().unwrap()
        ))
        .unwrap();
        (url, listener)
    }

    fn mock_api(
        status: StatusCode,
        body: &'static str,
    ) -> (Url, thread::JoinHandle<(String, String)>) {
        let (url, listener) = mock_endpoint();
        let server = thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            stream.set_read_timeout(Some(TIMEOUT)).unwrap();
            let mut stream = BufReader::new(stream);
            let mut request = String::new();
            loop {
                let mut line = String::new();
                assert_ne!(stream.read_line(&mut line).unwrap(), 0);
                if line == "\r\n" {
                    break;
                }
                request.push_str(&line);
            }
            let request = request.to_ascii_lowercase();
            let length = request
                .lines()
                .find_map(|line| line.strip_prefix("content-length:"))
                .map_or(0, |length| length.trim().parse().unwrap());
            let mut request_body = vec![0; length];
            stream.read_exact(&mut request_body).unwrap();
            write!(
                stream.get_mut(),
                "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
            (request, String::from_utf8(request_body).unwrap())
        });
        (url, server)
    }

    #[test]
    fn uses_the_fixed_grok_key_metadata_endpoint() {
        let probe = Probe::new("grok-secret").unwrap();
        assert_eq!(probe.url.as_str(), GROK_KEY_INFO);
        assert_eq!(probe.key, "grok-secret");

        let missing = Config::Grok {
            api_key: String::new(),
        };
        assert_eq!(
            tauri::async_runtime::block_on(check(&missing)),
            TestResult::InvalidSettings
        );
    }

    #[test]
    fn rejects_retired_scoring_probes_and_missing_cloud_keys() {
        let old_probe = serde_json::json!({
            "service": "score",
            "endpoint": "https://example.com",
            "model": "test",
            "auth": "bearer",
            "apiKey": "fixture-key",
        });
        assert!(serde_json::from_value::<Config>(old_probe).is_err());
        assert!(serde_json::from_str::<Service>(r#""score""#).is_err());
        for config in [
            Config::Gemini {
                api_key: " ".into(),
            },
            Config::Openai {
                api_key: " ".into(),
            },
        ] {
            assert_eq!(
                tauri::async_runtime::block_on(check(&config.normalized())),
                TestResult::InvalidSettings
            );
        }
    }

    #[test]
    fn classifies_grok_key_status_and_authentication_evidence() {
        let cases = [
            (
                StatusCode::OK,
                r#"{"api_key_blocked":false,"api_key_disabled":false,"team_blocked":false}"#,
                TestResult::Authenticated,
            ),
            (
                StatusCode::OK,
                r#"{"api_key_blocked":false,"api_key_disabled":true,"team_blocked":false}"#,
                TestResult::AuthenticationFailed,
            ),
            (StatusCode::OK, "OK", TestResult::ConnectionFailed),
            (
                StatusCode::BAD_REQUEST,
                "",
                TestResult::AuthenticationFailed,
            ),
            (
                StatusCode::UNAUTHORIZED,
                "",
                TestResult::AuthenticationFailed,
            ),
            (StatusCode::FORBIDDEN, "", TestResult::AuthenticationFailed),
            (
                StatusCode::TOO_MANY_REQUESTS,
                "busy",
                TestResult::RateLimited,
            ),
            (
                StatusCode::SERVICE_UNAVAILABLE,
                "busy",
                TestResult::ConnectionFailed,
            ),
        ];
        for (status, response, expected) in cases {
            let (url, server) = mock_api(status, response);
            let probe = Probe {
                url,
                key: "fixture-key",
            };
            let client = scoring::client(TIMEOUT).unwrap();
            assert_eq!(
                tauri::async_runtime::block_on(probe.run(&client)).unwrap_or_else(|error| error),
                expected,
                "HTTP {status}"
            );
            let (request, body) = server.join().unwrap();
            assert!(request.starts_with("get /v1/api-key http/1.1"));
            assert!(request.contains("authorization: bearer fixture-key"));
            assert!(body.is_empty());
        }
    }

    #[test]
    fn reports_timeout_when_grok_does_not_respond() {
        let (url, _listener) = mock_endpoint();
        let probe = Probe {
            url,
            key: "fixture-key",
        };
        let client = scoring::client(Duration::from_millis(100)).unwrap();
        assert_eq!(
            tauri::async_runtime::block_on(probe.run(&client)),
            Err(TestResult::Timeout)
        );
    }
}
