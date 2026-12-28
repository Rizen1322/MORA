use super::*;
use crate::audio::sound::{MODES, Mode as ListeningMode, Sound, Tone};
use serde_json::{Value, json};
mod devices;
pub(in crate::ui) use devices::Devices;
mod presets;
mod sliders;
#[cfg(test)]
mod tests;
use sliders::field;

impl Mora {
    pub(in crate::ui) fn sound_panel(&mut self, ui: &mut Ui) {
        let c = palette(ui.ctx());
        let panel = ui.max_rect();
        ui.spacing_mut().item_spacing.y = 0.;
        let header = row(ui, panel.width(), 96.);
        bold(
            ui,
            header.min + vec2(22., 38.),
            crate::i18n::tr("Звук", "Sound"),
            23.,
            c.primary,
            header.width() - 68.,
        );
        label(
            ui,
            header.min + vec2(22., 68.),
            crate::i18n::tr("Работает поверх переходов AutoMix", "Applies during AutoMix transitions"),
            12.,
            c.muted,
            header.width() - 44.,
        );
        ui.painter().hline(
            header.x_range(),
            header.bottom() - 0.5,
            Stroke::new(1_f32, c.line),
        );
        if icon_button(
            ui,
            header.right_top() + vec2(-35., 43.),
            crate::i18n::tr("Закрыть звук", "Close sound panel"),
            icon::X,
            20.,
            false,
        )
        .clicked()
        {
            self.toggle_sound();
        }
        let body = rect(
            header.left_bottom(),
            panel.width(),
            (panel.height() - 100.).max(1.),
        );
        let mut content = ui.new_child(UiBuilder::new().max_rect(body));
        content.set_clip_rect(body.intersect(ui.clip_rect()));
        let before = self.player.sound.clone();
        ScrollArea::vertical()
            .id_salt("sound-scroll")
            .auto_shrink(false)
            .show(&mut content, |ui| {
                let at = ui.next_widget_position() + vec2(18., 4.);
                let mut fields =
                    ui.new_child(UiBuilder::new().max_rect(rect(at, panel.width() - 46., 1.)));
                self.sound_fields(&mut fields);
                ui.advance_cursor_after_rect(fields.min_rect().expand2(vec2(0., 26.)));
            });
        if self.sound_open {
            presets::prompt(ui.ctx(), &mut self.player.sound, &mut self.preset_name);
        }
        let sound = &self.player.sound;
        self.sound_dirty |= *sound != before;
        if sound.tone != before.tone
            || sound.playback != before.playback
            || sound.mode != before.mode
            || sound.output_device != before.output_device
        {
            if let Some(session) = &self.player.local {
                session.sound(sound);
            }
            if let Some(native) = self.player.spotify.as_ref().and_then(|s| s.native.as_ref()) {
                native.output.sound(sound);
            }
        }
        if self.sound_dirty && (!self.sound_open || !ui.input(|i| i.pointer.primary_down())) {
            self.save_settings();
            self.sound_dirty = false;
        }
    }

    fn sound_fields(&mut self, ui: &mut Ui) {
        let spotify = self
            .player
            .current()
            .is_some_and(|t| matches!(t.source, library::Source::Spotify(_)));
        let sound = &mut self.player.sound;
        modes(ui, sound);
        if spotify {
            if self
                .player
                .spotify
                .as_ref()
                .is_some_and(|s| s.remote.is_some())
            {
                caption(
                    ui,
                    crate::i18n::tr("При воспроизведении на другом устройстве звук настраивается там.", "When playing on another device, adjust the sound there."),
                );
            } else {
                caption(ui, crate::i18n::tr("В Spotify скорость и высота тона остаются исходными.", "Spotify uses the original speed and pitch."));
            }
            ui.add_space(6.);
        }
        ui.add_space(14.);
        playback(ui, sound);
        ui.add_space(14.);
        switch_row(ui, crate::i18n::tr("Эквалайзер", "Equalizer"), &mut sound.tone.enabled);
        ui.add_space(14.);
        presets::controls(ui, sound, &mut self.preset_name);
        ui.add_space(14.);
        let tone = &mut sound.tone;
        sliders::bands(ui, tone);
        ui.add_space(14.);
        let flat = row(ui, 155., 34.);
        if ghost(ui, flat, crate::i18n::tr("Сбросить в ровный", "Reset to flat")) {
            tone.gains = [0.; 10];
        }
        ui.add_space(14.);
        let sign = if tone.preamp_db > 0. {
            "+"
        } else if tone.preamp_db < 0. {
            "−"
        } else {
            ""
        };
        let db = crate::i18n::format_tr!("{sign}{:.1} дБ", "{sign}{:.1} dB", tone.preamp_db.abs()).replace('.', crate::i18n::tr(",", "."));
        tone.enabled |= field(
            ui,
            crate::i18n::tr("Предусиление", "Preamp"),
            &db,
            &mut tone.preamp_db,
            -12.0..=6.,
            0.5,
            0.,
        );
        ui.add_space(14.);
        let balance = if tone.balance == 0. {
            crate::i18n::tr("центр", "center").to_owned()
        } else {
            let side = if tone.balance < 0. {
                crate::i18n::tr("левее", "left")
            } else {
                crate::i18n::tr("правее", "right")
            };
            format!("{side} {:.0}%", tone.balance.abs() * 100.)
        };
        tone.enabled |= field(
            ui,
            crate::i18n::tr("Баланс", "Balance"),
            &balance,
            &mut tone.balance,
            -1.0..=1.,
            0.05,
            0.,
        );
        ui.add_space(14.);
        tone.enabled |= switch_row(ui, crate::i18n::tr("Моно", "Mono"), &mut tone.mono);
        ui.add_space(14.);
        let target = &mut self.player.mix["loudnessTarget"];
        let current = target.as_f64().unwrap_or_default().round() as i32;
        let custom = format!("{current} LUFS");
        let mut options = vec![
            (0, crate::i18n::tr("Выключено", "Off")),
            (-14, "−14 LUFS"),
            (-16, "−16 LUFS"),
            (-18, "−18 LUFS"),
        ];
        if !options.iter().any(|(v, _)| *v == current) {
            options.push((current, &custom));
        }
        let title = crate::i18n::tr("Выравнивание громкости", "Volume normalization");
        let r = control_row(ui, title, 38., if current == 0 { 119. } else { 103. });
        if let Some(v) = preferences::select_at(ui, r, title, current, &options, true) {
            *target = if v == 0 { Value::Null } else { json!(v) };
            self.player.update_mix();
            self.sound_dirty = true;
        }
        ui.add_space(14.);
        let fallback = if spotify {
            self.player
                .spotify
                .as_ref()
                .and_then(|s| s.native.as_ref())
                .is_some_and(|s| s.output.output_fallback())
        } else {
            self.player
                .local
                .as_ref()
                .is_some_and(|s| s.output_fallback())
        };
        self.shell
            .outputs
            .show(ui, &mut self.player.sound, fallback);
        ui.add_space(26.);
        caption(
            ui,
            crate::i18n::tr("Обработка не восстанавливает потерянные частоты и не улучшает исходное качество записи. После неё всегда стоит ограничитель пиков.", "Processing cannot restore lost frequencies or improve the original recording quality. A peak limiter always runs after processing."),
        );
    }
}

fn caption(ui: &mut Ui, message: &str) {
    let c = palette(ui.ctx());
    let text = preferences::wrapped(
        ui,
        message,
        FontId::proportional(12.),
        c.text,
        ui.available_width(),
        17.,
    );
    let r = row(ui, ui.available_width(), text.size().y);
    ui.painter().galley(r.min, text, c.text);
}

fn control_row(ui: &mut Ui, name: &str, height: f32, width: f32) -> Rect {
    let c = palette(ui.ctx());
    let w = ui.available_width();
    let text = preferences::wrapped(
        ui,
        name,
        FontId::proportional(13.),
        c.primary,
        w - width - 8.,
        18.,
    );
    let r = row(ui, w, height.max(text.size().y));
    ui.painter().galley(
        r.left_center() - vec2(0., text.size().y / 2.),
        text,
        c.primary,
    );
    Rect::from_center_size(r.right_center() - vec2(width / 2., 0.), vec2(width, height))
}

fn switch_row(ui: &mut Ui, name: &str, value: &mut bool) -> bool {
    let r = control_row(ui, name, 28., 46.);
    preferences::switch_at(ui, r, name, value, true)
}

fn ghost(ui: &Ui, r: Rect, name: &str) -> bool {
    let c = palette(ui.ctx());
    let resp = hit(ui, r, name, "");
    let r = Rect::from_center_size(r.center(), r.size() * (1. - 0.03 * motion::press(&resp)));
    ui.painter().rect(
        r,
        17,
        c.tint(14 + (motion::hover(&resp) * 16.) as u8),
        Stroke::new(1_f32, c.tint(42)),
        StrokeKind::Inside,
    );
    ui.painter().text(
        r.center(),
        Align2::CENTER_CENTER,
        name,
        font("medium", 13.),
        c.primary,
    );
    resp.clicked()
}

fn modes(ui: &mut Ui, sound: &mut Sound) {
    let c = palette(ui.ctx());
    let heading = row(ui, ui.available_width(), 19.);
    bold(
        ui,
        heading.left_center(),
        crate::i18n::tr("Режим звучания", "Sound mode"),
        13.,
        c.primary,
        heading.width() / 2.,
    );
    let selected = match sound.mode {
        None => crate::i18n::tr("Мои настройки", "My settings"),
        Some(m) => MODES
            .iter()
            .find(|(_, mode)| *mode == m)
            .map_or(crate::i18n::tr("Свой вариант", "Custom"), |(title, _)| *title),
    };
    ui.painter().text(
        heading.right_center(),
        Align2::RIGHT_CENTER,
        selected,
        FontId::proportional(12.),
        c.text,
    );
    ui.add_space(10.);
    let grid = row(ui, ui.available_width(), 120.);
    let w = (grid.width() - 6.) / 2.;
    let options = std::iter::once((crate::i18n::tr("Мои настройки", "My settings"), None))
        .chain(MODES.map(|(title, mode)| (title, Some(mode))));
    for (i, (title, mode)) in options.enumerate() {
        let r = rect(
            grid.min + vec2((i % 2) as f32 * (w + 6.), (i / 2) as f32 * 42.),
            w,
            36.,
        );
        let response = hit(ui, r, ("listening-mode", i), "");
        let active = mode == sound.mode;
        response
            .widget_info(|| WidgetInfo::selected(WidgetType::SelectableLabel, true, active, title));
        if response.clicked() {
            sound.mode = if active { None } else { mode };
        }
        let t = motion::toggle(ui.ctx(), response.id.with("active"), active, 0.16);
        let hover = motion::hover(&response);
        let button = Rect::from_center_size(
            r.center(),
            r.size() * (1. - 0.03 * motion::press(&response)),
        );
        let border = if response.has_focus() || hover > 0. {
            c.accent
        } else {
            c.tint(40)
        };
        ui.painter().rect(
            button,
            10,
            blend(c.card, c.accent, t),
            Stroke::new(1_f32, border.gamma_multiply(1. - t)),
            StrokeKind::Inside,
        );
        ui.painter().text(
            button.center(),
            Align2::CENTER_CENTER,
            title,
            font("medium", 13.),
            blend(c.primary, c.on_accent, t),
        );
    }
    ui.add_space(4.);
    if sound.mode.is_some() {
        ui.add_space(6.);
        caption(
            ui,
            crate::i18n::tr("Скорость, тон и реверберация меняются отдельно от ваших настроек.", "Speed, pitch and reverb change independently of your settings."),
        );
    }
}

fn playback(ui: &mut Ui, sound: &mut Sound) {
    let c = palette(ui.ctx());
    let personal = sound.mode.is_none();
    let (playback, room) = if let Some(mode) = &mut sound.mode {
        (&mut mode.playback, &mut mode.room)
    } else {
        (&mut sound.playback, &mut sound.tone.reverb_mix)
    };
    let speed = format!("{:.2}×", playback.speed).replace('.', crate::i18n::tr(",", "."));
    field(
        ui,
        crate::i18n::tr("Скорость", "Speed"),
        &speed,
        &mut playback.speed,
        0.8..=1.2,
        0.01,
        1.,
    );
    ui.add_space(6.);
    let pitch = crate::i18n::format_tr!("{}{} пт", "{}{} st",
        if playback.semitones > 0. { "+" } else { "" },
        playback.semitones
    );
    field(
        ui,
        crate::i18n::tr("Высота тона", "Pitch"),
        &pitch,
        &mut playback.semitones,
        -6.0..=6.,
        0.5,
        0.,
    );
    ui.add_space(6.);
    let pct = format!("{:.0} %", *room * 100.);
    if field(ui, crate::i18n::tr("Реверберация", "Reverb"), &pct, room, 0.0..=0.35, 0.01, 0.) && personal && *room > 0.
    {
        sound.tone.enabled = true;
    }
    ui.add_space(8.);
    let r = row(ui, ui.available_width(), 34.);
    label(
        ui,
        r.left_center(),
        crate::i18n::tr("Скорость, тон и пространство", "Speed, pitch and space"),
        12.,
        c.text,
        r.width() - 97.,
    );
    let r = rect(r.right_top() - vec2(93., 0.), 93., 34.);
    if ghost(ui, r, crate::i18n::tr("Сбросить", "Reset")) {
        *playback = ListeningMode::new(1., 0., 0.).playback;
        *room = 0.;
    }
}
