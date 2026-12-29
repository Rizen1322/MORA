//! Fetch only metadata in service order. A cancelled import cannot leave half
//! the likes in MORA or write anything back to the provider.
use super::*;
mod import;
use crate::{Mora, Reply, store};
pub(crate) use import::{Destination, Imports};
use std::collections::HashMap;

#[derive(Clone)]
pub struct Likes {
    pub(super) ids: Arc<[String]>,
    offset: usize,
    started: i64,
}

pub struct LikesPage {
    cursor: Likes,
    tracks: Vec<Track>,
}

impl Likes {
    pub fn more(&self) -> bool {
        self.offset < self.ids.len()
    }
    pub(super) fn parse(data: &Value, started: i64) -> Result<Self> {
        let entries = data["library"]["tracks"]
            .as_array()
            .context(crate::i18n::tr("Нет списка любимых треков", "No liked tracks list"))?;
        let mut seen = HashSet::new();
        let ids = entries
            .iter()
            .filter_map(|row| {
                let id = id_string(&row["id"])?;
                let id = match id_string(&row["albumId"]) {
                    Some(album) if !id.contains(':') => format!("{id}:{album}"),
                    _ => id,
                };
                (Catalog::Yandex.valid_id(&id) && seen.insert(id.split(':').next()?.to_owned()))
                    .then_some(id)
            })
            .collect();
        Ok(Self {
            ids,
            offset: 0,
            started,
        })
    }

    async fn list(c: &Client, accounts: &Accounts) -> Result<Self> {
        let started = store::now();
        let uid = user_id(c, accounts).await?;
        let data = result(api(
            c,
            accounts,
            reqwest::Method::GET,
            &format!("users/{uid}/likes/tracks"),
        )?)
        .await?;
        Self::parse(&data, started)
    }

    async fn page(accounts: &Accounts, previous: Option<Self>) -> Result<LikesPage> {
        let c = client()?;
        let mut cursor = if let Some(cursor) = previous {
            cursor
        } else {
            Self::list(&c, accounts).await?
        };
        let end = (cursor.offset + 100).min(cursor.ids.len());
        let tracks = details(&c, accounts, &cursor.ids[cursor.offset..end]).await?;
        cursor.offset = end;
        Ok(LikesPage { cursor, tracks })
    }
}

impl Mora {
    pub fn load_yandex_likes(&mut self, import: bool) {
        if import && self.yandex_sync.imports.disabled {
            self.status = crate::i18n::tr("Импорт лайков выключен в настройках источников", "Like import is off in source settings").into();
            return;
        }
        let previous = self.yandex_likes.clone();
        if let Some(cursor) = &previous
            && !cursor.more()
        {
            if import {
                self.status = match self.import_yandex_likes(cursor.started, None) {
                    Ok(n) => crate::i18n::format_tr!("Новых лайков в MORA · {n}", "New likes in MORA · {n}"),
                    Err(e) => e.to_string(),
                };
            }
            return;
        }
        let accounts = self.store.accounts.clone();
        let (tx, rx) = mpsc::channel();
        self.pending = Some(rx);
        self.status = previous.as_ref().map_or_else(
            || crate::i18n::tr("Загрузка любимых…", "Loading liked tracks…").into(),
            |c| crate::i18n::format_tr!("Загружено · {} из {}", "Loaded · {} of {}", c.offset, c.ids.len()),
        );
        tokio::spawn(async move {
            let response = Likes::page(&accounts, previous)
                .await
                .map_err(|e| e.to_string());
            let _ = tx.send(Reply::YandexLikes(response, import));
        });
    }

    pub fn show_yandex_likes(&mut self, mut page: LikesPage, import: bool) {
        self.apply_local_state(&mut page.tracks);
        self.results.extend(page.tracks);
        self.status = crate::i18n::format_tr!("Любимые · {} из {}", "Liked tracks · {} of {}",
            self.results.len(),
            page.cursor.ids.len()
        );
        self.yandex_likes = Some(page.cursor);
        if import {
            self.load_yandex_likes(true);
        }
    }

    fn import_yandex_likes(&mut self, started: i64, items: Option<&[Track]>) -> Result<usize> {
        let known: HashMap<_, _> = self.tracks.iter().map(|t| (t.id.as_str(), t)).collect();
        let mut changed = Vec::new();
        for (i, item) in items.unwrap_or(&self.results).iter().enumerate() {
            let old = known.get(item.id.as_str()).copied().unwrap_or(item);
            if old.reaction != 0
                || self.yandex_sync.pending_removal(&old.source)
                || old.liked_at >= started
                || !matches!(old.source, Source::Remote(Catalog::Yandex, _))
            {
                continue;
            }
            let mut t = old.clone();
            t.clear_queue_context();
            t.unsaved = false;
            t.reaction = 1;
            t.liked_at = started - i as i64;
            t.added_at = t.liked_at;
            changed.push(t);
        }
        self.store.save_local_likes(&changed)?;
        self.shell.home_stamp = None;
        let likes: HashMap<_, _> = changed
            .iter()
            .map(|t| (t.id.as_str(), t.liked_at))
            .collect();
        for t in self.results.iter_mut().chain(&mut self.player.queue) {
            if let Some(at) = likes.get(t.id.as_str()) {
                t.reaction = 1;
                t.liked_at = *at;
            }
        }
        self.tracks.retain(|t| !likes.contains_key(t.id.as_str()));
        let count = changed.len();
        self.tracks.splice(..0, changed);
        Ok(count)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn favorite_snapshot_keeps_older_entries_and_discards_duplicate_editions() {
        let mut items: Vec<_> = (1..=503).map(|id| json!({"id":id, "albumId":9})).collect();
        items.extend([
            json!({"id":"1:8"}),
            json!({"id":"bad"}),
            json!({"id":"900:4","albumId":4}),
        ]);
        let likes = Likes::parse(&json!({"library":{"tracks":items}}), 10).unwrap();
        assert_eq!(likes.ids.len(), 504);
        assert_eq!(likes.ids[502], "503:9");
        assert_eq!(likes.ids[503], "900:4");
    }

    #[test]
    fn local_import_keeps_newer_votes_and_never_queues_remote_writes() {
        let mut m = Mora::from_store(store::Store::open(None).unwrap(), String::new(), []);
        m.store.accounts.yandex = Some("fixture".into());
        m.yandex_sync
            .configure(
                &m.store,
                reactions::Options {
                    likes: true,
                    dislikes: true,
                },
            )
            .unwrap();
        let mut items: Vec<_> = (1..=5)
            .map(|id| Catalog::Yandex.track(&format!("{id}:8"), "Test").unwrap())
            .collect();
        *m.tracks = items[1..4].to_vec();
        m.tracks[0].reaction = -1;
        m.tracks[1].liked_at = 110;
        m.tracks[2].reaction = 1;
        m.player.queue.push(items[4].clone());
        let cursor = Likes {
            offset: 5,
            started: 100,
            ids: Arc::from([]),
        };
        let next = items.split_off(3);
        m.show_yandex_likes(
            LikesPage {
                cursor: cursor.clone(),
                tracks: items,
            },
            false,
        );
        assert_eq!(m.store.tracks().unwrap().len(), 0);
        m.show_yandex_likes(
            LikesPage {
                cursor,
                tracks: next,
            },
            true,
        );
        let saved = m.store.tracks().unwrap();
        assert_eq!(saved.len(), 2);
        assert!(saved.iter().all(|t| t.reaction == 1 && t.collected()));
        assert!(saved[0].liked_at > saved[1].liked_at);
        assert_eq!(m.player.queue[0].reaction, 1);
        assert_eq!(m.results[1].reaction, -1);
        assert_eq!(m.import_yandex_likes(100, None).unwrap(), 0);
        assert!(!m.yandex_sync.busy());
    }
}
