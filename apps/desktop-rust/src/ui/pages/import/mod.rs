//! Import is a preview until the listener confirms. Reading a service inspects
//! metadata only. An explicit action is required to search by title and artist online.
use super::*;
use anyhow::{Context as _, Result, ensure};
use std::collections::HashMap;
use tokio::sync::oneshot;

mod file;
mod form;
mod links;
mod matching;
mod public;
mod report;
mod sync;

const LIMIT: usize = 5000;
const FAVORITES: &str = "favorites";
const RECENT: &str = "native:playlist-import:history";

#[derive(Clone, Default)]
struct Item {
    title: String,
    artist: String,
    album: String,
    duration: f32,
    key: String,
}
impl From<&Track> for Item {
    fn from(t: &Track) -> Self {
        Self {
            title: t.title.clone(),
            artist: t.artist.clone(),
            album: t.album.clone(),
            duration: t.duration,
            key: String::new(),
        }
    }
}

#[derive(Clone)]
enum Choice {
    Online(Box<Track>, u8),
    Source(Box<Track>),
    Local(String, u8),
    Manual(String),
}

#[derive(Clone)]
struct Row {
    item: Item,
    choice: Option<Choice>,
}

type Library<'a> = HashMap<&'a str, &'a Track>;

impl Row {
    fn track<'a>(&'a self, library: &Library<'a>) -> Option<&'a Track> {
        match self.choice.as_ref()? {
            Choice::Source(t) | Choice::Online(t, _) => Some(t),
            Choice::Manual(id) | Choice::Local(id, _) => library.get(id.as_str()).copied(),
        }
    }
    fn uncertain(&self) -> bool {
        matches!(
            self.choice,
            Some(Choice::Local(_, 0..=79) | Choice::Online(_, 0..=79))
        )
    }
}

#[derive(Clone, Default)]
struct Report {
    sync: sync::Binding,
    online: bool,
    name: String,
    source: &'static str,
    rows: Vec<Row>,
    partial: bool,
    confirm_partial: bool,
    with_uncertain: bool,
    target: Option<String>,
    page: usize,
    picking: Option<usize>,
    query: String,
}

impl Report {
    fn direct(source: &'static str, tracks: Vec<Track>, partial: bool) -> Self {
        let partial = partial || tracks.len() > LIMIT;
        let rows = tracks
            .into_iter()
            .take(LIMIT)
            .map(|t| Row {
                item: Item {
                    key: t.id.clone(),
                    ..Item::from(&t)
                },
                choice: t.available.then(|| Choice::Source(Box::new(t))),
            })
            .collect();
        Self {
            source,
            name: crate::i18n::format_tr!("Плейлист {source}", "{source} playlist"),
            rows,
            partial,
            ..Self::default()
        }
    }

    fn selected(&self, library: &Library<'_>) -> Result<Vec<Track>> {
        ensure!(
            !self.partial || self.confirm_partial,
            "{}", crate::i18n::tr("Подтвердите создание из доступной части списка", "Confirm you want to use the available part of the list")
        );
        let tracks: Vec<_> = self
            .rows
            .iter()
            .filter(|r| self.with_uncertain || !r.uncertain())
            .filter_map(|r| r.track(library))
            .cloned()
            .collect();
        ensure!(!tracks.is_empty(), "{}", crate::i18n::tr("Выберите треки для плейлиста", "Choose tracks for the playlist"));
        Ok(tracks)
    }

    fn save_favorites(&self, app: &mut Mora) -> Result<()> {
        let library: Library<'_> = tracks(app).map(|t| (t.id.as_str(), t)).collect();
        let known: Library<'_> = app.tracks.iter().map(|t| (t.id.as_str(), t)).collect();
        let mut likes = HashMap::new();
        let mut changed = Vec::new();
        let now = store::now();
        for candidate in self.selected(&library)? {
            let t = known
                .get(candidate.id.as_str())
                .copied()
                .unwrap_or(&candidate);
            if t.reaction != 0 || likes.contains_key(&t.id) {
                continue;
            }
            let mut t = t.clone();
            t.clear_queue_context();
            t.unsaved = false;
            t.reaction = 1;
            t.liked_at = now - changed.len() as i64;
            if t.added_at == 0 {
                t.added_at = t.liked_at;
            }
            likes.insert(t.id.clone(), t.liked_at);
            changed.push(t);
        }
        app.store.save_local_likes(&changed)?;
        for t in app.results.iter_mut().chain(&mut app.player.queue) {
            if let Some(at) = likes.get(&t.id) {
                t.reaction = 1;
                t.liked_at = *at;
            }
        }
        app.tracks.retain(|t| !likes.contains_key(&t.id));
        app.tracks.splice(..0, changed);
        app.shell.home_stamp = None;
        Ok(())
    }

    fn save(
        &self,
        db: &store::Store,
        playlists: &[store::Playlist],
        library: &Library<'_>,
    ) -> Result<String> {
        let tracks = self.selected(library)?;
        if let Some(id) = &self.target {
            let list = playlists
                .iter()
                .find(|p| p.native && &p.id == id)
                .context(crate::i18n::tr("Плейлист недоступен", "Playlist unavailable"))?;
            // This helper skips IDs already present and keeps source repeats.
            db.import_spotify(Some(list), &list.name, tracks)
        } else {
            db.append_playlist(None, &self.name, &tracks)
        }
    }
}

#[derive(Default)]
pub(in crate::ui) struct PlaylistImport {
    sync: sync::Manager,
    pasted: String,
    mode: form::Mode,
    hint: Option<&'static str>,
    progress: Option<(usize, std::sync::Arc<std::sync::atomic::AtomicUsize>)>,
    url: String,
    pending: Option<oneshot::Receiver<Result<Option<Report>>>>,
    report: Option<Report>,
    recent: Option<Vec<String>>,
    error: String,
}

impl PlaylistImport {
    fn start(
        &mut self,
        ctx: &Context,
        task: impl Future<Output = Result<Option<Report>>> + Send + 'static,
    ) {
        let (mut tx, rx) = oneshot::channel();
        self.pending = Some(rx);
        self.error.clear();
        let ctx = ctx.clone();
        tokio::spawn(async move {
            tokio::select! {
                result = task => { let _ = tx.send(result); ctx.request_repaint(); }
                _ = tx.closed() => {}
            }
        });
    }

    fn poll(&mut self) {
        let Some(rx) = &mut self.pending else { return };
        match rx.try_recv() {
            Err(oneshot::error::TryRecvError::Empty) => return,
            Err(_) => self.error = crate::i18n::tr("Чтение прервано", "Loading interrupted").into(),
            Ok(Ok(Some(report))) => self.report = Some(report),
            Ok(Ok(None)) => {}
            Ok(Err(e)) => self.error = e.to_string(),
        }
        self.pending = None;
        self.progress = None;
    }

    fn read_link(&mut self, app: &Mora, ctx: &Context) {
        let accounts = app.store.accounts.clone();
        let api = app.player.spotify.as_ref().map(|s| s.api.clone());
        let url = self.url.trim().to_owned();
        let library: Vec<_> = tracks(app).map(matching::snapshot).collect();
        self.start(ctx, async move {
            let url = links::expand(url).await?;
            let mut report = links::read(&url, accounts, api).await?;
            report.sync.url = links::sync_url(&url);
            report.resolve_local(&library);
            Ok(Some(report))
        });
    }

    fn choose(&mut self, app: &Mora, ctx: &Context) {
        let library: Vec<_> = tracks(app).map(matching::snapshot).collect();
        self.start(ctx, async move {
            let file = rfd::AsyncFileDialog::new()
                .set_title(crate::i18n::tr("Импорт плейлиста", "Import playlist"))
                .add_filter(crate::i18n::tr("Плейлисты", "Playlists"), &["csv", "json", "m3u", "m3u8", "txt"])
                .pick_file()
                .await;
            let Some(file) = file else { return Ok(None) };
            tokio::task::spawn_blocking(move || {
                let (name, items) = file::read(file.path())?;
                Ok(Some(Report {
                    name,
                    source: crate::i18n::tr("Файл", "File"),
                    partial: items.len() > LIMIT,
                    rows: matching::resolve(items, &library),
                    ..Report::default()
                }))
            })
            .await?
        });
    }

    pub(super) fn show(&mut self, app: &mut Mora, ui: &mut Ui) {
        self.poll();
        let c = palette(ui.ctx());
        let w = ui.available_width();
        let size = (w / 12.).clamp(22., 42.);
        let title = row(ui, w, size * 1.25);
        display(ui, title.left_center(), crate::i18n::tr("Импорт музыки", "Import music"), size, c.primary, w);
        let busy = self.pending.is_some();
        if self.report.is_none() {
            ui.label(RichText::new(crate::i18n::tr(
                "Перенесите треки в MORA. Перед сохранением вы сможете проверить список.",
                "Bring your tracks into MORA. Review the list before saving.",
            )).size(14.).color(c.text));
            ui.add_space(20.);
            if ui.add_enabled_ui(!busy, |ui| self.form(ui)).inner {
                match self.mode {
                    form::Mode::Link => self.read_link(app, ui.ctx()),
                    form::Mode::File => self.choose(app, ui.ctx()),
                    form::Mode::Text => {
                        let library: Vec<_> = tracks(app).map(matching::snapshot).collect();
                        let text = self.pasted.clone();
                        self.start(ui.ctx(), async move {
                            let items = file::pasted(&text);
                            ensure!(
                                !items.is_empty(),
                                "{}",
                                crate::i18n::tr("Добавьте названия треков", "Enter track names")
                            );
                            Ok(Some(Report {
                                source: crate::i18n::tr("Список", "Pasted list"),
                                name: crate::i18n::tr("Мой плейлист", "My playlist").into(),
                                partial: items.len() > LIMIT,
                                rows: matching::resolve(items, &library),
                                ..Default::default()
                            }))
                        });
                    }
                }
            }
        }
        if self.pending.is_some() {
            ui.horizontal(|ui| {
                ui.spinner();
                if let Some((total, progress)) = &self.progress {
                    let n = progress.load(std::sync::atomic::Ordering::Relaxed);
                    ui.weak(crate::i18n::format_tr!(
                        "Ищем треки · {n} / {total}",
                        "Finding tracks · {n} / {total}"
                    ));
                } else {
                    ui.weak(crate::i18n::tr("Читаем список…", "Reading list…"));
                }
                if ui.button(crate::i18n::tr("Отмена", "Cancel")).clicked() {
                    self.pending = None;
                    self.progress = None;
                }
            });
        }
        if !self.error.is_empty() {
            ui.add_space(12.);
            ui.colored_label(rgb(0xf48e8e), &self.error);
        }
        ui.add_space(24.);
        if let Some(report) = &mut self.report {
            let library: Library<'_> = tracks(app).map(|t| (t.id.as_str(), t)).collect();
            match form::surface(ui).show(ui, |ui| {
                ui.add_enabled_ui(!busy, |ui| {
                    report.show(ui, &library, &app.shell.playlists, !busy)
                }).inner
            }).inner
            {
                report::Action::Search => {
                    let mut next = report.clone();
                    let accounts = app.store.accounts.clone();
                    let total = next.rows.iter().filter(|r| r.choice.is_none()).count();
                    let progress = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
                    self.progress = Some((total, progress.clone()));
                    self.start(ui.ctx(), async move {
                        next.search_missing(&accounts, &progress).await;
                        Ok(Some(next))
                    });
                }
                report::Action::Close => {
                    self.report = None;
                    self.error.clear();
                }
                report::Action::Save if report.target.as_deref() == Some(FAVORITES) => {
                    match report.save_favorites(app) {
                        Err(e) => self.error = e.to_string(),
                        Ok(()) => {
                            self.report = None;
                            self.url.clear();
                            self.hint = None;
                            self.pasted.clear();
                            self.error.clear();
                            app.navigate(Page::Favorites);
                        }
                    }
                }
                report::Action::Save => {
                    match report.save(&app.store, &app.shell.playlists, &library) {
                        Err(e) => self.error = e.to_string(),
                        Ok(id) => {
                            let linked = self.sync.bind(&app.store, &id, report);
                            let recent = self.history(&app.store);
                            recent.retain(|v| v != &id);
                            recent.insert(0, id.clone());
                            recent.truncate(12);
                            let saved = app
                                .store
                                .save_outbox(RECENT, Some(serde_json::to_string(recent).unwrap()));
                            self.error = linked
                                .and(saved)
                                .err()
                                .map(|e| e.to_string())
                                .unwrap_or_default();
                            self.report = None;
                            self.url.clear();
                            self.hint = None;
                            self.pasted.clear();
                            if self.error.is_empty() {
                                app.open_list(&id);
                            }
                        }
                    }
                }
                report::Action::None => {}
            }
        } else {
            self.sync.show(app, ui);
            let recent = self.history(&app.store);
            let mut first = true;
            for id in recent {
                if let Some(list) = app.shell.playlists.iter().find(|p| p.id == *id) {
                    if first {
                        heading(ui, crate::i18n::tr("Недавние импорты", "Recent imports"));
                        first = false;
                    }
                    if ui
                        .button(format!("{} · {}", list.name, list.count))
                        .clicked()
                    {
                        app.open_list(id);
                        break;
                    }
                }
            }
        }
        if self.report.is_some() { return; }
        let title = row(ui, w, 26.);
        bold(ui, title.left_center(), crate::i18n::tr("Другие способы", "More options"), 18., c.primary, w);
        ui.add_space(12.);
        ui.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing = Vec2::splat(10.);
            for (icon, label, folder) in [
                (icon::FILE_AUDIO, crate::i18n::tr("Выбрать файлы", "Choose files"), Some(false)),
                (icon::FOLDER_OPEN, crate::i18n::tr("Добавить папку", "Add folder"), Some(true)),
                (icon::PLUG, crate::i18n::tr("Подключить сервис", "Connect a service"), None),
            ] {
                let button = row(ui, if w >= 620. { (w - 20.) / 3. } else { w }, 46.);
                if solid_button(ui, button, icon, icon, label, false, true) {
                    if let Some(folder) = folder {
                        app.choose_music(ui.ctx(), folder);
                    } else {
                        app.open_sources();
                    }
                }
            }
        });
        ui.add_space(12.);
        ui.weak(crate::i18n::tr("Файлы и папки можно перетащить прямо в окно MORA.", "You can drag files and folders directly into MORA."));
    }

    fn history(&mut self, db: &store::Store) -> &mut Vec<String> {
        self.recent.get_or_insert_with(|| {
            db.outbox(RECENT)
                .ok()
                .flatten()
                .and_then(|raw| serde_json::from_str(&raw).ok())
                .unwrap_or_default()
        })
    }
}

fn tracks(app: &Mora) -> impl Iterator<Item = &Track> {
    app.tracks
        .iter()
        .filter(|t| t.available && t.collected() && !app.shell.hidden.contains(&t.id))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::library::Source;

    fn fixture(id: &str) -> Track {
        let mut t = Track::new(
            id.into(),
            Source::File(format!("fixture-{id}.wav").into()),
            format!("Пример {id}"),
        );
        t.artist = "Тест".into();
        t.duration = 31.;
        t
    }

    #[test]
    fn preview_writes_nothing_and_only_confirmed_tracks_keep_order_and_repeats() {
        let db = store::Store::open(None).unwrap();
        let data = [fixture("A"), fixture("B"), fixture("C")];
        let library = data.iter().map(|t| (t.id.as_str(), t)).collect();
        let rows = [("A", 95), ("B", 76), ("A", 100), ("C", 100)]
            .into_iter()
            .map(|(id, score)| Row {
                item: Item::default(),
                choice: Some(Choice::Local(id.into(), score)),
            })
            .collect();
        let mut report = Report {
            name: "Проверка".into(),
            rows,
            partial: true,
            ..Report::default()
        };
        assert!(report.save(&db, &[], &library).is_err());
        assert!(db.playlists().unwrap().is_empty());
        report.confirm_partial = true;
        let id = report.save(&db, &[], &library).unwrap();
        let lists = db.playlists().unwrap();
        let saved = db.playlist_tracks(&lists[0], &data).unwrap();
        assert_eq!(
            saved.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(),
            ["A", "A", "C"]
        );
        assert_ne!(
            saved[0].entry.as_ref().unwrap().id,
            saved[1].entry.as_ref().unwrap().id
        );
        report.target = Some(id);
        report.rows[1].choice = Some(Choice::Manual("B".into()));
        report.save(&db, &lists, &library).unwrap();
        report.save(&db, &lists, &library).unwrap();
        let updated = db.playlist_tracks(&lists[0], &data).unwrap();
        assert_eq!(
            updated.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(),
            ["A", "A", "C", "B"]
        );
    }

    #[test]
    fn pasted_lines_match_locally_and_favorites_remain_local_and_unique() {
        let mut app = Mora::from_store(store::Store::open(None).unwrap(), String::new(), []);
        let mut song = Catalog::SoundCloud.track("123", "Test").unwrap();
        song.artist = "A".into();
        let other = Catalog::Music.track("abcdefghijk", "Other").unwrap();
        let mut disliked = other.clone();
        disliked.reaction = -1;
        app.tracks.push(disliked);
        let items = file::pasted("A — Test\nA - Test\nB – Other");
        assert_eq!(items.len(), 3);
        assert_eq!(items[2].artist, "B");
        let mut report = Report::direct("Test", vec![song.clone(), song.clone(), other], false);
        report.rows[0].choice = None;
        report.resolve_local(&[matching::snapshot(&song)]);
        assert!(matches!(report.rows[0].choice, Some(Choice::Local(_, 100))));
        report.save_favorites(&mut app).unwrap();
        assert_eq!(app.tracks.len(), 2);
        assert_eq!(app.tracks[0].reaction, 1);
        assert_eq!(app.tracks[1].reaction, -1);
        assert_eq!(app.store.tracks().unwrap()[0].reaction, 1);
        assert!(app.store.playlists().unwrap().is_empty());
    }

    #[test]
    fn direct_import_preserves_metadata_after_the_report_is_closed() {
        let db = store::Store::open(None).unwrap();
        let t = Track::new(
            "remote:1".into(),
            Source::Remote(Catalog::Yandex, "1".into()),
            "Синтетика".into(),
        );
        let report = Report::direct("Test", vec![t.clone(), t], false);
        assert!(db.playlists().unwrap().is_empty());
        report.save(&db, &[], &Library::new()).unwrap();
        let list = db.playlists().unwrap();
        let saved = db.playlist_tracks(&list[0], &[]).unwrap();
        assert_eq!(saved.len(), 2);
        assert_eq!(saved[0].title, "Синтетика");
        assert_eq!(saved[0].source, saved[1].source);
    }

    #[test]
    fn report_navigates_pages_and_displays_candidate_picker_at_both_widths() {
        let ctx = Context::default();
        install_theme(&ctx);
        let t = fixture("A");
        let library = [(t.id.as_str(), &t)].into_iter().collect();
        let mut report = Report::direct("Test", vec![t.clone(); 81], false);
        for (page, width) in [(0, 980.), (1, 420.)] {
            report.page = page;
            report.picking = Some(80);
            let input = RawInput {
                screen_rect: Some(Rect::from_min_size(Pos2::ZERO, vec2(width, 830.))),
                ..Default::default()
            };
            let output = ctx.run(input, |ctx| {
                CentralPanel::default().show(ctx, |ui| {
                    assert!(matches!(
                        report.show(ui, &library, &[], true),
                        report::Action::None
                    ));
                });
            });
            assert!(
                !ctx.tessellate(output.shapes, output.pixels_per_point)
                    .is_empty()
            );
        }
    }
}
