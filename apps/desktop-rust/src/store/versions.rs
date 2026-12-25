//! Version choices belong to this player profile, not to the source file.
//! A null value explicitly restores a recording bound in the read-only library.
use super::*;

fn key(t: &Track) -> String {
    format!("native:recording:{}", t.id)
}

impl Store {
    // The old application stored the ID as either track or track:album. Its
    // history and Wave cache can contain tracks outside the saved library.
    pub(crate) fn restored_yandex(&self, id: &str) -> Option<Track> {
        let dir = self.dir.as_deref()?;
        let mut stmt = self
            .legacy
            .as_ref()?
            .prepare_cached(
                "SELECT t.content_hash,s.meta FROM track_sources s
             JOIN tracks t ON t.id=s.track_id WHERE s.provider='yandex' AND t.status='ok'
             AND (s.external_id=?1 OR (s.external_id>=?2 AND s.external_id<?3))
             ORDER BY t.updated_at DESC",
            )
            .ok()?;
        let mut rows = stmt
            .query(params![id, format!("{id}:"), format!("{id};")])
            .ok()?;
        while let Some(row) = rows.next().ok()? {
            let Some(meta) = row
                .get::<_, String>(1)
                .ok()
                .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            else {
                continue;
            };
            if meta["audioOrigin"] != "uncensored" {
                continue;
            }
            let mut t = crate::Catalog::Yandex.track(id, id)?;
            t.hash = row.get(0).ok()?;
            if let Some(path) = library::legacy_audio(dir, &t, &meta) {
                t.cached = Some(path);
                return Some(t);
            }
        }
        None
    }

    fn legacy_binding(&self, t: &Track) -> Result<bool> {
        let Some(db) = &self.legacy else {
            return Ok(false);
        };
        Ok(db.query_row(
            "SELECT EXISTS(SELECT 1 FROM track_bindings WHERE track_id=? AND asset_id!=track_id)",
            [&t.id],
            |r| r.get(0),
        )?)
    }

    pub(crate) fn has_version(&self, t: &Track) -> Result<bool> {
        match self.outbox(&key(t))? {
            Some(data) => Ok(data != "null"),
            None => self.legacy_binding(t),
        }
    }

    pub(crate) fn version(&self, t: &Track) -> Result<Option<Track>> {
        if !t.source.mixable() {
            return Ok(None);
        }
        let Some(data) = self.outbox(&key(t))? else {
            return Ok(None);
        };
        let version = if data == "null" {
            let (Some(db), Some(dir)) = (&self.legacy, &self.dir) else {
                return Ok(None);
            };
            library::legacy_original(db, dir, &t.id)?
        } else {
            Some(serde_json::from_str::<Track>(&data)?)
        };
        Ok(version.filter(|v| {
            v.available && v.source.mixable() && v.local_path().is_none_or(|path| path.is_file())
        }))
    }

    pub(crate) fn bind_version(&self, t: &Track, source: Option<&Track>) -> Result<()> {
        let value = if let Some(selected) = source {
            let binding = self.version(selected)?;
            let target = binding.as_ref().unwrap_or(selected);
            anyhow::ensure!(
                t.source.mixable() && target.source.mixable() && target.available,
                "Запись недоступна для замены"
            );
            anyhow::ensure!(
                target.id != t.id && !target.source.same_recording(&t.source),
                "Это уже исходная запись"
            );
            let mut item = target.clone();
            item.cover = None;
            Some(serde_json::to_string(&item)?)
        } else if self.legacy_binding(t)? {
            Some("null".into())
        } else {
            None
        };
        self.save_outbox(&key(t), value)
    }
}

#[test]
fn version_binding_is_reversible_and_never_replaces_the_original_library_entry() {
    let store = Store::open(None).unwrap();
    let track = |id: &str| {
        Track::new(
            id.to_string(),
            Source::Remote(crate::catalog::Catalog::Music, id.to_string()),
            format!("Пример {id}"),
        )
    };
    let (a, b, c) = (
        track("aaaaaaaaaaa"),
        track("bbbbbbbbbbb"),
        track("ccccccccccc"),
    );
    store.remember(&a).unwrap();
    store.react(&a.id, 1).unwrap();
    assert!(store.bind_version(&a, Some(&a)).is_err());
    store.bind_version(&b, Some(&c)).unwrap();
    store.bind_version(&a, Some(&b)).unwrap();
    assert!(store.has_version(&a).unwrap());
    assert_eq!(store.version(&a).unwrap().unwrap().source, c.source);
    let list = store.tracks().unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].reaction, 1);
    assert_eq!(list[0].source, a.source);
    store.bind_version(&a, None).unwrap();
    assert!(!store.has_version(&a).unwrap());
    assert!(store.version(&a).unwrap().is_none());
}
