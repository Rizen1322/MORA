//! The desktop JSON export uses the original mora-playlists v1 schema.
use super::*;
use anyhow::{Result, ensure};
use store::Archive;
use tokio::sync::oneshot;

impl Mora {
    pub(in crate::ui) fn export_playlist_json(&mut self, ctx: &Context, list: &Playlist) {
        if self.lists.backup.is_some() {
            return;
        }
        let origin = match self.store.backup_origin() {
            Ok(origin) => origin,
            Err(e) => {
                self.player.error = e.to_string();
                return;
            }
        };
        let (tx, rx) = oneshot::channel();
        self.lists.backup = Some(rx);
        let ctx = ctx.clone();
        let list = list.clone();
        let tracks = self.results.clone();
        tokio::spawn(async move {
            let result: Result<()> = async {
                let Some(file) = rfd::AsyncFileDialog::new()
                    .set_file_name("MORA-playlist.json")
                    .add_filter("JSON", &["json"])
                    .save_file()
                    .await
                else {
                    return Ok(());
                };
                tokio::task::spawn_blocking(move || {
                    let bytes = serde_json::to_vec(&Archive::one(&list, &tracks, &origin)?)?;
                    ensure!(bytes.len() <= 128 << 20, "{}", crate::i18n::tr("Резервная копия больше 128 МБ", "Backup exceeds 128 MB"));
                    std::fs::write(file.path(), bytes)?;
                    Ok(())
                })
                .await?
            }
            .await;
            let _ = tx.send(result);
            ctx.request_repaint();
        });
    }

    pub(super) fn poll_playlist_backup(&mut self) {
        self.poll_transfer();
        let Some(rx) = &mut self.lists.backup else {
            return;
        };
        match rx.try_recv() {
            Err(oneshot::error::TryRecvError::Empty) => return,
            Err(_) => self.player.error = crate::i18n::tr("Экспорт прерван", "Export interrupted").into(),
            Ok(Err(e)) => self.player.error = e.to_string(),
            Ok(Ok(())) => {}
        }
        self.lists.backup = None;
    }
}

#[test]
fn export_is_metadata_only_but_preserves_repeats() {
    let mut t = Track::new(
        "hidden-id".into(),
        library::Source::File("/hidden/location".into()),
        "Пример".into(),
    );
    t.cover = Some("hidden-cover".into());
    let list = Playlist {
        name: "Проверка".into(),
        id: "list".into(),
        ..Default::default()
    };
    let data = serde_json::to_value(Archive::one(&list, &[t.clone(), t], "test").unwrap()).unwrap();
    assert!(!data.to_string().contains("hidden"));
    assert_eq!(data["tracks"].as_array().unwrap().len(), 1);
    let order = &data["playlists"][0]["tracks"];
    assert_eq!(order.as_array().unwrap().len(), 2);
    assert_eq!(order[0], order[1]);
}
