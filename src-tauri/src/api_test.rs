use crate::{
    gemini_live::{self, ProbeError},
    jev::{self, Engine, ScoreError, ScoreRequest},
};
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tauri_plugin_http::reqwest::{self, Response, StatusCode};
use url::Url;

const TIMEOUT: Duration = Duration::from_secs(5);
const MAX_METADATA_BYTES: usize = 64 * 1024;
const GROK_KEY_INFO: &str = "https://api.x.ai/v1/api-key";

#[derive(Clone, Copy, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Auth {
    #[default]
    Bearer,
    None,
}

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Service {
    #[serde(rename = "gemini-live")]
    GeminiLive,
    Grok,
    Score,
    Gemini,
    Openai,
}

impl Service {
    pub const COUNT: usize = 5;

    pub fn index(self) -> usize {
        match self {
            Self::GeminiLive => 0,
            Self::Grok => 1,
            Self::Score => 2,
            Self::Gemini => 3,
            Self::Openai => 4,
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
    Score {
        endpoint: String,
        model: String,
        auth: Auth,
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
            Self::Score { .. } => Service::Score,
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
            Self::Score {
                endpoint,
                model,
                auth,
                api_key,
            } => Self::Score {
                endpoint: endpoint.trim().into(),
                model: model.trim().into(),
                auth,
                api_key: if auth == Auth::Bearer {
                    api_key.trim().into()
                } else {
                    String::new()
                },
            },
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Verification {
    Authenticated,
    Connected,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TestResult {
    Authenticated,
    Connected,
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
            Self::Connected => Some(Verification::Connected),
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
        Config::Score {
            endpoint,
            model,
            auth,
            api_key,
        } => {
            let key = match auth {
                Auth::None => "",
                Auth::Bearer if api_key.is_empty() => return TestResult::InvalidSettings,
                Auth::Bearer => api_key,
            };
            check_score(Engine::TypeSafe, Some((endpoint, model)), key).await
        }
        Config::Gemini { api_key } => check_score(Engine::Gemini, None, api_key).await,
        Config::Openai { api_key } => check_score(Engine::Openai, None, api_key).await,
    }
}

async fn check_grok(api_key: &str) -> TestResult {
    let probe = match Probe::new(api_key) {
        Ok(probe) => probe,
        Err(result) => return result,
    };
    let Ok(client) = jev::client(false, TIMEOUT) else {
        return TestResult::ConnectionFailed;
    };
    probe.run(&client).await.unwrap_or_else(|result| result)
}

async fn check_score(
    engine: Engine,
    custom_connection: Option<(&str, &str)>,
    api_key: &str,
) -> TestResult {
    let result = match ScoreRequest::new(engine, custom_connection, api_key) {
        Ok(request) => request.probe(TIMEOUT).await,
        Err(error) => Err(error),
    };
    match result {
        Ok(true) => TestResult::Authenticated,
        Ok(false) => TestResult::Connected,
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

    fn mock_api(
        status: &'static str,
        headers: String,
        body: &'static str,
    ) -> (Url, thread::JoinHandle<(String, String)>) {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let url = Url::parse(&format!(
            "http://{}/v1/systemone",
            listener.local_addr().unwrap()
        ))
        .unwrap();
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
                "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: {}\r\n{headers}\r\n{body}",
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
    fn scoring_probe_requires_a_valid_score_and_sends_only_fictional_content() {
        const SCORE: &str = r#"{"answers":{"readout":{"type":"score","score":0.9}}}"#;
        let cases = [
            (Auth::None, "200 OK", SCORE, TestResult::Connected),
            (Auth::Bearer, "200 OK", SCORE, TestResult::Connected),
            (
                Auth::Bearer,
                "401 Unauthorized",
                "",
                TestResult::AuthenticationFailed,
            ),
            (
                Auth::Bearer,
                "429 Too Many Requests",
                SCORE,
                TestResult::RateLimited,
            ),
            (
                Auth::Bearer,
                "200 OK",
                r#"{"answers":{"readout":{"type":"score","score":1.9}}}"#,
                TestResult::ConnectionFailed,
            ),
        ];
        for (auth, status, response, expected) in cases {
            let (url, server) = mock_api(status, String::new(), response);
            let config = Config::Score {
                endpoint: url.into(),
                model: "custom-model".into(),
                auth,
                api_key: "fixture-key".into(),
            };
            assert_eq!(tauri::async_runtime::block_on(check(&config)), expected);
            let (request, body) = server.join().unwrap();
            let payload: serde_json::Value = serde_json::from_str(&body).unwrap();
            assert!(request.starts_with("post /v1/systemone http/1.1"));
            assert_eq!(payload["model"], "custom-model");
            assert_eq!(
                payload["state"],
                "足場を一段ずつ上がる場面で、先にどのスイッチを押せばよいですか？"
            );
            assert_eq!(
                payload["questions"]["readout"]["criteria"]
                    .as_array()
                    .unwrap()
                    .len(),
                2
            );
            assert_eq!(
                request.contains("authorization: bearer fixture-key"),
                auth == Auth::Bearer
            );
        }
    }

    #[test]
    fn rejects_redirects_without_contacting_the_new_destination() {
        let destination = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let headers = format!(
            "Location: http://{}/redirect\r\n",
            destination.local_addr().unwrap()
        );
        let (url, server) = mock_api("307 Temporary Redirect", headers, "");
        let config = Config::Score {
            endpoint: url.into(),
            model: "fixture-model".into(),
            auth: Auth::Bearer,
            api_key: "fixture-key".into(),
        };
        assert_eq!(
            tauri::async_runtime::block_on(check(&config)),
            TestResult::ConnectionFailed
        );
        assert!(
            server
                .join()
                .unwrap()
                .0
                .contains("authorization: bearer fixture-key")
        );
        destination.set_nonblocking(true).unwrap();
        assert_eq!(
            destination.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
    }

    #[test]
    fn requires_provider_authentication_evidence_and_rejects_disabled_grok_keys() {
        let cases = [
            (
                r#"{"api_key_blocked":false,"api_key_disabled":false,"team_blocked":false}"#,
                TestResult::Authenticated,
            ),
            (
                r#"{"api_key_blocked":false,"api_key_disabled":true,"team_blocked":false}"#,
                TestResult::AuthenticationFailed,
            ),
            ("OK", TestResult::ConnectionFailed),
        ];
        for (response, expected) in cases {
            let (url, server) = mock_api("200 OK", String::new(), response);
            let probe = Probe {
                url,
                key: "fixture-key",
            };
            let client = jev::client(true, TIMEOUT).unwrap();
            assert_eq!(
                tauri::async_runtime::block_on(probe.run(&client)).unwrap_or_else(|error| error),
                expected
            );
            let (request, body) = server.join().unwrap();
            assert!(request.starts_with("get /v1/systemone http/1.1"));
            assert!(request.contains("authorization: bearer fixture-key"));
            assert!(body.is_empty());
        }
    }
}
