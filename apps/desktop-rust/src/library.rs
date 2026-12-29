use crate::{catalog::Catalog, wave::Features};
use rusqlite::Connection;
mod import;
mod list;
pub use import::{Import, cover_format};
pub use list::TrackList;
use serde_json::Value;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub enum Source {
    File(PathBuf),
    Spotify(String),
    Remote(Catalog, String),
}

#[derive(PartialEq, Eq, Hash)]
pub enum Recording<'a> {
    File(&'a Path),
    Spotify(&'a str),
    Remote(Catalog, &'a str),
}

impl Source {
    pub fn mixable(&self) -> bool {
        !matches!(self, Self::Spotify(_))
    }
    pub fn recording(&self) -> Recording<'_> {
        use Catalog::{Music, Yandex, YouTube};
        match self {
            Self::File(path) => Recording::File(path),
            Self::Spotify(uri) => Recording::Spotify(uri),
            Self::Remote(Yandex, id) => Recording::Remote(
                Yandex,
                id.split_once(':').map_or(id.as_str(), |(base, _)| base),
            ),
            Self::Remote(Music, id) => Recording::Remote(YouTube, id),
            Self::Remote(kind, id) => Recording::Remote(*kind, id),
        }
    }
    pub fn same_recording(&self, other: &Self) -> bool {
        self.recording() == other.recording()
    }
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct Track {
    pub id: String,
    #[serde(default)]
    pub unsaved: bool,
    #[serde(skip)]
    pub entry: Option<Occurrence>,
    pub album: String,
    pub album_artist: String,
    pub genre: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub year: Option<u32>,
    pub track_no: Option<u32>,
    pub disc_no: Option<u32>,
    #[serde(skip)]
    pub plays: u32,
    #[serde(skip)]
    pub last_played: i64,
    #[serde(skip)]
    pub liked_at: i64,
    #[serde(skip)]
    pub added_at: i64,
    pub available: bool,
    #[serde(skip)]
    pub features: Option<crate::wave::Features>,
    pub hash: String,
    #[serde(skip)]
    pub cached: Option<PathBuf>,
    #[serde(skip)]
    pub exact_source: bool,
    #[serde(skip)]
    pub downloaded: bool,
    #[serde(skip)]
    pub notify_offline: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    file_stamp: Option<String>,
    #[serde(skip)]
    pub reason: String,
    #[serde(skip)]
    pub station: Option<crate::catalog::yandex::Station>,
    #[serde(skip)]
    pub original_index: Option<usize>,
    #[serde(skip)]
    pub heard: bool,
    #[serde(skip)]
    pub queued_by_user: bool,
    pub source: Source,
    #[serde(skip)]
    pub reaction: i8,
    pub title: String,
    pub artist: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub artist_links: Vec<(String, String)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub yandex_artist: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub soundcloud_artist: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spotify_links: Option<Box<crate::spotify::Links>>,
    pub duration: f32,
    pub cover: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Occurrence {
    pub playlist: String,
    pub id: i64,
}

impl Track {
    pub fn local_path(&self) -> Option<&Path> {
        match &self.source {
            Source::File(path) => Some(path),
            _ => self.cached.as_deref(),
        }
    }
    pub fn collected(&self) -> bool {
        !self.unsaved || self.reaction > 0
    }

    pub fn clear_queue_context(&mut self) {
        self.station = None;
        self.entry = None;
        self.original_index = None;
        self.heard = false;
        self.queued_by_user = false;
        self.notify_offline = false;
        self.reason.clear();
    }

    pub fn new(id: String, source: Source, title: String) -> Self {
        Self {
            id,
            unsaved: false,
            entry: None,
            source,
            title,
            album: String::new(),
            album_artist: String::new(),
            genre: String::new(),
            year: None,
            track_no: None,
            disc_no: None,
            plays: 0,
            last_played: 0,
            liked_at: 0,
            added_at: 0,
            available: true,
            features: None,
            hash: String::new(),
            cached: None,
            exact_source: false,
            downloaded: false,
            notify_offline: false,
            file_stamp: None,
            reaction: 0,
            artist: String::new(),
            artist_links: Vec::new(),
            yandex_artist: None,
            soundcloud_artist: None,
            spotify_links: None,
            duration: 0.,
            cover: None,
            reason: String::new(),
            station: None,
            original_index: None,
            heard: false,
            queued_by_user: false,
        }
    }
}
pub(crate) fn profile_dir() -> Result<Option<PathBuf>, String> {
    if std::env::var_os("MORA_DATA").is_some() {
        return Ok(None);
    }
    if let Some(profile) = std::env::var_os("AUTOMIX_PROFILE_DIR").filter(|p| !p.is_empty()) {
        return Ok(Some(profile.into()));
    }
    if let Some(base) = std::env::var_os("LOCALAPPDATA") {
        return crate::profile::choose(Path::new(&base)).map(Some);
    }
    let root = std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::home_dir().map(|h| {
                if cfg!(target_os = "macos") {
                    h.join("Library/Application Support")
                } else {
                    h.join(".local/share")
                }
            })
        });
    let Some(base) = root else { return Ok(None) };
    let stable = base.join("MORA");
    #[cfg(target_os = "linux")]
    if !stable.join("data/native.sqlite").is_file()
        && !stable.join("data/automix.sqlite").is_file()
        && !stable.join("desktop.json").is_file()
        && !stable.join("desktop.json.bak").is_file()
        && let Some(config) = std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .or_else(|| std::env::home_dir().map(|p| p.join(".config")))
        && config.join("MORA/data/automix.sqlite").is_file()
    {
        return Ok(Some(config.join("MORA")));
    }
    Ok(Some(stable))
}

pub fn data_dir() -> Result<Option<PathBuf>, String> {
    if let Some(dir) = std::env::var_os("MORA_DATA") {
        return Ok(Some(dir.into()));
    }
    let Some(profile) = profile_dir()? else {
        return Ok(None);
    };
    let settings = crate::profile::read_settings(&profile)?;
    Ok(Some(data_path(&profile, &settings)))
}

pub(crate) fn data_path(profile: &Path, settings: &serde_json::Value) -> PathBuf {
    settings["dataDir"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| profile.join("data"))
}

pub const ANALYZER: &str = "am-analyzer-14";

// Only use a complete file for this recording, never an arbitrary path or
// a different edition carrying stale cues. The provider remains its identity.
fn legacy_audio(dir: &Path, t: &Track, meta: &Value) -> Option<PathBuf> {
    let Source::Remote(kind, _) = t.source else {
        return None;
    };
    let hash = &t.hash;
    if hash.len() != 64
        || !hash
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        || meta["audioHash"].as_str().is_some_and(|id| id != hash)
    {
        return None;
    }
    let (provider, ext) = match kind {
        Catalog::Yandex => ("yandex", "mp3"),
        Catalog::YouTube | Catalog::SoundCloud => {
            if meta["audioHash"] != *hash {
                return None;
            }
            let ext = meta["ext"].as_str()?.strip_prefix('.')?;
            if !EXTENSIONS.contains(&ext) {
                return None;
            }
            (
                if kind == Catalog::YouTube {
                    "youtube"
                } else {
                    "soundcloud"
                },
                ext,
            )
        }
        _ => return None,
    };
    let path = dir
        .join("remote")
        .join(provider)
        .join(format!("{hash}.{ext}"));
    let file = path.symlink_metadata().ok()?;
    (file.is_file() && file.len() > 0).then_some(path)
}

#[test]
fn cached_recording_requires_matching_hash_and_safe_extension() {
    let dir = tempfile::tempdir().unwrap();
    let mut t = Track::new(
        "old".into(),
        Source::Remote(Catalog::YouTube, "abcdefghijk".into()),
        "Test".into(),
    );
    t.hash = "a".repeat(64);
    let meta = serde_json::json!({"audioHash":t.hash,"ext":".webm"});
    let path = dir
        .path()
        .join("remote/youtube")
        .join(format!("{}.webm", t.hash));
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    assert!(legacy_audio(dir.path(), &t, &meta).is_none());
    std::fs::write(&path, b"fixture").unwrap();
    assert_eq!(legacy_audio(dir.path(), &t, &meta), Some(path));
    for bad in [
        serde_json::json!({"audioHash":t.hash,"ext":"./../../other"}),
        serde_json::json!({"audioHash":"b".repeat(64),"ext":".webm"}),
    ] {
        assert!(legacy_audio(dir.path(), &t, &bad).is_none())
    }
}

pub fn legacy(db: &Connection, dir: &Path) -> rusqlite::Result<Vec<Track>> {
    read_legacy(db, dir, None)
}
pub fn read_legacy(
    db: &Connection,
    dir: &Path,
    ids: Option<&[String]>,
) -> rusqlite::Result<Vec<Track>> {
    legacy_rows(db, dir, ids, true)
}
pub(crate) fn legacy_original(
    db: &Connection,
    dir: &Path,
    id: &str,
) -> rusqlite::Result<Option<Track>> {
    Ok(legacy_rows(db, dir, Some(&[id.to_owned()]), false)?.pop())
}
fn legacy_rows(
    db: &Connection,
    dir: &Path,
    ids: Option<&[String]>,
    bindings: bool,
) -> rusqlite::Result<Vec<Track>> {
    // Match Library.mediaId: a replacement recording supplies the sound and analysis,
    // while likes, display metadata and history belong to the original track.
    let year = if db.prepare("SELECT year FROM tracks").is_ok() {
        "t.year"
    } else {
        "NULL"
    };
    let pinned = if db.prepare("SELECT pinned FROM tracks").is_ok() { "t.pinned" } else { "0" };
    let mut stmt=db.prepare(&format!(
        "SELECT t.id,t.title,t.artist,t.album,t.album_artist,t.genre,t.track_no,t.disc_no,
                t.cover_id,t.play_count,m.duration,m.content_hash,m.status,
                s.path,s.provider,s.external_id,s.meta,coalesce(r.value,0),a.summary,coalesce(t.last_played_at,0),coalesce(r.updated_at,t.added_at),t.saved,{year},t.added_at,{pinned}
         FROM tracks t
         LEFT JOIN track_bindings b ON ?3 AND b.track_id=t.id
         JOIN tracks m ON m.id=coalesce(b.asset_id,t.id)
         LEFT JOIN track_sources s ON s.id=(
             SELECT id FROM track_sources WHERE track_id=m.id AND (path IS NOT NULL OR external_id IS NOT NULL)
             ORDER BY path IS NULL,id LIMIT 1)
         LEFT JOIN reactions r ON r.track_id=t.id
         LEFT JOIN analysis a ON a.content_hash=m.content_hash AND a.version=?1 AND a.status='done'
         WHERE (?2 IS NULL AND (t.saved=1 OR r.value!=0 OR t.id IN
             (SELECT track_id FROM plays ORDER BY id DESC LIMIT 800)))
             OR t.id IN (SELECT value FROM json_each(?2))
         ORDER BY t.added_at DESC"))?;
    let rows = stmt.query_map(
        rusqlite::params![
            ANALYZER,
            ids.map(|v| serde_json::json!(v).to_string()),
            bindings
        ],
        |r| {
            let meta = r
                .get::<_, Option<String>>(16)?
                .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                .unwrap_or_default();
            let path = r.get::<_, Option<String>>(13)?.filter(|s| !s.is_empty());
            let provider = r.get::<_, Option<String>>(14)?;
            let id = r.get::<_, Option<String>>(15)?.filter(|s| !s.is_empty());
            let source = match (path, provider.as_deref(), id) {
                (Some(path), _, _) => Source::File(path.into()),
                (_, Some("spotify"), Some(id)) => Source::Spotify(if id.starts_with("spotify:") {
                    id
                } else {
                    format!("spotify:track:{id}")
                }),
                (_, Some("youtube"), Some(id)) => Source::Remote(Catalog::YouTube, id),
                (_, Some("soundcloud"), Some(id)) => Source::Remote(
                    Catalog::SoundCloud,
                    id.trim_start_matches("soundcloud:tracks:").into(),
                ),
                (_, Some("subsonic"), Some(id)) => Source::Remote(Catalog::Subsonic, id),
                (_, Some("yandex"), Some(id)) => Source::Remote(Catalog::Yandex, id),
                // Keep likes and playlist positions when an original source is missing.
                _ => Source::File(PathBuf::new()),
            };
            let mut t = Track::new(r.get(0)?, source, r.get(1)?);
            if matches!(t.source, Source::Remote(Catalog::SoundCloud, _)) {
                t.soundcloud_artist = meta["artistId"]
                    .as_str()
                    .map(|s| s.trim_start_matches("soundcloud:users:"))
                    .filter(|s| {
                        (1..=20).contains(&s.len()) && s.bytes().all(|c| c.is_ascii_digit())
                    })
                    .map(String::from);
            }
            t.artist = r.get(2)?;
            t.album = r.get(3)?;
            t.album_artist = r.get(4)?;
            t.genre = r.get(5)?;
            t.track_no = r.get::<_, Option<i64>>(6)?.and_then(|v| v.try_into().ok());
            t.disc_no = r.get::<_, Option<i64>>(7)?.and_then(|v| v.try_into().ok());
            t.cover = r
                .get::<_, Option<String>>(8)?
                .filter(|s| Path::new(s).file_name() == Some(s.as_ref()))
                .map(|s| format!("file://{}", dir.join("covers").join(s).display()))
                .or_else(|| {
                    meta["coverUrl"]
                        .as_str()
                        .filter(|url| url.starts_with("https://"))
                        .map(String::from)
                });
            t.plays = r.get::<_, i64>(9)?.clamp(0, u32::MAX as i64) as u32;
            t.duration = r.get(10)?;
            t.hash = r.get(11)?;
            t.cached = legacy_audio(dir, &t, &meta);
            t.downloaded = t.cached.is_some() && r.get::<_, bool>(24)?;
            t.available = r.get::<_, String>(12)? == "ok"
                && !matches!(&t.source,Source::File(p) if p.as_os_str().is_empty());
            t.reaction = r.get::<_, i64>(17)?.signum() as i8;
            t.last_played = r.get(19)?;
            t.liked_at = r.get(20)?;
            t.unsaved = !r.get::<_, bool>(21)?;
            t.year = r.get::<_, Option<i64>>(22)?.and_then(|v| v.try_into().ok());
            t.added_at = r.get(23)?;
            t.features = r
                .get::<_, Option<String>>(18)?
                .and_then(|raw| Features::from_analysis(&serde_json::from_str(&raw).ok()?));
            Ok(t)
        },
    )?;
    rows.collect()
}

pub const EXTENSIONS: &[&str] = &[
    "wav", "wv", "flac", "mp3", "ogg", "oga", "opus", "webm", "m4a", "aac", "aif", "aiff", "mp4",
    "mkv",
];

pub fn file(path: PathBuf, data: Option<&Path>, cached: Option<Track>) -> Option<Track> {
    use lofty::{
        file::{AudioFile, TaggedFileExt},
        tag::Accessor,
    };
    use sha2::{Digest, Sha256};
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    if !EXTENSIONS.contains(&ext.as_str()) {
        return None;
    }
    let path = path.canonicalize().unwrap_or(path);
    let id = format!(
        "file:{:x}",
        Sha256::digest(path.as_os_str().as_encoded_bytes())
    );
    let mut t = Track::new(
        id,
        Source::File(path.clone()),
        path.file_stem()?.to_string_lossy().into(),
    );
    t.artist = crate::i18n::tr("Локальный файл", "Local file").into();
    let Ok(info) = path.metadata() else {
        if let Some(old) = cached {
            t = old;
        }
        t.available = false;
        return Some(t);
    };
    if !info.is_file() {
        return None;
    }
    let modified = info
        .modified()
        .ok()
        .and_then(|m| m.duration_since(std::time::UNIX_EPOCH).ok())
        .unwrap_or_default();
    t.hash = format!("{}:{}:{}", t.id, info.len(), modified.as_nanos());
    let rehash = cached.as_ref().is_some_and(|old| old.file_stamp.is_some());
    if let Some(old) = cached.filter(|old| {
        old.available
            && old.file_stamp.as_ref().unwrap_or(&old.hash) == &t.hash
            && old.source == t.source
            && old.id == t.id
            && old
                .cover
                .as_ref()
                .and_then(|url| url.strip_prefix("file://"))
                .is_none_or(|p| Path::new(p).is_file())
    }) {
        return Some(old);
    }
    if rehash {
        import::identify(&mut t);
    }
    if let Ok(tagged) = lofty::read_from_path(&path) {
        t.duration = tagged.properties().duration().as_secs_f32();
        if let Some(tag) = tagged.primary_tag().or_else(|| tagged.first_tag()) {
            if let Some(title) = tag.title() {
                t.title = title.into_owned()
            }
            if let Some(artist) = tag.artist() {
                t.artist = artist.into_owned()
            }
            t.album = tag.album().unwrap_or_default().into_owned();
            t.album_artist = tag
                .get_string(&lofty::tag::ItemKey::AlbumArtist)
                .unwrap_or_default()
                .into();
            t.genre = tag.genre().unwrap_or_default().into_owned();
            t.year = tag.year();
            t.track_no = tag.track();
            t.disc_no = tag.disk();
            if let Some(dir) = data {
                t.cover = import::embedded_cover(dir, tag);
            }
        }
    }
    Some(t)
}
