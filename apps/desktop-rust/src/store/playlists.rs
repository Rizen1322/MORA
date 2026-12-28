use super::*;
use crate::library::Occurrence;
use anyhow::{Context, ensure};
use std::collections::HashMap;
mod backup;
pub(crate) use backup::Archive;
mod legacy;
mod order;
mod sync;
pub(crate) use sync::PlaylistLink;
pub(super) use legacy::legacy_id;

#[derive(Clone, Default)]
pub struct Playlist {
    pub id: String,
    pub name: String,
    pub native: bool,
    pub count: usize,
    pub cover: Option<String>,
}

pub enum Change {
    Move(i64, i64),
    Remove(i64),
    Rename(String),
    Delete,
}
pub(super) fn has_table(db: &Connection, name: &str) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?)",
        [name],
        |r| r.get(0),
    )
}

impl Store {
    pub fn playlists(&self) -> Result<Vec<Playlist>> {
        let mut lists = vec![];
        for (db, native) in
            std::iter::once((&self.db, true)).chain(self.legacy.iter().map(|db| (db, false)))
        {
            if !has_table(db, "playlists")? {
                continue;
            }
            let mut count = String::from("0");
            let mut cover = "NULL";
            if has_table(db, "playlist_tracks")? {
                count.push_str("+(SELECT count(*) FROM playlist_tracks WHERE playlist_id=p.id)");
                if native {
                    cover = "(SELECT json_extract(metadata,'$.cover') FROM playlist_tracks WHERE playlist_id=p.id AND json_valid(metadata) AND json_extract(metadata,'$.cover') IS NOT NULL ORDER BY position,id LIMIT 1)";
                } else if has_table(db, "tracks")? {
                    cover = "(SELECT t.cover_id FROM playlist_tracks pt JOIN tracks t ON t.id=pt.track_id WHERE pt.playlist_id=p.id AND t.cover_id IS NOT NULL ORDER BY pt.position,pt.id LIMIT 1)";
                }
            }
            if !native && has_table(db, "spotify_playlist_tracks")? {
                count.push_str(
                    "+(SELECT count(*) FROM spotify_playlist_tracks WHERE playlist_id=p.id)",
                );
            }
            let mut query = db.prepare(&format!(
                "SELECT p.id,p.name,{count},{cover} FROM playlists p ORDER BY updated_at DESC,name"
            ))?;
            for row in query.query_map([], |r| {
                let uri: Option<String> = r.get(3)?;
                let cover = if native {
                    uri
                } else {
                    uri.filter(|s| std::path::Path::new(s).file_name() == Some(s.as_ref()))
                        .and_then(|name| {
                            Some(format!(
                                "file://{}",
                                self.dir.as_ref()?.join("covers").join(name).display()
                            ))
                        })
                };
                Ok(Playlist {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    // Regular playlists are editable. A legacy list is copied
                    // into the native database on its first mutation.
                    native: true,
                    count: r.get(2)?,
                    cover,
                })
            })? {
                let list = row?;
                if !native && (self.native_list(&list.id)? || self.deleted_list(&list.id)?) {
                    continue;
                }
                lists.push(list);
            }
        }
        Ok(lists)
    }

    fn adjacent(&self, a: &Track, b: &Track) -> Result<Option<(String, i64, i64)>> {
        let (Some(x), Some(y)) = (&a.entry, &b.entry) else {
            return Ok(None);
        };
        if x.playlist != y.playlist || x.id == y.id || a.hash.is_empty() || b.hash.is_empty() {
            return Ok(None);
        }
        let (db, first, second) = if self.native_list(&x.playlist)? {
            (&self.db, x.id, y.id)
        } else if let Some(db) = &self.legacy
            && x.id % 2 == 0
            && y.id % 2 == 0
            && !self.deleted_list(&x.playlist)?
        {
            (db, x.id / -2, y.id / -2)
        } else {
            return Ok(None);
        };
        if !has_table(db, "playlist_tracks")? {
            return Ok(None);
        }
        let matched = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM (
            SELECT id,track_id,lead(id) OVER w AS next_id,lead(track_id) OVER w AS next_track
            FROM playlist_tracks WHERE playlist_id=?1 WINDOW w AS (ORDER BY position,id))
            WHERE id=?2 AND track_id=?3 AND next_id=?4 AND next_track=?5)",
            params![x.playlist, first, a.id, second, b.id],
            |r| r.get::<_, bool>(0),
        )?;
        Ok(matched.then(|| (x.playlist.clone(), first, second)))
    }

    pub fn recipe(&self, a: &Track, b: &Track) -> Result<Option<Value>> {
        let Some((id, x, y)) = self.adjacent(a, b)? else {
            return Ok(None);
        };
        for (db, legacy) in
            std::iter::once((&self.db, false)).chain(self.legacy.iter().map(|db| (db, true)))
        {
            let (x, y) = if legacy && self.native_list(&id)? {
                if x >= 0 || y >= 0 || x % 2 != 0 || y % 2 != 0 {
                    continue;
                }
                (x / -2, y / -2)
            } else {
                (x, y)
            };
            if !has_table(db, "transition_recipes")? {
                continue;
            }
            let raw=db.query_row("SELECT from_hash,to_hash,recipe FROM transition_recipes WHERE playlist_id=? AND from_entry=? AND to_entry=?",
                params![id,x,y],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?))).optional()?;
            if let Some((from, to, data)) = raw {
                if from != a.hash || to != b.hash {
                    return Ok(None);
                }
                let recipe: Value = serde_json::from_str(&data)?;
                if !recipe.is_object()
                    || (recipe["audioHashes"].is_object()
                        && (recipe["audioHashes"]["a"] != from || recipe["audioHashes"]["b"] != to))
                {
                    return Ok(None);
                }
                return Ok(Some(recipe));
            }
        }
        Ok(None)
    }

    pub fn set_recipe(&self, a: &Track, b: &Track, mut recipe: Value) -> Result<()> {
        let (id, x, y) = self
            .adjacent(a, b)?
            .context(crate::i18n::tr("Эти треки уже не соседи в плейлисте", "These tracks are no longer adjacent"))?;
        if !recipe.is_null() {
            recipe["audioHashes"] = json!({"a":a.hash,"b":b.hash});
        }
        self.db.execute(
            "INSERT OR REPLACE INTO transition_recipes VALUES(?,?,?,?,?,?)",
            params![id, x, y, a.hash, b.hash, recipe.to_string()],
        )?;
        Ok(())
    }

    pub fn playlist_tracks(&self, list: &Playlist, tracks: &[Track]) -> Result<Vec<Track>> {
        let native = self.native_list(&list.id)?;
        let db = if native {
            &self.db
        } else {
            ensure!(!self.deleted_list(&list.id)?, "{}", crate::i18n::tr("Плейлист удалён", "Playlist deleted"));
            self.legacy.as_ref().context(crate::i18n::tr("База плейлиста недоступна", "Playlist database unavailable"))?
        };
        let mut query=db.prepare(if native {
            "SELECT id,track_id,metadata FROM playlist_tracks WHERE playlist_id=? ORDER BY position,id"
        }else{
            "SELECT id,track_id,NULL FROM playlist_tracks WHERE playlist_id=? ORDER BY position,id"
        })?;
        let entries = query
            .query_map([&list.id], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut known: HashMap<_, _> = tracks.iter().map(|t| (t.id.as_str(), t)).collect();
        let missing: Vec<_> = entries
            .iter()
            .filter(|(_, id, _)| !known.contains_key(id.as_str()))
            .map(|(_, id, _)| id.clone())
            .collect();
        let extra = if !native && !missing.is_empty() {
            library::read_legacy(db, self.dir.as_deref().unwrap(), Some(&missing))?
        } else {
            vec![]
        };
        known.extend(extra.iter().map(|t| (t.id.as_str(), t)));
        let mut result = Vec::new();
        let recovered = std::cell::OnceCell::new();
        for (item, id, metadata) in entries {
            let Some(mut t) = known
                .get(id.as_str())
                .copied()
                .cloned()
                .or_else(|| serde_json::from_str(metadata.as_deref()?).ok())
            else {
                continue;
            };
            if let Source::File(path) = &t.source
                && t.id.starts_with("file:")
                && !known.contains_key(t.id.as_str())
                && let Some(file) =
                    library::file(path.clone(), self.dir.as_deref(), Some(t.clone()))
            {
                t = file;
            }
            if !t.available && t.id.starts_with("backup:") && !t.hash.is_empty() {
                let files = recovered.get_or_init(|| {
                    tracks
                        .iter()
                        .filter(|t| t.available && matches!(t.source, Source::File(_)))
                        .map(|t| (t.hash.as_str(), t))
                        .collect::<HashMap<_, _>>()
                });
                if let Some(record) = files.get(t.hash.as_str()) {
                    t = (*record).clone();
                }
            }
            t.entry = Some(Occurrence {
                playlist: list.id.clone(),
                id: if native {
                    item
                } else {
                    legacy_id(item).context(crate::i18n::tr("Неверный номер записи плейлиста", "Invalid playlist entry number"))?
                },
            });
            result.push(t);
        }
        if !native && has_table(db, "spotify_playlist_tracks")? {
            let mut query = db.prepare(
                "SELECT id,track_id FROM spotify_playlist_tracks WHERE playlist_id=? ORDER BY id",
            )?;
            let mut rows = query.query([&list.id])?;
            while let Some(row) = rows.next()? {
                let Some(mut item) = crate::spotify::reference(&row.get::<_, String>(1)?) else {
                    continue;
                };
                if let Some(known) = known.get(item.id.as_str()) {
                    item = (*known).clone();
                }
                item.entry = Some(Occurrence {
                    playlist: list.id.clone(),
                    // The two tables have independent, positive row IDs.
                    id: legacy_id(row.get(0)?).context(crate::i18n::tr("Неверный номер трека Spotify", "Invalid Spotify track number"))? + 1,
                });
                result.push(item);
            }
        }
        Ok(result)
    }

    pub fn import_spotify(
        &self,
        list: Option<&Playlist>,
        name: &str,
        mut tracks: Vec<Track>,
    ) -> Result<String> {
        if let Some(list) = list {
            let existing: HashSet<_> = self
                .playlist_tracks(list, &[])?
                .into_iter()
                .map(|t| t.id)
                .collect();
            // Preserve repeats within the source, skip tracks already in the target.
            tracks.retain(|t| !existing.contains(&t.id));
            if tracks.is_empty() {
                return Ok(list.id.clone());
            }
        }
        self.append_playlist(list, name, &tracks)
    }

    pub fn append_playlist(
        &self,
        list: Option<&Playlist>,
        name: &str,
        items: &[Track],
    ) -> Result<String> {
        let tx = self.db.unchecked_transaction()?;
        let id = if let Some(list) = list {
            self.copy_for_edit(list)?;
            ensure!(
                tx.execute(
                    "UPDATE playlists SET updated_at=? WHERE id=?",
                    params![now(), list.id]
                )? == 1,
                "{}", crate::i18n::tr("Плейлист не найден", "Playlist not found")
            );
            list.id.clone()
        } else {
            ensure!(!name.trim().is_empty(), "{}", crate::i18n::tr("Введите название", "Enter a name"));
            let id = format!("native:{}", uuid::Uuid::new_v4());
            tx.execute(
                "INSERT INTO playlists VALUES(?,?,?)",
                params![id, name.trim(), now()],
            )?;
            id
        };
        let start = tx.query_row(
            "SELECT COALESCE(max(position)+1,0) FROM playlist_tracks WHERE playlist_id=?",
            [&id],
            |r| r.get::<_, i64>(0),
        )?;
        {
            let mut insert=tx.prepare("INSERT INTO playlist_tracks(playlist_id,track_id,position,metadata) VALUES(?,?,?,?)")?;
            for (i, t) in items.iter().enumerate() {
                insert.execute(params![
                    id,
                    t.id,
                    start + i as i64,
                    serde_json::to_string(t)?
                ])?;
            }
        }
        tx.commit()?;
        Ok(id)
    }

    pub fn change_playlist(&self, list: &Playlist, change: Change) -> Result<()> {
        let tx = self.db.unchecked_transaction()?;
        self.copy_for_edit(list)?;
        match change {
            Change::Rename(name) => {
                ensure!(!name.trim().is_empty(), "{}", crate::i18n::tr("Введите название", "Enter a name"));
                tx.execute(
                    "UPDATE playlists SET name=? WHERE id=?",
                    params![name.trim(), list.id],
                )?;
            }
            Change::Move(a, b) => {
                let position = |item: i64| {
                    tx.query_row(
                        "SELECT position FROM playlist_tracks WHERE playlist_id=? AND id=?",
                        params![list.id, item],
                        |r| r.get::<_, i64>(0),
                    )
                };
                let (pa, pb) = (position(a)?, position(b)?);
                for (id, pos) in [(a, pb), (b, pa)] {
                    tx.execute(
                        "UPDATE playlist_tracks SET position=? WHERE id=?",
                        params![pos, id],
                    )?;
                }
            }
            Change::Remove(id) => {
                tx.execute(
                    "DELETE FROM playlist_tracks WHERE playlist_id=? AND id=?",
                    params![list.id, id],
                )?;
                tx.execute("DELETE FROM transition_recipes WHERE playlist_id=? AND (from_entry=? OR to_entry=?)",params![list.id,id,id])?;
            }
            Change::Delete => {
                self.unlink_playlist(&list.id)?;
                tx.execute(
                    "DELETE FROM transition_recipes WHERE playlist_id=?",
                    [&list.id],
                )?;
                tx.execute(
                    "DELETE FROM playlist_tracks WHERE playlist_id=?",
                    [&list.id],
                )?;
                tx.execute("DELETE FROM playlists WHERE id=?", [&list.id])?;
                if !list.id.starts_with("native:") {
                    tx.execute(
                        "INSERT OR REPLACE INTO kv VALUES('playlist.deleted:'||?, '1')",
                        [&list.id],
                    )?;
                }
            }
        }
        tx.execute(
            "UPDATE playlists SET updated_at=? WHERE id=?",
            params![now(), list.id],
        )?;
        tx.commit()?;
        Ok(())
    }
}

#[test]
fn recipes_belong_to_neighboring_occurrences_and_matching_recordings() {
    let store = Store::open(None).unwrap();
    let mut a = Track::new(
        "one".into(),
        Source::Remote(crate::Catalog::Yandex, "10".into()),
        "A".into(),
    );
    a.hash = "A".into();
    let mut b = Track::new(
        "two".into(),
        Source::Remote(crate::Catalog::Yandex, "20".into()),
        "B".into(),
    );
    b.hash = "B".into();
    store
        .append_playlist(None, "album", &[a.clone(), b.clone(), a, b])
        .unwrap();
    let list = store.playlists().unwrap().remove(0);
    let mut items = store.playlist_tracks(&list, &[]).unwrap();
    let (a, b) = (&items[0], &items[1]);
    store.set_recipe(a, b, json!({"version":1})).unwrap();
    assert!(store.recipe(a, b).unwrap().is_some());
    assert!(store.recipe(&items[2], &items[3]).unwrap().is_none());
    let mut replacement = b.clone();
    replacement.hash = "new".into();
    assert!(store.recipe(a, &replacement).unwrap().is_none());
    store
        .change_playlist(
            &list,
            Change::Move(
                b.entry.as_ref().unwrap().id,
                items[2].entry.as_ref().unwrap().id,
            ),
        )
        .unwrap();
    assert!(store.recipe(a, b).unwrap().is_none());
    items = store.playlist_tracks(&list, &[]).unwrap();
    assert_eq!(items[1].title, "A");
}
