use super::*;

impl Mora {
    pub(super) fn home_rail(&mut self, ui: &mut Ui, shelf: Shelf) {
        let c = palette(ui.ctx());
        let h = &self.shell.home;
        let service = matches!(h.channel, Channel::Spotify | Channel::Yandex);
        let (items, name, show_all): (&[Track], &str, bool) = match shelf {
            Shelf::Recent if h.channel == Channel::Spotify => {
                (&h.recent, crate::i18n::tr("Недавно слушали в Spotify", "Recently played on Spotify"), false)
            }
            Shelf::Liked if h.channel == Channel::Spotify => {
                (&h.liked, crate::i18n::tr("Сохранено в Spotify", "Saved to Spotify"), false)
            }
            Shelf::Top if h.channel == Channel::Spotify => (&h.top, crate::i18n::tr("Ваш топ Spotify", "Your Spotify top tracks"), false),
            Shelf::Recent => (
                &h.recent,
                if h.recent.first().is_some_and(|t| t.last_played > 0) {
                    crate::i18n::tr("Недавно слушали", "Recently played")
                } else {
                    crate::i18n::tr("Недавно добавленные", "Recently added")
                },
                true,
            ),
            Shelf::Album => (&h.albums, crate::i18n::tr("Альбомы", "Albums"), true),
            Shelf::Liked => (&h.liked, crate::i18n::tr("Любимое", "Favorites"), true),
            Shelf::Forgotten => (&h.forgotten, crate::i18n::tr("Давно не звучали", "Rediscover"), false),
            Shelf::Playlists => (&[], crate::i18n::tr("Плейлисты", "Playlists"), false),
            Shelf::Newest => (&h.newest, crate::i18n::tr("Свежие релизы в медиатеке", "New releases in your library"), false),
            Shelf::Top => (&h.top, crate::i18n::tr("Ваш чарт", "Your chart"), false),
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
            if show_all && !service {
                crate::i18n::tr("Показать все", "Show all")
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
                        (list.name.as_str(), crate::i18n::format_tr!("{} в плейлисте", "{} in playlist", list.count))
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
            if self.page != Page::Online(Catalog::Yandex) {
                self.switch_page(Page::Online(Catalog::Yandex));
            }
            self.open_yandex_card(card);
        }
    }

    pub(super) fn home_yandex_chart(&mut self, ui: &mut Ui) {
        let total = self.shell.home.ya_chart.len();
        if total == 0 {
            return;
        }
        let c = palette(ui.ctx());
        let expanded = self.shell.home.ya_chart_expanded;
        let link = if total <= 10 {
            ""
        } else if expanded {
            crate::i18n::tr("Свернуть", "Show less")
        } else {
            crate::i18n::tr("Показать все", "Show all")
        };
        ui.add_space(25.);
        if section(
            ui,
            crate::i18n::tr("Чарт Яндекс Музыки", "Yandex Music Chart"),
            link,
        ) {
            self.shell.home.ya_chart_expanded = !expanded;
        }
        ui.add_space(10.);
        let shown = if self.shell.home.ya_chart_expanded {
            total
        } else {
            total.min(10)
        };
        let width = ui.available_width();
        let cols = if width >= 680. { 2 } else { 1 };
        let gap = 12_f32;
        let col_w = (width - gap * (cols - 1) as f32) / cols as f32;
        let row_h = 56_f32;
        let rows_per_col = shown.div_ceil(cols);
        let bounds = row(ui, width, rows_per_col as f32 * row_h);
        let current_id = self.player.current().map(|t| t.id.clone());
        let paused = self.player.paused;
        let mut play = None;
        let mut action = None;
        for i in 0..shown {
            let col = i / rows_per_col;
            let r = i % rows_per_col;
            let p = bounds.min + vec2(col as f32 * (col_w + gap), r as f32 * row_h);
            let area = rect(p, col_w, row_h - 4.);
            let response = hit(ui, area, ("ya_chart", i), "");
            let hover = motion::toggle(
                ui.ctx(),
                response.id.with("hover"),
                response.hovered() || response.has_focus(),
                0.15,
            );
            let t = &self.shell.home.ya_chart[i];
            let active = current_id.as_deref() == Some(t.id.as_str());
            if active || hover > 0.01 {
                let bg = if active {
                    blend(c.card, c.accent, 0.14)
                } else {
                    c.card.gamma_multiply(hover * 0.75)
                };
                ui.painter().rect_filled(area, 10, bg);
            }
            motion::spotlight(ui, area, response.id, 10, self.shell.tint);

            let rank = (i + 1).to_string();
            let rank_color = if i < 3 || active { c.accent } else { c.muted };
            ui.painter().text(
                pos2(area.min.x + 18., area.center().y),
                Align2::CENTER_CENTER,
                rank,
                font(if i < 3 { "bold" } else { "medium" }, 13.),
                rank_color,
            );

            let cover_side = 42_f32;
            let cover_pos = pos2(area.min.x + 34., area.center().y - cover_side * 0.5);
            let cover_rect = rect(cover_pos, cover_side, cover_side);
            self.cover(ui, t, cover_pos, cover_side);
            if active || hover > 0.05 {
                ui.painter().rect_filled(
                    cover_rect,
                    8,
                    Color32::from_black_alpha(if active { 120 } else { (hover * 110.) as u8 }),
                );
                glyph(
                    ui,
                    cover_rect.center(),
                    if active && !paused {
                        icon::PAUSE
                    } else {
                        icon::PLAY
                    },
                    16.,
                    Color32::WHITE,
                );
            }

            let dur_text = (t.duration > 0.).then(|| time(t.duration));
            let dur_w = if dur_text.is_some() { 44. } else { 8. };
            let text_x = cover_rect.right() + 12.;
            let text_w = (area.right() - dur_w - text_x - 8.).max(40.);
            let title_pos = pos2(text_x, area.center().y - 9.);
            let artist_pos = pos2(text_x, area.center().y + 10.);
            medium(
                ui,
                title_pos,
                &t.title,
                13.5,
                if active { c.accent } else { c.primary },
                text_w,
            );
            if let Some(name) = motion::artist_links(ui, artist_pos, t, 12., c.text, text_w) {
                action = Some((t.clone(), controls::Action::NamedArtist(name)));
            }
            if let Some(dur) = dur_text {
                ui.painter().text(
                    pos2(area.right() - 12., area.center().y),
                    Align2::RIGHT_CENTER,
                    dur,
                    FontId::proportional(12.),
                    c.muted,
                );
            }
            response.context_menu(|ui| {
                if let Some(cmd) = controls::actions(ui, t, &self.player, None) {
                    action = Some((t.clone(), cmd));
                }
            });
            if response.clicked() {
                play = Some(i);
            }
        }
        if let Some((track, cmd)) = action {
            self.apply_action(track, cmd);
        } else if let Some(i) = play {
            self.player.start(self.shell.home.ya_chart.clone(), i);
        }
    }

    pub(super) fn home_youtube_feed(&mut self, ui: &mut Ui) {
        let Some(feed) = self.shell.home.yt_feed.clone() else {
            return;
        };
        let c = palette(ui.ctx());
        if !feed.chips.is_empty() {
            ui.add_space(22.);
            let mut toggled_mood: Option<Option<String>> = None;
            ui.horizontal_wrapped(|ui| {
                ui.spacing_mut().item_spacing = vec2(8., 8.);
                for chip in &feed.chips {
                    let active = self
                        .shell
                        .home
                        .yt_mood
                        .as_deref()
                        .is_some_and(|p| p == chip.params);
                    let font_id = font("medium", 13.);
                    let text_w = ui
                        .painter()
                        .layout_no_wrap(chip.title.clone(), font_id.clone(), c.primary)
                        .size()
                        .x;
                    let (rect_pill, resp) =
                        ui.allocate_exact_size(vec2(text_w + 26., 32.), Sense::click());
                    let resp = resp.on_hover_cursor(CursorIcon::PointingHand);
                    let hover = motion::hover(&resp);
                    let bg = if active {
                        c.accent
                    } else {
                        blend(c.card, c.tint(34), hover)
                    };
                    let fg = if active { c.on_accent } else { c.primary };
                    ui.painter().rect(
                        rect_pill,
                        16,
                        bg,
                        Stroke::new(1_f32, if active { c.accent } else { c.line }),
                        StrokeKind::Inside,
                    );
                    ui.painter().text(
                        rect_pill.center(),
                        Align2::CENTER_CENTER,
                        &chip.title,
                        font_id,
                        fg,
                    );
                    if resp.clicked() {
                        toggled_mood = Some(if active {
                            None
                        } else {
                            Some(chip.params.clone())
                        });
                    }
                }
            });
            if let Some(next_mood) = toggled_mood {
                self.shell.home.yt_mood = next_mood.clone();
                self.shell.home.yt_failed = false;
                let (tx, rx) = mpsc::channel();
                let task = tokio::spawn(async move {
                    let _ = tx.send(
                        crate::catalog::youtube::home::fetch(next_mood)
                            .await
                            .map_err(|e| e.to_string()),
                    );
                });
                self.shell.home.discovery_task = Some(providers::Task(task));
                self.shell.home.yt_pending = Some(rx);
            }
        }

        let side = ((ui.available_width() - 64.) / 5.).clamp(107., 224.);
        let mut clicked_playlist: Option<String> = None;
        for (si, shelf) in feed.shelves.iter().take(4).enumerate() {
            ui.add_space(25.);
            section(ui, &shelf.title, "");
            let len = shelf.cards.len();
            ScrollArea::horizontal()
                .id_salt(("yt_home_shelf", si, &shelf.title))
                .auto_shrink(false)
                .scroll_bar_visibility(scroll_area::ScrollBarVisibility::AlwaysHidden)
                .max_height(side + 90.)
                .show(ui, |ui| {
                    let bounds = row(ui, (side + 16.) * len as f32 - 16., side + 90.);
                    for (i, card) in shelf.cards.iter().enumerate() {
                        let p = bounds.min + vec2(i as f32 * (side + 16.), 18.);
                        let area = rect(p, side, side + 62.);
                        if !ui.is_rect_visible(area) {
                            continue;
                        }
                        let response = hit(ui, area, ("yt_home_card", si, i), "");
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
                        if let Some(uri) = &card.cover {
                            artwork(ui, uri, art);
                        }
                        motion::spotlight(ui, art, response.id, 12, self.shell.tint);
                        let heading = p + vec2(0., side + 31.);
                        let credit = p + vec2(0., side + 52.);
                        let color = blend(c.primary, c.soft, hover * 0.4);
                        medium(ui, heading, &card.title, 14., color, side);
                        label(ui, credit, &card.subtitle, 12., c.text, side);
                        if response.clicked() {
                            clicked_playlist = Some(card.playlist_id.clone());
                        }
                    }
                });
        }
        if let Some(playlist_id) = clicked_playlist {
            let (tx, rx) = mpsc::channel();
            tokio::spawn(async move {
                let _ = tx.send(
                    crate::catalog::youtube::home::open_playlist(playlist_id)
                        .await
                        .map_err(|e| e.to_string()),
                );
            });
            self.shell.home.yt_playlist_pending = Some(rx);
        }
    }
}
