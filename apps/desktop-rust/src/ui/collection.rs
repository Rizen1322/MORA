use super::*;
mod filter;
mod table;
mod toolbar;
pub(super) use filter::{Browser, Tab};
use filter::{Filters, Sort};
use std::collections::BTreeMap;

fn length(seconds: f32) -> String {
    let min = ((seconds / 60.).round() as u32).max(u32::from(seconds > 0.));
    if min < 60 {
        format!("{min} мин")
    } else {
        format!("{} ч {} мин", min / 60, min % 60)
    }
}
impl Mora {
    pub(super) fn open_tab(&mut self, tab: Tab) {
        self.select_list(lists::View::Library);
        self.shell.collection.tab = tab;
    }

    pub(super) fn open_album(&mut self, name: String, artist: String) {
        self.open_tab(Tab::Albums);
        self.shell.collection.group = Some((name, artist));
    }

    pub(super) fn collection_page(&mut self, ui: &mut Ui) {
        let w = ui.available_width();
        let favorites = self.page == Page::Favorites;
        let custom = self.lists.has_selection();
        ui.spacing_mut().item_spacing.y = 0.;
        if !custom && self.shell.collection.group.is_none() {
            self.library_hero(ui, favorites);
        }
        if !favorites {
            if self.collection_tabs(ui) {
                return;
            }
            ui.add_space(28.);
        }
        let tab = self.shell.collection.tab;
        if tab == Tab::Playlists || custom {
            ui.scope(|ui| {
                ui.spacing_mut().item_spacing.y = 5.;
                self.library_menu(ui);
            });
            ui.add_space(12.);
            if !self.lists.has_selection() {
                if tab == Tab::Playlists {
                    self.playlist_tiles(ui);
                }
                return;
            }
        }
        if matches!(tab, Tab::Artists | Tab::Albums | Tab::Genres | Tab::Folders) {
            if let Some((name, extra)) = self.shell.collection.group.clone() {
                let r = row(ui, w, 60.);
                if icon_button(
                    ui,
                    r.left_center() + vec2(16., 0.),
                    "Назад к списку",
                    icon::CARET_LEFT,
                    20.,
                    false,
                )
                .clicked()
                {
                    self.open_tab(tab);
                    return;
                }
                bold(
                    ui,
                    r.left_center() + vec2(45., 0.),
                    &name,
                    23.,
                    WHITE,
                    w - 42.,
                );
                if !extra.is_empty() {
                    label(
                        ui,
                        r.left_center() + vec2(45., 22.),
                        &extra,
                        12.,
                        TEXT,
                        w - 42.,
                    );
                }
                ui.add_space(15.);
            } else {
                self.group_tiles(ui);
                return;
            }
        }
        let action = self.collection_bar(ui, custom);
        if !favorites && !custom && tab == Tab::Tracks {
            self.analysis_bar(ui);
        }
        self.collection_filters(ui);
        self.collection_table(ui, favorites, custom, action);
    }

    fn library_hero(&self, ui: &mut Ui, fav: bool) {
        let width = ui.available_width();
        let size = (width * 0.06).clamp(32., 60.);
        let h = if fav { size * 3.25 } else { size * 5.1 };
        let hero = row(ui, width, h);
        let mut n = 0;
        let mut seconds = 0.;
        let mut art = None;
        for t in self.tracks.iter().filter(|t| {
            !self.shell.hidden.contains(&t.id) && if fav { t.reaction > 0 } else { t.collected() }
        }) {
            n += 1;
            seconds += t.duration;
            if art.is_none() && t.cover.is_some() {
                art = Some(t);
            }
        }
        let p = hero.min + vec2(0., size * 1.22);
        if fav {
            display(ui, p, "Любимое", size, SOFT, width);
            medium(
                ui,
                p + vec2(0., size * 0.93),
                &format!("{}    {}", home::count_text(n), length(seconds)),
                13.,
                MUTED,
                width,
            );
        } else {
            display(ui, p, "Ваша", size, WHITE, width);
            display(
                ui,
                p + vec2(0., size * 1.12),
                "медиатека.",
                size,
                SOFT,
                width,
            );
            medium(
                ui,
                p + vec2(0., size * 2.08),
                "Всё, что звучит по-вашему.",
                16.,
                TEXT,
                width,
            );
            medium(
                ui,
                p + vec2(0., size * 2.67),
                &format!("{}     {}", home::count_text(n), length(seconds)),
                12.5,
                MUTED,
                width,
            );
            if width > 530. && ui.is_rect_visible(hero) {
                let middle = hero.min + vec2(width * 0.764, h * 0.432);
                let side = (h * 0.56).min(170.);
                let vinyl = middle + vec2(side * 0.64, 0.);
                ui.painter()
                    .circle_filled(vinyl, side * 0.51, Color32::from_rgb(15, 27, 24));
                for i in 0..28 {
                    ui.painter().circle_stroke(
                        vinyl,
                        side * (0.1 + i as f32 * 0.015),
                        Stroke::new(1_f32, MINT.gamma_multiply(0.13)),
                    );
                }
                let uri = art
                    .and_then(|t| t.cover.as_deref())
                    .filter(|s| !s.starts_with("subsonic:"));
                sleeve(
                    ui,
                    middle + vec2(side * 0.18, -5.),
                    side,
                    0.035,
                    Color32::from_rgb(28, 44, 37),
                    None,
                );
                sleeve(
                    ui,
                    middle + vec2(side * 0.08, -3.),
                    side,
                    -0.052,
                    Color32::from_rgb(43, 66, 55),
                    None,
                );
                sleeve(ui, middle, side, -0.14, Color32::from_rgb(34, 68, 56), uri);
                if uri.is_none() {
                    symbol(ui, middle, icon::MUSIC_NOTES, side * 0.29, SOFT, true);
                }
            }
        }
    }

    fn collection_tabs(&mut self, ui: &mut Ui) -> bool {
        let w = ui.available_width();
        let mut next = None;
        let bar = row(ui, w, 60.);
        ui.painter()
            .hline(bar.x_range(), bar.bottom(), Stroke::new(1_f32, LINE));
        ui.scope_builder(UiBuilder::new().max_rect(bar), |ui| {
            ScrollArea::horizontal()
                .id_salt("library-tabs")
                .auto_shrink(false)
                .show(ui, |ui| {
                    ui.spacing_mut().item_spacing.x = if w >= 680. { 26. } else { 18. };
                    ui.horizontal(|ui| {
                        for (tab, name) in [
                            (Tab::Tracks, "Треки"),
                            (Tab::Albums, "Альбомы"),
                            (Tab::Artists, "Исполнители"),
                            (Tab::Genres, "Жанры"),
                            (Tab::Folders, "Папки"),
                            (Tab::Playlists, "Плейлисты"),
                            (Tab::Hidden, "Скрытые"),
                        ] {
                            let selected = tab == self.shell.collection.tab;
                            let size = if w < 680. { 13. } else { 14. };
                            let width = ui
                                .painter()
                                .layout_no_wrap(name.into(), font("bold", size), WHITE)
                                .size()
                                .x
                                .ceil();
                            let (r, resp) =
                                ui.allocate_exact_size(vec2(width, 60.), Sense::click());
                            bold(
                                ui,
                                r.left_center(),
                                name,
                                size,
                                if selected || resp.hovered() {
                                    WHITE
                                } else {
                                    MUTED
                                },
                                width + 2.,
                            );
                            if selected {
                                ui.painter().hline(
                                    r.x_range(),
                                    r.bottom() - 1.,
                                    Stroke::new(2_f32, SOFT),
                                );
                            }
                            if resp.on_hover_cursor(CursorIcon::PointingHand).clicked() {
                                next = Some(tab);
                            }
                        }
                    });
                });
        });
        if let Some(tab) = next {
            self.open_tab(tab);
            return true;
        }
        false
    }

    fn group_tiles(&mut self, ui: &mut Ui) {
        let w = ui.available_width();
        let tab = self.shell.collection.tab;
        let r = row(ui, w.min(420.), 46.);
        self.search_box(ui, r);
        ui.add_space(20.);
        let filter = self.filter.trim().to_lowercase();
        let mut groups = BTreeMap::new();
        for t in self
            .tracks
            .iter()
            .filter(|t| t.collected() && !self.shell.hidden.contains(&t.id))
        {
            let Some((a, b)) = tab.group(t) else { continue };
            if !filter.is_empty()
                && !a.to_lowercase().contains(&filter)
                && !b.to_lowercase().contains(&filter)
            {
                continue;
            }
            let entry = groups.entry((a, b)).or_insert((t, 0));
            entry.1 += 1;
        }
        let mut selected = None;
        let columns = (w / 186.).floor().max(2.) as usize;
        let side = ((w + 18.) / columns as f32 - 18.).floor();
        let r = row(ui, w, groups.len().div_ceil(columns) as f32 * (side + 78.));
        for (i, ((name, extra), (t, count))) in groups.into_iter().enumerate() {
            let p = r.min
                + vec2(
                    (i % columns) as f32 * (side + 18.),
                    (i / columns) as f32 * (side + 78.),
                );
            let bounds = rect(p, side, side + 57.);
            if !ui.is_rect_visible(bounds) {
                continue;
            }
            let resp = hit(ui, bounds, ("group", i), name);
            self.cover(ui, t, p, side);
            let title = if tab == Tab::Folders {
                std::path::Path::new(name)
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or(name)
            } else {
                name
            };
            bold(
                ui,
                p + vec2(0., side + 21.),
                title,
                14.,
                if resp.hovered() { SOFT } else { WHITE },
                side,
            );
            let sub = if extra.is_empty() {
                home::count_text(count)
            } else {
                extra.into()
            };
            label(ui, p + vec2(0., side + 42.), &sub, 12., TEXT, side);
            if resp.clicked() {
                selected = Some((name.to_owned(), extra.to_owned()));
            }
        }
        if let Some(group) = selected {
            self.shell.collection.group = Some(group);
            self.filter.clear();
        }
    }

    fn playlist_tiles(&mut self, ui: &mut Ui) {
        let w = ui.available_width();
        let mut pick = None;
        home::section(ui, "Плейлисты", "");
        ui.add_space(12.);
        if self.shell.playlists.is_empty() && ui.button("Создать плейлист").clicked()
        {
            self.lists.new_playlist(vec![]);
        }
        for item in &self.shell.playlists {
            let r = row(ui, w, 54.);
            let resp = hit(ui, r, ("playlist", &item.id), "");
            if resp.hovered() {
                ui.painter().rect_filled(r, 9, wash(10));
            }
            glyph(
                ui,
                r.left_center() + vec2(22., 0.),
                icon::PLAYLIST,
                22.,
                SOFT,
            );
            medium(
                ui,
                r.left_center() + vec2(52., 0.),
                &item.name,
                15.,
                WHITE,
                w - 111.,
            );
            glyph(
                ui,
                r.right_center() - vec2(18., 0.),
                icon::CARET_RIGHT,
                14.,
                MUTED,
            );
            if resp.clicked() {
                pick = Some(item.clone());
            }
        }
        if let Some(item) = pick {
            self.select_list(lists::View::Playlist(item));
        }
    }
}

// Rounded, tilted sleeve with the same central square crop as the track cards.
fn sleeve(ui: &Ui, center: Pos2, w: f32, angle: f32, color: Color32, uri: Option<&str>) {
    let texture = uri.and_then(|s| {
        match ui.ctx().try_load_texture(
            s,
            TextureOptions::LINEAR.with_mipmap_mode(Some(TextureFilter::Linear)),
            Default::default(),
        ) {
            Ok(load::TexturePoll::Ready { texture }) => Some(texture),
            _ => None,
        }
    });
    let uv_center = if texture.is_some() {
        pos2(0.5, 0.5)
    } else {
        epaint::WHITE_UV
    };
    let crop = texture.map_or(Vec2::ZERO, |t| Vec2::splat(t.size.min_elem()) / t.size);
    let mut mesh = Mesh::with_texture(texture.map_or(TextureId::default(), |t| t.id));
    let color = if texture.is_some() {
        Color32::WHITE
    } else {
        color
    };
    mesh.vertices.push(epaint::Vertex {
        pos: center,
        uv: uv_center,
        color,
    });
    let rotation = emath::Rot2::from_angle(angle);
    for corner in 0..4 {
        let dx = if corner == 0 || corner == 3 { 1. } else { -1. };
        let dy = if corner < 2 { 1. } else { -1. };
        for j in 0..=6 {
            let a = (corner as f32 + j as f32 / 6.) * std::f32::consts::FRAC_PI_2;
            let unit = vec2(dx, dy) * 0.42 + vec2(a.cos(), a.sin()) * 0.08;
            let pos = center + rotation * (unit * w);
            mesh.vertices.push(epaint::Vertex {
                pos,
                uv: uv_center + unit * crop,
                color,
            });
        }
    }
    for i in 1..=28 {
        mesh.add_triangle(0, i, i % 28 + 1);
    }
    ui.painter().add(Shape::mesh(mesh));
}
