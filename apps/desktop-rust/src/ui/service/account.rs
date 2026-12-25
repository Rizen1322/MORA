use super::*;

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
    let mut expanded = ui.data(|d| d.get_temp::<bool>(action.id)).unwrap_or(true);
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
        "Как настроить приложение Spotify",
        13.,
        ink,
        w - 14.,
    );
    if !expanded {
        return;
    }
    ui.add_space(10.);
    let instructions = [
        "Откройте Dashboard под своим аккаунтом Premium и выберите Create app.",
        "Включите Web API. Добавьте адрес в Redirect URIs и нажмите Save.",
        "Скопируйте Client ID из Settings вашего приложения и вставьте его сюда. Затем нажмите «Войти в Spotify».",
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
            let copy = hit(ui, code, "copy-redirect", "Скопировать Redirect URI");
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
}

fn login_form(ui: &mut Ui, sp: &mut spotify::Browser) -> bool {
    let c = palette(ui.ctx());
    let w = ui.available_width();
    let waiting = sp.logging_in();
    let mut enter = false;
    paragraph(
        ui,
        "Войдите в Spotify Premium, чтобы слушать треки и свои плейлисты в MORA.",
        0.,
        14.,
        c.text,
        23.,
    );
    ui.add_space(12.);
    if sp.env_client.is_some() {
        paragraph(
            ui,
            "Client ID из MORA_SPOTIFY_CLIENT_ID",
            0.,
            14.,
            c.primary,
            23.,
        );
    } else {
        let title = row(ui, w.min(480.), 24.);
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
        }
        if !sp.client_input.is_empty() && !waiting {
            label(
                ui,
                title.right_center() - vec2(77., 0.),
                "Сбросить",
                13.,
                c.soft,
                77.,
            );
        }
        ui.add_space(81.);
        let field = row(ui, w.min(480.), 117.);
        ui.painter().rect(
            field,
            8,
            c.card,
            Stroke::new(1_f32, c.line),
            StrokeKind::Inside,
        );
        let resp = ui.new_child(UiBuilder::new().max_rect(field)).put(
            field,
            TextEdit::singleline(&mut sp.client_input)
                .hint_text(RichText::new("Пусто для стандартного входа").color(c.muted))
                .interactive(!waiting)
                .font(FontId::proportional(14.))
                .margin(Margin::symmetric(12, 48))
                .frame(false)
                .desired_width(field.width() - 24.),
        );
        enter = resp.lost_focus() && ui.input(|i| i.key_pressed(Key::Enter));
        if resp.has_focus() {
            ui.painter().rect_stroke(
                field.expand(3.),
                10,
                Stroke::new(2_f32, c.accent),
                StrokeKind::Inside,
            );
        }
        ui.add_space(23.);
        help(ui);
    }
    ui.add_space(26.);
    if waiting {
        if let Some(url) = sp.sign_in_link() {
            ui.horizontal_wrapped(|ui| {
                ui.hyperlink_to("Открыть вход", url.as_str());
                if ui.button("Скопировать ссылку").clicked() {
                    ui.ctx().copy_text(url.to_string());
                }
            });
            ui.add_space(10.);
        }
        let cancel = row(ui, w.min(125.), 42.);
        return solid_button(ui, cancel, "spotify-cancel", "", "Отменить", false, true);
    }
    let r = row(ui, w, 42.);
    let login = solid_button(
        ui,
        rect(r.min, w.min(149.), 42.),
        "spotify-login",
        "",
        "Войти в Spotify",
        true,
        !sp.busy(),
    );
    let opt = if w >= 330. {
        rect(r.min + vec2(167., 0.), 163., 42.)
    } else {
        row(ui, w.min(163.), 42.)
    };
    label(
        ui,
        opt.left_center(),
        "Запомнить вход",
        13.,
        c.text,
        opt.width() - 44.,
    );
    switch(ui, opt, "remember-spotify", &mut sp.remember);
    login || enter && !sp.busy()
}

impl Mora {
    pub(in crate::ui) fn spotify_page(&mut self, ui: &mut Ui) {
        let c = palette(ui.ctx());
        let signed_in = self.player.spotify.is_some();
        if self.shell.focus_search && !signed_in {
            self.navigate(Page::Search);
            self.shell.focus_search = true;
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
            "Все источники",
            14.,
            fg,
            111.,
        );
        if resp.clicked() {
            self.open_sources();
            return;
        }
        ui.add_space(gap);
        let mut disconnect = false;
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
                "Музыкальный источник",
                13.,
                c.muted,
                w - 40.,
            );
            let (status, len, tint) = if signed_in {
                ("Вход выполнен", 138., c.accent)
            } else {
                ("Требуется подключение", 176., c.muted)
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
            if signed_in {
                ui.add_space(14.);
                let account = row(ui, w, 28.);
                let resp = hit(ui, account, "manage-spotify", "");
                let mut open = ui.data(|d| d.get_temp::<bool>(resp.id)).unwrap_or(false);
                if resp.clicked() {
                    open = !open;
                    ui.data_mut(|d| d.insert_temp(resp.id, open));
                }
                let ink = blend(c.text, c.primary, motion::hover(&resp));
                label(
                    ui,
                    account.left_center(),
                    "Управление аккаунтом",
                    14.,
                    ink,
                    w - 22.,
                );
                glyph(
                    ui,
                    account.left_center() + vec2(178., 0.),
                    if open {
                        icon::CARET_UP
                    } else {
                        icon::CARET_DOWN
                    },
                    16.,
                    ink,
                );
                if open {
                    ui.add_space(10.);
                    let r = row(ui, 237., 34.);
                    dashboard(ui, r);
                    let off = if w >= 438. {
                        rect(r.right_top() + vec2(12., 0.), 189., 34.)
                    } else {
                        ui.add_space(8.);
                        row(ui, 189., 34.)
                    };
                    disconnect = solid_button(
                        ui,
                        off,
                        "disconnect-spotify",
                        "",
                        "Отключить аккаунт",
                        false,
                        !self.sp.busy(),
                    );
                }
            }
        });
        if disconnect {
            self.spotify_logout();
            return;
        }
        if signed_in {
            self.spotify_catalog(ui);
        } else {
            if !self.status.is_empty() {
                ui.add_space(gap);
                paragraph(
                    ui,
                    &self.status,
                    0.,
                    14.,
                    if self.sp.logging_in() { c.text } else { c.glow },
                    22.,
                );
            }
            ui.add_space(gap);
            let submit = card_frame(ui)
                .show(ui, |ui| {
                    ui.set_width(ui.available_width().min(504.));
                    login_form(ui, &mut self.sp)
                })
                .inner;
            if submit {
                if self.sp.logging_in() {
                    self.spotify_logout();
                } else {
                    self.spotify_login(false);
                }
            }
        }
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
        if width == 540. {
            assert!((size.y - 618.).abs() < 26., "{size:?}");
        }
    }
    assert!(sp.client_input.is_empty() && !sp.logging_in());
}

#[test]
fn signed_out_search_shortcut_opens_global_search() {
    let ctx = Context::default();
    let mut app = Mora::from_store(store::Store::open(None).unwrap(), String::new(), []);
    app.navigate(Page::Spotify);
    app.search_music();
    let _ = ctx.run(RawInput::default(), |ctx| {
        CentralPanel::default().show(ctx, |ui| app.spotify_page(ui));
    });
    assert!(app.page == Page::Search && app.shell.focus_search);
    assert!(!app.sp.logging_in());
}
