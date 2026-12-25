//! Native online sources. Account headers are restricted to each provider's API.
//! Media uses a fresh, unauthenticated request, including on every redirect.
mod public;
mod soundcloud;
pub mod yandex;
mod youtube;

use crate::library::{Source, Track};
use anyhow::{Context, Result, bail, ensure};
use reqwest::{Client, RequestBuilder, Response, Url};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{fs::File, time::Duration};
use tokio::io::{AsyncSeekExt, AsyncWriteExt};

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub enum Catalog {
    Yandex,
    YouTube,
    Music,
    SoundCloud,
    Wave,
}
impl Catalog {
    pub fn name(self) -> &'static str {
        match self {
            Self::Yandex => "Яндекс Музыка",
            Self::YouTube => "YouTube",
            Self::Music => "YouTube Music",
            Self::SoundCloud => "SoundCloud",
            Self::Wave => "Моя волна",
        }
    }

    fn track(self, id: &str, title: &str) -> Option<Track> {
        let prefix = match self {
            Self::Yandex => "yandex",
            Self::YouTube | Self::Music => "youtube",
            Self::SoundCloud => "soundcloud",
            Self::Wave => return None,
        };
        let title = title.trim();
        if title.is_empty() || !self.valid_id(id) {
            return None;
        }
        let key = format!("{prefix}:{}", id.split(':').next()?);
        let mut t = Track::new(key.clone(), Source::Remote(self, id.into()), title.into());
        t.hash = key;
        Some(t)
    }
    fn valid_id(self, id: &str) -> bool {
        let digits = |s: &str| !s.is_empty() && s.bytes().all(|c| c.is_ascii_digit());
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
            Self::Music | Self::YouTube => &["googlevideo.com"],
            Self::Wave => &[],
        }
    }
}

#[derive(Clone, Default)]
pub struct Accounts {
    pub yandex: Option<String>,
    pub soundcloud: Option<String>,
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
        }
    }
}

fn client() -> Result<Client> {
    Ok(Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .https_only(true)
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(18))
        .user_agent("MORA/0.1")
        .build()?)
}
async fn send(request: RequestBuilder) -> Result<Response> {
    let resp = request
        .send()
        .await
        .map_err(|e| e.without_url())
        .context("Источник не отвечает")?;
    match resp.status().as_u16() {
        200..=399 => Ok(resp),
        401 | 403 => bail!("Нет доступа. Проверьте вход и подписку"),
        429 => bail!("Слишком много запросов. Попробуйте позже"),
        status => bail!("Ошибка источника (HTTP {status})"),
    }
}
async fn fetch(r: RequestBuilder) -> Result<Value> {
    let mut res = send(r).await?;
    ensure!(
        res.status().is_success(),
        "Источник запросил перенаправление"
    );
    let mut body = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|e| e.without_url())? {
        ensure!(
            body.len() + chunk.len() <= 8 * 1024 * 1024,
            "Слишком большой ответ каталога"
        );
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).context("Неизвестный ответ каталога")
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
    ensure!(!q.is_empty(), "Введите запрос");
    let client = client()?;
    match kind {
        Catalog::Yandex => yandex::search(&client, accounts, &q).await,
        Catalog::SoundCloud => soundcloud::search(&client, accounts, &q).await,
        Catalog::Music | Catalog::YouTube => youtube::search(&client, kind, &q).await,
        Catalog::Wave => bail!("Для волны нужен источник"),
    }
}

pub async fn related(kind: Catalog, id: &str, accounts: &Accounts) -> Result<Vec<Track>> {
    ensure!(kind.valid_id(id), "Некорректный трек");
    let client = client()?;
    match kind {
        Catalog::Music | Catalog::YouTube => youtube::related(&client, kind, id).await,
        Catalog::SoundCloud => soundcloud::related(&client, accounts, id).await,
        Catalog::Yandex => yandex::related(&client, accounts, id).await,
        Catalog::Wave => bail!("Для волны нужен источник"),
    }
}

async fn media(client: &Client, kind: Catalog, mut url: Url) -> Result<File> {
    const LIMIT: usize = 128 * 1024 * 1024;
    for _ in 0..=3 {
        ensure!(allowed(&url, kind.hosts()), "Неподдерживаемый адрес аудио");
        let mut resp = send(client.get(url.clone()).timeout(Duration::from_secs(120))).await?;
        if resp.status().is_redirection() {
            let location = resp
                .headers()
                .get(reqwest::header::LOCATION)
                .context("Нет адреса перенаправления")?;
            url = url.join(location.to_str()?)?;
            continue;
        }
        let expected = resp.content_length();
        ensure!(
            expected.is_none_or(|size| size <= LIMIT as u64),
            "Слишком большой трек"
        );
        let mut file = tokio::fs::File::from_std(tempfile::tempfile()?);
        let mut size = 0;
        while let Some(chunk) = resp.chunk().await.map_err(|e| e.without_url())? {
            size += chunk.len();
            ensure!(size <= LIMIT, "Слишком большой трек");
            file.write_all(&chunk).await?;
        }
        ensure!(
            size > 0 && expected.is_none_or(|len| size as u64 == len),
            "Неполный трек"
        );
        file.rewind().await?;
        return Ok(file.into_std().await);
    }
    bail!("Слишком много перенаправлений")
}

pub async fn audio(kind: Catalog, id: &str, accounts: &Accounts) -> Result<File> {
    ensure!(kind.valid_id(id), "Некорректный трек");
    let c = client()?;
    let url = match kind {
        Catalog::Yandex => yandex::stream(accounts, id).await?,
        Catalog::SoundCloud => soundcloud::stream(&c, accounts, id).await?,
        Catalog::YouTube | Catalog::Music => youtube::stream(&c, kind, id).await?,
        Catalog::Wave => bail!("Не выбран источник"),
    };
    media(&c, kind, url).await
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
