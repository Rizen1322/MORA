//! Linked imports are opt-in. Match source occurrences, not local recordings:
//! two copies of a song can have different manual matches and mix recipes.
use super::*;
use crate::{
    i18n::{format_tr, tr},
    store::PlaylistLink,
};
use std::collections::{HashSet, VecDeque};
use std::time::Instant;

const INTERVAL: Duration = Duration::from_secs(15 * 60);

#[derive(Clone, Default)]
pub(super) struct Binding {
    pub(super) url: String,
    full: Option<bool>,
}

impl Binding {
    pub(super) fn options(&mut self, ui: &mut Ui, eligible: bool) {
        if self.url.is_empty() || !eligible {
            self.full = None;
            return;
        }
        ui.horizontal_wrapped(|ui| {
            ui.selectable_value(&mut self.full, None, tr("Один раз", "Once"));
            ui.selectable_value(
                &mut self.full,
                Some(false),
                tr("Добавлять новое", "Add new tracks"),
            );
            ui.selectable_value(
                &mut self.full,
                Some(true),
                tr("Полная синхронизация", "Full sync"),
            );
        });
        if let Some(full) = self.full {
            ui.weak(if full {
                tr("Проверяем каждые 15 минут. Изменения порядка и состава определяете вы в разделе импорта.", "We check every 15 minutes. Review and approve changes to tracks and order on the import page.")
            } else {
                tr("Каждые 15 минут добавляем новые треки в конец плейлиста.", "New tracks are added to the end of the playlist every 15 minutes.")
            });
        }
    }
}

fn key(row: &Row) -> String {
    if !row.item.key.is_empty() {
        return row.item.key.clone();
    }
    format!(
        "{}\0{}\0{}",
        row.item.artist,
        row.item.title,
        row.item.duration.round()
    )
    .to_lowercase()
}

struct Refresh {
    entries: Vec<(String, i64)>,
    added: Report,
}

impl Refresh {
    fn new(link: &PlaylistLink, mut report: Report) -> Result<Self> {
        ensure!(
            !report.partial && !report.rows.is_empty(),
            "{}",
            tr(
                "Получен неполный список. Изменения не внесены.",
                "Incomplete playlist. No changes were made."
            )
        );
        let mut old = HashMap::<_, VecDeque<_>>::new();
        for (key, entry) in &link.entries {
            old.entry(key).or_default().push_back(*entry);
        }
        let mut entries = if link.full {
            Vec::new()
        } else {
            link.entries.clone()
        };
        let mut n = 0;
        report.rows.retain(|row| {
            let k = key(row);
            if let Some(entry) = old.get_mut(&k).and_then(|q| q.pop_front()) {
                if link.full {
                    entries.push((k, entry));
                }
                false
            } else {
                n += 1;
                entries.push((k, -n));
                true
            }
        });
        Ok(Self {
            entries,
            added: report,
        })
    }

    fn preview(
        self,
        link: &PlaylistLink,
        before: Vec<i64>,
        library: &Library<'_>,
    ) -> Result<Preview> {
        let added = self
            .added
            .rows
            .iter()
            .map(|r| {
                r.track(library)
                    .filter(|_| !r.uncertain())
                    .cloned()
                    .context(tr(
                        "Не все новые треки распознаны. Изменения не внесены.",
                        "Some new tracks could not be matched. No changes were made.",
                    ))
            })
            .collect::<Result<Vec<_>>>()?;
        let mut order = before.clone();
        let mut next = link.clone();
        next.entries = self.entries;
        if !link.full {
            order.extend((1..=added.len() as i64).map(|id| -id));
        } else if next.entries != link.entries {
            let local: HashSet<_> = before.iter().copied().collect();
            let original: HashSet<_> = link.entries.iter().map(|e| e.1).collect();
            let mut remote = next
                .entries
                .iter()
                .map(|e| e.1)
                .filter(|id| *id < 0 || local.contains(id));
            // Keep local-only additions in their slots. Never resurrect tracks
            // removed by hand, or reset local order on an unchanged snapshot.
            order = before
                .iter()
                .filter_map(|id| {
                    if original.contains(id) {
                        remote.next()
                    } else {
                        Some(*id)
                    }
                })
                .collect();
            order.extend(remote);
        }
        Ok(Preview {
            details: Vec::new(),
            before,
            order,
            added,
            next,
        })
    }
}

struct Preview {
    details: Vec<String>,
    before: Vec<i64>,
    order: Vec<i64>,
    added: Vec<Track>,
    next: PlaylistLink,
}

impl Preview {
    fn describe(&mut self, current: &[Track]) {
        let position: HashMap<_, _> = self
            .order
            .iter()
            .enumerate()
            .map(|(i, id)| (*id, i + 1))
            .collect();
        for (i, t) in current.iter().enumerate() {
            if let Some(entry) = &t.entry {
                let name = format!("{} · {}", t.artist, t.title);
                match position.get(&entry.id) {
                    None => self.details.push(format!("− {name}")),
                    Some(pos) if *pos != i + 1 => {
                        self.details.push(format!("{} → {pos}  {name}", i + 1))
                    }
                    _ => {}
                }
            }
        }
        for (i, t) in self.added.iter().enumerate() {
            let pos = position[&(-(i as i64) - 1)];
            self.details
                .push(format!("+ {pos}  {} · {}", t.artist, t.title));
        }
    }

    fn summary(&self) -> String {
        let new = self.added.len();
        let removed = self.before.len() + new - self.order.len();
        let kept: HashSet<_> = self.order.iter().copied().collect();
        let moved = self
            .before
            .iter()
            .filter(|id| kept.contains(id))
            .zip(self.order.iter().filter(|id| **id > 0))
            .filter(|(a, b)| a != b)
            .count();
        format_tr!(
            "Добавлено {new} · Удалено {removed} · Перемещено {moved}",
            "Added {new} · Removed {removed} · Moved {moved}"
        )
    }
}

struct Follow {
    id: String,
    link: PlaylistLink,
    due: Instant,
    pending: Option<oneshot::Receiver<Result<Refresh>>>,
    preview: Option<Preview>,
    status: String,
}

impl Follow {
    fn new(id: String, link: PlaylistLink, due: Instant) -> Self {
        Self {
            id,
            link,
            due,
            pending: None,
            preview: None,
            status: String::new(),
        }
    }

    fn read(&mut self, app: &Mora, ctx: &Context) {
        let accounts = app.store.accounts.clone();
        let api = app.player.spotify.as_ref().map(|s| s.api.clone());
        let link = self.link.clone();
        let library: Vec<_> = tracks(app).map(matching::snapshot).collect();
        let (mut tx, rx) = oneshot::channel();
        self.pending = Some(rx);
        self.preview = None;
        self.status.clear();
        let ctx = ctx.clone();
        tokio::spawn(async move {
            let task = async {
                let report = links::read(&link.url, accounts.clone(), api).await?;
                let mut refresh = Refresh::new(&link, report)?;
                if refresh.added.rows.iter().any(|r| r.choice.is_none()) {
                    refresh.added.resolve_local(&library);
                    if link.online {
                        refresh.added.resolve_online(&accounts).await;
                    }
                }
                Ok(refresh)
            };
            tokio::select! {
                result = tokio::time::timeout(INTERVAL, task) => {
                    let _ = tx.send(result.unwrap_or_else(|e| Err(e.into())));
                    ctx.request_repaint();
                }
                _ = tx.closed() => {}
            }
        });
    }

    fn apply(&mut self, app: &mut Mora, change: Preview) -> Result<()> {
        let summary = change.summary();
        self.link = app.store.sync_playlist(
            &self.id,
            &change.before,
            &change.order,
            &change.added,
            change.next,
        )?;
        self.status = summary;
        if app.page == Page::Library
            && matches!(&app.lists.view, lists::View::Playlist(p) if p.id == self.id)
        {
            app.open_list(&self.id);
        } else {
            app.shell.playlists = app.store.playlists()?;
        }
        Ok(())
    }

    fn receive(&mut self, app: &mut Mora, refresh: Refresh) -> Result<()> {
        if refresh.entries == self.link.entries {
            self.status = tr("Без изменений", "Up to date").into();
            return Ok(());
        }
        let before = app.store.playlist_entries(&self.id)?;
        let library = tracks(app).map(|t| (t.id.as_str(), t)).collect();
        let mut change = refresh.preview(&self.link, before, &library)?;
        if change.before == change.order {
            app.store.link_playlist(&self.id, &change.next)?;
            self.link = change.next;
            self.status = tr("Без изменений", "Up to date").into();
        } else if self.link.full {
            if let Some(list) = app.shell.playlists.iter().find(|p| p.id == self.id) {
                change.describe(&app.store.playlist_tracks(list, &app.tracks)?);
            }
            self.preview = Some(change);
        } else {
            self.apply(app, change)?;
        }
        Ok(())
    }

    fn show(&mut self, app: &mut Mora, ui: &mut Ui, busy: bool) -> bool {
        let mut unlink = false;
        let Some(list) = app.shell.playlists.iter().find(|p| p.id == self.id) else {
            return false;
        };
        ui.horizontal_wrapped(|ui| {
            ui.strong(&list.name);
            ui.weak(if self.link.full {
                tr("Полная синхронизация", "Full sync")
            } else {
                tr("Добавлять новое", "Add new tracks")
            });
            if self.pending.is_some() {
                ui.spinner();
            } else if ui
                .add_enabled(!busy, Button::new(tr("Обновить", "Refresh")))
                .clicked()
            {
                self.read(app, ui.ctx());
            }
            if ui.button(tr("Отвязать", "Unlink")).clicked() {
                match app.store.unlink_playlist(&self.id) {
                    Ok(()) => unlink = true,
                    Err(e) => self.status = e.to_string(),
                }
            }
        });
        if !self.status.is_empty() {
            ui.weak(&self.status);
        }
        if !unlink && let Some(change) = &self.preview {
            ui.collapsing(change.summary(), |ui| {
                ScrollArea::vertical().max_height(190.).show_rows(
                    ui,
                    21.,
                    change.details.len(),
                    |ui, range| {
                        for text in &change.details[range] {
                            ui.add(Label::new(text).truncate());
                        }
                    },
                );
            });
            ui.horizontal_wrapped(|ui| {
                if ui
                    .button(tr("Применить изменения", "Apply changes"))
                    .clicked()
                {
                    let change = self.preview.take().unwrap();
                    if let Err(e) = self.apply(app, change) {
                        self.status = e.to_string();
                    }
                } else if ui.button(tr("Пропустить", "Skip")).clicked() {
                    self.preview = None;
                    self.due = Instant::now() + INTERVAL;
                }
            });
        }
        ui.add_space(8.);
        !unlink
    }
}

#[derive(Default)]
pub(super) struct Manager {
    loaded: bool,
    lists: Vec<Follow>,
}

impl Mora {
    pub(crate) fn poll_playlist_sync(&mut self, ctx: &Context) {
        let mut manager = std::mem::take(&mut self.shell.playlist_import.sync);
        manager.tick(self, ctx);
        self.shell.playlist_import.sync = manager;
    }
}

impl Manager {
    pub(super) fn bind(&mut self, db: &store::Store, id: &str, report: &Report) -> Result<()> {
        let Some(full) = report.sync.full else {
            return Ok(());
        };
        let entries = db.playlist_entries(id)?;
        ensure!(
            report.target.is_none() && !report.partial && entries.len() == report.rows.len(),
            "{}",
            tr(
                "Для синхронизации нужен полный список",
                "Sync requires a complete playlist"
            )
        );
        let link = PlaylistLink {
            url: report.sync.url.clone(),
            online: report.online,
            full,
            entries: report.rows.iter().map(key).zip(entries).collect(),
        };
        db.link_playlist(id, &link)?;
        self.lists
            .push(Follow::new(id.to_owned(), link, Instant::now() + INTERVAL));
        Ok(())
    }

    fn tick(&mut self, app: &mut Mora, ctx: &Context) {
        if !self.loaded {
            self.loaded = true;
            match app.store.playlist_links() {
                Ok(lists) => {
                    self.lists = lists
                        .into_iter()
                        .map(|(id, link)| Follow::new(id, link, Instant::now()))
                        .collect()
                }
                Err(e) => app.player.error = e.to_string(),
            }
        }
        if self.lists.is_empty() {
            return;
        }
        self.lists
            .retain(|f| app.shell.playlists.iter().any(|p| p.id == f.id));
        if let Some(f) = self.lists.iter_mut().find(|f| f.pending.is_some()) {
            let result = match f.pending.as_mut().unwrap().try_recv() {
                Err(oneshot::error::TryRecvError::Empty) => return,
                Err(_) => Err(anyhow::anyhow!(tr(
                    "Чтение прервано",
                    "Loading interrupted"
                ))),
                Ok(result) => result,
            };
            f.pending = None;
            f.due = Instant::now() + INTERVAL;
            if let Err(e) = result.and_then(|refresh| f.receive(app, refresh)) {
                f.status = e.to_string();
            }
        }
        if let Some(f) = self
            .lists
            .iter_mut()
            .filter(|f| f.preview.is_none())
            .min_by_key(|f| f.due)
        {
            if f.due <= Instant::now() {
                f.read(app, ctx);
            } else {
                ctx.request_repaint_after(f.due.saturating_duration_since(Instant::now()));
            }
        }
    }

    pub(super) fn show(&mut self, app: &mut Mora, ui: &mut Ui) {
        if self.lists.is_empty() {
            return;
        }
        ui.strong(tr("Связанные плейлисты", "Linked playlists"));
        let busy = self.lists.iter().any(|f| f.pending.is_some());
        self.lists
            .retain_mut(|f| ui.push_id(f.id.clone(), |ui| f.show(app, ui, busy)).inner);
        ui.add_space(12.);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        library::Source,
        store::{Change, Store},
    };

    fn track(id: &str) -> Track {
        Track::new(
            id.into(),
            Source::Remote(Catalog::Yandex, id.into()),
            id.into(),
        )
    }

    fn report(ids: &[&str]) -> Report {
        Report::direct("Test", ids.iter().map(|id| track(id)).collect(), false)
    }

    fn initial(full: bool) -> (Store, store::Playlist, PlaylistLink) {
        let db = Store::open(None).unwrap();
        let mut r = report(&["a", "b", "a", "c"]);
        let id = r.save(&db, &[], &Library::new()).unwrap();
        let mut manager = Manager::default();
        manager.bind(&db, &id, &r).unwrap();
        assert!(db.playlist_links().unwrap().is_empty());
        r.sync = Binding {
            url: "https://music.yandex.ru/playlists/test".into(),
            full: Some(full),
        };
        manager.bind(&db, &id, &r).unwrap();
        let (stored_id, link) = db.playlist_links().unwrap().pop().unwrap();
        assert_eq!(stored_id, id);
        let list = db.playlists().unwrap().pop().unwrap();
        (db, list, link)
    }

    #[test]
    fn append_only_is_idempotent_and_preserves_manual_changes_and_repeats() {
        let (db, list, link) = initial(false);
        let id = &list.id;
        let old = db.playlist_entries(id).unwrap();
        db.change_playlist(&list, Change::Remove(old[1])).unwrap();
        db.append_playlist(Some(&list), "", &[track("manual")])
            .unwrap();
        let fresh = || report(&["b", "a", "a", "a", "d", "d"]);
        let p = Refresh::new(&link, fresh())
            .unwrap()
            .preview(&link, db.playlist_entries(id).unwrap(), &Library::new())
            .unwrap();
        assert_eq!(p.added.len(), 3);
        let next = db
            .sync_playlist(id, &p.before, &p.order, &p.added, p.next)
            .unwrap();
        assert!(Refresh::new(&next, fresh()).unwrap().added.rows.is_empty());
        let tracks = db.playlist_tracks(&list, &[]).unwrap();
        assert_eq!(
            tracks.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(),
            ["a", "a", "c", "manual", "a", "d", "d"]
        );
        db.unlink_playlist(id).unwrap();
        assert!(db.playlist_links().unwrap().is_empty());
        assert_eq!(db.playlist_entries(id).unwrap().len(), 7);
    }

    #[test]
    fn sync_appends_after_surviving_tracks_even_after_two_local_deletions() {
        let (db, list, link) = initial(false);
        let id = &list.id;
        let ids = db.playlist_entries(id).unwrap();
        for &entry in &ids[..2] {
            db.change_playlist(&list, Change::Remove(entry)).unwrap();
        }
        let p = Refresh::new(&link, report(&["a", "b", "a", "c", "d"]))
            .unwrap()
            .preview(&link, db.playlist_entries(id).unwrap(), &Library::new())
            .unwrap();
        let next = db
            .sync_playlist(id, &p.before, &p.order, &p.added, p.next)
            .unwrap();
        assert_eq!(
            db.playlist_entries(id).unwrap(),
            [ids[2], ids[3], next.entries[4].1]
        );
    }

    #[test]
    fn full_preview_is_atomic_and_rejects_stale_or_partial_read() {
        let (db, list, link) = initial(true);
        let id = &list.id;
        let mut partial = report(&["a"]);
        partial.partial = true;
        assert!(Refresh::new(&link, partial).is_err());
        assert!(Refresh::new(&link, report(&[])).is_err());
        let preview = || {
            Refresh::new(&link, report(&["c", "a", "d", "a"]))
                .unwrap()
                .preview(&link, db.playlist_entries(id).unwrap(), &Library::new())
                .unwrap()
        };
        let stale = preview();
        assert_eq!(
            stale.order,
            [stale.before[3], stale.before[0], -1, stale.before[2]]
        );
        assert_eq!(db.playlist_entries(id).unwrap(), stale.before);
        db.append_playlist(Some(&list), "", &[track("manual")])
            .unwrap();
        assert!(
            db.sync_playlist(id, &stale.before, &stale.order, &stale.added, stale.next)
                .is_err()
        );
        let p = preview();
        assert!(
            db.sync_playlist(id, &p.before, &p.order, &[], p.next.clone())
                .is_err()
        );
        assert_eq!(db.playlist_entries(id).unwrap(), p.before);
        let next = db
            .sync_playlist(id, &p.before, &p.order, &p.added, p.next)
            .unwrap();
        let after = db.playlist_entries(id).unwrap();
        assert_eq!(
            after,
            [
                p.before[3],
                p.before[0],
                next.entries[2].1,
                p.before[2],
                p.before[4]
            ]
        );
        assert_eq!(db.playlist_links().unwrap()[0].1.entries, next.entries);
        db.change_playlist(&list, Change::Delete).unwrap();
        assert!(db.playlist_links().unwrap().is_empty());
    }
}
