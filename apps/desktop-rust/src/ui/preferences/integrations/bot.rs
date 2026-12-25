use super::*;
use crate::discord::bot::Bot;

impl Mora {
    pub(super) fn discord_bot_options(&mut self, ui: &mut Ui) -> bool {
        let options = &mut self.discord_voice;
        let before = options.clone();
        let bot = &mut self.discord_bot;
        group(
            ui,
            "Музыкальный бот Discord (как Rythm)",
            |ui| {
                let mut active = bot.running();
                let status = match &bot.state.profile {
                    Some((_, name)) => format!("Онлайн · {name}"),
                    None if active => "Подключение к Discord…".into(),
                    _ => "Бот выключен".into(),
                };
                if toggle(
                    ui,
                    "Включить Discord-бота",
                    &status,
                    &mut active,
                    !bot.busy(),
                ) {
                    if active {
                        bot.start(options)
                    } else {
                        bot.stop()
                    }
                }
                if !bot.notice.is_empty() || bot.state.warning.is_some() {
                    let note_text = bot.state.warning.unwrap_or(bot.notice);
                    block(ui, |ui| note(ui, note_text, palette(ui.ctx()).accent));
                }
                let editable = !bot.running() && !bot.busy();
                if action(
                    ui,
                    "Токен бота Discord",
                    "Создайте приложение в Discord Developer Portal и вставьте Bot Token. ID сервера указывать необязательно.",
                    "Открыть портал",
                    true,
                ) {
                    developer_portal(ui);
                }
                block(ui, |ui| {
                    let hint = if bot.configured() {
                        "••••••••••••••••••••"
                    } else {
                        "Bot Token"
                    };
                    if ui.available_width() >= 410. {
                        let r = row(ui, ui.available_width(), 44.);
                        let mut token_row =
                            ui.new_child(UiBuilder::new().id_salt("bot-token").max_rect(rect(
                                r.min,
                                r.width() - 178.,
                                44.,
                            )));
                        entry(
                            &mut token_row,
                            "Discord Bot Token",
                            hint,
                            &mut bot.input,
                            editable,
                            true,
                        );
                        let mut guild_row =
                            ui.new_child(UiBuilder::new().id_salt("bot-guild").max_rect(rect(
                                r.right_top() - vec2(170., 0.),
                                170.,
                                44.,
                            )));
                        entry(
                            &mut guild_row,
                            "Discord Guild",
                            "Guild ID",
                            &mut bot.guild_input,
                            editable,
                            false,
                        );
                    } else {
                        entry(
                            ui,
                            "Discord Bot Token",
                            hint,
                            &mut bot.input,
                            editable,
                            true,
                        );
                        ui.add_space(8.);
                        entry(
                            ui,
                            "Discord Guild",
                            "Guild ID (необязательно)",
                            &mut bot.guild_input,
                            editable,
                            false,
                        );
                    }
                    ui.add_space(10.);
                    ui.horizontal_wrapped(|ui| {
                        ui.spacing_mut().item_spacing = vec2(8., 8.);
                        if button(ui, "Сохранить и запустить", true, editable) {
                            bot.start(options);
                        }
                        if button(
                            ui,
                            "Очистить",
                            false,
                            !bot.busy() && (bot.configured() || !bot.input.is_empty()),
                        ) {
                            bot.clear();
                        }
                    });
                });
                let busy = bot.busy();
                if toggle(
                    ui,
                    "Запомнить токен",
                    "Сохранить в системном хранилище паролей. После перезапуска MORA бот останется выключенным.",
                    &mut bot.remember,
                    !busy,
                ) {
                    bot.remember_changed();
                }
                if let Some(url) = bot.invite() {
                    setting(
                        ui,
                        "Пригласить бота на сервер",
                        "Откроется Discord с запросом доступа к просмотру канала, подключению и передаче звука.",
                        0.,
                    );
                    block(ui, |ui| {
                        ui.horizontal_wrapped(|ui| {
                            ui.spacing_mut().item_spacing = vec2(8., 8.);
                            if button(ui, "Пригласить", true, true) {
                                ui.ctx().open_url(OpenUrl::new_tab(url.clone()));
                            }
                            if button(ui, "Копировать", false, true) {
                                ui.ctx().copy_text(url);
                                bot.notice = "Ссылка приглашения скопирована.";
                            }
                        });
                    });
                    channels(ui, bot);
                }
                toggle(
                    ui,
                    "Синхронизация с плеером MORA",
                    "В голосовой канал передаются только локальные файлы. Между локальными и сетевыми треками AutoMix в канале отключён.",
                    &mut options.sync_with_mora,
                    true,
                );
                toggle(
                    ui,
                    "Только в Discord (выключать звук в MORA)",
                    "Отключать звук на этом устройстве во время передачи музыки, чтобы не слышать эхо.",
                    &mut options.mute_local_in_discord,
                    options.sync_with_mora,
                );
                toggle(
                    ui,
                    "Режим 24/7",
                    "Бот остаётся в голосовом канале, даже если все вышли или очередь закончилась.",
                    &mut options.stay247,
                    true,
                );
                let area = control_rect(
                    ui,
                    "Громкость в Discord",
                    "Независимая громкость для участников голосового канала (0–150%).",
                    vec2(240., 26.),
                );
                let mut control = ui.new_child(
                    UiBuilder::new()
                        .id_salt("bot-gain")
                        .max_rect(area)
                        .layout(Layout::left_to_right(Align::Center)),
                );
                control.spacing_mut().slider_width = area.width() - 58.;
                control.spacing_mut().slider_rail_height = 5.;
                control.visuals_mut().selection.bg_fill = palette(ui.ctx()).accent;
                control.add(
                    Slider::new(&mut options.volume, 0..=150)
                        .step_by(5.)
                        .show_value(false)
                        .trailing_fill(true),
                );
                ui.painter().text(
                    area.right_center(),
                    Align2::RIGHT_CENTER,
                    format!("{}%", options.volume),
                    font("medium", 13.),
                    palette(ui.ctx()).text,
                );
            },
        );
        let caption = if bot.guide {
            "Скрыть инструкцию"
        } else {
            "Как создать бота в Discord?"
        };
        if button(ui, caption, false, true) {
            bot.guide = !bot.guide;
        }
        if bot.guide {
            ui.add_space(12.);
            note(
                ui,
                "1. Откройте Discord Developer Portal и выберите New Application.\n2. В разделе Bot нажмите Reset Token и вставьте токен в поле выше. Не отправляйте его другим людям.\n3. Нажмите «Сохранить и запустить», затем «Пригласить» и добавьте бота на свой сервер.\n4. Выберите сервер и канал, нажмите «Войти в канал». Для проверки используйте «Тест звука», затем включите локальный файл в MORA.",
                palette(ui.ctx()).text,
            );
        }
        *options != before
    }
}

fn developer_portal(ui: &Ui) {
    ui.ctx().open_url(OpenUrl::new_tab(
        "https://discord.com/developers/applications",
    ));
}

fn block(ui: &mut Ui, content: impl FnOnce(&mut Ui)) {
    Frame::NONE
        .inner_margin(Margin {
            left: 15,
            right: 15,
            top: 0,
            bottom: 14,
        })
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            content(ui);
        });
}

fn channels(ui: &mut Ui, bot: &mut Bot) {
    let joined = bot.state.tap.is_some();
    let pending = bot.state.target.is_some() && !joined;
    let hint = if joined {
        format!("Бот в канале. Слушателей · {}", bot.state.listeners)
    } else if pending {
        "Подключение к голосовому каналу…".into()
    } else {
        "Выберите сервер и канал. Музыка начнёт передаваться только после входа.".into()
    };
    setting(ui, "Голосовой канал", &hint, 0.);
    let servers: Vec<_> = bot
        .state
        .guilds
        .iter()
        .map(|(id, g)| (*id, g.name.as_str()))
        .collect();
    if let Some(id) = bot.guild
        && let Some(v) = choice(ui, "Сервер", "", id, &servers, !joined && !pending)
    {
        bot.guild_input = v.to_string();
        bot.guild = Some(v);
        bot.channel = None;
        bot.select_channel();
    }
    let channels: Vec<_> = bot
        .guild
        .and_then(|id| bot.state.guilds.get(&id))
        .into_iter()
        .flat_map(|g| g.channels.iter().map(|(id, n)| (*id, n.as_str())))
        .collect();
    if let Some(id) = bot.channel {
        if let Some(v) = choice(ui, "Канал", "", id, &channels, !joined && !pending) {
            bot.channel = Some(v);
        }
    } else {
        setting(
            ui,
            if bot.guild.is_none() {
                "Нет серверов"
            } else {
                "Нет голосовых каналов"
            },
            "Список обновится автоматически после приглашения или изменения прав.",
            0.,
        );
    }
    let can_join = !channels.is_empty();
    block(ui, |ui| {
        ui.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing = vec2(8., 8.);
            if joined || pending {
                if joined
                    && button(ui, "Тест звука", false, true)
                    && let Some(tap) = &bot.state.tap
                {
                    tap.test_sound();
                }
                if button(ui, if joined { "Выйти" } else { "Отмена" }, false, true) {
                    bot.leave();
                }
            } else if button(ui, "Войти в канал", true, can_join) {
                bot.join();
            }
        });
    });
}
