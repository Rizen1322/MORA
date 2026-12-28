//! Leave the stable client's library read-only. Native imports, plays, settings
//! and analysis live in the same profile, in a separate SQLite file.
use crate::{
    library::{self, ANALYZER, Source, Track},
    wave::{Features, Play},
};
#[cfg(test)]
mod legacy_profile;
mod lyrics;
mod playlists;
mod queue;
mod upgrade;
pub(crate) use playlists::{Archive, PlaylistLink};
pub use playlists::{Change, Playlist};
mod ratings;
mod reviewed;
#[cfg(any(windows, test))]
pub(crate) mod secrets;
pub mod smart;
pub(crate) mod statistics;
mod versions;
use anyhow::Result;
pub use ratings::REASONS;
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::PathBuf;

pub fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

pub struct Store {
    pub accounts: crate::catalog::Accounts,
    ratings: std::cell::OnceCell<std::sync::Arc<Value>>,
    db: Connection,
    legacy: Option<Connection>,
    pub dir: Option<PathBuf>,
}
impl Store {
    /// A worker can consult analysis and transition data without holding the UI connection.
    pub fn mix_reader(&self) -> Result<Self> {
        let Some(dir) = &self.dir else {
            return Self::open(None);
        };
        let read = |file: &str| {
            Connection::open_with_flags(dir.join(file), OpenFlags::SQLITE_OPEN_READ_ONLY)
        };
        Ok(Self {
            db: read("native.sqlite")?,
            legacy: self
                .legacy
                .as_ref()
                .map(|_| read("automix.sqlite"))
                .transpose()?,
            dir: self.dir.clone(),
            ratings: Default::default(),
            accounts: Default::default(),
        })
    }

    pub fn open(dir: Option<PathBuf>) -> Result<Self> {
        let (db, legacy) = if let Some(dir) = &dir {
            std::fs::create_dir_all(dir)?;
            let original = dir.join("automix.sqlite");
            let legacy = original
                .is_file()
                .then(|| Connection::open_with_flags(original, OpenFlags::SQLITE_OPEN_READ_ONLY))
                .transpose()?;
            (Connection::open(dir.join("native.sqlite"))?, legacy)
        } else {
            (Connection::open_in_memory()?, None)
        };
        upgrade::before_schema(&db, dir.as_deref())?;
        db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;")?;
        let schema = db.unchecked_transaction()?;
        db.execute_batch("
            CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY,added_at INTEGER NOT NULL,metadata TEXT);
            CREATE TABLE IF NOT EXISTS reactions(track_id TEXT PRIMARY KEY,value INTEGER NOT NULL,updated_at INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS catalog(track_id TEXT PRIMARY KEY,metadata TEXT NOT NULL,added_at INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS plays(id INTEGER PRIMARY KEY,track_id TEXT NOT NULL,started_at INTEGER NOT NULL,played_ms INTEGER NOT NULL,duration_ms INTEGER NOT NULL,end_reason TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS plays_track ON plays(track_id);
            CREATE INDEX IF NOT EXISTS plays_started ON plays(started_at);
            CREATE INDEX IF NOT EXISTS files_added ON files(added_at);
            CREATE INDEX IF NOT EXISTS catalog_added ON catalog(added_at);
            CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY,value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS playlists(id TEXT PRIMARY KEY,name TEXT NOT NULL,updated_at INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS smart_playlists(id TEXT PRIMARY KEY,name TEXT NOT NULL,rules TEXT NOT NULL,created_at INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS playlist_tracks(id INTEGER PRIMARY KEY AUTOINCREMENT,playlist_id TEXT NOT NULL,track_id TEXT NOT NULL,position INTEGER NOT NULL,metadata TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS playlist_order ON playlist_tracks(playlist_id,position,id);
            CREATE TABLE IF NOT EXISTS transition_recipes(playlist_id TEXT NOT NULL,from_entry INTEGER NOT NULL,to_entry INTEGER NOT NULL,from_hash TEXT NOT NULL,to_hash TEXT NOT NULL,recipe TEXT NOT NULL,PRIMARY KEY(playlist_id,from_entry,to_entry));
            CREATE TABLE IF NOT EXISTS analysis(content_hash TEXT NOT NULL,version TEXT NOT NULL,summary TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(content_hash,version));
            CREATE TABLE IF NOT EXISTS transition_log(id INTEGER PRIMARY KEY,plan TEXT NOT NULL,rating TEXT,rating_reason TEXT,outcome TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS transition_rating ON transition_log(rating);
        ")?;
        if !db.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('reactions') WHERE name='updated_at')",
            [],
            |r| r.get::<_, bool>(0),
        )? {
            db.execute(
                "ALTER TABLE reactions ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0",
                [],
            )?;
        }
        if !db.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('files') WHERE name='metadata')",
            [],
            |r| r.get::<_, bool>(0),
        )? {
            db.execute("ALTER TABLE files ADD COLUMN metadata TEXT", [])?;
        }
        db.pragma_update(None, "user_version", upgrade::VERSION)?;
        schema.commit()?;
        Ok(Self {
            accounts: crate::catalog::Accounts::environment(),
            ratings: Default::default(),
            db,
            legacy,
            dir,
        })
    }

    pub fn tracks(&self) -> Result<Vec<Track>> {
        let mut tracks = vec![];
        let mut updates = vec![];
        let mut paths = self
            .db
            .prepare("SELECT path,metadata,added_at FROM files ORDER BY added_at DESC,rowid")?;
        for row in paths.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, i64>(2)?,
            ))
        })? {
            let (path, raw, added_at) = row?;
            let cached = raw
                .as_deref()
                .and_then(|s| serde_json::from_str::<Track>(s).ok());
            let hash = cached.as_ref().map(|t| t.hash.clone());
            if let Some(mut t) = library::file(path.clone().into(), self.dir.as_deref(), cached) {
                t.added_at = added_at;
                if t.available && hash.as_ref() != Some(&t.hash) {
                    updates.push((serde_json::to_string(&t)?, path));
                }
                tracks.push(t)
            }
        }
        if !updates.is_empty() {
            let tx = self.db.unchecked_transaction()?;
            {
                let mut update = tx.prepare("UPDATE files SET metadata=? WHERE path=?")?;
                for (meta, path) in updates {
                    update.execute(params![meta, path])?;
                }
            }
            tx.commit()?;
        }
        let mut catalog = self.db.prepare(
            "SELECT metadata,added_at FROM catalog WHERE json_valid(metadata) AND (
                coalesce(json_extract(metadata,'$.unsaved'),0)=0
                OR track_id IN (SELECT track_id FROM reactions WHERE value!=0)
                OR track_id IN (SELECT track_id FROM plays ORDER BY id DESC LIMIT 800))
                ORDER BY added_at DESC",
        )?;
        for entry in catalog.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))? {
            let (raw, added_at) = entry?;
            if let Ok(mut t) = serde_json::from_str::<Track>(&raw)
                && !matches!(t.source, Source::File(_))
            {
                t.added_at = added_at;
                tracks.push(t)
            }
        }
        if let (Some(db), Some(dir)) = (&self.legacy, &self.dir) {
            let native: std::collections::HashMap<_, _> = tracks
                .iter()
                .enumerate()
                .map(|(i, t)| (t.id.clone(), i))
                .collect();
            let include_plays = self.legacy_history_enabled()?;
            for mut original in library::legacy(db, dir)? {
                if !include_plays {
                    original.plays = 0;
                    original.last_played = 0;
                }
                if let Some(&i) = native.get(&original.id) {
                    // A legacy history item can be explicitly saved in this profile.
                    original.unsaved &= tracks[i].unsaved;
                    tracks[i] = original;
                } else {
                    tracks.push(original);
                }
            }
        }
        let mut state=self.db.prepare("SELECT
            (SELECT value FROM reactions WHERE track_id=?1),
            (SELECT count(*) FROM plays WHERE track_id=?1 AND end_reason!='skip' AND (played_ms>30000 OR end_reason IN ('finished','transition'))),
            (SELECT summary FROM analysis WHERE content_hash=?2 AND version=?3),
            (SELECT max(started_at) FROM plays WHERE track_id=?1),
            (SELECT updated_at FROM reactions WHERE track_id=?1)")?;
        for t in &mut tracks {
            let (reaction, plays, summary, last, liked) =
                state.query_row(params![t.id, t.hash, ANALYZER], |r| {
                    Ok((
                        r.get::<_, Option<i8>>(0)?,
                        r.get::<_, u32>(1)?,
                        r.get::<_, Option<String>>(2)?,
                        r.get::<_, Option<i64>>(3)?,
                        r.get::<_, Option<i64>>(4)?,
                    ))
                })?;
            if let Some(value) = reaction {
                t.reaction = value
            }
            t.plays = t.plays.saturating_add(plays);
            t.last_played = t.last_played.max(last.unwrap_or_default());
            t.liked_at = t.liked_at.max(liked.unwrap_or_default());
            if let Some(summary) = summary.and_then(|s| serde_json::from_str::<Value>(&s).ok()) {
                t.features = Features::from_analysis(&summary);
                if let Some(duration) = summary["duration"].as_f64() {
                    t.duration = duration as f32
                }
            }
        }
        if let Some(dir) = &self.dir {
            crate::downloads::restore(dir, &mut tracks);
        }
        for track in tracks.iter_mut().filter(|t| !t.available && matches!(t.source, Source::File(_))) {
            track.available = self.version(track).ok().flatten().is_some();
        }
        Ok(tracks)
    }

    pub fn remember_files(&self, tracks: &[Track], at: i64) -> Result<()> {
        let tx = self.db.unchecked_transaction()?;
        {
            let mut query =
                tx.prepare("INSERT OR REPLACE INTO files(path,added_at,metadata) VALUES(?,?,?)")?;
            for t in tracks {
                if let Source::File(path) = &t.source {
                    query.execute(params![
                        path.to_string_lossy(),
                        at,
                        serde_json::to_string(t)?
                    ])?;
                }
            }
        }
        tx.commit()?;
        Ok(())
    }
    pub fn remember(&self, t: &Track) -> Result<()> {
        if matches!(t.source, Source::File(_)) {
            self.remember_files(std::slice::from_ref(t), now())?;
        } else {
            self.db.execute(
                "INSERT OR REPLACE INTO catalog VALUES(?,?,?)",
                params![t.id, serde_json::to_string(t)?, now()],
            )?;
        }
        Ok(())
    }

    pub fn save_local_likes(&self, tracks: &[Track]) -> Result<()> {
        let tx = self.db.unchecked_transaction()?;
        {
            let mut save = tx.prepare("INSERT OR REPLACE INTO catalog VALUES(?,?,?)")?;
            let mut like = tx.prepare("INSERT OR REPLACE INTO reactions VALUES(?,1,?)")?;
            for t in tracks {
                if !matches!(t.source, Source::File(_)) {
                    save.execute(params![t.id, serde_json::to_string(t)?, t.liked_at])?;
                }
                like.execute(params![t.id, t.liked_at])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn react(&self, id: &str, value: i8) -> Result<()> {
        self.db.execute(
            "INSERT OR REPLACE INTO reactions VALUES(?,?,?)",
            params![id, value, now()],
        )?;
        Ok(())
    }

    pub fn history(&self) -> Result<Vec<Play>> {
        Ok(self.listens()?.into_iter().map(|item| item.play).collect())
    }

    pub fn played(&self, p: &Play, reason: &str) -> Result<()> {
        self.db.execute("INSERT INTO plays(track_id,started_at,played_ms,duration_ms,end_reason) VALUES(?,?,?,?,?)",params![p.id,p.at,p.played_ms,p.duration_ms,reason])?;
        Ok(())
    }

    pub fn settings(&self) -> Result<Value> {
        for db in std::iter::once(&self.db).chain(self.legacy.iter()) {
            if !playlists::has_table(db, "kv")? {
                continue;
            }
            let raw: Option<String> = db
                .query_row("SELECT value FROM kv WHERE key='settings'", [], |r| {
                    r.get(0)
                })
                .optional()?;
            if let Some(mut settings) = raw
                .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                .filter(Value::is_object)
            {
                // Same v1 migration as apps/server/src/automix.ts, applied in memory.
                if settings["version"].as_u64().unwrap_or(1) < 2 {
                    for (key, old, new) in [
                        ("maxStretchPercent", 6, 12),
                        ("maxBlendSeconds", 24, 32),
                        ("loudnessTarget", -14, -16),
                    ] {
                        if settings["automix"][key] == old {
                            settings["automix"][key] = json!(new)
                        }
                    }
                }
                upgrade::desktop(&mut settings, self.dir.as_deref());
                return upgrade::folders(settings, self.legacy.as_ref());
            }
        }
        let mut settings = json!({});
        upgrade::desktop(&mut settings, self.dir.as_deref());
        upgrade::folders(settings, self.legacy.as_ref())
    }

    pub fn save_settings(&self, settings: &Value) -> Result<()> {
        self.db.execute(
            "INSERT OR REPLACE INTO kv VALUES('settings',?)",
            [settings.to_string()],
        )?;
        Ok(())
    }

    pub fn spotify_device_id(&self) -> Result<String> {
        let current: Option<String> = self
            .db
            .query_row(
                "SELECT value FROM kv WHERE key='spotifyDeviceId'",
                [],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(id) = current
            && uuid::Uuid::try_parse(&id).is_ok()
        {
            return Ok(id);
        }
        let id = uuid::Uuid::new_v4().to_string();
        self.db.execute(
            "INSERT OR REPLACE INTO kv VALUES('spotifyDeviceId',?)",
            [&id],
        )?;
        Ok(id)
    }

    pub fn hidden_tracks(&self) -> Result<HashSet<String>> {
        for db in std::iter::once(&self.db).chain(self.legacy.iter()) {
            if !playlists::has_table(db, "kv")? {
                continue;
            }
            let raw: Option<String> = db
                .query_row("SELECT value FROM kv WHERE key='library:hidden'", [], |r| {
                    r.get(0)
                })
                .optional()?;
            if let Some(raw) = raw {
                return Ok(serde_json::from_str(&raw)?);
            }
        }
        Ok(Default::default())
    }

    pub fn set_hidden_tracks(&self, ids: &HashSet<String>) -> Result<()> {
        self.db.execute(
            "INSERT OR REPLACE INTO kv VALUES('library:hidden',?)",
            [serde_json::to_string(ids)?],
        )?;
        Ok(())
    }

    pub fn outbox(&self, key: &str) -> Result<Option<String>> {
        Ok(self
            .db
            .query_row("SELECT value FROM kv WHERE key=?", [key], |r| r.get(0))
            .optional()?)
    }

    pub fn save_outbox(&self, key: &str, data: Option<String>) -> Result<()> {
        if let Some(json) = data {
            self.db
                .execute("INSERT OR REPLACE INTO kv VALUES(?,?)", params![key, json])?;
        } else {
            self.db.execute("DELETE FROM kv WHERE key=?", [key])?;
        }
        Ok(())
    }

    pub fn analysis(&self, hash: &str) -> Result<Option<Value>> {
        if hash.is_empty() {
            return Ok(None);
        }
        for db in std::iter::once(&self.db).chain(self.legacy.iter()) {
            if !playlists::has_table(db, "analysis")? {
                continue;
            }
            let data:Option<String>=db.query_row("SELECT data FROM analysis WHERE content_hash=? AND version=? AND data IS NOT NULL",params![hash,ANALYZER],|r|r.get(0)).optional()?;
            if let Some(mut analysis) = data
                .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
                .filter(|v| {
                    v["version"] == ANALYZER && v["duration"].is_number() && v["curves"].is_object()
                })
            {
                // The desktop plays original mixes, not separated voice buffers.
                analysis.as_object_mut().unwrap().remove("vocalActivity");
                return Ok(Some(analysis));
            }
        }
        Ok(None)
    }

    pub fn transition(&self, plan: &Value, outcome: &Value) -> Result<i64> {
        self.db.execute(
            "INSERT INTO transition_log(plan,outcome) VALUES(?,?)",
            params![plan.to_string(), outcome.to_string()],
        )?;
        Ok(self.db.last_insert_rowid())
    }
    pub fn remember_analysis(&self, hash: &str, data: &Value) -> Result<()> {
        if hash.is_empty() {
            return Ok(());
        }
        let summary = json!({"duration":data["duration"],"features":data["features"],"bpm":data["beat"]["bpm"],"camelot":data["key"]["camelot"],
            "rhythm":data["rhythmStrength"],"lufs":data["loudness"]["integratedLufs"]});
        self.db.execute(
            "INSERT OR REPLACE INTO analysis VALUES(?,?,?,?)",
            params![hash, ANALYZER, summary.to_string(), data.to_string()],
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn hidden_list_can_be_cleared_without_writing_the_original() {
        let dir = tempfile::tempdir().unwrap();
        let legacy = Connection::open(dir.path().join("automix.sqlite")).unwrap();
        legacy
            .execute_batch(
                "CREATE TABLE kv(key,value);INSERT INTO kv VALUES('library:hidden','[\"one\"]');",
            )
            .unwrap();
        let db = Store::open(Some(dir.path().into())).unwrap();
        assert!(db.hidden_tracks().unwrap().contains("one"));
        db.set_hidden_tracks(&HashSet::new()).unwrap();
        assert!(db.hidden_tracks().unwrap().is_empty());
        assert_eq!(
            legacy
                .query_row("SELECT value FROM kv", [], |row| row.get::<_, String>(0))
                .unwrap(),
            "[\"one\"]"
        );
    }
    #[test]
    fn connect_id_is_random_per_profile_and_survives_restarts() {
        let dir = tempfile::tempdir().unwrap();
        let id = || {
            Store::open(Some(dir.path().into()))
                .unwrap()
                .spotify_device_id()
                .unwrap()
        };
        assert_eq!(id(), id());
        assert_ne!(
            id(),
            Store::open(None).unwrap().spotify_device_id().unwrap()
        );
    }
    #[test]
    fn native_state_never_modifies_the_source_library() {
        let dir = tempfile::tempdir().unwrap();
        let original = dir.path().join("automix.sqlite");
        let db = Connection::open(&original).unwrap();
        db.execute_batch("CREATE TABLE tracks(id TEXT, title,artist,album,album_artist,genre,track_no,disc_no,cover_id,play_count,duration,content_hash,status,added_at,saved,last_played_at);
        CREATE TABLE track_bindings(track_id,asset_id);
        CREATE TABLE track_sources(id,track_id,path,provider,external_id,meta);
        CREATE TABLE reactions(track_id,value,updated_at);
        CREATE TABLE analysis(content_hash,version,status,summary,data);
        CREATE TABLE kv(key,value);
        CREATE TABLE plays(id,track_id,started_at,played_ms,duration_ms,end_reason);
        CREATE TABLE playlists(id,name,updated_at);
        CREATE TABLE playlist_tracks(id,playlist_id,track_id,position);
        CREATE TABLE spotify_playlist_tracks(id,playlist_id,track_id);
        INSERT INTO spotify_playlist_tracks VALUES
            (2,'original','1123456789012345678901'),
            (1,'original','0123456789012345678901'),
            (3,'original','../bad-id');
        CREATE TABLE transition_recipes(playlist_id,from_entry,to_entry,from_hash,to_hash,recipe);
        INSERT INTO playlists VALUES('original','Mix',1);
        INSERT INTO playlist_tracks VALUES(1,'original','one',0),(2,'original','two',1);
        INSERT INTO transition_recipes VALUES('original',1,2,'new','new','{\"version\":1}');
        INSERT INTO tracks VALUES('one','Original','Artist','Album','','',1,1,'a.jpg',3,20,'old','ok',1,1,NULL),('two','Restored','','','','',NULL,NULL,NULL,0,23,'new','ok',2,0,NULL);
        INSERT INTO track_bindings VALUES('one','two');
        INSERT INTO track_sources VALUES(1,'one','old.wav','local',NULL,NULL),(2,'two','new.wav','local',NULL,NULL);
        INSERT INTO reactions VALUES('one',1,6);
        INSERT INTO tracks VALUES('hidden','History','','','','',NULL,NULL,NULL,0,23,'yandex:19','ok',0,0,NULL);
        INSERT INTO track_sources VALUES(3,'hidden',NULL,'yandex','19:20',NULL);
        INSERT INTO reactions VALUES('hidden',-1,8);
        INSERT INTO plays VALUES(1,'one',120,18000,20000,'finished');
        INSERT INTO kv VALUES('settings','{\"automix\":{\"maxStretchPercent\":6}}');").unwrap();
        let sound = dir.path().join("old.wav");
        std::fs::write(&sound, []).unwrap();
        db.execute(
            "UPDATE track_sources SET path=? WHERE id=1",
            [sound.to_str().unwrap()],
        )
        .unwrap();
        drop(db);
        let before = std::fs::read(&original).unwrap();
        let store = Store::open(Some(dir.path().into())).unwrap();
        let tracks = store.tracks().unwrap();
        assert_eq!(tracks.len(), 2);
        assert!(!tracks[1].collected());
        assert_eq!(tracks[1].reaction, -1);
        assert_eq!(tracks[0].title, "Original");
        assert_eq!(tracks[0].source, Source::File("new.wav".into()));
        assert_eq!(tracks[0].hash, "new");
        assert_eq!(tracks[0].reaction, 1);
        assert!(store.has_version(&tracks[0]).unwrap());
        store.bind_version(&tracks[0], None).unwrap();
        assert!(!store.has_version(&tracks[0]).unwrap());
        let old = store.version(&tracks[0]).unwrap().unwrap();
        assert_eq!(old.source, Source::File(sound));
        assert_eq!((old.hash.as_str(), old.reaction), ("old", 1));
        let playlist = store.playlists().unwrap().remove(0);
        let items = store.playlist_tracks(&playlist, &tracks).unwrap();
        assert_eq!(items.len(), 4);
        assert_eq!(items[1].title, "Restored");
        assert_eq!(items[2].id, "spotify:track:0123456789012345678901");
        assert_eq!(items[2].entry.as_ref().unwrap().id, -1);
        assert_eq!(
            items[3].source,
            Source::Spotify("spotify:track:1123456789012345678901".into())
        );
        let id = store.append_playlist(None, "Копия", &items).unwrap();
        let copy = store
            .playlists()
            .unwrap()
            .into_iter()
            .find(|list| list.id == id)
            .unwrap();
        let restored = store.playlist_tracks(&copy, &tracks).unwrap();
        assert_eq!(restored[2].source, items[2].source);
        assert_eq!(restored[3].source, items[3].source);
        assert!(store.recipe(&items[0], &items[1]).unwrap().is_some());
        store.set_recipe(&items[0], &items[1], Value::Null).unwrap();
        assert!(store.recipe(&items[0], &items[1]).unwrap().is_none());
        store.change_playlist(&playlist, Change::Delete).unwrap();
        assert!(!store.playlists().unwrap().iter().any(|list| list.id == playlist.id));
        assert_eq!(
            store.settings().unwrap()["automix"]["maxStretchPercent"],
            12
        );
        store.react("one", -1).unwrap();
        store
            .played(
                &Play {
                    id: "one".into(),
                    at: 150,
                    played_ms: 420,
                    duration_ms: 23000,
                    skipped: true,
                },
                "skip",
            )
            .unwrap();
        let history = store.history().unwrap();
        assert_eq!(history.len(), 2);
        assert!(history[0].skipped);
        assert_eq!(store.tracks().unwrap()[0].reaction, -1);
        let mut hidden = tracks[1].clone();
        hidden.unsaved = false;
        store.remember(&hidden).unwrap();
        let restored = store.tracks().unwrap();
        assert_eq!(restored.len(), 2);
        assert!(restored.iter().any(|t| t.id == "hidden" && t.collected()));
        assert_eq!(std::fs::read(&original).unwrap(), before);
    }
}
