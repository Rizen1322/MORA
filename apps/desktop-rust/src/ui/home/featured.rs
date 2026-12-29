use super::*;

impl Mora {
    fn wave_card(&mut self, ui: &mut Ui, r: Rect) {
        let colors = palette(ui.ctx());
        let active = self.selected_wave().is_some();
        let playing = active && !self.player.paused;
        let resp = hit(ui, r, "wave-card", crate::i18n::tr("Моя волна", "My Wave"));
        card(ui, r, false);
        motion::spotlight(ui, r, resp.id, 10, self.shell.tint);
        bold(
            ui,
            r.min + vec2(13., 23.),
            crate::i18n::tr("Моя волна", "My Wave"),
            16.,
            colors.primary,
            r.width() - 53.,
        );
        glyph(
            ui,
            r.right_top() + vec2(-23., 22.),
            icon::RADIO,
            18.,
            colors.text,
        );
        let title = channel_name(self.choice.channel);
        label(
            ui,
            r.min + vec2(13., 45.),
            title,
            12.,
            colors.text,
            r.width() - 24.,
        );
        let p = r.min + vec2(29., 79.);
        let play = hit(
            ui,
            Rect::from_center_size(p, Vec2::splat(35.)),
            "wave-toggle",
            if playing {
                crate::i18n::tr("Пауза", "Pause")
            } else {
                crate::i18n::tr("Слушать волну", "Play My Wave")
            },
        );
        play_circle(ui, p, 16., playing, play.hovered());
        let config = icon_button(
            ui,
            p + vec2(40., 0.),
            crate::i18n::tr("Настроить волну", "Tune My Wave"),
            icon::SLIDERS_HORIZONTAL,
            16.,
            false,
        );
        if resp.clicked() || config.clicked() {
            self.navigate(Page::Online(Catalog::Wave));
        }
        if play.clicked() {
            if active {
                self.player.toggle();
            } else if self.choice.channel == Channel::Own && !self.shell.home.mix.is_empty() {
                self.player.start(self.shell.home.mix.clone(), 0);
                self.player.radio = Some(Session::new(self.choice.clone()));
            } else {
                if self.choice.channel == Channel::Spotify {
                    // Start from the ranked Home shelf without another round
                    // trip. Ignore stale shelves left by a source change.
                    let home = &self.shell.home;
                    if home.channel == Channel::Spotify
                        && !home.mix.is_empty()
                        && home
                            .mix
                            .iter()
                            .all(|t| matches!(t.source, library::Source::Spotify(_)))
                    {
                        self.start_wave_items(home.mix.clone(), 0);
                        return;
                    }
                    // This is an explicit Play, not merely browsing Spotify.
                    // Keep the old queue paused until the new picks arrive.
                    if !self.player.streaming() {
                        self.player.radio = None;
                        if !self.player.paused && !self.player.dormant {
                            self.player.toggle();
                        }
                    }
                }
                self.navigate(Page::Online(Catalog::Wave));
                self.shell.wave_autostart = true;
            }
        }
    }

    pub(super) fn home_shortcuts(&mut self, ui: &mut Ui) {
        let colors = palette(ui.ctx());
        ui.add_space(25.);
        let h = &self.shell.home;
        let bounds = row(ui, ui.available_width(), 62.);
        let mut go = None;
        let painter = ui.painter();
        let rule = Stroke::new(1_f32, colors.line.gamma_multiply(0.6));
        for y in [bounds.top(), bounds.bottom()] {
            painter.hline(bounds.x_range().shrink(10.), y, rule);
        }
        let compact = bounds.width() < 820.;
        let w = (bounds.width() + if compact { 0. } else { 20. }) / 4.;
        for (i, (icon, title, n, page)) in [
            (icon::BOOKS, crate::i18n::tr("Коллекция", "Collection"), count_text(h.total), Page::Library),
            (icon::HEART, crate::i18n::tr("Любимое", "Favorites"), h.likes.to_string(), Page::Favorites),
            (
                icon::STACK,
                crate::i18n::tr("Плейлисты", "Playlists"),
                self.shell.playlists.len().to_string(),
                Page::Library,
            ),
            (icon::CHART_BAR, crate::i18n::tr("Статистика", "Statistics"), String::new(), Page::Stats),
        ]
        .into_iter()
        .enumerate()
        {
            let r = rect(
                bounds.min
                    + vec2(
                        if i == 0 {
                            0.
                        } else {
                            w * i as f32 - if compact { 0. } else { 20. }
                        },
                        0.,
                    ),
                if i == 0 && !compact { w - 20. } else { w },
                62.,
            );
            let resp = hit(ui, r, ("shortcuts", title), title);
            let hover = motion::hover(&resp);
            if hover > 0. {
                painter.rect_filled(r.shrink(4.), 10, colors.tint(12).gamma_multiply(hover));
            }
            let p = if w < 113. {
                r.center()
            } else {
                r.left_center() + vec2(if i == 0 || compact { 10. } else { 30. }, 0.)
            };
            if i != 0 {
                painter.vline(r.left(), r.y_range().shrink(13.), rule);
            }
            glyph(ui, p, icon, 18., colors.soft);
            let size = if compact { 12. } else { 13. };
            let text = p + vec2(19., 0.);
            if w < 113. {
                if resp.clicked() {
                    go = Some((i, page));
                }
                continue;
            }
            let max_text_w = (r.right() - text.x - 10.).max(0.);
            let name_w = ui
                .painter()
                .layout_no_wrap(title.into(), FontId::proportional(size), colors.text)
                .size()
                .x
                .min(max_text_w);
            label(
                ui,
                text,
                title,
                size,
                blend(colors.text, colors.soft, hover),
                max_text_w,
            );
            let mut end = text.x + name_w;
            if !compact && !n.is_empty() && end + 20. < r.right() {
                let count_w = (r.right() - end - 22.).max(0.);
                let shown_w = ui
                    .painter()
                    .layout_no_wrap(n.clone(), FontId::proportional(11.), colors.muted)
                    .size()
                    .x
                    .min(count_w);
                label(ui, pos2(end + 12., text.y), &n, 11., colors.muted, count_w);
                end += 12. + shown_w;
            }
            if end + 24. < r.right() {
                glyph(
                    ui,
                    pos2(end + 17. + hover * 2., p.y),
                    icon::ARROW_UP_RIGHT,
                    15.,
                    colors.muted,
                );
            }
            if resp.clicked() {
                go = Some((i, page));
            }
        }
        ui.add_space(24.);
        if let Some((i, page)) = go {
            if i == 2 {
                self.open_tab(collection::Tab::Playlists);
            } else {
                self.navigate(page);
            }
        }
    }
}

impl Mora {
    pub(super) fn featured_source(&self, t: &Track) -> bool {
        match self.choice.channel {
            Channel::Spotify => matches!(t.source, library::Source::Spotify(_)),
            Channel::Yandex => matches!(t.source, library::Source::Remote(Catalog::Yandex, _)),
            Channel::Online => matches!(t.source, library::Source::Remote(
                Catalog::Music | Catalog::YouTube | Catalog::SoundCloud, _
            )),
            Channel::Own => true,
        }
    }

    fn featured_current(&self) -> Option<&Track> {
        self.player.current().filter(|t| self.featured_source(t))
    }

    fn featured_recent(&self) -> &[Track] {
        let home = &self.shell.home;
        if home.channel == self.choice.channel
            && home.recent.iter().all(|t| self.featured_source(t))
        {
            &home.recent
        } else {
            &[]
        }
    }

    pub(super) fn featured(&mut self, ui: &mut Ui, lead_first: bool, pair: bool) {
        let w = ui.available_width();
        let has_lead = lead_first || pair;
        let has_song = self.featured_current().is_some() || !self.featured_recent().is_empty();
        let resume = self.featured_current().is_some()
            || self.choice.channel == Channel::Spotify
            || self
                .featured_recent()
                .first()
                .is_some_and(|t| t.last_played > 0);
        let heading = if has_lead && has_song { 34. } else { 0. };
        if !has_song {
            ui.add_space(4.);
        }
        let stacked = pair && w <= 540.;
        let r = row(ui, w, heading + 108. + if stacked { 120. } else { 0. });
        let start = motion::arrive(ui.ctx(), Id::new(("featured", lead_first)), 0., 0.42);
        let r = r.translate(vec2(0., 10. * (1. - start)));
        let mut content = ui.new_child(UiBuilder::new().id_salt(lead_first).max_rect(r));
        content.multiply_opacity(start);
        let ui = &mut content;
        let wave_width = if pair && !stacked {
            ((w + 12.) / 3.).round() - 12.
        } else {
            w
        };
        let lead_width = if pair && !stacked {
            w - wave_width - 12.
        } else {
            w
        };
        let (lead, wave) = if stacked {
            if lead_first {
                (r.min, r.min + vec2(0., heading + 120.))
            } else {
                (r.min + vec2(0., 120.), r.min)
            }
        } else if lead_first {
            (r.min, r.right_top() + vec2(-wave_width, heading))
        } else {
            (
                r.right_top() - vec2(lead_width, 0.),
                r.min + vec2(0., heading),
            )
        };
        if has_lead {
            if has_song {
                bold(
                    ui,
                    lead + vec2(0., 13.),
                    if resume {
                        crate::i18n::tr("Продолжить прослушивание", "Continue listening")
                    } else {
                        crate::i18n::tr("Из медиатеки", "From library")
                    },
                    16.,
                    palette(ui.ctx()).primary,
                    lead_width,
                );
            }
            self.session_card(ui, rect(lead + vec2(0., heading), lead_width, 108.));
            if pair {
                appearance::mark(
                    ui,
                    appearance::Area::Home,
                    "featured",
                    rect(lead, lead_width, heading + 108.),
                );
            }
        }
        if !lead_first || pair {
            let tile = rect(wave, wave_width, 108.);
            self.wave_card(ui, tile);
            if pair {
                appearance::mark(ui, appearance::Area::Home, "waveShortcut", tile);
            }
        }
    }

    fn session_card(&mut self, ui: &mut Ui, r: Rect) {
        let c = palette(ui.ctx());
        let current = self.featured_current();
        let Some(t) = current.or_else(|| self.featured_recent().first()) else {
            let response = hit(ui, r, "listen", "");
            card(ui, r, false);
            motion::spotlight(ui, r, response.id, 10, self.shell.tint);
            glyph(
                ui,
                r.left_center() + vec2(28., 0.),
                icon::MAGNIFYING_GLASS,
                25.,
                c.soft,
            );
            let p = r.left_center() + vec2(54., -12.);
            bold(ui, p, crate::i18n::tr("Поиск музыки", "Search music"), 17., c.primary, r.width() - 97.);
            label(
                ui,
                p + vec2(0., 24.),
                crate::i18n::tr("Артисты, альбомы и песни из каталога.", "Artists, albums and songs from the catalog."),
                12.,
                c.text,
                r.width() - 97.,
            );
            glyph(
                ui,
                r.right_center() - vec2(25., 0.),
                icon::ARROW_UP_RIGHT,
                20.,
                c.muted,
            );
            response.context_menu(|ui| {
                ui.set_width(300.);
                self.source_links(ui);
            });
            if response.clicked() {
                self.search_music();
            }
            return;
        };
        card(ui, r, false);
        motion::spotlight(ui, r, ui.id().with("session-card"), 10, self.shell.tint);
        let is_current = current.is_some();
        let playing = is_current && !self.player.paused;
        let play;
        if r.width() < 180. {
            let side = (r.width() - 16.).min(88.);
            self.cover(ui, t, r.center() - Vec2::splat(side * 0.5), side);
            play = r.center();
        } else {
            let side = if r.width() < 328. { 68. } else { 78. };
            let art = rect(r.left_center() + vec2(13., -side * 0.5), side, side);
            self.cover(ui, t, art.min, side);
            let p = r.min + vec2(25. + side, 23.);
            let w = r.right() - p.x;
            if motion::text_link(ui, p, &t.title, font("bold", 16.), c.primary, w - 48.) {
                self.open_track_page(&t.clone());
                return;
            }
            if let Some(name) = motion::artist_links(ui, p + vec2(0., 23.), t, 12., c.text, w - 12.)
            {
                self.open_track_artist(&t.clone(), &name);
                return;
            }
            play = p + vec2(16., 56.);
            if is_current {
                if ui.rect_contains_pointer(r) {
                    let text = format!("{} / {}", time(self.player.pos), time(t.duration));
                    label(ui, p + vec2(40., 56.), &text, 12., c.muted, w - 55.);
                }
                if icon_button(
                    ui,
                    r.right_top() + vec2(-31., 31.),
                    crate::i18n::tr("Открыть плеер", "Open player"),
                    icon::ARROW_UP_RIGHT,
                    17.,
                    false,
                )
                .clicked()
                {
                    self.shell.full = true;
                }
            }
        }
        let button = Rect::from_center_size(play, Vec2::splat(35.));
        let response = hit(
            ui,
            button,
            "session-play",
            if playing {
                crate::i18n::tr("Пауза", "Pause")
            } else {
                crate::i18n::tr("Слушать", "Play")
            },
        );
        play_circle(ui, play, 16., playing, response.hovered());
        if response.clicked() {
            if is_current {
                self.player.toggle()
            } else {
                self.player.start(self.featured_recent().to_vec(), 0);
            }
        }
    }
}

#[test]
fn track_and_individual_credit_links_never_start_or_skip_the_track() {
    let mut t = Track::new(
        "synthetic".into(),
        library::Source::File("fixture.wav".into()),
        "Маяк".into(),
    );
    t.artist = "Проект, А, Б".into();
    t.artist_links = vec![("Проект, А".into(), "a".into()), ("Б".into(), "b".into())];
    let mut first = t.clone();
    first.artist_links.clear();
    first.artist = "Вводная".into();
    first.id = "first".into();
    first.title = "Вступление".into();
    for scene in ["featured", "station", "queue"] {
        for text in [&t.title, "Проект, А", "Б"] {
            let ctx = Context::default();
            install_theme(&ctx);
            ctx.options_mut(|o| o.warn_on_id_clash = true);
            let mut app = Mora::from_store(store::Store::open(None).unwrap(), String::new(), []);
            app.page = if scene == "station" {
                Page::Online(Catalog::Wave)
            } else {
                Page::Home
            };
            *app.results = vec![t.clone()];
            let start = usize::from(scene == "featured");
            app.player.start(vec![first.clone(), t.clone()], start);
            app.player.toggle();
            let mut frame = |events| {
                let output = ctx.run(
                    RawInput {
                        events,
                        screen_rect: Some(rect(Pos2::ZERO, 1130., 990.)),
                        ..Default::default()
                    },
                    |ctx| {
                        motion::configure(ctx, true);
                        CentralPanel::default().show(ctx, |ui| match scene {
                            "featured" => app.session_card(ui, rect(pos2(32., 32.), 420., 108.)),
                            "station" => app.wave_page(ui),
                            _ => app.drawer(ui),
                        });
                    },
                );
                for item in &output.shapes {
                    if let Shape::Text(t) = &item.shape {
                        assert!(
                            !t.galley.text().contains("use of widget ID"),
                            "{}",
                            t.galley.text()
                        );
                    }
                }
                output
            };
            frame(vec![]);
            let pos = frame(vec![])
                .shapes
                .iter()
                .find_map(|s| match &s.shape {
                    Shape::Text(t) if t.galley.text() == text => {
                        Some(t.visual_bounding_rect().center())
                    }
                    _ => None,
                })
                .unwrap_or_else(|| panic!("{scene}: missing link {text}"));
            for pressed in [true, false] {
                frame(vec![
                    Event::PointerMoved(pos),
                    Event::PointerButton {
                        pos,
                        button: PointerButton::Primary,
                        pressed,
                        modifiers: Modifiers::NONE,
                    },
                ]);
            }
            assert!(app.player.paused && app.player.index == start);
            assert_eq!(app.page, Page::Library, "{scene} {text}");
            if text == t.title {
                assert_eq!(app.filter, t.title);
            } else {
                assert_eq!(app.shell.collection.group.unwrap().0, text);
            }
        }
    }
}

#[tokio::test]
async fn spotify_home_play_buttons_do_not_resume_yandex_even_on_failed_load() {
    for case in ["wave", "resume", "resume-other", "waiting"] {
        let resume = case.starts_with("resume");
        let ctx = Context::default();
        install_theme(&ctx);
        let mut m = Mora::from_store(store::Store::open(None).unwrap(), String::new(), []);
        m.page = Page::Home;
        let old = Catalog::Yandex.track("11:22", "Old Yandex").unwrap();
        m.player.start(vec![old], 0);
        if case != "waiting" {
            m.player.toggle();
        }
        m.choice.channel = Channel::Spotify;
        m.shell.home.channel = Channel::Spotify;
        // A stale saved session can say Spotify even when the cursor is on
        // another provider. No credentials or real audio are needed here.
        m.player.radio = match case {
            "resume" => None,
            "resume-other" => Some(Session::new(radio::Choice {
                channel: Channel::Yandex,
                ..Default::default()
            })),
            _ => Some(Session::new(m.choice.clone())),
        };
        let uri = "spotify:track:0123456789012345678901".to_string();
        let pick = Track::new(
            uri.clone(),
            library::Source::Spotify(uri),
            "Selected".into(),
        );
        m.shell.home.recent = vec![pick];
        if case == "waiting" {
            m.shell.home.mix = m.player.queue.clone();
        } else {
            m.shell.home.mix = (0..16)
                .map(|i| {
                    let uri = format!("spotify:track:{i:022}");
                    Track::new(
                        uri.clone(),
                        library::Source::Spotify(uri),
                        format!("Song {i}"),
                    )
                })
                .collect();
        }
        let mut frame = |events| {
            let _ = ctx.run(
                RawInput {
                    events,
                    screen_rect: Some(rect(Pos2::ZERO, 680., 480.)),
                    ..Default::default()
                },
                |ctx| {
                    motion::configure(ctx, true);
                    CentralPanel::default().show(ctx, |ui| {
                        let area = rect(pos2(40., 40.), 420., 108.);
                        if resume {
                            m.session_card(ui, area);
                        } else {
                            m.wave_card(ui, area);
                        }
                    });
                },
            );
        };
        frame(vec![]);
        let pos = pos2(if resume { 159. } else { 69. }, 119.);
        for pressed in [true, false] {
            frame(vec![
                Event::PointerMoved(pos),
                Event::PointerButton {
                    pos,
                    button: PointerButton::Primary,
                    pressed,
                    modifiers: Modifiers::NONE,
                },
            ]);
        }
        assert!(m.player.paused, "{case}");
        if case == "waiting" {
            assert_eq!(m.page, Page::Online(Catalog::Wave));
            assert!(m.shell.wave_autostart && m.pending.is_some());
            assert!(m.player.radio.is_none());
        } else {
            assert!(m.player.streaming(), "{case}");
            assert!(m.player.dormant && m.pending.is_none());
            assert_eq!(m.player.queue.len(), if resume { 1 } else { 16 });
            assert_eq!(m.selected_wave().is_some(), case == "wave");
        }
    }
}
