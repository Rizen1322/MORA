use super::*;
use crate::catalog::yandex::account::Profile;

fn profile(ui: &mut Ui, account: &Profile) {
    let c = palette(ui.ctx());
    let w = ui.available_width();
    let r = row(ui, w, 58.);
    let p = r.left_center() + vec2(23., 0.);
    ui.painter()
        .circle_filled(p, 22., blend(c.card, c.accent, 0.12));
    glyph(ui, p, icon::USER_CIRCLE, 26., c.soft);
    bold(
        ui,
        r.left_center() + vec2(57., -10.),
        &account.name,
        16.,
        c.primary,
        w - 57.,
    );
    let subtitle = if account.login.is_empty() || account.login == account.name {
        crate::i18n::format_tr!("Яндекс ID · {}", "Yandex ID · {}", account.uid)
    } else {
        format!("{} · ID {}", account.login, account.uid)
    };
    label(
        ui,
        r.left_center() + vec2(57., 12.),
        &subtitle,
        13.,
        c.text,
        w - 57.,
    );
}
pub(super) fn paragraph(ui: &mut Ui, text: &str, color: Color32) {
    let w = ui.available_width();
    let g = wrapped(ui, text, FontId::proportional(13.5), color, w, 20.);
    let r = row(ui, w, g.size().y);
    ui.painter().galley(r.min, g, color);
}
pub(super) fn button(ui: &mut Ui, ico: &str, text: &str, primary: bool, enabled: bool) -> bool {
    let w = ui
        .painter()
        .layout_no_wrap(text.into(), font("bold", 14.), Color32::WHITE)
        .size()
        .x
        + if ico.is_empty() { 34. } else { 57. };
    let r = row(ui, w, 38.);
    solid_button(ui, r, text, ico, text, primary, enabled)
}

fn picker(link: &str) -> String {
    let mut url = reqwest::Url::parse("https://passport.yandex.ru/auth/list").unwrap();
    url.query_pairs_mut().append_pair("retpath", link);
    url.into()
}

impl Mora {
    pub(in crate::ui::preferences) fn yandex_source(&mut self, ui: &mut Ui) {
        let connected = self.store.accounts.yandex.is_some();
        let c = palette(ui.ctx());
        let w = ui.available_width();
        if std::mem::take(&mut self.ya_account.scroll) {
            ui.scroll_to_rect(
                rect(ui.cursor().min - vec2(0., 100.), w, 370.),
                Some(Align::Min),
            );
        }
        let ready = !self.ya_login.busy();
        if std::env::var("MORA_YANDEX_TOKEN").is_ok_and(|value| !value.trim().is_empty()) {
            paragraph(
                ui,
                crate::i18n::tr("При запуске MORA использует MORA_YANDEX_TOKEN. Чтобы оставить выбранный аккаунт после перезапуска, уберите эту переменную окружения.", "MORA uses MORA_YANDEX_TOKEN at startup. Remove this environment variable to keep your selected account after a restart."),
                c.soft,
            );
            ui.add_space(10.);
        }
        if connected && let Some(account) = &self.ya_account.current {
            profile(ui, account);
            ui.add_space(10.);
        }
        if !self.ya_account.expanded {
            ui.horizontal_wrapped(|ui| {
                ui.spacing_mut().item_spacing = Vec2::splat(8.);
                if connected {
                    if button(
                        ui,
                        icon::MUSIC_NOTES,
                        crate::i18n::tr("Открыть каталог Яндекса", "Open Yandex catalog"),
                        true,
                        ready,
                    ) {
                        self.navigate(Page::Online(Catalog::Yandex));
                    }
                    if button(
                        ui,
                        icon::USERS,
                        crate::i18n::tr("Сменить аккаунт", "Switch account"),
                        false,
                        ready,
                    ) {
                        self.ya_account.open(self.ya_login.saved);
                    }
                    if self.ya_account.current.is_none()
                        && !self.ya_account.busy()
                        && button(
                            ui,
                            icon::USER,
                            crate::i18n::tr("Проверить профиль", "Verify profile"),
                            false,
                            ready,
                        )
                    {
                        self.ya_account
                            .verify(self.store.accounts.yandex.as_deref());
                    }
                    if button(
                        ui,
                        icon::SIGN_OUT,
                        crate::i18n::tr("Выйти", "Sign out"),
                        false,
                        ready,
                    ) {
                        self.clear_provider(Catalog::Yandex);
                        self.shell.prefs.sources = Default::default();
                        self.store.accounts.yandex = None;
                        self.ya_login.forget();
                        self.save_settings();
                    }
                } else if button(ui, "", crate::i18n::tr("Подключить", "Connect"), true, ready) {
                    self.ya_account.open(self.ya_login.saved)
                }
            });
            if connected && self.store.accounts.yandex.is_some() {
                ui.add_space(12.);
                let mut remember = self.ya_login.saved;
                if toggle(
                    ui,
                    crate::i18n::tr("Запомнить вход на этом устройстве", "Remember sign-in on this device"),
                    "",
                    &mut remember,
                    ready,
                ) {
                    if remember {
                        self.ya_login.remember(
                            &self
                                .ya_account
                                .secret(self.store.accounts.yandex.as_deref().unwrap()),
                        );
                    } else {
                        self.ya_login.forget();
                        self.save_settings()
                    }
                }
            }
            if self.ya_account.checking_current {
                ui.spinner();
            }
        } else {
            Frame::NONE
                .fill(c.panel)
                .corner_radius(16)
                .inner_margin(16)
                .show(ui, |ui| {
                    self.yandex_form(ui, connected, ready);
                });
        }
        if !self.ya_account.error.is_empty() {
            ui.add_space(12.);
            paragraph(ui, &self.ya_account.error, c.glow);
        }
    }

    fn yandex_form(&mut self, ui: &mut Ui, connected: bool, ready: bool) {
        let c = palette(ui.ctx());
        ui.set_width(ui.available_width());
        let account = &mut self.ya_account;
        let title = if account.candidate.is_some() {
            crate::i18n::tr("Подтвердите аккаунт", "Confirm account")
        } else if connected {
            crate::i18n::tr("Смена аккаунта Яндекса", "Switch Yandex account")
        } else {
            crate::i18n::tr("Вход в Яндекс Музыку", "Sign in to Yandex Music")
        };
        let r = row(ui, ui.available_width(), 26.);
        bold(ui, r.left_center(), title, 16., c.primary, r.width());
        ui.add_space(8.);
        if let Some(candidate) = &account.candidate {
            profile(ui, &candidate.profile);
            ui.add_space(6.);
            if connected
                && account
                    .current
                    .as_ref()
                    .is_some_and(|p| p.uid == candidate.profile.uid)
            {
                paragraph(
                    ui,
                    crate::i18n::tr("Вы выбрали тот же аккаунт. Чтобы сменить его, получите новый код и выберите другой профиль.", "You chose the same account. Get a new code and select a different profile to switch accounts."),
                    c.soft,
                );
            } else {
                paragraph(
                    ui,
                    if connected {
                        crate::i18n::tr("Подключить этот профиль вместо текущего? Настройки синхронизации оценок будут сброшены.", "Switch to this profile? Rating sync settings will be reset.")
                    } else {
                        crate::i18n::tr("Проверьте имя и Яндекс ID перед подключением.", "Check the name and Yandex ID before connecting.")
                    },
                    c.text,
                );
            }
            ui.add_space(8.);
            toggle(
                ui,
                crate::i18n::tr("Запомнить вход на этом устройстве", "Remember me on this device"),
                "",
                &mut account.remember,
                ready,
            );
            let mut confirm = false;
            ui.horizontal_wrapped(|ui| {
                ui.spacing_mut().item_spacing = Vec2::splat(8.);
                confirm = button(ui, icon::CHECK, crate::i18n::tr("Подтвердить", "Confirm"), true, ready);
                if button(ui, icon::USERS, crate::i18n::tr("Другой аккаунт", "Another account"), false, ready) {
                    account.manual = false;
                    account.verify(None);
                }
                if button(ui, "", crate::i18n::tr("Отмена", "Cancel"), false, true) {
                    account.cancel()
                }
            });
            if confirm {
                self.confirm_yandex()
            }
        } else if let Some((link, code)) = account.code.clone() {
            paragraph(
                ui,
                crate::i18n::tr("Выберите нужный профиль в Яндекс ID и введите код устройства MORA Desktop. До подтверждения в MORA аккаунт не изменится.", "Select a profile in Yandex ID and enter the MORA Desktop device code. Your account will stay the same until you confirm in MORA."),
                c.text,
            );
            ui.add_space(12.);
            let r = row(ui, ui.available_width(), 56.);
            ui.painter().rect_filled(r, 12, c.control);
            line(
                ui,
                r.left_center() + vec2(16., 0.),
                &code,
                FontId::monospace(23.),
                c.soft,
                r.width() - 60.,
            );
            if icon_button(
                ui,
                r.right_center() - vec2(24., 0.),
                crate::i18n::tr("Скопировать код", "Copy code"),
                icon::COPY,
                19.,
                false,
            )
            .clicked()
            {
                ui.ctx().copy_text(code)
            }
            ui.add_space(12.);
            ui.horizontal_wrapped(|ui| {
                ui.spacing_mut().item_spacing = Vec2::splat(8.);
                if button(ui, icon::ARROW_SQUARE_OUT, crate::i18n::tr("Выбрать аккаунт", "Choose account"), true, true) {
                    ui.ctx().open_url(OpenUrl::new_tab(picker(&link)))
                }
                if button(ui, icon::GLOBE, crate::i18n::tr("Ввести код", "Enter code"), false, true) {
                    ui.ctx().open_url(OpenUrl::new_tab(link.clone()))
                }
                if button(ui, icon::COPY, crate::i18n::tr("Скопировать ссылку", "Copy link"), false, true) {
                    ui.ctx().copy_text(link)
                }
                if button(ui, "", crate::i18n::tr("Отмена", "Cancel"), false, true) {
                    account.cancel()
                }
            });
            ui.add_space(10.);
            paragraph(
                ui,
                crate::i18n::tr("Если браузер автоматически входит в другой профиль, откройте ссылку в приватном окне или на телефоне.", "If your browser signs in to a different profile automatically, open the link in a private window or on your phone."),
                c.muted,
            );
        } else if account.busy() {
            ui.horizontal_wrapped(|ui| {
                ui.spacing_mut().item_spacing = Vec2::splat(10.);
                ui.spinner();
                ui.label(if account.verifying {
                    crate::i18n::tr("Проверяем профиль…", "Checking profile…")
                } else {
                    crate::i18n::tr("Получаем код устройства…", "Getting device code…")
                });
                if button(ui, "", crate::i18n::tr("Отмена", "Cancel"), false, true) {
                    account.cancel()
                }
            });
        } else {
            let r = row(ui, ui.available_width().min(370.), 40.);
            segments(
                ui,
                r,
                "ya-method",
                &mut account.manual,
                &[(false, crate::i18n::tr("Код устройства", "Device code")), (true, crate::i18n::tr("Токен", "Token"))],
            );
            ui.add_space(12.);
            if account.manual {
                paragraph(ui, crate::i18n::tr("Токен Яндекс Музыки или ссылка после входа", "Yandex Music token or link after sign-in"), c.text);
                ui.add_space(7.);
                ui.add(
                    TextEdit::singleline(&mut account.input)
                        .password(true)
                        .hint_text("OAuth")
                        .desired_width(ui.available_width() - 26.)
                        .margin(Margin::symmetric(12, 10)),
                );
            } else {
                paragraph(
                    ui,
                    crate::i18n::tr("Получите одноразовый код и выберите профиль в браузере. Перед подключением MORA покажет имя и Яндекс ID.", "Get a one-time code and choose a profile in your browser. MORA will show the name and Yandex ID before connecting."),
                    c.text,
                );
            }
            ui.add_space(14.);
            ui.horizontal_wrapped(|ui| {
                ui.spacing_mut().item_spacing = Vec2::splat(8.);
                if button(
                    ui,
                    icon::ARROW_RIGHT,
                    if account.manual {
                        crate::i18n::tr("Проверить профиль", "Check profile")
                    } else {
                        crate::i18n::tr("Получить код", "Get code")
                    },
                    true,
                    ready && (!account.manual || !account.input.trim().is_empty()),
                ) {
                    account.verify(None)
                }
                if button(ui, "", crate::i18n::tr("Отмена", "Cancel"), false, true) {
                    account.cancel()
                }
            });
        }
    }

    fn confirm_yandex(&mut self) {
        if self.ya_login.busy() {
            return;
        }
        let Some(candidate) = self.ya_account.candidate.take() else {
            return;
        };
        let remember = self.ya_account.remember;
        if self
            .ya_account
            .current
            .as_ref()
            .is_some_and(|p| p.uid == candidate.profile.uid)
        {
            self.ya_account.cancel();
            if let Err(e) = self.yandex_sync.rotate(&self.store, &candidate.token) {
                self.player.error = e.to_string();
            }
        } else {
            self.clear_provider(Catalog::Yandex);
            self.shell.prefs.sources = Default::default();
        }
        let token = self.ya_account.install(candidate);
        if remember {
            // Never reopen the previous user if MORA exits before the vault write.
            self.ya_login.saved = false;
            self.ya_login.remember(&self.ya_account.secret(&token))
        } else {
            self.ya_login.forget()
        }
        self.store.accounts.yandex = Some(token);
        self.save_settings();
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::{app, click};
    use super::*;
    use crate::catalog::yandex::account::Verified;
    fn candidate() -> Verified {
        Verified {
            profile: Profile {
                uid: "1234".into(),
                login: "other".into(),
                name: "Тестовый пользователь".into(),
            },
            token: "new-synthetic-token".into(),
            renewal: None,
        }
    }

    #[test]
    fn search_and_wave_connection_open_the_same_source_form() {
        for page in [
            Page::Search,
            Page::Online(Catalog::Wave),
            Page::Online(Catalog::Yandex),
        ] {
            let mut app = app();
            app.switch_page(page);
            app.connect_yandex();
            assert!(app.ya_account.expanded && app.ya_account.scroll);
            assert!(app.shell.prefs.section == Section::Sources);
            assert_eq!(app.page, Page::Settings);
            assert!(app.pending.is_none() && !app.ya_account.busy());
        }
    }

    #[tokio::test]
    async fn switch_profiles_from_sources_with_mocked_device_responses() {
        let ctx = Context::default();
        install_theme(&ctx);
        let mut app = app();
        let press = |app: &mut Mora, label| click(&ctx, app, label);
        let choose = |app: &mut Mora, label, uid: u64| {
            app.ya_account.device_response = Some((
                format!("synthetic-token-{uid}"),
                serde_json::json!({"account":{"uid":uid,"login":format!("login-{uid}")}}),
            ));
            press(app, label);
            app.poll_yandex();
            assert!(app.ya_account.code.is_some());
            let out = press(app, "Выбрать аккаунт");
            assert!(out.platform_output.commands.iter().any(|cmd|
                matches!(cmd, OutputCommand::OpenUrl(target) if target.url == picker("https://ya.ru/device"))));
            app.poll_yandex();
            assert!(app.ya_account.verifying);
            app.poll_yandex();
            assert!(!app.ya_account.busy());
            assert_eq!(app.page, Page::Settings);
        };
        press(&mut app, "Войти в Яндекс");
        choose(&mut app, "Получить код", 11);
        assert!(app.store.accounts.yandex.is_none());
        press(&mut app, "Подтвердить");
        assert_eq!(app.ya_account.current.as_ref().unwrap().uid, "11");
        press(&mut app, "Сменить аккаунт");
        choose(&mut app, "Получить код", 22);
        press(&mut app, "Отмена");
        assert_eq!(
            app.store.accounts.yandex.as_deref(),
            Some("synthetic-token-11")
        );
        press(&mut app, "Сменить аккаунт");
        choose(&mut app, "Получить код", 0);
        assert!(app.ya_account.candidate.is_none() && !app.ya_account.error.is_empty());
        choose(&mut app, "Получить код", 11);
        choose(&mut app, "Другой аккаунт", 22);
        assert_eq!(app.ya_account.candidate.as_ref().unwrap().profile.uid, "22");
        assert_eq!(
            app.store.accounts.yandex.as_deref(),
            Some("synthetic-token-11")
        );
        press(&mut app, "Подтвердить");
        assert_eq!(
            app.store.accounts.yandex.as_deref(),
            Some("synthetic-token-22")
        );
        assert_eq!(app.ya_account.current.as_ref().unwrap().uid, "22");
        assert!(
            !app.store
                .settings()
                .unwrap()
                .to_string()
                .contains("synthetic-token")
        );
        press(&mut app, "Выйти");
        assert!(app.store.accounts.yandex.is_none() && app.ya_account.current.is_none());
    }

    #[test]
    fn invite_and_connection_buttons_open_in_place_without_network() {
        for label in ["Войти в Яндекс", "Подключить"] {
            let ctx = Context::default();
            install_theme(&ctx);
            let mut app = app();
            click(&ctx, &mut app, label);
            assert!(app.ya_account.expanded, "{label}");
            assert_eq!(app.page, Page::Settings);
            assert!(app.shell.prefs.section == Section::Sources);
            assert!(
                !app.ya_account.busy()
                    && app.pending.is_none()
                    && app.store.accounts.yandex.is_none()
            );
        }
    }

    #[test]
    fn cancellation_keeps_current_login_and_only_confirmation_replaces_it() {
        let mut app = app();
        app.store.accounts.yandex = Some("old-synthetic-token".into());
        let t = Catalog::Yandex.track("17", "Тест").unwrap();
        let mut opts = app.yandex_sync.options();
        opts.likes = true;
        app.yandex_sync.configure(&app.store, opts).unwrap();
        app.yandex_sync.enqueue(&app.store, &t.source, 1).unwrap();
        app.online_playlists.push(catalog::Playlist {
            name: "old".into(),
            url: "old".into(),
            count: 1,
        });
        app.results.push(t);
        app.shell.home_stamp = Some((1, 2, 3));
        app.tuning.error = Some("old".into());
        let (tx, rx) = mpsc::channel();
        app.pending = Some(rx);
        app.ya_account.open(false);
        app.ya_account.candidate = Some(candidate());
        app.ya_account.cancel();
        app.confirm_yandex();
        assert_eq!(
            app.store.accounts.yandex.as_deref(),
            Some("old-synthetic-token")
        );
        assert!(app.yandex_sync.busy() && app.yandex_sync.options().likes && app.pending.is_some());
        assert_eq!(app.results.len(), 1);
        assert!(app.ya_account.candidate.is_none());
        app.ya_account.open(false);
        app.ya_account.candidate = Some(candidate());
        app.confirm_yandex();
        assert_eq!(
            app.store.accounts.yandex.as_deref(),
            Some("new-synthetic-token")
        );
        assert_eq!(app.ya_account.current.as_ref().unwrap().uid, "1234");
        assert!(!app.yandex_sync.busy() && !app.yandex_sync.options().likes);
        assert!(app.results.is_empty() && app.online_playlists.is_empty() && app.pending.is_none());
        assert!(app.shell.home_stamp.is_none() && app.tuning.error.is_none());
        assert!(tx.send(Reply::Results(Ok(vec![]))).is_err());
        assert!(
            !app.store
                .settings()
                .unwrap()
                .to_string()
                .contains("synthetic-token")
        );
    }

    #[test]
    fn account_picker_keeps_the_device_url_as_one_return_parameter() {
        let url = "https://ya.ru/device?a=1&b=2";
        let target = reqwest::Url::parse(&picker(url)).unwrap();
        assert_eq!(target.host_str(), Some("passport.yandex.ru"));
        assert_eq!(target.path(), "/auth/list");
        assert_eq!(
            target.query_pairs().collect::<Vec<_>>(),
            [("retpath".into(), url.into())]
        );
    }
}
