//! The six-step setup guide can be reopened without resetting the profile.
use super::*;
use crate::i18n::tr;
mod visuals;
#[derive(Clone, Copy, PartialEq, Hash)]
enum SourceStep {
    Choice,
    Yandex,
    Spotify,
    Files,
    Connected,
}

pub(super) struct Guide {
    step: usize,
    source: SourceStep,
    linked: Option<usize>,
    imported_likes: bool,
    saved: usize,
    mixing: usize,
    theme: Mode,
    chosen: Vec<String>,
    error: String,
}

fn modes() -> [(&'static str, &'static str); 3] {
    [
        (
            tr("AutoMix · DJ-переходы", "AutoMix · DJ transitions"),
            tr(
                "DJ-переходы с подбором темпа, тональности и приёма.",
                "DJ transitions tailored to tempo and key.",
            ),
        ),
        (
            tr("Кроссфейд", "Crossfade"),
            tr(
                "Только плавная смена громкости.",
                "A smooth fade between tracks.",
            ),
        ),
        (
            tr("Без сведения", "No mixing"),
            tr(
                "Трек за треком, без наложения.",
                "One track at a time, with no overlap.",
            ),
        ),
    ]
}

impl Mora {
    pub(super) fn open_guide(&mut self) {
        self.shell.prefs.guide = Some(Guide {
            step: 0,
            source: SourceStep::Choice,
            linked: None,
            imported_likes: false,
            saved: 0,
            mixing: if self.player.mix["enabled"] == true {
                0
            } else if self.player.mix["crossfadeEnabled"] == true {
                1
            } else {
                2
            },
            theme: self.shell.mode,
            chosen: vec![],
            error: String::new(),
        });
    }

    pub(super) fn guide_panel(&mut self, ctx: &Context) {
        let Some(mut guide) = self.shell.prefs.guide.take() else {
            return;
        };
        let screen = ctx.screen_rect();
        let id = Id::new("setup-guide");
        let previous = palette(ctx);
        let mut dark = Mode::Dark.palette(Color32::BLACK);
        dark.accent = rgb(0xf0f0f0);
        dark.soft = Color32::WHITE;
        dark.on_accent = rgb(0x101010);
        ctx.data_mut(|d| d.insert_temp(Id::new("mora-palette"), dark));
        let mut close = false;
        let modal = Modal::new(id)
            .frame(Frame::NONE.fill(rgb(0x101010)))
            .area(Modal::default_area(id).anchor(Align2::LEFT_TOP, Vec2::ZERO))
            .show(ctx, |ui| {
                ui.spacing_mut().item_spacing = Vec2::ZERO;
                ui.set_min_size(screen.size());
                ui.set_max_size(screen.size());
                let page = Rect::from_min_size(ui.min_rect().min, screen.size());
                visuals::backdrop(ui, page, guide.step == 0, self);
                let top = row(ui, page.width(), 48.);
                shell::window_bar(ui, top);
                let w = (page.width() * 0.86).min(1088.);
                let footer = if page.height() <= 630. { 45. } else { 61. };
                let h = page.height() - 48. - footer;
                ScrollArea::vertical()
                    .id_salt(("guide", guide.step, guide.source))
                    .auto_shrink([false, false])
                    .max_height(h)
                    .show(ui, |ui| {
                        let step = guide.step;
                        let content = rect(
                            ui.next_widget_position() + vec2((page.width() - w) / 2., 0.),
                            w,
                            h,
                        );
                        ui.scope_builder(UiBuilder::new().id_salt(step).max_rect(content), |ui| {
                            ui.set_width(w);
                            let reveal = motion::arrive(
                                ctx,
                                id.with(("stage", step, guide.source)),
                                0.,
                                0.38,
                            );
                            ui.multiply_opacity(reveal);
                            let measurement = id.with((step, guide.source, w.to_bits()));
                            let actual =
                                ctx.data(|d| d.get_temp::<f32>(measurement)).unwrap_or(320.);
                            let gap = ((h - actual) * 0.5).max(12.);
                            ui.add_space(gap + 11. * (1. - reveal));
                            let start = ui.next_widget_position().y;
                            close |= guide.stage(self, ui);
                            let height = ui.next_widget_position().y - start;
                            if (height - actual).abs() > 1. {
                                ctx.data_mut(|d| d.insert_temp(measurement, height));
                                ctx.request_repaint();
                            }
                            ui.add_space(24.);
                        });
                    });
                let bottom = rect(page.left_bottom() - vec2(0., footer), page.width(), footer);
                ui.painter()
                    .hline(bottom.x_range(), bottom.top(), Stroke::new(1_f32, wash(56)));
                if guide.step > 0
                    && solid_button(
                        ui,
                        rect(
                            bottom.left_center() + vec2(page.width() * 0.05, -17.),
                            106.,
                            34.,
                        ),
                        "back",
                        icon::ARROW_LEFT,
                        tr("Назад", "Back"),
                        false,
                        true,
                    )
                {
                    if guide.step == 1 && guide.source != SourceStep::Choice {
                        guide.cancel_login(self);
                        guide.source = SourceStep::Choice;
                    } else {
                        guide.step -= 1;
                    }
                    guide.error.clear();
                }
                let p = bottom.right_center() - vec2(page.width() * 0.05 + 76., 0.);
                for i in 0..6 {
                    let x = p.x - 50. + i as f32 * 7.;
                    ui.painter().vline(
                        x,
                        p.y - 5. ..=p.y + 5.,
                        Stroke::new(
                            2_f32,
                            if i <= guide.step {
                                dark.primary
                            } else {
                                wash(48)
                            },
                        ),
                    );
                }
                display(
                    ui,
                    p,
                    &format!("0{}", guide.step + 1),
                    19.,
                    dark.primary,
                    40.,
                );
                medium(ui, p + vec2(36., 2.), "— 06", 12., dark.text, 44.);
            });
        ctx.data_mut(|d| d.insert_temp(Id::new("mora-palette"), previous));
        if close || modal.should_close() {
            guide.cancel_login(self);
        } else {
            self.shell.prefs.guide = Some(guide);
        }
    }
}

impl Guide {
    fn cancel_login(&self, app: &mut Mora) {
        match self.source {
            SourceStep::Yandex => app.ya_account.cancel(),
            SourceStep::Spotify if app.sp.logging_in() => app.cancel_spotify_login(),
            _ => {}
        }
    }

    fn stage(&mut self, app: &mut Mora, ui: &mut Ui) -> bool {
        let w = ui.available_width();
        match self.step {
            0 => {
                let width = (w - (ui.ctx().screen_rect().width() * 0.03).clamp(16., 52.)) * 0.465;
                visuals::intro(ui, width);
                copy(
                    ui,
                    tr(
                        "Твоя музыка и плавные переходы\nмежду треками.",
                        "Your music, with smooth transitions\nbetween tracks.",
                    ),
                    width,
                );
                return ui
                    .scope_builder(
                        UiBuilder::new().max_rect(rect(ui.next_widget_position(), width, 120.)),
                        |ui| {
                            actions(ui, |ui| {
                                if button(ui, tr("Начать настройку", "Start setup"), true, true)
                                {
                                    self.step += 1;
                                }
                                button(ui, tr("Вернуться в плеер", "Back to player"), false, true)
                            })
                        },
                    )
                    .inner;
            }
            1 => self.source_stage(app, ui),
            2 => {
                self.mix_stage(ui);
                if actions(ui, |ui| {
                    button(ui, tr("Продолжить", "Continue"), true, true)
                }) {
                    app.player.mix["enabled"] = json!(self.mixing == 0);
                    app.player.mix["crossfadeEnabled"] = json!(self.mixing != 2);
                    app.player.update_mix();
                    app.save_settings();
                    self.step += 1;
                }
            }
            3 => self.first_likes(app, ui),
            4 => {
                heading(ui, tr("Оформление плеера", "Player appearance"));
                copy(
                    ui,
                    tr(
                        "Выбери тему. Её можно поменять в настройках.",
                        "Pick a theme. You can change it later in Settings.",
                    ),
                    730.,
                );
                ui.add_space(22.);
                visuals::themes(ui, &mut self.theme);
                if actions(ui, |ui| {
                    button(ui, tr("Продолжить", "Continue"), true, true)
                }) {
                    app.shell.mode = self.theme;
                    app.save_settings();
                    self.step += 1;
                }
            }
            _ => {
                heading(ui, tr("Можно слушать.", "Ready to listen."));
                copy(
                    ui,
                    tr(
                        "Первые настройки на месте. Всё можно изменить позже в MORA.",
                        "You’re all set. You can change these settings later in MORA.",
                    ),
                    730.,
                );
                ui.add_space(20.);
                let r = row(ui, w, 24.);
                glyph(
                    ui,
                    r.left_center() + vec2(10., 0.),
                    icon::WAVEFORM,
                    20.,
                    Color32::WHITE,
                );
                let mut summary = modes()[self.mixing].0.to_owned();
                if self.saved > 0 {
                    summary.push_str(&crate::i18n::format_tr!(
                        "  ·  В «Любимом» · {}",
                        "  ·  In Favorites · {}",
                        self.saved
                    ));
                }
                medium(
                    ui,
                    r.left_center() + vec2(30., 0.),
                    &summary,
                    16.,
                    Color32::WHITE,
                    w - 30.,
                );
                return actions(ui, |ui| {
                    button(ui, tr("Открыть плеер", "Open player"), true, true)
                });
            }
        }
        false
    }

    fn source_stage(&mut self, app: &mut Mora, ui: &mut Ui) {
        let connected = app.store.accounts.yandex.is_some();
        if self.source == SourceStep::Yandex && !app.ya_account.expanded {
            self.source = if connected {
                SourceStep::Connected
            } else {
                SourceStep::Choice
            };
        }
        match self.source {
            SourceStep::Choice => {
                heading(ui, tr("Откуда слушать музыку?", "Where’s your music?"));
                copy(
                    ui,
                    tr(
                        "Подключи Яндекс Музыку с Плюсом или Spotify Premium. Можно также добавить свои файлы.",
                        "Connect Yandex Music with a Plus subscription or Spotify Premium. You can also add your own files.",
                    ),
                    735.,
                );
                actions(ui, |ui| {
                    if button(
                        ui,
                        if connected {
                            tr("Яндекс уже подключён", "Yandex already connected")
                        } else {
                            tr("Подключить Яндекс", "Connect Yandex")
                        },
                        true,
                        true,
                    ) {
                        if connected {
                            self.source = SourceStep::Connected;
                        } else {
                            app.ya_account.open(app.ya_login.saved);
                            self.source = SourceStep::Yandex;
                        }
                    }
                    let spotify = if app.player.spotify.is_some() {
                        tr("Spotify уже подключён", "Spotify already connected")
                    } else {
                        tr("Подключить Spotify", "Connect Spotify")
                    };
                    if button(ui, spotify, false, !app.sp.logging_in()) {
                        self.source = SourceStep::Spotify;
                    }
                    if button(ui, tr("Не сейчас", "Not now"), false, true) {
                        self.source = SourceStep::Files;
                    }
                });
            }
            SourceStep::Yandex => {
                heading(ui, tr("Подключим Яндекс", "Connect Yandex"));
                app.yandex_source(ui);
            }
            SourceStep::Spotify => {
                if app.player.spotify.is_some() {
                    heading(ui, tr("Spotify подключён", "Spotify connected"));
                    if actions(ui, |ui| {
                        button(ui, tr("Продолжить", "Continue"), true, true)
                    }) {
                        self.step += 1;
                    }
                } else {
                    heading(ui, tr("Подключим Spotify", "Connect Spotify"));
                    ui.add_space(12.);
                    app.spotify_sign_in(ui);
                }
            }
            SourceStep::Connected => {
                heading(ui, tr("Яндекс подключён", "Yandex connected"));
                copy(
                    ui,
                    tr(
                        "Можно добавить «Мне нравится» в MORA. Импорт идёт в фоне, в Яндексе ничего не изменится.",
                        "Import your liked tracks into MORA in the background. Nothing changes in Yandex Music.",
                    ),
                    730.,
                );
                actions(ui, |ui| {
                    if !self.imported_likes
                        && button(
                            ui,
                            tr("Подтянуть лайки из Яндекса", "Import likes from Yandex"),
                            false,
                            app.pending.is_none(),
                        )
                    {
                        app.results.clear();
                        app.yandex_likes = None;
                        app.load_yandex_likes(true);
                        self.imported_likes = true;
                    }
                    if button(ui, tr("Продолжить", "Continue"), true, true) {
                        self.step += 1;
                    }
                });
                if self.imported_likes {
                    note(ui, &app.status, rgb(0xbcbcbc));
                }
            }
            SourceStep::Files => {
                heading(
                    ui,
                    tr("Твои файлы\nтоже играют", "Play your own\nfiles too"),
                );
                copy(
                    ui,
                    tr(
                        "Укажи папку с музыкой. MORA добавит треки в медиатеку, а файлы останутся на месте.",
                        "Choose a music folder. MORA will add tracks to your library and leave the files where they are.",
                    ),
                    735.,
                );
                let pending = !app.imports.is_empty() || app.picker.is_some();
                let count = self
                    .linked
                    .map_or(0, |n| app.tracks.len().saturating_sub(n));
                if count > 0 || pending {
                    ui.add_space(10.);
                    let state = if pending {
                        tr("Добавляем в фоне", "Adding in the background")
                    } else {
                        tr("Добавлено", "Added")
                    };
                    note(
                        ui,
                        &format!("{state} · {}", home::count_text(count)),
                        rgb(0xbcbcbc),
                    );
                }
                actions(ui, |ui| {
                    if count == 0
                        && button(
                            ui,
                            tr("Указать папку с локальной музыкой", "Choose a music folder"),
                            true,
                            !pending,
                        )
                    {
                        self.linked = Some(app.tracks.len());
                        app.choose_music(ui.ctx(), true);
                    }
                    if button(
                        ui,
                        if count > 0 {
                            tr("Продолжить", "Continue")
                        } else {
                            tr("Продолжить без папки", "Continue without a folder")
                        },
                        count > 0,
                        app.picker.is_none(),
                    ) {
                        self.step += 1;
                    }
                });
            }
        }
    }

    fn mix_stage(&mut self, ui: &mut Ui) {
        let w = ui.available_width();
        let gap = (ui.ctx().screen_rect().width() * 0.06).min(104.);
        let width = (w - gap) / 1.86;
        let start = ui.next_widget_position();
        let heading_size = (ui.ctx().screen_rect().width() * 0.0465).min(71.);
        let height = (heading_size * 1.07) * 4.;
        let r = row(ui, w, height);
        for (i, text) in tr(
            "Как\nпереходить\nмежду\nтреками?",
            "How\nshould\ntracks\nflow?",
        )
        .lines()
        .enumerate()
        {
            title_line(
                ui,
                r.min + vec2(0., (i as f32 + 0.5) * height / 4.),
                text,
                heading_size,
                width,
            );
        }
        ui.add_space(18.);
        for (i, (name, hint)) in modes().into_iter().enumerate() {
            let r = row(ui, width, 67.);
            let response = hit(ui, r, ("mix-mode", i), name);
            if response.clicked() {
                self.mixing = i;
            }
            let active = self.mixing == i;
            let c = blend(rgb(0x999999), Color32::WHITE, motion::hover(&response));
            let p = r.left_center() + vec2(13., 0.);
            ui.painter()
                .circle(p, 8., rgb(0x3c3c3c), Stroke::new(1_f32, c));
            if active {
                ui.painter().circle_filled(p, 5., Color32::WHITE);
            }
            bold(
                ui,
                p + vec2(24., -10.),
                name,
                15.,
                Color32::WHITE,
                width - 37.,
            );
            label(
                ui,
                p + vec2(24., 11.),
                hint,
                12.,
                rgb(0xbcbcbc),
                width - 37.,
            );
            ui.painter()
                .hline(r.x_range(), r.bottom(), Stroke::new(1_f32, wash(54)));
        }
        let p = start + vec2(width + gap, (height + 285.) * 0.5);
        visuals::diagram(ui, p, width * 0.86, self.mixing);
    }

    fn first_likes(&mut self, app: &mut Mora, ui: &mut Ui) {
        let w = ui.available_width();
        let r = row(ui, w, 63.);
        title_line(
            ui,
            r.left_center(),
            tr("Что поставить первым?", "What should play first?"),
            52.,
            w,
        );
        copy(
            ui,
            tr(
                "Выбери треки для «Любимого» и радио MORA. Эти лайки останутся только в MORA.",
                "Pick tracks for Favorites and MORA radio. Your likes stay in MORA.",
            ),
            610.,
        );
        ui.add_space(34.);
        let picks = app
            .tracks
            .iter()
            .filter(|t| t.available && t.collected() && t.reaction == 0)
            .take(8)
            .collect::<Vec<_>>();
        if picks.is_empty() {
            if button(
                ui,
                tr("Выбрать папку с музыкой", "Select a music folder"),
                false,
                app.picker.is_none(),
            ) {
                app.choose_music(ui.ctx(), true);
            }
        } else {
            let size = ((w - 112.) / 8.).min(118.);
            let row = row(ui, w, size + 45.);
            let mut active = picks[0];
            for (i, t) in picks.iter().copied().enumerate() {
                let p = row.min + vec2(5. + i as f32 * (size + 10.), 0.);
                let response = hit(
                    ui,
                    rect(p, size, size),
                    ("pick", &t.id),
                    &format!("{} · {}", t.artist, t.title),
                );
                if response.hovered() || response.has_focus() {
                    active = t;
                }
                if response.clicked() {
                    if let Some(i) = self.chosen.iter().position(|key| key == &t.id) {
                        self.chosen.remove(i);
                    } else {
                        self.chosen.push(t.id.clone());
                    }
                }
                visuals::record(
                    ui,
                    p,
                    size,
                    i,
                    self.chosen.contains(&t.id),
                    motion::hover(&response),
                    app.cover_uri(ui, t).as_deref(),
                );
            }
            let p = row.left_bottom() - vec2(0., 13.);
            let title = ui.painter().layout_no_wrap(
                active.title.clone(),
                font("bold", 14.),
                Color32::WHITE,
            );
            let width = title.size().x.min(w * 0.65) + 8.;
            bold(ui, p, &active.title, 14., Color32::WHITE, width);
            label(
                ui,
                p + vec2(width, 0.),
                &active.artist,
                14.,
                rgb(0xbcbcbc),
                w - width,
            );
        }
        if !self.error.is_empty() {
            note(ui, &self.error, rgb(0xffaaaa));
        }
        let caption = if self.chosen.is_empty() {
            tr("Продолжить", "Continue").to_owned()
        } else {
            crate::i18n::format_tr!("Сохранить · {}", "Save · {}", self.chosen.len())
        };
        ui.add_space(12.);
        ui.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing = Vec2::splat(10.);
            if button(ui, &caption, true, true) {
                self.error.clear();
                while let Some(id) = self.chosen.last() {
                    // Guide picks are local. They must not be queued for provider sync.
                    if let Err(e) = app.store.react(id, 1) {
                        self.error = e.to_string();
                        break;
                    }
                    for t in app
                        .tracks
                        .iter_mut()
                        .chain(&mut app.player.queue)
                        .chain(&mut app.results)
                        .filter(|t| t.id == *id)
                    {
                        t.reaction = 1;
                        t.liked_at = store::now();
                    }
                    app.shell.home_stamp = None;
                    self.chosen.pop();
                    self.saved += 1;
                }
                if self.error.is_empty() {
                    self.step += 1;
                }
            } else if !self.chosen.is_empty()
                && button(
                    ui,
                    tr(
                        "Продолжить без этих треков",
                        "Continue without these tracks",
                    ),
                    false,
                    true,
                )
            {
                self.chosen.clear();
                self.step += 1;
            }
        });
    }
}

fn actions<T>(ui: &mut Ui, body: impl FnOnce(&mut Ui) -> T) -> T {
    ui.add_space(if ui.ctx().screen_rect().height() <= 630. {
        15.
    } else {
        27.
    });
    ui.horizontal_wrapped(|ui| {
        ui.spacing_mut().item_spacing = Vec2::splat(10.);
        body(ui)
    })
    .inner
}

fn button(ui: &mut Ui, text: &str, primary: bool, enabled: bool) -> bool {
    let paper = rgb(0xededed);
    let width = ui
        .painter()
        .layout_no_wrap(text.into(), font("bold", 14.7), paper)
        .size()
        .x
        .ceil()
        + if primary { 64. } else { 34. };
    let slot = row(ui, width, 48.);
    let response = enabled.then(|| hit(ui, slot, ("guide-action", text), ""));
    let hover = response.as_ref().map_or(0., motion::hover);
    let press = response.as_ref().map_or(0., motion::press);
    let r = slot.translate(vec2(0., press));
    let bg = if primary {
        blend(paper, Color32::WHITE, hover)
    } else {
        blend(rgb(0x1e1e1e), rgb(0x343434), hover)
    };
    let fg = if primary { rgb(0x141414) } else { paper };
    ui.painter().rect(
        r,
        9,
        if enabled { bg } else { rgb(0x5e5e5e) },
        Stroke::new(1_f32, if primary { paper } else { wash(55) }),
        StrokeKind::Inside,
    );
    let folder = text.starts_with(tr("Указать папку", "Choose a music folder"));
    bold(
        ui,
        r.left_center() + vec2(if folder { 48. } else { 17. }, 0.),
        text,
        14.7,
        fg,
        width - if primary { 58. } else { 28. },
    );
    if primary {
        if folder {
            glyph(
                ui,
                r.left_center() + vec2(27., 0.),
                icon::FOLDER_OPEN,
                20.,
                fg,
            );
        } else {
            glyph(
                ui,
                r.right_center() - vec2(25., 0.),
                icon::ARROW_RIGHT,
                18.,
                fg,
            );
        }
    }
    response.is_some_and(|r| r.clicked())
}

fn title_line(ui: &Ui, at: Pos2, text: &str, size: f32, width: f32) {
    // Keep the display font's original spacing, including at large sizes.
    let color = rgb(0xf4f4f4);
    let measured = ui
        .painter()
        .layout_no_wrap(text.into(), font("display", size), color);
    let size = size * (width / measured.size().x).min(1.);
    ui.painter()
        .text(at, Align2::LEFT_CENTER, text, font("display", size), color);
}

fn heading(ui: &mut Ui, title: &str) {
    let w = ui.available_width();
    let size = (ui.ctx().screen_rect().width() * 0.0465)
        .clamp(28., 71.2)
        .min(w / 12.8);
    for text in title.lines() {
        let r = row(ui, w, size * 1.07);
        title_line(ui, r.left_center(), text, size, w);
    }
    ui.add_space(16.);
}

fn copy(ui: &mut Ui, text: &str, width: f32) {
    let font = (ui.ctx().screen_rect().width() * 0.0165).clamp(15.2, 19.36);
    let text = wrapped(
        ui,
        text,
        FontId::proportional(font),
        rgb(0xbcbcbc),
        ui.available_width().min(width),
        font * 1.5,
    );
    let r = row(ui, ui.available_width(), text.size().y);
    ui.painter().galley(r.min, text, rgb(0xbcbcbc));
}
