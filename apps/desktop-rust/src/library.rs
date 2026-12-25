use rusqlite::{Connection, OpenFlags};
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, PartialEq)]
pub enum Source {
    File(PathBuf),
    Spotify(String),
    Remote(crate::catalog::Catalog, serde_json::Value),
}

#[derive(Clone, Debug)]
pub struct Track {
    pub source: Source,
    pub reaction: i8,
    pub title: String,
    pub artist: String,
    pub duration: f32,
    pub cover: Option<String>,
}

pub fn data_dir() -> Result<Option<PathBuf>, String> {
    if let Some(dir) = std::env::var_os("MORA_DATA") {
        return Ok(Some(dir.into()));
    }
    let Some(base) = std::env::var_os("LOCALAPPDATA") else {
        return Ok(None);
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

// Offline subset of MORA's wave: skip dislikes, favor likes and alternate artists.
pub fn wave(tracks: &[Track], current: Option<&Track>) -> Vec<Track> {
    use rand::seq::SliceRandom;
    let mut pool: Vec<_> = tracks
        .iter()
        .filter(|t| t.reaction >= 0 && current.is_none_or(|c| t.source != c.source))
        .collect();
    pool.shuffle(&mut rand::rng());
    pool.sort_by_key(|t| std::cmp::Reverse(t.reaction));
    let mut picks = Vec::<Track>::new();
    while !pool.is_empty() && picks.len() < 6 {
        let previous = picks.last().or(current);
        let index = pool
            .iter()
            .position(|t| previous.is_none_or(|p| p.artist != t.artist))
            .unwrap_or(0);
        picks.push(pool.remove(index).clone())
    }
    picks
}

pub fn library(dir: &Path) -> rusqlite::Result<Vec<Track>> {
    let db =
        Connection::open_with_flags(dir.join("automix.sqlite"), OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let mut stmt=db.prepare("SELECT t.title,t.artist,t.duration,t.cover_id,
 (SELECT path FROM track_sources WHERE track_id=t.id AND path IS NOT NULL ORDER BY id LIMIT 1) AS file,
 COALESCE((SELECT value FROM reactions WHERE track_id=t.id),0)
 FROM tracks t WHERE t.provider='local' AND file IS NOT NULL ORDER BY t.added_at DESC")?;
    stmt.query_map([], |r| {
        let cover = r
            .get::<_, Option<String>>(3)?
            .filter(|s| Path::new(s).file_name() == Some(s.as_ref()))
            .map(|s| format!("file://{}", dir.join("covers").join(s).display()));
        Ok(Track {
            reaction: r.get(5)?,
            title: r.get(0)?,
            artist: r.get(1)?,
            duration: r.get(2)?,
            cover,
            source: Source::File(r.get::<_, String>(4)?.into()),
        })
    })?
    .collect()
}

pub fn file(path: PathBuf) -> Option<Track> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    if !matches!(ext.as_str(), "wav" | "flac" | "mp3" | "ogg" | "m4a" | "aac") {
        return None;
    }
    Some(Track {
        reaction: 0,
        title: path.file_stem()?.to_string_lossy().into(),
        artist: "Локальный файл".into(),
        source: Source::File(path),
        duration: 0.,
        cover: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn existing_library() {
        let dir = std::env::temp_dir().join(format!("mora-test-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        assert!(library(&dir).is_err());
        let db = Connection::open(dir.join("automix.sqlite")).unwrap();
        db.execute_batch("CREATE TABLE tracks(id,title,artist,duration,cover_id,provider,added_at);
 CREATE TABLE reactions(track_id,value); INSERT INTO reactions VALUES(1,1),(2,-1); CREATE TABLE track_sources(id,track_id,path);
 INSERT INTO tracks VALUES(1,'One','Artist',42,'a.jpg','local',1),(2,'Two','Artist',50,NULL,'local',2),(3,'Cloud','',1,NULL,'yandex',3);
 INSERT INTO track_sources VALUES(1,1,'one.wav'),(2,1,'copy.wav'),(3,2,'two.wav'),(4,3,'other');").unwrap();
        let items = library(&dir).unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(wave(&items, None).len(), 1);
        assert_eq!(wave(&items, None)[0].title, "One");
        assert!(wave(&items, Some(&items[1])).is_empty());
        assert_eq!(items[0].title, "Two");
        assert_eq!(items[1].source, Source::File("one.wav".into()));
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
