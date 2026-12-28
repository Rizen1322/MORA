//! Native online sources. Account headers are restricted to each provider's API.
//! Media uses a fresh, unauthenticated request, including on every redirect.
pub(crate) mod alternatives;
mod hls;
mod media;
pub mod subsonic;
pub(crate) use media::Media;
mod public;
pub mod soundcloud;
pub mod yandex;
mod youtube;
pub(crate) use youtube::{artist as music_artist, discovery};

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
            Self::SoundCloud => &[
                "sndcdn.com",
                "soundcloud.com",
                "playback.media-streaming.soundcloud.cloud",
            ],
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

// Give the preferred source a head start. Dropping the losing future also
// cancels its request, including when the user leaves the search page.
async fn fallback<T, E>(
    primary: impl Future<Output = Result<T, E>>,
    backup: impl Future<Output = Result<T, E>>,
) -> Result<T, E> {
    fallback_after(
        Box::pin(primary),
        Box::pin(async { backup.await.ok() }),
        Duration::from_millis(850),
    )
    .await
}

async fn fallback_after<T, E>(
    original: impl Future<Output = Result<T, E>>,
    backup: impl Future<Output = Option<T>>,
    grace: Duration,
) -> Result<T, E> {
    tokio::pin!(original);
    match tokio::time::timeout(grace, &mut original).await {
        Ok(Ok(value)) => return Ok(value),
        Ok(Err(err)) => return backup.await.ok_or(err),
        Err(_) => {}
    }
    tokio::pin!(backup);
    tokio::select! {
        biased;
        result = &mut original => match result {
            Ok(value) => Ok(value),
            Err(err) => backup.await.ok_or(err),
        },
        alt = &mut backup => match alt {
            Some(value) => Ok(value),
            None => original.await,
        },
    }
}

// Serialize only the cache miss for the same public request. A cancelled
// leader releases the lock, allowing a waiting playback to finish the job.
async fn flight(
    kind: Catalog,
    key: &str,
    quality: Option<Quality>,
) -> tokio::sync::OwnedMutexGuard<()> {
    use std::{
        collections::HashMap,
        sync::{LazyLock, Mutex, Weak},
    };
    type Key = (Catalog, String, Option<u8>);
    type Slot = Weak<tokio::sync::Mutex<()>>;
    static ACTIVE: LazyLock<Mutex<HashMap<Key, Slot>>> = LazyLock::new(Default::default);
    let slot = {
        let mut active = ACTIVE.lock().unwrap();
        active.retain(|_, slot| slot.strong_count() > 0);
        let entry = active
            .entry((kind, key.to_owned(), quality.map(|q| q as u8)))
            .or_default();
        entry.upgrade().unwrap_or_else(|| {
            let slot = Arc::new(tokio::sync::Mutex::new(()));
            *entry = Arc::downgrade(&slot);
            slot
        })
    };
    slot.lock_owned().await
}

async fn public_search(
    kind: Catalog,
    query: &str,
    fetch: impl Future<Output = Result<Vec<Track>>>,
) -> Result<Vec<Track>> {
    use std::{collections::VecDeque, sync::Mutex, time::Instant};
    type Entry = (Catalog, crate::i18n::Locale, String, Instant, Vec<Track>);
    static RECENT: Mutex<VecDeque<Entry>> = Mutex::new(VecDeque::new());
    let _guard = flight(kind, query, None).await;
    let locale = crate::i18n::locale();
    if let Some(tracks) =
        RECENT
            .lock()
            .unwrap()
            .iter()
            .rev()
            .find_map(|(source, lang, q, at, tracks)| {
                (*source == kind
                    && *lang == locale
                    && q == query
                    && at.elapsed() < Duration::from_secs(90))
                .then(|| tracks.clone())
            })
    {
        return Ok(tracks);
    }
    let tracks = fetch.await?;
    if !tracks.is_empty() {
        let mut recent = RECENT.lock().unwrap();
        if recent.len() >= 24 {
            recent.pop_front();
        }
        recent.push_back((kind, locale, query.into(), Instant::now(), tracks.clone()));
    }
    Ok(tracks)
}

pub async fn search(kind: Catalog, query: &str, accounts: &Accounts) -> Result<Vec<Track>> {
    let q: String = query.trim().chars().take(200).collect();
    ensure!(
        !q.is_empty() || matches!(kind, Catalog::Subsonic),
        "{}",
        crate::i18n::tr("Введите запрос", "Enter a search term")
    );
    let client = client()?;
    let fetch = async {
        match kind {
            Catalog::Yandex => yandex::search(&client, accounts, &q).await,
            Catalog::Subsonic => subsonic::search(accounts, &q).await,
            Catalog::SoundCloud => soundcloud::search(&client, accounts, &q).await,
            Catalog::Music | Catalog::YouTube => youtube::search(&client, kind, &q).await,
            Catalog::Wave => bail!(
                "{}",
                crate::i18n::tr("Для волны нужен источник", "Choose a source for My Wave")
            ),
        }
    };
    if (matches!(kind, Catalog::Music | Catalog::YouTube)
        || (kind == Catalog::SoundCloud && accounts.soundcloud.is_none()))
        && Url::parse(&q).is_err()
    {
        public_search(kind, &q, fetch).await
    } else {
        fetch.await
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

async fn media_with_options(
    client: &Client,
    kind: Catalog,
    mut url: Url,
    ua: Option<&str>,
    http3: bool,
    range: Option<(u64, u64)>,
) -> Result<Response> {
    for _ in 0..=3 {
        ensure!(allowed(&url, kind.hosts()), "{}", crate::i18n::tr("Неподдерживаемый адрес аудио", "Unsupported audio URL"));
        let mut req = client.get(url.clone());
        if http3 {
            // reqwest's QUIC connector opens UDP directly, outside its proxy connector.
            let proxy = hyper_util::client::proxy::matcher::Matcher::from_system();
            ensure!(
                proxy.intercept(&url.as_str().parse()?).is_none(),
                "HTTP/3 unavailable via proxy"
            );
            req = req.version(reqwest::Version::HTTP_3);
        }
        if let Some((start, end)) = range {
            req = req
                .header(reqwest::header::RANGE, format!("bytes={start}-{end}"))
                .header(reqwest::header::ACCEPT_ENCODING, "identity");
        }
        if let Some(ua) = ua {
            req = req.header(reqwest::header::USER_AGENT, ua);
        }
        // YouTube retries transport errors with a different connection in youtube::open.
        let resp = if matches!(kind, Catalog::YouTube | Catalog::Music) {
            req.send().await.and_then(Response::error_for_status).map_err(|e| e.without_url())?
        } else {
            send(req).await?
        };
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
    media_with_options(client, kind, url, None, false, None).await
}

pub(crate) fn warm_stream(
    track: &Track,
    accounts: &Accounts,
    quality: Quality,
) -> Option<tokio::task::JoinHandle<()>> {
    let Source::Remote(kind, id) = &track.source else { return None };
    if track.cached.is_some() || !matches!(kind, Catalog::Music | Catalog::YouTube)
        && !(*kind == Catalog::SoundCloud && accounts.soundcloud.is_none())
    {
        return None;
    }
    let (kind, id) = (*kind, id.clone());
    Some(tokio::spawn(async move {
        if let Some(entry) = public::cached(kind, &id, quality) {
            public::remember(kind, &id, quality, entry);
            return;
        }
        // These public resolvers remember the URL only after receiving bytes.
        let stop = Arc::new(AtomicBool::new(false));
        let accounts = Accounts::default();
        let request = audio(kind, &id, &accounts, quality, false, 0., None, stop.clone());
        let _ = tokio::time::timeout(Duration::from_secs(30), request).await;
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
    }))
}

pub async fn audio(
    kind: Catalog,
    id: &str,
    accounts: &Accounts,
    quality: Quality,
    uncensored: bool,
    expected_duration: f32,
    data_dir: Option<&std::path::Path>,
    stop: Arc<AtomicBool>,
) -> Result<Media> {
    ensure!(kind.valid_id(id), "{}", crate::i18n::tr("Некорректный трек", "Invalid track"));
    let _guard = if matches!(kind, Catalog::Music | Catalog::YouTube)
        || (kind == Catalog::SoundCloud && accounts.soundcloud.is_none())
    {
        Some(flight(public::stream_kind(kind), id, Some(quality)).await)
    } else {
        None
    };
    let c = client()?;
    let url = match kind {
        Catalog::Yandex => {
            if uncensored
                && let Some(resp) =
                    yandex::uncensored::fetch_audio(&c, data_dir, id, expected_duration).await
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
    #[tokio::test]
    async fn fallback_preserves_fast_path_and_handles_stalls() {
        let fast = async { Ok::<_, ()>(1) };
        assert_eq!(
            fallback(fast, async { panic!("unexpected backup") }).await,
            Ok(1)
        );
        assert_eq!(fallback(async { Err(()) }, async { Ok(2) }).await, Ok(2));
        let stalled = fallback(std::future::pending(), async { Ok::<_, ()>(3) });
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), stalled)
                .await
                .unwrap(),
            Ok(3)
        );
        let delayed = async {
            tokio::time::sleep(Duration::from_millis(950)).await;
            Ok(4)
        };
        assert_eq!(fallback(delayed, async { Err(()) }).await, Ok(4));
    }

    #[tokio::test]
    async fn public_search_reuses_only_nonempty_matches_from_the_same_catalog() {
        let q = "fixture-cache";
        let sc = Catalog::SoundCloud;
        assert!(
            public_search(sc, q, async { Ok(vec![]) })
                .await
                .unwrap()
                .is_empty()
        );
        let item = sc.track("123", "test").unwrap();
        public_search(sc, q, async { Ok(vec![item]) })
            .await
            .unwrap();
        let hits = public_search(sc, q, async { panic!("duplicate request") })
            .await
            .unwrap();
        assert_eq!(hits[0].id, "soundcloud:123");
        assert!(
            public_search(Catalog::Music, q, async { Ok(vec![]) })
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn concurrent_public_searches_share_a_single_request() {
        let query = "same-public-query";
        let kind = Catalog::Music;
        let first = public_search(kind, query, async {
            tokio::task::yield_now().await;
            Ok(vec![kind.track("abcdefghijk", "Song").unwrap()])
        });
        let second = public_search(kind, query, async { panic!("duplicate public lookup") });
        let (a, b) = tokio::join!(biased; first, second);
        assert_eq!(a.unwrap()[0].id, b.unwrap()[0].id);
    }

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
