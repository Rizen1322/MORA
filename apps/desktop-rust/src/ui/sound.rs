use super::*;
use crate::audio::sound::{MODES, PRESETS, Preset};

impl Mora {
    pub(crate) fn sound_panel(&mut self, ctx: &Context) {
        let sound = &mut self.player.sound;
        let before = sound.clone();
        Window::new("Звук")
            .open(&mut self.sound_open)
            .resizable(false)
            .collapsible(false)
            .default_width(456.)
            .vscroll(ctx.screen_rect().height() < 660.)
            .anchor(Align2::CENTER_CENTER, Vec2::ZERO)
            .show(ctx, |ui| {
                if self
                    .player
                    .queue
                    .get(self.player.index)
                    .is_some_and(|t| matches!(t.source, library::Source::Spotify(_)))
                {
                    if self
                        .player
                        .spotify
                        .as_ref()
                        .is_some_and(|s| s.remote.is_some())
                    {
                        ui.weak("При воспроизведении на другом устройстве звук настраивается там.");
                    } else {
                        ui.weak("В Spotify скорость и высота тона остаются исходными.");
                    }
                }
                ui.horizontal_wrapped(|ui| {
                    ui.selectable_value(&mut sound.mode, None, "Мои настройки");
                    for (title, mode) in MODES {
                        if ui
                            .selectable_label(sound.mode == Some(mode), title)
                            .clicked()
                        {
                            sound.mode = (sound.mode != Some(mode)).then_some(mode);
                        }
                    }
                });
                let t = &mut sound.tone;
                let (playback, room) = if let Some(mode) = &mut sound.mode {
                    (&mut mode.playback, &mut mode.room)
                } else {
                    (&mut sound.playback, &mut t.reverb_mix)
                };
                ui.spacing_mut().slider_width = 210.;
                ui.add(
                    Slider::new(&mut playback.speed, 0.8..=1.2)
                        .step_by(0.01)
                        .fixed_decimals(2)
                        .suffix("×")
                        .text("Скорость"),
                );
                ui.add(
                    Slider::new(&mut playback.semitones, -6.0..=6.0)
                        .step_by(0.5)
                        .text("Высота тона"),
                );
                if ui
                    .add(
                        Slider::new(room, 0.0..=0.35)
                            .step_by(0.01)
                            .text("Реверберация"),
                    )
                    .changed()
                    && t.reverb_mix > 0.
                    && sound.mode.is_none()
                {
                    t.enabled = true;
                }
                ui.separator();
                ui.horizontal(|ui| {
                    ui.checkbox(&mut t.enabled, "Эквалайзер");
                    let selected = PRESETS
                        .iter()
                        .copied()
                        .chain(sound.presets.iter().map(|p| (p.name.as_str(), p.gains)))
                        .find(|(_, g)| *g == t.gains)
                        .map_or("Свой вариант", |(n, _)| n);
                    ComboBox::from_id_salt("eq")
                        .selected_text(selected)
                        .show_ui(ui, |ui| {
                            for (name, gains) in PRESETS
                                .iter()
                                .copied()
                                .chain(sound.presets.iter().map(|p| (p.name.as_str(), p.gains)))
                            {
                                if ui.selectable_value(&mut t.gains, gains, name).clicked() {
                                    t.enabled = true;
                                }
                            }
                        });
                    if ui.button("Сбросить").clicked() {
                        t.gains = [0.; 10];
                    }
                });
                ui.horizontal(|ui| {
                    ui.spacing_mut().slider_width = 106.;
                    for (i, hz) in [
                        "31", "62", "125", "250", "500", "1k", "2k", "4k", "8k", "16k",
                    ]
                    .iter()
                    .enumerate()
                    {
                        ui.allocate_ui_with_layout(
                            vec2(37., 142.),
                            Layout::top_down(Align::Center),
                            |ui| {
                                let db = &mut t.gains[i];
                                ui.small(format!("{db:+.1}"));
                                let slider = ui.add(
                                    Slider::new(db, -12.0..=12.0)
                                        .vertical()
                                        .step_by(0.1)
                                        .show_value(false),
                                );
                                if slider.changed() {
                                    t.enabled = true;
                                }
                                if slider.double_clicked() {
                                    *db = 0.;
                                }
                                ui.small(*hz);
                            },
                        );
                    }
                });
                ui.horizontal(|ui| {
                    ui.add(
                        TextEdit::singleline(&mut self.preset_name)
                            .hint_text("Новый пресет")
                            .char_limit(40)
                            .desired_width(176.),
                    );
                    let name = self.preset_name.trim();
                    let can_save = !name.is_empty()
                        && !PRESETS.iter().any(|(n, _)| *n == name)
                        && (sound.presets.len() < 16
                            || sound.presets.iter().any(|p| p.name == name));
                    if ui.add_enabled(can_save, Button::new("Сохранить")).clicked() {
                        sound.presets.retain(|p| p.name != name);
                        sound.presets.push(Preset {
                            name: name.into(),
                            gains: t.gains,
                        });
                        self.preset_name.clear();
                    }
                    if let Some(i) = sound.presets.iter().position(|p| p.gains == t.gains)
                        && ui
                            .button(format!("Удалить «{}»", sound.presets[i].name))
                            .clicked()
                    {
                        sound.presets.remove(i);
                    }
                });
                ui.separator();
                if ui
                    .add(
                        Slider::new(&mut t.preamp_db, -12.0..=6.0)
                            .step_by(0.5)
                            .suffix(" дБ")
                            .text("Предусиление"),
                    )
                    .changed()
                {
                    t.enabled = true;
                }
                if ui
                    .add(
                        Slider::new(&mut t.balance, -1.0..=1.0)
                            .step_by(0.05)
                            .text("Баланс"),
                    )
                    .changed()
                {
                    t.enabled = true;
                }
                if ui.checkbox(&mut t.mono, "Моно").changed() {
                    t.enabled = true;
                }
                ui.separator();
                if ui.button("Скробблинг · Last.fm и ListenBrainz").clicked() {
                    self.scrobbler.open = true;
                }
                ui.collapsing("Discord Rich Presence", |ui| {
                    let status = self.discord.status();
                    let cfg = &mut self.discord.settings;
                    let before = *cfg;
                    ui.checkbox(&mut cfg.discord_rpc, "Показывать текущий трек в Discord");
                    if cfg.discord_rpc {
                        ui.weak(status);
                        ui.checkbox(&mut cfg.discord_logo_only,"Логотип MORA вместо обложки")
                            .on_hover_text("Крупное изображение в карточке. Компактный значок выбирает Discord.");
                        ui.checkbox(&mut cfg.discord_use_spotify,"Для Spotify оставить статус самого Spotify")
                            .on_hover_text("Если Spotify подключён в Discord, MORA скроет свою карточку на время воспроизведения Spotify.");
                        ui.checkbox(&mut cfg.discord_show_style, "Стиль AutoMix");
                        ui.checkbox(&mut cfg.discord_show_paused, "Статус на паузе");
                        ui.checkbox(&mut cfg.discord_show_timestamps, "Прогресс трека");
                        ui.checkbox(&mut cfg.discord_show_github, "Кнопка GitHub");
                        ui.ctx()
                            .request_repaint_after(std::time::Duration::from_secs(1));
                    }
                    self.sound_dirty |= *cfg != before;
                });
            });
        if *sound != before {
            if let Some(session) = &self.player.local {
                session.sound(sound);
            }
            if let Some(native) = self.player.spotify.as_ref().and_then(|s| s.native.as_ref()) {
                native.output.sound(sound);
            }
            self.sound_dirty = true;
        }
        if self.scrobbler.open || ctx.input(|i| i.key_pressed(Key::Escape)) {
            self.sound_open = false;
        }
        if self.sound_dirty && (!self.sound_open || !ctx.input(|i| i.pointer.primary_down())) {
            self.save_settings();
            self.sound_dirty = false;
        }
    }
}
