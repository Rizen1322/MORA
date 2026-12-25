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
            group(ui, "Совместное прослушивание", |ui| {
                if action(
                    ui,
                    "Комната",
                    "Участники видят названия треков, очередь и сообщения. Каждый слушает музыку из своих источников.",
                    "Открыть",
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
                "Показывать текущий трек и статус AutoMix в профиле Discord."
            };
            toggle(ui, "Discord Rich Presence", desc, &mut s.discord_rpc, true);
            let on = s.discord_rpc;
            toggle(
                ui,
                "Показывать стиль AutoMix",
                "Отображать активный стиль DJ-сведения при переходе между треками.",
                &mut s.discord_show_style,
                on,
            );
            toggle(
                ui,
                "Показывать статус на паузе",
                "Если выключено, статус в Discord скрывается при постановке на паузу.",
                &mut s.discord_show_paused,
                on,
            );
            toggle(
                ui,
                "Показывать таймкод трека",
                "Отображать полосу прогресса и оставшееся время трека в профиле.",
                &mut s.discord_show_timestamps,
                on,
            );
            toggle(
                ui,
                "Кнопка GitHub в статусе",
                "Показывать кнопку со ссылкой на MORA на GitHub.",
                &mut s.discord_show_github,
                on,
            );
            toggle(
                ui,
                "Логотип MORA вместо обложки",
                "Использовать значок MORA как крупное изображение в карточке трека.",
                &mut s.discord_logo_only,
                on,
            );
            toggle(
                ui,
                "Статус Spotify",
                "Когда играет Spotify, оставлять его собственный статус вместо карточки MORA.",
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
            "Музыкальный бот Discord (как Rythm)",
            |ui| {
                setting(
                    ui,
                    "Голосовые каналы",
                    "Для передачи локальной музыки в голосовой канал нужна сборка MORA с функцией discord-voice.",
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
        group(ui, "Скробблинг", |ui| {
            toggle(
                ui,
                "Скробблинг",
                "Отправлять прослушивания в Last.fm и ListenBrainz. Учитываются только прослушивания от 30 секунд, если прозвучала половина трека, его конец или переход.",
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
                        if button(ui, "Сохранить", true, !busy) {
                            for s in &mut scrobble.services {
                                s.validate(true);
                            }
                        }
                        if button(ui, "Проверить", false, !busy) {
                            for s in &mut scrobble.services {
                                s.validate(false);
                            }
                        }
                        if button(ui, "Обновить", false, !busy) {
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
                        "Скробблинг включён"
                    } else {
                        "Скробблинг выключен"
                    };
                    let pending = scrobble
                        .services
                        .iter()
                        .map(Service::pending_count)
                        .sum::<usize>();
                    ui.add_space(12.);
                    note(ui, &format!("{state} · В очереди {pending}"), c.text);
                });
        });
        note(
            ui,
            "Ключи Last.fm и ListenBrainz остаются в памяти до выхода из MORA. Включите «Запомнить вход», чтобы сохранить их в системном хранилище паролей.",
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
        "Проверка данных…".to_owned()
    } else if s.configured() {
        let mut text = "Подключено".to_owned();
        if !s.user.is_empty() {
            text.push_str(&format!(" · {}", s.user));
        }
        if !s.enabled || !master {
            text.push_str(". Отправка выключена.");
        }
        text
    } else if last {
        "Войдите в Last.fm или вставьте ключ сессии вручную.".into()
    } else {
        "Вставьте токен из listenbrainz.org/settings.".into()
    };
    let action = if s.connecting() {
        "Отмена"
    } else if s.configured() {
        "Отключить"
    } else if last {
        "Войти в Last.fm"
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
                &format!("Отправлять в {name}"),
                "",
                &mut s.enabled,
                true,
            );
        }
        let mut remember = s.saved();
        if toggle(
            ui,
            "Запомнить вход",
            "Сохранить данные в системном хранилище и очередь отправки в MORA.",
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
                    "Сохранён — оставьте пустым"
                } else {
                    normal
                }
            };
            let edit = !s.busy() && s.link().is_none();
            if last {
                field(
                    ui,
                    "API-ключ Last.fm",
                    placeholder("Ключ приложения с last.fm/api/account/create"),
                    &mut s.key,
                    edit,
                    Some(("Получить ключ", "https://www.last.fm/api/account/create")),
                );
                ui.add_space(12.);
                field(
                    ui,
                    "Секрет Last.fm",
                    placeholder("Shared secret приложения"),
                    &mut s.secret,
                    edit,
                    None,
                );
                ui.add_space(12.);
                field(
                    ui,
                    "Ключ сессии Last.fm",
                    placeholder("Заполнится после входа в Last.fm"),
                    &mut s.session,
                    edit,
                    None,
                );
                ui.add_space(6.);
                note(
                    ui,
                    "Можно вставить готовый ключ сессии, если у вас он уже есть.",
                    c.text,
                );
            } else {
                field(
                    ui,
                    "Токен ListenBrainz",
                    placeholder("Токен пользователя ListenBrainz"),
                    &mut s.secret,
                    edit,
                    Some(("Получить токен", "https://listenbrainz.org/settings/")),
                );
            }
            if s.link().is_some() && !s.connecting() {
                ui.add_space(10.);
                ui.horizontal_wrapped(|ui| {
                    ui.spacing_mut().item_spacing = vec2(8., 8.);
                    if button(ui, "Открыть Last.fm", false, true)
                        && let Some(link) = s.link()
                    {
                        ui.ctx().open_url(OpenUrl::new_tab(link));
                    }
                    if button(ui, "Завершить подключение", true, true) {
                        s.authorize();
                    }
                    if button(ui, "Начать заново", false, true) {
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
