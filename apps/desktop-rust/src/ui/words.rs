use super::*;
use crate::{
    lyrics::{self, Line, Sheet},
    store::Store,
};
use tokio::sync::oneshot;
mod party;
mod stage;
use stage::Variant;

#[derive(Default)]
pub struct Lyrics {
    pub open: bool,
    pub(in crate::ui) party: bool,
    leaving: bool,
    key: String,
    offset: i32,
    data: Option<Sheet>,
    online: bool,
    retry: bool,
    pending: Option<oneshot::Receiver<anyhow::Result<Option<Sheet>>>>,
    editions: Vec<(String, Sheet)>,
    finding: Option<oneshot::Receiver<anyhow::Result<Vec<(String, Sheet)>>>>,
    note: String,
    edit: Option<Draft>,
    follow: bool,
    centered: Option<usize>,
    rows: Option<(Id, Vec<f32>)>,
    variant: Variant,
    expand: bool,
}

impl Lyrics {
    pub(in crate::ui) fn open_party(&mut self) {
        self.party = true;
        self.leaving = false;
        self.open = false;
        self.follow = true;
        self.centered = None;
    }

    fn refresh(&mut self, ctx: &Context, db: &Store, track: &Track) {
        if self.key != lyrics::key(track)
            && let Err(e) = self.load(db, track)
        {
            self.note = e.to_string()
        }
        if std::mem::take(&mut self.retry) {
            self.search(db, track);
        }
        self.poll(ctx, db, track);
    }

    fn load(&mut self, db: &Store, t: &Track) -> anyhow::Result<()> {
        self.key = lyrics::key(t);
        self.data = None;
        self.rows = None;
        self.variant = Variant::Original;
        self.follow = true;
        self.centered = None;
        self.edit = None;
        self.note.clear();
        self.pending = None;
        self.finding = None;
        self.editions.clear();
        self.online = false;
        self.retry = false;
        let (offset, read) = db.lyric_loader(t)?;
        self.offset = offset;
        let duration = t.duration;
        let (tx, rx) = oneshot::channel();
        self.pending = Some(rx);
        tokio::task::spawn_blocking(move || {
            let mut data = read();
            if let Some(sheet) = &mut data {
                sheet.prepare(duration);
            }
            let _ = tx.send(Ok(data));
        });
        Ok(())
    }

    fn search(&mut self, db: &Store, track: &Track) {
        let track = track.clone();
        let token = if matches!(track.source, library::Source::Remote(Catalog::Yandex, _)) {
            db.accounts.yandex.clone()
        } else {
            None
        };
        let (mut tx, rx) = oneshot::channel();
        self.online = true;
        self.pending = Some(rx);
        self.note.clear();
        tokio::spawn(async move {
            tokio::select! {
                result = lyrics::search(&track, token.as_deref()) => { let _ = tx.send(result); }
                _ = tx.closed() => {}
            }
        });
    }

    fn poll(&mut self, ctx: &Context, db: &Store, track: &Track) {
        let Some(rx) = &mut self.pending else { return };
        let result = match rx.try_recv() {
            Ok(result) => result,
            Err(oneshot::error::TryRecvError::Empty) => {
                ctx.request_repaint_after(std::time::Duration::from_millis(100));
                return;
            }
            Err(_) => Err(anyhow::anyhow!("{}", crate::i18n::tr("Не удалось открыть текст", "Could not open lyrics"))),
        };
        self.pending = None;
        match result {
            Ok(Some(mut sheet)) => {
                if self.online {
                    if let Err(e) = db.save_lyrics(&self.key, Some(&sheet), false) {
                        self.note = e.to_string()
                    }
                    sheet.prepare(track.duration);
                }
                self.centered = None;
                self.rows = None;
                self.variant = Variant::Original;
                self.data = Some(sheet);
            }
            Ok(None) if !self.online && lyrics::automatic(track) => {
                self.search(db, track);
                ctx.request_repaint();
            }
            Ok(None) => self.note = crate::i18n::tr("Текст не найден", "Lyrics not found").into(),
            Err(e) => self.note = e.to_string(),
        }
    }

    pub(in crate::ui) fn active_line(
        &mut self,
        ctx: &Context,
        db: &Store,
        player: &Playback,
    ) -> Option<&str> {
        let track = player.current()?;
        self.refresh(ctx, db, track);
        let sheet = self.data.as_ref()?;
        let t = lyric_time(player.pos, self.offset);
        let idx = sheet.active(t)?;
        let line = sheet.lines.get(idx)?;
        let text = line.text.trim();
        (!text.is_empty()).then_some(text)
    }

    pub fn show(&mut self, ctx: &Context, db: &Store, player: &mut Playback, keep_alive: bool) {
        let Some(track) = player.current() else {
            self.open = false;
            self.party = false;
            self.pending = None;
            self.key.clear();
            return;
        };
        self.party &= !self.open;
        if self.party {
            return;
        }
        if self.open
            && ctx.input_mut(|i| i.consume_key(Modifiers::NONE, Key::Escape))
            && self.edit.take().is_none()
        {
            self.open = false;
        }
        let slide = motion::toggle(ctx, Id::new("lyrics-panel-slide"), self.open, 0.26);
        if slide <= 0. {
            if !keep_alive {
                self.pending = None;
                self.key.clear();
            }
            return;
        }
        self.refresh(ctx, db, track);
        let screen = ctx.screen_rect();
        let small = screen.width() < 580.;
        let mut panel = if self.expand {
            screen.shrink2(vec2(12., 40.))
        } else {
            let width = if self.edit.is_some() {
                620_f32.min(screen.width())
            } else if small {
                screen.width()
            } else {
                (screen.width() * 0.275).clamp(312., 398.)
            };
            rect(
                screen.right_top() - vec2(width, -40.),
                width,
                (screen.height() - 126.).max(1.),
            )
        };
        panel = panel.translate(vec2(panel.width() * (1. - slide), 0.));
        let mut seek = None;
        Area::new(Id::new("lyrics-panel"))
            .fixed_pos(panel.min)
            .default_size(panel.size())
            .movable(false)
            .order(Order::Foreground)
            .constrain(false)
            .fade_in(false)
            .show(ctx, |ui| {
                ui.set_min_size(panel.size());
                ui.set_clip_rect(panel.intersect(screen));
                ui.set_opacity(slide);
                if !self.open {
                    ui.disable();
                }
                surface(ui, panel, artwork_tint(ctx, Some(track)), false);
                let mut ui = ui.new_child(UiBuilder::new().max_rect(panel.shrink2(vec2(18., 14.))));
                self.header(&mut ui, track);
                if self.edit.is_some() {
                    self.editor(&mut ui, db, track.duration);
                    return;
                }
                if self.pending.is_none() && self.data.is_some() {
                    self.tools(&mut ui, db, track);
                }
                if !self.note.is_empty() && self.data.is_some() {
                    ui.weak(&self.note);
                }
                seek = self.stage(&mut ui, player.pos, track.duration, !player.paused);
            });
        if let Some(target) = seek {
            player.seek(target);
        }
    }

    fn header(&mut self, ui: &mut Ui, track: &Track) {
        let c = palette(ui.ctx());
        let title = row(ui, ui.available_width(), 37.);
        let right = title.right_center() - vec2(16., 0.);
        bold(
            ui,
            title.left_center(),
            if self.edit.is_some() {
                crate::i18n::tr("Редактор текста", "Lyrics editor")
            } else {
                crate::i18n::tr("Текст", "Lyrics")
            },
            20.,
            c.primary,
            title.width() - 100.,
        );
        if icon_button(ui, right, crate::i18n::tr("Закрыть текст", "Close lyrics"), icon::X, 18., false).clicked() {
            self.open = false;
            ui.ctx().request_repaint();
        }
        let expand = if self.expand {
            icon::ARROWS_IN_SIMPLE
        } else {
            icon::ARROWS_OUT_SIMPLE
        };
        if icon_button(
            ui,
            right - vec2(34., 0.),
            if self.expand {
                crate::i18n::tr("Свернуть", "Minimize")
            } else {
                crate::i18n::tr("Развернуть", "Expand")
            },
            expand,
            18.,
            false,
        )
        .clicked()
        {
            self.expand = !self.expand;
            self.centered = None;
        }
        if self.pending.is_none()
            && self.edit.is_none()
            && icon_button(
                ui,
                right - vec2(68., 0.),
                crate::i18n::tr("Редактировать текст", "Edit lyrics"),
                icon::PENCIL_SIMPLE,
                17.,
                false,
            )
            .clicked()
        {
            self.note.clear();
            self.edit = Some(Draft::new(self.data.as_ref()));
        }
        let caption = row(ui, ui.available_width(), 16.);
        label(
            ui,
            caption.left_center(),
            &format!("{} — {}", track.artist, track.title),
            12.,
            c.muted,
            caption.width(),
        );
        ui.add_space(8.);
    }

    fn tools(&mut self, ui: &mut Ui, db: &Store, track: &Track) {
        let colors = palette(ui.ctx());
        self.variants(ui);
        let source = self
            .data
            .as_ref()
            .and_then(|d| d.source.as_deref())
            .unwrap_or_default();
        let can_choose = source != "edit";
        let source_name = match source {
            "lrclib" | "lrclib-choice" => "LRCLIB",
            "file" => crate::i18n::tr("Файл", "File"),
            "tag" => crate::i18n::tr("Теги", "Tags"),
            "whisper" => "Whisper",
            "edit" => crate::i18n::tr("Моя правка", "My edit"),
            "yandex" => crate::i18n::tr("Яндекс", "Yandex"),
            "netease" => "NetEase",
            _ => "",
        };
        let mut online = false;
        ui.horizontal_wrapped(|ui| {
            if !source_name.is_empty() {
                ui.weak(source_name);
            }
            online = ui
                .small_button(if lyrics::automatic(track) {
                    crate::i18n::tr("Поискать снова", "Search again")
                } else {
                    crate::i18n::tr("Найти в LRCLIB", "Search LRCLIB")
                })
                .on_hover_text(
                    crate::i18n::tr("При поиске в LRCLIB передаются исполнитель, название, альбом и длительность", "Searching LRCLIB sends the artist, title, album and track duration"),
                )
                .clicked();
            if can_choose && self.finding.is_none()
                && ui.small_button(crate::i18n::tr("Другие тексты", "Other lyrics"))
                    .on_hover_text(crate::i18n::tr("Поиск по названию и исполнителю в LRCLIB", "Search LRCLIB by title and artist"))
                    .clicked()
            {
                let (mut tx, rx) = oneshot::channel();
                self.editions.clear();
                self.note.clear();
                self.finding = Some(rx);
                let track = track.clone();
                tokio::spawn(async move {
                    tokio::select! {
                        _ = tx.closed() => {},
                        result = lyrics::alternatives(&track) => { let _ = tx.send(result); }
                    }
                });
            }
            if matches!(source, "edit" | "lrclib-choice") && ui.small_button(crate::i18n::tr("Вернуть исходный текст", "Restore original lyrics")).clicked()
            {
                match db.save_lyrics(&self.key, None, true) {
                    Ok(()) => self.key.clear(),
                    Err(e) => self.note = e.to_string(),
                }
            }
        });
        if online {
            self.finding = None;
            self.editions.clear();
            self.search(db, track);
            ui.ctx().request_repaint();
        }
        if let Some(rx) = &mut self.finding {
            match rx.try_recv() {
                Err(oneshot::error::TryRecvError::Empty) => {
                    ui.spinner();
                    ui.ctx().request_repaint_after(Duration::from_millis(100));
                }
                result => {
                    self.finding = None;
                    match result {
                        Ok(Ok(items)) if !items.is_empty() => self.editions = items,
                        Ok(Err(e)) => self.note = e.to_string(),
                        _ => self.note = crate::i18n::tr("Текст не найден", "Lyrics not found").into(),
                    }
                }
            }
        }
        if !self.editions.is_empty() && can_choose {
            ComboBox::from_id_salt("lyric-edition").width(ui.available_width())
                .selected_text(crate::i18n::tr("Выбрать текст LRCLIB", "Choose LRCLIB lyrics"))
                .show_ui(ui, |ui| {
                    for (i, (name, sheet)) in self.editions.iter().enumerate() {
                        if ui.selectable_label(false, format!("{} · {name}", i + 1)).clicked() {
                            match db.save_lyrics(&self.key, Some(sheet), true) {
                                Ok(()) => self.key.clear(),
                                Err(e) => self.note = e.to_string(),
                            }
                        }
                    }
                });
        }
        if self
            .data
            .as_ref()
            .is_some_and(|s| !self.variant.lines(s).0.is_empty())
        {
            let old = self.offset;
            let controls = row(ui, ui.available_width(), 34.);
            let p = controls.left_center() + vec2(15., 0.);
            // A positive clock offset shows the next lyric earlier.
            if icon_button(ui, p, crate::i18n::tr("Текст раньше на 0,25 с", "Show lyrics 0.25 s earlier"), icon::MINUS, 16., false).clicked()
            {
                self.offset = (self.offset + 250).min(30000);
            }
            let shift = crate::i18n::format_tr!("сдвиг {:+.2} с", "offset {:+.2} s", self.offset as f64 / 1000.).replace('.', crate::i18n::tr(",", "."));
            label(ui, p + vec2(21., 0.), &shift, 13., colors.text, 110.);
            if icon_button(
                ui,
                p + vec2(140., 0.),
                crate::i18n::tr("Текст позже на 0,25 с", "Show lyrics 0.25 s later"),
                icon::PLUS,
                16.,
                false,
            )
            .clicked()
            {
                self.offset = (self.offset - 250).max(-30000);
            }
            if icon_button(
                ui,
                p + vec2(174., 0.),
                crate::i18n::tr("Сбросить сдвиг", "Reset offset"),
                icon::ARROW_COUNTER_CLOCKWISE,
                16.,
                false,
            )
            .clicked()
            {
                self.offset = 0;
            }
            if old != self.offset
                && let Err(e) = db.save_lyric_offset(&self.key, self.offset)
            {
                self.note = e.to_string();
            }
            if icon_button(
                ui,
                controls.right_center() - vec2(16., 0.),
                crate::i18n::tr("Следить за текстом", "Follow lyrics"),
                icon::CROSSHAIR,
                17.,
                self.follow,
            )
            .clicked()
            {
                self.follow = !self.follow;
                self.centered = None;
            }
            if !self.follow && ui.button(crate::i18n::tr("К текущей строке", "Jump to current line")).clicked() {
                self.follow = true;
                self.centered = None;
            }
        }
    }

    fn editor(&mut self, ui: &mut Ui, db: &Store, duration: f32) {
        let Some(draft) = self.edit.as_mut() else {
            return;
        };
        ui.weak(crate::i18n::tr("Текст или LRC · изменения сохраняются в профиле MORA", "Plain text or LRC · Changes are saved in your MORA profile"));
        ui.horizontal_wrapped(|ui| {
            for (i, title) in [crate::i18n::tr("Оригинал", "Original"), crate::i18n::tr("Перевод", "Translation"), crate::i18n::tr("Романизация", "Romanization")].iter().enumerate()
            {
                ui.selectable_value(&mut draft.tab, i, *title);
            }
        });
        let height = (ui.available_height() - 70.).max(60.);
        ScrollArea::vertical()
            .id_salt(("editor", draft.tab))
            .max_height(height)
            .show(ui, |ui| {
                ui.add(
                    TextEdit::multiline(&mut draft.text[draft.tab])
                        .id_salt(("lyrics-editor", draft.tab))
                        .desired_width(f32::INFINITY)
                        .desired_rows(14)
                        .char_limit(1 << 20),
                );
            });
        let mut close = false;
        ui.horizontal(|ui| {
            if ui.button(crate::i18n::tr("Сохранить", "Save")).clicked() {
                match draft.sheet().and_then(|sheet| {
                    db.save_lyrics(&self.key, Some(&sheet), true)?;
                    Ok(sheet)
                }) {
                    Ok(mut sheet) => {
                        sheet.prepare(duration);
                        self.data = Some(sheet);
                        self.rows = None;
                        self.centered = None;
                        self.variant = Variant::Original;
                        close = true;
                    }
                    Err(e) => self.note = e.to_string(),
                }
            }
            close |= ui.button(crate::i18n::tr("Отмена", "Cancel")).clicked();
        });
        if close {
            self.edit = None;
            self.note.clear();
        } else if !self.note.is_empty() {
            ui.weak(&self.note);
        }
    }
}

#[derive(Default)]
struct Draft {
    text: [String; 3],
    tab: usize,
}

impl Draft {
    fn new(sheet: Option<&Sheet>) -> Self {
        let Some(s) = sheet else {
            return Self::default();
        };
        Self {
            text: [
                s.lrc.as_ref().unwrap_or(&s.plain).clone(),
                s.translation.clone().unwrap_or_default(),
                s.romanized.clone().unwrap_or_default(),
            ],
            tab: 0,
        }
    }

    fn sheet(&self) -> anyhow::Result<Sheet> {
        let [main, translation, romanized] = &self.text;
        let mut sheet = lyrics::parse(main, "edit")
            .ok_or_else(|| anyhow::anyhow!("{}", crate::i18n::tr("Нужен непустой текст до 1 МиБ", "Enter lyrics up to 1 MiB")))?;
        sheet.translation = (!translation.trim().is_empty()).then(|| translation.clone());
        sheet.romanized = (!romanized.trim().is_empty()).then(|| romanized.clone());
        // The native and legacy profile readers limit stored KV values to 4 MiB.
        anyhow::ensure!(
            serde_json::to_vec(&sheet)?.len() <= 4 << 20,
            "{}", crate::i18n::tr("Текст и версии превышают 4 МиБ", "Lyrics and versions exceed 4 MiB")
        );
        Ok(sheet)
    }
}

fn lyric_time(position: f32, offset_ms: i32) -> f64 {
    // Both LRC and the offset are millisecond based. Round the audio clock
    // before comparing a paused seek with the exact line or word boundary.
    ((position as f64 * 1000.).round() + offset_ms as f64) / 1000.
}

#[test]
fn newly_found_sheet_survives_reopen_without_persisting_estimated_timings() {
    let db = Store::open(None).unwrap();
    let t = Catalog::Yandex.track("211:33", "Пример").unwrap();
    let mut lyrics = Lyrics {
        key: lyrics::key(&t),
        online: true,
        ..Default::default()
    };
    let (tx, rx) = oneshot::channel();
    lyrics.pending = Some(rx);
    tx.send(Ok(lyrics::parse("[00:01]11 22", "yandex")))
        .unwrap();
    lyrics.poll(&Context::default(), &db, &t);
    assert_eq!(lyrics.data.unwrap().lines[0].words.len(), 2);
    let (_, read) = db.lyric_loader(&t).unwrap();
    let saved = read().unwrap();
    assert_eq!(saved.plain, "11 22");
    assert!(saved.lines[0].words.is_empty());
}

#[tokio::test]
async fn old_yandex_edit_and_offset_render_in_both_panel_and_karaoke() {
    let ctx = Context::default();
    install_theme(&ctx);
    let mut db = Store::open(None).unwrap();
    db.accounts = Default::default();
    let edit = lyrics::parse("[00:01]Первая метка\n[00:04]Вторая метка", "edit").unwrap();
    db.save_lyrics("remote_yandex_211_33", Some(&edit), true)
        .unwrap();
    db.save_lyric_offset("remote_yandex_211_33", 500).unwrap();
    let mut app = Mora::from_store(db, String::new(), []);
    let mut t = Catalog::Yandex.track("211:33", "Пример").unwrap();
    t.duration = 16.;
    app.lyrics.load(&app.store, &t).unwrap();
    let local = app
        .lyrics
        .pending
        .take()
        .unwrap()
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let (tx, rx) = oneshot::channel();
    tx.send(Ok(Some(local))).unwrap();
    app.lyrics.pending = Some(rx);
    app.lyrics.open = true;
    app.player.start(vec![t], 0);
    app.player.dormant = true;
    app.player.pos = 0.8;
    app.shell.reduced_motion = true;
    let frame = |app: &mut Mora| {
        ctx.run(
            RawInput {
                screen_rect: Some(rect(Pos2::ZERO, 1040., 720.)),
                ..Default::default()
            },
            |ctx| {
                motion::configure(ctx, true);
                if app.shell.full {
                    app.full_player(ctx, 1., 1., 0.);
                }
                app.lyrics.show(ctx, &app.store, &mut app.player, false);
            },
        )
    };
    for party in [false, true] {
        if party {
            app.shell.full = true;
            app.lyrics.open_party();
        }
        frame(&mut app);
        let out = frame(&mut app);
        assert_eq!(app.lyrics.offset, 500);
        assert_eq!(app.lyrics.centered, Some(0));
        assert!(!app.lyrics.online && app.lyrics.pending.is_none());
        assert!(out.shapes.iter().any(|s| matches!(&s.shape, Shape::Text(t)
            if t.galley.text() == "Первая метка" && s.clip_rect.intersects(s.shape.visual_bounding_rect()))),
            "party={party}");
    }
}

#[test]
fn paused_seek_with_offset_highlights_the_selected_line() {
    let data = lyrics::parse("[00:09]04\n[00:11]05", "file").unwrap();
    assert_eq!(data.active(lyric_time(10.9, 100)), Some(1));
    assert_eq!(data.active(lyric_time(10.899, 100)), Some(0));
    assert_eq!(data.active(lyric_time(11.1, -100)), Some(1));
}

#[test]
fn editor_keeps_alternate_versions_without_saving_estimated_word_times() {
    let mut sheet = lyrics::parse("[00:00]A B\n[00:02]C D", "file").unwrap();
    sheet.translation = Some("0\n1".into());
    sheet.romanized = Some("2\n3".into());
    sheet.prepare(4.);
    let mut draft = Draft::new(Some(&sheet));
    draft.text[0].push_str("\n[00:03]5");
    let edit = draft.sheet().unwrap();
    assert_eq!(edit.lines.len(), 3);
    assert_eq!(edit.translation, sheet.translation);
    assert_eq!(edit.romanized, sheet.romanized);
    assert!(edit.lines.iter().all(|l| l.words.is_empty()));
}

#[test]
fn closed_lyrics_panel_keeps_pending_load_alive_for_whisper_bar() {
    let ctx = Context::default();
    install_theme(&ctx);
    let mut app = Mora::from_store(store::Store::open(None).unwrap(), String::new(), []);
    let t = Track::new(
        "track-1".into(),
        library::Source::File("song.mp3".into()),
        "Song".into(),
    );
    app.player.start(vec![t.clone()], 0);
    app.player.dormant = true;
    app.lyrics.open = false;
    app.lyrics.key = lyrics::key(&t);
    let (_tx, rx) = oneshot::channel();
    app.lyrics.pending = Some(rx);
    let _ = ctx.run(
        RawInput {
            screen_rect: Some(rect(Pos2::ZERO, 1040., 720.)),
            ..Default::default()
        },
        |ctx| {
            motion::configure(ctx, true);
            app.lyrics.show(ctx, &app.store, &mut app.player, true);
        },
    );
    assert_eq!(app.lyrics.key, lyrics::key(&t));
    assert!(app.lyrics.pending.is_some());
}
