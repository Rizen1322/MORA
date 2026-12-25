use super::*;
use crate::radio::{Channel, Session};
use std::collections::HashSet;

fn greeting() -> &'static str {
    let now =
        ::time::OffsetDateTime::now_local().unwrap_or_else(|_| ::time::OffsetDateTime::now_utc());
    match now.hour() {
        0..=4 => "Доброй ночи",
        5..=11 => "Доброе утро",
        12..=17 => "Добрый день",
        _ => "Добрый вечер",
    }
}

pub(super) fn count_text(n: usize) -> String {
    let noun = match (n % 100, n % 10) {
        (11..=14, _) => "треков",
        (_, 1) => "трек",
        (_, 2..=4) => "трека",
        _ => "треков",
    };
    format!("{n} {noun}")
}

pub(super) fn section(ui: &mut Ui, name: &str, link: &str) -> bool {
    let r = row(ui, ui.available_width(), 26.);
    bold(
        ui,
        r.left_center(),
        name,
        16.,
        WHITE,
        (r.width() - 110.).max(100.),
    );
    if link.is_empty() {
        return false;
    }
    let font = font("medium", 13.);
    let w = ui
        .painter()
        .layout_no_wrap(link.to_owned(), font.clone(), TEXT)
        .size()
        .x
        + 2.;
    let right = rect(r.right_top() - vec2(w, 0.), w, r.height());
    let resp = hit(ui, right, ("show_all", name), "");
    line(
        ui,
        right.left_center(),
        link,
        font,
        if resp.hovered() { WHITE } else { MUTED },
        w,
    );
    resp.clicked()
}

#[derive(Default)]
pub(super) struct Home {
    recent: Vec<Track>,
    liked: Vec<Track>,
    forgotten: Vec<Track>,
    albums: Vec<Track>,
    pub mix: Vec<Track>,
    total: usize,
    likes: usize,
}
impl Home {
    fn new(app: &Mora) -> Self {
        let mut home = Self::default();
        let mut albums = HashSet::new();
        let mut played = Vec::new();
        for t in app.tracks.iter().filter(|t| t.collected()) {
            home.total += 1;
            if t.reaction > 0 {
                home.likes += 1;
                if home.liked.len() < 16 {
                    home.liked.push(t.clone());
                }
            }
            if t.available {
                if t.last_played > 0 {
                    played.push(t);
                }
                if home.recent.len() < 16 {
                    home.recent.push(t.clone());
                }
            }
            if home.albums.len() < 16
                && !t.album.is_empty()
                && albums.insert((album_artist(t), &t.album))
            {
                home.albums.push(t.clone());
            }
        }
        played.sort_by_key(|t| std::cmp::Reverse(t.last_played));
        if !played.is_empty() {
            home.recent = played.iter().take(16).map(|t| (*t).clone()).collect();
        }
        let before = store::now() - 3 * 86400000;
        home.forgotten = played
            .into_iter()
            .rev()
            .filter(|t| t.plays > 0 && t.last_played < before)
            .take(16)
            .cloned()
            .collect();
        if home.total != 0 {
            home.mix = app.local_wave(&[], false);
            let mut ids = HashSet::new();
            home.mix.retain(|t| ids.insert(t.id.clone()));
        }
        home
    }
}

pub(super) fn album_artist(t: &Track) -> &str {
    if t.album_artist.is_empty() {
        &t.artist
    } else {
        &t.album_artist
    }
}

impl Mora {
    pub(super) fn home(&mut self, ui: &mut Ui) {
        let stamp = (
            self.tracks.len(),
            self.history.len(),
            self.history.first().map_or(0, |p| p.at),
        );
        if self.shell.home_stamp != Some(stamp) {
            self.shell.home = Home::new(self);
            self.shell.home_stamp = Some(stamp);
        }
        ui.spacing_mut().item_spacing.y = 0.;
        let w = ui.available_width();
        let heading = row(ui, w, 78.);
        bold(ui, heading.min + vec2(0., 12.), greeting(), 13., TEXT, w);
        bold(ui, heading.min + vec2(0., 42.), "Главная", 32., WHITE, w);

        let previous = self
            .shell
            .home
            .recent
            .first()
            .is_some_and(|t| t.last_played > 0);
        let resume = self.player.current().is_some() || previous;
        section(
            ui,
            if resume {
                "Продолжить прослушивание"
            } else if self.shell.home.total == 0 {
                "Добавьте музыку"
            } else {
                "Из медиатеки"
            },
            "",
        );
        ui.add_space(9.);
        let tiles = row(ui, w, 108.);
        let right_width = ((w - 12.) / 3.15).round().max(168.);
        let lead = rect(tiles.min, w - right_width - 12., 108.);
        let wave = rect(tiles.right_top() - vec2(right_width, 0.), right_width, 108.);
        let current = self.player.current();
        let click = hit(ui, lead, "listen", "").clicked();
        card(ui, lead, ui.rect_contains_pointer(lead));
        if let Some(t) = current.or_else(|| self.shell.home.recent.first()) {
            self.cover(ui, t, lead.min + vec2(13., 14.), 78.);
            let p = lead.min + vec2(103., 23.);
            bold(ui, p, &t.title, 16., WHITE, lead.width() - 147.);
            label(
                ui,
                p + vec2(0., 22.),
                &t.artist,
                12.5,
                TEXT,
                lead.width() - 123.,
            );
            let playing = current.is_some() && !self.player.paused;
            play_circle(
                ui,
                p + vec2(16., 55.),
                16.,
                playing,
                ui.rect_contains_pointer(lead),
            );
            if current.is_some() {
                label(
                    ui,
                    p + vec2(40., 55.),
                    &format!("{} / {}", time(self.player.pos), time(t.duration)),
                    12.,
                    MUTED,
                    lead.width() - 155.,
                );
                if icon_button(
                    ui,
                    lead.right_top() + vec2(-31., 31.),
                    "Открыть плеер",
                    icon::ARROW_UP_RIGHT,
                    16.,
                    false,
                )
                .clicked()
                {
                    self.shell.full = true;
                }
            }
            if click {
                if current.is_some() {
                    self.player.toggle()
                } else {
                    self.player.start(self.shell.home.recent.clone(), 0);
                }
            }
        } else {
            glyph(ui, lead.min + vec2(42., 54.), icon::FOLDER_OPEN, 34., MINT);
            bold(
                ui,
                lead.min + vec2(79., 41.),
                "Выберите папку с музыкой",
                16.,
                WHITE,
                lead.width() - 90.,
            );
            label(
                ui,
                lead.min + vec2(79., 69.),
                "Или перетащите файлы в окно",
                13.,
                TEXT,
                lead.width() - 90.,
            );
            if click {
                self.choose_music(ui.ctx(), true);
            }
        }
        self.wave_card(ui, wave);
        if self.shell.home.total == 0 {
            ui.add_space(26.);
            section(ui, "Источники", "");
            ui.add_space(8.);
            self.source_links(ui);
            return;
        }
        self.home_rail(
            ui,
            if previous {
                "Недавно слушали"
            } else {
                "Недавно добавленные"
            },
            Shelf::Recent,
        );
        self.for_you(ui);
        self.shortcuts(ui);
        self.home_rail(ui, "Альбомы", Shelf::Album);
        self.home_rail(ui, "Любимое", Shelf::Liked);
        self.home_rail(ui, "Давно не слушали", Shelf::Forgotten);
    }

    fn wave_card(&mut self, ui: &mut Ui, r: Rect) {
        let playing = self.player.radio.is_some() && !self.player.paused;
        let resp = hit(ui, r, "wave-card", "Моя волна");
        card(ui, r, resp.hovered());
        bold(
            ui,
            r.min + vec2(13., 23.),
            "Моя волна",
            16.,
            WHITE,
            r.width() - 53.,
        );
        glyph(ui, r.right_top() + vec2(-23., 22.), icon::RADIO, 18., TEXT);
        let title = if self.choice.channel == Channel::Own {
            "Моя коллекция"
        } else {
            self.choice.channel.name()
        };
        label(
            ui,
            r.min + vec2(13., 45.),
            title,
            12.5,
            TEXT,
            r.width() - 24.,
        );
        let p = r.min + vec2(29., 79.);
        let play = hit(
            ui,
            Rect::from_center_size(p, Vec2::splat(35.)),
            "wave-toggle",
            if playing {
                "Пауза"
            } else {
                "Слушать волну"
            },
        );
        play_circle(ui, p, 16., playing, play.hovered());
        let config = icon_button(
            ui,
            p + vec2(40., 0.),
            "Настроить волну",
            icon::SLIDERS_HORIZONTAL,
            16.,
            false,
        );
        if resp.clicked() || config.clicked() {
            self.navigate(Page::Online(Catalog::Wave));
        }
        if play.clicked() {
            if self.player.radio.is_some() {
                self.player.toggle();
            } else if self.choice.channel == Channel::Own && !self.shell.home.mix.is_empty() {
                self.player.start(self.shell.home.mix.clone(), 0);
                self.player.radio = Some(Session::new(self.choice.clone()));
            } else {
                self.navigate(Page::Online(Catalog::Wave));
                self.shell.wave_autostart = true;
            }
        }
    }

    fn home_rail(&mut self, ui: &mut Ui, title: &str, shelf: Shelf) {
        let h = &self.shell.home;
        let (items, target) = match shelf {
            Shelf::Recent => (
                &h.recent,
                if h.recent.first().is_some_and(|t| t.last_played > 0) {
                    Page::Stats
                } else {
                    Page::Library
                },
            ),
            Shelf::Album => (&h.albums, Page::Library),
            Shelf::Liked => (&h.liked, Page::Favorites),
            Shelf::Forgotten => (&h.forgotten, Page::Library),
        };
        if items.is_empty() {
            return;
        }
        ui.add_space(26.);
        if section(ui, title, "Показать все") {
            self.navigate(target);
            return;
        }
        ui.add_space(17.);
        let w = ui.available_width();
        let n = if w >= 830. {
            5
        } else if w >= 630. {
            4
        } else if w >= 445. {
            3
        } else {
            2
        };
        let side = ((w + 16.) / n as f32 - 16.).round();
        let mut play = None;
        let mut action = None;
        ScrollArea::horizontal()
            .id_salt(title)
            .auto_shrink(false)
            .max_height(side + 70.)
            .show(ui, |ui| {
                let bounds = row(ui, (side + 16.) * items.len() as f32 - 16., side + 68.);
                for (i, t) in items.iter().enumerate() {
                    let p = bounds.min + vec2(i as f32 * (side + 16.), 0.);
                    let area = rect(p, side, side + 62.);
                    if !ui.is_rect_visible(area) {
                        continue;
                    }
                    let response = hit(ui, area, (title, i), "");
                    self.cover(ui, t, p, side);
                    let (name, artist) = if shelf == Shelf::Album {
                        (t.album.as_str(), album_artist(t))
                    } else {
                        (t.title.as_str(), t.artist.as_str())
                    };
                    bold(ui, p + vec2(0., side + 31.), name, 14., WHITE, side);
                    label(ui, p + vec2(0., side + 52.), artist, 12.5, TEXT, side);
                    if response.hovered() {
                        play_circle(ui, p + vec2(side - 27., side - 27.), 18., false, true);
                    }
                    if response.clicked() {
                        play = Some(i);
                    }
                    response.context_menu(|ui| {
                        if let Some(cmd) = controls::actions(ui, t, &self.player, None) {
                            action = Some((t.clone(), cmd))
                        }
                    });
                }
            });
        if let Some((t, cmd)) = action {
            self.apply_action(t, cmd)
        } else if let Some(i) = play {
            if shelf == Shelf::Album {
                let t = &items[i];
                let mut album: Vec<_> = self
                    .tracks
                    .iter()
                    .filter(|s| {
                        s.collected() && s.album == t.album && album_artist(s) == album_artist(t)
                    })
                    .cloned()
                    .collect();
                album.sort_by_key(|s| (s.disc_no, s.track_no));
                self.player.start(album, 0)
            } else {
                self.player.start(items.clone(), i)
            }
        }
    }

    fn for_you(&mut self, ui: &mut Ui) {
        ui.add_space(33.);
        if section(ui, "Для тебя", "Моя коллекция  ↗") {
            self.navigate(Page::Online(Catalog::Wave));
            return;
        }
        ui.add_space(12.);
        let items = &self.shell.home.mix;
        if items.is_empty() {
            ui.label("Пока нет подходящих треков.");
            return;
        }
        let cols = if ui.available_width() < 650. { 2 } else { 3 };
        let bounds = row(ui, ui.available_width(), 144.);
        let w = (bounds.width() + 12.) / cols as f32 - 12.;
        let mut play = None;
        for (i, t) in items.iter().take(1 + 2 * (cols - 1)).enumerate() {
            let hero = i == 0;
            let col = if hero { 0 } else { (i - 1) % (cols - 1) + 1 };
            let y = if i >= cols { 76. } else { 0. };
            let p = bounds.min + vec2(col as f32 * (w + 12.), y);
            let area = rect(p, w, if hero { 144. } else { 68. });
            let resp = hit(ui, area, ("personal", i), &t.reason);
            let bg = if resp.hovered() {
                Color32::from_rgb(34, 37, 43)
            } else if hero {
                Color32::from_rgb(28, 33, 35)
            } else {
                wash(3)
            };
            ui.painter().rect_filled(area, 9, bg);
            self.cover(ui, t, p + vec2(10., 10.), if hero { 76. } else { 48. });
            let info = if hero {
                p + vec2(10., 103.)
            } else {
                p + vec2(68., 24.)
            };
            let text_w = area.right() - info.x - 31.;
            bold(ui, info, &t.title, 13.5, WHITE, text_w);
            label(ui, info + vec2(0., 22.), &t.artist, 12., TEXT, text_w);
            if hero || resp.hovered() {
                symbol(
                    ui,
                    area.right_center() + vec2(-21., if hero { 42. } else { 0. }),
                    icon::PLAY,
                    15.,
                    WHITE,
                    true,
                );
            }
            if resp.clicked() {
                play = Some(i)
            }
        }
        if let Some(i) = play {
            self.player.start(items.clone(), i);
        }
    }

    fn shortcuts(&mut self, ui: &mut Ui) {
        ui.add_space(25.);
        let h = &self.shell.home;
        let bounds = row(ui, ui.available_width(), 62.);
        let mut go = None;
        let painter = ui.painter();
        for y in [bounds.top(), bounds.bottom()] {
            painter.hline(bounds.x_range(), y, Stroke::new(1_f32, LINE));
        }
        let w = bounds.width() / 4.;
        for (i, (icon, title, n, page)) in [
            (icon::BOOKS, "Медиатека", count_text(h.total), Page::Library),
            (icon::HEART, "Любимое", h.likes.to_string(), Page::Favorites),
            (
                icon::STACK,
                "Плейлисты",
                self.shell.playlists.len().to_string(),
                Page::Library,
            ),
            (icon::CHART_BAR, "Статистика", String::new(), Page::Stats),
        ]
        .into_iter()
        .enumerate()
        {
            let r = rect(bounds.min + vec2(w * i as f32, 0.), w, 62.);
            let resp = hit(ui, r, ("shortcuts", title), title);
            let p = r.left_center() + vec2(if i == 0 { 10. } else { 23. }, 0.);
            if i != 0 {
                painter.vline(r.left(), r.y_range().shrink(13.), Stroke::new(1_f32, LINE));
            }
            glyph(ui, p, icon, 18., SOFT);
            medium(
                ui,
                p + vec2(19., 0.),
                title,
                13.,
                if resp.hovered() { WHITE } else { TEXT },
                w - 44.,
            );
            if w >= 199. {
                label(ui, p + vec2(102., 0.), &n, 11.5, MUTED, w - 143.);
                glyph(
                    ui,
                    r.right_center() - vec2(18., 0.),
                    icon::ARROW_UP_RIGHT,
                    13.,
                    MUTED,
                );
            }
            if resp.clicked() {
                go = Some((i, page));
            }
        }
        if let Some((i, page)) = go {
            if i == 2
                && let Some(p) = self.shell.playlists.first()
            {
                self.select_list(lists::View::Playlist(p.clone()));
            } else {
                self.navigate(page);
            }
        }
    }
}

#[derive(PartialEq, Clone, Copy)]
enum Shelf {
    Recent,
    Album,
    Liked,
    Forgotten,
}
