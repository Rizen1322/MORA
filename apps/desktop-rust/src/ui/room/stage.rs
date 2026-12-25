use super::*;

const FX: [(&str, &str, &str, u32); 8] = [
    ("🔥", icon::FIRE, "Огонь", 0xff783a),
    ("❤️", icon::HEART, "Сердце", 0xf55c79),
    ("👏", icon::HANDS_CLAPPING, "Аплодисменты", 0xfbb647),
    ("🤯", icon::BRAIN, "Разрыв", 0xff9d91),
    ("🎧", icon::HEADPHONES, "Качает", 0x999cff),
    ("😭", icon::SMILEY_SAD, "До слёз", 0x6bbfee),
    ("💃", icon::MUSIC_NOTES, "Танцы", 0xec6bbe),
    ("⚡", icon::LIGHTNING, "Мощно", 0xfadc51),
];

pub(super) fn show(app: &mut Mora, ui: &mut Ui, s: &mut Session) {
    let fill = blend(palette(ui.ctx()).panel, app.shell.tint, 0.12);
    frame(ui, 21).fill(fill).show(ui, |ui| stage(app, ui, s));
}

fn stage(app: &mut Mora, ui: &mut Ui, s: &mut Session) {
    let c = palette(ui.ctx());
    let host = s.host();
    let w = ui.available_width();
    let wide = w > 800.;
    let p = &s.view.playback;
    let h = if w < 430. { 74. } else { 108. };
    let r = row(ui, w, h);
    let art = rect(r.min, h, h);
    if let Some(t) = app
        .player
        .current()
        .filter(|t| t.title == p.song.title && t.artist == p.song.artist)
    {
        app.cover(ui, t, r.min, h);
    } else if let Some(cover) = p.song.cover_url.as_deref().and_then(crate::discord::public_cover) {
        let mut preview = Track::new(
            format!("room-art:{}", p.song.title),
            crate::library::Source::File(Default::default()),
            p.song.title.clone(),
        );
        preview.cover = Some(cover.to_owned());
        app.cover(ui, &preview, r.min, h);
    } else {
        ui.painter().rect_filled(art, 14, c.control);
        glyph(ui, art.center(), icon::MUSIC_NOTES, h * 0.36, c.text);
    }
    let x = r.left() + h + 16.;
    let width = w - h - 16. - if wide { 315. } else { 0. };
    let y = r.top();
    let status = if p.playing {
        "В ЭФИРЕ"
    } else {
        "ПАУЗА"
    };
    ui.painter().circle_filled(
        pos2(x + 4., y + 8.),
        3.5,
        if p.playing { c.accent } else { c.muted },
    );
    bold(ui, pos2(x + 14., y + 8.), status, 11., c.soft, width - 14.);
    let title = if p.song.title.is_empty() {
        "Пока ничего не играет"
    } else {
        &p.song.title
    };
    let by = if p.song.artist.is_empty() {
        if host {
            "Запустите трек или Мою волну ниже"
        } else {
            "Ожидаем трек от хоста…"
        }
    } else {
        &p.song.artist
    };
    display(
        ui,
        pos2(x, y + h * 0.40),
        title,
        if h < 100. { 16. } else { 21. },
        c.primary,
        width,
    );
    label(ui, pos2(x, y + h * 0.68), by, 14., c.text, width);
    if h >= 100.
        && let Some(next) = &s.view.next_track
    {
        label(
            ui,
            pos2(x, r.bottom() - 8.),
            &format!("Дальше · {} — {}", next.title, next.artist),
            12.5,
            c.muted,
            width,
        );
    }
    if let Some(end) = p.song.duration.filter(|s| *s > 0.) {
        ui.add_space(11.);
        let timeline = row(ui, w, 17.);
        let now = p.position(s.clock());
        let bar = rect(timeline.left_center() - vec2(0., 2.), w - 100., 4.);
        ui.painter().rect_filled(bar, 2, c.control);
        ui.painter()
            .rect_filled(rect(bar.min, bar.width() * (now / end), 4.), 2, c.accent);
        ui.painter().text(
            timeline.right_center(),
            Align2::RIGHT_CENTER,
            format!("{} / {}", time(now), time(end)),
            FontId::proportional(12.),
            c.text,
        );
    }
    let width = if wide { 297. } else { w };
    let rect = if wide {
        rect(r.right_top() - vec2(width, 0.), width, 108.)
    } else {
        ui.add_space(10.);
        row(ui, w, if w < 315. { 140. } else { 110. })
    };
    let mut controls = ui.new_child(
        UiBuilder::new()
            .id_salt("room-stage-controls")
            .max_rect(rect),
    );
    controls.set_width(width);
    controls.horizontal_wrapped(|ui| {
        ui.spacing_mut().item_spacing = Vec2::splat(7.);
        if s.can_control() {
            let playing = s.view.playback.playing;
            if pill(
                ui,
                if playing { icon::PAUSE } else { icon::PLAY },
                if playing {
                    "Пауза"
                } else {
                    "Играть"
                },
                true,
            ) {
                if host {
                    app.player.toggle();
                    s.resync()
                } else {
                    s.action("command", json!({"type":"toggle"}))
                }
            }
            if pill(ui, icon::SKIP_FORWARD, "Скип", false) {
                if host {
                    app.player.step(1);
                    s.resync()
                } else {
                    s.action("command", json!({"type":"next"}))
                }
            }
        } else {
            let voters = &s.view.skip_votes.voters;
            let voted = voters.contains(&s.member_id);
            let label = format!(
                "Голос за скип · {}/{}",
                voters.len(),
                s.view.members.len().div_ceil(2)
            );
            if pill(ui, icon::THUMBS_UP, &label, voted) && !voted {
                s.action("vote-skip", json!({}))
            }
        }
    });
    controls.add_space(4.);
    controls.horizontal_wrapped(|ui| {
        ui.spacing_mut().item_spacing = vec2(2., 2.);
        for (emoji, ic, name, color) in FX.into_iter().take(if s.more { 8 } else { 5 }) {
            let cell = row(ui, 30., 32.);
            let resp = hit(ui, cell, ("reaction", name), name);
            symbol(
                ui,
                cell.center(),
                ic,
                20. + motion::hover(&resp) * 3. - motion::press(&resp) * 2.,
                rgb(color),
                true,
            );
            if resp.clicked() {
                s.action("react", json!({"emoji":emoji}))
            }
        }
        if tool(
            ui,
            if s.more { icon::MINUS } else { icon::PLUS },
            "Все реакции",
            s.more,
        ) {
            s.more = !s.more
        }
    });
    if let Some(latest) = s.view.reactions.last()
        && let Some((_, ic, text, color)) = FX.iter().find(|f| f.0 == latest.emoji)
    {
        let r = row(&mut controls, width, 24.);
        symbol(
            &controls,
            r.left_center() + vec2(9., 0.),
            ic,
            15.,
            rgb(*color),
            true,
        );
        label(
            &controls,
            r.left_center() + vec2(24., 0.),
            &format!("{} · {text}", latest.from),
            12.,
            c.text,
            width - 24.,
        );
    }
    ui.add_space(14.);
    let line = row(ui, w, 13.);
    ui.painter()
        .hline(line.x_range(), line.top(), Stroke::new(1_f32, c.line));
    if host {
        ui.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing = Vec2::splat(8.);
            ui.label(RichText::new("ПОТОК").size(11.).color(c.muted));
            if pill(ui, icon::SPARKLE, "Общая волна", s.shared_wave) {
                s.shared_wave = !s.shared_wave;
                if s.shared_wave {
                    s.action("dj-mode", json!({"djMode":"round-robin"}))
                }
                s.resync();
            }
            for (channel, text, ic) in [
                (radio::Channel::Own, "Моя волна", icon::WAVEFORM),
                (radio::Channel::Online, "Онлайн-радио", icon::RADIO),
                (radio::Channel::Yandex, "Яндекс Волна", icon::MUSIC_NOTES),
            ] {
                if channel == radio::Channel::Yandex && app.store.accounts.yandex.is_none() {
                    continue;
                }
                if pill(ui, ic, text, false) {
                    app.choice = radio::Choice {
                        channel,
                        ..Default::default()
                    };
                    app.navigate(Page::Online(Catalog::Wave));
                    app.shell.wave_autostart = true;
                }
            }
        });
    }
    if s.shared_wave {
        ui.add_space(8.);
        ui.label(RichText::new("Добавляйте треки из своих волн в очередь. Они будут чередоваться между участниками.").size(13.).color(c.text));
    }
    ui.add_space(9.);
    let options = [
        ("host", "Только хост"),
        ("collaborative", "Общий DJ"),
        ("round-robin", "По очереди"),
    ];
    let mode = options
        .iter()
        .find(|p| p.0 == s.view.dj_mode)
        .unwrap_or(&options[0]);
    if host {
        let mut selected = mode.0;
        let r = row(ui, w.min(390.), 38.);
        if segments(ui, r, "dj-mode", &mut selected, &options) {
            if selected != "round-robin" {
                s.shared_wave = false;
                s.resync()
            }
            s.action("dj-mode", json!({"djMode":selected}))
        }
    } else {
        let r = row(ui, w, 24.);
        medium(
            ui,
            r.left_center(),
            &format!("Режим DJ · {}", mode.1),
            13.,
            c.text,
            w,
        );
    }
}
