use crate::{catalog::Catalog, wave::Features};
use rusqlite::Connection;
mod import;
pub use import::Import;
use serde_json::Value;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub enum Source {
    File(PathBuf),
    Spotify(String),
    Remote(Catalog, String),
}

impl Source {
    pub fn mixable(&self) -> bool {
        !matches!(self, Self::Spotify(_) | Self::Remote(Catalog::Audius, _))
    }
    pub fn same_recording(&self, other: &Self) -> bool {
        use Catalog::{Music, Yandex, YouTube};
        match (self, other) {
            (Self::Remote(Yandex, a), Self::Remote(Yandex, b)) => {
                a.split(':').next() == b.split(':').next()
            }
            (Self::Remote(YouTube | Music, a), Self::Remote(YouTube | Music, b)) => a == b,
            _ => self == other,
        }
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
    pub track_no: Option<u32>,
    pub disc_no: Option<u32>,
    #[serde(skip)]
    pub plays: u32,
    #[serde(skip)]
    pub last_played: i64,
    #[serde(skip)]
    pub liked_at: i64,
    pub available: bool,
    #[serde(skip)]
    pub features: Option<crate::wave::Features>,
    pub hash: String,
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
    pub source: Source,
    #[serde(skip)]
    pub reaction: i8,
    pub title: String,
    pub artist: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub yandex_artist: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spotify_links: Option<Box<crate::spotify::Links>>,
    pub duration: f32,
    pub cover: Option<String>,
}
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct Occurrence {
    pub playlist: String,
    pub id: i64,
}

impl Track {
    pub fn collected(&self) -> bool {
        !self.unsaved || self.reaction > 0
    }

    pub fn clear_queue_context(&mut self) {
        self.station = None;
        self.entry = None;
        self.original_index = None;
        self.heard = false;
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
            track_no: None,
            disc_no: None,
            plays: 0,
            last_played: 0,
            liked_at: 0,
            available: true,
            features: None,
            hash: String::new(),
            file_stamp: None,
            reaction: 0,
            artist: String::new(),
            yandex_artist: None,
            spotify_links: None,
            duration: 0.,
            cover: None,
            reason: String::new(),
            station: None,
            original_index: None,
            heard: false,
        }
    }
}
pub fn data_dir() -> Result<Option<PathBuf>, String> {
    if let Some(dir) = std::env::var_os("MORA_DATA") {
        return Ok(Some(dir.into()));
    }
    let Some(base) = std::env::var_os("LOCALAPPDATA") else {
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
        return Ok(root.map(|path| path.join("MORA/data")));
    };
    let profile = crate::profile::choose(Path::new(&base))?;
    let settings = crate::profile::read_settings(&profile)?;
    Ok(Some(
        settings["dataDir"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| profile.join("data")),
    ))
}

pub const ANALYZER: &str = "am-analyzer-14";

pub fn legacy(db: &Connection, dir: &Path) -> rusqlite::Result<Vec<Track>> {
    read_legacy(db, dir, None)
}
pub fn read_legacy(
    db: &Connection,
    dir: &Path,
    ids: Option<&[String]>,
) -> rusqlite::Result<Vec<Track>> {
    // Match Library.mediaId: a replacement recording supplies the sound and analysis,
    // while likes, display metadata and history belong to the original track.
    let mut stmt=db.prepare(
        "SELECT t.id,t.title,t.artist,t.album,t.album_artist,t.genre,t.track_no,t.disc_no,
                t.cover_id,t.play_count,m.duration,m.content_hash,m.status,
                s.path,s.provider,s.external_id,s.meta,coalesce(r.value,0),a.summary,coalesce(t.last_played_at,0),coalesce(r.updated_at,t.added_at),t.saved
         FROM tracks t
         LEFT JOIN track_bindings b ON b.track_id=t.id
         JOIN tracks m ON m.id=coalesce(b.asset_id,t.id)
         JOIN track_sources s ON s.id=(
             SELECT id FROM track_sources WHERE track_id=m.id AND (path IS NOT NULL OR external_id IS NOT NULL)
             ORDER BY path IS NULL,id LIMIT 1)
         LEFT JOIN reactions r ON r.track_id=t.id
         LEFT JOIN analysis a ON a.content_hash=m.content_hash AND a.version=? AND a.status='done'
         WHERE (?2 IS NULL AND (t.saved=1 OR r.value!=0 OR t.id IN
             (SELECT track_id FROM plays ORDER BY id DESC LIMIT 800)))
             OR t.id IN (SELECT value FROM json_each(?2))
         ORDER BY t.added_at DESC")?;
    let rows = stmt.query_map(
        rusqlite::params![ANALYZER, ids.map(|v| serde_json::json!(v).to_string())],
        |r| {
            let meta = r
                .get::<_, Option<String>>(16)?
                .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                .unwrap_or_default();
            let source = if let Some(path) = r.get::<_, Option<String>>(13)? {
                Source::File(path.into())
            } else if r.get::<_, String>(14)? == "spotify" {
                let id: String = r.get(15)?;
                Source::Spotify(if id.starts_with("spotify:") {
                    id
                } else {
                    format!("spotify:track:{id}")
                })
            } else {
                let kind = match r.get::<_, String>(14)?.as_str() {
                    "youtube" => Catalog::YouTube,
                    "soundcloud" => Catalog::SoundCloud,
                    "subsonic" => Catalog::Subsonic,
                    "jamendo" => Catalog::Jamendo,
                    "audius" => Catalog::Audius,
                    "yandex" => Catalog::Yandex,
                    _ => return Ok(None),
                };
                let id: String = r.get(15)?;
                Source::Remote(kind, id)
            };
            let mut t = Track::new(r.get(0)?, source, r.get(1)?);
            t.artist = r.get(2)?;
            t.album = r.get(3)?;
            t.album_artist = r.get(4)?;
            t.genre = r.get(5)?;
            t.track_no = r.get(6)?;
            t.disc_no = r.get(7)?;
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
            t.plays = r.get(9)?;
            t.duration = r.get(10)?;
            t.hash = r.get(11)?;
            t.available = r.get::<_, String>(12)? == "ok";
            t.reaction = r.get(17)?;
            t.last_played = r.get(19)?;
            t.liked_at = r.get(20)?;
            t.unsaved = !r.get::<_, bool>(21)?;
            t.features = r
                .get::<_, Option<String>>(18)?
                .and_then(|raw| Features::from_analysis(&serde_json::from_str(&raw).ok()?));
            Ok(Some(t))
        },
    )?;
    rows.filter_map(Result::transpose).collect()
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
    t.artist = "Локальный файл".into();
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
            t.track_no = tag.track();
            t.disc_no = tag.disk();
            if let Some(dir) = data {
                t.cover = import::embedded_cover(dir, tag);
            }
        }
    }
    Some(t)
}
