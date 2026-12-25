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
