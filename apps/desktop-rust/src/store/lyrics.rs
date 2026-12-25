use super::*;
use crate::lyrics::Sheet;

impl Store {
    fn lyric_setting(&self, name: &str) -> Result<Option<String>> {
        for db in std::iter::once(&self.db).chain(self.legacy.iter()) {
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
