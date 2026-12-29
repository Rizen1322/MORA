use super::*;
use crate::i18n::automix;
use lists::menu::{self, Menu, Section};

impl Mora {
    pub(in crate::ui) fn queue_menu(&mut self, ui: &mut Ui) {
        menu::show(ui, "queue", 304., |m| {
            let p = &mut self.player;
            match m.page() {
                Section::Main => {
                    if p.can_edit() {
                        m.section(icon::LIST_NUMBERS, crate::i18n::tr("Порядок", "Order"), Section::Queue);
                    }
                    m.section(icon::WAVEFORM, "AutoMix", Section::Mix);
                    if !p.queue.is_empty()
                        && m.item(icon::MUSIC_NOTES_PLUS, crate::i18n::tr("Сохранить как плейлист", "Save as playlist"))
                    {
                        self.lists.new_playlist(p.queue.clone());
                        return Some(());
                    }
                    if p.index > 0 {
                        m.section(icon::CLOCK_COUNTER_CLOCKWISE, crate::i18n::tr("Сыграно", "Played"), Section::Played);
                    }
                }
                Section::Played => {
                    m.section(icon::ARROW_LEFT, crate::i18n::tr("Назад", "Back"), Section::Main);
                    for (i, t) in p.queue.iter().take(p.index).enumerate().rev() {
                        if m.item(icon::PLAY, &format!("{} · {}", t.title, t.artist)) {
                            p.jump(i);
                            return Some(());
                        }
                    }
                }
                Section::Queue => {
                    m.section(icon::ARROW_LEFT, crate::i18n::tr("Назад", "Back"), Section::Main);
                    if !p.can_edit() {
                        return None;
                    }
                    if p.radio.as_ref().is_none_or(|r| r.starting())
                        && !(p.streaming() && p.native().is_some_and(|n| n.connected()))
                    {
                        if m.choice(crate::i18n::tr("Вперемешку", "Shuffle"), p.shuffled) {
                            p.shuffle();
                        }
                        for (value, label) in [
                            (Repeat::Off, crate::i18n::tr("Без повтора", "Repeat off")),
                            (Repeat::All, crate::i18n::tr("Повторять очередь", "Repeat queue")),
                            (Repeat::One, crate::i18n::tr("Повторять трек", "Repeat track")),
                        ] {
                            if m.choice(label, p.repeat == value) {
                                p.repeat = value;
                            }
                        }
                        m.separator();
                    }
                    if p.index + 1 < p.queue.len() && m.item(icon::TRASH, crate::i18n::tr("Очистить следующие", "Clear upcoming"))
                    {
                        p.edit(Edit::Clear);
                    }
                    if p.can_undo()
                        && m.item(
                            icon::ARROW_COUNTER_CLOCKWISE,
                            crate::i18n::tr("Отменить последнее изменение", "Undo last change"),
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
            m.section(icon::ARROW_LEFT, crate::i18n::tr("Назад", "Back"), parent);
        }
        match page {
            Section::Main | Section::Mix => {
                for (key, name) in [
                    ("enabled", "AutoMix"),
                    ("crossfadeEnabled", crate::i18n::tr("Кроссфейд без AutoMix", "Crossfade without AutoMix")),
                    ("mixOnNext", crate::i18n::tr("Переход по кнопке «Далее»", "Transition on Next")),
                    ("respectAlbums", crate::i18n::tr("Без пауз внутри альбома", "Gapless albums")),
                ] {
                    changed |= toggle(m, &mut mix[key], name);
                }
                changed |= m.toggle(
                    crate::i18n::tr("Фоновый анализ только в простое", "Analyze only when idle"),
                    &mut self.scan.power.only_idle,
                );
                m.separator();
                m.section(icon::WAVE_SINE, crate::i18n::tr("Стиль", "Style"), Section::Style);
                m.section(icon::MAGIC_WAND, "DJ Lab", Section::Lab);
                if self.player.last_transition.is_some() {
                    m.section(icon::STAR, crate::i18n::tr("Оценить последний переход", "Rate last transition"), Section::Rate);
                }
                m.section(icon::SLIDERS_HORIZONTAL, crate::i18n::tr("Сведение", "Mixing"), Section::Blend);
            }
            Section::Style => {
                for (key, name) in [
                    ("auto", crate::i18n::tr("Авто", "Auto")),
                    ("smooth", crate::i18n::tr("Плавный", "Smooth")),
                    ("tight", crate::i18n::tr("Короткий", "Short")),
                ] {
                    changed |= pick(m, &mut mix["style"], key, name);
                }
                m.separator();
                for (key, name) in [
                    ("balanced", crate::i18n::tr("Баланс", "Balance")),
                    ("chill", crate::i18n::tr("Спокойный", "Calm")),
                    ("club", crate::i18n::tr("Клубный", "Club")),
                    ("chaos", crate::i18n::tr("Хаос", "Chaos")),
                ] {
                    changed |= pick(m, &mut mix["djProfile"], key, name);
                }
            }
            Section::Lab => {
                m.section(icon::VINYL_RECORD, crate::i18n::tr("Классические", "Classic"), Section::Group("upgraded"));
                m.section(icon::SPARKLE, crate::i18n::tr("Эффекты", "Effects"), Section::Group("new"));
            }
            Section::Group(group) => {
                for (i, &(_, category, name, _)) in STYLES.iter().enumerate() {
                    if category == group {
                        m.section(icon::WAVEFORM, automix::label(name), Section::Effect(i));
                    }
                }
            }
            Section::Effect(index) => {
                let (id, _, name, hint) = STYLES[index];
                m.note(&format!("{} · {}", automix::label(name), automix::label(hint)));
                let mut enabled = dj_enabled(mix, id);
                if m.toggle(crate::i18n::tr("Включён", "On"), &mut enabled) {
                    set_dj_enabled(mix, id, enabled);
                    if !enabled
                        && let Some(s) = &mut self.player.local
                        && s.preferred_style == Some(id)
                    {
                        s.preferred_style = None;
                    }
                    changed = true;
                }
                if enabled {
                    if let Some(session) = self.player.local.as_mut().filter(|s| !s.transitioning) {
                        let picked = session.preferred_style == Some(id);
                        if m.choice(crate::i18n::tr("На следующий переход", "Next transition"), picked) {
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
                        m.note(automix::label(name));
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
                    rate(icon::THUMBS_UP, crate::i18n::tr("Понравился", "Liked it"), Some("good"), None);
                    rate(icon::THUMBS_DOWN, crate::i18n::tr("Не понравился", "Disliked it"), Some("bad"), None);
                    for reason in store::REASONS {
                        rate(icon::CHAT, crate::i18n::label(reason), Some("bad"), Some(reason));
                    }
                    rate(icon::X, crate::i18n::tr("Снять оценку", "Clear rating"), None, None);
                }
            }
            Section::Blend => {
                changed |= number(m, &mut mix["maxBlendSeconds"], 1..=60, crate::i18n::tr("Перекрытие, с", "Overlap, s"));
                changed |= number(m, &mut mix["maxStretchPercent"], 0..=20, crate::i18n::tr("Темп, %", "Tempo, %"));
                changed |= number(m, &mut mix["fallbackSeconds"], 0..=16, crate::i18n::tr("Кроссфейд, с", "Crossfade, s"));
                let mut normalize = !mix["loudnessTarget"].is_null();
                if m.toggle(crate::i18n::tr("Нормализация громкости", "Volume normalization"), &mut normalize) {
                    mix["loudnessTarget"] = if normalize { json!(-16) } else { Value::Null };
                    changed = true;
                }
                if normalize {
                    changed |= number(m, &mut mix["loudnessTarget"], -24..=-8, "LUFS");
                }
                for (key, name) in [
                    ("eqHandoff", crate::i18n::tr("Передача частот", "Frequency handoff")),
                    ("loopBridges", crate::i18n::tr("Петли в аутро", "Outro loops")),
                    ("masterTempo", crate::i18n::tr("Сохранять тональность", "Preserve pitch")),
                    ("djPhrasing", crate::i18n::tr("Фразировка DJ", "DJ phrasing")),
                ] {
                    changed |= toggle(m, &mut mix[key], name);
                }
                changed |= pick(m, &mut mix["entryMode"], "preserve", crate::i18n::tr("Сохранять начало", "Keep intro"));
                changed |= pick(m, &mut mix["entryMode"], "smart", crate::i18n::tr("Умный вход", "Smart entry"));
                changed |= number(m, &mut mix["maxEntrySkipSeconds"], 0..=90, crate::i18n::tr("Пропуск, с", "Skip, s"));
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
