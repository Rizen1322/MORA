use super::*;
mod backdrop;
mod collection;
mod controls;
mod dock;
mod home;
mod mix_export;
mod motion;
mod pages;
mod postcard;
mod preferences;
mod room;
mod shell;
pub(crate) mod theme;
#[cfg(windows)]
pub(crate) mod tray;
mod typefaces;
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
pub(crate) mod palette;
use palette::*;
mod appearance;

pub(crate) fn label(ui: &Ui, p: Pos2, text: &str, size: f32, color: Color32, width: f32) {
    line(ui, p, text, FontId::proportional(size), color, width);
}
fn control(ui: &mut Ui, r: Rect, key: impl std::hash::Hash, bg: Color32) -> Response {
    let colors = palette(ui.ctx());
    let response = ui
        .interact(r, ui.id().with(key), Sense::click())
        .on_hover_cursor(CursorIcon::PointingHand);
    ui.painter().rect_filled(r, 12, bg);
    if response.hovered() {
        ui.painter().rect_filled(r, 12, colors.tint(16));
    }
    response
}
pub(crate) fn glyph(ui: &Ui, p: Pos2, s: &str, size: f32, c: Color32) {
    ui.painter()
        .text(p, Align2::CENTER_CENTER, s, FontId::proportional(size), c);
}
pub(crate) fn rect(p: Pos2, w: f32, h: f32) -> Rect {
    Rect::from_min_size(p, vec2(w, h))
}
fn time(seconds: f32) -> String {
    let s = seconds as u32;
    format!("{}:{:02}", s / 60, s % 60)
}
fn visible_rows(
    ui: &mut Ui,
    w: f32,
    len: usize,
    h: f32,
) -> impl Iterator<Item = (usize, Rect)> + use<> {
    let pitch = h + ui.spacing().item_spacing.y;
    let height = if len == 0 {
        0.
    } else {
        pitch * (len - 1) as f32 + h
    };
    let top = if len == 0 {
        Pos2::ZERO
    } else {
        ui.allocate_space(vec2(w, height)).1.min
    };
    let clip = ui.clip_rect();
    let start = ((clip.top() - top.y) / pitch).floor() as usize;
    let end = ((clip.bottom() - top.y) / pitch).ceil() as usize;
    (start..end.min(len)).map(move |i| (i, rect(top + vec2(0., pitch * i as f32), w, h)))
}

impl Mora {
    fn cover(&self, ui: &Ui, t: &Track, p: Pos2, w: f32) {
        let r = rect(p, w, w);
        if !ui.is_rect_visible(r) || w <= 0. {
            return;
        }
        let radius = if w > 250. {
            palette(ui.ctx()).cover_radius as f32
        } else if w > 85. {
            12.
        } else if w < 55. {
            7.
        } else {
            10.
        };
        let seed = if t.album.is_empty() { &t.id } else { &t.album };
        collection::sleeve::Sleeve::new(r.center(), w, Color32::TRANSPARENT)
            .radius(radius)
            .artwork(ui, self.cover_uri(ui, t).as_deref(), seed, None);
    }

    fn cover_uri<'a>(&self, ui: &Ui, t: &'a Track) -> Option<std::borrow::Cow<'a, str>> {
        let src = t.cover.as_deref()?;
        if let Some(art) = src.strip_prefix("subsonic:") {
            let Some(secret) = &self.store.accounts.subsonic else {
                return None;
            };
            if catalog::subsonic::account_scope(&self.store.accounts)
                .is_none_or(|scope| !catalog::subsonic::on_server(&scope, art))
            {
                return None;
            }
            let url = format!("bytes://subsonic-{:x}", Id::new(src).value());
            let key = Id::new(&url);
            match ui.data(|d| d.get_temp::<bool>(key)) {
                Some(true) => return Some(url.into()),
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
            return Some(src.into());
        }
        None
    }
    pub(super) fn browser(&mut self, ui: &mut Ui) {
        self.reset_unavailable_search();
        if self.pending_track_route(ui) {
            return;
        }
        let w = ui.available_width().min(if self.page == Page::Spotify {
            1240.
        } else if self.page == Page::Online(Catalog::Yandex) {
            1096.
        } else {
            1048.
        });
        let top = ui.cursor().min + vec2(((ui.available_width() - w) * 0.5).round(), 0.);
        let bounds = rect(top, w, ui.available_height());
        ui.scope_builder(UiBuilder::new().max_rect(bounds), |ui| {
            ui.set_width(w);
            ui.spacing_mut().item_spacing.y = 0.;
            if self.page == Page::Spotify {
                self.spotify_page(ui);
            } else {
                self.search_page(ui);
            }
        });
    }

    fn provider_results(&mut self, ui: &mut Ui) {
        if self.page == Page::Spotify {
            return; // Scope changed this frame. The next frame mounts the Spotify page.
        }
        if let Page::Online(kind) = self.page {
            if !matches!(kind, Catalog::YouTube | Catalog::Music) {
                ui.add_space(16.);
                self.provider_controls(ui, kind);
            }
            if !self.status.is_empty() {
                ui.add_space(8.);
                ui.label(&self.status);
            }
        }
        if !self.online_playlists.is_empty() {
            self.provider_playlists(ui);
        } else {
            self.provider_tracks(ui);
        }
        if self.pending.is_none()
            && let Some(cursor) = &self.sc_next
            && ui.button(crate::i18n::tr("Показать ещё", "Show more")).clicked()
        {
            self.browse_soundcloud(soundcloud::View::More(cursor.clone()));
        }
    }
}
