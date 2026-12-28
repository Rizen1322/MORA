use super::*;
mod export;

const TIMING: [f64; 7] = [0., 7.2, 7.9, 9.6, 9.5, 8.4, 0.];
const WHITE: Color32 = Color32::from_rgb(0xef, 0xf8, 0xf2);
const MUTED: Color32 = Color32::from_rgb(0xc9, 0xd8, 0xd0);

#[derive(Clone)]
pub(super) struct Review {
    year: i32,
    scene: usize,
    start: f64,
    pause: Option<f64>,
    save: Option<export::Save>,
}

fn colors(scene: usize) -> (Color32, Color32) {
    match scene {
        2 | 6 => (rgb(0xffd298), rgb(0x4a301a)),
        3 => (rgb(0xd3c4ff), rgb(0x322752)),
        4 => (rgb(0xa4ddfa), rgb(0x17364c)),
        _ => (rgb(0x92efc0), rgb(0x163d2e)),
    }
}

impl Review {
    pub(super) fn start(stats: &Statistics, ctx: &Context) -> Self {
        Self {
            year: *stats.years.keys().next_back().unwrap(),
            scene: 0,
            start: ctx.input(|i| i.time),
            pause: None,
            save: None,
        }
    }
    fn advance(&mut self, scene: usize, now: f64) {
        self.scene = scene.min(6);
        self.start = now;
        self.pause = None;
        self.save = None;
    }

    pub(super) fn show(&mut self, app: &mut Mora, ctx: &Context, stats: &Statistics) -> bool {
        let now = ctx.input(|i| i.time);
        let reduced = motion::reduced(ctx);
        let Some(year) = stats.years.get(&self.year) else {
            return true;
        };
        let duration = TIMING[self.scene];
        let mut elapsed = self.pause.unwrap_or(now) - self.start;
        if !reduced && duration > 0. && elapsed >= duration {
            self.advance(self.scene + 1, now);
            elapsed = 0.;
        }
        let scene = self.scene;
        let (ink, glow) = colors(scene);
        let mut close = false;
        let response = Modal::new(Id::new("year-review"))
            .frame(Frame::NONE)
            .backdrop_color(rgb(0x080e0c))
            .show(ctx, |ui| {
                let bounds = ui
                    .allocate_space(ctx.screen_rect().size() - vec2(36., 56.))
                    .1;
                let area = Rect::from_center_size(
                    bounds.center(),
                    vec2(bounds.width().min(1120.), bounds.height()),
                );
                let screen = ctx.screen_rect();
                let portrait = screen.width() < 640. && screen.height() > screen.width();
                let center = if portrait {
                    vec2(0.55, 0.25)
                } else {
                    vec2(0.68, 0.34)
                };
                radial(
                    ui,
                    screen.min + screen.size() * center,
                    screen.size() * 0.65,
                    glow,
                );
                let top = area.center_top() + vec2(0., 22.);
                glyph(ui, top - vec2(66., 0.), icon::VINYL_RECORD, 19., ink);
                ui.painter().text(
                    top - vec2(18., 0.),
                    Align2::CENTER_CENTER,
                    "M O R A",
                    font("bold", 16.),
                    WHITE,
                );
                ui.painter().text(
                    top + vec2(42., 0.),
                    Align2::CENTER_CENTER,
                    self.year.to_string(),
                    font("bold", 16.),
                    ink,
                );
                close = button(
                    ui,
                    area.left_top() + Vec2::splat(22.),
                    44.,
                    icon::X,
                    crate::i18n::tr("Закрыть", "Close"),
                    None,
                );
                if TIMING[scene] > 0. && !reduced {
                    let (ico, tip) = if self.pause.is_some() {
                        (icon::PLAY, crate::i18n::tr("Продолжить", "Continue"))
                    } else {
                        (icon::PAUSE, crate::i18n::tr("Пауза", "Pause"))
                    };
                    if button(ui, area.right_top() + vec2(-22., 22.), 44., ico, tip, None) {
                        if let Some(at) = self.pause.take() {
                            self.start += now - at;
                        } else {
                            self.pause = Some(now);
                        }
                    }
                }
                if scene > 0 {
                    let width = (area.width() + 5.) / 6.;
                    for (i, &interval) in TIMING.iter().enumerate().skip(1) {
                        let r = rect(
                            area.min + vec2((i - 1) as f32 * width, 44.),
                            width - 5.,
                            28.,
                        );
                        let progress = if i < scene || i == scene && (interval == 0. || reduced) {
                            1.
                        } else if i == scene {
                            (elapsed / interval).clamp(0., 1.) as f32
                        } else {
                            0.
                        };
                        let bar = Rect::from_center_size(r.center(), vec2(r.width(), 3.));
                        ui.painter().rect_filled(bar, 2, wash(48));
                        ui.painter()
                            .rect_filled(rect(bar.min, bar.width() * progress, 3.), 2, ink);
                        if hit(ui, r, ("chapter", i), "").clicked() {
                            self.advance(i, now);
                        }
                    }
                }
                let mut stage = area.shrink2(vec2((area.width() * 0.04).min(48.), 76.));
                let enter = motion::arrive(ctx, Id::new(("year-scene", scene)), 0., 0.6);
                let art = !portrait || stage.height() >= 470.;
                if art {
                    let (center, radius) = if portrait {
                        let h = (stage.height() * 0.36).min(stage.width() * 0.7);
                        let p = stage.center_top() + vec2(0., h * 0.52);
                        stage.min.y += h;
                        (p, h * 0.38)
                    } else {
                        let p = pos2(stage.right() - stage.width() * 0.21, stage.center().y);
                        let radius = (stage.height() * 0.42).min(stage.width() * 0.17);
                        stage.max.x -= stage.width() * 0.46;
                        (p, radius)
                    };
                    let reveal = motion::arrive(ctx, Id::new(("year-vinyl", scene)), 0., 0.95);
                    let dx = match scene {
                        2 => -42.,
                        3 => 48.,
                        5 => 50.,
                        _ => 28.,
                    };
                    let mut vinyl = ui.new_child(UiBuilder::new().id_salt("year-vinyl"));
                    vinyl.multiply_opacity(reveal);
                    record(
                        &vinyl,
                        center + vec2(dx, 20.) * (1. - reveal),
                        radius * (0.8 + 0.2 * reveal),
                        scene,
                        if reduced { 0. } else { elapsed as f32 },
                        ink,
                        glow,
                    );
                }
                if self.pause.is_none() && !reduced && (art || TIMING[scene] > 0.) {
                    ctx.request_repaint_after(Duration::from_millis(32));
                }
                let copy = stage.translate(vec2(0., 13. * (1. - enter)));
                let mut child =
                    ui.new_child(UiBuilder::new().id_salt(("story", scene)).max_rect(copy));
                child.multiply_opacity(enter);
                let card = self.content(&child, app, year, copy, ink);
                let center = area.center_bottom() - vec2(0., 23.);
                if scene == 0 {
                    if stats.years.len() > 1 {
                        let p = pos2(copy.left() + 73., copy.center().y + 136.);
                        ui.painter().text(
                            p,
                            Align2::CENTER_CENTER,
                            self.year.to_string(),
                            font("bold", 18.),
                            WHITE,
                        );
                        if let Some(&prev) = stats
                            .years
                            .range(..self.year)
                            .next_back()
                            .map(|(year, _)| year)
                            && button(
                                ui,
                                p - vec2(62., 0.),
                                44.,
                                icon::CARET_LEFT,
                                crate::i18n::tr("Предыдущий год", "Previous year"),
                                None,
                            )
                        {
                            self.year = prev;
                        }
                        if let Some(&next) = stats
                            .years
                            .range(self.year + 1..)
                            .next()
                            .map(|(year, _)| year)
                            && button(
                                ui,
                                p + vec2(62., 0.),
                                44.,
                                icon::CARET_RIGHT,
                                crate::i18n::tr("Следующий год", "Next year"),
                                None,
                            )
                        {
                            self.year = next;
                        }
                    }
                    if year.plays > 0 && button(ui, center, 192., crate::i18n::tr("Смотреть итоги", "View recap"), "", Some(ink))
                    {
                        self.advance(1, now);
                    }
                } else {
                    let end = scene == 6;
                    let playable = end
                        && year
                            .tracks
                            .iter()
                            .any(|(id, _)| app.tracks.iter().any(|t| t.id == *id && t.available));
                    let origin = center
                        - vec2(
                            if playable {
                                157.
                            } else if end {
                                79.
                            } else {
                                109.
                            },
                            0.,
                        );
                    if button(ui, origin, 44., icon::ARROW_LEFT, crate::i18n::tr("Назад", "Back"), None)
                        || ctx.input(|i| i.key_pressed(Key::ArrowLeft))
                    {
                        self.advance(scene - 1, now);
                    }
                    if !end
                        && (button(
                            ui,
                            center + vec2(109., 0.),
                            44.,
                            icon::ARROW_RIGHT,
                            crate::i18n::tr("Дальше", "Next"),
                            None,
                        ) || ctx.input(|i| i.key_pressed(Key::ArrowRight)))
                    {
                        self.advance(scene + 1, now);
                    }
                    let text = match self.save.as_ref().map(|save| save.get()) {
                        Some(None) => crate::i18n::tr("Сохранение…", "Saving…"),
                        Some(Some(Ok(true))) => crate::i18n::tr("Сохранено", "Saved"),
                        Some(Some(Err(err))) => {
                            let message = ui.painter().text(
                                center - vec2(0., 40.),
                                Align2::CENTER_CENTER,
                                crate::i18n::tr("Не удалось сохранить карточку", "Could not save card"),
                                font("medium", 14.),
                                WHITE,
                            );
                            ui.interact(message, Id::new("card-error"), Sense::hover())
                                .on_hover_text(err);
                            crate::i18n::tr("Повторить", "Retry")
                        }
                        _ => crate::i18n::tr("Сохранить", "Save"),
                    };
                    if button(
                        ui,
                        origin + vec2(if playable { 267. } else { 109. }, 0.),
                        146.,
                        text,
                        "",
                        None,
                    ) && self.save.as_ref().is_none_or(|s| s.get().is_some())
                    {
                        self.pause.get_or_insert(now);
                        self.save = Some(card.save(ctx, self.year, scene));
                    }
                    if playable
                        && button(
                            ui,
                            origin + vec2(109., 0.),
                            146.,
                            crate::i18n::tr("Слушать топ", "Play top tracks"),
                            "",
                            Some(ink),
                        )
                    {
                        let tracks: Vec<_> = year
                            .tracks
                            .iter()
                            .filter_map(|(id, _)| {
                                app.tracks
                                    .iter()
                                    .find(|t| t.id == *id && t.available)
                                    .cloned()
                            })
                            .collect();
                        if !tracks.is_empty() {
                            app.player.start(tracks, 0);
                            close = true;
                        }
                    }
                }
            });
        close || response.should_close()
    }

    fn content(&self, ui: &Ui, app: &Mora, data: &Totals, r: Rect, ink: Color32) -> export::Card {
        let scene = self.scene;
        let max = data.months.iter().max().copied().unwrap_or_default();
        let best = data.months.iter().position(|v| *v == max).unwrap();
        let favorite = data
            .tracks
            .first()
            .and_then(|(id, n)| app.tracks.iter().find(|t| &t.id == id).map(|t| (t, *n)));
        let (title, feature, detail) = match scene {
            0 => (
                crate::i18n::tr("Итоги года", "Year in review"),
                self.year.to_string(),
                if data.plays > 0 {
                    crate::i18n::tr("Ваш музыкальный год в MORA", "Your year in music on MORA").to_owned()
                } else {
                    crate::i18n::tr("За этот год пока нет прослушиваний в MORA", "No plays on MORA this year yet").to_owned()
                },
            ),
            1 => (
                crate::i18n::tr("Время с музыкой", "Listening time"),
                if data.ms >= 60_000 {
                    crate::i18n::format_tr!("{} мин", "{} min", data.ms / 60_000)
                } else if data.ms >= 1000 {
                    crate::i18n::format_tr!("{} сек", "{} sec", data.ms / 1000)
                } else {
                    crate::i18n::tr("< 1 сек", "< 1 sec").to_owned()
                },
                crate::i18n::format_tr!("Прослушиваний · {}", "Plays · {}", data.plays),
            ),
            2 => {
                if let Some((track, count)) = favorite {
                    (
                        crate::i18n::tr("Трек на повторе", "On repeat"),
                        track.title.clone(),
                        crate::i18n::format_tr!("{} · {count} просл.", "{} · {count} plays", track.artist),
                    )
                } else {
                    (
                        crate::i18n::tr("Трек на повторе", "On repeat"),
                        String::new(),
                        crate::i18n::tr("Нет треков из медиатеки", "No tracks from your library").into(),
                    )
                }
            }
            3 => (crate::i18n::tr("Топ треков", "Top tracks"), String::new(), String::new()),
            4 => (
                crate::i18n::tr("Топ артистов", "Top artists"),
                data.artists
                    .first()
                    .map_or_else(String::new, |v| v.0.clone()),
                String::new(),
            ),
            5 => (
                crate::i18n::tr("Ритм года", "Rhythm of the year"),
                crate::i18n::label(MONTHS[best]).into(),
                crate::i18n::format_tr!("Самый музыкальный месяц · {}", "Most active month · {}", total(max)),
            ),
            _ => (
                crate::i18n::tr("Ваш год в MORA", "Your year on MORA"),
                self.year.to_string(),
                crate::i18n::format_tr!("Разных треков · {}", "Unique tracks · {}", data.unique),
            ),
        };
        let width = r.width();
        let heading = if scene == 0 {
            (width * 0.128).clamp(34., 72.)
        } else {
            (width * 0.08).clamp(23., 39.)
        };
        let list = matches!(scene, 3 | 4);
        let h: f32 = match scene {
            0 => 216.,
            2 => 324.,
            3 => 266.,
            4 => 305.,
            5 | 6 => 250.,
            _ => 180.,
        };
        let mut p = r.left_center() - vec2(0., h.min(r.height()) / 2.);
        let mut lines = vec![];
        fit(ui, p + vec2(0., heading / 2.), title, heading, WHITE, width);
        p.y += heading + 12.;
        if !feature.is_empty() {
            let size = (width * 0.145).clamp(35., 80.);
            let counter;
            let value = if scene == 1 && data.ms >= 60_000 {
                let progress = motion::arrive(ui.ctx(), ui.id().with("minutes"), 0.15, 0.9);
                counter = crate::i18n::format_tr!("{:.0} мин", "{:.0} min", (data.ms / 60_000) as f32 * progress);
                &counter
            } else {
                &feature
            };
            fit(ui, p + vec2(0., size / 2.), value, size, ink, width);
            p.y += size + 8.;
        }
        if !detail.is_empty() {
            let hint = wrapped(ui, &detail, FontId::proportional(17.), MUTED, width, 22.);
            let height = hint.size().y;
            ui.painter().galley(p, hint, MUTED);
            p.y += height + 12.;
            lines.push(detail);
        }
        if scene == 2
            && let Some((track, _)) = favorite
        {
            app.cover(ui, track, p, (r.bottom() - p.y).clamp(34., 155.));
        }
        if scene == 5 {
            let width = width / 12.;
            for (i, &n) in data.months.iter().enumerate() {
                let height = (56. * n as f32 / max.max(1) as f32).max(1.);
                let pos = p + vec2(width * i as f32, 56.);
                ui.painter().rect_filled(
                    rect(pos - vec2(0., height), width - 4., height),
                    4,
                    if n == max {
                        ink
                    } else {
                        ink.gamma_multiply(0.38)
                    },
                );
                ui.painter().text(
                    pos + vec2((width - 4.) / 2., 12.),
                    Align2::CENTER_CENTER,
                    crate::i18n::label(SHORT[i]),
                    FontId::proportional(10.),
                    MUTED,
                );
            }
        }
        if list {
            let items = if scene == 3 {
                &data.tracks
            } else {
                &data.artists
            };
            for (idx, (id, n)) in items.iter().take(5).enumerate() {
                let height = if scene == 3 { 43. } else { 32. };
                let item = p + vec2(0., (idx as f32 + 0.5) * height);
                ui.painter().hline(
                    item.x..=item.x + width,
                    item.y + height / 2.,
                    Stroke::new(1_f32, wash(24)),
                );
                medium(ui, item, &format!("{:02}", idx + 1), 12., ink, 25.);
                let name = if scene == 3 {
                    if let Some(t) = app.tracks.iter().find(|t| t.id == *id) {
                        app.cover(ui, t, item + vec2(27., -19.), 38.);
                        let artist = if t.artist.is_empty() {
                            crate::i18n::tr("Неизвестный артист", "Unknown artist")
                        } else {
                            t.artist.as_str()
                        };
                        medium(
                            ui,
                            item + vec2(74., -8.),
                            &t.title,
                            14.,
                            WHITE,
                            width - 128.,
                        );
                        label(ui, item + vec2(74., 9.), artist, 12., MUTED, width - 128.);
                        format!("{} · {}", t.title, artist)
                    } else {
                        continue;
                    }
                } else {
                    medium(ui, item + vec2(27., 0.), id, 15., WHITE, width - 82.);
                    id.clone()
                };
                ui.painter().text(
                    item + vec2(width, 0.),
                    Align2::RIGHT_CENTER,
                    n.to_string(),
                    FontId::proportional(13.),
                    MUTED,
                );
                lines.push(if scene == 3 {
                    name
                } else {
                    crate::i18n::format_tr!("{name} · {n} просл.", "{name} · {n} plays")
                });
            }
        }
        if scene == 6 {
            for (i, (title, n)) in [
                (crate::i18n::tr("Дней с музыкой", "Listening days"), data.active_days),
                (crate::i18n::tr("Дней подряд", "Day streak"), data.streak),
            ]
            .into_iter()
            .enumerate()
            {
                let w = (width / 2.).min(146.);
                let col = p + vec2(i as f32 * w, 13.);
                label(ui, col, title, 13., MUTED, w - 4.);
                bold(ui, col + vec2(0., 25.), &n.to_string(), 24., WHITE, w - 4.);
            }
            lines = vec![
                crate::i18n::format_tr!("Разных треков · {}", "Unique tracks · {}", data.unique),
                crate::i18n::format_tr!("Дней с музыкой · {}", "Listening days · {}", data.active_days),
                crate::i18n::format_tr!("Дней подряд · {}", "Day streak · {}", data.streak),
                crate::i18n::format_tr!("Время с музыкой · {}", "Listening time · {}", total(data.ms)),
            ];
        }
        export::Card {
            title,
            feature,
            lines,
        }
    }
}

fn button(ui: &Ui, p: Pos2, w: f32, title: &str, tip: &str, primary: Option<Color32>) -> bool {
    let r = Rect::from_center_size(p, vec2(w, 44.));
    let resp = hit(ui, r, (title, tip), tip);
    let r = r.shrink(motion::press(&resp));
    let bg = blend(
        primary.unwrap_or(rgb(0x080e0c)),
        WHITE,
        motion::hover(&resp) * 0.12,
    );
    ui.painter()
        .rect(r, 22, bg, Stroke::new(1_f32, wash(46)), StrokeKind::Inside);
    let fg = if primary.is_some() {
        rgb(0x09140e)
    } else {
        WHITE
    };
    ui.painter().text(
        p,
        Align2::CENTER_CENTER,
        title,
        if w < 50. {
            FontId::proportional(20.)
        } else {
            font("bold", 14.)
        },
        fg,
    );
    resp.clicked()
}

fn radial(ui: &Ui, center: Pos2, radius: Vec2, glow: Color32) {
    let mut mesh = Mesh::default();
    mesh.colored_vertex(center, glow);
    for i in 0..64 {
        let (s, c) = (i as f32 * std::f32::consts::TAU / 64.).sin_cos();
        mesh.colored_vertex(center + vec2(c, s) * radius, Color32::TRANSPARENT);
        mesh.add_triangle(0, i + 1, (i + 1) % 64 + 1);
    }
    ui.painter().add(Shape::mesh(mesh));
}

// Project concentric grooves onto a tilted disc, keeping all rings in one mesh.
fn record(
    ui: &Ui,
    center: Pos2,
    radius: f32,
    scene: usize,
    time: f32,
    ink: Color32,
    glow: Color32,
) {
    let (a, b) = match scene {
        2 => (43., 26.),
        3 => (14., 45.),
        4 => (-26., -30.),
        5 => (51., -21.),
        _ => (28., -26.),
    };
    let phase = 0.5 - 0.5 * (time * std::f32::consts::PI / 12.).cos();
    let (sx, cx) = (a + phase * 18.).to_radians().sin_cos();
    let (sy, cy) = (b - phase * 30.).to_radians().sin_cos();
    let (sz, cz) = (-24. + phase * 76.).to_radians().sin_cos();
    radial(ui, center, Vec2::splat(radius * 1.9), glow);
    let project = |x: f32, y: f32, z: f32| {
        let (x, y) = (x * cz - y * sz, x * sz + y * cz);
        let (x, z) = (cy * x + sy * z, -sy * x + cy * z);
        let (y, z) = (cx * y - sx * z, sx * y + cx * z);
        center + vec2(x, y) * (760. / (760. - z))
    };
    let mut disc = Mesh::default();
    let mut row = 0;
    let mut ring = |r: f32, z: f32, base: Color32, shine: bool| {
        for i in 0..96 {
            let theta = i as f32 * std::f32::consts::TAU / 96.;
            let (y, x) = theta.sin_cos();
            let color = if shine {
                let beam = (theta * 2. + time * 0.15 - 1.).cos().max(0.).powi(8);
                blend(base, ink, beam * 0.38 + (-x - y).max(0.) * 0.14)
            } else {
                base
            };
            disc.colored_vertex(project(x * r, y * r, z), color);
            if row != 0 {
                let a = (row - 1) * 96 + i;
                let b = (row - 1) * 96 + (i + 1) % 96;
                disc.add_triangle(a, b, a + 96);
                disc.add_triangle(a + 96, b, b + 96);
            }
        }
        row += 1;
    };
    let black = rgb(0x080e0c);
    for i in 0..18 {
        ring(
            radius,
            i as f32 * 1.5 - 27.,
            if i % 2 == 0 {
                glow
            } else {
                blend(ink, black, 0.66)
            },
            false,
        );
    }
    ring(radius, 0., ink, false);
    let rings = (radius / 3.5).max(8.) as usize;
    for i in 0..rings {
        let r = radius * (1. - (i + 1) as f32 / rings as f32 * 0.8);
        let base = blend(black, glow, 0.45 + 0.55 * (1. - r / radius));
        ring(
            r,
            0.,
            if i % 2 == 0 {
                base
            } else {
                blend(base, ink, 0.13)
            },
            true,
        );
    }
    for (r, color) in [
        (0.19, glow),
        (0.06, glow),
        (0.05, ink),
        (0.03, ink),
        (0.025, black),
        (0., black),
    ] {
        ring(radius * r, 0., color, false);
    }
    ui.painter().add(Shape::mesh(disc));
}
