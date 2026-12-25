use super::*;
use mora_audio::plan::dj::STYLES;

impl Mora {
    pub(super) fn mix_options(&mut self, ui: &mut Ui, section: Section) -> bool {
        let mix = &mut self.player.mix;
        let mut changed = false;
        match section {
            Section::Transitions => group(ui, "Переходы", |ui| {
                changed |= option(
                    ui,
                    &mut mix["enabled"],
                    "AutoMix",
                    "Плавные музыкальные переходы между треками.",
                    true,
                );
                let on = mix["enabled"] == true;
                changed |= option(
                    ui,
                    &mut mix["crossfadeEnabled"],
                    "Кроссфейд без AutoMix",
                    "Смешивать конец текущего и начало следующего трека, когда AutoMix выключен.",
                    true,
                );
                let crossfade = on || mix["crossfadeEnabled"] == true;
                changed |= range(
                    ui,
                    &mut mix["fallbackSeconds"],
                    "Длительность кроссфейда",
                    "Используется для обычного кроссфейда и простого перехода, пока AutoMix ждёт анализ.",
                    1. ..=12.,
                    "с",
                    crossfade,
                );
                changed |= option(
                    ui,
                    &mut mix["respectAlbums"],
                    "Альбомы без наложения",
                    "Соседние треки одного альбома играют подряд, как задумал автор.",
                    true,
                );
                changed |= option(
                    ui,
                    &mut mix["mixOnNext"],
                    "Сводить по кнопке «Следующий»",
                    "Первое нажатие — короткий переход, второе переключает сразу.",
                    on,
                );
                changed |= profiles(ui, &mut mix["djProfile"], on);
                if let Some(style) = choice(
                    ui,
                    "Характер переходов",
                    "В режиме «Авто» способ и длина зависят от музыки.",
                    mix["style"].as_str().unwrap_or("auto"),
                    &[
                        ("auto", "Авто · рекомендуется"),
                        ("smooth", "Длинные и плавные"),
                        ("tight", "Короткие, по фразе"),
                    ],
                    on,
                ) {
                    mix["style"] = json!(style);
                    changed = true;
                }
                if let Some(entry) = choice(
                    ui,
                    "Начало следующего трека",
                    "«Умный вход» может пропустить часть вступления ради лучшего перехода.",
                    mix["entryMode"].as_str().unwrap_or("smart"),
                    &[("smart", "Умный вход"), ("preserve", "Сохранять начало")],
                    on,
                ) {
                    mix["entryMode"] = json!(entry);
                    changed = true;
                }
            }),
            Section::Styles => {
                let on = mix["enabled"] == true;
                group(ui, "Разрешённые DJ-стили", |ui| {
                    changed |= styles(ui, mix, on);
                });
                group(ui, "Правила по жанрам", |ui| {
                    let selected = &mut self.shell.prefs.genre_style;
                    let options: Vec<_> =
                        STYLES.iter().map(|&(id, _, name, _)| (id, name)).collect();
                    if let Some(id) = choice(
                        ui,
                        "Эффекты по жанрам",
                        "Правила действуют при автоматическом подборе переходов.",
                        selected.unwrap_or("club-vinyl-brake"),
                        &options,
                        true,
                    ) {
                        *selected = Some(id);
                    }
                    let id = selected.unwrap_or("club-vinyl-brake");
                    let allowed = controls::dj_enabled(mix, id);
                    if !allowed {
                        setting(
                            ui,
                            "Эффект выключен",
                            "Включите его в списке разрешённых DJ-стилей.",
                            0.,
                        );
                    }
                    changed |= controls::genre_rules(mix, id, |v, name| {
                        toggle(ui, name, "", v, on && allowed)
                    });
                });
            }
            Section::Techniques => group(ui, "DJ-приёмы", |ui| {
                let on = mix["enabled"] == true;
                changed |= option(
                    ui,
                    &mut mix["eqHandoff"],
                    "Обмен басом",
                    "Передавать бас от одного трека к другому и приглушать средние частоты, если мелодии конфликтуют.",
                    on,
                );
                let eq = on && mix["eqHandoff"] == true;
                changed |= option(
                    ui,
                    &mut mix["djPhrasing"],
                    "DJ-подводки",
                    "Фильтр, смена баса на сильной доле и короткое эхо в конце фразы.",
                    eq,
                );
                changed |= option(
                    ui,
                    &mut mix["masterTempo"],
                    "Стабильный темп вокала",
                    "При небольшой разнице темпа подстраивать следующий трек, сохраняя темп текущего.",
                    on,
                );
                changed |= option(
                    ui,
                    &mut mix["loopBridges"],
                    "Инструментальные петли",
                    "Поддерживать затухающий финал повтором подходящего такта.",
                    eq,
                );
            }),
            Section::Limits => group(ui, "Пределы переходов", |ui| {
                let on = mix["enabled"] == true;
                if mix["entryMode"] != "preserve" {
                    changed |= range(
                        ui,
                        &mut mix["maxEntrySkipSeconds"],
                        "Пропуск вступления",
                        "Насколько глубоко можно войти в следующий трек.",
                        0. ..=75.,
                        "с",
                        on,
                    );
                }
                changed |= range(
                    ui,
                    &mut mix["maxStretchPercent"],
                    "Изменение темпа",
                    "Предел для каждого трека. Высота тона сохраняется.",
                    0. ..=16.,
                    "%",
                    on,
                );
                changed |= range(
                    ui,
                    &mut mix["maxBlendSeconds"],
                    "Длина перехода",
                    "Сколько максимум звучат два трека вместе.",
                    8. ..=48.,
                    "с",
                    on,
                );
            }),
            _ => unreachable!(),
        }
        if changed {
            if let Some(s) = &mut self.player.local
                && s.preferred_style
                    .is_some_and(|id| !controls::dj_enabled(mix, id))
            {
                s.preferred_style = None;
            }
            self.shell.prefs.mix_pending = true;
        }
        changed
    }

    pub(super) fn mix_explainer(&mut self, ui: &mut Ui) {
        let c = palette(ui.ctx());
        Frame::NONE
            .fill(c.card)
            .inner_margin(23)
            .corner_radius(c.radius.unwrap_or(24))
            .stroke(Stroke::new(1_f32, c.line))
            .show(ui, |ui| {
                let w = ui.available_width();
                let r = row(ui, w, 30.);
                let center = r.left_center() + vec2(13., 0.);
                for radius in (12..=30).step_by(2) {
                    ui.painter()
                        .circle_filled(center, radius as f32, c.glow.gamma_multiply(0.009));
                }
                glyph(ui, center, icon::WAVEFORM, 26., c.glow);
                let plan = self
                    .player
                    .local
                    .as_ref()
                    .and_then(audio::Session::next_plan);
                let (title, details, extra) = if let Some(plan) = plan {
                    let secs = |k: &str| plan[k].as_f64().unwrap_or_default() as f32;
                    let desc = format!(
                        "Выход {} · вход {}\nДлина перехода {:.1} с",
                        time(secs("aExit")),
                        time(secs("bEntry")),
                        secs("duration")
                    );
                    (discord::style(plan), desc, "")
                } else if self.player.streaming() {
                    (
                        "Воспроизведение Spotify",
                        "Spotify управляет потоком напрямую.".to_owned(),
                        "Настройки AutoMix применятся к совместимым трекам в очереди.",
                    )
                } else {
                    (
                        "Переход начинается с музыки",
                        concat!(
                            "AutoMix ищет подходящий участок следующего трека ",
                            "и может начать с него, пропустив часть вступления."
                        )
                        .to_owned(),
                        "Включите несколько треков — здесь появятся реальные точки входа и выхода.",
                    )
                };
                for (s, font, fg, line_height, pad) in [
                    (title, font("display", 18.), c.primary, 23.4, 18.),
                    (
                        details.as_str(),
                        FontId::proportional(13.),
                        c.text,
                        21.5,
                        12.,
                    ),
                    (extra, FontId::proportional(13.), c.text, 21.5, 13.),
                ] {
                    if s.is_empty() {
                        continue;
                    }
                    ui.add_space(pad);
                    let galley = wrapped(ui, s, font, fg, w, line_height);
                    let p = row(ui, w, galley.size().y).min;
                    ui.painter().galley(p, galley, fg);
                }
                ui.add_space(20.);
                let p = ui.next_widget_position();
                ui.painter()
                    .hline(p.x..=p.x + w, p.y, Stroke::new(1_f32, c.tint(42)));
                ui.add_space(15.);
                let link = row(ui, w, 18.);
                let resp = hit(ui, link, "open-diagnostics", "Диагностика");
                let color = blend(c.text, c.primary, motion::hover(&resp));
                glyph(
                    ui,
                    link.left_center() + vec2(8., 0.),
                    icon::CHART_LINE,
                    17.,
                    color,
                );
                medium(
                    ui,
                    link.left_center() + vec2(25., 0.),
                    "Посмотреть, как сводятся треки",
                    12.,
                    color,
                    w - 25.,
                );
                if resp.clicked() {
                    self.shell.prefs.section = Section::Diagnostics;
                }
            });
    }
}

fn option(ui: &mut Ui, value: &mut Value, title: &str, desc: &str, enabled: bool) -> bool {
    let mut v = *value == true;
    if toggle(ui, title, desc, &mut v, enabled) {
        *value = json!(v);
        return true;
    }
    false
}

fn range(
    ui: &mut Ui,
    value: &mut Value,
    title: &str,
    desc: &str,
    bounds: std::ops::RangeInclusive<f64>,
    unit: &str,
    enabled: bool,
) -> bool {
    let c = palette(ui.ctx());
    let mut v = value.as_f64().unwrap_or(*bounds.start());
    let percent = unit == "%";
    let r = control_rect(ui, title, desc, vec2(240., 20.));
    let mut child = ui.new_child(
        UiBuilder::new()
            .id_salt(title)
            .max_rect(r)
            .layout(Layout::left_to_right(Align::Center)),
    );
    child.spacing_mut().slider_width = r.width() - 62.;
    child.spacing_mut().slider_rail_height = 5.;
    child.spacing_mut().interact_size.y = 15.;
    child.visuals_mut().widgets.inactive.fg_stroke = Stroke::NONE;
    child.visuals_mut().widgets.inactive.bg_fill = c.primary;
    child.visuals_mut().widgets.inactive.weak_bg_fill = blend(c.card, c.primary, 0.17);
    child.visuals_mut().widgets.inactive.bg_stroke = Stroke::NONE;
    child.visuals_mut().widgets.hovered.bg_fill = c.primary;
    child.visuals_mut().widgets.active.bg_fill = c.primary;
    child.visuals_mut().selection.bg_fill = c.accent;
    let slider = Slider::new(&mut v, bounds)
        .step_by(if percent { 0.5 } else { 1. })
        .show_value(false)
        .trailing_fill(true)
        .clamping(SliderClamping::Edits);
    let response = child.add_enabled(enabled, slider);
    let displayed = format!("{v} {unit}");
    ui.painter().text(
        r.right_center(),
        Align2::RIGHT_CENTER,
        displayed,
        font("medium", 13.),
        if enabled { c.text } else { c.muted },
    );
    if response.changed() {
        *value = if percent { json!(v) } else { json!(v as i32) };
        return true;
    }
    false
}

fn profiles(ui: &mut Ui, selected: &mut Value, enabled: bool) -> bool {
    let profiles = [
        (
            "chill",
            "Фон",
            "Мягкие длинные переходы без резких эффектов.",
        ),
        (
            "balanced",
            "Баланс",
            "Естественный микс под темп и настроение треков.",
        ),
        (
            "club",
            "Клуб",
            "Плотный битматч, фильтры, лупы и дроп-переходы.",
        ),
        (
            "chaos",
            "Хаос",
            "Смелые эксперименты, бэкспины и неожиданные приёмы.",
        ),
    ];
    let c = palette(ui.ctx());
    setting(
        ui,
        "Профиль диджея",
        "Определяет смелость подбора стилей и эффектов в DJ-лаборатории.",
        0.,
    );
    let w = ui.available_width();
    let cols = if w >= 700. { 4 } else { 2 };
    let width = (w - 24.) / cols as f32 - 8.;
    let height = if width >= 210. { 74. } else { 98. };
    ui.add_space(-6.);
    let start = row(ui, w, (height + 8.) * (profiles.len() / cols) as f32 + 7.).min;
    let mut changed = false;
    for (i, (id, name, hint)) in profiles.into_iter().enumerate() {
        let p = start
            + vec2(
                16. + (i % cols) as f32 * (width + 8.),
                (i / cols) as f32 * (height + 8.),
            );
        let r = rect(p, width, height);
        let mut hover = 0.;
        if enabled {
            let resp = hit(ui, r, ("dj-profile", id), name);
            hover = motion::hover(&resp);
            if resp.clicked() && *selected != id {
                *selected = json!(id);
                changed = true;
            }
        }
        let v = motion::toggle(
            ui.ctx(),
            ui.id().with(("dj-current", id)),
            *selected == id,
            0.15,
        );
        let bg = blend(
            blend(c.control, c.hover, hover),
            blend(c.card, c.accent, 0.14),
            v,
        );
        let border = blend(c.control, c.accent, v);
        ui.painter()
            .rect(r, 12, bg, Stroke::new(1_f32, border), StrokeKind::Inside);
        bold(
            ui,
            p + vec2(12., 18.),
            name,
            13.,
            if enabled { c.primary } else { c.muted },
            width - 24.,
        );
        let desc = wrapped(
            ui,
            hint,
            FontId::proportional(11.),
            c.text,
            width - 24.,
            15.,
        );
        ui.painter().galley(p + vec2(12., 30.), desc, c.text);
    }
    changed
}

fn styles(ui: &mut Ui, mix: &mut Value, enabled: bool) -> bool {
    let c = palette(ui.ctx());
    let mut changed = false;
    let count = STYLES
        .iter()
        .filter(|(id, _, _, _)| controls::dj_enabled(mix, id))
        .count();
    let title = format!("Разрешено {count} из {}", STYLES.len());
    let hint = "Отключите приёмы, которые не хотите слышать в автоматических переходах.";
    if count < STYLES.len() {
        if action(ui, &title, hint, "Включить все", enabled) {
            mix["disabledDjStyles"] = json!([]);
            changed = true;
        }
    } else {
        setting(ui, &title, hint, 0.);
    }
    let w = ui.available_width();
    let cols = (((w - 28.) / 228.).floor() as usize).max(1);
    let width = (w - 28.) / cols as f32 - 8.;
    let text_w = width - 80.;
    for line in STYLES.chunks(cols) {
        let mut h = 0_f32;
        let cells: Vec<_> = line
            .iter()
            .map(|&(id, _, name, hint)| {
                let title = wrapped(ui, name, font("medium", 13.), c.primary, text_w, 17.5);
                let desc = wrapped(ui, hint, FontId::proportional(12.), c.text, text_w, 16.);
                h = h.max(22. + title.size().y + desc.size().y);
                (id, title, desc)
            })
            .collect();
        let top = row(ui, w, h + 8.).min;
        for (i, (id, title, desc)) in cells.into_iter().enumerate() {
            let p = top + vec2(18. + i as f32 * (width + 8.), 0.);
            let r = rect(p, width, h);
            if !ui.is_rect_visible(r) {
                continue;
            }
            let mut active = controls::dj_enabled(mix, id);
            let area = rect(r.right_top() + vec2(-58., 10.), 46., 28.);
            ui.painter().rect(
                r,
                12,
                c.control,
                Stroke::new(1_f32, c.line),
                StrokeKind::Inside,
            );
            if switch_at(ui, area, id, &mut active, enabled) {
                controls::set_dj_enabled(mix, id, active);
                changed = true;
            }
            let mut painter = ui.painter().clone();
            if !active {
                painter.multiply_opacity(0.55);
            }
            let y = title.size().y;
            painter.galley(p + vec2(12., 10.), title, c.primary);
            painter.galley(p + vec2(12., 12. + y), desc, c.text);
        }
    }
    ui.add_space(10.);
    changed
}
