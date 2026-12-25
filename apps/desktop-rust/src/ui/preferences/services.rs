use super::*;

impl Mora {
    pub(super) fn integration_options(&mut self, ui: &mut Ui, section: Section) -> bool {
        if section == Section::Scrobble {
            group(ui, "Скробблинг", |ui| {
                if action(
                    ui,
                    "Last.fm и ListenBrainz",
                    "Отправлять сведения о прослушанных треках в подключённые сервисы.",
                    "Настроить",
                    true,
                ) {
                    self.scrobbler.open = true;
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
        });
        *s != before
    }

    pub(super) fn source_options(&mut self, ui: &mut Ui) -> bool {
        let mut changed = false;
        let c = palette(ui.ctx());
        let spotify = self.player.spotify.is_some();
        let yandex = self.store.accounts.yandex.is_some();
        let a = &self.store.accounts;
        let connected = [
            spotify,
            yandex,
            a.soundcloud.is_some(),
            a.subsonic.is_some(),
            a.jamendo.is_some(),
        ]
        .into_iter()
        .filter(|v| *v)
        .count();
        let header = row(ui, ui.available_width(), 34.);
        label(
            ui,
            header.left_center(),
            &format!("Подключено сервисов · {connected}"),
            13.,
            c.text,
            header.width() - 182.,
        );
        let button = rect(header.right_top() - vec2(178., 0.), 178., 34.);
        let import = solid_button(
            ui,
            button,
            "source-import",
            icon::PLUS,
            "Добавить музыку",
            false,
            true,
        );
        ui.add_space(16.);
        let mut open = source(
            ui,
            Page::Spotify,
            icon::SPOTIFY_LOGO,
            "Поиск, плейлисты и любимые треки. Для воспроизведения нужен Spotify Premium.",
            Some(spotify),
        );
        ui.add_space(16.);
        if let Some(page) = source(
            ui,
            Page::Online(Catalog::Yandex),
            icon::VINYL_RECORD,
            "Моя волна, любимые треки и плейлисты из Яндекс Музыки.",
            Some(yandex),
        ) {
            open = Some(page);
        }
        if yandex {
            ui.add_space(16.);
            group(ui, "Яндекс Музыка", |ui| {
                if toggle(
                    ui,
                    "Передавать историю и реакции волны",
                    "Учитывать прослушивания, пропуски и реакции в рекомендациях Яндекса.",
                    &mut self.feedback.enabled,
                    true,
                ) {
                    self.feedback.reset();
                    changed = true;
                }
                let mut options = self.yandex_sync.options();
                toggle(
                    ui,
                    "Синхронизировать лайки с Яндексом",
                    "",
                    &mut options.likes,
                    true,
                );
                toggle(
                    ui,
                    "Синхронизировать дизлайки с Яндексом",
                    "",
                    &mut options.dislikes,
                    true,
                );
                if options != self.yandex_sync.options()
                    && let Err(e) = self.yandex_sync.configure(&self.store, options)
                {
                    self.player.error = e.to_string();
                }
                if let Some(status) = self.yandex_sync.status()
                    && action(ui, "Синхронизация", &status, "Повторить сейчас", true)
                {
                    self.yandex_sync.retry();
                }
            });
        } else {
            ui.add_space(16.);
        }
        let a = &self.store.accounts;
        let cards = [
            (
                Page::Online(Catalog::Music),
                icon::PLAY_CIRCLE,
                "Найти треки и альбомы в YouTube Music.",
                None,
            ),
            (
                Page::Online(Catalog::YouTube),
                icon::YOUTUBE_LOGO,
                "Искать музыку на YouTube.",
                None,
            ),
            (
                Page::Online(Catalog::SoundCloud),
                icon::SOUNDCLOUD_LOGO,
                "Поиск, любимые треки и плейлисты SoundCloud.",
                Some(a.soundcloud.is_some()),
            ),
            (
                Page::Online(Catalog::Subsonic),
                icon::HARD_DRIVES,
                "Ваш музыкальный сервер и личная коллекция.",
                Some(a.subsonic.is_some()),
            ),
            (
                Page::Online(Catalog::Jamendo),
                icon::HEADPHONES,
                "Поиск и популярные треки Jamendo.",
                Some(a.jamendo.is_some()),
            ),
            (
                Page::Online(Catalog::Audius),
                icon::WAVEFORM,
                "Найти музыку или посмотреть, что сейчас в тренде.",
                None,
            ),
        ];
        let cols = (((ui.available_width() + 16.) / 376.).floor() as usize).max(1);
        let width = (ui.available_width() + 16.) / cols as f32 - 16.;
        ui.spacing_mut().item_spacing = Vec2::splat(16.);
        for line in cards.chunks(cols) {
            ui.horizontal_top(|ui| {
                for &(page, logo, desc, connected) in line {
                    ui.allocate_ui_with_layout(
                        vec2(width, 0.),
                        Layout::top_down(Align::Min),
                        |ui| {
                            if let Some(page) = source(ui, page, logo, desc, connected) {
                                open = Some(page);
                            }
                        },
                    );
                }
            });
        }
        if import {
            self.navigate(Page::Import);
        }
        if let Some(page) = open {
            self.navigate(page);
            if page == Page::Spotify && !spotify {
                self.spotify_login(false);
            }
        }
        changed
    }
}

fn source(
    ui: &mut Ui,
    page: Page,
    logo: &str,
    desc: &str,
    connected: Option<bool>,
) -> Option<Page> {
    let c = palette(ui.ctx());
    let name = if let Page::Online(k) = page {
        k.name()
    } else {
        "Spotify"
    };
    Frame::NONE
        .fill(c.card)
        .inner_margin(18)
        .corner_radius(c.radius.unwrap_or(20))
        .stroke(Stroke::new(1_f32, c.line))
        .show(ui, |ui| {
            ui.spacing_mut().item_spacing.y = 14.;
            let w = ui.available_width();
            let spotify = page == Page::Spotify;
            let head = row(ui, w, if spotify { 44. } else { 28. });
            glyph(ui, head.left_center() + vec2(12., 0.), logo, 24., c.primary);
            let title = head.left_center() + vec2(36., if spotify { -11. } else { 0. });
            medium(ui, title, name, 18., c.primary, w - 36.);
            if spotify {
                label(
                    ui,
                    title + vec2(0., 24.),
                    "Официальный API",
                    13.,
                    c.muted,
                    w - 36.,
                );
            }
            let status = match connected {
                Some(true) => "Подключён",
                Some(false) if spotify => "Требуется подключение",
                Some(false) => "Не подключён",
                None => "Без входа",
            };
            let text = ui
                .painter()
                .layout_no_wrap(status.into(), font("bold", 12.), c.text);
            let chip_width = text.size().x + 32.;
            let title_width = ui
                .painter()
                .layout_no_wrap(name.into(), font("bold", 18.), c.primary)
                .size()
                .x
                + 50.;
            let chip = if title_width + chip_width > w {
                row(ui, chip_width, 28.)
            } else {
                rect(head.right_top() - vec2(chip_width, 0.), chip_width, 28.)
            };
            let on = connected == Some(true);
            ui.painter().rect_filled(
                chip,
                14,
                if on {
                    blend(c.card, c.accent, 0.12)
                } else {
                    c.control
                },
            );
            ui.painter().circle_filled(
                chip.left_center() + vec2(13., 0.),
                3.,
                if on { c.accent } else { c.muted },
            );
            ui.painter().galley(
                chip.left_center() + vec2(22., -text.size().y / 2.),
                text,
                c.text,
            );
            let hint = wrapped(ui, desc, FontId::proportional(14.), c.text, w, 21.);
            let p = row(ui, w, hint.size().y).min;
            ui.painter().galley(p, hint, c.text);
            let clicked = if spotify {
                let r = row(ui, 181., 42.);
                solid_button(
                    ui,
                    r,
                    name,
                    "",
                    if on {
                        "Открыть Spotify"
                    } else {
                        "Подключить Spotify"
                    },
                    true,
                    true,
                )
            } else {
                let r = row(ui, 114., 36.);
                solid_button(ui, r, name, icon::ARROW_SQUARE_OUT, "Открыть", false, true)
            };
            clicked.then_some(page)
        })
        .inner
}
