use super::*;

fn spotlight(ui: &Ui, r: Rect, id: Id, track: Option<&Track>) {
    if motion::reduced(ui.ctx()) {
        return;
    }
    let hover = motion::toggle(
        ui.ctx(),
        id.with("spotlight"),
        ui.rect_contains_pointer(r),
        0.22,
    );
    if hover <= 0. {
        return;
    }
    let Some(pointer) = ui.ctx().pointer_hover_pos() else {
        return;
    };
    let c = palette(ui.ctx());
    let tint = blend(artwork_tint(ui.ctx(), track), c.accent, 0.45);
    let key = Id::new("home-spotlight");
    let texture = ui
        .data(|d| d.get_temp::<TextureHandle>(key))
        .unwrap_or_else(|| {
            // Same soft core and falloff as SpotlightCard at softness = 0.7.
            let pixels = (0..64 * 64)
                .map(|i| {
                    let d = vec2((i % 64) as f32 - 31.5, (i / 64) as f32 - 31.5).length() / 31.5;
                    let x = ((d - 0.14) / 0.86).clamp(0., 1.);
                    let smooth = 1. - x * x * (3. - 2. * x);
                    let glow = (-4.6 * x * x).exp() * (1. - x.powi(6));
                    Color32::from_white_alpha(((smooth * 0.3 + glow * 0.7) * 255.) as u8)
                })
                .collect();
            let texture = ui.ctx().load_texture(
                "home-spotlight",
                ColorImage {
                    size: [64, 64],
                    pixels,
                },
                TextureOptions::LINEAR,
            );
            ui.data_mut(|d| d.insert_temp(key, texture.clone()));
            texture
        });
    let uv = Rect::from_center_size(
        pos2(0.5, 0.5) + (r.center() - pointer) / 480.,
        r.size() / 480.,
    );
    Image::new(&texture)
        .uv(uv)
        .tint(tint.gamma_multiply(0.14 * hover))
        .corner_radius(10)
        .paint_at(ui, r);
    ui.painter().rect_stroke(
        r,
        10,
        Stroke::new(1_f32, tint.gamma_multiply(0.34 * hover)),
        StrokeKind::Inside,
    );
}

impl Mora {
    fn wave_card(&mut self, ui: &mut Ui, r: Rect) {
        let colors = palette(ui.ctx());
        let active = self
            .player
            .radio
            .as_ref()
            .is_some_and(|radio| radio.choice.channel == self.choice.channel);
        let playing = active && !self.player.paused;
        let resp = hit(ui, r, "wave-card", "Моя волна");
        card(ui, r, resp.hovered());
        spotlight(ui, r, resp.id, self.player.current());
        bold(
            ui,
            r.min + vec2(13., 23.),
            "Моя волна",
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
            if active {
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

    pub(super) fn home_shortcuts(&mut self, ui: &mut Ui) {
        let colors = palette(ui.ctx());
        ui.add_space(25.);
        let h = &self.shell.home;
        let bounds = row(ui, ui.available_width(), 62.);
        let mut go = None;
        let painter = ui.painter();
        for y in [bounds.top(), bounds.bottom()] {
            painter.hline(bounds.x_range(), y, Stroke::new(1_f32, colors.line));
        }
        let compact = bounds.width() < 820.;
        let w = (bounds.width() + if compact { 0. } else { 20. }) / 4.;
        for (i, (icon, title, n, page)) in [
            (icon::BOOKS, "Коллекция", count_text(h.total), Page::Library),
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
            let p = if w < 113. {
                r.center()
            } else {
                r.left_center() + vec2(if i == 0 || compact { 10. } else { 30. }, 0.)
            };
            if i != 0 {
                painter.vline(
                    r.left(),
                    r.y_range().shrink(13.),
                    Stroke::new(1_f32, colors.line),
                );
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
            let hover = motion::hover(&resp);
            let name = ui.painter().text(
                text,
                Align2::LEFT_CENTER,
                title,
                FontId::proportional(size),
                blend(colors.text, colors.soft, hover),
            );
            let mut end = name.right();
            if !compact && !n.is_empty() {
                end = ui
                    .painter()
                    .text(
                        pos2(end + 12., text.y),
                        Align2::LEFT_CENTER,
                        n,
                        FontId::proportional(11.),
                        colors.muted,
                    )
                    .right();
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
    pub(super) fn featured(&mut self, ui: &mut Ui, lead_first: bool, pair: bool) {
        let w = ui.available_width();
        let has_lead = lead_first || pair;
        let has_song = self.player.current().is_some() || !self.shell.home.recent.is_empty();
        let resume = self.player.current().is_some()
            || self
                .shell
                .home
                .recent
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
                        "Продолжить прослушивание"
                    } else {
                        "Из медиатеки"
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
        let current = self.player.current();
        let response = hit(ui, r, "listen", "");
        card(ui, r, response.hovered());
        let Some(t) = current.or_else(|| self.shell.home.recent.first()) else {
            glyph(
                ui,
                r.left_center() + vec2(28., 0.),
                icon::MAGNIFYING_GLASS,
                25.,
                c.soft,
            );
            let p = r.left_center() + vec2(54., -12.);
            bold(ui, p, "Поиск музыки", 17., c.primary, r.width() - 97.);
            label(
                ui,
                p + vec2(0., 24.),
                "Артисты, альбомы и песни из каталога.",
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
        spotlight(ui, r, response.id, Some(t));
        let playing = current.is_some() && !self.player.paused;
        if r.width() < 180. {
            let side = (r.width() - 16.).min(88.);
            self.cover(ui, t, r.center() - Vec2::splat(side * 0.5), side);
            play_circle(ui, r.center(), 16., playing, response.hovered());
            response
                .clone()
                .on_hover_text(format!("{} — {}", t.artist, t.title));
        } else {
            let side = if r.width() < 328. { 68. } else { 78. };
            self.cover(ui, t, r.left_center() + vec2(13., -side * 0.5), side);
            let p = r.min + vec2(25. + side, 23.);
            bold(ui, p, &t.title, 16., c.primary, r.right() - p.x - 48.);
            label(
                ui,
                p + vec2(0., 23.),
                &t.artist,
                12.,
                c.text,
                r.right() - p.x - 12.,
            );
            play_circle(ui, p + vec2(16., 56.), 16., playing, response.hovered());
            if current.is_some() {
                if response.hovered() {
                    label(
                        ui,
                        p + vec2(40., 56.),
                        &format!("{} / {}", time(self.player.pos), time(t.duration)),
                        12.,
                        c.muted,
                        r.right() - p.x - 55.,
                    );
                }
                if icon_button(
                    ui,
                    r.right_top() + vec2(-31., 31.),
                    "Открыть плеер",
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
        if response.clicked() {
            if current.is_some() {
                self.player.toggle()
            } else {
                self.player.start(self.shell.home.recent.clone(), 0);
            }
        }
    }
}
