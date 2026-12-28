use anyhow::{Context, Result, ensure};
use regex::Regex;
use reqwest::{Client, Response, Url};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        Mutex, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::sync::{Mutex as AsyncMutex, Notify};

const CACHE_VERSION: u32 = 4;
const CACHE_FILE: &str = "uncensored-catalog-v4.json";
const CACHE_TTL_MS: u64 = 12 * 60 * 60 * 1000;
const FAILURE_TTL_MS: u64 = 10 * 60 * 1000;
const MAX_DURATION_DRIFT_MS: u64 = 5_000;
const COLD_START_BUDGET: Duration = Duration::from_millis(2500);
const MAX_CATALOG_BYTES: usize = 2 * 1024 * 1024;
const MAX_DISK_CACHE_BYTES: usize = 6 * 1024 * 1024;
const MAX_AUDIO_BYTES: u64 = 128 * 1024 * 1024;

const FCK_PATH: &str = "/Hazzz895/FckCensorData/refs/heads/main/tracks/";
const FCK_INDEX: &str =
    "https://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/list_v2.json";
const FK_INDEX: &str =
    "https://raw.githubusercontent.com/fcensor-data/FkCensorData/refs/heads/main/list_v2.json";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Origin {
    Fck,
    Fk,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Candidate {
    pub url: String,
    pub origin: Origin,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct Counts {
    own: usize,
    fck: usize,
    fk: usize,
}

#[derive(Clone, Debug, Default)]
pub struct Status {
    pub ready: bool,
    pub loading: bool,
    pub entries: usize,
    pub fck: usize,
    pub fk: usize,
    pub error: Option<String>,
}

#[derive(Clone, Debug)]
struct Snapshot {
    at: u64,
    entries: HashMap<String, Vec<Candidate>>,
    counts: Counts,
}

#[derive(Serialize, Deserialize)]
struct DiskCache {
    v: u32,
    at: u64,
    #[serde(default)]
    counts: Counts,
    entries: Vec<(String, Vec<Candidate>)>,
}

fn fk_path_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^/fcensor-data/FkCensorData_\d{2}/refs/heads/main/tracks/(\d{1,24})(?:\.mp3)?$")
            .unwrap()
    })
}

fn fk_template_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^raw\.githubusercontent\.com/fcensor-data/FkCensorData_\d{2}/refs/heads/main/tracks/%%$")
            .unwrap()
    })
}

fn fck_file_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^(\d{1,24})(?:\.mp3)?$").unwrap())
}

fn is_numeric_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 24 && id.bytes().all(|b| b.is_ascii_digit())
}

pub fn base_track_id(track_id: &str) -> Option<&str> {
    let base = track_id.split(':').next().unwrap_or(track_id);
    is_numeric_id(base).then_some(base)
}

pub fn validate_media_url(value: &str, expected_id: Option<&str>) -> Result<Url> {
    let url = Url::parse(value).context(crate::i18n::tr("Некорректный адрес восстановленного аудио", "Invalid restored audio URL"))?;
    ensure!(
        url.scheme() == "https"
            && url.username().is_empty()
            && url.password().is_none()
            && url.port().is_none(),
        "{}", crate::i18n::tr("Некорректный адрес восстановленного аудио", "Invalid restored audio URL")
    );
    ensure!(
        url.host_str() == Some("raw.githubusercontent.com"),
        "{}", crate::i18n::tr("Неподдерживаемый источник восстановленного аудио", "Unsupported restored audio source")
    );
    ensure!(
        !url.path().contains("..") && url.query().is_none() && url.fragment().is_none(),
        "{}", crate::i18n::tr("Некорректный адрес восстановленного аудио", "Invalid restored audio URL")
    );
    let id = if let Some(rest) = url.path().strip_prefix(FCK_PATH) {
        fck_file_re()
            .captures(rest)
            .and_then(|c| c.get(1))
            .map(|m| m.as_str())
    } else {
        fk_path_re()
            .captures(url.path())
            .and_then(|c| c.get(1))
            .map(|m| m.as_str())
    }
    .context(crate::i18n::tr("Неподдерживаемый источник восстановленного аудио", "Unsupported restored audio source"))?;
    if let Some(expected) = expected_id {
        ensure!(id == expected, "{}", crate::i18n::tr("Адрес аудио не совпадает с треком", "Audio URL does not match the track"));
    }
    Ok(url)
}

fn add_candidate(
    entries: &mut HashMap<String, Vec<Candidate>>,
    id: &str,
    url: &str,
    origin: Origin,
    duration_ms: Option<u64>,
) {
    let Ok(checked) = validate_media_url(url, Some(id)) else {
        return;
    };
    if checked.path().starts_with(FCK_PATH) != (origin == Origin::Fck) {
        return;
    }
    let list = entries.entry(id.to_owned()).or_default();
    if list.iter().any(|item| item.origin == origin) {
        return;
    }
    list.push(Candidate {
        url: checked.into(),
        origin,
        duration_ms,
    });
}

pub fn duration_matches(expected_secs: f32, candidate_ms: Option<u64>) -> bool {
    if expected_secs <= 0. || !expected_secs.is_finite() {
        return true;
    }
    let Some(cand_ms) = candidate_ms.filter(|&ms| ms > 0) else {
        return true;
    };
    let expected_ms = (expected_secs as f64 * 1000.0).round() as u64;
    expected_ms.abs_diff(cand_ms) <= MAX_DURATION_DRIFT_MS
}

fn snapshot_of(at: u64, entries: HashMap<String, Vec<Candidate>>) -> Snapshot {
    let mut counts = Counts::default();
    for list in entries.values() {
        for item in list {
            match item.origin {
                Origin::Fck => counts.fck += 1,
                Origin::Fk => counts.fk += 1,
            }
        }
    }
    Snapshot {
        at,
        entries,
        counts,
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn cache_path(data_dir: &Path) -> PathBuf {
    data_dir.join("remote").join("yandex").join(CACHE_FILE)
}

fn parse_catalog(text: &str, origin: Origin) -> Result<HashMap<String, Vec<Candidate>>> {
    let body: Value =
        serde_json::from_str(text).context(crate::i18n::tr("Некорректный каталог восстановленных треков", "Invalid restored track catalog"))?;
    let sources = body["sources"]
        .as_array()
        .context(crate::i18n::tr("Некорректный каталог восстановленных треков", "Invalid restored track catalog"))?;
    let mut entries = HashMap::new();
    for source in sources {
        let Some(storages) = source["tracksStorages"].as_array() else {
            continue;
        };
        for storage in storages {
            let (Some(template), Some(ids)) = (
                storage["urlTemplate"].as_str(),
                storage["trackIds"].as_array(),
            ) else {
                continue;
            };
            let expected_fck = format!("raw.githubusercontent.com{FCK_PATH}%%");
            let valid_template = match origin {
                Origin::Fck => template == expected_fck,
                Origin::Fk => fk_template_re().is_match(template),
            };
            if !valid_template {
                continue;
            }
            let base = format!("https://{}", &template[..template.len() - 2]);
            for item in ids {
                let raw = if item.is_object() { &item["id"] } else { item };
                let duration_ms = item.is_object().then(|| item["durationMs"].as_u64()).flatten();
                let id = match raw {
                    Value::Number(n) => n.as_u64().map(|v| v.to_string()),
                    Value::String(s) => Some(s.clone()),
                    _ => None,
                };
                let Some(id) = id.filter(|s| is_numeric_id(s)) else {
                    continue;
                };
                add_candidate(&mut entries, &id, &format!("{base}{id}"), origin, duration_ms);
            }
        }
    }
    ensure!(!entries.is_empty(), "{}", crate::i18n::tr("Пустой каталог восстановленных треков", "Empty restored track catalog"));
    Ok(entries)
}

async fn read_text(client: &Client, url: &str) -> Result<String> {
    ensure!(
        url.starts_with("https://raw.githubusercontent.com/"),
        "{}", crate::i18n::tr("Некорректный адрес каталога", "Invalid catalog URL")
    );
    let mut resp = client
        .get(url)
        .timeout(Duration::from_secs(8))
        .send()
        .await
        .map_err(|e| e.without_url())
        .context(crate::i18n::tr("Каталог восстановленных треков недоступен", "Restored track catalog unavailable"))?;
    ensure!(
        resp.status().is_success(),
        "{}", crate::i18n::format_tr!("Каталог восстановленных треков недоступен (HTTP {})", "Restored track catalog unavailable (HTTP {})",
        resp.status().as_u16()
    ));
    let mut bytes = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|e| e.without_url())? {
        ensure!(
            bytes.len() + chunk.len() <= MAX_CATALOG_BYTES,
            "{}", crate::i18n::tr("Каталог восстановленных треков слишком большой", "Restored track catalog too large")
        );
        bytes.extend_from_slice(&chunk);
    }
    String::from_utf8(bytes).context(crate::i18n::tr("Некорректная кодировка каталога", "Invalid catalog encoding"))
}

fn read_cache(path: &Path) -> Option<Snapshot> {
    let meta = std::fs::metadata(path).ok()?;
    if meta.len() > MAX_DISK_CACHE_BYTES as u64 {
        return None;
    }
    let text = std::fs::read_to_string(path).ok()?;
    if text.len() > MAX_DISK_CACHE_BYTES {
        return None;
    }
    let body: DiskCache = serde_json::from_str(&text).ok()?;
    if body.v != CACHE_VERSION {
        return None;
    }
    let mut entries = HashMap::new();
    for (id, list) in body.entries {
        if !is_numeric_id(&id) {
            continue;
        }
        for candidate in list {
            add_candidate(
                &mut entries,
                &id,
                &candidate.url,
                candidate.origin,
                candidate.duration_ms,
            );
        }
    }
    Some(snapshot_of(body.at, entries))
}

fn write_cache(path: &Path, snapshot: &Snapshot) {
    let Some(parent) = path.parent() else {
        return;
    };
    if std::fs::create_dir_all(parent).is_err() {
        return;
    }
    let mut entries: Vec<(String, Vec<Candidate>)> = snapshot
        .entries
        .iter()
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    let body = DiskCache {
        v: CACHE_VERSION,
        at: snapshot.at,
        counts: snapshot.counts.clone(),
        entries,
    };
    let Ok(json) = serde_json::to_string(&body) else {
        return;
    };
    let Ok(mut temp) = tempfile::NamedTempFile::new_in(parent) else {
        return;
    };
    use std::io::Write;
    if temp.write_all(json.as_bytes()).is_ok() {
        let _ = temp.persist(path);
    }
}

struct LoadingGuard<'a> {
    loading: &'a AtomicBool,
    notify: &'a Notify,
}

impl Drop for LoadingGuard<'_> {
    fn drop(&mut self) {
        self.loading.store(false, Ordering::Release);
        self.notify.notify_waiters();
    }
}

struct FlagGuard<'a>(&'a AtomicBool);

impl Drop for FlagGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

struct Service {
    snapshot: Mutex<Option<Snapshot>>,
    failed: Mutex<HashMap<String, u64>>,
    loading: AtomicBool,
    refreshing: AtomicBool,
    error: Mutex<Option<String>>,
    load_lock: AsyncMutex<()>,
    notify: Notify,
}

impl Service {
    fn new() -> Self {
        Self {
            snapshot: Mutex::new(None),
            failed: Mutex::new(HashMap::new()),
            loading: AtomicBool::new(false),
            refreshing: AtomicBool::new(false),
            error: Mutex::new(None),
            load_lock: AsyncMutex::new(()),
            notify: Notify::new(),
        }
    }

    fn status(&self) -> Status {
        let snap = self.snapshot.lock().unwrap().clone();
        let error = self.error.lock().unwrap().clone();
        Status {
            ready: snap.is_some(),
            loading: self.loading.load(Ordering::Acquire),
            entries: snap.as_ref().map_or(0, |s| s.entries.len()),
            fck: snap.as_ref().map_or(0, |s| s.counts.fck),
            fk: snap.as_ref().map_or(0, |s| s.counts.fk),
            error,
        }
    }

    async fn refresh(&self, client: &Client, data_dir: Option<&Path>) -> Option<Snapshot> {
        let _guard = self.load_lock.lock().await;
        self.loading.store(true, Ordering::Release);
        let _loading = LoadingGuard {
            loading: &self.loading,
            notify: &self.notify,
        };
        let now = now_ms();
        let existing = self.snapshot.lock().unwrap().clone();
        if let Some(snap) = &existing {
            if now.saturating_sub(snap.at) < CACHE_TTL_MS {
                return Some(snap.clone());
            }
        }
        let cache = data_dir.map(cache_path);
        let disk = if let Some(path) = cache.clone() {
            tokio::task::spawn_blocking(move || read_cache(&path))
                .await
                .ok()
                .flatten()
        } else {
            None
        };
        if existing.is_none() {
            if let Some(ref d) = disk {
                if now.saturating_sub(d.at) < CACHE_TTL_MS {
                    *self.snapshot.lock().unwrap() = Some(d.clone());
                    *self.error.lock().unwrap() = None;
                    return Some(d.clone());
                }
            }
        }

        let previous = existing.as_ref().or(disk.as_ref());
        let (fck_res, fk_res) = tokio::join!(
            async { parse_catalog(&read_text(client, FCK_INDEX).await?, Origin::Fck) },
            async { parse_catalog(&read_text(client, FK_INDEX).await?, Origin::Fk) }
        );
        if let (Err(e1), Err(_)) = (&fck_res, &fk_res) {
            *self.error.lock().unwrap() = Some(e1.to_string());
            if let Some(d) = disk {
                *self.snapshot.lock().unwrap() = Some(d.clone());
                return Some(d);
            }
            return existing;
        }

        let mut merged: HashMap<String, Vec<Candidate>> = HashMap::new();
        let mut partial = false;
        for (origin, res) in [(Origin::Fck, fck_res), (Origin::Fk, fk_res)] {
            match res {
                Ok(map) => {
                    for (id, list) in map {
                        for item in list {
                            add_candidate(&mut merged, &id, &item.url, item.origin, item.duration_ms);
                        }
                    }
                }
                Err(_) => {
                    partial = true;
                    if let Some(prev) = previous {
                        for (id, list) in &prev.entries {
                            for item in list {
                                if item.origin == origin {
                                    add_candidate(
                                        &mut merged,
                                        id,
                                        &item.url,
                                        item.origin,
                                        item.duration_ms,
                                    );
                                }
                            }
                        }
                    }
                }
            }
        }
        let stamped_at = if partial {
            now.saturating_sub(CACHE_TTL_MS.saturating_sub(FAILURE_TTL_MS))
        } else {
            now
        };
        let fresh = snapshot_of(stamped_at, merged);
        *self.snapshot.lock().unwrap() = Some(fresh.clone());
        *self.error.lock().unwrap() = None;
        if let Some(path) = cache {
            let snap_copy = fresh.clone();
            let _ = tokio::task::spawn_blocking(move || write_cache(&path, &snap_copy)).await;
        }
        Some(fresh)
    }

    fn spawn_refresh(&self, client: &Client, data_dir: Option<&Path>) {
        if self.refreshing.swap(true, Ordering::AcqRel) {
            return;
        }
        let client = client.clone();
        let dir = data_dir.map(Path::to_path_buf);
        tokio::spawn(async move {
            let _flag = FlagGuard(&service().refreshing);
            let _ = service().refresh(&client, dir.as_deref()).await;
        });
    }

    async fn load(&self, client: &Client, data_dir: Option<&Path>) -> Option<Snapshot> {
        let now = now_ms();
        if let Some(snap) = self.snapshot.lock().unwrap().clone() {
            if now.saturating_sub(snap.at) >= CACHE_TTL_MS {
                self.spawn_refresh(client, data_dir);
            }
            return Some(snap);
        }
        let notified = self.notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if let Some(snap) = self.snapshot.lock().unwrap().clone() {
            return Some(snap);
        }
        self.spawn_refresh(client, data_dir);
        notified.await;
        self.snapshot.lock().unwrap().clone()
    }

    async fn candidates(
        &self,
        client: &Client,
        data_dir: Option<&Path>,
        track_id: &str,
        expected_duration_secs: f32,
    ) -> Vec<Url> {
        let Some(base) = base_track_id(track_id) else {
            return Vec::new();
        };
        let Some(snapshot) = self.load(client, data_dir).await else {
            return Vec::new();
        };
        let Some(list) = snapshot.entries.get(base) else {
            return Vec::new();
        };
        let now = now_ms();
        let failed = self.failed.lock().unwrap();
        let mut out = Vec::new();
        for item in list {
            if failed.get(&item.url).copied().unwrap_or(0) > now {
                continue;
            }
            if !duration_matches(expected_duration_secs, item.duration_ms) {
                continue;
            }
            if let Ok(url) = validate_media_url(&item.url, Some(base)) {
                out.push(url);
            }
        }
        out
    }

    fn mark_failed(&self, url: &Url) {
        let now = now_ms();
        let mut failed = self.failed.lock().unwrap();
        failed.retain(|_, expires_at| *expires_at > now);
        failed.insert(url.as_str().to_owned(), now + FAILURE_TTL_MS);
    }

    fn mark_succeeded(&self, url: &Url) {
        self.failed.lock().unwrap().remove(url.as_str());
    }
}

fn service() -> &'static Service {
    static SERVICE: OnceLock<Service> = OnceLock::new();
    SERVICE.get_or_init(Service::new)
}

pub fn status() -> Status {
    service().status()
}

pub fn warm(data_dir: Option<PathBuf>) {
    if service().snapshot.lock().unwrap().is_some()
        || service().refreshing.swap(true, Ordering::AcqRel)
    {
        return;
    }
    let Ok(client) = crate::catalog::client() else {
        service().refreshing.store(false, Ordering::Release);
        return;
    };
    tokio::spawn(async move {
        let _guard = FlagGuard(&service().refreshing);
        let _ = service().refresh(&client, data_dir.as_deref()).await;
    });
}

pub async fn fetch_audio(
    client: &Client,
    data_dir: Option<&Path>,
    track_id: &str,
    expected_duration_secs: f32,
) -> Option<Response> {
    let urls = match tokio::time::timeout(
        COLD_START_BUDGET,
        service().candidates(client, data_dir, track_id, expected_duration_secs),
    )
    .await
    {
        Ok(urls) => urls,
        Err(_) => {
            warm(data_dir.map(Path::to_path_buf));
            return None;
        }
    };
    for url in urls {
        if validate_media_url(url.as_str(), base_track_id(track_id)).is_err() {
            continue;
        }
        match client.get(url.clone()).send().await {
            Ok(resp) if resp.status().is_success() => {
                let valid_len = resp
                    .content_length()
                    .is_none_or(|len| len > 1024 && len <= MAX_AUDIO_BYTES);
                if valid_len {
                    service().mark_succeeded(&url);
                    return Some(resp);
                }
                service().mark_failed(&url);
            }
            Ok(_) | Err(_) => {
                service().mark_failed(&url);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_only_expected_raw_github_urls() {
        let fck = "https://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/tracks/12345.mp3";
        let fk = "https://raw.githubusercontent.com/fcensor-data/FkCensorData_01/refs/heads/main/tracks/12345";
        assert!(validate_media_url(fck, Some("12345")).is_ok());
        assert!(validate_media_url(fk, Some("12345")).is_ok());
        assert!(validate_media_url(fck, Some("999")).is_err());

        for bad in [
            "http://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/tracks/12345.mp3",
            "https://user@raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/tracks/12345.mp3",
            "https://raw.githubusercontent.com:8443/Hazzz895/FckCensorData/refs/heads/main/tracks/12345.mp3",
            "https://evil.example.com/Hazzz895/FckCensorData/refs/heads/main/tracks/12345.mp3",
            "https://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/tracks/../12345.mp3",
            "https://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/tracks/12345.mp3?token=1",
            "https://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/tracks/abc.mp3",
        ] {
            assert!(validate_media_url(bad, None).is_err(), "expected err for {bad}");
        }
    }

    #[test]
    fn parses_list_v2_and_orders_fck_before_fk() {
        let fck_json = serde_json::json!({
            "sources": [{
                "tracksStorages": [{
                    "urlTemplate": "raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/tracks/%%",
                    "trackIds": [42, { "id": "77" }]
                }]
            }]
        })
        .to_string();
        let fk_json = serde_json::json!({
            "sources": [{
                "tracksStorages": [{
                    "urlTemplate": "raw.githubusercontent.com/fcensor-data/FkCensorData_03/refs/heads/main/tracks/%%",
                    "trackIds": ["42", "88"]
                }, {
                    "urlTemplate": "evil.example.com/tracks/%%",
                    "trackIds": ["99"]
                }]
            }]
        })
        .to_string();

        let fck = parse_catalog(&fck_json, Origin::Fck).unwrap();
        let fk = parse_catalog(&fk_json, Origin::Fk).unwrap();
        let mut merged = HashMap::new();
        for (id, list) in fck.into_iter().chain(fk.into_iter()) {
            for item in list {
                add_candidate(&mut merged, &id, &item.url, item.origin, item.duration_ms);
            }
        }
        assert_eq!(
            merged["42"].iter().map(|c| c.origin).collect::<Vec<_>>(),
            vec![Origin::Fck, Origin::Fk]
        );
        assert_eq!(merged["77"].len(), 1);
        assert_eq!(merged["88"].len(), 1);
        assert!(!merged.contains_key("99"));
    }

    #[test]
    fn disk_cache_roundtrip_preserves_valid_entries() {
        let dir = tempfile::tempdir().unwrap();
        let path = cache_path(dir.path());
        let mut entries = HashMap::new();
        add_candidate(
            &mut entries,
            "100",
            "https://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/tracks/100",
            Origin::Fck,
            Some(180_000),
        );
        add_candidate(
            &mut entries,
            "100",
            "https://raw.githubusercontent.com/fcensor-data/FkCensorData_02/refs/heads/main/tracks/100",
            Origin::Fk,
            None,
        );
        let snap = snapshot_of(1_700_000_000_000, entries);
        write_cache(&path, &snap);

        let loaded = read_cache(&path).unwrap();
        assert_eq!(loaded.at, 1_700_000_000_000);
        assert_eq!(loaded.counts.fck, 1);
        assert_eq!(loaded.counts.fk, 1);
        assert_eq!(loaded.entries["100"].len(), 2);
        assert_eq!(loaded.entries["100"][0].duration_ms, Some(180_000));
        assert_eq!(loaded.entries["100"][1].duration_ms, None);
    }

    #[test]
    fn failed_url_cooldown_skips_broken_candidate() {
        let svc = Service::new();
        let mut entries = HashMap::new();
        let fck_url = "https://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/tracks/555";
        let fk_url = "https://raw.githubusercontent.com/fcensor-data/FkCensorData_01/refs/heads/main/tracks/555";
        add_candidate(&mut entries, "555", fck_url, Origin::Fck, None);
        add_candidate(&mut entries, "555", fk_url, Origin::Fk, None);
        *svc.snapshot.lock().unwrap() = Some(snapshot_of(now_ms(), entries));

        let url = Url::parse(fck_url).unwrap();
        svc.mark_failed(&url);

        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let urls = rt.block_on(svc.candidates(&Client::new(), None, "555:99", 0.));
        assert_eq!(urls.len(), 1);
        assert_eq!(urls[0].as_str(), fk_url);

        svc.mark_succeeded(&url);
        let urls = rt.block_on(svc.candidates(&Client::new(), None, "555:99", 0.));
        assert_eq!(urls.len(), 2);
        assert_eq!(urls[0].as_str(), fck_url);
    }

    #[test]
    fn stale_snapshot_returns_immediately_without_blocking_and_reports_status() {
        let svc = Service::new();
        assert!(!svc.status().ready);
        let mut entries = HashMap::new();
        let fck_url = "https://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/tracks/777";
        add_candidate(&mut entries, "777", fck_url, Origin::Fck, None);
        // Set snapshot timestamp far in the past (expired), while disabling background spawn via refreshing=true.
        svc.refreshing.store(true, Ordering::Release);
        *svc.snapshot.lock().unwrap() = Some(snapshot_of(1, entries));

        let st = svc.status();
        assert!(st.ready);
        assert_eq!(st.entries, 1);
        assert_eq!(st.fck, 1);

        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let urls = rt.block_on(svc.candidates(&Client::new(), None, "777", 0.));
        assert_eq!(urls.len(), 1);
        assert_eq!(urls[0].as_str(), fck_url);
    }

    #[test]
    fn duration_guard_rejects_mismatched_remixes_and_keeps_valid_matches() {
        assert!(!duration_matches(210.79, Some(244_114)));
        assert!(duration_matches(165.14, Some(165_224)));
        assert!(duration_matches(138.46, None));
        assert!(duration_matches(0.0, Some(244_114)));

        let json = serde_json::json!({
            "sources": [{
                "tracksStorages": [{
                    "urlTemplate": "raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/tracks/%%",
                    "trackIds": [
                        { "id": 108484207, "durationMs": 244114 },
                        97495955
                    ]
                }]
            }]
        })
        .to_string();
        let parsed = parse_catalog(&json, Origin::Fck).unwrap();
        assert_eq!(parsed["108484207"][0].duration_ms, Some(244_114));
        assert_eq!(parsed["97495955"][0].duration_ms, None);

        let svc = Service::new();
        *svc.snapshot.lock().unwrap() = Some(snapshot_of(now_ms(), parsed));
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        // Katakomby 2 (210.79s vs 244.11s) is filtered out.
        assert!(
            rt.block_on(svc.candidates(&Client::new(), None, "108484207", 210.79))
                .is_empty()
        );
        // Track without durationMs in catalog still passes.
        assert_eq!(
            rt.block_on(svc.candidates(&Client::new(), None, "97495955", 138.46))
                .len(),
            1
        );
    }
}
