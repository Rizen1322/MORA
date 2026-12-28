use super::*;
use preferences::{button, entry};

const DASHBOARD: &str = "https://developer.spotify.com/dashboard";

fn card_frame(ui: &Ui) -> Frame {
    let c = palette(ui.ctx());
    Frame::NONE
        .corner_radius(c.radius.unwrap_or(20))
        .fill(c.card)
        .stroke(Stroke::new(1_f32, c.line))
        .inner_margin(17)
}

fn paragraph(ui: &mut Ui, text: &str, indent: f32, size: f32, color: Color32, height: f32) {
    let w = ui.available_width();
    let g = preferences::wrapped(
        ui,
        text,
        FontId::proportional(size),
        color,
        w - indent,
        height,
    );
    let r = row(ui, w, g.size().y);
    ui.painter().galley(r.min + vec2(indent, 0.), g, color);
}

fn dashboard(ui: &Ui, r: Rect) {
    let c = palette(ui.ctx());
    let resp = hit(ui, r, "spotify-dashboard", DASHBOARD);
    ui.painter().rect(
        r,
        17,
        blend(c.control, c.hover, motion::hover(&resp)),
        Stroke::new(1_f32, c.tint(42)),
        StrokeKind::Inside,
    );
    bold(
        ui,
        r.left_center() + vec2(16., 0.),
        "Spotify Developer Dashboard",
        13.,
        c.primary,
        r.width() - 52.,
    );
    glyph(
        ui,
        r.right_center() - vec2(23., 0.),
        icon::ARROW_SQUARE_OUT,
        15.,
        c.primary,
    );
    if resp.clicked() {
        ui.ctx().open_url(OpenUrl::new_tab(DASHBOARD));
    }
}

fn help(ui: &mut Ui) {
    let c = palette(ui.ctx());
    let w = ui.available_width();
    let summary = row(ui, w, 24.);
    let action = hit(ui, summary, "spotify-setup", "");
    let mut expanded = ui.data(|d| d.get_temp::<bool>(action.id)).unwrap_or(false);
    if action.clicked() {
        expanded = !expanded;
        ui.data_mut(|d| d.insert_temp(action.id, expanded));
    }
    let ink = blend(c.primary, c.soft, motion::hover(&action));
    symbol(
        ui,
        summary.left_center() + vec2(5., 0.),
        if expanded {
            icon::CARET_DOWN
        } else {
            icon::CARET_RIGHT
        },
        10.,
        ink,
        true,
    );
    label(
        ui,
        summary.left_center() + vec2(14., 0.),
        crate::i18n::tr("Как настроить приложение Spotify", "Set up your Spotify app"),
        13.,
        ink,
        w - 14.,
    );
    if !expanded {
        return;
    }
    ui.add_space(10.);
    let instructions = [
        crate::i18n::tr("Откройте Developer Dashboard под своим аккаунтом Premium. Выберите Create app и заполните название и описание.", "Open the Developer Dashboard with your Premium account. Select Create app and enter a name and description."),
        crate::i18n::tr("В Redirect URIs добавьте точный адрес ниже и сохраните его. Для Personal отдельная галочка Web API не нужна.", "Under Redirect URIs, add the exact address below and save. Personal apps don't need a separate Web API checkbox."),
        crate::i18n::tr("Вставьте Client ID со страницы приложения в MORA. Client Secret не нужен. Для другого аккаунта добавьте его почту в User Management.", "Paste the Client ID from the app page into MORA. No Client Secret is needed. For another account, add its email under User Management."),
        crate::i18n::tr("Нажмите «Войти в Spotify» и подтвердите права в браузере. Доступ к библиотеке, истории, топу, плейлистам и плееру запрашивается через PKCE.", "Click “Sign in to Spotify” and grant permissions in your browser. MORA uses PKCE to request access to your library, history, top items, playlists and player."),
        crate::i18n::tr("Откройте приложение Spotify. При запуске песни MORA найдёт активное устройство Connect. Если устройств несколько и ни одно не активно, выберите одно из списка.", "Open Spotify. When you play a song, MORA will find your active Connect device. If several devices are listed and none is active, choose one."),
    ];
    for (i, text) in instructions.iter().enumerate() {
        let p = ui.cursor().min;
        label(
            ui,
            p + vec2(24., 10.),
            &format!("{}.", i + 1),
            13.,
            c.primary,
            16.,
        );
        paragraph(ui, text, 40., 13., c.primary, 20.);
        if i == 1 {
            let code = row(ui, w, 22.);
            let copy = hit(ui, code, "copy-redirect", crate::i18n::tr("Скопировать Redirect URI", "Copy Redirect URI"));
            let ink = blend(c.text, c.soft, motion::hover(&copy));
            line(
                ui,
                code.left_center() + vec2(40., 0.),
                spotify::CALLBACK,
                FontId::monospace(13.),
                ink,
                w - 67.,
            );
            glyph(
                ui,
                code.left_center() + vec2((w - 14.).min(262.), 0.),
                icon::COPY,
                15.,
                ink,
            );
            if copy.clicked() {
                ui.ctx().copy_text(spotify::CALLBACK.into());
            }
        }
        ui.add_space(5.);
    }
    ui.add_space(8.);
    let link = row(ui, w.min(237.), 34.);
    dashboard(ui, link);
    ui.horizontal_wrapped(|ui| {
        ui.hyperlink_to(crate::i18n::tr("Создание приложения", "Create an app"), "https://developer.spotify.com/personal/documentation/web-api/concepts/apps");
        ui.hyperlink_to(crate::i18n::tr("Доступ", "Access"), "https://developer.spotify.com/personal/documentation/web-api/concepts/user-management");
        ui.hyperlink_to(crate::i18n::tr("Квоты", "Quotas"), "https://developer.spotify.com/personal/documentation/web-api/concepts/rate-limits-personal");
    });
    ui.collapsing(crate::i18n::tr("Запрашиваемые права Spotify", "Requested Spotify permissions"), |ui| {
        for scope in spotify::SCOPES {
            ui.monospace(*scope);
        }
    });
}

fn login_form(ui: &mut Ui, sp: &mut spotify::Browser) -> bool {
    let c = palette(ui.ctx());
    let w = ui.available_width();
    let waiting = sp.logging_in();
    let mut enter = false;
    paragraph(ui, crate::i18n::tr("Для входа нужен Spotify Premium.", "Spotify Premium is required to sign in."), 0., 14., c.text, 23.);
    ui.add_space(12.);
    if sp.env_client.is_some() {
        paragraph(
            ui,
            crate::i18n::tr("Client ID из MORA_SPOTIFY_CLIENT_ID", "Client ID from MORA_SPOTIFY_CLIENT_ID"),
            0.,
            14.,
            c.primary,
            23.,
        );
    } else {
        let title = row(ui, w, 24.);
        label(
            ui,
            title.left_center(),
            "Client ID",
            14.,
            c.primary,
            title.width(),
        );
        if !sp.client_input.is_empty()
            && !waiting
            && hit(
                ui,
                rect(title.right_top() - vec2(82., 0.), 82., 24.),
                "reset-client",
                "",
            )
            .clicked()
        {
            sp.client_input.clear();
            sp.login_status.clear();
        }
        if !sp.client_input.is_empty() && !waiting {
            label(
                ui,
                title.right_center() - vec2(77., 0.),
                crate::i18n::tr("Сбросить", "Reset"),
                13.,
                c.soft,
                77.,
            );
        }
        ui.add_space(6.);
        let resp = entry(
            ui,
            "Client ID",
            crate::i18n::tr("32 символа из Dashboard", "32 characters from Dashboard"),
            &mut sp.client_input,
            !waiting,
            false,
        );
        if resp.changed() {
            sp.login_status.clear();
        }
        enter = resp.lost_focus() && ui.input(|i| i.key_pressed(Key::Enter));
        ui.add_space(10.);
    }
    let id = sp.env_client.as_deref().unwrap_or(&sp.client_input);
    let valid = spotify::valid_id(id);
    if !waiting {
        if !valid {
            paragraph(
                ui,
                if id.trim().is_empty() {
                    crate::i18n::tr("Укажите Client ID своего приложения. Одного адреса переадресации недостаточно.", "Enter your app's Client ID. The redirect URI alone is not enough.")
                } else {
                    crate::i18n::tr("Проверьте Client ID. Нужны 32 символа из 0–9 и A–F.", "Check your Client ID. It must contain 32 characters from 0–9 and A–F.")
                },
                0.,
                13.,
                c.text,
                20.,
            );
        } else {
            paragraph(
                ui,
                crate::i18n::tr("Формат Client ID верный. После входа проверьте доступ в управлении аккаунтом.", "Valid Client ID format. After signing in, check access under Manage account."),
                0.,
                13.,
                c.text,
                20.,
            );
        }
        help(ui);
    }
    if !sp.login_status.is_empty() {
        ui.add_space(10.);
        paragraph(
            ui,
            &sp.login_status,
            0.,
            13.,
            if waiting { c.text } else { c.glow },
            20.,
        );
    }
    ui.add_space(16.);
    if waiting {
        let mut cancel = false;
        ui.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing = Vec2::splat(8.);
            if let Some(url) = sp.sign_in_link() {
                if button(ui, crate::i18n::tr("Открыть вход", "Open sign-in page"), true, true) {
                    ui.ctx().open_url(OpenUrl::new_tab(url.as_str()));
                }
                if button(ui, crate::i18n::tr("Скопировать ссылку", "Copy link"), false, true) {
                    ui.ctx().copy_text(url.to_string());
                }
            }
            cancel = button(ui, crate::i18n::tr("Отменить", "Cancel"), false, true);
        });
        return cancel;
    }
    let r = row(ui, w, 42.);
    let login = solid_button(
        ui,
        rect(r.min, w.min(149.), 42.),
        "spotify-login",
        "",
        crate::i18n::tr("Войти в Spotify", "Sign in to Spotify"),
        true,
        valid && !sp.busy(),
    );
    let opt = if w >= 330. {
        rect(r.min + vec2(167., 0.), 163., 42.)
    } else {
        row(ui, w.min(163.), 42.)
    };
    label(
        ui,
        opt.left_center(),
        crate::i18n::tr("Запомнить вход", "Remember sign-in"),
        13.,
        c.text,
        opt.width() - 44.,
    );
    switch(ui, opt, "remember-spotify", &mut sp.remember);
    (login || enter) && valid && !sp.busy()
}

impl Mora {
    pub(in crate::ui) fn spotify_source(&mut self, ui: &mut Ui) {
        let c = palette(ui.ctx());
        let w = ui.available_width();
        if std::mem::take(&mut self.sp.source_scroll) {
            ui.scroll_to_rect(
                rect(ui.cursor().min - vec2(0., 110.), w, 400.),
                Some(Align::Min),
            );
        }
        let signed_in = self.player.spotify.is_some();
        let waiting = self.sp.logging_in();
        if !waiting {
            ui.horizontal_wrapped(|ui| {
                ui.spacing_mut().item_spacing = Vec2::splat(8.);
                if signed_in {
                    let r = row(ui, w.min(216.), 42.);
                    if solid_button(
                        ui,
                        r,
                        "spotify-catalog",
                        "",
                        crate::i18n::tr("Открыть каталог Spotify", "Open Spotify catalog"),
                        true,
                        true,
                    ) {
                        self.navigate(Page::Spotify);
                    }
                }
                let title = match (signed_in, self.sp.source_expanded) {
                    (_, true) => crate::i18n::tr("Скрыть", "Hide"),
                    (true, _) => crate::i18n::tr("Управление аккаунтом", "Manage account"),
                    (false, _) => crate::i18n::tr("Подключить Spotify", "Connect Spotify"),
                };
                let width = if self.sp.source_expanded {
                    112.
                } else if signed_in {
                    212.
                } else {
                    181.
                };
                let r = row(ui, w.min(width), 42.);
                if solid_button(
                    ui,
                    r,
                    "spotify-source",
                    "",
                    title,
                    !signed_in && !self.sp.source_expanded,
                    true,
                ) {
                    self.sp.source_expanded = !self.sp.source_expanded;
                }
            });
            if !self.sp.source_expanded {
                if !self.sp.login_status.is_empty() {
                    ui.add_space(10.);
                    paragraph(ui, &self.sp.login_status, 0., 13., c.glow, 20.);
                }
                return;
            }
            ui.add_space(12.);
        }
        Frame::NONE
            .fill(c.panel)
            .corner_radius(16)
            .inner_margin(16)
            .show(ui, |ui| {
                ui.set_width(ui.available_width());
                if signed_in {
                    paragraph(
                        ui,
                        if self.sp.restore {
                            crate::i18n::tr("Вход сохранён в системном хранилище паролей.", "Sign-in saved in the system password manager.")
                        } else {
                            crate::i18n::tr("Вход действует до закрытия MORA.", "You will stay signed in until you close MORA.")
                        },
                        0.,
                        14.,
                        c.text,
                        22.,
                    );
                    let client = if self.sp.env_client.is_some() {
                        crate::i18n::tr("Client ID задан через MORA_SPOTIFY_CLIENT_ID.", "Client ID set via MORA_SPOTIFY_CLIENT_ID.")
                    } else if self.sp.saved_client.is_empty() {
                        crate::i18n::tr("Старый вход с общим Client ID. Для своего приложения выйдите и войдите с его Client ID.", "This session uses a legacy shared Client ID. To use your own app, sign out and sign back in with its Client ID.")
                    } else { crate::i18n::tr("Подключено ваше приложение Spotify.", "Your Spotify app is connected.") };
                    paragraph(ui, client, 0., 13., c.text, 20.);
                    if let Some(message) = self.player.spotify.as_ref().and_then(|s| s.api.wait_message()) {
                        paragraph(ui, &message,0.,13.,c.text,20.);
                        ui.ctx().request_repaint_after(Duration::from_secs(1));
                    } else if !self.sp.login_status.is_empty() {
                        paragraph(ui,&self.sp.login_status,0.,13.,c.text,20.);
                    }
                    help(ui);
                    ui.add_space(12.);
                    ui.horizontal_wrapped(|ui| {
                        ui.spacing_mut().item_spacing = Vec2::splat(8.);
                        if button(ui, crate::i18n::tr("Проверить доступ", "Check access"), false, !self.sp.busy()) {
                            self.check_spotify_access();
                        }
                        if button(ui, crate::i18n::tr("Аккаунт Spotify", "Spotify account"), false, true) {
                            ui.ctx()
                                .open_url(OpenUrl::new_tab("https://www.spotify.com/account/"));
                        }
                        let link = row(ui, 237., 34.);
                        dashboard(ui, link);
                        if button(ui, crate::i18n::tr("Выйти из Spotify", "Sign out of Spotify"), false, !self.sp.busy()) {
                            self.spotify_logout();
                        }
                    });
                } else {
                    self.spotify_sign_in(ui);
                }
            });
    }

    pub(in crate::ui) fn spotify_sign_in(&mut self, ui: &mut Ui) {
        if login_form(ui, &mut self.sp) {
            if self.sp.logging_in() {
                self.cancel_spotify_login();
            } else {
                self.spotify_login(false);
            }
        }
    }

    pub(in crate::ui) fn spotify_page(&mut self, ui: &mut Ui) {
        let c = palette(ui.ctx());
        let signed_in = self.player.spotify.is_some();
        if !signed_in {
            self.connect_spotify();
            return;
        }
        if self.sp.current.artist_uri().is_some() {
            self.spotify_catalog(ui);
            return;
        }
        let w = ui.available_width();
        let gap = if w < 480. { 12. } else { 18. };
        ui.add_space(2.);
        let back = row(ui, 133., 36.);
        let resp = hit(ui, back, "all-sources", "");
        let fg = blend(c.text, c.primary, motion::hover(&resp));
        glyph(
            ui,
            back.left_center() + vec2(8., 0.),
            icon::ARROW_LEFT,
            16.,
            fg,
        );
        label(
            ui,
            back.left_center() + vec2(22., 0.),
            crate::i18n::tr("Все источники", "All sources"),
            14.,
            fg,
            111.,
        );
        if resp.clicked() {
            let query = self.query.clone();
            self.switch_page(Page::Search);
            self.query = query;
            self.shell
                .search
                .resume(super::search::Scope::All, !self.query.trim().is_empty());
            self.shell.focus_search = true;
            return;
        }
        ui.add_space(gap);
        card_frame(ui).show(ui, |ui| {
            let w = ui.available_width();
            let header = row(ui, w, 53.);
            glyph(
                ui,
                header.left_center() + vec2(14., 0.),
                icon::SPOTIFY_LOGO,
                28.,
                c.primary,
            );
            bold(
                ui,
                header.min + vec2(40., 15.),
                "Spotify",
                26.,
                c.primary,
                w - 40.,
            );
            label(
                ui,
                header.min + vec2(40., 43.),
                crate::i18n::tr("Музыкальный источник", "Music source"),
                13.,
                c.muted,
                w - 40.,
            );
            let (status, len, tint) = if self.player.spotify.as_ref().is_some_and(|s| s.api.profile_blocked()) {
                (crate::i18n::tr("Нет доступа к API", "No API access"), 154., c.text)
            } else {
                (crate::i18n::tr("Вход выполнен", "Signed in"), 138., c.accent)
            };
            let pill = if w < len + 205. {
                ui.add_space(8.);
                row(ui, len, 28.)
            } else {
                rect(header.right_top() - vec2(len, 0.), len, 28.)
            };
            ui.painter().rect_filled(pill, 14, c.control);
            ui.painter()
                .circle_filled(pill.left_center() + vec2(14., 0.), 3.5, tint);
            medium(
                ui,
                pill.left_center() + vec2(23., 0.),
                status,
                12.,
                c.text,
                len - 26.,
            );
        });
        self.spotify_catalog(ui);
    }
}

#[test]
fn login_form_fits_the_reference_and_narrow_windows_without_submitting() {
    let ctx = Context::default();
    install_theme(&ctx);
    let mut sp = spotify::Browser::default();
    for width in [540., 320.] {
        let mut size = Vec2::ZERO;
        let _ = ctx.run(
            RawInput {
                screen_rect: Some(rect(Pos2::ZERO, width, 1200.)),
                ..Default::default()
            },
            |ctx| {
                CentralPanel::default().frame(Frame::NONE).show(ctx, |ui| {
                    ui.spacing_mut().item_spacing.y = 0.;
                    size = card_frame(ui)
                        .show(ui, |ui| assert!(!login_form(ui, &mut sp)))
                        .response
                        .rect
                        .size();
                });
            },
        );
        assert!((size.x - width).abs() < 1., "{size:?}");
        assert!(size.y < 380., "{size:?}");
    }
    assert!(sp.client_input.is_empty() && !sp.logging_in());
}

#[test]
fn only_an_explicit_login_action_starts_authorization() {
    let mut app = Mora::from_store(store::Store::open(None).unwrap(), String::new(), []);
    app.navigate(Page::Spotify);
    assert_eq!(app.page, Page::Settings);
    assert!(app.sp.source_expanded && app.sp.source_scroll && !app.sp.logging_in());
    app.search_music();
    assert!(app.page == Page::Search && app.shell.focus_search);
    app.switch_page(Page::Spotify);
    app.request();
    assert_eq!(app.page, Page::Settings);
    assert!(app.sp.source_expanded && !app.sp.logging_in());
}
