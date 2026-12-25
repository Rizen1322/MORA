//! The six-step setup guide can be reopened without resetting the profile.
use super::*;
mod visuals;
#[derive(Clone, Copy, PartialEq, Hash)]
enum SourceStep {
    Choice,
    Yandex,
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

const MODES: [(&str, &str); 3] = [
    (
        "AutoMix · DJ-переходы",
        "DJ-переходы с подбором темпа, тональности и приёма.",
    ),
    ("Кроссфейд", "Только плавная смена громкости."),
    ("Без сведения", "Трек за треком, без наложения."),
];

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
                visuals::backdrop(ui, page, guide.step == 0);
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
                        "Назад",
                        false,
                        true,
                    )
                {
                    if guide.step == 1 && guide.source != SourceStep::Choice {
                        if guide.source == SourceStep::Yandex {
                            self.ya_account.cancel();
                        }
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
            if guide.source == SourceStep::Yandex {
                self.ya_account.cancel();
            }
        } else {
            self.shell.prefs.guide = Some(guide);
        }
    }
}

impl Guide {
    fn stage(&mut self, app: &mut Mora, ui: &mut Ui) -> bool {
        let w = ui.available_width();
        match self.step {
            0 => {
                let width = (w - (ui.ctx().screen_rect().width() * 0.03).clamp(16., 52.)) * 0.465;
                visuals::intro(ui, width);
                copy(ui, "Твоя музыка и плавные переходы\nмежду треками.", width);
                return ui
                    .scope_builder(
                        UiBuilder::new().max_rect(rect(ui.next_widget_position(), width, 120.)),
                        |ui| {
                            actions(ui, |ui| {
                                if button(ui, "Начать настройку", true, true) {
                                    self.step += 1;
                                }
                                button(ui, "Вернуться в плеер", false, true)
                            })
                        },
                    )
                    .inner;
            }
            1 => self.source_stage(app, ui),
            2 => {
                self.mix_stage(ui);
                if actions(ui, |ui| button(ui, "Продолжить", true, true)) {
                    app.player.mix["enabled"] = json!(self.mixing == 0);
                    app.player.mix["crossfadeEnabled"] = json!(self.mixing != 2);
                    app.player.update_mix();
                    app.save_settings();
                    self.step += 1;
                }
            }
            3 => self.first_likes(app, ui),
            4 => {
                heading(ui, "Оформление плеера");
                copy(ui, "Выбери тему. Её можно поменять в настройках.", 730.);
                ui.add_space(22.);
                visuals::themes(ui, &mut self.theme);
                if actions(ui, |ui| button(ui, "Продолжить", true, true)) {
                    app.shell.mode = self.theme;
                    app.save_settings();
                    self.step += 1;
                }
            }
            _ => {
                heading(ui, "Можно слушать.");
                copy(
                    ui,
                    "Первые настройки на месте. Всё можно изменить позже в MORA.",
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
                let mut summary = MODES[self.mixing].0.to_owned();
                if self.saved > 0 {
                    summary.push_str(&format!("  ·  В «Любимом» · {}", self.saved));
                }
                medium(
                    ui,
                    r.left_center() + vec2(30., 0.),
                    &summary,
                    16.,
                    Color32::WHITE,
                    w - 30.,
                );
                return actions(ui, |ui| button(ui, "Открыть плеер", true, true));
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
                heading(ui, "Есть Яндекс Плюс?");
                copy(
                    ui,
                    "Подключи Яндекс Музыку, чтобы слушать её каталог в MORA. Без подписки можно добавить свои файлы.",
                    735.,
                );
                actions(ui, |ui| {
                    if button(
                        ui,
                        if connected {
                            "Яндекс уже подключён"
                        } else {
                            "Да, подключить"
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
                    if button(ui, "Не сейчас", false, true) {
                        self.source = SourceStep::Files;
                    }
                });
            }
            SourceStep::Yandex => {
                heading(ui, "Подключим Яндекс");
                app.yandex_source(ui);
            }
            SourceStep::Connected => {
                heading(ui, "Яндекс подключён");
                copy(
                    ui,
                    "Можно добавить «Мне нравится» в MORA. Импорт идёт в фоне, в Яндексе ничего не изменится.",
                    730.,
                );
                actions(ui, |ui| {
                    if !self.imported_likes
                        && button(
                            ui,
                            "Подтянуть лайки из Яндекса",
                            false,
                            app.pending.is_none(),
                        )
                    {
                        app.results.clear();
                        app.yandex_likes = None;
                        app.load_yandex_likes(true);
                        self.imported_likes = true;
                    }
                    if button(ui, "Продолжить", true, true) {
                        self.step += 1;
                    }
                });
                if self.imported_likes {
                    note(ui, &app.status, rgb(0xbcbcbc));
                }
            }
            SourceStep::Files => {
                heading(ui, "Твои файлы\nтоже играют");
                copy(
                    ui,
                    "Укажи папку с музыкой. MORA добавит треки в медиатеку, а файлы останутся на месте.",
                    735.,
                );
                let pending = !app.imports.is_empty() || app.picker.is_some();
                let count = self
                    .linked
                    .map_or(0, |n| app.tracks.len().saturating_sub(n));
                if count > 0 || pending {
                    ui.add_space(10.);
                    let state = if pending {
                        "Добавляем в фоне"
                    } else {
                        "Добавлено"
                    };
                    note(
                        ui,
                        &format!("{state} · {}", home::count_text(count)),
                        rgb(0xbcbcbc),
                    );
                }
                actions(ui, |ui| {
                    if count == 0 && button(ui, "Указать папку с локальной музыкой", true, !pending)
                    {
                        self.linked = Some(app.tracks.len());
                        app.choose_music(ui.ctx(), true);
                    }
                    if button(
                        ui,
                        if count > 0 {
                            "Продолжить"
                        } else {
                            "Продолжить без папки"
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
        for (i, text) in ["Как", "переходить", "между", "треками?"]
            .into_iter()
            .enumerate()
        {
            display(
                ui,
                r.min + vec2(0., (i as f32 + 0.5) * height / 4.),
                text,
                heading_size,
                rgb(0xf4f4f4),
                width,
            );
        }
        ui.add_space(18.);
        for (i, (name, hint)) in MODES.into_iter().enumerate() {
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
        display(
            ui,
            r.left_center(),
            "Что поставить первым?",
            (w / 14.5).min(52.),
            rgb(0xf4f4f4),
            w,
        );
        copy(
            ui,
            "Выбери треки для «Любимого» и радио MORA. В Яндекс эти лайки не отправятся.",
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
            if button(ui, "Выбрать папку с музыкой", false, app.picker.is_none())
            {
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
            "Продолжить".to_owned()
        } else {
            format!("Сохранить · {}", self.chosen.len())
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
                && button(ui, "Продолжить без этих треков", false, true)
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
    let folder = text.starts_with("Указать папку");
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

fn heading(ui: &mut Ui, title: &str) {
    let w = ui.available_width();
    let size = (ui.ctx().screen_rect().width() * 0.0465)
        .clamp(28., 71.2)
        .min(w / 12.8);
    for text in title.lines() {
        let r = row(ui, w, size * 1.07);
        display(ui, r.left_center(), text, size, rgb(0xf4f4f4), w);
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
