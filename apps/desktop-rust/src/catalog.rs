//! Native online sources. Account headers are restricted to each provider's API.
//! Media uses a fresh, unauthenticated request, including on every redirect.
mod hls;
mod media;
pub mod subsonic;
pub(crate) use media::Media;
mod public;
pub mod soundcloud;
pub mod yandex;
mod youtube;

use crate::audio::sound::Quality;
use crate::library::{Source, Track};
use anyhow::{Context, Result, bail, ensure};
use reqwest::{Client, RequestBuilder, Response, Url};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    sync::{Arc, atomic::AtomicBool},
    time::Duration,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Catalog {
    Subsonic,
    Yandex,
    YouTube,
    Music,
    SoundCloud,
    Wave,
}
impl Catalog {
    pub fn name(self) -> &'static str {
        match self {
            Self::Subsonic => "Navidrome / Subsonic",
            Self::Yandex => crate::i18n::tr("Яндекс Музыка", "Yandex Music"),
            Self::YouTube => "YouTube",
            Self::Music => "YouTube Music",
            Self::SoundCloud => "SoundCloud",
            Self::Wave => crate::i18n::tr("Моя волна", "My Wave"),
        }
    }

    pub(crate) fn track(self, id: &str, title: &str) -> Option<Track> {
        let prefix = match self {
            Self::Subsonic => "subsonic",
            Self::Yandex => "yandex",
            Self::YouTube | Self::Music => "youtube",
            Self::SoundCloud => "soundcloud",
            Self::Wave => return None,
        };
        let title = title.trim();
        if title.is_empty() || !self.valid_id(id) {
            return None;
        }
        let key = format!(
            "{prefix}:{}",
            if self == Self::Yandex {
                id.split(':').next()?
            } else {
                id
            }
        );
        let mut t = Track::new(key.clone(), Source::Remote(self, id.into()), title.into());
        t.hash = key;
        Some(t)
    }
    fn valid_id(self, id: &str) -> bool {
        let digits = |s: &str| !s.is_empty() && s.bytes().all(|c| c.is_ascii_digit());
        if self == Self::Subsonic {
            return (1..=512).contains(&id.len()) && !id.chars().any(char::is_control);
        }
        if id.len() > 90 {
            return false;
        }
        match self {
            Self::Yandex => {
                let (base, album) = id.split_once(':').map_or((id, None), |(a, b)| (a, Some(b)));
                let uuid = base.len() == 36
                    && base.bytes().enumerate().all(|(i, c)| {
                        if matches!(i, 8 | 13 | 18 | 23) {
                            c == b'-'
                        } else {
                            c.is_ascii_hexdigit()
                        }
                    });
                (digits(base) || uuid) && album.is_none_or(digits)
            }
            Self::YouTube | Self::Music => {
                id.len() == 11
                    && id
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
            }
            Self::SoundCloud => digits(id),
            Self::Subsonic => unreachable!(),
            Self::Wave => false,
        }
    }
    fn hosts(self) -> &'static [&'static str] {
        match self {
            Self::Yandex => &[
                "yandex.ru",
                "yandex.net",
                "yandex.com",
                "yandexmusic.net",
                "yandexmusic.ru",
            ],
            Self::SoundCloud => &["sndcdn.com", "soundcloud.com"],
            Self::Subsonic => &[],
            Self::Music | Self::YouTube => &["googlevideo.com"],
            Self::Wave => &[],
        }
    }
}

#[derive(Clone, Default)]
pub struct Accounts {
    pub yandex: Option<String>,
    pub soundcloud: Option<String>,
    pub subsonic: Option<String>,
}
pub struct Playlist {
    pub url: String,
    pub name: String,
    pub count: u64,
}
impl Accounts {
    pub fn environment() -> Self {
        let token = |name| {
            std::env::var(name)
                .ok()
                .map(|s| s.trim().trim_start_matches("OAuth ").to_owned())
                .filter(|s| !s.is_empty())
        };
        Self {
            yandex: token("MORA_YANDEX_TOKEN"),
            soundcloud: token("MORA_SOUNDCLOUD_TOKEN"),
            subsonic: subsonic::environment(),
        }
    }
}

pub(crate) fn client() -> Result<Client> {
    static CLIENT: std::sync::OnceLock<Client> = std::sync::OnceLock::new();
    if let Some(client) = CLIENT.get() {
        return Ok(client.clone());
    }
    let client = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .https_only(true)
        .connect_timeout(Duration::from_secs(8))
        .read_timeout(Duration::from_secs(30))
        .user_agent(concat!("MORA/", env!("CARGO_PKG_VERSION")))
        .build()?;
    let _ = CLIENT.set(client.clone());
    Ok(client)
}
async fn send(request: RequestBuilder) -> Result<Response> {
    let retryable = request
        .try_clone()
        .filter(|r| r.try_clone().is_some());
    let is_get = request
        .try_clone()
        .and_then(|r| r.build().ok())
        .is_some_and(|req| req.method() == reqwest::Method::GET);
    let mut first = Some(request);
    let mut attempt = 0u8;
    let resp = loop {
        let current = if let Some(req) = first.take() {
            req
        } else if let Some(req) = retryable.as_ref().and_then(|r| r.try_clone()) {
            req
        } else {
            bail!("{}", crate::i18n::tr("Источник не отвечает", "Source is not responding"));
        };
        match current.send().await {
            Ok(r) if (r.status().is_server_error() || r.status().as_u16() == 429)
                && attempt == 0
                && is_get
                && retryable.is_some() =>
            {
                attempt += 1;
                tokio::time::sleep(Duration::from_millis(300)).await;
                continue;
            }
            Ok(r) => break r,
            Err(_e) if attempt == 0 && is_get && retryable.is_some() => {
                attempt += 1;
                tokio::time::sleep(Duration::from_millis(300)).await;
                continue;
            }
            Err(e) => {
                return Err(e.without_url()).context(crate::i18n::tr("Источник не отвечает", "Source is not responding"));
            }
        }
    };
    match resp.status().as_u16() {
        200..=399 => Ok(resp),
        401 | 403 => bail!("{}", crate::i18n::tr("Нет доступа. Проверьте вход и подписку", "Access denied. Check your sign-in and subscription")),
        429 => bail!("{}", crate::i18n::tr("Слишком много запросов. Попробуйте позже", "Too many requests. Try again later")),
        status => bail!("{}", crate::i18n::format_tr!("Ошибка источника (HTTP {status})", "Source error (HTTP {status})")),
    }
}
async fn fetch(r: RequestBuilder) -> Result<Value> {
    read_json(send(r).await?).await
}
pub(crate) async fn read_json(mut res: Response) -> Result<Value> {
    ensure!(
        res.status().is_success(),
        "{}", crate::i18n::tr("Источник запросил перенаправление", "Source requested a redirect")
    );
    let mut body = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|e| e.without_url())? {
        ensure!(
            body.len() + chunk.len() <= 8 * 1024 * 1024,
            "{}", crate::i18n::tr("Слишком большой ответ каталога", "Catalog response too large")
        );
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).context(crate::i18n::tr("Неизвестный ответ каталога", "Unknown catalog response"))
}
fn allowed(url: &Url, domains: &[&str]) -> bool {
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && url.host_str().is_some_and(|h| {
            domains
                .iter()
                .any(|d| h == *d || h.strip_suffix(d).is_some_and(|p| p.ends_with('.')))
        })
}
fn cover(s: &str, domains: &[&str]) -> Option<String> {
    let url = Url::parse(s).ok()?;
    allowed(&url, domains).then(|| url.into())
}
fn id_string(v: &Value) -> Option<String> {
    v.as_str()
        .map(String::from)
        .or_else(|| v.as_u64().map(|n| n.to_string()))
}
fn rows(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}

pub async fn search(kind: Catalog, query: &str, accounts: &Accounts) -> Result<Vec<Track>> {
    let q: String = query.trim().chars().take(200).collect();
    ensure!(
        !q.is_empty() || matches!(kind, Catalog::Subsonic),
        "{}", crate::i18n::tr("Введите запрос", "Enter a search term")
    );
    let client = client()?;
    match kind {
        Catalog::Yandex => yandex::search(&client, accounts, &q).await,
        Catalog::Subsonic => subsonic::search(accounts, &q).await,
        Catalog::SoundCloud => soundcloud::search(&client, accounts, &q).await,
        Catalog::Music | Catalog::YouTube => youtube::search(&client, kind, &q).await,
        Catalog::Wave => bail!("{}", crate::i18n::tr("Для волны нужен источник", "Choose a source for My Wave")),
    }
}

pub async fn related(kind: Catalog, id: &str, accounts: &Accounts) -> Result<Vec<Track>> {
    ensure!(kind.valid_id(id), "{}", crate::i18n::tr("Некорректный трек", "Invalid track"));
    let client = client()?;
    match kind {
        Catalog::Music | Catalog::YouTube => youtube::related(&client, kind, id).await,
        Catalog::SoundCloud => soundcloud::related(&client, accounts, id).await,
        Catalog::Yandex => yandex::related(&client, accounts, id).await,
        Catalog::Subsonic => {
            bail!("{}", crate::i18n::tr("Источник не поддерживает радио", "Source does not support radio"))
        }
        Catalog::Wave => bail!("{}", crate::i18n::tr("Для волны нужен источник", "Choose a source for My Wave")),
    }
}

async fn media_with_ua(
    client: &Client,
    kind: Catalog,
    mut url: Url,
    ua: Option<&str>,
) -> Result<Response> {
    for _ in 0..=3 {
        ensure!(allowed(&url, kind.hosts()), "{}", crate::i18n::tr("Неподдерживаемый адрес аудио", "Unsupported audio URL"));
        let mut req = client.get(url.clone());
        if let Some(ua) = ua {
            req = req.header(reqwest::header::USER_AGENT, ua);
        }
        let resp = send(req).await?;
        if resp.status().is_redirection() {
            let location = resp
                .headers()
                .get(reqwest::header::LOCATION)
                .context(crate::i18n::tr("Нет адреса перенаправления", "Missing redirect URL"))?;
            url = url.join(location.to_str()?)?;
            continue;
        }
        return Ok(resp);
    }
    bail!("{}", crate::i18n::tr("Слишком много перенаправлений", "Too many redirects"))
}

async fn media(client: &Client, kind: Catalog, url: Url) -> Result<Response> {
    media_with_ua(client, kind, url, None).await
}

pub async fn audio(
    kind: Catalog,
    id: &str,
    accounts: &Accounts,
    quality: Quality,
    uncensored: bool,
    data_dir: Option<&std::path::Path>,
    stop: Arc<AtomicBool>,
) -> Result<Media> {
    ensure!(kind.valid_id(id), "{}", crate::i18n::tr("Некорректный трек", "Invalid track"));
    let c = client()?;
    let url = match kind {
        Catalog::Yandex => {
            if uncensored
                && let Some(resp) = yandex::uncensored::fetch_audio(&c, data_dir, id).await
            {
                return Media::new(resp, stop);
            }
            yandex::stream(accounts, id, quality).await?
        }
        Catalog::Subsonic => return subsonic::audio(accounts, id, quality, stop).await,
        Catalog::SoundCloud => return soundcloud::audio(c, accounts, id, quality, stop).await,
        Catalog::YouTube | Catalog::Music => return youtube::audio(c, kind, id, quality, stop).await,
        Catalog::Wave => bail!("{}", crate::i18n::tr("Не выбран источник", "No source selected")),
    };
    Media::new(media(&c, kind, url).await?, stop)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_foreign_hosts_and_unsafe_ids() {
        for url in [
            "https://notgooglevideo.com/x",
            "https://googlevideo.com.bad.com/",
            "http://googlevideo.com",
            "https://googlevideo.com:9000/",
            "https://x@googlevideo.com",
        ] {
            assert!(!allowed(&Url::parse(url).unwrap(), Catalog::Music.hosts()));
        }
        assert!(allowed(
            &Url::parse("https://d1.googlevideo.com/audio").unwrap(),
            Catalog::YouTube.hosts()
        ));
        assert!(Catalog::Yandex.valid_id("123:456"));
        assert!(!Catalog::Yandex.valid_id("123/../456"));
        assert!(!Catalog::Music.valid_id("1234567890/"));
        assert!(!Catalog::SoundCloud.valid_id("1?s=2"));
    }
}
