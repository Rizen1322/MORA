use super::*;
mod filter;
mod playlist;
mod suggestions;
mod shelf;
pub(super) mod sleeve;
mod table;
mod toolbar;
pub(super) use filter::{Browser, Tab};
use filter::{Filters, Sort};
use std::collections::BTreeMap;

fn length(seconds: f32) -> String {
    let min = ((seconds / 60.).round() as u32).max(u32::from(seconds > 0.));
    let min_unit = crate::i18n::tr("мин", "min");
    let hr_unit = crate::i18n::tr("ч", "hr");
    if min < 60 {
        format!("{min} {min_unit}")
    } else {
        format!("{} {hr_unit} {} {min_unit}", min / 60, min % 60)
    }
}
impl Mora {
    pub(super) fn open_tab(&mut self, tab: Tab) {
        if self.page == Page::Library
            && !self.lists.has_selection()
            && (self.shell.collection.tab != tab || self.shell.collection.group.is_some())
        {
            self.remember_page();
        }
        self.select_list(lists::View::Library);
        self.shell.collection.tab = tab;
    }

    pub(super) fn open_album(&mut self, name: String, artist: String) {
        self.open_tab(Tab::Albums);
        self.shell.collection.group = Some((name, artist));
    }

    pub(super) fn collection_page(&mut self, ui: &mut Ui) {
        if matches!(self.lists.view, lists::View::Playlist(_)) {
            ui.spacing_mut().item_spacing.y = 0.;
            return self.playlist_page(ui);
        }
        if matches!(self.lists.view, lists::View::History) {
            return self.history_page(ui);
        }
        if matches!(self.lists.view, lists::View::Offline) {
            if self.downloads_header(ui) {
                let action = self.collection_bar(ui, true);
                self.collection_filters(ui);
                self.collection_table(ui, false, true, action);
            }
            return;
        }
        let colors = palette(ui.ctx());
        let w = ui.available_width();
        let favorites = self.page == Page::Favorites;
        let custom = self.lists.has_selection();
        ui.spacing_mut().item_spacing.y = 0.;
        if favorites {
            self.favorites(ui);
            return;
        }
        if self.shell.focus_search && !custom && self.shell.collection.tab == Tab::Playlists {
            self.open_tab(Tab::Tracks);
        }
        if !custom && self.shell.collection.group.is_none() {
            self.library_hero(ui);
        }
        if self.collection_tabs(ui) {
            return;
        }
        ui.add_space(28.);
        let tab = self.shell.collection.tab;
        if tab == Tab::Playlists || custom {
            if !custom {
                self.playlist_tiles(ui);
                ui.add_space(36.);
            }
            ui.scope(|ui| {
                ui.spacing_mut().item_spacing.y = 5.;
                self.library_menu(ui);
            });
            ui.add_space(12.);
            if !custom || !self.lists.has_selection() {
                return;
            }
        }
        if !custom && tab != Tab::Hidden && !self.tracks.iter().any(Track::collected) {
            self.empty_collection(ui);
            return;
        }
        if matches!(tab, Tab::Artists | Tab::Albums | Tab::Genres | Tab::Folders) {
            if let Some((name, extra)) = self.shell.collection.group.clone() {
                let r = row(ui, w, 60.);
                if icon_button(
                    ui,
                    r.left_center() + vec2(16., 0.),
                    crate::i18n::tr("Назад к списку", "Back to list"),
                    icon::CARET_LEFT,
                    20.,
                    false,
                )
                .clicked()
                {
                    self.leave_group(tab);
                    return;
                }
                bold(
                    ui,
                    r.left_center() + vec2(45., 0.),
                    &name,
                    23.,
                    colors.primary,
                    w - 42.,
                );
                if !extra.is_empty() {
                    label(
                        ui,
                        r.left_center() + vec2(45., 22.),
                        &extra,
                        12.,
                        colors.text,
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
        if !custom && tab == Tab::Tracks {
            self.analysis_bar(ui);
            self.repair_bar(ui);
        }
        self.collection_filters(ui);
        self.collection_table(ui, false, custom, action);
    }

    fn library_hero(&self, ui: &mut Ui) {
        let colors = palette(ui.ctx());
        let width = ui.available_width();
        let size = (width * 0.06).clamp(32., 60.);
        let h = if width < 600. { 244. } else { 306. };
        let enter = motion::arrive(ui.ctx(), Id::new("collection-masthead"), 0., 0.65);
        let opacity = ui.opacity();
        ui.multiply_opacity(enter);
        let hero = row(ui, width, h).translate(vec2(0., 12. * (1. - enter)));
        let mut n = 0;
        let mut liked = 0;
        let mut seconds = 0.;
        let mut art = None;
        for t in self.tracks.iter().filter(|t| t.collected()) {
            n += 1;
            liked += usize::from(t.reaction > 0);
            seconds += t.duration;
            if art.is_none() && t.cover.is_some() {
                art = Some(t);
            }
        }
        let p = hero.min + vec2(0., h / 2. - size * 1.32);
        display(
            ui,
            p,
            crate::i18n::tr("Ваша", "Your"),
            size,
            colors.primary,
            width,
        );
        display(
            ui,
            p + vec2(0., size * 1.12),
            crate::i18n::tr("коллекция.", "collection."),
            size,
            colors.soft,
            width,
        );
        label(
            ui,
            p + vec2(0., size * 2.08),
            crate::i18n::tr("Любимое и ваши плейлисты", "Favorites and your playlists"),
            16.,
            colors.text,
            width,
        );
        let stats = if self.shell.collection.tab == Tab::Playlists {
            format!(
                "{} · {}     {} · {liked}",
                crate::i18n::tr("Плейлисты", "Playlists"),
                self.shell.playlists.len(),
                crate::i18n::tr("Любимое", "Favorites"),
            )
        } else {
            format!("{}     {}", home::count_text(n), length(seconds))
        };
        label(
            ui,
            p + vec2(0., size * 2.67),
            &stats,
            12.5,
            colors.muted,
            width,
        );
        if width > 430. && ui.is_rect_visible(hero) {
            let uri = art
                .and_then(|t| t.cover.as_deref())
                .filter(|s| !s.starts_with("subsonic:"));
            sleeve::scene(ui, hero, uri, false);
        }
        ui.set_opacity(opacity);
    }

    fn favorites(&mut self, ui: &mut Ui) {
        let colors = palette(ui.ctx());
        let w = ui.available_width();
        let opacity = ui.opacity();
        let enter = motion::arrive(ui.ctx(), Id::new("favorites-hero"), 0., 0.65);
        ui.multiply_opacity(enter);
        let small = w < 810.;
        let hero =
            row(ui, w, if small { 294. } else { 341. }).translate(vec2(0., 12. * (1. - enter)));
        let mut count = 0;
        let mut seconds = 0.;
        let mut dislikes = 0;
        for t in self
            .tracks
            .iter()
            .filter(|t| !self.shell.hidden.contains(&t.id))
        {
            if t.reaction > 0 {
                count += 1;
                seconds += t.duration;
            } else if t.reaction < 0 {
                dislikes += 1;
            }
        }
        let offset = if w <= 450. {
            0.
        } else if small {
            228.
        } else {
            296.
        };
        if offset > 0. && ui.is_rect_visible(hero) {
            sleeve::scene(ui, hero, None, true);
        }
        let p = hero.min + vec2(offset, if small { 37. } else { 48. });
        let width = w - offset;
        medium(
            ui,
            p,
            crate::i18n::tr("К О Л Л Е К Ц И Я", "C O L L E C T I O N"),
            10.,
            colors.muted,
            width,
        );
        playlist::heading(
            ui,
            p + vec2(0., if small { 44. } else { 54. }),
            crate::i18n::tr("Любимое", "Favorites"),
            (ui.ctx().screen_rect().width() * 0.046)
                .clamp(30., 64.)
                .min(width / 5.9),
            colors.soft,
            width,
        );
        label(
            ui,
            p + vec2(0., if small { 96. } else { 122. }),
            crate::i18n::tr(
                "То, что хочется слушать снова.",
                "What you want to hear again.",
            ),
            14.,
            colors.text,
            width,
        );
        label(
            ui,
            p + vec2(0., if small { 132. } else { 158. }),
            &format!("{} · {}", home::count_text(count), length(seconds)),
            13.,
            colors.text,
            width,
        );
        let mut action = None;
        let enabled = count > 0;
        let hero_opacity = ui.opacity();
        if !enabled {
            ui.multiply_opacity(0.42);
        }
        for (i, glyph, desc) in [
            (0, icon::PLAY, crate::i18n::tr("Слушать", "Play")),
            (1, icon::SHUFFLE, crate::i18n::tr("Вперемешку", "Shuffle")),
        ]
        {
            let p = hero.left_bottom() + vec2(26. + 60. * i as f32, -46.);
            let area = Rect::from_center_size(p, Vec2::splat(52.));
            let button = enabled.then(|| hit(ui, area, ("liked-play", i), desc));
            let scale = 1.
                + button
                    .as_ref()
                    .map_or(0., |r| 0.06 * motion::hover(r) - 0.08 * motion::press(r));
            if i == 0 {
                accent_fill(
                    ui,
                    Rect::from_center_size(p, area.size() * scale),
                    17,
                    button.as_ref().map_or(0., motion::hover),
                );
                let old = ui.opacity();
                ui.set_opacity(hero_opacity);
                symbol(
                    ui,
                    p + vec2(1., 0.),
                    glyph,
                    28. * scale,
                    colors.on_accent,
                    true,
                );
                ui.set_opacity(old);
            } else {
                symbol(ui, p, glyph, 26. * scale, colors.text, false);
            }
            if button.is_some_and(|r| r.clicked()) {
                action = Some(i == 1);
            }
        }
        ui.set_opacity(hero_opacity);
        ui.painter().hline(
            hero.x_range(),
            hero.bottom(),
            Stroke::new(1_f32, colors.line),
        );
        ui.set_opacity(opacity);
        ui.add_space(22.);
        if enabled {
            self.collection_bar(ui, false);
            ui.add_space(12.);
            self.collection_table(ui, true, false, action);
        } else {
            let message = row(ui, w, 68.);
            label(
                ui,
                message.left_center() + vec2(12., 0.),
                crate::i18n::tr("Отмечайте треки сердцем — здесь будет ваша личная коллекция.", "Tap the heart on a track to add it to your personal collection."),
                14.,
                colors.text,
                w - 24.,
            );
        }
        if dislikes > 0 {
            let button = row(ui, 198., 36.);
            if solid_button(
                ui,
                button,
                "disliked",
                icon::THUMBS_DOWN,
                &crate::i18n::format_tr!("Не нравится · {dislikes}", "Dislikes · {dislikes}"),
                false,
                true,
            ) {
                self.select_list(lists::View::Dislikes);
            }
        }
    }

    fn collection_tabs(&mut self, ui: &mut Ui) -> bool {
        let colors = palette(ui.ctx());
        let w = ui.available_width();
        let mut next = None;
        let bar = row(ui, w, 60.);
        ui.painter()
            .hline(bar.x_range(), bar.bottom(), Stroke::new(1_f32, colors.line));
        ui.scope_builder(UiBuilder::new().max_rect(bar), |ui| {
            ScrollArea::horizontal()
                .id_salt("library-tabs")
                .auto_shrink(false)
                .show(ui, |ui| {
                    ui.spacing_mut().item_spacing.x = if w >= 680. { 26. } else { 18. };
                    ui.horizontal(|ui| {
                        for (tab, name) in [
                            (Tab::Playlists, crate::i18n::tr("Плейлисты", "Playlists")),
                            (Tab::Tracks, crate::i18n::tr("Сохранённые", "Saved")),
                            (Tab::Albums, crate::i18n::tr("Альбомы", "Albums")),
                            (Tab::Artists, crate::i18n::tr("Исполнители", "Artists")),
                            (Tab::Genres, crate::i18n::tr("Жанры", "Genres")),
                            (Tab::Folders, crate::i18n::tr("Папки", "Folders")),
                            (Tab::Hidden, crate::i18n::tr("Скрытые", "Hidden")),
                        ] {
                            let selected = tab == self.shell.collection.tab;
                            let size = if w < 680. { 13. } else { 14. };
                            let width = ui
                                .painter()
                                .layout_no_wrap(name.into(), font("medium", size), colors.primary)
                                .size()
                                .x
                                .ceil();
                            let (r, resp) =
                                ui.allocate_exact_size(vec2(width, 60.), Sense::click());
                            let selected_amount = motion::toggle(
                                ui.ctx(),
                                Id::new(("collection-tab", tab)),
                                selected,
                                0.2,
                            );
                            medium(
                                ui,
                                r.left_center(),
                                name,
                                size,
                                blend(
                                    colors.muted,
                                    colors.primary,
                                    selected_amount.max(motion::hover(&resp)),
                                ),
                                width + 2.,
                            );
                            if selected {
                                let origin = ui.min_rect().left();
                                let x = origin
                                    + motion::slide(
                                        ui.ctx(),
                                        Id::new("tab-left"),
                                        r.left() - origin,
                                        0.22,
                                    );
                                let size =
                                    motion::slide(ui.ctx(), Id::new("tab-width"), width, 0.22);
                                ui.painter().hline(
                                    x..=x + size,
                                    r.bottom() - 1.,
                                    Stroke::new(2_f32, colors.soft),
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

    fn empty_collection(&mut self, ui: &mut Ui) {
        let colors = palette(ui.ctx());
        let w = ui.available_width();
        let r = row(ui, w, 244.);
        surface_card(ui, r);
        let pad = if w > 550. { 44. } else { 18. };
        let width = w - pad * 2.;
        let p = r.min + vec2(pad, 62.);
        display(
            ui,
            p,
            crate::i18n::tr("Нет сохранённых треков", "No saved tracks"),
            (width / 17.).clamp(17., 44.),
            colors.primary,
            width,
        );
        label(
            ui,
            p + vec2(0., 49.),
            crate::i18n::tr(
                "Перетащите сюда файлы или папку, либо выберите их кнопками ниже.",
                "Drag and drop files or a folder here, or choose them below.",
            ),
            14.,
            colors.text,
            width,
        );
        let files = rect(p + vec2(0., 86.), width.min(176.), 42.);
        if solid_button(
            ui,
            files,
            "import-files",
            icon::UPLOAD_SIMPLE,
            crate::i18n::tr("Выбрать файлы", "Choose files"),
            true,
            true,
        ) {
            self.choose_music(ui.ctx(), false);
        }
        let folder = if width >= 331. {
            files.right_top() + vec2(10., 0.)
        } else {
            files.min + vec2(0., 48.)
        };
        if solid_button(
            ui,
            rect(folder, 144., 42.),
            "import-folder",
            icon::FOLDER_OPEN,
            crate::i18n::tr("Папка на диске", "Folder on disk"),
            false,
            true,
        ) {
            self.choose_music(ui.ctx(), true);
        }
    }

    fn group_tiles(&mut self, ui: &mut Ui) {
        let colors = palette(ui.ctx());
        let w = ui.available_width();
        let tab = self.shell.collection.tab;
        if self.shell.focus_search
            || !self.filter.is_empty()
            || ui.memory(|m| m.has_focus(ui.id().with("library-search")))
        {
            let r = row(ui, w.min(420.), 46.);
            self.search_box(ui, r);
            ui.add_space(20.);
        }
        let filter = self.filter.trim().to_lowercase();
        let mut groups = BTreeMap::new();
        for t in self
            .tracks
            .iter()
            .filter(|t| t.collected() && !self.shell.hidden.contains(&t.id))
        {
            for (a, b) in tab.groups(t) {
                if !filter.is_empty()
                    && !a.to_lowercase().contains(&filter)
                    && !b.to_lowercase().contains(&filter)
                {
                    continue;
                }
                let entry = groups.entry((a, b)).or_insert((t, 0));
                if entry.0.cover.is_none() && t.cover.is_some() {
                    entry.0 = t;
                }
                entry.1 += 1;
            }
        }
        if groups.is_empty() {
            let message = if tab == Tab::Folders {
                crate::i18n::tr(
                    "Здесь появятся папки с локальными треками.",
                    "Folders with local tracks will appear here.",
                )
            } else if tab == Tab::Albums {
                crate::i18n::tr(
                    "У треков нет сведений об альбомах.",
                    "Tracks have no album metadata.",
                )
            } else {
                crate::i18n::tr("По этому запросу треков нет", "No tracks match this query")
            };
            let r = row(ui, w, 64.);
            let text = ui.painter().layout(
                message.to_owned(),
                FontId::proportional(14.),
                colors.text,
                w.min(267.),
            );
            ui.painter()
                .galley(r.min + vec2(0., 14.), text, colors.text);
            return;
        }
        let mut selected = None;
        let facet = matches!(tab, Tab::Genres | Tab::Folders);
        let (min_width, gap) = if facet { (220., 10.) } else { (176., 20.) };
        let columns = ((w + gap) / (min_width + gap)).floor().max(1.) as usize;
        let side = ((w + gap) / columns as f32 - gap).floor();
        let height = if facet { 84. } else { side + 96. };
        let r = row(ui, w, groups.len().div_ceil(columns) as f32 * height);
        for (i, ((name, extra), (t, count))) in groups.into_iter().enumerate() {
            let p = r.min
                + vec2(
                    (i % columns) as f32 * (side + gap),
                    (i / columns) as f32 * height,
                );
            let bounds = rect(p, side, height - if facet { 10. } else { 21. });
            if !ui.is_rect_visible(bounds) {
                continue;
            }
            let resp = hit(ui, bounds, ("group", i), name);
            if resp.clicked() {
                selected = Some((name.to_owned(), extra.to_owned()));
            }
            if facet {
                ui.painter().rect(
                    bounds,
                    14,
                    blend(colors.card, colors.control, motion::hover(&resp)),
                    Stroke::new(1_f32, colors.line),
                    StrokeKind::Inside,
                );
                self.cover(ui, t, p + vec2(13., 13.), 48.);
                let title = if tab == Tab::Folders {
                    name.rsplit(['/', '\\']).next().unwrap_or(name)
                } else {
                    name
                };
                bold(
                    ui,
                    p + vec2(73., 27.),
                    title,
                    14.,
                    colors.primary,
                    side - 86.,
                );
                label(
                    ui,
                    p + vec2(73., 48.),
                    &home::count_text(count),
                    12.,
                    colors.text,
                    side - 86.,
                );
                continue;
            }
            let lift = motion::bounce(ui.ctx(), resp.id.with("cover"), resp.hovered(), 0.55);
            let art = p - vec2(0., 5. * lift);
            if lift > 0.01 {
                ui.painter().add(
                    Shadow {
                        color: Color32::from_black_alpha((100. * lift).round() as u8),
                        offset: [(8. * lift) as i8, (12. + 6. * lift) as i8],
                        blur: 23,
                        spread: 0,
                    }
                    .as_shape(rect(art, side, side).shrink(16.), 16),
                );
            }
            if let Some(uri) = t.cover.as_deref().filter(|s| !s.starts_with("subsonic:")) {
                sleeve::Sleeve::new(art + Vec2::splat(side / 2.), side, colors.card)
                    .tilt(-5. * lift, 0.)
                    .paint(ui, Some(uri));
            } else {
                self.cover(ui, t, art, side);
            }
            let title_color = blend(colors.primary, colors.soft, motion::hover(&resp));
            if tab == Tab::Artists {
                ui.painter().with_clip_rect(bounds).text(
                    p + vec2(side / 2., side + 35.),
                    Align2::CENTER_CENTER,
                    name,
                    font("medium", 14.),
                    title_color,
                );
                ui.painter().text(
                    p + vec2(side / 2., side + 59.),
                    Align2::CENTER_CENTER,
                    home::count_text(count),
                    FontId::proportional(12.),
                    colors.text,
                );
            } else {
                medium(ui, p + vec2(0., side + 35.), name, 14., title_color, side);
                let sub = t
                    .year
                    .map_or_else(|| extra.to_string(), |year| format!("{year} · {extra}"));
                label(ui, p + vec2(0., side + 59.), &sub, 12., colors.text, side);
            }
        }
        if let Some(group) = selected {
            self.remember_page();
            self.shell.collection.group = Some(group);
            self.filter.clear();
        }
    }
}
