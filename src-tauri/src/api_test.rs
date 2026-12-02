use crate::jev;
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tauri_plugin_http::reqwest::{self, Method, Response, StatusCode, header::ALLOW};
use url::Url;

const TIMEOUT: Duration = Duration::from_secs(5);
const MAX_METADATA_BYTES: usize = 64 * 1024;
const GOOGLE_DISCOVERY: &str = "https://speech.googleapis.com/$discovery/rest?version=v1";
const GROK_KEY_INFO: &str = "https://api.x.ai/v1/api-key";
const TYPESAFE_MODELS: &str = "https://api.typesafe.ai/v1/models";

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
    Google,
    Grok,
    Score,
}

impl Service {
    pub fn index(self) -> usize {
        match self {
            Self::Google => 0,
            Self::Grok => 1,
            Self::Score => 2,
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
    Google {
        api_key: String,
    },
    Grok {
        api_key: String,
    },
    Score {
        endpoint: String,
        auth: Auth,
        api_key: String,
    },
}

impl Config {
    pub fn service(&self) -> Service {
        match self {
            Self::Google { .. } => Service::Google,
            Self::Grok { .. } => Service::Grok,
            Self::Score { .. } => Service::Score,
        }
    }

    pub fn normalized(self) -> Self {
        match self {
            Self::Google { api_key } => Self::Google {
                api_key: api_key.trim().into(),
            },
            Self::Grok { api_key } => Self::Grok {
                api_key: api_key.trim().into(),
            },
            Self::Score {
                endpoint,
                auth,
                api_key,
            } => Self::Score {
                endpoint: endpoint.trim().into(),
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

#[derive(Clone, Copy)]
enum ProbeKind {
    GoogleDiscovery,
    GrokKey,
    TypeSafeModels,
    ScoreHead,
}

struct Probe<'a> {
    kind: ProbeKind,
    url: Url,
    key: Option<&'a str>,
}

impl<'a> Probe<'a> {
    fn new(config: &'a Config) -> Result<Self, TestResult> {
        let from_url = |value| Url::parse(value).map_err(|_| TestResult::InvalidSettings);
        let (kind, url, key) = match config {
            Config::Google { api_key } if !api_key.is_empty() => (
                ProbeKind::GoogleDiscovery,
                from_url(GOOGLE_DISCOVERY)?,
                None,
            ),
            Config::Grok { api_key } if !api_key.is_empty() => (
                ProbeKind::GrokKey,
                from_url(GROK_KEY_INFO)?,
                Some(api_key.as_str()),
            ),
            Config::Score {
                endpoint,
                auth,
                api_key,
            } if *auth == Auth::None || !api_key.is_empty() => {
                let url = jev::endpoint(endpoint).map_err(|_| TestResult::InvalidSettings)?;
                if *auth == Auth::Bearer && url.as_str() == jev::DEFAULT_ENDPOINT {
                    (
                        ProbeKind::TypeSafeModels,
                        from_url(TYPESAFE_MODELS)?,
                        Some(api_key.as_str()),
                    )
                } else {
                    (
                        ProbeKind::ScoreHead,
                        url,
                        (*auth == Auth::Bearer).then_some(api_key.as_str()),
                    )
                }
            }
            _ => return Err(TestResult::InvalidSettings),
        };
        Ok(Self { kind, url, key })
    }

    async fn run(self, client: &reqwest::Client) -> Result<TestResult, TestResult> {
        let method = match self.kind {
            ProbeKind::ScoreHead => Method::HEAD,
            _ => Method::GET,
        };
        let mut request = client.request(method, self.url);
        if let Some(key) = self.key {
            request = request.bearer_auth(key);
        }
        let response = request.send().await.map_err(request_error)?;
        let status = response.status();
        if self.key.is_some()
            && (matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN)
                || (matches!(self.kind, ProbeKind::GrokKey) && status == StatusCode::BAD_REQUEST))
        {
            return Ok(TestResult::AuthenticationFailed);
        }

        let post_only = status == StatusCode::METHOD_NOT_ALLOWED
            && response.headers().get_all(ALLOW).iter().any(|value| {
                value
                    .to_str()
                    .is_ok_and(|value| value.split(',').any(|method| method.trim() == "POST"))
            });
        if matches!(self.kind, ProbeKind::ScoreHead) && (status.is_success() || post_only) {
            return Ok(TestResult::Connected);
        }
        if !status.is_success() {
            return Ok(TestResult::ConnectionFailed);
        }

        match self.kind {
            ProbeKind::GoogleDiscovery => Ok(TestResult::Connected),
            ProbeKind::GrokKey => {
                let info: GrokKey = metadata(response).await?;
                if info.api_key_blocked || info.api_key_disabled || info.team_blocked {
                    Ok(TestResult::AuthenticationFailed)
                } else {
                    Ok(TestResult::Authenticated)
                }
            }
            ProbeKind::TypeSafeModels => {
                let info: TypeSafeModels = metadata(response).await?;
                if info.models.iter().all(|model| !model.name.is_empty()) {
                    Ok(TestResult::Authenticated)
                } else {
                    Ok(TestResult::ConnectionFailed)
                }
            }
            ProbeKind::ScoreHead => Ok(TestResult::Connected),
        }
    }
}

#[derive(Deserialize)]
struct GrokKey {
    api_key_blocked: bool,
    api_key_disabled: bool,
    team_blocked: bool,
}

#[derive(Deserialize)]
struct TypeSafeModels {
    models: Vec<TypeSafeModel>,
}

#[derive(Deserialize)]
struct TypeSafeModel {
    name: String,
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
    let probe = match Probe::new(config) {
        Ok(probe) => probe,
        Err(result) => return result,
    };
    let Ok(client) = jev::client(probe.url.scheme() == "http", TIMEOUT) else {
        return TestResult::ConnectionFailed;
    };
    probe.run(&client).await.unwrap_or_else(|result| result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader, Write},
        net::{Ipv4Addr, TcpListener},
        thread,
    };

    fn mock_api(
        status: &'static str,
        headers: String,
        body: &'static str,
    ) -> (Url, thread::JoinHandle<String>) {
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
            write!(
                stream.get_mut(),
                "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: {}\r\n{headers}\r\n{body}",
                body.len()
            )
            .unwrap();
            request.to_ascii_lowercase()
        });
        (url, server)
    }

    #[test]
    fn uses_only_fixed_free_metadata_endpoints_for_supported_providers() {
        let google = Config::Google {
            api_key: "google-secret".into(),
        };
        let probe = Probe::new(&google).unwrap();
        assert_eq!(probe.url.as_str(), GOOGLE_DISCOVERY);
        assert_eq!(probe.key, None);

        let grok = Config::Grok {
            api_key: "grok-secret".into(),
        };
        let probe = Probe::new(&grok).unwrap();
        assert_eq!(probe.url.as_str(), GROK_KEY_INFO);
        assert_eq!(probe.key, Some("grok-secret"));

        let score = Config::Score {
            endpoint: jev::DEFAULT_ENDPOINT.into(),
            auth: Auth::Bearer,
            api_key: "score-secret".into(),
        };
        let probe = Probe::new(&score).unwrap();
        assert_eq!(probe.url.as_str(), TYPESAFE_MODELS);
        assert_eq!(probe.key, Some("score-secret"));

        let missing = Config::Google {
            api_key: String::new(),
        };
        assert_eq!(
            tauri::async_runtime::block_on(check(&missing)),
            TestResult::InvalidSettings
        );
    }

    #[test]
    fn custom_scoring_probe_sends_no_content_and_distinguishes_authentication_failure() {
        let cases = [
            (
                Auth::None,
                "405 Method Not Allowed",
                "Allow: POST\r\n",
                TestResult::Connected,
            ),
            (
                Auth::None,
                "500 Internal Server Error",
                "",
                TestResult::ConnectionFailed,
            ),
            (Auth::Bearer, "200 OK", "", TestResult::Connected),
            (
                Auth::Bearer,
                "401 Unauthorized",
                "",
                TestResult::AuthenticationFailed,
            ),
            (
                Auth::Bearer,
                "405 Method Not Allowed",
                "Allow: GET\r\n",
                TestResult::ConnectionFailed,
            ),
        ];
        for (auth, status, headers, expected) in cases {
            let (url, server) = mock_api(status, headers.into(), "");
            let config = Config::Score {
                endpoint: url.into(),
                auth,
                api_key: "fixture-key".into(),
            }
            .normalized();
            assert_eq!(tauri::async_runtime::block_on(check(&config)), expected);
            let request = server.join().unwrap();
            assert!(request.starts_with("head /v1/systemone http/1.1"));
            assert!(!request.contains("content-type:"));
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
                ProbeKind::GrokKey,
                r#"{"api_key_blocked":false,"api_key_disabled":false,"team_blocked":false}"#,
                TestResult::Authenticated,
            ),
            (
                ProbeKind::GrokKey,
                r#"{"api_key_blocked":false,"api_key_disabled":true,"team_blocked":false}"#,
                TestResult::AuthenticationFailed,
            ),
            (ProbeKind::GrokKey, "OK", TestResult::ConnectionFailed),
            (
                ProbeKind::TypeSafeModels,
                r#"{"models":[{"name":"jev-latest"}]}"#,
                TestResult::Authenticated,
            ),
            (
                ProbeKind::TypeSafeModels,
                "OK",
                TestResult::ConnectionFailed,
            ),
        ];
        for (kind, response, expected) in cases {
            let (url, server) = mock_api("200 OK", String::new(), response);
            let probe = Probe {
                kind,
                url,
                key: Some("fixture-key"),
            };
            let client = jev::client(true, TIMEOUT).unwrap();
            assert_eq!(
                tauri::async_runtime::block_on(probe.run(&client)).unwrap_or_else(|error| error),
                expected
            );
            let request = server.join().unwrap();
            assert!(request.starts_with("get /v1/systemone http/1.1"));
            assert!(request.contains("authorization: bearer fixture-key"));
        }
    }
}
