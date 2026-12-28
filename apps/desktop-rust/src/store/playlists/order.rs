use super::*;

impl Store {
    /// Positions move, occurrence IDs stay attached to their tracks and
    /// transition recipes. Reject a stale or partial preview as a whole.
    pub(crate) fn reorder_playlist(&self, list: &Playlist, ids: &[i64]) -> Result<()> {
        let tx = self.db.unchecked_transaction()?;
        self.copy_for_edit(list)?;
        let unique: HashSet<_> = ids.iter().collect();
        let count = tx.query_row(
            "SELECT count(*) FROM playlist_tracks WHERE playlist_id=?",
            [&list.id],
            |r| r.get::<_, usize>(0),
        )?;
        ensure!(
            ids.len() == count && ids.len() == unique.len(),
            "{}", crate::i18n::tr("Состав плейлиста изменился", "Playlist contents changed")
        );
        {
            let mut update =
                tx.prepare("UPDATE playlist_tracks SET position=? WHERE playlist_id=? AND id=?")?;
            for (position, id) in ids.iter().enumerate() {
                ensure!(
                    update.execute(params![position, list.id, id])? == 1,
                    "{}", crate::i18n::tr("Трек не найден в плейлисте", "Track not found in playlist")
                );
            }
        }
        ensure!(
            tx.execute(
                "UPDATE playlists SET updated_at=? WHERE id=?",
                params![now(), list.id]
            )? == 1,
            "{}", crate::i18n::tr("Плейлист не найден", "Playlist not found")
        );
        tx.commit()?;
        Ok(())
    }
}

#[test]
fn reordering_is_atomic_and_keeps_distinct_occurrences_of_one_track() {
    let store = Store::open(None).unwrap();
    let track = Track::new("x".into(), Source::File("fixture".into()), "Пример".into());
    store
        .append_playlist(None, "Тест", &[track.clone(), track.clone(), track])
        .unwrap();
    let mut list = store.playlists().unwrap().remove(0);
    let read = |list: &Playlist| {
        store
            .playlist_tracks(list, &[])
            .unwrap()
            .into_iter()
            .map(|t| t.entry.unwrap().id)
            .collect::<Vec<_>>()
    };
    let ids = read(&list);
    assert!(store.reorder_playlist(&list, &ids[..2]).is_err());
    assert!(store.reorder_playlist(&list, &[ids[0]; 3]).is_err());
    assert!(
        store
            .reorder_playlist(&list, &[ids[2], ids[0], -1])
            .is_err()
    );
    assert_eq!(read(&list), ids);
    let order = [ids[2], ids[0], ids[1]];
    store.reorder_playlist(&list, &order).unwrap();
    assert_eq!(read(&list), order);
    list.native = false;
    assert!(store.reorder_playlist(&list, &ids).is_err());
}
