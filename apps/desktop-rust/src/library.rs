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
    pub title: String,
    pub artist: String,
    pub duration: f32,
    pub cover: Option<String>,
}

pub fn library(dir: &Path) -> rusqlite::Result<Vec<Track>> {
    let db =
        Connection::open_with_flags(dir.join("automix.sqlite"), OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let mut stmt=db.prepare("SELECT t.title,t.artist,t.duration,t.cover_id,
 (SELECT path FROM track_sources WHERE track_id=t.id AND path IS NOT NULL ORDER BY id LIMIT 1) AS file
 FROM tracks t WHERE t.provider='local' AND file IS NOT NULL ORDER BY t.added_at DESC")?;
    stmt.query_map([], |r| {
        let cover = r
            .get::<_, Option<String>>(3)?
            .filter(|s| Path::new(s).file_name() == Some(s.as_ref()))
            .map(|s| format!("file://{}", dir.join("covers").join(s).display()));
        Ok(Track {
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
 CREATE TABLE track_sources(id,track_id,path);
 INSERT INTO tracks VALUES(1,'One','Artist',42,'a.jpg','local',1),(2,'Two','Artist',50,NULL,'local',2),(3,'Cloud','',1,NULL,'yandex',3);
 INSERT INTO track_sources VALUES(1,1,'one.wav'),(2,1,'copy.wav'),(3,2,'two.wav'),(4,3,'other');").unwrap();
        let items = library(&dir).unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].title, "Two");
        assert_eq!(items[1].source, Source::File("one.wav".into()));
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
