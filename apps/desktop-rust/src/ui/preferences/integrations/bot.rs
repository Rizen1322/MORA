use super::*;
use crate::discord::bot::Bot;

impl Mora {
    pub(super) fn discord_bot_options(&mut self, ui: &mut Ui) -> bool {
        let options = &mut self.discord_voice;
        let before = options.clone();
        let bot = &mut self.discord_bot;
        group(
            ui,
            crate::i18n::tr("Музыкальный бот Discord (как Rythm)", "Discord music bot (like Rythm)"),
            |ui| {
                let mut active = bot.running();
                let status = match &bot.state.profile {
                    Some((_, name)) => crate::i18n::format_tr!("Онлайн · {name}", "Online · {name}"),
                    None if active => crate::i18n::tr("Подключение к Discord…", "Connecting to Discord…").into(),
                    _ => crate::i18n::tr("Бот выключен", "Bot is off").into(),
                };
                if toggle(
                    ui,
                    crate::i18n::tr("Включить Discord-бота", "Enable Discord bot"),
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
                    crate::i18n::tr("Токен бота Discord", "Discord bot token"),
                    crate::i18n::tr("Создайте приложение в Discord Developer Portal и вставьте Bot Token. ID сервера указывать необязательно.", "Create an app in the Discord Developer Portal and paste the Bot Token. Server ID is optional."),
                    crate::i18n::tr("Открыть портал", "Open portal"),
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
                            crate::i18n::tr("Guild ID (необязательно)", "Guild ID (optional)"),
                            &mut bot.guild_input,
                            editable,
                            false,
                        );
                    }
                    ui.add_space(10.);
                    ui.horizontal_wrapped(|ui| {
                        ui.spacing_mut().item_spacing = vec2(8., 8.);
                        if button(ui, crate::i18n::tr("Сохранить и запустить", "Save and start"), true, editable) {
                            bot.start(options);
                        }
                        if button(
                            ui,
                            crate::i18n::tr("Очистить", "Clear"),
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
                    crate::i18n::tr("Запомнить токен", "Remember token"),
                    crate::i18n::tr("Сохранить в системном хранилище паролей. После перезапуска MORA бот останется выключенным.", "Save the token in the system password manager. The bot will stay off after MORA restarts."),
                    &mut bot.remember,
                    !busy,
                ) {
                    bot.remember_changed();
                }
                if let Some(url) = bot.invite() {
                    setting(
                        ui,
                        crate::i18n::tr("Пригласить бота на сервер", "Invite bot to server"),
                        crate::i18n::tr("Откроется Discord с запросом доступа к просмотру канала, подключению и передаче звука.", "Discord will ask for permission to view, join and speak in the channel."),
                        0.,
                    );
                    block(ui, |ui| {
                        ui.horizontal_wrapped(|ui| {
                            ui.spacing_mut().item_spacing = vec2(8., 8.);
                            if button(ui, crate::i18n::tr("Пригласить", "Invite"), true, true) {
                                ui.ctx().open_url(OpenUrl::new_tab(url.clone()));
                            }
                            if button(ui, crate::i18n::tr("Копировать", "Copy"), false, true) {
                                ui.ctx().copy_text(url);
                                bot.notice = crate::i18n::tr("Ссылка приглашения скопирована.", "Invite link copied.");
                            }
                        });
                    });
                    channels(ui, bot);
                }
                toggle(
                    ui,
                    crate::i18n::tr("Синхронизация с плеером MORA", "Sync with MORA player"),
                    crate::i18n::tr("В голосовой канал передаются только локальные файлы. Между локальными и сетевыми треками AutoMix в канале отключён.", "Only local files stream to the voice channel. AutoMix is disabled in the channel between local and online tracks."),
                    &mut options.sync_with_mora,
                    true,
                );
                toggle(
                    ui,
                    crate::i18n::tr("Только в Discord (выключать звук в MORA)", "Discord only (mute MORA)"),
                    crate::i18n::tr("Отключать звук на этом устройстве во время передачи музыки, чтобы не слышать эхо.", "Mute this device while streaming music to prevent echo."),
                    &mut options.mute_local_in_discord,
                    options.sync_with_mora,
                );
                toggle(
                    ui,
                    crate::i18n::tr("Режим 24/7", "24/7 mode"),
                    crate::i18n::tr("Бот остаётся в голосовом канале, даже если все вышли или очередь закончилась.", "The bot stays in the voice channel even when everyone leaves or the queue ends."),
                    &mut options.stay247,
                    true,
                );
                let area = control_rect(
                    ui,
                    crate::i18n::tr("Громкость в Discord", "Discord volume"),
                    crate::i18n::tr("Независимая громкость для участников голосового канала (0–150%).", "Separate volume for listeners in the voice channel (0–150%)."),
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
            crate::i18n::tr("Скрыть инструкцию", "Hide instructions")
        } else {
            crate::i18n::tr("Как создать бота в Discord?", "How do I create a Discord bot?")
        };
        if button(ui, caption, false, true) {
            bot.guide = !bot.guide;
        }
        if bot.guide {
            ui.add_space(12.);
            note(
                ui,
                crate::i18n::tr("1. Откройте Discord Developer Portal и выберите New Application.\n2. В разделе Bot нажмите Reset Token и вставьте токен в поле выше. Не отправляйте его другим людям.\n3. Нажмите «Сохранить и запустить», затем «Пригласить» и добавьте бота на свой сервер.\n4. Выберите сервер и канал, нажмите «Войти в канал». Для проверки используйте «Тест звука», затем включите локальный файл в MORA.", "1. Open the Discord Developer Portal and select New Application.\n2. Under Bot, click Reset Token and paste the token above. Keep it private.\n3. Click “Save and start”, then “Invite” and add the bot to your server.\n4. Choose a server and channel, then click “Join channel”. Click “Test sound”, then play a local file in MORA."),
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
        crate::i18n::format_tr!("Бот в канале. Слушателей · {}", "Bot in channel. Listeners · {}", bot.state.listeners)
    } else if pending {
        crate::i18n::tr("Подключение к голосовому каналу…", "Joining voice channel…").into()
    } else {
        crate::i18n::tr("Выберите сервер и канал. Музыка начнёт передаваться только после входа.", "Choose a server and channel. Music will stream once the bot joins.").into()
    };
    setting(ui, crate::i18n::tr("Голосовой канал", "Voice channel"), &hint, 0.);
    let servers: Vec<_> = bot
        .state
        .guilds
        .iter()
        .map(|(id, g)| (*id, g.name.as_str()))
        .collect();
    if let Some(id) = bot.guild
        && let Some(v) = choice(ui, crate::i18n::tr("Сервер", "Server"), "", id, &servers, !joined && !pending)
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
        if let Some(v) = choice(ui, crate::i18n::tr("Канал", "Channel"), "", id, &channels, !joined && !pending) {
            bot.channel = Some(v);
        }
    } else {
        setting(
            ui,
            if bot.guild.is_none() {
                crate::i18n::tr("Нет серверов", "No servers")
            } else {
                crate::i18n::tr("Нет голосовых каналов", "No voice channels")
            },
            crate::i18n::tr("Список обновится автоматически после приглашения или изменения прав.", "This list refreshes automatically after an invite or permission change."),
            0.,
        );
    }
    let can_join = !channels.is_empty();
    block(ui, |ui| {
        ui.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing = vec2(8., 8.);
            if joined || pending {
                if joined
                    && button(ui, crate::i18n::tr("Тест звука", "Test sound"), false, true)
                    && let Some(tap) = &bot.state.tap
                {
                    tap.test_sound();
                }
                if button(ui, if joined { crate::i18n::tr("Выйти", "Sign out") } else { crate::i18n::tr("Отмена", "Cancel") }, false, true) {
                    bot.leave();
                }
            } else if button(ui, crate::i18n::tr("Войти в канал", "Join channel"), true, can_join) {
                bot.join();
            }
        });
    });
}
