use super::*;

fn heading(ui: &Ui, p: Pos2, text: &str, color: Color32) {
    let mut job = text::LayoutJob::simple_singleline(text.into(), font("bold", 11.), color);
    job.sections[0].format.extra_letter_spacing = 0.88;
    let galley = ui.painter().layout_job(job);
    ui.painter()
        .galley(p - vec2(0., galley.size().y * 0.5), galley, color);
}

fn panel(ui: &Ui, r: Rect, art: Option<Color32>) {
    let c = palette(ui.ctx());
    let rounding = CornerRadius::same(c.radius.unwrap_or(22));
    ui.painter().add(
        epaint::Shadow {
            offset: [0, 14],
            blur: 30,
            spread: 0,
            color: Color32::from_black_alpha(if c.light { 24 } else { 102 }),
        }
        .as_shape(r, rounding),
    );
    ui.painter().rect_filled(r, rounding, c.panel);
    if let Some(tint) = art {
        let min = r.min + Vec2::splat(1.);
        let nw = rounding.nw.saturating_sub(1);
        let min_dim = f32::from(nw) * 2.;
        let max_w = (r.width() - 2.).max(0.);
        let max_h = (r.height() - 2.).max(0.);
        for step in (1..=24).rev() {
            let f = step as f32 / 24.;
            let w = (r.width() * 0.58 * f).max(min_dim).min(max_w);
            let h = (r.height() * 0.51 * f).max(min_dim).min(max_h);
            let bounds = rect(min, w, h);
            let shape = CornerRadius {
                nw,
                ne: 2,
                se: (bounds.height() * 0.75) as u8,
                sw: 2,
            };
            ui.painter()
                .rect_filled(bounds, shape, blend(c.panel, tint, 0.22 * (1. - f)));
        }
    }
    ui.painter()
        .rect_stroke(r, rounding, Stroke::new(1_f32, c.line), StrokeKind::Inside);
}

fn modes(ui: &Ui, area: Rect, local: &mut bool, enabled: bool) {
    let c = palette(ui.ctx());
    ui.painter().rect(
        area,
        13,
        c.card,
        Stroke::new(1_f32, c.line),
        StrokeKind::Inside,
    );
    let r = area.shrink(5.);
    let w = (r.width() - 6.) / 2.;
    let slide = motion::slide(
        ui.ctx(),
        ui.id().with("room-mode"),
        if *local { 1. } else { 0. },
        0.24,
    );
    ui.painter().rect_filled(
        rect(r.min + vec2(slide * (w + 6.), 0.), w, r.height()),
        9,
        c.control,
    );
    for (i, (ic, text)) in [
        (icon::GLOBE, crate::i18n::tr("Интернет · Relay", "Internet · Relay")),
        (icon::WIFI_HIGH, crate::i18n::tr("Локальная сеть", "Local network")),
    ]
    .into_iter()
    .enumerate()
    {
        let part = rect(r.min + vec2(i as f32 * (w + 6.), 0.), w, r.height());
        let resp = hit(ui, part, ("room-mode", i), text);
        if resp.clicked() && enabled {
            *local = i == 1
        }
        let color = if *local == (i == 1) {
            c.primary
        } else {
            blend(c.text, c.primary, motion::hover(&resp))
        };
        let sz = if w < 118. { 10. } else { 12.5 };
        let text = if w < 120. {
            if i == 0 {
                crate::i18n::tr("Интернет", "Internet")
            } else {
                crate::i18n::tr("Локально", "Local")
            }
        } else {
            text
        };
        let text_width = ui
            .painter()
            .layout_no_wrap(text.into(), font("medium", sz), color)
            .size()
            .x;
        let x = part.center() - vec2((text_width + 21.) / 2., 0.);
        glyph(ui, x + vec2(7.5, 0.), ic, 15., color);
        medium(ui, x + vec2(21., 0.), text, sz, color, w - 18.);
    }
}

pub(super) fn show(ui: &mut Ui, room: &mut Room, tint: Color32) {
    let sw = ui.ctx().screen_rect().width();
    let w = ui.available_width().min(1040.);
    let stack = sw <= 960. || w < 760.;
    let left = if stack { w } else { (w - 20.) * 1.15 / 2.1 };
    let pad = (sw * 0.03).clamp(22., 32.) + 1.;
    let col = left - 2. * pad;
    let c = palette(ui.ctx());
    if room.hosting_in_background() {
        let prompt = if room.confirm_stop {
            crate::i18n::tr("Выключить сервер? Все участники потеряют связь с комнатой.", "Shut down the server? Everyone will be disconnected from the room.")
        } else {
            crate::i18n::tr("Локальный сервер работает на этом компьютере. Комната доступна участникам, пока сервер и MORA запущены.", "The local server runs on this computer. The room stays open while both the server and MORA are running.")
        };
        let note =
            preferences::wrapped(ui, prompt, FontId::proportional(13.), c.text, w - 40., 19.);
        let r = row(ui, w, 97. + note.size().y);
        panel(ui, r, None);
        let start = r.min + vec2(20., 22.);
        bold(ui, start, crate::i18n::tr("Локальная комната", "Local room"), 15., c.primary, w - 40.);
        ui.painter().galley(start + vec2(0., 15.), note, c.text);
        let p = r.left_bottom() + vec2(20., -50.);
        if room.confirm_stop {
            if solid_button(
                ui,
                rect(p, 124., 34.),
                "lan-stop-confirm",
                "",
                crate::i18n::tr("Выключить", "Turn off"),
                true,
                true,
            ) {
                room.stop_lan()
            }
            if solid_button(
                ui,
                rect(p + vec2(134., 0.), 104., 34.),
                "lan-stop-cancel",
                "",
                crate::i18n::tr("Отмена", "Cancel"),
                false,
                true,
            ) {
                room.confirm_stop = false;
            }
        } else if solid_button(
            ui,
            rect(p, 178., 34.),
            "lan-stop",
            "",
            crate::i18n::tr("Выключить сервер", "Shut down server"),
            false,
            true,
        ) {
            room.confirm_stop = true;
        }
        ui.add_space(16.);
        ui.ctx()
            .request_repaint_after(std::time::Duration::from_secs(5));
    }
    let sub = preferences::wrapped(
        ui,
        crate::i18n::tr("Единая очередь, волна и живые реакции в реальном времени — через интернет или локальную сеть.", "Share a queue and a Wave, and react live over the internet or a local network."),
        FontId::proportional(13.5),
        c.text,
        col.min(446.),
        20.25,
    );
    let lan_note = preferences::wrapped(
        ui,
        crate::i18n::tr(
            "Подключение через Radmin VPN / LAN (данные передаются без шифрования):\n1. Войдите с друзьями в одну сеть Radmin VPN (или общий Wi-Fi).\n2. Хост оставляет 127.0.0.1:38765 и нажимает «Создать комнату» — сверху появятся адрес (например, http://26.x.x.x:38765) и код.\n3. Друзья вставляют этот адрес в поле выше, вводят код справа и нажимают «Войти» (при блокировке разрешите порт 38765 в брандмауэре).",
            "Connect over Radmin VPN / LAN (unencrypted traffic, use a trusted network):\n1. Join the same Radmin VPN network (or local Wi-Fi) with friends.\n2. Host keeps 127.0.0.1:38765 and clicks \"Create room\" — an address (e.g. http://26.x.x.x:38765) and room code appear at the top.\n3. Friends paste that address above, enter the code on the right, and click \"Join\" (allow port 38765 in Windows Firewall if blocked).",
        ),
        FontId::proportional(12.),
        c.text,
        col,
        17.,
    );
    let extra = if room.local {
        86. + lan_note.size().y
    } else if room.details {
        98.
    } else {
        0.
    };
    let h = 332. + pad * 2. + sub.size().y + extra;
    let right_h = if stack { 332. } else { h };
    let bounds = row(ui, w, if stack { h + 20. + right_h } else { h });
    let primary = rect(bounds.min, left, h);
    let join = if stack {
        rect(primary.left_bottom() + vec2(0., 20.), w, right_h)
    } else {
        rect(primary.right_top() + vec2(20., 0.), w - left - 20., h)
    };
    panel(ui, primary, Some(tint));
    panel(ui, join, None);
    let p = primary.min + Vec2::splat(pad);
    let ready = !room.busy();
    glyph(ui, p + vec2(7., 8.), icon::USERS_THREE, 15., c.soft);
    if col >= 285. {
        heading(
            ui,
            p + vec2(22., 8.),
            crate::i18n::tr("СОВМЕСТНОЕ ПРОСЛУШИВАНИЕ · ЭФИР", "LISTEN TOGETHER · LIVE"),
            c.soft,
        )
    } else {
        heading(ui, p + vec2(22., 8.), crate::i18n::tr("СОВМЕСТНЫЙ ЭФИР", "LISTEN TOGETHER"), c.soft)
    }
    display(
        ui,
        p + vec2(0., 50.),
        crate::i18n::tr("Слушайте вместе", "Listen together"),
        (col / 11.5).clamp(18., 32.),
        c.primary,
        col,
    );
    let modes_y = 101. + sub.size().y;
    ui.painter().galley(p + vec2(0., 84.), sub, c.text);
    modes(
        ui,
        rect(p + vec2(0., modes_y), col, 45.),
        &mut room.local,
        ready,
    );
    let form = p + vec2(0., modes_y + 45.);
    medium(
        ui,
        form + vec2(0., 24.),
        crate::i18n::tr("Ваше имя в комнате", "Your name in the room"),
        12.5,
        c.text,
        col,
    );
    input(
        ui,
        rect(form + vec2(0., 41.), col, 44.),
        &mut room.name,
        crate::i18n::tr("Например, Аяз", "e.g. Alex"),
        32,
        false,
    );
    if solid_button(
        ui,
        rect(form + vec2(0., 101.), 179., 42.),
        "room-create",
        icon::USERS_THREE,
        crate::i18n::tr("Создать комнату", "Create room"),
        true,
        ready,
    ) {
        room.enter(ui.ctx(), true);
    }
    let base = form + vec2(0., 159.);
    ui.painter()
        .line_segment([base, base + vec2(col, 0.)], Stroke::new(1_f32, c.line));
    let line = rect(base + vec2(0., 7.), col, 22.);
    if room.local {
        medium(
            ui,
            line.left_center(),
            crate::i18n::tr("Адрес LAN-сервера", "LAN server address"),
            12.5,
            c.text,
            col,
        );
        input(
            ui,
            rect(base + vec2(0., 33.), col - 42., 40.),
            &mut room.local_url,
            "http://26.x.x.x:38765",
            200,
            false,
        );
        if icon_button(
            ui,
            base + vec2(col - 16., 53.),
            crate::i18n::tr("Свой сервер", "Custom server"),
            icon::ARROW_COUNTER_CLOCKWISE,
            17.,
            false,
        )
        .clicked()
        {
            room.local_url = DEFAULT_LOCAL.to_string()
        }
        ui.painter().galley(base + vec2(0., 82.), lan_note, c.text);
    } else {
        let resp = hit(ui, line, "relay-options", "");
        glyph(
            ui,
            line.left_center() + vec2(4., 0.),
            if room.details {
                icon::CARET_DOWN
            } else {
                icon::CARET_RIGHT
            },
            10.,
            c.text,
        );
        medium(
            ui,
            line.left_center() + vec2(14., 0.),
            crate::i18n::tr("Настройки Relay-сервера", "Relay server settings"),
            12.5,
            blend(c.text, c.primary, motion::hover(&resp)),
            col - 14.,
        );
        if resp.clicked() {
            room.details = !room.details
        }
        if room.details {
            input(
                ui,
                rect(base + vec2(0., 34.), col, 40.),
                &mut room.relay_url,
                DEFAULT_RELAY,
                300,
                false,
            );
            if solid_button(
                ui,
                rect(base + vec2(0., 82.), 111., 32.),
                "relay-save",
                "",
                crate::i18n::tr("Сохранить", "Save"),
                true,
                ready,
            ) {
                room.details = false
            }
            if solid_button(
                ui,
                rect(base + vec2(121., 82.), (col - 121.).min(147.), 32.),
                "relay-reset",
                "",
                crate::i18n::tr("По умолчанию", "Default"),
                false,
                ready,
            ) {
                room.relay_url = DEFAULT_RELAY.to_owned()
            }
        }
    }

    let p = join.min + Vec2::splat(pad);
    let w = join.width() - 2. * pad;
    heading(ui, p + vec2(0., 11.), crate::i18n::tr("ЕСТЬ ПРИГЛАШЕНИЕ?", "GOT AN INVITE?"), c.muted);
    display(ui, p + vec2(0., 40.), crate::i18n::tr("Войти по коду", "Join with a code"), 20., c.primary, w);
    let description = preferences::wrapped(
        ui,
        crate::i18n::tr("Введите 6-значный код активной комнаты друга.", "Enter the six-digit code for your friend's active room."),
        FontId::proportional(13.5),
        c.text,
        w,
        20.,
    );
    let note = preferences::wrapped(
        ui,
        crate::i18n::tr("Ведущий делится названиями треков и позицией. Музыка играет из вашей медиатеки или подключённых сервисов.", "The host shares track titles and playback position. Music plays from your library or connected services."),
        FontId::proportional(12.),
        c.muted,
        w,
        17.,
    );
    let start = p.y + 64. + description.size().y;
    let end = join.bottom() - pad - note.size().y;
    let gap = (end - start - 100.) / 3.;
    ui.painter().galley(p + vec2(0., 64.), description, c.text);
    ui.painter().galley(pos2(p.x, end), note, c.muted);
    input(
        ui,
        rect(pos2(p.x, start + gap), w, 58.),
        &mut room.code,
        "WDH3TG",
        10,
        true,
    );
    room.code.make_ascii_uppercase();
    if solid_button(
        ui,
        rect(pos2(p.x, start + gap * 2. + 58.), w, 42.),
        "room-join",
        "",
        crate::i18n::tr("Войти в комнату", "Join room"),
        false,
        ready && valid_code(room.code.trim()),
    ) {
        room.enter(ui.ctx(), false);
    }
}
