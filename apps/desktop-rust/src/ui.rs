use super::*;
mod controls;
mod dock;
mod home;
mod pages;
mod shell;
mod theme;
pub use shell::Shell;
pub use theme::install_theme;
use theme::*;
mod lists;
mod station;
mod words;
pub use words::Lyrics;
mod service;
mod sound;
use egui_phosphor::regular as icon;
pub use lists::Lists;
const BG: Color32 = Color32::from_rgb(12, 13, 15);
const PANEL: Color32 = Color32::from_rgb(18, 19, 22);
const CARD: Color32 = Color32::from_rgb(25, 27, 31);
const MINT: Color32 = Color32::from_rgb(74, 222, 154);
const MUTED: Color32 = Color32::from_rgb(140, 147, 158);
const TEXT: Color32 = Color32::from_rgb(180, 186, 196);
const GLOW: Color32 = Color32::from_rgb(245, 200, 110);
const SOFT: Color32 = Color32::from_rgb(147, 242, 192);
const LINE: Color32 = Color32::from_rgba_premultiplied(20, 20, 20, 20);
const WHITE: Color32 = Color32::from_rgb(242, 244, 247);

fn label(ui: &Ui, p: Pos2, text: &str, size: f32, color: Color32, width: f32) {
    line(ui, p, text, FontId::proportional(size), color, width);
}
fn control(ui: &mut Ui, r: Rect, key: impl std::hash::Hash, bg: Color32) -> Response {
    let response = ui
        .interact(r, ui.id().with(key), Sense::click())
        .on_hover_cursor(CursorIcon::PointingHand);
    ui.painter().rect_filled(r, 12, bg);
    if response.hovered() {
        ui.painter().rect_filled(r, 12, wash(16));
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
        ui.painter()
            .rect_filled(r, if w > 250. { 18 } else { 10 }, CARD);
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
                Some(true) => artwork(ui, &url, r),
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
            artwork(ui, src, r)
        }
    }
    pub(super) fn browser(&mut self, ui: &mut Ui) {
        let w = ui.available_width();
        let spotify = self.page == Page::Spotify;
        let online = matches!(self.page, Page::Online(_));
        let title = match self.page {
            Page::Library => "Медиатека",
            Page::Favorites => "Любимое",
            Page::Spotify => "Spotify",
            _ => "Поиск",
        };
        let r = row(ui, w, 42.);
        bold(ui, r.left_center(), title, 32., WHITE, w);
        ui.add_space(12.);
        let query = if spotify || online {
            &mut self.query
        } else {
            &mut self.filter
        };
        let mut submit = false;
        ui.horizontal_wrapped(|ui| {
            let response = ui.add(
                TextEdit::singleline(query)
                    .hint_text(if spotify {
                        "Поиск в Spotify или ссылка"
                    } else if online {
                        "Что хотите послушать?"
                    } else {
                        "Поиск по медиатеке"
                    })
                    .font(FontId::proportional(15.))
                    .margin(Margin::symmetric(13, 9))
                    .desired_width((w - 140.).min(580.)),
            );
            if self.shell.focus_search {
                response.request_focus();
                self.shell.focus_search = false;
            }
            if online || spotify && self.player.spotify.is_some() {
                submit = response.lost_focus() && ui.input(|i| i.key_pressed(Key::Enter))
                    || ui.button("Найти").clicked();
            }
        });
        if submit {
            self.request();
        }
        ui.add_space(8.);
        if online || spotify {
            ui.horizontal_wrapped(|ui| {
                for (page, name) in [
                    (Page::Online(Catalog::Yandex), "Яндекс Музыка"),
                    (Page::Online(Catalog::YouTube), "YouTube"),
                    (Page::Online(Catalog::Music), "YouTube Music"),
                    (Page::Online(Catalog::SoundCloud), "SoundCloud"),
                    (Page::Spotify, "Spotify"),
                ] {
                    if ui.selectable_label(page == self.page, name).clicked() && page != self.page {
                        let query = self.query.clone();
                        self.switch_page(page);
                        self.query = query;
                        if page == Page::Spotify && self.player.spotify.is_some()
                            || page != Page::Spotify && !self.query.trim().is_empty()
                        {
                            self.request();
                        }
                        return;
                    }
                }
                ui.menu_button("Ещё", |ui| {
                    for k in [Catalog::Subsonic, Catalog::Jamendo, Catalog::Audius] {
                        if ui
                            .selectable_label(self.page == Page::Online(k), k.name())
                            .clicked()
                        {
                            ui.close_menu();
                            let query = self.query.clone();
                            self.navigate(Page::Online(k));
                            self.query = query;
                            if k == Catalog::Audius
                                || k == Catalog::Jamendo && self.store.accounts.jamendo.is_some()
                                || k == Catalog::Subsonic && self.store.accounts.subsonic.is_some()
                            {
                                self.request();
                            }
                        }
                    }
                });

                if let Page::Online(kind) = self.page {
                    self.provider_controls(ui, kind);
                }
            });
            if !self.status.is_empty() && !spotify {
                ui.label(&self.status);
            }
        }
        if self.page == Page::Library {
            self.library_menu(ui);
        }
        if self.page == Page::Spotify {
            self.spotify_controls(ui);
            ui.add_space(12.);
            self.spotify_collections(ui);
        }
        ui.add_space(10.);
        if !self.online_playlists.is_empty() {
            for list in &self.online_playlists {
                if ui
                    .selectable_label(false, format!("{}  ·  {}", list.name, list.count))
                    .clicked()
                {
                    self.query = list.url.clone();
                    self.request();
                    break;
                }
            }
        } else {
            self.content(ui, self.page);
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
    }
    fn content(&mut self, ui: &mut Ui, page: Page) {
        let w = ui.available_width();
        let filter = self.filter.to_lowercase();
        let list = match page {
            Page::Spotify | Page::Online(_) => &self.results,
            Page::Library if self.lists.has_selection() => &self.results,
            Page::Queue => &self.player.queue,
            _ => &self.tracks,
        };
        let collection = page == Page::Home || page == Page::Library && !self.lists.has_selection();
        let visible: Vec<_> = list
            .iter()
            .filter(|t| {
                if collection && !t.collected() || page == Page::Favorites && t.reaction <= 0 {
                    return false;
                }
                matches!(page, Page::Queue | Page::Spotify | Page::Online(_))
                    || filter.is_empty()
                    || t.title.to_lowercase().contains(&filter)
                    || t.artist.to_lowercase().contains(&filter)
            })
            .collect();
        let mut play = None;
        let mut action = None;
        if visible.is_empty() && !matches!(page, Page::Spotify | Page::Online(_)) {
            ui.label(if page == Page::Queue {
                "Очередь пуста"
            } else {
                "Нет треков"
            });
        }
        for (i, r) in visible_rows(ui, w, visible.len()) {
            let t = &visible[i];
            let active = if page == Page::Queue {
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
                if page == Page::Spotify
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
                if page == Page::Library
                    && self.filter.is_empty()
                    && let Some(cmd) = self.lists.entry_menu(ui, &self.results, i)
                {
                    action = Some(((*t).clone(), cmd));
                }
                if let Some(cmd) =
                    controls::actions(ui, t, &self.player, (page == Page::Queue).then_some(i))
                {
                    action = Some(((*t).clone(), cmd));
                }
            });
            if !t.reason.is_empty() {
                response.on_hover_text(&t.reason);
            }
            if w < 500. {
                self.cover(ui, t, r.min + vec2(6., 9.), 42.);
                bold(
                    ui,
                    r.min + vec2(58., 20.),
                    &t.title,
                    13.5,
                    if active { SOFT } else { WHITE },
                    w - 116.,
                );
                label(ui, r.min + vec2(58., 40.), &t.artist, 12., TEXT, w - 116.);
                if active {
                    glyph(
                        ui,
                        r.right_center() - vec2(29., 0.),
                        icon::WAVEFORM,
                        17.,
                        MINT,
                    );
                } else if t.duration > 0. {
                    label(
                        ui,
                        r.right_center() - vec2(46., 0.),
                        &time(t.duration),
                        12.,
                        MUTED,
                        43.,
                    );
                }
                continue;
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
            if page == Page::Online(Catalog::Wave) {
                self.start_wave(i);
            } else if page == Page::Queue {
                self.player.jump(i);
            } else {
                self.player.start(visible.into_iter().cloned().collect(), i);
                if page == Page::Spotify {
                    self.player.tail = self.sp.cursor.clone().map(spotify::Tail::new);
                }
            }
        }
    }
}
