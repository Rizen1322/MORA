use super::*;
use crate::i18n::tr;

#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub(crate) struct PlaylistLink {
    pub url: String,
    pub full: bool,
    pub online: bool,
    // Source key + native occurrence ID. A locally removed occurrence is
    // retained in the snapshot so the next refresh won't bring it back.
    pub entries: Vec<(String, i64)>,
}

impl Store {
    pub(crate) fn playlist_links(&self) -> Result<Vec<(String, PlaylistLink)>> {
        let mut query = self.db.prepare(
            "SELECT p.id, k.value FROM playlists p JOIN kv k ON k.key='playlist.sync:'||p.id",
        )?;
        let rows = query.query_map([], |r| Ok((r.get(0)?, r.get::<_, String>(1)?)))?;
        rows.map(|row| {
            let (id, value) = row?;
            Ok((id, serde_json::from_str(&value)?))
        })
        .collect()
    }

    pub(crate) fn unlink_playlist(&self, id: &str) -> Result<()> {
        self.save_outbox(&format!("playlist.sync:{id}"), None)
    }

    pub(crate) fn link_playlist(&self, id: &str, link: &PlaylistLink) -> Result<()> {
        self.save_outbox(
            &format!("playlist.sync:{id}"),
            Some(serde_json::to_string(link)?),
        )
    }

    fn playlist_rows(&self, id: &str) -> Result<Vec<(i64, usize)>> {
        let mut query = self
            .db
            .prepare("SELECT id,position FROM playlist_tracks WHERE playlist_id=? ORDER BY position,id")?;
        Ok(query
            .query_map([id], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?)
    }

    pub(crate) fn playlist_entries(&self, id: &str) -> Result<Vec<i64>> {
        Ok(self
            .playlist_rows(id)?
            .into_iter()
            .map(|(entry, _)| entry)
            .collect())
    }

    /// Commit the preview and source snapshot together. Only new native lists
    /// can be linked, so negative occurrence IDs stand for pending inserts.
    pub(crate) fn sync_playlist(
        &self,
        id: &str,
        before: &[i64],
        order: &[i64],
        additions: &[Track],
        mut next: PlaylistLink,
    ) -> Result<PlaylistLink> {
        let tx = self.db.unchecked_transaction()?;
        let changed = tr(
            "Плейлист изменился. Обновите список.",
            "Playlist changed. Refresh the list.",
        );
        let rows = self.playlist_rows(id)?;
        ensure!(
            self.native_list(id)? && rows.iter().map(|r| &r.0).eq(before),
            "{changed}"
        );
        ensure!(
            order.iter().collect::<HashSet<_>>().len() == order.len(),
            "{changed}"
        );
        let mut pending = HashMap::new();
        {
            let mut insert = tx.prepare(
                "INSERT INTO playlist_tracks(playlist_id,track_id,position,metadata) VALUES(?,?,?,?)"
            )?;
            let mut update =
                tx.prepare("UPDATE playlist_tracks SET position=? WHERE playlist_id=? AND id=?")?;
            // Removing a local entry leaves a gap in the stored positions.
            let mut removed: HashMap<_, _> = rows.into_iter().collect();
            for (position, &entry) in order.iter().enumerate() {
                if entry < 0 {
                    let track = additions
                        .get((entry.unsigned_abs() - 1) as usize)
                        .context(changed)?;
                    insert.execute(params![
                        id,
                        track.id,
                        position,
                        serde_json::to_string(track)?
                    ])?;
                    pending.insert(entry, tx.last_insert_rowid());
                } else {
                    if removed.remove(&entry).context(changed)? != position {
                        update.execute(params![position, id, entry])?;
                    }
                }
            }
            for entry in removed.into_keys() {
                tx.execute(
                    "DELETE FROM playlist_tracks WHERE playlist_id=? AND id=?",
                    params![id, entry],
                )?;
                tx.execute("DELETE FROM transition_recipes WHERE playlist_id=? AND (from_entry=? OR to_entry=?)", params![id,entry,entry])?;
            }
        }
        for (_, entry) in &mut next.entries {
            if *entry < 0 {
                *entry = pending.remove(entry).context(changed)?;
            }
        }
        ensure!(pending.is_empty(), "{changed}");
        self.link_playlist(id, &next)?;
        tx.execute(
            "UPDATE playlists SET updated_at=? WHERE id=?",
            params![now(), id],
        )?;
        tx.commit()?;
        Ok(next)
    }
}
