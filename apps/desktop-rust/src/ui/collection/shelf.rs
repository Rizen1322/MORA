use super::*;
use lists::menu;
use sleeve::Sleeve;

impl Mora {
    pub(super) fn playlist_tiles(&mut self, ui: &mut Ui) {
        let colors = palette(ui.ctx());
        let w = ui.available_width();
        let opacity = ui.opacity();
        let enter = motion::arrive(ui.ctx(), Id::new("playlist-shelf"), 0., 0.65);
        ui.multiply_opacity(enter);
        let offset = vec2(0., 12. * (1. - enter));
        let header = row(ui, w, 75.).translate(offset);
        bold(
            ui,
            header.min + vec2(0., 14.),
            crate::i18n::tr("Собрано вами", "Made by you"),
            23.,
            colors.primary,
            w - 126.,
        );
        label(
            ui,
            header.min + vec2(0., 52.),
            crate::i18n::tr("Нажмите на булавку, чтобы закрепить плейлист на боковой панели.", "Click the pin to keep this playlist in the sidebar."),
            13.,
            colors.muted,
            w - 126.,
        );
        if solid_button(
            ui,
            rect(header.right_center() - vec2(126., 21.), 126., 42.),
            "new-playlist",
            icon::PLUS,
            crate::i18n::tr("Создать", "Create"),
            true,
            true,
        ) {
            self.lists.new_playlist(vec![]);
        }
        ui.add_space(34.);
        let columns = ((w + 28.) / 213.).floor().max(2.) as usize;
        let side = ((w + 28.) / columns as f32 - 28.).round();
        let height = (side + 69.).max(190.);
        let count = self.shell.playlists.len() + 2;
        let grid =
            row(ui, w, count.div_ceil(columns) as f32 * (height + 32.) - 12.).translate(offset);
        let mut pick = None;
        let mut pin = None;
        for i in 0..count {
            let p = grid.min
                + vec2(
                    (i % columns) as f32 * (side + 28.),
                    (i / columns) as f32 * (height + 32.),
                );
            let bounds = rect(p, side, height);
            if !ui.is_rect_visible(bounds) {
                continue;
            }
            let resp = hit(ui, bounds, ("playlist-card", i), "");
            if i == count - 1 {
                create_card(ui, bounds, &resp);
                if resp.clicked() {
                    self.lists.new_playlist(vec![]);
                }
                continue;
            }
            let item = i.checked_sub(1).map(|j| &self.shell.playlists[j]);
            let (name, tracks, cover) = if let Some(item) = item {
                (item.name.as_str(), item.count, item.cover.as_deref())
            } else {
                (
                    crate::i18n::tr("Любимое", "Favorites"),
                    self.tracks
                        .iter()
                        .filter(|t| t.reaction > 0 && !self.shell.hidden.contains(&t.id))
                        .count(),
                    None,
                )
            };
            let lift = motion::bounce(ui.ctx(), resp.id.with("art"), resp.hovered(), 0.6);
            let center = p + Vec2::splat(side / 2.);
            Sleeve::new(
                center + vec2(4., 5. - 2. * lift),
                side - 4.,
                blend(rgb(0x202020), colors.accent, 0.22),
            )
            .radius(18.)
            .rotate(4. + lift * 4.)
            .paint(ui, None);
            let art = center - vec2(0., 5. * lift);
            if item.is_none() {
                sleeve::heart_card(ui, art, side, lift);
            } else {
                Sleeve::new(art, side, rgb(0x416849))
                    .radius(18.)
                    .gradient(rgb(0x132e20))
                    .rotate(-2. * lift)
                    .paint(ui, cover);
                if cover.is_none() {
                    symbol(ui, art, icon::MUSIC_NOTES, side * 0.42, rgb(0xb1d8bd), true);
                }
            }
            let arrow = p + Vec2::splat(side - 30.);
            ui.painter().rect_filled(
                Rect::from_center_size(arrow, Vec2::splat(36.)),
                12,
                colors.soft,
            );
            glyph(ui, arrow, icon::ARROW_UP_RIGHT, 22., colors.on_accent);
            medium(
                ui,
                p + vec2(0., side + 28.),
                name,
                16.,
                colors.primary,
                side - if item.is_some() { 38. } else { 0. },
            );
            label(
                ui,
                p + vec2(0., side + 58.),
                &home::count_text(tracks),
                12.,
                colors.muted,
                side - 38.,
            );
            if let Some(item) = item {
                let pinned = self.shell.pinned_playlists.contains(&item.id);
                let center = bounds.right_bottom() - vec2(18., 28.);
                let button = hit(
                    ui,
                    Rect::from_center_size(center, Vec2::splat(36.)),
                    ("pin", &item.id),
                    if pinned {
                        crate::i18n::tr("Открепить от боковой панели", "Unpin from sidebar")
                    } else {
                        crate::i18n::tr("Закрепить на боковой панели", "Pin to sidebar")
                    },
                );
                let color = if pinned {
                    colors.accent
                } else {
                    blend(colors.muted, colors.primary, motion::hover(&button))
                };
                symbol(
                    ui,
                    center,
                    icon::PUSH_PIN,
                    18. * (1. - 0.08 * motion::press(&button)),
                    color,
                    pinned,
                );
                if button.clicked() {
                    pin = Some(item.id.clone());
                }
                resp.context_menu(|ui| {
                    menu::show::<()>(ui, &item.id, 270., |m| {
                        if m.page() == menu::Section::Main {
                            if m.item(icon::ARROW_UP_RIGHT, crate::i18n::tr("Открыть плейлист", "Open playlist")) {
                                pick = Some(i);
                                return Some(());
                            }
                            if m.item(icon::PUSH_PIN, if pinned { crate::i18n::tr("Открепить", "Unpin") } else { crate::i18n::tr("Закрепить", "Pin") }) {
                                pin = Some(item.id.clone());
                                return Some(());
                            }
                            m.section(icon::WAVEFORM, "AutoMix", menu::Section::Mix);
                        } else {
                            m.section(icon::ARROW_LEFT, crate::i18n::tr("Назад", "Back"), menu::Section::Main);
                            let active = self.scan.preparing(&item.id);
                            if m.item(icon::WAVEFORM, if active { crate::i18n::tr("Отменить подготовку", "Cancel preparation") } else { crate::i18n::tr("Подготовить плейлист", "Prepare playlist") }) {
                                if active {
                                    self.scan.cancel_playlist(&item.id);
                                } else {
                                    match self.store.playlist_tracks(item, &self.tracks) {
                                        Ok(tracks) if tracks.iter().any(audio::Scan::eligible) => {
                                            let all = tracks.iter().filter(|t| audio::Scan::eligible(t)).all(|t| t.features.is_some());
                                            self.scan.prepare_playlist(&item.id, &tracks, all);
                                        }
                                        Ok(_) => self.player.error = crate::i18n::tr("Для анализа нужны доступные на устройстве треки с поддержкой AutoMix.", "Analysis requires tracks available on this device that support AutoMix.").into(),
                                        Err(e) => self.player.error = e.to_string(),
                                    }
                                }
                                return Some(());
                            }
                        }
                        None
                    });
                });
            }
            if resp.clicked() {
                pick = Some(i);
            }
        }
        if self.shell.playlists.is_empty() {
            let note = row(ui, w, 42.).translate(offset);
            glyph(
                ui,
                note.left_center() + vec2(9., 0.),
                icon::STACK,
                17.,
                colors.muted,
            );
            label(
                ui,
                note.left_center() + vec2(26., 0.),
                crate::i18n::tr("Добавляйте музыку в плейлист через меню трека.", "Add music to this playlist from the track menu."),
                12.,
                colors.muted,
                w - 26.,
            );
        }
        ui.set_opacity(opacity);
        if let Some(id) = pin {
            let pins = &mut self.shell.pinned_playlists;
            if let Some(i) = pins.iter().position(|p| *p == id) {
                pins.remove(i);
            } else {
                pins.push(id);
            }
            self.save_settings();
        } else if let Some(i) = pick {
            if i == 0 {
                self.navigate(Page::Favorites);
            } else {
                self.select_list(lists::View::Playlist(self.shell.playlists[i - 1].clone()));
            }
        }
    }
}

fn create_card(ui: &Ui, bounds: Rect, resp: &Response) {
    let colors = palette(ui.ctx());
    let lift = motion::bounce(ui.ctx(), resp.id.with("lift"), resp.hovered(), 0.4);
    let bounds = bounds.translate(vec2(0., -3. * lift));
    let center = bounds.center();
    let hover = motion::hover(resp);
    ui.painter()
        .rect_filled(bounds, 18, colors.tint((3. + hover * 5.) as u8));
    let mut outline = Vec::new();
    epaint::tessellator::path::rounded_rectangle(
        &mut outline,
        bounds,
        CornerRadius::same(18).into(),
    );
    outline.push(outline[0]);
    ui.painter().extend(Shape::dashed_line(
        &outline,
        Stroke::new(1_f32, colors.tint(41)),
        4.,
        3.,
    ));
    let plus = center - vec2(0., 32.);
    ui.painter()
        .circle_stroke(plus, 27., Stroke::new(1_f32, colors.tint(41)));
    glyph(ui, plus, icon::PLUS, 28., colors.soft);
    ui.painter().text(
        center + vec2(0., 18.),
        Align2::CENTER_CENTER,
        crate::i18n::tr("Новый плейлист", "New playlist"),
        font("medium", 15.),
        colors.text,
    );
    ui.painter().text(
        center + vec2(0., 48.),
        Align2::CENTER_CENTER,
        crate::i18n::tr("Создать плейлист", "Create playlist"),
        FontId::proportional(12.),
        colors.muted,
    );
}
