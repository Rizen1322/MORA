use super::*;
use crate::lyrics::Sheet;

fn lyric_value<'a>(
    connections: impl Iterator<Item = &'a Connection>,
    name: &str,
) -> Result<Option<String>> {
    for db in connections {
        let item = db
            .query_row(
                "SELECT value FROM kv WHERE key=? AND length(value)<=4194304",
                [name],
                |r| r.get(0),
            )
            .optional()?;
        if item.is_some() {
            return Ok(item);
        }
    }
    Ok(None)
}

impl Store {
    fn lyric_setting(&self, name: &str) -> Result<Option<String>> {
        lyric_value(std::iter::once(&self.db).chain(self.legacy.iter()), name)
    }

    /// Resolve database keys here, then let a worker read files and parse tags.
    pub fn lyric_loader(
        &self,
        track: &Track,
    ) -> Result<(i32, impl FnOnce() -> Option<Sheet> + use<>)> {
        let mut keys = crate::lyrics::keys(track);
        let mut track = track.clone();
        // The previous desktop client could replace remote:yandex:<id> with
        // the cached recording hash. Match the exact edition before the base id.
        if let Source::Remote(crate::Catalog::Yandex, id) = &track.source
            && track.hash.len() != 64
            && let Some(db) = &self.legacy
            && let Ok(hash) = db.query_row(
                "SELECT t.content_hash FROM track_sources s JOIN tracks t ON t.id=s.track_id
                 WHERE s.provider='yandex' AND s.external_id IN (?1,?2) AND length(t.content_hash)=64
                 ORDER BY s.external_id=?1 DESC LIMIT 1",
                params![id, id.split(':').next()], |r| r.get::<_, String>(0),
            )
            && hash.bytes().all(|c| c.is_ascii_hexdigit())
        {
            keys.push(hash.clone());
            track.hash = hash;
        }
        let first = |prefix: &str| -> Result<Option<String>> {
            for key in &keys {
                if let Some(value) = self.lyric_setting(&format!("{prefix}:{key}"))? {
                    return Ok(Some(value));
                }
            }
            Ok(None)
        };
        let offset = first("lyricsOffset")?
            .and_then(|s| s.parse().ok())
            .unwrap_or(0i32)
            .clamp(-30000, 30000);
        let edit = first("lyricsEdit")?;
        let cache = first("lyricsCache")?;
        let dir = self.dir.clone();
        Ok((offset, move || {
            crate::lyrics::local(&track, dir.as_deref(), edit, cache)
        }))
    }

    // One read-only connection per database for a background library scan.
    pub fn lyric_reader(
        dir: Option<&std::path::Path>,
    ) -> Result<impl Fn(&str) -> Result<Option<String>> + use<>> {
        let mut connections = Vec::new();
        if let Some(dir) = dir {
            for name in ["native.sqlite", "automix.sqlite"] {
                let path = dir.join(name);
                if path.is_file() {
                    connections.push(Connection::open_with_flags(
                        path,
                        OpenFlags::SQLITE_OPEN_READ_ONLY,
                    )?);
                }
            }
        }
        Ok(move |key: &str| lyric_value(connections.iter(), key))
    }

    pub fn lyric_offset(&self, key: &str) -> Result<i32> {
        Ok(self
            .lyric_setting(&format!("lyricsOffset:{key}"))?
            .and_then(|v| v.parse().ok())
            .unwrap_or(0i32)
            .clamp(-30000, 30000))
    }
    pub fn save_lyric_offset(&self, key: &str, offset: i32) -> Result<()> {
        self.db.execute(
            "INSERT OR REPLACE INTO kv VALUES(?,?)",
            params![
                format!("lyricsOffset:{key}"),
                offset.clamp(-30000, 30000).to_string()
            ],
        )?;
        Ok(())
    }
    pub fn lyric_edit(&self, key: &str) -> Result<Option<String>> {
        self.lyric_setting(&format!("lyricsEdit:{key}"))
    }
    pub fn lyric_cache(&self, key: &str) -> Result<Option<String>> {
        self.lyric_setting(&format!("lyricsCache:{key}"))
    }
    pub fn save_lyrics(&self, key: &str, sheet: Option<&Sheet>, edited: bool) -> Result<()> {
        let name = if edited { "lyricsEdit" } else { "lyricsCache" };
        self.db.execute(
            "INSERT OR REPLACE INTO kv VALUES(?,?)",
            params![format!("{name}:{key}"), serde_json::to_string(&sheet)?],
        )?;
        Ok(())
    }
}

#[test]
fn original_yandex_edition_resolves_its_legacy_transcript_without_touching_the_database() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("automix.sqlite");
    let legacy = Connection::open(&path).unwrap();
    legacy
        .execute_batch(
            "CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT);
        CREATE TABLE tracks(id TEXT,content_hash TEXT);
        CREATE TABLE track_sources(track_id TEXT,provider TEXT,external_id TEXT);
        INSERT INTO track_sources VALUES('song','yandex','211:33');",
        )
        .unwrap();
    let hash = "b".repeat(64);
    legacy
        .execute("INSERT INTO tracks VALUES('song',?)", [&hash])
        .unwrap();
    legacy
        .execute(
            "INSERT INTO kv VALUES(?,'-500')",
            [format!("lyricsOffset:{hash}")],
        )
        .unwrap();
    drop(legacy);
    let before = std::fs::read(&path).unwrap();
    let folder = dir
        .path()
        .join("cache/stems")
        .join(&hash)
        .join("hdemucs-v1");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(
        folder.join("lyrics.json"),
        r#"{"version":"whisper-words-1",
        "lines":[{"start":1,"end":2,"text":"11 22"}],
        "words":[{"start":1,"end":1.25,"word":"11 "},{"start":1.4,"end":1.9,"word":"22"}]}"#,
    )
    .unwrap();
    let db = Store::open(Some(dir.path().into())).unwrap();
    let track = |id| crate::Catalog::Yandex.track(id, "Пример").unwrap();
    let (shift, load) = db.lyric_loader(&track("211:33")).unwrap();
    let sheet = load().unwrap();
    assert_eq!(shift, -500);
    assert_eq!(sheet.source.as_deref(), Some("whisper"));
    assert_eq!(sheet.lines[0].words[1].t, 1.4);
    let (_, other) = db.lyric_loader(&track("211:34")).unwrap();
    assert!(other().is_none());
    assert_eq!(std::fs::read(&path).unwrap(), before);
}

#[test]
fn edits_and_timing_offsets_are_recording_specific_and_resettable() {
    let store = Store::open(None).unwrap();
    let sheet = crate::lyrics::parse("[00:02]123", "edit").unwrap();
    store.save_lyrics("a", Some(&sheet), true).unwrap();
    store.save_lyric_offset("a", -1000).unwrap();
    assert_eq!(store.lyric_offset("a").unwrap(), -1000);
    assert_eq!(store.lyric_offset("b").unwrap(), 0);
    assert!(store.lyric_edit("b").unwrap().is_none());
    let saved: Sheet = serde_json::from_str(&store.lyric_edit("a").unwrap().unwrap()).unwrap();
    assert_eq!(saved.plain, "123");
    store.save_lyrics("a", None, true).unwrap();
    assert_eq!(store.lyric_edit("a").unwrap().as_deref(), Some("null"));
}

#[test]
fn lyric_reader_sees_native_and_legacy_edits_without_overwriting_them() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("automix.sqlite");
    let legacy = Connection::open(&path).unwrap();
    legacy.execute_batch("CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT); INSERT INTO kv VALUES('lyricsOffset:a','500'),('lyricsOffset:b','750');").unwrap();
    let store = Store::open(Some(dir.path().into())).unwrap();
    store.save_lyric_offset("a", 1500).unwrap();
    let read = Store::lyric_reader(Some(dir.path())).unwrap();
    assert_eq!(read("lyricsOffset:a").unwrap().as_deref(), Some("1500"));
    assert_eq!(read("lyricsOffset:b").unwrap().as_deref(), Some("750"));
    assert_eq!(read("lyricsOffset:c").unwrap(), None);
    assert_eq!(
        lyric_value([&legacy].into_iter(), "lyricsOffset:a")
            .unwrap()
            .as_deref(),
        Some("500")
    );
}
