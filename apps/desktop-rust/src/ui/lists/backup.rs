//! The desktop JSON export uses the original mora-playlists v1 schema.
//! Build a whitelist of fields. A serialized Track could contain paths,
//! cached provider URLs, or details of the listener's playback history.
use super::*;
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use tokio::sync::oneshot;
use uuid::Uuid;

fn text(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

fn backup(list: &Playlist, tracks: &[Track], origin: &str) -> Result<Value> {
    let mut keys = HashMap::new();
    let mut items = vec![];
    let mut order = vec![];
    for t in tracks {
        let key = keys.entry(&t.id).or_insert_with(|| {
            let hash = (t.hash.len() == 64
                && t.hash
                    .bytes()
                    .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f')))
            .then_some(t.hash.as_str());
            let mut source = None;
            let key = match &t.source {
                library::Source::Remote(
                    kind @ (Catalog::Yandex
                    | Catalog::SoundCloud
                    | Catalog::YouTube
                    | Catalog::Music),
                    id,
                ) if id.len() <= 90
                    && id
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b':' | b'_' | b'-')) =>
                {
                    let provider = match kind {
                        Catalog::Yandex => "yandex",
                        Catalog::SoundCloud => "soundcloud",
                        _ => "youtube",
                    };
                    source = Some(json!({"provider":provider,"externalId":id}));
                    format!("{provider}:{}", id.split(':').next().unwrap_or(id))
                }
                library::Source::Spotify(uri) if spotify::public_link(t).is_some() => uri.clone(),
                library::Source::File(_)
                    if t.id.strip_prefix("file:").is_some_and(|suffix| {
                        (1..=64).contains(&suffix.len())
                            && suffix.bytes().all(|b| b.is_ascii_hexdigit())
                    }) =>
                {
                    t.id.clone()
                }
                _ => Uuid::new_v4().to_string(),
            };
            let mut row = json!({
                "key":key, "title":text(&t.title,500), "artist":text(&t.artist,500),
                "album":text(&t.album,500), "duration":t.duration.clamp(0.,86400.), "hash":hash,
            });
            if let Some(source) = source {
                row["source"] = source;
            }
            items.push(row);
            key
        });
        order.push(key.clone());
    }
    ensure!(
        items.len() <= 100_000 && order.len() <= 1_000_000,
        "Слишком много записей для экспорта"
    );
    let date = ::time::OffsetDateTime::now_utc()
        .format(&::time::format_description::well_known::Rfc3339)?;
    Ok(json!({
        "format":"mora-playlists", "version":1,"origin":origin, "createdAt":date,
        "tracks":items,
        "playlists":[{"key":text(&list.id,100), "name":text(&list.name,120), "description":"", "tracks":order}]
    }))
}

impl Mora {
    pub(in crate::ui) fn export_playlist_json(&mut self, ctx: &Context, list: &Playlist) {
        if self.lists.backup.is_some() {
            return;
        }
        let origin = match self.store.outbox("backup.origin") {
            Ok(Some(value)) => value,
            Ok(None) => {
                let origin = Uuid::new_v4().to_string();
                if let Err(e) = self
                    .store
                    .save_outbox("backup.origin", Some(origin.clone()))
                {
                    self.player.error = e.to_string();
                    return;
                }
                origin
            }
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
                    let bytes = serde_json::to_vec(&backup(&list, &tracks, &origin)?)?;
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
        let Some(rx) = &mut self.lists.backup else {
            return;
        };
        match rx.try_recv() {
            Err(oneshot::error::TryRecvError::Empty) => return,
            Err(_) => self.player.error = "Экспорт прерван".into(),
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
    let data = backup(&list, &[t.clone(), t], "test").unwrap();
    assert!(!data.to_string().contains("hidden"));
    assert_eq!(data["tracks"].as_array().unwrap().len(), 1);
    let order = &data["playlists"][0]["tracks"];
    assert_eq!(order.as_array().unwrap().len(), 2);
    assert_eq!(order[0], order[1]);
}
