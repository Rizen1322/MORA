use super::*;

impl Mora {
    pub(in crate::ui) fn full_player(&mut self, ctx: &Context) {
        CentralPanel::default()
            .frame(Frame::NONE.fill(BG))
            .show(ctx, |ui| {
                let bounds = ui.max_rect();
                let Some(t) = self.player.current() else {
                    return;
                };
                backdrop(ui, bounds, t, self.shell.tint);
                let top = rect(bounds.min, bounds.width(), 40.);
                shell::window_bar(ui, top);
                if icon_button(
                    ui,
                    top.left_center() + vec2(51., 5.),
                    "Свернуть плеер",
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
                    "Очередь",
                    icon::QUEUE,
                    22.,
                    self.shell.queue,
                )
                .clicked()
                {
                    self.shell.queue = !self.shell.queue;
                }
                if icon_button(
                    ui,
                    top.right_center() + vec2(-214., 5.),
                    "Оформление",
                    icon::PAINT_BRUSH,
                    20.,
                    false,
                )
                .clicked()
                {
                    self.shell.full = false;
                    self.navigate(Page::Settings);
                    return;
                }
                let source = if self.player.radio.is_some() {
                    "Моя волна"
                } else if t.entry.is_some() {
                    "Плейлист"
                } else {
                    match &t.source {
                        library::Source::Remote(kind, _) => kind.name(),
                        library::Source::Spotify(_) => "Spotify",
                        _ => "Медиатека",
                    }
                };
                for (name, y, font, c) in [
                    ("Играет из", 14., FontId::proportional(12.), TEXT),
                    (source, 33., font("bold", 13.), WHITE),
                ] {
                    ui.painter().text(
                        top.center_top() + vec2(0., y),
                        Align2::CENTER_CENTER,
                        name,
                        font,
                        c,
                    );
                }
                let side = if self.shell.queue {
                    (bounds.width() * 0.27).clamp(300., 370.)
                } else {
                    0.
                };
                let w = bounds.width() - side;
                let h = (bounds.height() - 74.).min(568.);
                let cover_visible = w >= 765.;
                let info_w = if cover_visible {
                    (w * 0.43).min(573.)
                } else {
                    (w - 32.).min(573.)
                };
                let cover_w = if cover_visible {
                    (w * 0.32).min(h * 0.86).min(440.)
                } else {
                    0.
                };
                let gap = if cover_visible {
                    (w * 0.083).min(111.)
                } else {
                    0.
                };
                let center = pos2(bounds.left() + w / 2., bounds.center().y + 14.);
                let content_left = center.x - (cover_w + info_w + gap) / 2.
                    + if cover_visible {
                        (w / 120.).min(12.)
                    } else {
                        0.
                    };
                if cover_visible {
                    let p = pos2(content_left, center.y - cover_w * 0.47);
                    let disc = pos2(p.x + cover_w / 2., p.y + cover_w * 0.29);
                    ui.painter().circle_filled(
                        disc,
                        cover_w * 0.395,
                        Color32::from_rgb(12, 30, 27),
                    );
                    for n in 0..36 {
                        ui.painter().circle_stroke(
                            disc,
                            cover_w * (0.14 + n as f32 * 0.0072),
                            Stroke::new(1_f32, MINT.gamma_multiply(0.13)),
                        );
                    }
                    let art = rect(p, cover_w, cover_w);
                    for i in 1..=12 {
                        ui.painter().rect_filled(
                            art.translate(vec2(0., 16.)).expand(i as f32 * 3.),
                            18 + i as u8 * 2,
                            Color32::from_black_alpha(9),
                        );
                    }
                    self.cover(ui, t, p, cover_w);
                }
                let r = rect(
                    pos2(content_left + cover_w + gap, center.y - h / 2.),
                    info_w,
                    h,
                );
                ui.painter().rect(
                    r,
                    28,
                    Color32::from_rgba_premultiplied(11, 12, 14, 247),
                    Stroke::new(1_f32, LINE),
                    StrokeKind::Inside,
                );
                let padding = (info_w / 16.).min(34.);
                let area = r.shrink(padding);
                let p = area.min;
                let badge = p + vec2(3., 10.);
                let loading = self.player.loading();
                let playing = !self.player.paused;
                ui.painter()
                    .circle_filled(badge, 7., MINT.gamma_multiply(0.14));
                ui.painter()
                    .circle_filled(badge, 3., if playing { MINT } else { MUTED });
                medium(
                    ui,
                    p + vec2(16., 10.),
                    if loading {
                        "Загрузка трека…"
                    } else if playing {
                        "Сейчас играет"
                    } else {
                        "Пауза"
                    },
                    12.,
                    TEXT,
                    area.width() - 15.,
                );
                let size = (info_w * 0.095)
                    .min(54.)
                    .min((h - padding - 411.) / 2.24)
                    .max(22.);
                let mut job = text::LayoutJob::simple(
                    t.title.to_string(),
                    font("display", size),
                    WHITE,
                    area.width(),
                );
                job.sections[0].format.extra_letter_spacing = -size * 0.055;
                job.sections[0].format.line_height = Some(size * 1.12);
                job.wrap.max_rows = 2;
                let title = ui.painter().layout_job(job);
                let title_height = title.size().y;
                ui.painter().galley(p + vec2(0., 31.), title, WHITE);
                let caption = if t.album.is_empty() {
                    t.artist.clone()
                } else {
                    format!("{} · {}", t.artist, t.album)
                };
                label(
                    ui,
                    p + vec2(0., (55. + title_height).min(h - padding - 357.)),
                    &caption,
                    (info_w / 29.).min(19.),
                    TEXT,
                    area.width(),
                );
                let seek = pos2(area.center().x, r.bottom() - 278.);
                self.transition_badge(ui, pos2(area.left(), seek.y - 35.), area.width());
                self.seekbar(ui, seek, area.width() - 96.);
                self.playback_keys(ui, seek + vec2(0., 55.), true);
                let line_y = r.bottom() - 173.;
                ui.painter()
                    .hline(area.x_range(), line_y, Stroke::new(1_f32, LINE));
                self.now_actions(ui, pos2(area.left() + 16., line_y + 25.), true);
                self.volume_keys(ui, pos2(area.right() - 117., line_y + 25.));
                if let Some(i) = player::next_index(
                    &self.player.queue,
                    self.player.index,
                    self.player.repeat,
                    false,
                ) {
                    let next = &self.player.queue[i];
                    let r = rect(pos2(area.left(), line_y + 54.), area.width(), 84.);
                    let response = hit(ui, r, "next-track", "Следующий трек");
                    card(ui, r, response.hovered());
                    self.cover(ui, next, r.min + vec2(13., 18.), 48.);
                    let p = r.min + vec2(73., 19.);
                    label(ui, p, "Далее", 11.5, MUTED, r.width() - 117.);
                    bold(
                        ui,
                        p + vec2(0., 21.),
                        &next.title,
                        14.,
                        WHITE,
                        r.width() - 117.,
                    );
                    label(
                        ui,
                        p + vec2(0., 43.),
                        &next.artist,
                        12.,
                        TEXT,
                        r.width() - 117.,
                    );
                    glyph(
                        ui,
                        r.right_center() - vec2(21., 0.),
                        icon::CARET_RIGHT,
                        14.,
                        MUTED,
                    );
                    if response.clicked() {
                        self.player.step(1);
                    }
                }
                if self.shell.queue {
                    let q = rect(
                        bounds.right_top() + vec2(-side, 52.),
                        side - 10.,
                        bounds.height() - 65.,
                    );
                    ui.scope_builder(UiBuilder::new().max_rect(q), |ui| self.queue_panel(ui));
                }
            });
    }

    pub(in crate::ui) fn transition_badge(&mut self, ui: &mut Ui, p: Pos2, w: f32) {
        let Some(local) = self.player.local.as_ref() else {
            return;
        };
        let Some(plan) = local.next_plan() else {
            return;
        };
        let start = plan["aExit"].as_f64().unwrap_or_default() as f32;
        let duration = plan["duration"].as_f64().unwrap_or_default();
        let eta = if local.transitioning {
            "сейчас".into()
        } else {
            format!("через {}", time((start - self.player.pos).max(0.)))
        };
        let txt = format!("{} · {:.1} с {eta}", discord::style(plan), duration);
        let width = (ui
            .painter()
            .layout_no_wrap(txt.clone(), font("bold", 11.5), GLOW)
            .size()
            .x
            + 44.)
            .min(w);
        let box_ = rect(p - vec2(0., 12.), width, 24.);
        let resp = hit(ui, box_, "transition", "Настроить AutoMix");
        ui.painter().rect(
            box_,
            12,
            GLOW.gamma_multiply(0.14),
            Stroke::new(1_f32, GLOW.gamma_multiply(0.32)),
            StrokeKind::Inside,
        );
        bold(ui, p + vec2(11., 0.), &txt, 11.5, GLOW, width - 33.);
        glyph(
            ui,
            box_.right_center() - vec2(15., 0.),
            icon::CARET_DOWN,
            11.,
            GLOW,
        );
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

fn backdrop(ui: &Ui, r: Rect, t: &Track, tint: Color32) {
    let key = Id::new("player-sleeve");
    let id = Id::new((&t.id, &t.cover, tint));
    let image = ui
        .data(|d| d.get_temp::<(Id, TextureHandle)>(key))
        .filter(|(k, _)| *k == id);
    let tex = if let Some((_, tex)) = image {
        tex
    } else {
        let cover = t
            .cover
            .as_ref()
            .filter(|s| !s.starts_with("subsonic:"))
            .and_then(
                |uri| match ui.ctx().try_load_image(uri, Default::default()) {
                    Ok(load::ImagePoll::Ready { image }) => Some(image),
                    _ => None,
                },
            );
        let mut pixels = vec![];
        for y in 0..12 {
            for x in 0..16 {
                let mut color = tint;
                if let Some(img) = &cover {
                    let u = (x * img.width() / 16).min(img.width() - 1);
                    let v = (y * img.height() / 12).min(img.height() - 1);
                    color = img[(u, v)];
                }
                let [r, g, b] =
                    [0, 1, 2].map(|i| (tint[i] as f32 * 0.06 + color[i] as f32 * 0.27) as u8);
                pixels.push(Color32::from_rgb(
                    r.saturating_add(5),
                    g.saturating_add(15),
                    b.saturating_add(14),
                ));
            }
        }
        let tex = ui.ctx().load_texture(
            "Player backdrop",
            ColorImage {
                size: [16, 12],
                pixels,
            },
            TextureOptions::LINEAR,
        );
        ui.data_mut(|d| d.insert_temp(key, (id, tex.clone())));
        tex
    };
    Image::new(&tex).paint_at(ui, r);
    for i in 0..48 {
        ui.painter().hline(
            r.x_range(),
            r.top() + i as f32,
            Stroke::new(1_f32, Color32::from_black_alpha((48 - i) * 2)),
        );
    }
}
