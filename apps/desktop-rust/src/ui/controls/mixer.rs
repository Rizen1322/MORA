use super::*;
use lists::menu::{self, Menu, Section};

impl Mora {
    pub(in crate::ui) fn queue_menu(&mut self, ui: &mut Ui) {
        menu::show(ui, "queue", 304., |m| {
            let p = &mut self.player;
            match m.page() {
                Section::Main => {
                    if p.can_edit() {
                        m.section(icon::LIST_NUMBERS, "Порядок", Section::Queue);
                    }
                    m.section(icon::WAVEFORM, "AutoMix", Section::Mix);
                    if !p.queue.is_empty()
                        && m.item(icon::MUSIC_NOTES_PLUS, "Сохранить как плейлист")
                    {
                        self.lists.new_playlist(p.queue.clone());
                        return Some(());
                    }
                    if p.index > 0 {
                        m.section(icon::CLOCK_COUNTER_CLOCKWISE, "Сыграно", Section::Played);
                    }
                }
                Section::Played => {
                    m.section(icon::ARROW_LEFT, "Назад", Section::Main);
                    for (i, t) in p.queue.iter().take(p.index).enumerate().rev() {
                        if m.item(icon::PLAY, &format!("{} · {}", t.title, t.artist)) {
                            p.jump(i);
                            return Some(());
                        }
                    }
                }
                Section::Queue => {
                    m.section(icon::ARROW_LEFT, "Назад", Section::Main);
                    if !p.can_edit() {
                        return None;
                    }
                    if p.radio.as_ref().is_none_or(|r| r.starting())
                        && !(p.streaming() && p.native().is_some_and(|n| n.connected()))
                    {
                        if m.choice("Вперемешку", p.shuffled) {
                            p.shuffle();
                        }
                        for (value, label) in [
                            (Repeat::Off, "Без повтора"),
                            (Repeat::All, "Повторять очередь"),
                            (Repeat::One, "Повторять трек"),
                        ] {
                            if m.choice(label, p.repeat == value) {
                                p.repeat = value;
                            }
                        }
                        m.separator();
                    }
                    if p.index + 1 < p.queue.len() && m.item(icon::TRASH, "Очистить следующие")
                    {
                        p.edit(Edit::Clear);
                    }
                    if p.can_undo()
                        && m.item(
                            icon::ARROW_COUNTER_CLOCKWISE,
                            "Отменить последнее изменение",
                        )
                    {
                        p.edit(Edit::Undo);
                    }
                }
                _ => self.mix_items(m, Section::Mix),
            }
            None
        });
    }

    pub(in crate::ui) fn mix_menu(&mut self, ui: &mut Ui) {
        menu::show::<()>(ui, "mix", 324., |m| {
            self.mix_items(m, Section::Main);
            None
        });
    }

    // Shared by the transition badge, playlist, queue and Wave. Keep the
    // current page and keyboard cursor in the popup, not in player settings.
    pub(in crate::ui) fn mix_items(&mut self, m: &mut Menu<'_>, root: Section) {
        let mut changed = false;
        let mix = &mut self.player.mix;
        let page = m.page();
        let back = match page {
            Section::Main => None,
            Section::Mix => Some(Section::Main),
            Section::Group(_) => Some(Section::Lab),
            Section::Effect(index) => Some(Section::Group(STYLES[index].1)),
            _ => Some(root),
        };
        if let Some(parent) = back {
            m.section(icon::ARROW_LEFT, "Назад", parent);
        }
        match page {
            Section::Main | Section::Mix => {
                for (key, name) in [
                    ("enabled", "AutoMix"),
                    ("crossfadeEnabled", "Кроссфейд без AutoMix"),
                    ("mixOnNext", "Переход по кнопке «Далее»"),
                    ("respectAlbums", "Без пауз внутри альбома"),
                ] {
                    changed |= toggle(m, &mut mix[key], name);
                }
                changed |= m.toggle(
                    "Фоновый анализ только в простое",
                    &mut self.scan.power.only_idle,
                );
                m.separator();
                m.section(icon::WAVE_SINE, "Стиль", Section::Style);
                m.section(icon::MAGIC_WAND, "DJ Lab", Section::Lab);
                if self.player.last_transition.is_some() {
                    m.section(icon::STAR, "Оценить последний переход", Section::Rate);
                }
                m.section(icon::SLIDERS_HORIZONTAL, "Сведение", Section::Blend);
            }
            Section::Style => {
                for (key, name) in [
                    ("auto", "Авто"),
                    ("smooth", "Плавный"),
                    ("tight", "Короткий"),
                ] {
                    changed |= pick(m, &mut mix["style"], key, name);
                }
                m.separator();
                for (key, name) in [
                    ("balanced", "Баланс"),
                    ("chill", "Спокойный"),
                    ("club", "Клубный"),
                    ("chaos", "Хаос"),
                ] {
                    changed |= pick(m, &mut mix["djProfile"], key, name);
                }
            }
            Section::Lab => {
                m.section(icon::VINYL_RECORD, "Клубные", Section::Group("upgraded"));
                m.section(icon::SPARKLE, "Эффекты", Section::Group("new"));
            }
            Section::Group(group) => {
                for (i, &(_, category, name, _)) in STYLES.iter().enumerate() {
                    if category == group {
                        m.section(icon::WAVEFORM, name, Section::Effect(i));
                    }
                }
            }
            Section::Effect(index) => {
                let (id, _, name, hint) = STYLES[index];
                m.note(&format!("{name} · {hint}"));
                let mut enabled = dj_enabled(mix, id);
                if m.toggle("Включён", &mut enabled) {
                    set_dj_enabled(mix, id, enabled);
                    changed = true;
                }
                if enabled {
                    if let Some(session) = self.player.local.as_mut().filter(|s| !s.transitioning) {
                        let picked = session.preferred_style == Some(id);
                        if m.choice("На следующий переход", picked) {
                            session.preferred_style = (!picked).then_some(id);
                            changed = true;
                        }
                    }
                    changed |= genre_rules(mix, id, |v, name| m.toggle(name, v));
                }
            }
            Section::Rate => {
                if let Some((id, plan)) = &self.player.last_transition {
                    let style = STYLES
                        .iter()
                        .find(|s| plan["debug"]["djLab"]["style"] == s.0);
                    if let Some(name) = style.map(|s| s.2).or_else(|| plan["method"].as_str()) {
                        m.note(name);
                    }
                    let mut rate =
                        |icon: &str, title: &str, rating: Option<&str>, reason: Option<&str>| {
                            if m.item(icon, title) {
                                if let Err(e) = self.store.rate(*id, rating, reason) {
                                    self.player.error = e.to_string()
                                } else {
                                    changed = true;
                                }
                                m.ui.memory_mut(|s| s.close_popup());
                            }
                        };
                    rate(icon::THUMBS_UP, "Понравился", Some("good"), None);
                    rate(icon::THUMBS_DOWN, "Не понравился", Some("bad"), None);
                    for reason in store::REASONS {
                        rate(icon::CHAT, reason, Some("bad"), Some(reason));
                    }
                    rate(icon::X, "Снять оценку", None, None);
                }
            }
            Section::Blend => {
                changed |= number(m, &mut mix["maxBlendSeconds"], 1..=60, "Перекрытие, с");
                changed |= number(m, &mut mix["maxStretchPercent"], 0..=20, "Темп, %");
                changed |= number(m, &mut mix["fallbackSeconds"], 0..=16, "Кроссфейд, с");
                let mut normalize = !mix["loudnessTarget"].is_null();
                if m.toggle("Нормализация громкости", &mut normalize) {
                    mix["loudnessTarget"] = if normalize { json!(-16) } else { Value::Null };
                    changed = true;
                }
                if normalize {
                    changed |= number(m, &mut mix["loudnessTarget"], -24..=-8, "LUFS");
                }
                for (key, name) in [
                    ("eqHandoff", "Передача частот"),
                    ("loopBridges", "Петли в аутро"),
                    ("masterTempo", "Сохранять тональность"),
                    ("djPhrasing", "Фразировка DJ"),
                ] {
                    changed |= toggle(m, &mut mix[key], name);
                }
                changed |= pick(m, &mut mix["entryMode"], "preserve", "Сохранять начало");
                changed |= pick(m, &mut mix["entryMode"], "smart", "Умный вход");
                changed |= number(m, &mut mix["maxEntrySkipSeconds"], 0..=90, "Пропуск, с");
            }
            _ => {}
        }
        if changed {
            self.player.update_mix();
            self.save_settings();
        }
    }
}

fn pick(m: &mut Menu<'_>, value: &mut Value, key: &str, name: &str) -> bool {
    if m.choice(name, *value == key) && *value != key {
        *value = json!(key);
        return true;
    }
    false
}

fn toggle(m: &mut Menu<'_>, value: &mut Value, name: &str) -> bool {
    let mut v = value.as_bool().unwrap_or_default();
    if m.toggle(name, &mut v) {
        *value = json!(v);
        return true;
    }
    false
}

fn number(
    m: &mut Menu<'_>,
    value: &mut Value,
    range: std::ops::RangeInclusive<i32>,
    name: &str,
) -> bool {
    let ui = &mut *m.ui;
    let c = palette(ui.ctx());
    let r = row(ui, ui.available_width(), 40.);
    let mut v = value.as_f64().unwrap_or_default().round() as i32;
    label(
        ui,
        r.left_center() + vec2(12., 0.),
        name,
        13.,
        c.primary,
        116.,
    );
    let slider = rect(r.left_top() + vec2(130., 8.), r.width() - 143., 24.);
    let mut child = ui.new_child(UiBuilder::new().max_rect(slider));
    child.spacing_mut().slider_width = slider.width() - 44.;
    child.visuals_mut().selection.bg_fill = c.accent;
    if child
        .add(Slider::new(&mut v, range).trailing_fill(true))
        .changed()
    {
        *value = json!(v);
        return true;
    }
    false
}
