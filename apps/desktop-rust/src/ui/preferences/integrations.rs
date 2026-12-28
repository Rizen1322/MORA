use super::*;
use crate::scrobble::Service;

#[cfg(feature = "discord-voice")]
mod bot;

impl Mora {
    pub(super) fn integration_options(&mut self, ui: &mut Ui, section: Section) -> bool {
        if section == Section::Scrobble {
            return self.scrobble_options(ui);
        }
        if section == Together {
            group(ui, crate::i18n::tr("Совместное прослушивание", "Listen together"), |ui| {
                if action(
                    ui,
                    crate::i18n::tr("Комната", "Room"),
                    crate::i18n::tr("Участники видят названия треков, очередь и сообщения. Каждый слушает музыку из своих источников.", "Everyone can see track titles, the queue and messages. Each listener uses their own music sources."),
                    crate::i18n::tr("Открыть", "Open"),
                    true,
                ) {
                    self.navigate(Page::Room);
                }
            });
            return false;
        }
        let status = self.discord.status();
        let s = &mut self.discord.settings;
        let before = *s;
        group(ui, "Discord", |ui| {
            let desc = if s.discord_rpc {
                ui.ctx().request_repaint_after(Duration::from_secs(3));
                status
            } else {
                crate::i18n::tr("Показывать текущий трек и статус AutoMix в профиле Discord.", "Show the current track and AutoMix status on your Discord profile.")
            };
            toggle(ui, "Discord Rich Presence", desc, &mut s.discord_rpc, true);
            let on = s.discord_rpc;
            toggle(
                ui,
                crate::i18n::tr("Показывать стиль AutoMix", "Show AutoMix style"),
                crate::i18n::tr("Отображать активный стиль DJ-сведения при переходе между треками.", "Show the active DJ style during transitions."),
                &mut s.discord_show_style,
                on,
            );
            toggle(
                ui,
                crate::i18n::tr("Показывать статус на паузе", "Show status when paused"),
                crate::i18n::tr("Если выключено, статус в Discord скрывается при постановке на паузу.", "When off, Discord hides your status while playback is paused."),
                &mut s.discord_show_paused,
                on,
            );
            toggle(
                ui,
                crate::i18n::tr("Показывать таймкод трека", "Show track time"),
                crate::i18n::tr("Отображать полосу прогресса и оставшееся время трека в профиле.", "Show a progress bar and time remaining on your profile."),
                &mut s.discord_show_timestamps,
                on,
            );
            toggle(
                ui,
                crate::i18n::tr("Кнопка GitHub в статусе", "GitHub button in status"),
                crate::i18n::tr("Показывать кнопку со ссылкой на MORA на GitHub.", "Show a button linking to MORA on GitHub."),
                &mut s.discord_show_github,
                on,
            );
            toggle(
                ui,
                crate::i18n::tr("Логотип MORA вместо обложки", "Use MORA logo as cover"),
                crate::i18n::tr("Использовать значок MORA как крупное изображение в карточке трека.", "Use the MORA icon as the main image on the track card."),
                &mut s.discord_logo_only,
                on,
            );
            toggle(
                ui,
                crate::i18n::tr("Статус Spotify", "Spotify status"),
                crate::i18n::tr("Когда играет Spotify, оставлять его собственный статус вместо карточки MORA.", "Keep Spotify’s own status instead of the MORA card during Spotify playback."),
                &mut s.discord_use_spotify,
                on,
            );
        });
        let changed = *s != before;
        #[cfg(feature = "discord-voice")]
        let changed = self.discord_bot_options(ui) || changed;
        #[cfg(not(feature = "discord-voice"))]
        group(
            ui,
            crate::i18n::tr("Музыкальный бот Discord (как Rythm)", "Discord music bot (like Rythm)"),
            |ui| {
                setting(
                    ui,
                    crate::i18n::tr("Голосовые каналы", "Voice channels"),
                    crate::i18n::tr("Для передачи локальной музыки в голосовой канал нужна сборка MORA с функцией discord-voice.", "Streaming local music to a voice channel requires a MORA build with discord-voice."),
                    0.,
                );
            },
        );
        changed
    }

    fn scrobble_options(&mut self, ui: &mut Ui) -> bool {
        let scrobble = &mut self.scrobbler;
        let before = scrobble.settings();
        let db = &self.store;
        group(ui, crate::i18n::tr("Скробблинг", "Scrobbling"), |ui| {
            toggle(
                ui,
                crate::i18n::tr("Скробблинг", "Scrobbling"),
                crate::i18n::tr("Отправлять прослушивания в Last.fm и ListenBrainz. Учитываются только прослушивания от 30 секунд, если прозвучала половина трека, его конец или переход.", "Send plays to Last.fm and ListenBrainz. Plays count after at least 30 seconds if you reach the halfway point, the end of the track or a transition."),
                &mut scrobble.enabled,
                true,
            );
            for s in &mut scrobble.services {
                divider(ui);
                ui.push_id(s.lastfm, |ui| {
                    service(ui, s, db, scrobble.enabled);
                });
            }
            Frame::NONE
                .inner_margin(Margin {
                    left: 15,
                    right: 15,
                    top: 4,
                    bottom: 14,
                })
                .show(ui, |ui| {
                    ui.set_width(ui.available_width());
                    let c = palette(ui.ctx());
                    let busy = scrobble.services.iter().any(Service::busy);
                    ui.horizontal_wrapped(|ui| {
                        ui.spacing_mut().item_spacing = vec2(8., 8.);
                        if button(ui, crate::i18n::tr("Сохранить", "Save"), true, !busy) {
                            for s in &mut scrobble.services {
                                s.validate(true);
                            }
                        }
                        if button(ui, crate::i18n::tr("Проверить", "Check"), false, !busy) {
                            for s in &mut scrobble.services {
                                s.validate(false);
                            }
                        }
                        if button(ui, crate::i18n::tr("Обновить", "Refresh"), false, !busy) {
                            for s in &mut scrobble.services {
                                s.reset_form();
                            }
                        }
                    });
                    let sending = scrobble.enabled
                        && scrobble
                            .services
                            .iter()
                            .any(|s| s.configured() && s.enabled);
                    let state = if sending {
                        crate::i18n::tr("Скробблинг включён", "Scrobbling on")
                    } else {
                        crate::i18n::tr("Скробблинг выключен", "Scrobbling off")
                    };
                    let pending = scrobble
                        .services
                        .iter()
                        .map(Service::pending_count)
                        .sum::<usize>();
                    ui.add_space(12.);
                    note(ui, &crate::i18n::format_tr!("{state} · В очереди {pending}", "{state} · Queued {pending}"), c.text);
                });
        });
        note(
            ui,
            crate::i18n::tr("Ключи Last.fm и ListenBrainz остаются в памяти до выхода из MORA. Включите «Запомнить вход», чтобы сохранить их в системном хранилище паролей.", "Last.fm and ListenBrainz keys stay in memory until you quit MORA. Turn on “Remember sign-in” to save them in the system password manager."),
            palette(ui.ctx()).text,
        );
        before != scrobble.settings()
    }
}

fn service(ui: &mut Ui, s: &mut Service, db: &store::Store, master: bool) {
    let c = palette(ui.ctx());
    let last = s.lastfm;
    let name = if last { "Last.fm" } else { "ListenBrainz" };
    let status = if !s.error.is_empty() && !s.configured() {
        s.error.clone()
    } else if s.connecting() {
        crate::i18n::tr("Проверка данных…", "Checking credentials…").to_owned()
    } else if s.configured() {
        let mut text = crate::i18n::tr("Подключено", "Connected").to_owned();
        if !s.user.is_empty() {
            text.push_str(&format!(" · {}", s.user));
        }
        if !s.enabled || !master {
            text.push_str(crate::i18n::tr(". Отправка выключена.", ". Sending is off."));
        }
        text
    } else if last {
        crate::i18n::tr("Войдите в Last.fm или вставьте ключ сессии вручную.", "Sign in to Last.fm or enter a session key manually.").into()
    } else {
        crate::i18n::tr("Вставьте токен из listenbrainz.org/settings.", "Paste your token from listenbrainz.org/settings.").into()
    };
    let action = if s.connecting() {
        crate::i18n::tr("Отмена", "Cancel")
    } else if s.configured() {
        crate::i18n::tr("Отключить", "Disconnect")
    } else if last {
        crate::i18n::tr("Войти в Last.fm", "Sign in to Last.fm")
    } else {
        ""
    };
    let width = if action.is_empty() {
        0.
    } else if last {
        128.
    } else {
        113.
    };
    let r = setting(ui, name, &status, width);
    if !action.is_empty()
        && solid_button(
            ui,
            rect(r.min + vec2(0., 2.), width.min(r.width()), 34.),
            name,
            "",
            action,
            false,
            s.connecting() || !s.busy(),
        )
    {
        if s.connecting() {
            s.reset_form();
        } else if s.configured() {
            s.disconnect(db);
        } else if let Some(link) = s.link() {
            ui.ctx().open_url(OpenUrl::new_tab(link));
        } else {
            s.authorize();
        }
    }
    if s.configured() {
        if master {
            toggle(
                ui,
                &crate::i18n::format_tr!("Отправлять в {name}", "Send to {name}"),
                "",
                &mut s.enabled,
                true,
            );
        }
        let mut remember = s.saved();
        if toggle(
            ui,
            crate::i18n::tr("Запомнить вход", "Remember sign-in"),
            crate::i18n::tr("Сохранить данные в системном хранилище и очередь отправки в MORA.", "Save credentials in the system password manager and the submission queue in MORA."),
            &mut remember,
            !s.busy(),
        ) {
            s.remember(db, remember);
        }
    }
    Frame::NONE
        .inner_margin(Margin {
            left: 15,
            right: 15,
            top: 4,
            bottom: 14,
        })
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            let connected = s.configured();
            let placeholder = |normal| {
                if connected {
                    crate::i18n::tr("Сохранён — оставьте пустым", "Saved — leave blank")
                } else {
                    normal
                }
            };
            let edit = !s.busy() && s.link().is_none();
            if last {
                field(
                    ui,
                    crate::i18n::tr("API-ключ Last.fm", "Last.fm API key"),
                    placeholder(crate::i18n::tr("Ключ приложения с last.fm/api/account/create", "App key from last.fm/api/account/create")),
                    &mut s.key,
                    edit,
                    Some((crate::i18n::tr("Получить ключ", "Get key"), "https://www.last.fm/api/account/create")),
                );
                ui.add_space(12.);
                field(
                    ui,
                    crate::i18n::tr("Секрет Last.fm", "Last.fm secret"),
                    placeholder(crate::i18n::tr("Shared secret приложения", "App shared secret")),
                    &mut s.secret,
                    edit,
                    None,
                );
                ui.add_space(12.);
                field(
                    ui,
                    crate::i18n::tr("Ключ сессии Last.fm", "Last.fm session key"),
                    placeholder(crate::i18n::tr("Заполнится после входа в Last.fm", "Filled in after you sign in to Last.fm")),
                    &mut s.session,
                    edit,
                    None,
                );
                ui.add_space(6.);
                note(
                    ui,
                    crate::i18n::tr("Можно вставить готовый ключ сессии, если у вас он уже есть.", "You can paste an existing session key here."),
                    c.text,
                );
            } else {
                field(
                    ui,
                    crate::i18n::tr("Токен ListenBrainz", "ListenBrainz token"),
                    placeholder(crate::i18n::tr("Токен пользователя ListenBrainz", "ListenBrainz user token")),
                    &mut s.secret,
                    edit,
                    Some((crate::i18n::tr("Получить токен", "Get token"), "https://listenbrainz.org/settings/")),
                );
            }
            if s.link().is_some() && !s.connecting() {
                ui.add_space(10.);
                ui.horizontal_wrapped(|ui| {
                    ui.spacing_mut().item_spacing = vec2(8., 8.);
                    if button(ui, crate::i18n::tr("Открыть Last.fm", "Open Last.fm"), false, true)
                        && let Some(link) = s.link()
                    {
                        ui.ctx().open_url(OpenUrl::new_tab(link));
                    }
                    if button(ui, crate::i18n::tr("Завершить подключение", "Finish connecting"), true, true) {
                        s.authorize();
                    }
                    if button(ui, crate::i18n::tr("Начать заново", "Start over"), false, true) {
                        s.reset_form();
                    }
                });
            }
            if !s.error.is_empty() && s.configured() {
                ui.add_space(8.);
                note(
                    ui,
                    &s.error,
                    if c.light {
                        rgb(0xb42642)
                    } else {
                        rgb(0xff9ca4)
                    },
                );
            } else if !s.notice.is_empty() {
                ui.add_space(8.);
                note(ui, &s.notice, c.text);
            }
        });
}

fn field(
    ui: &mut Ui,
    title: &str,
    hint: &str,
    value: &mut String,
    enabled: bool,
    link: Option<(&str, &str)>,
) {
    let c = palette(ui.ctx());
    let r = row(ui, ui.available_width(), 25.);
    medium(
        ui,
        r.min + vec2(0., 9.),
        title,
        13.,
        c.text,
        r.width() - if link.is_some() { 112. } else { 0. },
    );
    if let Some((name, href)) = link {
        let link = rect(r.right_top() - vec2(112., 1.), 112., 21.);
        let resp = hit(ui, link, href, href);
        ui.painter().text(
            link.right_center() - vec2(18., 0.),
            Align2::RIGHT_CENTER,
            name,
            font("medium", 12.),
            blend(c.text, c.soft, motion::hover(&resp)),
        );
        glyph(
            ui,
            link.right_center() - vec2(7., 0.),
            icon::ARROW_UP_RIGHT,
            14.,
            c.text,
        );
        if resp.clicked() {
            ui.ctx().open_url(OpenUrl::new_tab(href));
        }
    }
    entry(ui, title, hint, value, enabled, true);
}
