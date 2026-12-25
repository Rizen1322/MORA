use super::*;

impl Mora {
    pub(super) fn home_rail(&mut self, ui: &mut Ui, shelf: Shelf) {
        let c = palette(ui.ctx());
        let h = &self.shell.home;
        let (items, name, show_all): (&[Track], &str, bool) = match shelf {
            Shelf::Recent => (
                &h.recent,
                if h.recent.first().is_some_and(|t| t.last_played > 0) {
                    "Недавно слушали"
                } else {
                    "Недавно добавленные"
                },
                true,
            ),
            Shelf::Album => (&h.albums, "Альбомы", true),
            Shelf::Liked => (&h.liked, "Любимое", true),
            Shelf::Forgotten => (&h.forgotten, "Давно не звучали", false),
            Shelf::Playlists => (&[], "Плейлисты", false),
            Shelf::Newest => (&h.newest, "Свежие релизы в медиатеке", false),
            Shelf::Top => (&h.top, "Ваш чарт", false),
            Shelf::YandexChart => (
                &h.ya_chart,
                crate::i18n::tr("Чарт Яндекс Музыки", "Yandex Music Chart"),
                false,
            ),
        };
        let playlists = shelf == Shelf::Playlists;
        let len = if playlists {
            self.shell.playlists.len()
        } else {
            items.len()
        };
        if len == 0 {
            return;
        }
        ui.add_space(25.);
        if section(
            ui,
            name,
            if show_all {
                "Показать все"
            } else {
                ""
            },
        ) {
            match shelf {
                Shelf::Album => self.open_tab(collection::Tab::Albums),
                Shelf::Liked => self.navigate(Page::Favorites),
                Shelf::Recent if items.first().is_some_and(|t| t.last_played > 0) => {
                    self.navigate(Page::Stats)
                }
                _ => self.navigate(Page::Library),
            }
            return;
        }
        let side = ((ui.available_width() - 64.) / 5.).clamp(107., 224.);
        let mut play = None;
        let mut action = None;
        ScrollArea::horizontal()
            .id_salt(name)
            .auto_shrink(false)
            .scroll_bar_visibility(scroll_area::ScrollBarVisibility::AlwaysHidden)
            .max_height(side + 90.)
            .show(ui, |ui| {
                let bounds = row(ui, (side + 16.) * len as f32 - 16., side + 90.);
                for i in 0..len {
                    let p = bounds.min + vec2(i as f32 * (side + 16.), 18.);
                    let area = rect(p, side, side + 62.);
                    if !ui.is_rect_visible(area) {
                        continue;
                    }
                    let response = hit(ui, area, (name, i), "");
                    let progress = motion::arrive(
                        ui.ctx(),
                        response.id.with("enter"),
                        i.min(4) as f32 * 0.036,
                        0.42,
                    );
                    let mut cell =
                        ui.new_child(UiBuilder::new().id_salt(response.id).max_rect(area));
                    let ui = &mut cell;
                    ui.multiply_opacity(progress);
                    let p = p + vec2(0., 10. * (1. - progress));
                    let art = rect(p, side, side);
                    let hover = motion::toggle(
                        ui.ctx(),
                        response.id.with("hover"),
                        response.hovered() || response.has_focus(),
                        0.18,
                    );
                    ui.painter().add(
                        Shadow {
                            offset: [0, 7],
                            blur: 15,
                            spread: 0,
                            color: Color32::from_black_alpha(38),
                        }
                        .as_shape(art, 12),
                    );
                    let (title, artist) = if playlists {
                        let list = &self.shell.playlists[i];
                        ui.painter()
                            .rect_filled(art, 12, blend(c.card, c.accent, 0.14));
                        glyph(ui, art.center(), icon::PLAYLIST, side * 0.31, c.soft);
                        if let Some(uri) = &list.cover {
                            artwork(ui, uri, art);
                        }
                        (list.name.as_str(), format!("{} в плейлисте", list.count))
                    } else {
                        let t = &items[i];
                        self.cover(ui, t, p, side);
                        response.context_menu(|ui| {
                            if let Some(cmd) = controls::actions(ui, t, &self.player, None) {
                                action = Some((t.clone(), cmd));
                            }
                        });
                        if shelf == Shelf::Album {
                            (t.album.as_str(), album_artist(t).into())
                        } else {
                            (t.title.as_str(), t.artist.clone())
                        }
                    };
                    motion::spotlight(ui, art, response.id, 12, self.shell.tint);
                    let heading = p + vec2(0., side + 31.);
                    let credit = p + vec2(0., side + 52.);
                    let color = blend(c.primary, c.soft, hover * 0.4);
                    if playlists {
                        medium(ui, heading, title, 14., color, side);
                        label(ui, credit, &artist, 12., c.text, side);
                    } else {
                        let t = &items[i];
                        if motion::text_link(ui, heading, title, font("medium", 14.), color, side) {
                            action = Some((t.clone(), controls::Action::Album));
                        }
                        let name = if shelf == Shelf::Album {
                            motion::text_link(
                                ui,
                                credit,
                                &artist,
                                FontId::proportional(12.),
                                c.text,
                                side,
                            )
                            .then_some(artist)
                        } else {
                            motion::artist_links(ui, credit, t, 12., c.text, side)
                        };
                        if let Some(name) = name {
                            action = Some((t.clone(), controls::Action::NamedArtist(name)));
                        }
                    }
                    if hover > 0. && !matches!(shelf, Shelf::Album | Shelf::Playlists) {
                        ui.multiply_opacity(hover);
                        play_circle(
                            ui,
                            art.max - vec2(28., 28.) + vec2(0., 8. * (1. - hover)),
                            19.,
                            false,
                            response.hovered(),
                        );
                    }
                    if response.clicked() {
                        play = Some(i);
                    }
                }
            });
        if let Some((track, cmd)) = action {
            self.apply_action(track, cmd);
        } else if let Some(i) = play {
            match shelf {
                Shelf::Album => {
                    let t = &items[i];
                    self.open_track_page(&t.clone());
                }
                Shelf::Playlists => {
                    self.select_list(lists::View::Playlist(self.shell.playlists[i].clone()))
                }
                _ => self.player.start(items.to_vec(), i),
            }
        }
    }

    pub(super) fn home_yandex_releases(&mut self, ui: &mut Ui) {
        let len = self.shell.home.ya_releases.len();
        if len == 0 {
            return;
        }
        let c = palette(ui.ctx());
        let name = crate::i18n::tr("Новые релизы", "New Releases");
        ui.add_space(25.);
        section(ui, name, "");
        let side = ((ui.available_width() - 64.) / 5.).clamp(107., 224.);
        let mut open = None;
        ScrollArea::horizontal()
            .id_salt(name)
            .auto_shrink(false)
            .scroll_bar_visibility(scroll_area::ScrollBarVisibility::AlwaysHidden)
            .max_height(side + 90.)
            .show(ui, |ui| {
                let bounds = row(ui, (side + 16.) * len as f32 - 16., side + 90.);
                for i in 0..len {
                    let p = bounds.min + vec2(i as f32 * (side + 16.), 18.);
                    let area = rect(p, side, side + 62.);
                    if !ui.is_rect_visible(area) {
                        continue;
                    }
                    let response = hit(ui, area, (name, i), "");
                    let progress = motion::arrive(
                        ui.ctx(),
                        response.id.with("enter"),
                        i.min(4) as f32 * 0.036,
                        0.42,
                    );
                    let mut cell =
                        ui.new_child(UiBuilder::new().id_salt(response.id).max_rect(area));
                    let ui = &mut cell;
                    ui.multiply_opacity(progress);
                    let p = p + vec2(0., 10. * (1. - progress));
                    let art = rect(p, side, side);
                    let hover = motion::toggle(
                        ui.ctx(),
                        response.id.with("hover"),
                        response.hovered() || response.has_focus(),
                        0.18,
                    );
                    ui.painter().add(
                        Shadow {
                            offset: [0, 7],
                            blur: 15,
                            spread: 0,
                            color: Color32::from_black_alpha(38),
                        }
                        .as_shape(art, 12),
                    );
                    ui.painter()
                        .rect_filled(art, 12, blend(c.card, c.accent, 0.14));
                    glyph(ui, art.center(), icon::VINYL_RECORD, side * 0.31, c.soft);
                    let card = &self.shell.home.ya_releases[i];
                    if let Some(uri) = &card.image {
                        artwork(ui, uri, art);
                    }
                    motion::spotlight(ui, art, response.id, 12, self.shell.tint);
                    let heading = p + vec2(0., side + 31.);
                    let credit = p + vec2(0., side + 52.);
                    let color = blend(c.primary, c.soft, hover * 0.4);
                    medium(ui, heading, &card.title, 14., color, side);
                    label(ui, credit, &card.caption, 12., c.text, side);
                    if response.clicked() {
                        open = Some(card.clone());
                    }
                }
            });
        if let Some(card) = open {
            self.open_yandex_card(card);
        }
    }
}
