use super::*;
use crate::audio::sound::{PRESETS, Preset};

fn selected(ctx: &Context, sound: &Sound) -> Option<usize> {
    let preferred = ctx.data(|d| d.get_temp::<usize>(Id::new("active-preset")));
    let mut candidates = PRESETS
        .iter()
        .map(|(_, gains)| gains)
        .chain(sound.presets.iter().map(|p| &p.gains))
        .enumerate()
        .filter(|(_, g)| {
            g.iter()
                .zip(sound.tone.gains)
                .all(|(a, b)| (a - b).abs() < 0.05)
        })
        .map(|(i, _)| i);
    // A user preset can intentionally have the same curve as a built-in.
    // Keep the selected entry editable and removable in that case.
    let first = candidates.next()?;
    candidates.find(|i| Some(*i) == preferred).or(Some(first))
}

pub(super) fn controls(ui: &mut Ui, sound: &mut Sound, name: &mut Option<String>) {
    let area = row(ui, ui.available_width(), 38.);
    let current = selected(ui.ctx(), sound);
    let custom = current.and_then(|i| i.checked_sub(PRESETS.len()));
    let mut list = area;
    list.set_right(list.right() - if custom.is_some() { 88. } else { 44. });
    let options: Vec<_> = PRESETS
        .iter()
        .map(|(name, _)| crate::i18n::label(name))
        .chain(sound.presets.iter().map(|p| p.name.as_str()))
        .enumerate()
        .collect();
    if let Some(i) = preferences::select_at(
        ui,
        list,
        crate::i18n::tr("Пресет", "Preset"),
        current.unwrap_or(usize::MAX),
        &options,
        true,
    ) {
        sound.tone.gains = if let Some((_, gains)) = PRESETS.get(i) {
            *gains
        } else {
            sound.presets[i - PRESETS.len()].gains
        };
        sound.tone.enabled = true;
        ui.data_mut(|d| d.insert_temp(Id::new("active-preset"), i));
    }
    if icon_button(
        ui,
        list.right_center() + vec2(25., 0.),
        crate::i18n::tr("Сохранить пресет", "Save preset"),
        icon::FLOPPY_DISK,
        18.,
        false,
    )
    .clicked()
    {
        *name = Some(String::new());
    }
    if let Some(index) = custom
        && icon_button(
            ui,
            area.right_center() - vec2(19., 0.),
            crate::i18n::tr("Удалить пресет", "Delete preset"),
            icon::TRASH,
            18.,
            false,
        )
        .clicked()
    {
        sound.presets.remove(index);
        ui.data_mut(|d| d.remove::<usize>(Id::new("active-preset")));
    }
}

pub(super) fn prompt(ctx: &Context, sound: &mut Sound, draft: &mut Option<String>) {
    let Some(name) = draft else {
        return;
    };
    let c = palette(ctx);
    let modal = Modal::new(Id::new("new-eq-preset"))
        .backdrop_color(Color32::from_black_alpha(148))
        .frame(
            Frame::NONE
                .corner_radius(c.radius.unwrap_or(23))
                .fill(c.panel)
                .stroke(Stroke::new(1_f32, c.line))
                .inner_margin(24),
        )
        .show(ctx, |ui| {
            let w = 366_f32.min(ctx.screen_rect().width() - 88.);
            ui.set_width(w);
            ui.spacing_mut().item_spacing.y = 0.;
            let head = row(ui, w, 30.);
            bold(ui, head.left_center(), crate::i18n::tr("Новый пресет", "New preset"), 22., c.primary, w);
            if icon_button(
                ui,
                head.right_center() - vec2(12., 0.),
                crate::i18n::tr("Закрыть", "Close"),
                icon::X,
                19.,
                false,
            )
            .clicked()
            {
                return true;
            }
            ui.add_space(16.);
            let title = row(ui, w, 25.);
            medium(ui, title.left_center(), crate::i18n::tr("Название", "Title"), 13., c.text, w);
            let field = ui.add_sized(
                [w, 40.],
                TextEdit::singleline(name)
                    .char_limit(40)
                    .font(FontId::proportional(14.))
                    .margin(Margin::symmetric(12, 9)),
            );
            if !field.lost_focus() && !ctx.wants_keyboard_input() {
                field.request_focus();
            }
            let name = name.trim();
            let issue = if PRESETS.iter().any(|(n, _)| crate::i18n::label(n) == name) {
                Some(crate::i18n::tr("Это название уже есть у встроенного пресета.", "A built-in preset already uses this name."))
            } else if sound.presets.len() >= 16 && !sound.presets.iter().any(|p| p.name == name) {
                Some(crate::i18n::tr("Можно сохранить до 16 пресетов. Выберите имя для замены.", "You can save up to 16 presets. Choose one to replace."))
            } else {
                None
            };
            ui.add_space(12.);
            if let Some(msg) = issue {
                caption(ui, msg);
                ui.add_space(6.);
            }
            let valid = issue.is_none() && !name.is_empty();
            let actions = row(ui, w, 38.);
            let cancel = rect(actions.right_top() - vec2(222., 0.), 94., 38.);
            if solid_button(ui, cancel, "cancel-preset", "", crate::i18n::tr("Отмена", "Cancel"), false, true) {
                return true;
            }
            let save = rect(actions.right_top() - vec2(120., 0.), 120., 38.);
            if solid_button(ui, save, "save-preset", "", crate::i18n::tr("Сохранить", "Save"), true, valid)
                || valid && field.lost_focus() && ui.input(|i| i.key_pressed(Key::Enter))
            {
                sound.presets.retain(|p| p.name != name);
                ui.data_mut(|d| {
                    d.insert_temp(
                        Id::new("active-preset"),
                        PRESETS.len() + sound.presets.len(),
                    )
                });
                sound.presets.push(Preset {
                    name: name.into(),
                    gains: sound.tone.gains,
                });
                return true;
            }
            false
        });
    if modal.inner || modal.should_close() {
        *draft = None;
    }
}
