//! MORA v1 playlists contain only portable recording identities and metadata.
//! Never accept filesystem paths, covers or playable URLs from a backup.
use super::*;
use crate::{catalog::Catalog, spotify};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Archive {
    format: String,
    version: u8,
    origin: String,
    created_at: String,
    tracks: Vec<Recording>,
    playlists: Vec<List>,
}

#[derive(Serialize, Deserialize)]
struct List {
    key: String,
    name: String,
    description: String,
    tracks: Vec<String>,
}

#[derive(Serialize, Deserialize)]
struct Recording {
    key: String,
    hash: Option<String>,
    title: String,
    artist: String,
    album: String,
    duration: f32,
    #[serde(skip_serializing_if = "Option::is_none")]
    source: Option<Provider>,
}

#[derive(Serialize, Deserialize)]
struct Provider {
    provider: String,
    #[serde(rename = "externalId")]
    external_id: String,
}

fn hash_ok(hash: &str) -> bool {
    hash.len() == 64
        && hash
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

fn text(s: &str, limit: usize) -> String {
    let mut units = 0;
    s.chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= limit
        })
        .collect()
}

impl Recording {
    fn new(t: &Track) -> Self {
        let mut source = None;
        let key = match &t.source {
            Source::Remote(
                kind @ (Catalog::Yandex | Catalog::SoundCloud | Catalog::YouTube | Catalog::Music),
                id,
            ) if kind.track(id, "MORA").is_some()
                && (*kind != Catalog::SoundCloud || id.len() <= 20) =>
            {
                let provider = match kind {
                    Catalog::Yandex => "yandex",
                    Catalog::SoundCloud => "soundcloud",
                    _ => "youtube",
                };
                source = Some(Provider {
                    provider: provider.into(),
                    external_id: id.clone(),
                });
                format!("{provider}:{id}")
            }
            Source::Spotify(uri) if spotify::public_link(t).is_some() => uri.clone(),
            Source::File(_) if t.id.strip_prefix("file:").is_some_and(hash_ok) => t.id.clone(),
            _ => Uuid::new_v4().to_string(),
        };
        Self {
            key,
            hash: hash_ok(&t.hash).then(|| t.hash.clone()),
            title: text(&t.title, 500),
            artist: text(&t.artist, 500),
            album: text(&t.album, 500),
            duration: t.duration.clamp(0., 86400.),
            source,
        }
    }

    fn track(&self) -> Result<Track> {
        ensure!(
            !self.key.is_empty()
                && self.key.encode_utf16().count() <= 100
                && self.hash.as_deref().is_none_or(hash_ok)
                && (0. ..=86400.).contains(&self.duration)
                && [&self.title, &self.artist, &self.album]
                    .iter()
                    .all(|s| s.encode_utf16().count() <= 500),
            "{}", crate::i18n::tr("Повреждён список треков", "Corrupt track list")
        );
        let title = if self.title.trim().is_empty() {
            crate::i18n::tr("Без названия", "Untitled")
        } else {
            self.title.trim()
        };
        let mut track = if let Some(source) = &self.source {
            let kind = match source.provider.as_str() {
                "youtube" => Catalog::YouTube,
                "soundcloud" if source.external_id.len() <= 20 => Catalog::SoundCloud,
                "yandex" => Catalog::Yandex,
                _ => anyhow::bail!("{}", crate::i18n::tr("Некорректный источник трека", "Invalid track source")),
            };
            kind.track(&source.external_id, title)
                .context(crate::i18n::tr("Некорректный идентификатор трека", "Invalid track ID"))?
        } else if let Some(id) = self.key.strip_prefix("spotify:track:") {
            spotify::reference(id).context(crate::i18n::tr("Некорректный идентификатор Spotify", "Invalid Spotify ID"))?
        } else {
            // An unbound local slot has no filesystem target. Keep its exact
            // place, including repeats, until the same audio is imported.
            let mut t = Track::new(
                format!("backup:{}", Uuid::new_v4()),
                Source::File(PathBuf::new()),
                title.into(),
            );
            t.available = false;
            t.hash = self.hash.clone().unwrap_or_default();
            t
        };
        track.title = title.into();
        track.artist = self.artist.clone();
        track.album = self.album.clone();
        track.duration = self.duration;
        Ok(track)
    }
}

impl Store {
    pub(crate) fn backup_origin(&self) -> Result<String> {
        if let Some(origin) = self.outbox("backup.origin")? {
            return Ok(origin);
        }
        let origin = Uuid::new_v4().to_string();
        self.save_outbox("backup.origin", Some(origin.clone()))?;
        Ok(origin)
    }

    pub(crate) fn backup_playlists(&self, tracks: &[Track], origin: &str) -> Result<Archive> {
        let mut archive = Archive::empty(origin)?;
        let mut seen = HashMap::new();
        for list in self.playlists()? {
            let rows = self.playlist_tracks(&list, tracks)?;
            archive.push(&list, &rows, &mut seen);
        }
        archive.validate()?;
        Ok(archive)
    }
}

impl Archive {
    fn empty(origin: &str) -> Result<Self> {
        Ok(Self {
            format: "mora-playlists".into(),
            version: 1,
            origin: origin.into(),
            created_at: ::time::OffsetDateTime::now_utc()
                .format(&::time::format_description::well_known::Rfc3339)?,
            tracks: vec![],
            playlists: vec![],
        })
    }

    pub(crate) fn one(list: &Playlist, tracks: &[Track], origin: &str) -> Result<Self> {
        let mut archive = Self::empty(origin)?;
        archive.push(list, tracks, &mut HashMap::new());
        archive.validate()?;
        Ok(archive)
    }

    fn push(&mut self, list: &Playlist, tracks: &[Track], seen: &mut HashMap<String, String>) {
        let order = tracks
            .iter()
            .map(|t| {
                seen.entry(t.id.clone())
                    .or_insert_with(|| {
                        let record = Recording::new(t);
                        let key = record.key.clone();
                        self.tracks.push(record);
                        key
                    })
                    .clone()
            })
            .collect();
        self.playlists.push(List {
            key: text(&list.id, 100),
            name: text(&list.name, 120),
            description: String::new(),
            tracks: order,
        });
    }

    pub(crate) fn count(&self) -> usize {
        self.playlists.len()
    }

    pub(crate) fn validate(&self) -> Result<()> {
        ensure!(
            self.format == "mora-playlists"
                && self.version == 1
                && !self.origin.is_empty()
                && self.origin.encode_utf16().count() <= 80
                && self.playlists.len() <= 10_000
                && self.tracks.len() <= 100_000,
            "{}", crate::i18n::tr("Нужна резервная копия плейлистов MORA v1", "Select a MORA v1 playlist backup")
        );
        let mut keys = HashSet::new();
        for track in &self.tracks {
            ensure!(keys.insert(&track.key), "{}", crate::i18n::tr("Повторяющийся ключ трека", "Duplicate track key"));
            track.track()?;
        }
        let mut lists = HashSet::new();
        let mut entries = 0;
        for list in &self.playlists {
            entries += list.tracks.len();
            ensure!(
                lists.insert(&list.key)
                    && list.key.encode_utf16().count() <= 100
                    && !list.name.trim().is_empty()
                    && list.name.encode_utf16().count() <= 120
                    && list.description.encode_utf16().count() <= 4000
                    && entries <= 1_000_000
                    && list.tracks.iter().all(|key| keys.contains(key)),
                "{}", crate::i18n::tr("Повреждён список плейлистов", "Corrupt playlist list")
            );
        }
        Ok(())
    }

    /// Repeating the same import leaves the existing copy and all user edits
    /// intact. A changed playlist is imported separately, under a unique name.
    pub(crate) fn restore(&self, store: &Store, known: &[Track]) -> Result<(Vec<String>, usize)> {
        self.validate()?;
        let local: HashMap<_, _> = known
            .iter()
            .filter(|t| t.available && matches!(t.source, Source::File(_)) && hash_ok(&t.hash))
            .map(|t| (t.hash.as_str(), t))
            .collect();
        let remote: HashMap<_, _> = known
            .iter()
            .filter(|t| t.available && !matches!(t.source, Source::File(_)))
            .map(|t| (t.source.recording(), t))
            .collect();
        let mut missing = 0;
        let mut rows = HashMap::new();
        for r in &self.tracks {
            let t = r.track()?;
            let found = match &t.source {
                Source::File(_) => local.get(t.hash.as_str()),
                _ => remote.get(&t.source.recording()),
            };
            let t = found.copied().unwrap_or(&t);
            missing += usize::from(!t.available);
            rows.insert(&r.key, (t.id.clone(), serde_json::to_string(t)?));
        }
        let mut names: HashSet<_> = store
            .playlists()?
            .iter()
            .map(|p| p.name.to_lowercase())
            .collect();
        let tx = store.db.unchecked_transaction()?;
        let mut created = Vec::new();
        let mut insert = tx.prepare(
            "INSERT INTO playlist_tracks(playlist_id,track_id,position,metadata) VALUES(?,?,?,?)",
        )?;
        for list in &self.playlists {
            let key = format!(
                "backup:list:{:x}",
                Sha256::digest(serde_json::to_vec(&(&self.origin, list))?)
            );
            if tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM kv JOIN playlists p ON kv.value=p.id WHERE kv.key=?)",
                [&key],
                |r| r.get::<_, bool>(0),
            )? {
                continue;
            }
            let mut name = list.name.trim().to_owned();
            let mut n = 1;
            while !names.insert(name.to_lowercase()) {
                n += 1;
                name = format!("{} ({n})", text(list.name.trim(), 112));
            }
            let id = format!("native:{}", Uuid::new_v4());
            tx.execute(
                "INSERT INTO playlists VALUES(?,?,?)",
                params![id, name, now()],
            )?;
            for (position, track) in list.tracks.iter().enumerate() {
                let (track_id, metadata) = &rows[track];
                insert.execute(params![id, track_id, position, metadata])?;
            }
            tx.execute("INSERT OR REPLACE INTO kv VALUES(?,?)", params![key, id])?;
            created.push(id);
        }
        drop(insert);
        tx.commit()?;
        Ok((created, missing))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn local() -> Track {
        let mut t = Track::new(
            "one".into(),
            Source::File("/private/demo.wav".into()),
            "Пример".into(),
        );
        t.hash = "a".repeat(64);
        t.cover = Some("https://example.invalid/?access_token=secret".into());
        t
    }

    #[test]
    fn backup_roundtrip_keeps_copies_occurrences_and_missing_slots() {
        let db = Store::open(None).unwrap();
        let file = local();
        let remote = Catalog::YouTube.track("BackupTest1", "Видео").unwrap();
        let spotify = spotify::reference("0000000000000000000000").unwrap();
        let original = db
            .append_playlist(
                None,
                "Вечер",
                &[file.clone(), remote.clone(), spotify.clone(), file.clone()],
            )
            .unwrap();
        db.append_playlist(None, "Второй", &[remote]).unwrap();
        let backup = db
            .backup_playlists(&[], &db.backup_origin().unwrap())
            .unwrap();
        let json = serde_json::to_string(&backup).unwrap();
        assert!(!json.contains("private") && !json.contains("secret"));
        assert_eq!(backup.tracks.len(), 3);
        let copy: Archive = serde_json::from_str(&json).unwrap();
        let (created, missing) = copy.restore(&db, &[]).unwrap();
        assert_eq!(created.len(), 2);
        assert_eq!(missing, 1);
        let playlists = db.playlists().unwrap();
        let restored = playlists.iter().find(|p| p.name == "Вечер (2)").unwrap();
        assert_ne!(original, restored.id);
        let rows = db.playlist_tracks(restored, &[]).unwrap();
        assert_eq!(rows.len(), 4);
        assert!(!rows[0].available);
        assert_eq!(rows[1].id, "youtube:BackupTest1");
        assert_eq!(rows[2].id, spotify.id);
        assert_eq!(rows[0].id, rows[3].id);
        assert_ne!(
            rows[0].entry.as_ref().unwrap().id,
            rows[3].entry.as_ref().unwrap().id
        );
        let rows = db.playlist_tracks(restored, &[file]).unwrap();
        assert!(rows[0].available && rows[0].id == "one");
        db.change_playlist(restored, Change::Rename("Переименован".into()))
            .unwrap();
        assert!(copy.restore(&db, &[]).unwrap().0.is_empty());
        assert_eq!(db.playlists().unwrap().len(), 4);
        assert!(
            db.playlists()
                .unwrap()
                .iter()
                .any(|p| p.name == "Переименован")
        );
    }

    #[test]
    fn corrupt_or_unsafe_archive_does_not_create_partial_playlists() {
        let db = Store::open(None).unwrap();
        let mut archive = Archive::one(
            &Playlist {
                id: "a".into(),
                name: "Тест".into(),
                ..Default::default()
            },
            &[local()],
            "fixture",
        )
        .unwrap();
        archive.playlists.push(List {
            key: "b".into(),
            name: "Тест".into(),
            tracks: vec!["missing".into()],
            description: String::new(),
        });
        assert!(archive.restore(&db, &[]).is_err());
        archive.playlists.pop();
        archive.tracks[0].source = Some(Provider {
            provider: "youtube".into(),
            external_id: "file:///etc/test".into(),
        });
        assert!(archive.restore(&db, &[]).is_err());
        assert!(db.playlists().unwrap().is_empty());
    }
}
