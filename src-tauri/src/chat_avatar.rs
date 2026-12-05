use std::{io::Cursor, sync::LazyLock, time::Duration};
use tauri::{WebviewWindow, ipc::Response};
use tauri_plugin_http::reqwest::{self, Client, StatusCode, header};
use url::Url;

const MAX_URL_BYTES: usize = 512;
pub(crate) const MAX_IMAGE_BYTES: usize = 64 * 1024;
const SAVED_IMAGE_EDGE: u32 = 32;
const UNAVAILABLE: &str = "プロフィール画像を取得できません。";

static CLIENT: LazyLock<Result<Client, reqwest::Error>> = LazyLock::new(|| {
    Client::builder()
        .https_only(true)
        .no_proxy()
        .cookie_store(false)
        .referer(false)
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .timeout(Duration::from_secs(3))
        .build()
});

fn avatar_url(raw: &str) -> Option<Url> {
    if raw.len() > MAX_URL_BYTES {
        return None;
    }
    let url = Url::parse(raw).ok()?;
    if url.scheme() != "https"
        || !matches!(
            url.host_str(),
            Some(
                "yt3.ggpht.com"
                    | "yt4.ggpht.com"
                    | "yt3.googleusercontent.com"
                    | "lh3.googleusercontent.com"
            )
        )
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    // Require the same small rendition that the YouTube DOM bridge emits.
    let path = url.path().strip_prefix('/')?.strip_suffix("=s32")?;
    let token = match path.split_once('/') {
        Some(("ytc" | "a" | "a-", token)) => token,
        None => path,
        _ => return None,
    };
    if token.len() < 24
        || !token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    {
        return None;
    }
    Some(url)
}

enum RasterType {
    Jpeg,
    Png,
    Webp,
}

impl RasterType {
    fn from_header(headers: &header::HeaderMap) -> Option<Self> {
        let media_type = headers
            .get(header::CONTENT_TYPE)?
            .to_str()
            .ok()?
            .split(';')
            .next()?
            .trim();
        match media_type {
            "image/jpeg" => Some(Self::Jpeg),
            "image/png" => Some(Self::Png),
            "image/webp" => Some(Self::Webp),
            _ => None,
        }
    }

    fn matches(self, image: &[u8]) -> bool {
        match self {
            Self::Jpeg => image.starts_with(b"\xff\xd8\xff"),
            Self::Png => image.starts_with(b"\x89PNG\r\n\x1a\n"),
            Self::Webp => image.starts_with(b"RIFF") && image.get(8..12) == Some(b"WEBP"),
        }
    }
}

#[tauri::command]
pub async fn load_chat_avatar(
    window: WebviewWindow,
    url: String,
) -> Result<Response, &'static str> {
    if window.label() != "main" {
        return Err(UNAVAILABLE);
    }
    let url = avatar_url(&url).ok_or(UNAVAILABLE)?;
    let mut response = CLIENT
        .as_ref()
        .map_err(|_| UNAVAILABLE)?
        .get(url)
        .header(header::ACCEPT, "image/jpeg, image/png, image/webp")
        .send()
        .await
        .map_err(|_| UNAVAILABLE)?;
    if response.status() != StatusCode::OK
        || response
            .content_length()
            .is_some_and(|length| length > MAX_IMAGE_BYTES as u64)
    {
        return Err(UNAVAILABLE);
    }
    let format = RasterType::from_header(response.headers()).ok_or(UNAVAILABLE)?;
    let mut image = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| UNAVAILABLE)? {
        if chunk.len() > MAX_IMAGE_BYTES - image.len() {
            return Err(UNAVAILABLE);
        }
        image.extend_from_slice(&chunk);
    }
    if !format.matches(&image) {
        return Err(UNAVAILABLE);
    }
    Ok(Response::new(image))
}

pub(crate) fn valid_saved_avatar(image: &[u8]) -> bool {
    if image.len() > MAX_IMAGE_BYTES {
        return false;
    }
    let mut decoder = png::Decoder::new_with_limits(
        Cursor::new(image),
        png::Limits {
            bytes: MAX_IMAGE_BYTES,
        },
    );
    decoder.set_ignore_text_chunk(true);
    decoder.set_ignore_iccp_chunk(true);
    let Ok(header) = decoder.read_header_info() else {
        return false;
    };
    if header.width != SAVED_IMAGE_EDGE || header.height != SAVED_IMAGE_EDGE {
        return false;
    }
    let Ok(mut reader) = decoder.read_info() else {
        return false;
    };
    if reader.info().animation_control.is_some() {
        return false;
    }
    let Some(output_size) = reader.output_buffer_size() else {
        return false;
    };
    reader.next_frame(&mut vec![0; output_size]).is_ok() && reader.finish().is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn permits_only_small_profile_renditions_from_known_image_hosts() {
        let token = "abcdefghijklmnopqrstuvwxyz";
        for (host, path) in [
            ("yt3.ggpht.com", "ytc/"),
            ("yt4.ggpht.com", ""),
            ("yt4.ggpht.com", "ytc/"),
            ("yt3.googleusercontent.com", ""),
            ("lh3.googleusercontent.com", "a-/"),
        ] {
            assert!(avatar_url(&format!("https://{host}/{path}{token}=s32")).is_some());
        }
        for url in [
            format!("http://yt3.ggpht.com/{token}=s32"),
            format!("https://yt3.ggpht.com.example.com/{token}=s32"),
            format!("https://yt4.ggpht.com.example.com/{token}=s32"),
            format!("https://credential@yt3.ggpht.com/{token}=s32"),
            format!("https://yt3.ggpht.com:8000/{token}=s32"),
            format!("https://yt3.ggpht.com/{token}=s32?q=hidden"),
            format!("https://yt3.ggpht.com/{token}=s32#private"),
            format!("https://yt3.ggpht.com/{token}=s2048"),
            format!("https://yt3.ggpht.com/other/{token}=s32"),
            format!("https://yt3.ggpht.com/{token}%2F{token}=s32"),
            format!("https://yt3.ggpht.com/{}=s32", token.repeat(20)),
        ] {
            assert!(avatar_url(&url).is_none(), "allowed {url}");
        }
    }
}
