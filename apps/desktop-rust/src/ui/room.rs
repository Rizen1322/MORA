use super::*;
mod lobby;
mod stage;
mod workspace;
use crate::room::{DEFAULT_LOCAL, DEFAULT_RELAY, Room, Session, valid_code};
use serde_json::json;
impl Mora {
    pub(crate) fn poll_room(&mut self, ctx: &Context) {
        self.shell.room.poll(ctx, &mut self.player, &self.tracks);
        self.shell
            .room
            .resolve_covers(&self.store.accounts, &mut self.player);
    }
    pub(super) fn room_page(&mut self, ui: &mut Ui) {
        let mut room = std::mem::take(&mut self.shell.room);
        ui.spacing_mut().item_spacing.y = 0.;
        let top = (0.028 * ui.ctx().screen_rect().width()).clamp(20., 34.) - 36.;
        ui.add_space(top);
        if room.session.is_some() {
            live(self, ui, &mut room)
        } else {
            lobby::show(ui, &mut room, self.shell.tint)
        }
        if !room.notice.is_empty() {
            ui.add_space(12.);
            ui.label(&room.notice);
        }
        self.shell.room = room;
    }
}
fn frame(ui: &Ui, pad: i8) -> Frame {
    let c = palette(ui.ctx());
    Frame::NONE
        .fill(c.panel)
        .corner_radius(c.radius.unwrap_or(20))
        .inner_margin(pad)
        .stroke(Stroke::new(1_f32, c.line))
}

fn pill(ui: &mut Ui, ico: &str, text: &str, active: bool) -> bool {
    let width = ui
        .painter()
        .layout_no_wrap(text.into(), font("bold", 13.), Color32::WHITE)
        .size()
        .x
        + if ico.is_empty() { 29. } else { 49. };
    let r = row(ui, width, 34.);
    solid_button(
        ui,
        r,
        &format!("room-{ico}-{text}"),
        ico,
        text,
        active,
        true,
    )
}

fn tool(ui: &mut Ui, ico: &str, name: &str, on: bool) -> bool {
    let r = row(ui, 32., 34.);
    icon_button(ui, r.center(), name, ico, 17., on).clicked()
}

fn live(app: &mut Mora, ui: &mut Ui, room: &mut Room) {
    ui.set_max_width(ui.available_width().min(1240.));
    let c = palette(ui.ctx());
    let local = room.local;
    let addresses: Vec<String> = room.addresses().to_vec();
    let address = addresses.first().cloned();
    let Some(s) = room.session.as_mut() else {
        return;
    };
    let host = s.host();
    let mut leave_action: Option<bool> = None;
    frame(ui, 15).show(ui, |ui| {
        ui.set_width(ui.available_width());
        ui.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing = Vec2::splat(7.);
            let code = format!(
                "{}  {}",
                crate::i18n::tr("Комната", "Room"),
                s.view.code
            );
            if pill(ui, icon::COPY, &code, false) {
                ui.ctx().copy_text(s.view.code.clone())
            }
            let status = if s.reconnecting {
                crate::i18n::tr("переподключение…", "reconnecting…").to_string()
            } else {
                format!("{} · {} ms", crate::i18n::tr("в сети", "online"), s.ping)
            };
            ui.label(
                RichText::new(status)
                    .color(if s.reconnecting { c.glow } else { c.soft })
                    .size(12.),
            );
            let mut transfer = None;
            for (i, m) in s.view.members.iter().enumerate() {
                let name = m.name.chars().take(24).collect::<String>();
                let width = ui
                    .painter()
                    .layout_no_wrap(name.clone(), font("medium", 13.), c.text)
                    .size()
                    .x
                    + 45.;
                let r = row(ui, width.min(190.), 34.);
                ui.painter().rect_filled(r, 17, c.control);
                let crown = i == 0;
                glyph(
                    ui,
                    r.left_center() + vec2(17., 0.),
                    if crown { icon::CROWN } else { icon::USER },
                    16.,
                    if i == 0 { c.soft } else { c.muted },
                );
                medium(
                    ui,
                    r.left_center() + vec2(32., 0.),
                    &name,
                    13.,
                    c.primary,
                    r.width() - 40.,
                );
                if host
                    && i > 0
                    && hit(
                        ui,
                        r,
                        ("transfer-host", i),
                        &format!(
                            "{}: {name}",
                            crate::i18n::tr("Передать права хоста", "Transfer host")
                        ),
                    )
                    .clicked()
                {
                    transfer = Some(m.id.clone())
                }
            }
            if let Some(id) = transfer {
                s.give_host = Some(id)
            }
            if pill(
                ui,
                icon::SHARE_NETWORK,
                crate::i18n::tr("Пригласить", "Invite"),
                false,
            ) {
                let mut invite = format!(
                    "{}: {}",
                    crate::i18n::tr(
                        "Залетай в MORA слушать музыку вместе! Код комнаты",
                        "Join me in MORA to listen together! Room code"
                    ),
                    s.view.code
                );
                if local && let Some(base) = &address {
                    invite.push_str(&format!(
                        " · {} · {base} · {base}/join/{}",
                        crate::i18n::tr("Локальная сеть", "Local network"),
                        s.view.code
                    ))
                }
                ui.ctx().copy_text(invite);
            }
            if tool(
                ui,
                icon::ARROWS_CLOCKWISE,
                crate::i18n::tr("Синхронизировать сейчас", "Sync now"),
                false,
            ) {
                s.resync()
            }
            if host {
                let locked = s.view.open == Some(false);
                if tool(
                    ui,
                    if locked {
                        icon::LOCK_KEY
                    } else {
                        icon::LOCK_KEY_OPEN
                    },
                    if locked {
                        crate::i18n::tr("Открыть вход", "Open room")
                    } else {
                        crate::i18n::tr("Закрыть вход по коду", "Lock room")
                    },
                    locked,
                ) {
                    s.action("status", json!({"open":locked}))
                }
            }
            if tool(
                ui,
                icon::SLIDERS_HORIZONTAL,
                crate::i18n::tr("Настройки комнаты", "Room settings"),
                s.expanded,
            ) {
                s.expanded = !s.expanded
            }
            if pill(
                ui,
                icon::SIGN_OUT,
                if host {
                    crate::i18n::tr("Закрыть", "Close")
                } else {
                    crate::i18n::tr("Выйти", "Leave")
                },
                false,
            ) {
                leave_action = Some(false);
            }
        });
        if host
            && let Some(id) = s.give_host.clone()
            && let Some(member) = s.view.members.iter().find(|m| m.id == id)
        {
            ui.add_space(10.);
            let question = format!(
                "{} {}?",
                crate::i18n::tr(
                    "Передать права хоста пользователю",
                    "Transfer host privileges to"
                ),
                member.name
            );
            ui.horizontal_wrapped(|ui| {
                ui.label(question);
                if pill(
                    ui,
                    icon::CROWN,
                    crate::i18n::tr("Передать", "Transfer"),
                    true,
                ) {
                    s.action("transfer-host", json!({"targetMemberId":id}));
                    s.give_host = None;
                }
                if pill(ui, icon::X, crate::i18n::tr("Отмена", "Cancel"), false) {
                    s.give_host = None;
                }
            });
        }
        if local && !addresses.is_empty() {
            ui.add_space(8.);
            ui.horizontal_wrapped(|ui| {
                ui.label(
                    RichText::new(crate::i18n::tr("Адрес для друзей", "Address for friends"))
                        .color(c.text)
                        .size(13.),
                );
                for addr in &addresses {
                    if pill(ui, icon::COPY, addr, false) {
                        ui.ctx().copy_text(addr.clone());
                    }
                }
            });
        }
        if s.expanded {
            ui.add_space(12.);
            let mut toggle = |name: &str, value: &mut bool| {
                let r = row(ui, ui.available_width(), 40.);
                medium(ui, r.left_center(), name, 13.5, c.primary, r.width() - 58.);
                switch(
                    ui,
                    rect(r.right_center() - vec2(48., 13.), 48., 26.),
                    name,
                    value,
                )
            };
            if toggle(
                crate::i18n::tr("Синхронизация воспроизведения", "Playback sync"),
                &mut s.sync,
            ) {
                s.resync()
            }
            if host {
                toggle(
                    crate::i18n::tr("Авто-очередь от друзей", "Auto-queue from friends"),
                    &mut s.auto_queue,
                );
                if s.view.members.len() > 1
                    && pill(
                        ui,
                        icon::CROWN,
                        crate::i18n::tr("Передать права и выйти", "Transfer host & leave"),
                        false,
                    )
                {
                    leave_action = Some(true);
                }
            }
        }
        if s.unavailable {
            ui.add_space(10.);
            ui.colored_label(
                c.glow,
                crate::i18n::tr(
                    "Трек хоста не найден в вашей медиатеке или доступных сервисах.",
                    "The host's track was not found in your library or connected services.",
                ),
            );
        }
    });
    if let Some(transfer) = leave_action {
        room.leave_now(transfer);
        return;
    }
    ui.add_space(16.);
    stage::show(app, ui, s);
    ui.add_space(16.);
    workspace::show(app, ui, s, &mut room.notice);
}

fn input(
    ui: &mut Ui,
    r: Rect,
    value: &mut String,
    hint: &str,
    limit: usize,
    code: bool,
) -> Response {
    let c = palette(ui.ctx());
    ui.painter()
        .rect_filled(r, if code { 14 } else { 12 }, c.card);
    let mut child = ui.new_child(UiBuilder::new().max_rect(r));
    let text = TextEdit::singleline(value)
        .id(ui.id().with(("room-field", hint)))
        .frame(false)
        .hint_text(RichText::new(hint).color(if code {
            blend(c.muted, c.card, 0.53)
        } else {
            c.muted
        }))
        .char_limit(limit)
        .margin(Margin::symmetric(13, 0))
        .vertical_align(Align::Center)
        .horizontal_align(if code { Align::Center } else { Align::Min })
        .font(if code {
            font("display", 24.)
        } else {
            FontId::proportional(14.)
        });
    let resp = child.put(r, text);
    ui.painter().rect_stroke(
        r,
        if code { 14 } else { 12 },
        Stroke::new(
            1_f32,
            if resp.has_focus() {
                c.accent
            } else {
                c.tint(39)
            },
        ),
        StrokeKind::Inside,
    );
    resp
}

#[test]
fn lobby_and_live_views_render_without_contacting_the_relay() {
    let ctx = Context::default();
    install_theme(&ctx);
    let mut store = store::Store::open(None).unwrap();
    store.accounts = Default::default();
    let mut app = Mora::from_store(store, String::new(), []);
    app.switch_page(Page::Room);
    app.poll_room(&ctx);
    for role in [None, Some(false), Some(true)] {
        if let Some(host) = role {
            crate::room::tests::attach(&mut app.shell.room, &mut app.player, host);
            let session = app.shell.room.session.as_mut().unwrap();
            session.expanded = true;
            session.more = true;
            session.view.messages = serde_json::from_value(
                json!([{"memberId":"guest","from":"Тест","text":"Привет!","at":10000}]),
            )
            .unwrap();
            session.view.queue=serde_json::from_value(json!([{"id":"item","addedBy":"Тест","title":"Тестовая запись","artist":"Тест","source":"local"}])).unwrap();
        }
        for width in [1096., 760., 500., 345.] {
            app.shell.room.local = role.is_none() && width <= 760.;
            let mut saw_lan_warning = false;
            let mut size = Vec2::ZERO;
            let output = ctx.run(
                RawInput {
                    screen_rect: Some(rect(Pos2::ZERO, width, 2500.)),
                    ..Default::default()
                },
                |ctx| {
                    CentralPanel::default().frame(Frame::NONE).show(ctx, |ui| {
                        size = ui.scope(|ui| app.room_page(ui)).response.rect.size();
                    });
                },
            );
            for shape in output.shapes {
                if let Shape::Text(t) = shape.shape {
                    saw_lan_warning |= t.galley.text().contains("без шифрования");
                    assert!(
                        !t.galley.text().contains("use of widget ID"),
                        "{role:?} {width} ID clash {} {:?}",
                        t.galley.text(),
                        t.visual_bounding_rect()
                    );
                }
            }
            assert!(size.x <= width + 1., "{role:?} {width} {size:?}");
            assert!(size.y > 400. && size.y < 1950., "{role:?} {width} {size:?}");
            assert!(!app.shell.room.busy());
            assert_eq!(saw_lan_warning, app.shell.room.local);
            app.shell.room.local = false;
        }
    }
}
