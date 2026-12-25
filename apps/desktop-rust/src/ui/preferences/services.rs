use super::*;
mod yandex;

impl Mora {
    pub(super) fn source_options(&mut self, ui: &mut Ui) -> bool {
        let spotify = self.player.spotify.is_some();
        let a = &self.store.accounts;
        let yandex = a.yandex.is_some();

        let sources = [
            (Page::Import, "Файлы из вашей коллекции", true),
            (
                Page::Online(Catalog::YouTube),
                "Поиск на YouTube и в YouTube Music",
                true,
            ),
            (
                Page::Online(Catalog::SoundCloud),
                "Поиск на SoundCloud",
                true,
            ),
            (
                Page::Online(Catalog::Subsonic),
                "Ваш музыкальный сервер и личная коллекция.",
                a.subsonic.is_some(),
            ),
            (
                Page::Online(Catalog::Jamendo),
                "Поиск и популярные треки Jamendo.",
                a.jamendo.is_some(),
            ),
            (
                Page::Online(Catalog::Audius),
                "Поиск и популярные треки Audius.",
                true,
            ),
        ];
        if !yandex {
            self.yandex_invite(ui);
            ui.add_space(20.);
        }
        let count = sources.iter().filter(|s| s.2).count() + spotify as usize + yandex as usize;
        self.connection_status(ui, count, sources.len() + 2);
        ui.add_space(16.);
        self.source(
            ui,
            Page::Spotify,
            "Поиск, плейлисты и любимые треки. Для воспроизведения нужен Spotify Premium.",
            spotify,
        );
        ui.add_space(16.);
        self.source(
            ui,
            Page::Online(Catalog::Yandex),
            if yandex {
                "Моя волна, любимые треки и плейлисты из Яндекс Музыки."
            } else {
                "Войдите в Яндекс Музыку, чтобы открыть свою коллекцию."
            },
            yandex,
        );
        let mut changed = false;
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
        let cols = (((ui.available_width() + 16.) / 376.).floor() as usize).max(1);
        let width = (ui.available_width() + 16.) / cols as f32 - 16.;
        ui.spacing_mut().item_spacing = Vec2::splat(16.);
        for line in sources.chunks(cols) {
            ui.horizontal_top(|ui| {
                for &(page, desc, on) in line {
                    ui.allocate_ui_with_layout(
                        vec2(width, 0.),
                        Layout::top_down(Align::Min),
                        |ui| {
                            ui.set_width(width);
                            self.source(ui, page, desc, on);
                        },
                    );
                }
            });
        }

        changed
    }

    fn yandex_invite(&mut self, ui: &mut Ui) {
        let c = palette(ui.ctx());
        let w = ui.available_width();
        let stacked = w < 580.;
        let detail = wrapped(
            ui,
            "Войдите в аккаунт Яндекса в браузере и подтвердите вход с помощью кода.",
            FontId::proportional(13.),
            c.text,
            w - if stacked { 36. } else { 206. },
            20.,
        );
        let h = 58. + detail.size().y + if stacked { 46. } else { 0. };
        let r = row(ui, w, h);
        let mut path = Vec::new();
        epaint::tessellator::path::rounded_rectangle(&mut path, r, CornerRadius::same(18).into());
        let mut mesh = Mesh::default();
        for p in path {
            mesh.colored_vertex(p, blend(c.card, c.accent, 0.12 * (r.right() - p.x) / w));
        }
        for i in 2..mesh.vertices.len() as u32 {
            mesh.add_triangle(0, i - 1, i);
        }
        ui.painter().add(mesh);
        ui.painter().rect_stroke(
            r,
            18,
            Stroke::new(1_f32, c.accent.gamma_multiply(0.24)),
            StrokeKind::Inside,
        );
        bold(
            ui,
            r.min + vec2(18., 27.),
            "Подключение Яндекс Музыки",
            15.,
            c.primary,
            w - 36.,
        );
        ui.painter().galley(r.min + vec2(18., 42.), detail, c.text);
        let p = if stacked {
            r.left_bottom() + vec2(18., -50.)
        } else {
            r.right_center() - vec2(170., 17.)
        };
        if solid_button(
            ui,
            rect(p, 152., 34.),
            "yandex-signin",
            icon::ARROW_SQUARE_OUT,
            "Войти в Яндекс",
            false,
            !self.ya_login.busy(),
        ) {
            self.connect_yandex();
        }
    }

    pub(in crate::ui) fn connect_yandex(&mut self) {
        self.open_sources();
        self.ya_account.open(self.ya_login.saved);
    }

    fn connection_status(&self, ui: &mut Ui, count: usize, total: usize) {
        let c = palette(ui.ctx());
        let a = &self.store.accounts;
        let key = Id::new((
            "provider-check",
            self.player.spotify.is_some(),
            a.yandex.is_some(),
            self.ya_account.current.as_ref().map(|p| &p.uid),
            a.soundcloud.is_some(),
            a.jamendo.is_some(),
            a.subsonic.is_some(),
        ));
        let status = ui.data(|d| d.get_temp::<(bool, String)>(key));
        let busy = status.as_ref().is_some_and(|s| s.0);
        let w = ui.available_width();
        let r = row(ui, w, 34.);
        label(
            ui,
            r.left_center(),
            &format!("Подключено {count} из {total}"),
            13.,
            c.text,
            w,
        );
        let btn = if w < 380. {
            ui.add_space(8.);
            row(ui, 214., 34.)
        } else {
            rect(r.right_top() - vec2(214., 0.), 214., 34.)
        };
        if solid_button(
            ui,
            btn,
            "source-check",
            icon::ARROW_CLOCKWISE,
            if busy {
                "Проверяю…"
            } else {
                "Проверить подключения"
            },
            false,
            !busy,
        ) {
            let ctx = ui.ctx().clone();
            let a = a.clone();
            let api = self.player.spotify.as_ref().map(|sp| sp.api.clone());
            ui.data_mut(|d| d.insert_temp(key, (true, String::new())));
            tokio::spawn(async move {
                let result = check_accounts(a, api).await;
                ctx.data_mut(|d| d.insert_temp(key, (false, result)));
                ctx.request_repaint();
            });
        }
        if let Some((false, message)) = status {
            ui.add_space(8.);
            ui.label(RichText::new(message).color(c.text).size(13.));
        }
    }
    fn source(&mut self, ui: &mut Ui, page: Page, desc: &str, connected: bool) {
        ui.push_id(("source", page), |ui| {
            self.source_card(ui, page, desc, connected)
        });
    }

    fn source_card(&mut self, ui: &mut Ui, page: Page, desc: &str, connected: bool) {
        let c = palette(ui.ctx());
        let spotify = page == Page::Spotify;
        let yandex = page == Page::Online(Catalog::Yandex);
        let name = match page {
            Page::Online(kind) => kind.name(),
            Page::Spotify => "Spotify",
            _ => "Локальные файлы",
        };
        let meta = match page {
            Page::Import => "На этом устройстве",
            Page::Online(Catalog::Yandex | Catalog::YouTube) => "Неофициальный API",
            Page::Online(Catalog::SoundCloud) if self.store.accounts.soundcloud.is_none() => {
                "Без входа"
            }
            _ => "Официальный API",
        };
        Frame::NONE
            .fill(c.card)
            .inner_margin(17)
            .corner_radius(c.radius.unwrap_or(20))
            .stroke(Stroke::new(1_f32, c.line))
            .show(ui, |ui| {
                ui.spacing_mut().item_spacing.y = 0.;
                let w = ui.available_width();
                let r = row(ui, w, 45.);
                let inset = if spotify { 36. } else { 0. };
                if spotify {
                    glyph(
                        ui,
                        r.left_center() + vec2(12., 0.),
                        icon::SPOTIFY_LOGO,
                        24.,
                        c.primary,
                    );
                }
                bold(
                    ui,
                    r.min + vec2(inset, 11.),
                    name,
                    18.,
                    c.primary,
                    w - inset,
                );
                label(ui, r.min + vec2(inset, 35.), meta, 13., c.muted, w - inset);
                let (status, len) = if spotify && self.sp.logging_in() {
                    ("Ожидает входа", 135.)
                } else if !connected {
                    ("Требуется подключение", 176.)
                } else if spotify {
                    ("Вход выполнен", 132.)
                } else {
                    ("Подключено", 107.)
                };
                let title_width = ui
                    .painter()
                    .layout_no_wrap(name.into(), font("bold", 18.), c.primary)
                    .size()
                    .x
                    .max(145.)
                    + inset;
                let pill = if w >= title_width + len + 12. {
                    rect(r.right_top() - vec2(len, 0.), len, 28.)
                } else {
                    ui.add_space(12.);
                    row(ui, len, 28.)
                };
                ui.painter().rect_filled(
                    pill,
                    14,
                    if connected {
                        blend(c.card, c.accent, 0.12)
                    } else {
                        c.control
                    },
                );
                ui.painter().circle_filled(
                    pill.left_center() + vec2(13., 0.),
                    3.5,
                    if connected { c.accent } else { c.muted },
                );
                medium(
                    ui,
                    pill.left_center() + vec2(23., 0.),
                    status,
                    12.,
                    if connected { c.soft } else { c.text },
                    len - 25.,
                );
                ui.add_space(14.);
                let hint = wrapped(ui, desc, FontId::proportional(14.), c.text, w, 22.);
                let p = row(ui, w, hint.size().y).min;
                ui.painter().galley(p, hint, c.text);
                ui.add_space(14.);
                if spotify {
                    let button = row(ui, w.min(if connected { 216. } else { 181. }), 42.);
                    if solid_button(
                        ui,
                        button,
                        name,
                        "",
                        if connected {
                            "Открыть каталог Spotify"
                        } else {
                            "Подключить Spotify"
                        },
                        true,
                        true,
                    ) {
                        self.navigate(Page::Spotify);
                    }
                    if connected {
                        ui.add_space(10.);
                        let out = row(ui, 175., 36.);
                        if solid_button(
                            ui,
                            out,
                            "spotify-source-logout",
                            icon::SIGN_OUT,
                            "Выйти из Spotify",
                            false,
                            true,
                        ) {
                            self.spotify_logout()
                        }
                    }
                    return;
                }
                if page == Page::Import {
                    self.import_actions(ui, false);
                } else if yandex {
                    self.yandex_source(ui);
                } else if let Page::Online(kind) = page {
                    if connected {
                        self.source_search(ui, kind);
                    }
                    if matches!(
                        kind,
                        Catalog::SoundCloud | Catalog::Subsonic | Catalog::Jamendo
                    ) {
                        if connected {
                            ui.add_space(12.);
                        }
                        self.source_account(ui, kind);
                    }
                }
                ui.add_space(14.);
                let summary = row(ui, w, 49.);
                ui.painter()
                    .hline(summary.x_range(), summary.top(), Stroke::new(1_f32, c.line));
                let hit = hit(ui, summary, ("source-more", page), "");
                let mut open = ui.data(|d| d.get_temp::<bool>(hit.id)).unwrap_or(false);
                if hit.clicked() {
                    open = !open;
                    ui.data_mut(|d| d.insert_temp(hit.id, open));
                }
                medium(
                    ui,
                    summary.left_center() + vec2(0., 2.),
                    "Подробнее",
                    13.,
                    blend(c.text, c.primary, motion::hover(&hit)),
                    w,
                );
                if open {
                    let mix = page != Page::Online(Catalog::Audius);
                    ui.horizontal_wrapped(|ui| {
                        ui.spacing_mut().item_spacing = Vec2::splat(6.);
                        for (cap, on) in [
                            ("поиск", true),
                            ("воспроизведение", true),
                            ("анализ", mix),
                            ("AutoMix", mix),
                        ] {
                            ui.add(Label::new(
                                RichText::new(format!(
                                    "{} {cap}",
                                    if on { icon::CHECK } else { icon::X }
                                ))
                                .color(if on { c.soft } else { c.muted })
                                .size(12.),
                            ));
                        }
                    });
                    ui.add_space(12.);
                    let go = row(ui, w.min(194.), 34.);
                    if solid_button(
                        ui,
                        go,
                        "open-source",
                        icon::ARROW_UP_RIGHT,
                        if page == Page::Import {
                            "Добавить музыку"
                        } else {
                            "Открыть каталог"
                        },
                        false,
                        true,
                    ) {
                        self.navigate(page);
                    }
                }
            });
    }

    fn source_account(&mut self, ui: &mut Ui, kind: Catalog) {
        let (login, token) = match kind {
            Catalog::SoundCloud => (&mut self.sc_login, &mut self.store.accounts.soundcloud),
            Catalog::Subsonic => (&mut self.subsonic_login, &mut self.store.accounts.subsonic),
            Catalog::Jamendo => (&mut self.jamendo_login, &mut self.store.accounts.jamendo),
            _ => return,
        };
        if login.busy() {
            ui.spinner();
            return;
        }
        if let Some(secret) = token.as_deref() {
            let mut remember = login.saved;
            let w = ui.available_width();
            let r = row(ui, w, 38.);
            medium(
                ui,
                r.left_center(),
                "Запомнить вход",
                13.,
                palette(ui.ctx()).text,
                w - 54.,
            );
            if switch_at(
                ui,
                rect(r.right_top() - vec2(46., 0.), 46., 38.),
                "save-account",
                &mut remember,
                true,
            ) {
                if remember {
                    login.remember(secret)
                } else {
                    login.forget()
                }
                self.save_settings();
                return;
            }
            ui.add_space(6.);
            let btn = row(ui, 122., 36.);
            if solid_button(
                ui,
                btn,
                "source-signout",
                icon::SIGN_OUT,
                "Выйти",
                false,
                true,
            ) {
                login.forget();
                *token = None;
                self.clear_provider(kind);
                self.save_settings();
            }
            return;
        }
        let id = ui.id().with(("credential-form", kind));
        let open = ui.data(|d| d.get_temp::<bool>(id)).unwrap_or(false);
        let b = row(ui, ui.available_width().min(145.), 38.);
        if solid_button(
            ui,
            b,
            "open-credentials",
            "",
            if open {
                "Скрыть"
            } else {
                "Подключить"
            },
            !open,
            true,
        ) {
            ui.data_mut(|d| d.insert_temp(id, !open));
        }
        if open {
            ui.add_space(12.);
            ui.scope(|ui| {
                ui.spacing_mut().item_spacing.y = 9.;
                self.provider_credentials(ui, kind);
                if kind == Catalog::Subsonic && !self.status.is_empty() {
                    ui.label(&self.status);
                }
            });
        }
    }
    fn source_search(&mut self, ui: &mut Ui, kind: Catalog) {
        let c = palette(ui.ctx());
        let w = ui.available_width();
        let id = ui.id().with(("source-query", kind));
        let mut open = ui.data(|d| d.get_temp::<bool>(id)).unwrap_or(false);
        let find = row(ui, if open { 164. } else { 154. }, 42.);
        let toggle = solid_button(
            ui,
            find,
            kind.name(),
            icon::MAGNIFYING_GLASS,
            if open {
                "Скрыть поиск"
            } else {
                "Найти треки"
            },
            false,
            true,
        );
        if toggle {
            open = !open;
            ui.data_mut(|d| d.insert_temp(id, open));
        }
        if !open {
            return;
        }
        ui.add_space(14.);
        let top = row(ui, w, 13.);
        ui.painter()
            .hline(top.x_range(), top.top(), Stroke::new(1_f32, c.line));
        let field = row(ui, w, 46.);
        ui.painter().rect(
            field,
            23,
            c.control,
            Stroke::new(1_f32, c.line),
            StrokeKind::Inside,
        );
        glyph(
            ui,
            field.left_center() + vec2(23., 0.),
            icon::MAGNIFYING_GLASS,
            18.,
            c.muted,
        );
        let mut query = ui
            .data(|d| d.get_temp::<String>(id.with("draft")))
            .unwrap_or_default();
        let input = field.shrink2(vec2(44., 0.));
        let response = ui.new_child(UiBuilder::new().max_rect(field)).put(
            input,
            TextEdit::singleline(&mut query)
                .frame(false)
                .char_limit(200)
                .margin(Margin::symmetric(0, 12))
                .font(FontId::proportional(14.))
                .hint_text(format!("Поиск в {}", kind.name())),
        );
        if response.changed() {
            ui.data_mut(|d| d.insert_temp(id.with("draft"), query.clone()));
        }
        if toggle {
            response.request_focus();
        }
        let entered = response.lost_focus() && ui.input(|i| i.key_pressed(Key::Enter));
        let go = icon_button(
            ui,
            field.right_center() - vec2(23., 0.),
            "Найти",
            icon::ARROW_RIGHT,
            18.,
            false,
        )
        .clicked();
        ui.add_space(8.);
        let action = row(ui, 171., 34.);
        let picks = matches!(kind, Catalog::Jamendo | Catalog::Subsonic | Catalog::Audius)
            || kind == Catalog::SoundCloud && self.store.accounts.soundcloud.is_some();
        let label = if picks {
            "Показать подборку"
        } else if kind == Catalog::YouTube {
            "YouTube Music"
        } else {
            "Открыть каталог"
        };
        let button = solid_button(ui, action, label, "", label, false, true);
        if go || entered || button {
            self.navigate(Page::Online(if button && kind == Catalog::YouTube {
                Catalog::Music
            } else {
                kind
            }));
            if !button || !picks {
                self.query = query;
            }
            if !self.query.trim().is_empty() || picks {
                self.request();
            } else {
                self.shell.focus_search = true;
            }
        }
        ui.add_space(8.);
    }
}

// Checks use existing authenticated metadata endpoints. Never send the search draft or playback history.
async fn check_accounts(a: catalog::Accounts, spotify: Option<spotify::Api>) -> String {
    let mut failed = Vec::new();
    let mut checked = 0;
    let (sp, ya, sc, sub, jam) = tokio::join!(
        async {
            if let Some(api) = spotify {
                Some(api.devices().await.is_ok())
            } else {
                None
            }
        },
        async {
            if a.yandex.is_some() {
                Some(catalog::yandex::playlists(&a).await.is_ok())
            } else {
                None
            }
        },
        async {
            if let Some(token) = &a.soundcloud {
                Some(
                    soundcloud::browse(token.clone(), soundcloud::View::Playlists)
                        .await
                        .is_ok(),
                )
            } else {
                None
            }
        },
        async {
            if a.subsonic.is_some() {
                Some(catalog::search(Catalog::Subsonic, "", &a).await.is_ok())
            } else {
                None
            }
        },
        async {
            if a.jamendo.is_some() {
                Some(catalog::search(Catalog::Jamendo, "", &a).await.is_ok())
            } else {
                None
            }
        }
    );
    for (name, result) in [
        ("Spotify", sp),
        ("Яндекс Музыка", ya),
        ("SoundCloud", sc),
        ("Navidrome / Subsonic", sub),
        ("Jamendo", jam),
    ] {
        if let Some(ok) = result {
            checked += 1;
            if !ok {
                failed.push(name);
            }
        }
    }
    if checked == 0 {
        "Нет подключённых аккаунтов для проверки.".into()
    } else if failed.is_empty() {
        format!("Аккаунты проверены · {checked}")
    } else {
        format!("Не удалось проверить подключение · {}", failed.join(", "))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn anonymous_checks_have_no_remote_accounts() {
        let summary = check_accounts(catalog::Accounts::default(), None).await;
        assert_eq!(summary, "Нет подключённых аккаунтов для проверки.");
    }

    #[test]
    fn spotify_card_opens_the_form_before_authorization() {
        let ctx = Context::default();
        install_theme(&ctx);
        let mut store = store::Store::open(None).unwrap();
        store.accounts = Default::default();
        let mut app = Mora::from_store(store, String::new(), []);
        app.open_sources();
        let pos = pos2(87., 270.);
        let button = |pressed| Event::PointerButton {
            pos,
            button: PointerButton::Primary,
            pressed,
            modifiers: Modifiers::NONE,
        };
        for events in [
            vec![],
            vec![Event::PointerMoved(pos), button(true)],
            vec![button(false)],
        ] {
            let _ = ctx.run(
                RawInput {
                    screen_rect: Some(rect(Pos2::ZERO, 1096., 2000.)),
                    events,
                    ..Default::default()
                },
                |ctx| {
                    CentralPanel::default().frame(Frame::NONE).show(ctx, |ui| {
                        ui.spacing_mut().item_spacing.y = 0.;
                        app.source_options(ui);
                    });
                },
            );
        }
        assert_eq!(app.page, Page::Spotify);
        assert!(!app.sp.logging_in());
        assert!(app.pending.is_none());
    }
}
