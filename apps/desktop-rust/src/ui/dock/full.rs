use super::*;

// Keep layout and hit targets inside their cells. The glow around Play and
// the live indicator extends into the padding, even in a shortened row.
fn block_clip(key: &str, r: Rect, viewport: Rect) -> Rect {
    let paint = match key {
        "meta" => r.expand2(vec2(10., 0.)),
        "transport" => r.expand(36.),
        _ => r,
    };
    paint.intersect(viewport)
}

impl Mora {
    pub(in crate::ui) fn full_player(&mut self, ctx: &Context, cover: f32, layer: f32, queue: f32) {
        if self.lyrics.party {
            self.party_mode(ctx);
            return;
        }
        let colors = palette(ctx);
        let bounds = ctx.screen_rect();
        Area::new(Id::new("expanded-player"))
            .movable(false)
            .order(Order::Middle)
            .fixed_pos(bounds.min)
            .default_size(bounds.size())
            .constrain(false)
            .fade_in(false)
            .show(ctx, |ui| {
                ui.set_min_size(bounds.size());
                ui.set_clip_rect(bounds);
                ui.set_opacity(layer);
                let beat = backdrop::paint(
                    ui,
                    bounds,
                    &self.player,
                    self.shell.tint,
                    &self.shell.appearance.layout,
                    self.shell.reduced_motion,
                    self.shell.appearance.app.ambient_intensity.unwrap_or(100),
                );
                let top = rect(bounds.min, bounds.width(), 40.);
                shell::window_bar(ui, top);
                self.widgets(ui, "player");
                if icon_button(
                    ui,
                    top.left_center() + vec2(51., 5.),
                    crate::i18n::tr("Свернуть плеер", "Minimize player"),
                    icon::CARET_DOWN,
                    22.,
                    false,
                )
                .clicked()
                {
                    self.shell.full = false;
                }
                if icon_button(
                    ui,
                    top.right_center() + vec2(-168., 5.),
                    crate::i18n::tr("Очередь", "Queue"),
                    icon::QUEUE,
                    22.,
                    self.shell.queue,
                )
                .clicked()
                {
                    self.show_queue(!self.shell.queue);
                }
                if icon_button(
                    ui,
                    top.right_center() + vec2(-214., 5.),
                    crate::i18n::tr("Оформление", "Appearance"),
                    icon::PAINT_BRUSH,
                    20.,
                    false,
                )
                .clicked()
                {
                    self.open_appearance();
                }
                let Some(t) = self.player.current() else {
                    return;
                };
                let station_active = self.active_station_label().is_some();
                let source = if let Some(r) = &self.player.radio {
                    r.choice.display_title()
                } else if t.entry.is_some() {
                    crate::i18n::tr("Плейлист", "Playlist").into()
                } else {
                    match &t.source {
                        library::Source::Remote(kind, _) => kind.name().into(),
                        library::Source::Spotify(_) => "Spotify".into(),
                        _ => crate::i18n::tr("Медиатека", "Library").into(),
                    }
                };
                ui.painter().text(
                    top.center_top() + vec2(0., 14.),
                    Align2::CENTER_CENTER,
                    crate::i18n::tr("Играет из", "Playing from"),
                    FontId::proportional(12.),
                    colors.text,
                );
                let mut job = text::LayoutJob::simple_singleline(
                    source,
                    font("bold", 13.),
                    colors.primary,
                );
                job.wrap.max_width = (top.width() - 460.).max(140.);
                job.wrap.max_rows = 1;
                job.wrap.break_anywhere = true;
                let galley = ui.painter().layout_job(job);
                let text_pos = top.center_top()
                    + vec2(if station_active { -12. } else { 0. }, 33.)
                    - galley.size() * 0.5;
                let text_right = text_pos.x + galley.size().x;
                ui.painter().galley(text_pos, galley, colors.primary);
                if station_active
                    && icon_button(
                        ui,
                        pos2(text_right + 14., top.top() + 33.),
                        crate::i18n::tr("Отменить и вернуться к «Моей волне»", "Cancel and return to My Wave"),
                        icon::X,
                        14.,
                        false,
                    )
                    .clicked()
                {
                    self.reset_station_to_wave();
                }
                let queue_w = 396_f32.min(bounds.width() - 24.);
                let side = queue_w * queue;
                self.player_body(ui, bounds, cover, beat);
                if side > 1. {
                    let r = rect(
                        bounds.right_top() + vec2(-side, 68.),
                        queue_w - 18.,
                        bounds.height() - 84.,
                    );
                    ui.interact(r, ui.id().with("queue-back"), Sense::click());
                    let mut content = ui.new_child(UiBuilder::new().max_rect(r));
                    content.multiply_opacity(queue);
                    content.set_clip_rect(r.intersect(bounds));
                    self.drawer(&mut content);
                }
            });
    }

    fn player_body(&mut self, ui: &mut Ui, bounds: Rect, progress: f32, beat: f32) {
        use appearance::Cover;
        let c = palette(ui.ctx());
        let Some(t) = self.player.current() else {
            return;
        };
        let layout = &self.shell.appearance.layout;
        let w = bounds.width();
        let h = bounds.height();
        let small = w < 1040.;
        let stacked = matches!(layout.cover_position, Cover::Center | Cover::Ambient) || w < 760.;
        let centered = layout.cover_position == Cover::Center;
        let columns = layout.show_cover && !stacked;
        let gap = if small {
            36.
        } else {
            (w * 0.06).clamp(40., 88.)
        };
        let inner = w.min(1260.) - if small { 64. } else { 112. };
        let info_w = if columns {
            (inner - gap) * 0.54
        } else {
            let max = if !layout.show_cover {
                720.
            } else if centered {
                640.
            } else {
                680.
            };
            (w - 48.).min(max)
        };
        let padding = if layout.show_control_panel {
            (w * 0.023).clamp(18., 36.).round() + 1.
        } else {
            12.
        };
        let next = player::next_index(
            &self.player.queue,
            self.player.index,
            self.player.repeat,
            false,
        );
        let blocks: Vec<_> = layout
            .controls_order
            .iter()
            .filter(|key| {
                !layout.hidden_blocks.contains(key)
                    && match key.as_str() {
                        "automix" => {
                            layout.show_automix_pill
                                && self.player.mix["enabled"] != false
                                && !self.player.streaming()
                        }
                        "next" => next.is_some(),
                        _ => true,
                    }
            })
            .map(String::as_str)
            .collect();
        let mut size = match t.title.chars().count() {
            61.. => (w * 0.025).clamp(26., 36.),
            46.. => (w * 0.03).clamp(28., 44.),
            _ if small => 38.,
            _ => (w * 0.038).clamp(30., 54.),
        };
        let waveform = self.shell.appearance.scrubber_style == appearance::Scrubber::Waveform;
        let height = |key: &str, width: f32| match key {
            "automix" => 36.,
            "scrubber" if waveform => 48.,
            "scrubber" => 34.,
            "transport" => 95.,
            "extras" => 55.,
            "next" => 84.,
            _ => self
                .shell
                .appearance
                .custom(key)
                .map_or(0., |b| b.height(ui, width)),
        };
        let player = appearance::Area::Player;
        let width = (info_w - 2. * padding).max(1.);
        let title_width = self
            .shell
            .appearance
            .frame(player, "meta")
            .pixels(width, 8.);
        let fixed = padding * 2. + blocks.iter().map(|k| height(k, width)).sum::<f32>();
        let top_margin = if small { 52. } else { 28. };
        let available = (h - 60.).max(380.);
        let reserve = if stacked && layout.show_cover {
            (available - fixed - 153.).clamp(0., 148.)
        } else {
            0.
        };
        let mut rows = if t.title.chars().count() > 45 { 3 } else { 2 };
        let title = loop {
            let mut job = text::LayoutJob::simple(
                t.title.to_string(),
                font("display", size),
                c.primary,
                title_width,
            );
            job.sections[0].format.extra_letter_spacing = -size * 0.055;
            job.sections[0].format.line_height = Some(size * 1.12);
            job.wrap.max_rows = rows;
            if centered {
                job.halign = Align::Center;
            }
            let title = ui.painter().layout_job(job);
            if fixed + 74. + title.size().y + reserve <= available {
                break title;
            }
            if size > 22. {
                size -= 2.;
            } else if rows > 1 {
                rows -= 1;
            } else {
                break title;
            }
        };
        let meta_h = 74. + title.size().y;
        let (cells, content_h) =
            self.shell
                .appearance
                .grid_rects(player, blocks, width, vec2(8., 0.), |key, w| {
                    if key == "meta" {
                        meta_h
                    } else {
                        height(key, w)
                    }
                });
        let panel_h = (content_h + padding * 2.).min(available);
        let cover_w = if columns {
            (inner - gap - info_w).min(440.).min(0.46 * h)
        } else if layout.show_cover {
            let max = if centered { 340. } else { 310. };
            (available - panel_h - 28.).min(max).min(0.6 * w).max(0.)
        } else {
            0.
        };
        let center = bounds.center() + vec2(0., top_margin / 2.);
        let right = layout.cover_position == Cover::Right;
        let above = if !columns && cover_w > 0. {
            cover_w + 24.
        } else {
            0.
        };
        let info_center = if columns {
            center + vec2(if right { -1. } else { 1. } * (inner - info_w) * 0.5, 0.)
        } else {
            center + vec2(0., above * 0.5)
        };
        let mut panel = Rect::from_center_size(info_center, vec2(info_w, panel_h));
        if panel.bottom() > bounds.bottom() - 8. {
            panel = panel.translate(vec2(0., bounds.bottom() - 8. - panel.bottom()));
        }
        let show_volume = layout.show_volume;
        let control_panel = layout.show_control_panel;
        let cells = cells
            .into_iter()
            .map(|(key, r)| (key.to_owned(), r))
            .collect::<Vec<_>>();
        if cover_w > 0. {
            let art_center = if columns {
                center + vec2(if right { 1. } else { -1. } * (info_w + gap) * 0.5, 12.)
            } else {
                panel.center_top() - vec2(0., cover_w / 2. + 24.)
            };
            let origin = ui
                .data(|d| d.get_temp::<Rect>(Id::new("dock-cover-rect")))
                .filter(|_| self.shell.appearance.dock.visible("track"))
                .map_or(bounds.center_bottom(), |r| r.center());
            let art = Rect::from_center_size(
                origin.lerp(art_center, progress),
                Vec2::splat(lerp(60. ..=cover_w, progress)),
            );
            self.full_cover(ui, art, beat);
        }
        let enter = motion::arrive(ui.ctx(), ui.id().with("player-controls"), 0., 0.38);
        panel = panel.translate(vec2(0., 14. * (1. - enter)));
        let mut content = ui.new_child(UiBuilder::new().max_rect(panel));
        content.multiply_opacity(enter);
        let ui = &mut content;
        if control_panel {
            let radius = c.radius.unwrap_or(28);
            let shadow = epaint::Shadow {
                offset: [0, 20],
                blur: 65,
                spread: 0,
                color: Color32::from_black_alpha(47),
            };
            ui.painter()
                .add(shadow.as_shape(panel, CornerRadius::same(radius)));
            ui.painter().rect(
                panel,
                radius,
                Color32::from_rgba_unmultiplied(c.panel.r(), c.panel.g(), c.panel.b(), 245),
                Stroke::new(1_f32, c.line),
                StrokeKind::Inside,
            );
        }
        let area = panel.shrink(padding);
        let mut layout_ui = ui.new_child(UiBuilder::new().max_rect(area));
        let render = |ui: &mut Ui| {
            let origin = row(ui, width, content_h).min;
            appearance::mark_grid(ui, player, origin.x, width, 8.);
            for (key, cell) in cells {
                let r = cell.translate(origin.to_vec2());
                let mut cell = ui.new_child(UiBuilder::new().id_salt(&key).max_rect(r));
                cell.set_clip_rect(block_clip(&key, r, ui.clip_rect()));
                appearance::mark(ui, player, &key, r);
                let ui = &mut cell;
                match key.as_str() {
                    "meta" => self.player_heading(ui, r, title.clone(), centered, w),
                    "automix" => self.transition_badge(
                        ui,
                        r.left_top() + vec2(0., (r.height() - 12.).min(25.)),
                        r.width(),
                        centered,
                    ),
                    "scrubber" if r.width() < 153. => self.seekbar(ui, r.center(), r.width() - 16.),
                    "scrubber" => self.seekbar(ui, r.center() + vec2(0., 7.), r.width() - 96.),
                    "transport" => {
                        let lift = ((r.height() - 64.) * 0.5).clamp(0., 2.5);
                        self.playback_keys(ui, r.center() - vec2(0., lift), true, beat);
                    }
                    "extras" => {
                        ui.painter()
                            .hline(r.x_range(), r.top(), Stroke::new(1_f32, c.line));
                        let volume = show_volume && r.width() >= 240.;
                        let start = if stacked {
                            r.center().x - if volume { 106. } else { 38. }
                        } else {
                            r.left() + 16.
                        };
                        self.now_actions(ui, pos2(start, r.center().y - 2.5), true);
                        if volume {
                            self.volume_keys(
                                ui,
                                pos2(
                                    if stacked {
                                        r.center().x + 12.
                                    } else {
                                        r.right() - 117.
                                    },
                                    r.center().y - 2.5,
                                ),
                                80.,
                            );
                        }
                    }
                    "next" => {
                        if let Some(i) = next {
                            self.next_track(ui, r, i);
                        }
                    }
                    _ => {
                        if let Some(block) = self.shell.appearance.custom(&key) {
                            block.draw(ui, r);
                        }
                    }
                }
            }
        };
        if content_h > area.height() + 1. {
            ScrollArea::vertical()
                .id_salt("full-panel-scroll")
                .auto_shrink(false)
                .show(&mut layout_ui, render);
        } else {
            render(&mut layout_ui);
        }
    }

    fn player_heading(
        &mut self,
        ui: &mut Ui,
        r: Rect,
        title: std::sync::Arc<Galley>,
        centered: bool,
        w: f32,
    ) {
        let c = palette(ui.ctx());
        let Some(t) = self.player.current() else {
            return;
        };
        let playing = !self.player.paused || self.player.loading();
        let badge = pos2(
            if centered {
                r.center().x - 42.
            } else {
                r.left() + 3.
            },
            r.top() + 10.,
        );
        let pulse = if playing && !self.shell.reduced_motion {
            ui.input(|i| (i.time as f32 * 3.9).sin() * 0.5 + 0.5)
        } else {
            0.
        };
        ui.painter().circle_filled(
            badge,
            7. + 2. * pulse,
            c.accent.gamma_multiply(0.14 - 0.09 * pulse),
        );
        ui.painter()
            .circle_filled(badge, 3., if playing { c.accent } else { c.muted });
        medium(
            ui,
            badge + vec2(13., 0.),
            if self.player.loading() {
                crate::i18n::tr("Загружаю трек…", "Loading track…")
            } else if playing {
                crate::i18n::tr("Сейчас играет", "Now playing")
            } else {
                crate::i18n::tr("На паузе", "Paused")
            },
            12.,
            c.text,
            r.width() - 16.,
        );
        let id = ui.id().with(("heading", &t.id));
        let show = motion::arrive(ui.ctx(), id, 0., 0.38);
        let x = if centered { r.center().x } else { r.left() };
        let p = pos2(x, r.top() + 30. + (1. - show) * 9.);
        let title_rect = title.rect.translate(p.to_vec2());
        let album = !t.album.is_empty();
        let resp = hit(ui, title_rect, "track-album", crate::i18n::tr("Открыть трек", "Open track"));
        let mut album_link = resp.clicked();
        let color = blend(c.primary, c.soft, motion::hover(&resp));
        let mut part = ui.new_child(UiBuilder::new().max_rect(r));
        part.multiply_opacity(show);
        part.painter()
            .galley_with_override_text_color(p, title, color);
        let late = motion::arrive(ui.ctx(), id.with("artist"), 0.05, 0.42);
        let y = r.bottom() - 20. + (1. - late) * 6.;
        let size = (w * 0.0145).clamp(16., 19.);
        let album_text = if album && t.album != t.title {
            format!(" · {}", t.album)
        } else {
            String::new()
        };
        let measure = |s: &str| {
            ui.painter()
                .layout_no_wrap(s.to_owned(), FontId::proportional(size), c.text)
                .size()
                .x
        };
        let artist_width = measure(&t.artist).min(r.width());
        let album_width = measure(&album_text).min(r.width() - artist_width);
        let x = if centered {
            x - (artist_width + album_width) / 2.
        } else {
            x
        };
        let artist = motion::artist_links(
            ui,
            pos2(x, y),
            t,
            size,
            c.text.gamma_multiply(late),
            artist_width + 1.,
        );
        if album_width > 0. {
            let resp = hit(
                ui,
                rect(pos2(x + artist_width, y - 12.), album_width, 24.),
                "track-album-name",
                crate::i18n::tr("Открыть альбом", "Open album"),
            );
            album_link |= resp.clicked();
            label(
                ui,
                pos2(x + artist_width, y),
                &album_text,
                size,
                blend(c.muted, c.primary, motion::hover(&resp)).gamma_multiply(late),
                album_width + 1.,
            );
        }
        if album_link {
            self.open_track_page(&t.clone());
        } else if let Some(name) = artist {
            self.open_track_artist(&t.clone(), &name);
        }
    }

    fn next_track(&mut self, ui: &mut Ui, r: Rect, i: usize) {
        let c = palette(ui.ctx());
        let Some(next) = self.player.queue.get(i) else {
            return;
        };
        let resp = hit(ui, r, "next-track", crate::i18n::tr("Открыть очередь", "Open queue"));
        let k = motion::hover(&resp);
        let mixing = self.player.local.as_ref().is_some_and(|s| s.transitioning);
        ui.painter().rect(
            r,
            c.radius.unwrap_or(13),
            c.tint((15. + k * 11.) as u8),
            Stroke::new(
                1_f32,
                if mixing {
                    c.glow.gamma_multiply(0.5)
                } else {
                    c.line
                },
            ),
            StrokeKind::Inside,
        );
        let appear = motion::arrive(ui.ctx(), ui.id().with(("up-next", &next.id)), 0., 0.34);
        let mut row = ui.new_child(UiBuilder::new().max_rect(r));
        row.multiply_opacity(appear);
        let p = r.min + vec2(73., 19. + 5. * (1. - appear));
        self.cover(&row, next, p - vec2(60., 1.), 48.);
        label(
            &row,
            p,
            if mixing {
                crate::i18n::tr("Уже входит в микс", "Already in the mix")
            } else {
                crate::i18n::tr("Далее", "Next")
            },
            11.5,
            if mixing { c.glow } else { c.muted },
            r.width() - 117.,
        );
        let title = motion::text_link(
            &row,
            p + vec2(0., 21.),
            &next.title,
            font("bold", 14.),
            c.primary,
            r.width() - 117.,
        );
        let artist =
            motion::artist_links(&row, p + vec2(0., 43.), next, 12., c.text, r.width() - 117.);
        glyph(
            ui,
            r.right_center() - vec2(21. - k * 3., 0.),
            icon::CARET_RIGHT,
            14.,
            c.muted,
        );
        if title {
            self.open_track_page(&next.clone());
        } else if let Some(name) = artist {
            self.open_track_artist(&next.clone(), &name);
        } else if resp.clicked() {
            self.show_queue(true);
        }
    }

    pub(super) fn transition_label(&self) -> Option<String> {
        let data = self
            .player
            .local
            .as_ref()
            .and_then(|s| Some((s.next_plan()?, s.transitioning)));
        data.map(|(plan, active)| {
            let start = plan["aExit"].as_f64().unwrap_or_default() as f32;
            let duration = plan["duration"].as_f64().unwrap_or_default();
            let eta = if active {
                crate::i18n::tr("сейчас", "now").into()
            } else {
                crate::i18n::format_tr!("через {}", "in {}", time((start - self.player.pos).max(0.)))
            };
            if duration < 0.05 {
                format!("{} · {eta}", discord::style(plan))
            } else {
                crate::i18n::format_tr!("{} · {:.1} с {eta}", "{} · {:.1} s {eta}", discord::style(plan), duration)
            }
        })
    }

    pub(in crate::ui) fn transition_badge(
        &mut self,
        ui: &mut Ui,
        mut p: Pos2,
        w: f32,
        centered: bool,
    ) {
        let c = palette(ui.ctx());
        let data = self.transition_label();
        let ink = if data.is_some() { c.glow } else { c.muted };
        let txt = data
            .as_deref()
            .unwrap_or(crate::i18n::tr("AutoMix · ожидает следующий трек", "AutoMix · waiting for next track"));
        let width = (ui
            .painter()
            .layout_no_wrap(txt.into(), font("medium", 11.5), ink)
            .size()
            .x
            + if data.is_some() { 44. } else { 22. })
        .min(w);
        if centered {
            p.x += (w - width) * 0.5;
        }
        let r = rect(p - vec2(0., 12.), width, 24.);
        let resp = hit(ui, r, "transition", crate::i18n::tr("Настроить AutoMix", "AutoMix settings"));
        let hover = motion::hover(&resp);
        ui.painter().rect(
            r,
            12,
            ink.gamma_multiply(0.1 + hover * 0.08),
            Stroke::new(
                1_f32,
                ink.gamma_multiply(if data.is_some() { 0.3 } else { 0. }),
            ),
            StrokeKind::Inside,
        );
        medium(ui, p + vec2(11., 0.), txt, 11.5, ink, width - 19.);
        if data.is_some() {
            glyph(
                ui,
                r.right_center() - vec2(15., 0.),
                icon::CARET_DOWN,
                11.,
                ink,
            );
        }
        let popup = resp.id.with("mix");
        if resp.clicked() {
            ui.memory_mut(|m| m.toggle_popup(popup));
        }
        popup::popup_below_widget(
            ui,
            popup,
            &resp,
            popup::PopupCloseBehavior::CloseOnClickOutside,
            |ui| self.mix_menu(ui),
        );
    }
}

#[test]
fn player_glow_survives_short_cells_and_small_windows() {
    let ctx = Context::default();
    install_theme(&ctx);
    let mut white = Mode::Light.palette(Color32::WHITE);
    white.customize(&Default::default(), Some("#ffffff"));
    white.apply(&ctx);
    let mut app = Mora::from_store(store::Store::open(None).unwrap(), String::new(), []);
    let viewport = rect(Pos2::ZERO, 900., 600.);
    for height in [42., 64., 95., 168.] {
        let r = Rect::from_center_size(viewport.center(), vec2(380., height));
        let out = ctx.run(
            RawInput {
                screen_rect: Some(viewport),
                ..Default::default()
            },
            |ctx| {
                CentralPanel::default().show(ctx, |ui| {
                    let mut cell = ui.new_child(UiBuilder::new().max_rect(r));
                    cell.set_clip_rect(block_clip("transport", r, ui.clip_rect()));
                    app.playback_keys(&mut cell, r.center(), true, 1.);
                });
            },
        );
        let shadow = out
            .shapes
            .iter()
            .find(|item| matches!(&item.shape, Shape::Rect(s) if s.blur_width > 8. && s.fill == Color32::WHITE.gamma_multiply(0.56)))
            .expect("play button glow");
        assert!(
            shadow
                .clip_rect
                .contains_rect(shadow.shape.visual_bounding_rect())
        );
        let dot = Rect::from_center_size(r.min + vec2(3., 10.), Vec2::splat(18.));
        assert!(block_clip("meta", r, viewport).contains_rect(dot));
    }
}
