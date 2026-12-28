//! Import is a preview until the listener confirms. Reading a service inspects
//! playlist metadata only. File matching runs offline against library IDs.
use super::*;
use anyhow::{Context as _, Result, ensure};
use std::collections::HashMap;
use tokio::sync::oneshot;

mod file;
mod links;
mod matching;
mod report;

const LIMIT: usize = 5000;
const RECENT: &str = "native:playlist-import:history";

#[derive(Default)]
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

enum Choice {
    Source(Box<Track>),
    Local(String, u8),
    Manual(String),
}

struct Row {
    item: Item,
    choice: Option<Choice>,
}

type Library<'a> = HashMap<&'a str, &'a Track>;

impl Row {
    fn track<'a>(&'a self, library: &Library<'a>) -> Option<&'a Track> {
        match self.choice.as_ref()? {
            Choice::Source(t) => Some(t),
            Choice::Manual(id) | Choice::Local(id, _) => library.get(id.as_str()).copied(),
        }
    }
    fn uncertain(&self) -> bool {
        matches!(self.choice, Some(Choice::Local(_, 0..=79)))
    }
}

#[derive(Default)]
struct Report {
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
                item: Item::from(&t),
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

    fn save(
        &self,
        db: &store::Store,
        playlists: &[store::Playlist],
        library: &Library<'_>,
    ) -> Result<String> {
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
    }

    fn read_link(&mut self, app: &Mora, ctx: &Context) {
        let accounts = app.store.accounts.clone();
        let api = app.player.spotify.as_ref().map(|s| s.api.clone());
        let url = self.url.trim().to_owned();
        self.start(ctx, async move {
            links::read(&url, accounts, api).await.map(Some)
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
        let size = (w / 11.6).clamp(23., 54.);
        let title = row(ui, w, size * 1.11);
        display(
            ui,
            title.left_center(),
            crate::i18n::tr("Импорт плейлиста", "Import playlist"),
            size * 0.985,
            c.primary,
            w,
        );
        ui.add_space(16.);
        let intro = crate::i18n::tr("Вставьте ссылку на плейлист Яндекс Музыки, Spotify, YouTube или SoundCloud. \
            С подключённым Spotify или Яндексом треки переносятся напрямую. \
            Можно также загрузить CSV, JSON или M3U.", "Paste a Yandex Music, Spotify, YouTube or SoundCloud playlist link. \
            If Spotify or Yandex is connected, tracks transfer directly. \
            You can also upload a CSV, JSON or M3U file.");
        ui.allocate_ui_with_layout(vec2(w.min(580.), 0.), Layout::top_down(Align::Min), |ui| {
            ui.label(
                RichText::new(intro)
                    .size(14.)
                    .line_height(Some(23.))
                    .color(c.text),
            );
        });
        ui.add_space(28.);
        let busy = self.pending.is_some();
        let field = row(ui, w.min(342.), 34.);
        glyph(
            ui,
            field.left_center() + vec2(10., 0.),
            icon::LINK,
            20.,
            c.text,
        );
        let input = Rect::from_min_max(field.min + vec2(20., 2.), field.max - vec2(98., 2.));
        let response = ui.put(
            input,
            TextEdit::singleline(&mut self.url)
                .hint_text(crate::i18n::tr("Ссылка на плейлист", "Playlist link"))
                .char_limit(4096)
                .desired_width(input.width())
                .interactive(!busy),
        );
        let allowed = !busy && !self.url.trim().is_empty();
        let button = rect(field.right_top() - vec2(96., 0.), 96., 34.);
        let mut action = ui.new_child(UiBuilder::new().max_rect(button));
        if !allowed {
            action.disable();
            action.multiply_opacity(0.55);
        }
        if solid_button(
            &action,
            button,
            "read-link",
            "",
            if busy {
                crate::i18n::tr("Читаем…", "Reading…")
            } else {
                crate::i18n::tr("Прочитать", "Read")
            },
            true,
            true,
        ) || allowed && response.lost_focus() && ui.input(|i| i.key_pressed(Key::Enter))
        {
            self.read_link(app, ui.ctx());
        }
        ui.add_space(10.);
        let file = row(ui, 148., 34.);
        if solid_button(
            ui,
            file,
            "open-import",
            icon::FILE_ARROW_UP,
            crate::i18n::tr("Выбрать файл", "Choose file"),
            false,
            !busy,
        ) {
            self.choose(app, ui.ctx());
        }
        if self.pending.is_some() {
            ui.horizontal(|ui| {
                ui.spinner();
                ui.weak(crate::i18n::tr("Читаем список…", "Reading list…"));
                if ui.button(crate::i18n::tr("Отмена", "Cancel")).clicked() {
                    self.pending = None;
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
            match report.show(ui, &library, &app.shell.playlists, !busy) {
                report::Action::Close => {
                    self.report = None;
                    self.error.clear();
                }
                report::Action::Save => {
                    match report.save(&app.store, &app.shell.playlists, &library) {
                        Err(e) => self.error = e.to_string(),
                        Ok(id) => {
                            let recent = self.history(&app.store);
                            recent.retain(|v| v != &id);
                            recent.insert(0, id.clone());
                            recent.truncate(12);
                            let saved = app
                                .store
                                .save_outbox(RECENT, Some(serde_json::to_string(recent).unwrap()));
                            self.error = saved.err().map(|e| e.to_string()).unwrap_or_default();
                            self.report = None;
                            self.url.clear();
                            app.open_list(&id);
                        }
                    }
                }
                report::Action::None => {}
            }
        } else {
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
        // Keep local audio ingestion independent of playlist metadata.
        ui.add_space(16.);
        ui.collapsing(
            crate::i18n::tr("Добавить музыку с компьютера", "Add music from your computer"),
            |ui| {
                ui.horizontal_wrapped(|ui| {
                    if ui.button(crate::i18n::tr("Выбрать файлы", "Choose files")).clicked() {
                        app.choose_music(ui.ctx(), false);
                    }
                    if ui.button(crate::i18n::tr("Добавить папку", "Add folder")).clicked() {
                        app.choose_music(ui.ctx(), true);
                    }
                });
                ui.weak(crate::i18n::tr("Можно перетащить файлы и папки прямо в окно MORA.", "You can drag files and folders directly into MORA."));
            },
        );
        ui.collapsing(crate::i18n::tr("Музыкальные сервисы", "Music services"), |ui| {
            app.source_links(ui)
        });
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
