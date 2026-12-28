use super::*;

// Positive row ids belong to new entries. Reserve negative even ids for old
// playlist_tracks and negative odd ids for spotify_playlist_tracks. Both
// source tables have their own positive SQLite row ids, independent of ours.
pub(in crate::store) fn legacy_id(id: i64) -> Option<i64> {
    (id > 0).then(|| id.checked_mul(-2)).flatten()
}

impl Store {
    pub(super) fn native_list(&self, id: &str) -> Result<bool> {
        Ok(self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM playlists WHERE id=?)",
            [id],
            |r| r.get(0),
        )?)
    }

    /// The caller's transaction includes the edit. A failed operation leaves
    /// the original visible, without a partial native copy or deletion marker.
    pub(super) fn copy_for_edit(&self, list: &Playlist) -> Result<()> {
        ensure!(list.native, "{}", crate::i18n::tr("Исходный плейлист доступен только для чтения", "Original playlist is read-only"));
        if self.native_list(&list.id)? {
            return Ok(());
        }
        let db = self.legacy.as_ref().context(crate::i18n::tr("Плейлист не найден", "Playlist not found"))?;
        ensure!(!self.deleted_list(&list.id)?, "{}", crate::i18n::tr("Плейлист удалён", "Playlist deleted"));
        let (name, updated): (String, i64) = db.query_row(
            "SELECT name,updated_at FROM playlists WHERE id=?",
            [&list.id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let tracks = self.playlist_tracks(list, &[])?;
        self.db.execute(
            "INSERT INTO playlists(id,name,updated_at) VALUES(?,?,?)",
            params![list.id, name, updated],
        )?;
        let mut insert=self.db.prepare("INSERT INTO playlist_tracks(id,playlist_id,track_id,position,metadata) VALUES(?,?,?,?,?)")?;
        for (position, t) in tracks.iter().enumerate() {
            let id = t
                .entry
                .as_ref()
                .context(crate::i18n::tr("Не удалось восстановить номер записи", "Could not restore entry number"))?
                .id;
            insert.execute(params![
                id,
                list.id,
                t.id,
                position,
                serde_json::to_string(t)?
            ])?;
        }
        // Native transition overrides written before the first playlist edit
        // still reference the old, positive occurrence ids.
        self.db.execute("UPDATE transition_recipes SET from_entry=-2*from_entry,to_entry=-2*to_entry WHERE playlist_id=? AND from_entry>0 AND to_entry>0",[&list.id])?;
        Ok(())
    }

    pub(super) fn deleted_list(&self, id: &str) -> Result<bool> {
        Ok(self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM kv WHERE key='playlist.deleted:'||?)",
            [id],
            |r| r.get(0),
        )?)
    }
}
