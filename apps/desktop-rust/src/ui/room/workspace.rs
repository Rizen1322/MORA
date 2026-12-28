use super::*;

pub(super) fn show(app: &mut Mora, ui: &mut Ui, s: &mut Session, notice: &mut String) {
    let w = ui.available_width();
    let stack = ui.ctx().screen_rect().width() <= 960. || w < 750.;
    let left = if stack {
        w
    } else {
        ((w - 16.) * 1.55 / 2.55).min(w - 316.)
    };
    let width = if stack { w } else { w - left - 16. };
    let start = ui.cursor().min;
    let mut list = ui.new_child(
        UiBuilder::new()
            .id_salt("room-playlist")
            .max_rect(rect(start, left, 445.)),
    );
    list.set_width(left);
    frame(&list, 20).show(&mut list, |ui| {
        ui.set_width(ui.available_width());
        queue(app, ui, s, notice);
    });
    let y = if stack {
        list.min_rect().height() + 16.
    } else {
        0.
    };
    let origin = start + vec2(if stack { 0. } else { left + 16. }, y);
    let mut messages = ui.new_child(
        UiBuilder::new()
            .id_salt("room-chat")
            .max_rect(rect(origin, width, 445.)),
    );
    messages.set_width(width);
    frame(&messages, 20).show(&mut messages, |ui| {
        ui.set_width(ui.available_width());
        chat(ui, s);
    });
    row(
        ui,
        w,
        list.min_rect()
            .height()
            .max(messages.min_rect().height() + y),
    );
}

fn chat(ui: &mut Ui, s: &mut Session) {
    let c = palette(ui.ctx());
    let w = ui.available_width();
    let header = row(ui, w, 26.);
    bold(
        ui,
        header.left_center(),
        crate::i18n::tr("Чат комнаты", "Room chat"),
        17.,
        c.primary,
        w - 40.,
    );
    ui.painter().text(
        header.right_center(),
        Align2::RIGHT_CENTER,
        s.view.messages.len().to_string(),
        font("medium", 13.),
        c.muted,
    );
    ui.add_space(12.);
    ScrollArea::vertical()
        .id_salt("room-messages")
        .stick_to_bottom(true)
        .auto_shrink(false)
        .max_height(232.)
        .show(ui, |ui| {
            if s.view.messages.is_empty() {
                ui.add_space(84.);
                ui.label(
                    RichText::new(crate::i18n::tr("Напишите участникам комнаты.", "Send a message to the room."))
                        .size(13.)
                        .color(c.muted),
                );
            }
            let offset =
                ::time::UtcOffset::current_local_offset().unwrap_or(::time::UtcOffset::UTC);
            for m in s
                .view
                .messages
                .iter()
                .skip(s.view.messages.len().saturating_sub(30))
            {
                let mine = m.member_id.as_deref() == Some(&s.member_id);
                let fill = if mine {
                    blend(c.card, c.accent, 0.12)
                } else {
                    c.card
                };
                let text = preferences::wrapped(
                    ui,
                    &m.text,
                    FontId::proportional(14.),
                    c.primary,
                    ui.available_width() - 26.,
                    19.,
                );
                let r = row(ui, ui.available_width(), text.size().y + 40.);
                ui.painter().rect_filled(r, 12, fill);
                medium(
                    ui,
                    r.min + vec2(12., 14.),
                    &m.from,
                    12.,
                    if mine { c.soft } else { c.text },
                    r.width() - 72.,
                );
                if let Ok(ts) = ::time::OffsetDateTime::from_unix_timestamp(m.at / 1000) {
                    let time = ts.to_offset(offset);
                    ui.painter().text(
                        r.right_top() + vec2(-10., 14.),
                        Align2::RIGHT_CENTER,
                        format!("{:02}:{:02}", time.hour(), time.minute()),
                        FontId::proportional(11.),
                        c.muted,
                    );
                }
                ui.painter().galley(r.min + vec2(12., 28.), text, c.primary);
                ui.add_space(8.);
            }
        });
    ui.add_space(10.);
    ui.horizontal_wrapped(|ui| {
        ui.spacing_mut().item_spacing = Vec2::splat(5.);
        for (ico, text) in [
            (icon::FIRE, crate::i18n::tr("Огонь", "Fire")),
            (icon::HEADPHONES, crate::i18n::tr("На повтор", "Play again")),
            (icon::HANDS_CLAPPING, crate::i18n::tr("В очередь", "Queue")),
            (icon::LIGHTNING, crate::i18n::tr("Скип", "Skip")),
        ] {
            if pill(ui, ico, text, false) {
                s.chat(text)
            }
        }
    });
    ui.add_space(12.);
    let form = row(ui, w, 42.);
    input(
        ui,
        rect(form.min, w - 52., 42.),
        &mut s.draft,
        crate::i18n::tr("Написать в комнату…", "Message the room…"),
        240,
        false,
    );
    let send = rect(form.right_top() - vec2(42., 0.), 42., 42.);
    if solid_button(
        ui,
        send,
        "send-room-chat",
        icon::PAPER_PLANE_RIGHT,
        "",
        true,
        !s.draft.trim().is_empty(),
    ) {
        let text = std::mem::take(&mut s.draft);
        s.chat(&text);
    }
}

fn queue(app: &mut Mora, ui: &mut Ui, s: &mut Session, notice: &mut String) {
    let w = ui.available_width();
    let c = palette(ui.ctx());
    let head = row(ui, w, 26.);
    bold(
        ui,
        head.left_center(),
        &crate::i18n::format_tr!("Очередь комнаты  ·  {}", "Room queue  ·  {}", s.view.queue.len()),
        17.,
        c.primary,
        w,
    );
    ui.add_space(12.);
    let mut play = None;
    let mut add = None;
    ui.horizontal_wrapped(|ui| {
        ui.spacing_mut().item_spacing = Vec2::splat(7.);
        if let Some(t) = app.player.current()
            && pill(ui, icon::PLUS, crate::i18n::tr("Текущий трек", "Current track"), false)
        {
            add = Some(t.clone())
        }
        if s.shared_wave && pill(ui, icon::SPARKLE, crate::i18n::tr("Из моей волны", "From My Wave"), s.suggestions.is_some())
        {
            if s.suggestions.is_some() {
                s.suggestions = None
            } else {
                s.search.clear();
                s.suggestions = Some(app.local_wave(&[], false));
            }
        }
        if !s.view.queue.is_empty() && s.can_control() {
            if pill(ui, icon::PLAY, crate::i18n::tr("Играть очередь", "Play queue"), true) {
                play = Some(0)
            }
            if tool(ui, icon::SHUFFLE, crate::i18n::tr("Перемешать очередь", "Shuffle queue"), false) {
                s.action("queue/shuffle", json!({}))
            }
            if s.host() && tool(ui, icon::TRASH, crate::i18n::tr("Очистить очередь", "Clear queue"), false) {
                s.action("queue/clear", json!({}))
            }
        }
    });
    ui.add_space(12.);
    let search = row(ui, w, 42.);
    if input(
        ui,
        search,
        &mut s.search,
        crate::i18n::tr("Трек или артист из медиатеки", "Track or artist in your library"),
        160,
        false,
    )
    .changed()
    {
        s.suggestions = None;
    }
    ui.add_space(12.);
    let mut action = None;
    ScrollArea::vertical()
        .id_salt("room-queue")
        .max_height(270.)
        .auto_shrink(false)
        .show(ui, |ui| {
            let query = s.search.trim().to_lowercase();
            let suggestions = s.suggestions.as_ref().filter(|_| s.shared_wave);
            if !query.is_empty() || suggestions.is_some() {
                let mut found = false;
                for (i, t) in suggestions
                    .unwrap_or(&app.tracks)
                    .iter()
                    .enumerate()
                    .filter(|(_, t)| {
                        t.available
                            && t.collected()
                            && !app.shell.hidden.contains(&t.id)
                            && (t.title.to_lowercase().contains(&query)
                                || t.artist.to_lowercase().contains(&query))
                    })
                    .take(40)
                {
                    found = true;
                    let r = row(ui, ui.available_width(), 50.);
                    let resp = hit(ui, r, ("room-add", i), crate::i18n::tr("Добавить в очередь", "Add to queue"));
                    ui.painter().rect_filled(
                        r,
                        10,
                        c.tint(17).gamma_multiply(motion::hover(&resp)),
                    );
                    medium(
                        ui,
                        r.left_center() + vec2(8., -9.),
                        &t.title,
                        14.,
                        c.primary,
                        r.width() - 53.,
                    );
                    label(
                        ui,
                        r.left_center() + vec2(8., 10.),
                        &t.artist,
                        12.,
                        c.text,
                        r.width() - 53.,
                    );
                    glyph(
                        ui,
                        r.right_center() - vec2(18., 0.),
                        icon::PLUS,
                        18.,
                        c.soft,
                    );
                    if resp.clicked() {
                        add = Some(t.clone())
                    }
                }
                if !found {
                    ui.label(
                        RichText::new(crate::i18n::tr("Треки не найдены. Можно добавить текущий трек плеера.", "No tracks found. You can add the track now playing."))
                            .color(c.muted),
                    );
                }
                return;
            }
            for (i, item) in s.view.queue.iter().enumerate() {
                let r = row(ui, ui.available_width(), 53.);
                let mine = item.added_by_id.as_deref() == Some(&s.member_id);
                let mut x = r.right() - 15.;
                ui.push_id(("room-queue", i), |ui| {
                    if s.host() || mine {
                        if icon_button(
                            ui,
                            pos2(x, r.center().y),
                            crate::i18n::tr("Удалить из очереди", "Remove from queue"),
                            icon::X,
                            16.,
                            false,
                        )
                        .clicked()
                        {
                            action = Some(("queue/remove", item.id.clone()))
                        }
                        x -= 33.;
                    }
                    if s.can_control() {
                        if i > 0 {
                            if icon_button(
                                ui,
                                pos2(x, r.center().y),
                                crate::i18n::tr("Следующим в очереди", "Play next"),
                                icon::ARROW_LINE_UP,
                                16.,
                                false,
                            )
                            .clicked()
                            {
                                action = Some(("queue/promote", item.id.clone()))
                            }
                            x -= 33.;
                        }
                        if icon_button(ui, pos2(x, r.center().y), crate::i18n::tr("Играть", "Play"), icon::PLAY, 17., false)
                            .clicked()
                        {
                            play = Some(i)
                        }
                        x -= 33.;
                    }
                });
                let width = x - r.left() - 32.;
                label(ui, r.left_center(), &(i + 1).to_string(), 12., c.muted, 25.);
                medium(
                    ui,
                    r.left_center() + vec2(28., -9.),
                    &item.song.title,
                    14.,
                    c.primary,
                    width,
                );
                let info = format!("{} · {}", item.song.artist, item.added_by);
                label(
                    ui,
                    r.left_center() + vec2(28., 10.),
                    &info,
                    12.,
                    c.text,
                    width,
                );
            }
            if !s.view.upcoming.is_empty() {
                ui.add_space(9.);
                let header = row(ui, ui.available_width(), 26.);
                bold(
                    ui,
                    header.left_center(),
                    crate::i18n::tr("Далее в эфире (волна хоста)", "Up next (host's Wave)"),
                    13.,
                    c.text,
                    header.width(),
                );
                for song in &s.view.upcoming {
                    let r = row(ui, ui.available_width(), 43.);
                    medium(
                        ui,
                        r.left_center() - vec2(0., 8.),
                        &song.title,
                        13.,
                        c.primary,
                        r.width(),
                    );
                    label(
                        ui,
                        r.left_center() + vec2(0., 9.),
                        &song.artist,
                        12.,
                        c.muted,
                        r.width(),
                    );
                }
            } else if s.view.queue.is_empty() {
                ui.add_space(75.);
                let r = row(ui, ui.available_width(), 30.);
                ui.painter().text(
                    r.center(),
                    Align2::CENTER_CENTER,
                    crate::i18n::tr("Очередь пока пуста", "Queue is empty"),
                    FontId::proportional(13.),
                    c.muted,
                );
            }
        });
    if let Some((kind, id)) = action {
        s.action(kind, json!({"itemId":id}))
    }
    if let Some(i) = play {
        if s.host() {
            if !s.view.play_queue(i, &mut app.player, &app.tracks) {
                *notice = crate::i18n::tr("В очереди нет доступных записей.", "No tracks available in this queue.").into()
            } else {
                s.resync()
            }
        } else {
            s.action("command", json!({"type":"play-index","index":i}))
        }
    }
    if let Some(t) = add {
        if s.enqueue(&t, false) {
            s.search.clear();
            s.suggestions = None;
        } else {
            *notice =
                crate::i18n::tr("Не удалось добавить трек. Для локального файла нужны музыкальные теги.", "Could not add track. Local files need music tags.").into()
        }
    }
}
