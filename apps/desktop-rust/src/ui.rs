use super::*;
mod controls;
mod lists;
mod words;
pub use words::Lyrics;
mod service;
mod sound;
use egui_phosphor::regular as icon;
pub use lists::Lists;
const BG: Color32 = Color32::from_rgb(12, 13, 15);
const PANEL: Color32 = Color32::from_rgb(18, 19, 22);
const CARD: Color32 = Color32::from_rgb(27, 29, 33);
const MINT: Color32 = Color32::from_rgb(74, 222, 154);
const MUTED: Color32 = Color32::from_rgb(165, 172, 184);
const WHITE: Color32 = Color32::from_rgb(242, 244, 247);

fn label(ui: &Ui, p: Pos2, text: &str, size: f32, color: Color32, width: f32) {
    let mut job =
        text::LayoutJob::simple_singleline(text.to_owned(), FontId::proportional(size), color);
    job.wrap.max_width = width;
    job.wrap.max_rows = 1;
    let galley = ui.painter().layout_job(job);
    ui.painter()
        .galley(p - vec2(0., galley.size().y / 2.), galley, color);
}
fn button(ui: &mut Ui, r: Rect, key: impl std::hash::Hash, bg: Color32) -> bool {
    control(ui, r, key, bg).clicked()
}
fn control(ui: &mut Ui, r: Rect, key: impl std::hash::Hash, bg: Color32) -> Response {
    let response = ui
        .interact(r, ui.id().with(key), Sense::click())
        .on_hover_cursor(CursorIcon::PointingHand);
    ui.painter().rect_filled(r, 12, bg);
    if response.hovered() {
        ui.painter()
            .rect_filled(r, 12, Color32::from_white_alpha(16));
    }
    response
}
fn glyph(ui: &Ui, p: Pos2, s: &str, size: f32, c: Color32) {
    ui.painter()
        .text(p, Align2::CENTER_CENTER, s, FontId::proportional(size), c);
}
fn rect(p: Pos2, w: f32, h: f32) -> Rect {
    Rect::from_min_size(p, vec2(w, h))
}
fn time(seconds: f32) -> String {
    let s = seconds as u32;
    format!("{}:{:02}", s / 60, s % 60)
}
fn visible_rows(ui: &mut Ui, w: f32, len: usize) -> impl Iterator<Item = (usize, Rect)> + use<> {
    let pitch = 60. + ui.spacing().item_spacing.y;
    let height = if len == 0 {
        0.
    } else {
        pitch * (len - 1) as f32 + 60.
    };
    let top = if len == 0 {
        Pos2::ZERO
    } else {
        ui.allocate_space(vec2(w, height)).1.min
    };
    let clip = ui.clip_rect();
    let start = ((clip.top() - top.y) / pitch).floor() as usize;
    let end = ((clip.bottom() - top.y) / pitch).ceil() as usize;
    (start..end.min(len)).map(move |i| (i, rect(top + vec2(0., pitch * i as f32), w, 60.)))
}

impl Mora {
    fn cover(&self, ui: &Ui, t: &Track, p: Pos2, w: f32) {
        let r = rect(p, w, w);
        ui.painter().rect_filled(r, 9, CARD);
        glyph(ui, r.center(), icon::MUSIC_NOTES, w * 0.35, MUTED);
        let Some(src) = &t.cover else { return };
        if let Some(art) = src.strip_prefix("subsonic:") {
            let Some(secret) = &self.store.accounts.subsonic else {
                return;
            };
            if catalog::subsonic::account_scope(&self.store.accounts)
                .is_none_or(|scope| !catalog::subsonic::on_server(&scope, art))
            {
                return;
            }
            let key = Id::new(src);
            let url = format!("bytes://subsonic-{:x}", key.value());
            match ui.data(|d| d.get_temp::<bool>(key)) {
                Some(true) => Image::new(url).corner_radius(9).paint_at(ui, r),
                Some(false) => {}
                None => {
                    ui.data_mut(|d| d.insert_temp(key, false));
                    let ctx = ui.ctx().clone();
                    let credentials = secret.clone();
                    let id = art.to_owned();
                    tokio::spawn(async move {
                        if let Ok(data) = catalog::subsonic::artwork(credentials, &id).await {
                            ctx.include_bytes(url, data);
                            ctx.data_mut(|d| d.insert_temp(key, true));
                            ctx.request_repaint();
                        }
                    });
                }
            }
        } else {
            Image::new(src).corner_radius(9).paint_at(ui, r)
        }
    }
    pub fn draw(&mut self, ctx: &Context) {
        TopBottomPanel::bottom("transport")
            .exact_height(102.)
            .frame(Frame::NONE.fill(BG))
            .show(ctx, |ui| self.transport(ui));
        SidePanel::left("sidebar")
            .exact_width(218.)
            .resizable(false)
            .frame(Frame::NONE.fill(BG))
            .show(ctx, |ui| {
                let p = ui.max_rect().min;
                Image::new(include_image!("../../web/public/logo-mark.png"))
                    .paint_at(ui, rect(p + vec2(24., 24.), 35., 35.));
                label(ui, p + vec2(67., 41.), "MORA", 23., WHITE, 130.);
                for (i, (page, name, symbol)) in [
                    (Page::Home, "Главная", icon::HOUSE),
                    (
                        Page::Online(Catalog::YouTube),
                        "Поиск",
                        icon::MAGNIFYING_GLASS,
                    ),
                    (Page::Online(Catalog::Wave), "Моя волна", icon::WAVEFORM),
                    (Page::Library, "Медиатека", icon::MUSIC_NOTES),
                    (Page::Favorites, "Любимое", icon::HEART),
                    (Page::Spotify, "Spotify", icon::SPOTIFY_LOGO),
                ]
                .into_iter()
                .enumerate()
                {
                    let active = page == self.page
                        || page == Page::Online(Catalog::YouTube)
                            && matches!(self.page,Page::Online(k) if k!=Catalog::Wave);
                    let r = rect(
                        p + vec2(
                            12.,
                            94. + i as f32 * 50.
                                + if i >= 5 {
                                    100.
                                } else if i >= 3 {
                                    50.
                                } else {
                                    0.
                                },
                        ),
                        188.,
                        43.,
                    );
                    if button(
                        ui,
                        r,
                        name,
                        if active {
                            Color32::from_rgb(23, 47, 40)
                        } else {
                            BG
                        },
                    ) {
                        self.navigate(page)
                    }
                    let col = if active || page == Page::Spotify {
                        MINT
                    } else {
                        MUTED
                    };
                    glyph(ui, r.left_center() + vec2(25., 0.), symbol, 21., col);
                    label(
                        ui,
                        r.left_center() + vec2(48., 0.),
                        name,
                        15.,
                        if active { MINT } else { WHITE },
                        138.,
                    );
                }
                label(ui, p + vec2(26., 268.), "ВАША МУЗЫКА", 11., MUTED, 150.);
                label(ui, p + vec2(26., 418.), "ИСТОЧНИКИ", 11., MUTED, 150.);
            });
        CentralPanel::default()
            .frame(Frame::NONE.fill(BG).inner_margin(Margin::same(8)))
            .show(ctx, |ui| {
                Frame::NONE
                    .fill(PANEL)
                    .corner_radius(22)
                    .inner_margin(Margin::symmetric(36, 24))
                    .show(ui, |ui| {
                        ui.set_min_size(ui.available_size());
                        let w = ui.available_width();
                        let spotify = self.page == Page::Spotify;
                        let online = matches!(self.page, Page::Online(_));
                        let wave = self.page == Page::Online(Catalog::Wave);
                        let query = if spotify || online {
                            &mut self.query
                        } else {
                            &mut self.filter
                        };
                        if self.page != Page::Queue && !wave {
                            let mut submit = false;
                            ui.horizontal(|ui| {
                                ui.label(
                                    RichText::new(icon::MAGNIFYING_GLASS).size(20.).color(MUTED),
                                );
                                let response = ui.add(
                                    TextEdit::singleline(query)
                                        .hint_text(if spotify {
                                            "Поиск в Spotify или ссылка"
                                        } else if online {
                                            "Поиск музыки"
                                        } else {
                                            "Поиск по медиатеке"
                                        })
                                        .font(FontId::proportional(16.))
                                        .margin(Margin::symmetric(14, 9))
                                        .desired_width(w * 0.58),
                                );
                                if ui.input_mut(|i| i.consume_key(Modifiers::COMMAND, Key::F)) {
                                    response.request_focus();
                                }
                                submit = response.lost_focus()
                                    && ui.input(|i| i.key_pressed(Key::Enter));
                                if online {
                                    submit |= ui.button("Найти").clicked();
                                }
                                if spotify && self.player.spotify.is_some() {
                                    submit |= ui.button("Найти").clicked();
                                    if ui.button("Любимые").clicked() {
                                        query.clear();
                                        submit = true
                                    }
                                }
                            });
                            if (online || spotify) && submit {
                                self.request()
                            }
                        }
                        ui.add_space(24.);
                        let title = match self.page {
                            Page::Home if !self.filter.is_empty() => "Результаты",
                            Page::Home => "Главная",
                            Page::Library => "Медиатека",
                            Page::Favorites => "Любимое",
                            Page::Queue => "Очередь",
                            Page::Spotify => "Spotify",
                            Page::Online(kind) => kind.name(),
                        };
                        ui.heading(RichText::new(title).size(32.).color(WHITE).strong());
                        ui.add_space(18.);
                        if let Page::Online(kind) = self.page {
                            if wave {
                                self.wave_controls(ui);
                            } else {
                                ui.horizontal_wrapped(|ui| {
                                    for k in [
                                        Catalog::Yandex,
                                        Catalog::YouTube,
                                        Catalog::Music,
                                        Catalog::SoundCloud,
                                    ] {
                                        if ui.selectable_label(kind == k, k.name()).clicked()
                                            && k != kind
                                        {
                                            let query = self.query.clone();
                                            self.navigate(Page::Online(k));
                                            self.query = query;
                                            if !self.query.trim().is_empty() {
                                                self.request()
                                            }
                                        }
                                    }
                                    ui.menu_button("Ещё", |ui| {
                                        for k in
                                            [Catalog::Subsonic, Catalog::Jamendo, Catalog::Audius]
                                        {
                                            if ui.selectable_label(kind == k, k.name()).clicked() {
                                                ui.close_menu();
                                                let query = self.query.clone();
                                                self.navigate(Page::Online(k));
                                                self.query = query;
                                                if k == Catalog::Audius
                                                    || k == Catalog::Jamendo
                                                        && self.store.accounts.jamendo.is_some()
                                                    || k == Catalog::Subsonic
                                                        && self.store.accounts.subsonic.is_some()
                                                {
                                                    self.request();
                                                }
                                            }
                                        }
                                    });
                                    self.provider_controls(ui, kind);
                                });
                            }
                            ui.label(&self.status);
                        }
                        if self.page == Page::Queue {
                            ui.horizontal_wrapped(|ui| {
                                self.queue_menu(ui);
                                self.mix_menu(ui);
                                if !self.player.queue.is_empty()
                                    && ui.button("Сохранить как плейлист").clicked()
                                {
                                    self.lists.new_playlist(self.player.queue.clone());
                                }
                            });
                        }
                        if self.page == Page::Library {
                            self.library_menu(ui);
                        }
                        if let Some(job) = self.imports.front() {
                            ui.label(format!("Импортировано треков · {}", job.count));
                        }
                        if self.player.loading() {
                            ui.label("Загрузка трека…");
                        }
                        if !self.player.error.is_empty() {
                            ui.colored_label(Color32::LIGHT_RED, &self.player.error);
                        }
                        if spotify {
                            self.spotify_controls(ui);
                            ui.add_space(16.);
                        }
                        ScrollArea::vertical()
                            .id_salt((
                                title,
                                if spotify {
                                    format!("{:?}", self.sp.current)
                                } else {
                                    String::new()
                                },
                            ))
                            .auto_shrink([false, false])
                            .show(ui, |ui| {
                                if spotify {
                                    self.spotify_collections(ui);
                                }
                                if !self.online_playlists.is_empty() {
                                    for list in &self.online_playlists {
                                        if ui
                                            .selectable_label(
                                                false,
                                                format!("{}  ·  {}", list.name, list.count),
                                            )
                                            .clicked()
                                        {
                                            self.query = list.url.clone();
                                            self.request();
                                            break;
                                        }
                                    }
                                } else {
                                    self.content(ui);
                                }
                                if self.pending.is_none()
                                    && let Some(cursor) = &self.sc_next
                                    && ui.button("Показать ещё").clicked()
                                {
                                    self.browse_soundcloud(soundcloud::View::More(cursor.clone()));
                                }
                                if self.pending.is_none()
                                    && self.yandex_likes.as_ref().is_some_and(|likes| likes.more())
                                    && ui.button("Показать ещё").clicked()
                                {
                                    self.load_yandex_likes(false);
                                }
                                if spotify
                                    && self.pending.is_none()
                                    && self.sp.cursor.is_some()
                                    && ui.button("Показать ещё").clicked()
                                {
                                    self.browse_spotify(self.sp.current.clone(), true, false);
                                }
                            });
                    });
            });
    }
    fn content(&mut self, ui: &mut Ui) {
        let w = ui.available_width() - 12.;
        let home = self.page == Page::Home && self.filter.is_empty();
        let filter = self.filter.to_lowercase();
        let list = match self.page {
            Page::Spotify | Page::Online(_) => &self.results,
            Page::Library if self.lists.has_selection() => &self.results,
            Page::Queue => &self.player.queue,
            _ => &self.tracks,
        };
        let collection =
            self.page == Page::Home || self.page == Page::Library && !self.lists.has_selection();
        let visible: Vec<_> = list
            .iter()
            .filter(|t| {
                if collection && !t.collected() || self.page == Page::Favorites && t.reaction <= 0 {
                    return false;
                }
                matches!(self.page, Page::Queue | Page::Spotify | Page::Online(_))
                    || filter.is_empty()
                    || t.title.to_lowercase().contains(&filter)
                    || t.artist.to_lowercase().contains(&filter)
            })
            .collect();
        let mut play = None;
        let mut action = None;
        if home {
            ui.heading(
                RichText::new(if self.player.current().is_some() {
                    "Продолжить прослушивание"
                } else {
                    "Из медиатеки"
                })
                .size(20.)
                .color(WHITE),
            );
            ui.add_space(10.);
            let (r, _) = ui.allocate_exact_size(vec2(w, 112.), Sense::hover());
            let split = w * 0.66;
            let left = rect(r.min, split - 12., 112.);
            let right = rect(r.min + vec2(split, 0.), w - split, 112.);
            let current = self.player.current();
            let track = current.or_else(|| visible.first().copied());
            let click = button(ui, left, "resume", CARD);
            if let Some(t) = track {
                self.cover(ui, t, left.min + vec2(14., 14.), 84.);
                let p = left.min + vec2(114., 25.);
                label(ui, p, &t.title, 18., WHITE, left.width() - 145.);
                label(
                    ui,
                    p + vec2(0., 24.),
                    &t.artist,
                    14.,
                    MUTED,
                    left.width() - 145.,
                );
                let play_pos = p + vec2(16., 56.);
                ui.painter().circle_filled(play_pos, 16., WHITE);
                glyph(
                    ui,
                    play_pos,
                    if self.player.paused {
                        icon::PLAY
                    } else {
                        icon::PAUSE
                    },
                    16.,
                    BG,
                );
                label(
                    ui,
                    p + vec2(42., 56.),
                    &format!("{} / {}", time(self.player.pos), time(t.duration)),
                    13.,
                    MUTED,
                    left.width() - 162.,
                );
                if click {
                    if current.is_some() {
                        self.player.toggle();
                        return;
                    } else {
                        play = Some(0)
                    }
                }
            } else if click {
                self.choose_music(ui.ctx(), true);
                return;
            } else {
                glyph(
                    ui,
                    left.left_center() + vec2(48., 0.),
                    icon::FOLDER_OPEN,
                    37.,
                    MINT,
                );
                label(
                    ui,
                    left.min + vec2(92., 42.),
                    "Перетащите музыку в окно",
                    20.,
                    WHITE,
                    left.width() - 104.,
                );
                label(
                    ui,
                    left.min + vec2(92., 74.),
                    "MP3, FLAC, WAV, OGG, M4A, AAC",
                    13.,
                    MUTED,
                    left.width() - 104.,
                );
            }
            if button(ui, right, "wave_home", CARD) {
                self.navigate(Page::Online(Catalog::Wave));
                return;
            }
            label(
                ui,
                right.min + vec2(16., 25.),
                "Моя волна",
                18.,
                WHITE,
                right.width() - 45.,
            );
            glyph(
                ui,
                right.right_top() + vec2(-24., 25.),
                icon::RADIO,
                19.,
                MUTED,
            );
            label(
                ui,
                right.min + vec2(16., 49.),
                "Моя коллекция",
                14.,
                MUTED,
                right.width() - 26.,
            );
            let pos = right.min + vec2(32., 81.);
            ui.painter().circle_filled(pos, 16., WHITE);
            glyph(ui, pos, icon::PLAY, 16., BG);
            if visible.is_empty() {
                return;
            }
            ui.add_space(28.);
            ui.heading(RichText::new("Недавно добавленные").size(21.).color(WHITE));
            ui.add_space(12.);
            let n = if w > 790. { 5 } else { 4 };
            let side = (w - 16. * (n - 1) as f32) / n as f32;
            let (row, _) = ui.allocate_exact_size(vec2(w, side + 56.), Sense::hover());
            for (i, t) in visible.iter().take(n).enumerate() {
                let p = row.min + vec2(i as f32 * (side + 16.), 0.);
                if button(
                    ui,
                    rect(p, side, side + 55.),
                    ("album", i),
                    Color32::TRANSPARENT,
                ) {
                    play = Some(i)
                }
                self.cover(ui, t, p, side);
                label(ui, p + vec2(0., side + 18.), &t.title, 16., WHITE, side);
                label(ui, p + vec2(0., side + 40.), &t.artist, 14., MUTED, side);
            }
            ui.add_space(18.);
            ui.heading(RichText::new("Медиатека").size(21.).color(WHITE));
            ui.add_space(10.);
        }
        if visible.is_empty() && !matches!(self.page, Page::Spotify | Page::Online(_)) {
            ui.label(if self.page == Page::Queue {
                "Очередь пуста"
            } else {
                "Нет треков"
            });
        }
        for (i, r) in visible_rows(ui, w, visible.len()) {
            let t = &visible[i];
            let active = if self.page == Page::Queue {
                i == self.player.index
            } else {
                self.player.current().is_some_and(|s| s.source == t.source)
            };
            let response = control(
                ui,
                r,
                ("track", &t.id, i),
                if active { CARD } else { PANEL },
            );
            if response.clicked() {
                play = Some(i)
            }
            response.context_menu(|ui| {
                if self.page == Page::Spotify
                    && matches!(&self.sp.current, spotify::View::Open(uri) if uri.starts_with("spotify:playlist:"))
                    && !self.sp.busy()
                {
                    ui.menu_button("Убрать из плейлиста Spotify", |ui| {
                        ui.label("Если трек повторяется, исчезнут все его копии в этом плейлисте.");
                        if ui.button("Убрать все вхождения").clicked() {
                            action = Some(((*t).clone(), controls::Action::SpotifyRemove));
                            ui.close_menu();
                        }
                    });
                }
                if self.page == Page::Library
                    && self.filter.is_empty()
                    && let Some(cmd) = self.lists.entry_menu(ui, &self.results, i)
                {
                    action = Some(((*t).clone(), cmd));
                }
                if let Some(cmd) =
                    controls::actions(ui, t, &self.player, (self.page == Page::Queue).then_some(i))
                {
                    action = Some(((*t).clone(), cmd));
                }
            });
            if !t.reason.is_empty() {
                response.on_hover_text(&t.reason);
            }
            self.cover(ui, t, r.min + vec2(8., 6.), 48.);
            label(
                ui,
                r.left_center() + vec2(72., 0.),
                &t.title,
                16.,
                if active { MINT } else { WHITE },
                w * 0.5 - 82.,
            );
            label(
                ui,
                r.left_center() + vec2(w * 0.52, 0.),
                &t.artist,
                14.,
                MUTED,
                w * 0.48 - 100.,
            );
            if t.duration > 0. {
                label(
                    ui,
                    r.right_center() - vec2(80., 0.),
                    &time(t.duration),
                    14.,
                    MUTED,
                    48.,
                );
            }
            glyph(
                ui,
                r.right_center() - vec2(19., 0.),
                if active { icon::WAVEFORM } else { icon::PLAY },
                17.,
                if active { MINT } else { MUTED },
            );
        }
        if let Some((t, cmd)) = action {
            self.apply_action(t, cmd)
        } else if let Some(i) = play {
            if self.page == Page::Online(Catalog::Wave) {
                self.start_wave(i);
            } else if self.page == Page::Queue {
                self.player.jump(i);
            } else {
                self.player.start(visible.into_iter().cloned().collect(), i);
                if self.page == Page::Spotify {
                    self.player.tail = self.sp.cursor.clone().map(spotify::Tail::new);
                }
            }
        }
    }
    fn transport(&mut self, ui: &mut Ui) {
        let r = ui.max_rect();
        let center = r.center();
        let p = r.left_center() + vec2(22., 0.);
        ui.painter()
            .hline(r.x_range(), r.top(), Stroke::new(1_f32, CARD));
        if let Some(t) = self.player.current() {
            if ui
                .interact(
                    rect(p - vec2(0., 31.), r.width() * 0.26 - 22., 62.),
                    ui.id().with("lyrics"),
                    Sense::click(),
                )
                .on_hover_cursor(CursorIcon::PointingHand)
                .on_hover_text("Текст песни · Ctrl+L")
                .clicked()
            {
                self.lyrics.open = !self.lyrics.open;
            }
            self.cover(ui, t, p - vec2(0., 31.), 62.);
            label(
                ui,
                p + vec2(76., -11.),
                &t.title,
                16.,
                WHITE,
                r.width() * 0.26 - 100.,
            );
            label(
                ui,
                p + vec2(76., 12.),
                &t.artist,
                14.,
                MUTED,
                r.width() * 0.26 - 100.,
            );
        } else {
            label(ui, p, "Нет воспроизведения", 15., MUTED, 210.)
        }
        for (i, s) in [
            icon::SKIP_BACK,
            if self.player.paused {
                icon::PLAY
            } else {
                icon::PAUSE
            },
            icon::SKIP_FORWARD,
        ]
        .into_iter()
        .enumerate()
        {
            let pos = center + vec2((i as f32 - 1.) * 56., -13.);
            let clicked = button(
                ui,
                Rect::from_center_size(pos, Vec2::splat(42.)),
                ("control", i),
                BG,
            );
            if i == 1 {
                ui.painter().circle_filled(pos, 20., WHITE);
            }
            glyph(ui, pos, s, 22., if i == 1 { BG } else { WHITE });
            if clicked {
                match i {
                    0 => self.player.step(-1),
                    2 => self.player.step(1),
                    _ => self.play_pause(),
                }
            }
        }
        let duration = self.player.current().map_or(0., |t| t.duration);
        let width = (r.width() * 0.36).min(r.width() - 560.);
        let start = center + vec2(-width / 2., 23.);
        label(
            ui,
            start - vec2(43., 0.),
            &time(self.player.pos),
            12.,
            MUTED,
            41.,
        );
        label(
            ui,
            start + vec2(width + 13., 0.),
            &time(duration),
            12.,
            MUTED,
            50.,
        );
        if let Some(f) = bar(
            ui,
            start,
            width,
            self.player.pos / duration.max(0.01),
            "position",
        ) && duration > 0.
        {
            self.player.seek(f * duration)
        }
        let end = r.right_center();
        let queue = end - vec2(210., 0.);
        if button(
            ui,
            Rect::from_center_size(queue, Vec2::splat(35.)),
            "queue",
            BG,
        ) {
            self.navigate(Page::Queue)
        }
        glyph(
            ui,
            queue,
            icon::QUEUE,
            20.,
            if self.page == Page::Queue {
                MINT
            } else {
                WHITE
            },
        );
        let speaker = end - vec2(163., 0.);
        if control(
            ui,
            Rect::from_center_size(speaker, Vec2::splat(35.)),
            "sound",
            BG,
        )
        .on_hover_text("Звук")
        .clicked()
        {
            self.sound_open = !self.sound_open;
        }
        glyph(ui, speaker, icon::SPEAKER_HIGH, 21., WHITE);
        if let Some(f) = bar(ui, end - vec2(138., 0.), 110., self.player.volume, "volume") {
            self.player.volume = f;
            self.player.set_volume();
            if !ui.input(|i| i.pointer.primary_down()) {
                self.save_settings()
            }
        }
    }
}
fn bar(ui: &mut Ui, start: Pos2, w: f32, f: f32, key: &str) -> Option<f32> {
    let resp = ui
        .interact(
            rect(start - vec2(0., 10.), w, 20.),
            ui.id().with(key),
            Sense::click_and_drag(),
        )
        .on_hover_cursor(CursorIcon::PointingHand);
    let end = start + vec2(w * f.clamp(0., 1.), 0.);
    ui.painter().line_segment(
        [start, start + vec2(w, 0.)],
        Stroke::new(4_f32, Color32::from_gray(60)),
    );
    ui.painter()
        .line_segment([start, end], Stroke::new(4_f32, MINT));
    ui.painter().circle_filled(end, 5., WHITE);
    resp.interact_pointer_pos()
        .map(|pos| ((pos.x - start.x) / w).clamp(0., 1.))
}
