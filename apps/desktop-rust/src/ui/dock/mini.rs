use super::*;

struct OriginalWindow {
    size: Vec2,
    origin: Option<Pos2>,
    maximized: bool,
}

pub(in crate::ui) struct Mini {
    pub(in crate::ui) on_top: bool,
    window: Option<OriginalWindow>,
}

impl Mini {
    pub(in crate::ui) fn new(on_top: bool) -> Self {
        Self {
            on_top,
            window: None,
        }
    }

    pub(in crate::ui) fn active(&self) -> bool {
        self.window.is_some()
    }

    fn set_level(&self, ctx: &Context) {
        ctx.send_viewport_cmd(ViewportCommand::WindowLevel(
            if self.on_top && self.active() {
                WindowLevel::AlwaysOnTop
            } else {
                WindowLevel::Normal
            },
        ));
    }

    pub(in crate::ui) fn open(&mut self, ctx: &Context) {
        let start = ctx.input(|i| OriginalWindow {
            size: i.screen_rect().size(),
            origin: i.viewport().outer_rect.map(|r| r.min),
            maximized: i.viewport().maximized.unwrap_or(false),
        });
        if start.maximized {
            ctx.send_viewport_cmd(ViewportCommand::Maximized(false));
        }
        self.window = Some(start);
        let size = vec2(420., 176.);
        ctx.send_viewport_cmd(ViewportCommand::MinInnerSize(size));
        ctx.send_viewport_cmd(ViewportCommand::InnerSize(size));
        ctx.send_viewport_cmd(ViewportCommand::Resizable(false));
        self.set_level(ctx);
    }

    pub(in crate::ui) fn expand(&mut self, ctx: &Context) {
        let Some(start) = self.window.take() else {
            return;
        };
        self.set_level(ctx);
        ctx.send_viewport_cmd(ViewportCommand::Resizable(true));
        ctx.send_viewport_cmd(ViewportCommand::MinInnerSize(vec2(900., 600.)));
        ctx.send_viewport_cmd(ViewportCommand::InnerSize(start.size));
        if let Some(origin) = start.origin {
            ctx.send_viewport_cmd(ViewportCommand::OuterPosition(origin));
        }
        if start.maximized {
            ctx.send_viewport_cmd(ViewportCommand::Maximized(true));
        }
        ctx.request_repaint();
    }
}

impl Mora {
    pub(in crate::ui) fn mini_player(&mut self, ctx: &Context) {
        let c = palette(ctx);
        CentralPanel::default()
            .frame(Frame::NONE.fill(c.bg))
            .show(ctx, |ui| {
                let outer = ui.max_rect();
                let start = outer.min;
                let right = outer.right_top();
                let drag = rect(start + vec2(96., 0.), outer.width() - 176., 34.);
                let drag = ui.interact(drag, ui.id().with("mini-drag"), Sense::click_and_drag());
                if drag.drag_started() {
                    ctx.send_viewport_cmd(ViewportCommand::StartDrag);
                }
                if icon_button(
                    ui,
                    start + vec2(30., 17.),
                    crate::i18n::tr("Поверх других окон", "Always on top"),
                    icon::PUSH_PIN,
                    18.,
                    self.shell.mini.on_top,
                )
                .clicked()
                {
                    self.shell.mini.on_top = !self.shell.mini.on_top;
                    self.shell.mini.set_level(ctx);
                    self.save_settings();
                }
                let mut expand = drag.double_clicked()
                    || icon_button(
                        ui,
                        start + vec2(76., 17.),
                        crate::i18n::tr("Развернуть", "Expand"),
                        icon::ARROWS_OUT_SIMPLE,
                        17.,
                        false,
                    )
                    .clicked();
                if !cfg!(target_os = "macos") {
                    if icon_button(
                        ui,
                        right + vec2(-60., 17.),
                        crate::i18n::tr("Свернуть", "Minimize"),
                        icon::MINUS,
                        15.,
                        false,
                    )
                    .clicked()
                    {
                        ctx.send_viewport_cmd(ViewportCommand::Minimized(true));
                    }
                    if icon_button(ui, right + vec2(-20., 17.), crate::i18n::tr("Закрыть", "Close"), icon::X, 15., false)
                        .clicked()
                    {
                        ctx.send_viewport_cmd(ViewportCommand::Close);
                    }
                }

                let card = Rect::from_min_max(start + vec2(6., 34.), outer.max - vec2(6., 6.));
                ui.painter().rect(
                    card,
                    18,
                    blend(c.panel, self.shell.tint, 0.075),
                    Stroke::new(1_f32, c.line),
                    StrokeKind::Inside,
                );
                let art = card.min + vec2(13., 11.);
                let row = card.right_top() + vec2(-35., 33.);
                let Some(t) = self.player.current() else {
                    return;
                };
                let info = rect(art, row.x - 164. - art.x, 44.);
                let resp = ui.interact(info, ui.id().with("mini-cover"), Sense::click_and_drag());
                let mut frame = ui.new_child(UiBuilder::new().max_rect(info));
                frame.set_opacity(motion::arrive(
                    ctx,
                    ui.id().with(("mini-art", &t.id)),
                    0.,
                    0.26,
                ));
                self.cover(&frame, t, art, 44.);
                let text = art + vec2(54., 13.);
                medium(&frame, text, &t.title, 14., c.primary, info.width() - 55.);
                label(
                    &frame,
                    text + vec2(0., 20.),
                    &t.artist,
                    12.,
                    c.text,
                    info.width() - 55.,
                );
                expand |= resp.clicked();
                if resp.drag_started()
                    && let Some(p) = ui.input(|i| i.pointer.press_origin())
                {
                    ui.data_mut(|d| d.insert_temp(resp.id, p));
                }
                if resp.drag_stopped()
                    && let Some(start) = ui.data_mut(|d| d.remove_temp::<Pos2>(resp.id))
                    && let Some(end) = ui.input(|i| i.pointer.latest_pos())
                {
                    let d = end - start;
                    if d.y < -32. && d.y.abs() > d.x.abs() {
                        expand = true;
                    } else if d.x.abs() > 36. {
                        self.player.step(if d.x > 0. { -1 } else { 1 });
                    }
                }
                if expand {
                    self.shell.mini.expand(ctx);
                    return;
                }
                self.mini_transport(ui, row);
                let w = card.width() - 112.;
                let pos = pos2(card.center().x, card.top() + 68.);
                self.seekbar(ui, pos, w);
                if self.shell.appearance.layout.show_whisper_bar
                    && !self.lyrics.open
                    && let Some(lyric) = self
                        .lyrics
                        .active_line(ui.ctx(), &self.store, &self.player)
                        .map(str::to_owned)
                {
                    let whisper = rect(pos2(card.left() + 14., card.top() + 87.), card.width() - 28., 16.);
                    label(ui, whisper.left_center(), &lyric, 11., c.soft, whisper.width());
                } else {
                    ui.painter().hline(
                        card.x_range().shrink(13.),
                        card.top() + 84.,
                        Stroke::new(1_f32, c.line),
                    );
                }
                let pos = pos + vec2(0., 42.);
                let muted = self.player.volume < 0.005;
                let speaker = if muted {
                    icon::SPEAKER_SLASH
                } else {
                    icon::SPEAKER_HIGH
                };
                if icon_button(
                    ui,
                    pos - vec2(w / 2. + 21., 0.),
                    if muted {
                        crate::i18n::tr("Включить звук", "Unmute")
                    } else {
                        crate::i18n::tr("Выключить звук", "Mute")
                    },
                    speaker,
                    17.,
                    muted,
                )
                .clicked()
                {
                    self.toggle_mute();
                }
                self.volume_bar(ui, pos - vec2(w / 2., 0.), w);
                ui.painter().text(
                    pos + vec2(w / 2. + 43., 0.),
                    Align2::RIGHT_CENTER,
                    format!("{:.0}%", self.player.volume * 100.),
                    FontId::proportional(11.),
                    c.muted,
                );
            });
    }

    fn mini_transport(&mut self, ui: &mut Ui, row: Pos2) {
        let c = palette(ui.ctx());
        if let Some(t) = self.player.current() {
            let liked = t.reaction > 0;
            if icon_button(
                ui,
                row - vec2(142., 0.),
                crate::i18n::tr("Нравится", "Like"),
                icon::HEART,
                20.,
                liked,
            )
            .clicked()
            {
                self.apply_action(
                    t.clone(),
                    controls::Action::React(if liked { 0 } else { 1 }),
                );
            }
        }
        for (x, step, name, ico) in [
            (96., -1, crate::i18n::tr("Предыдущий", "Previous"), icon::SKIP_BACK),
            (0., 1, crate::i18n::tr("Следующий", "Next"), icon::SKIP_FORWARD),
        ] {
            let p = row - vec2(x, 0.);
            let resp = hit(ui, Rect::from_center_size(p, Vec2::splat(34.)), name, name);
            symbol(
                ui,
                p,
                ico,
                20. * (1. - motion::press(&resp) * 0.1),
                blend(c.text, c.primary, motion::hover(&resp)),
                true,
            );
            if resp.clicked() {
                self.player
                    .step_with_transition(step, !ui.input(|i| i.modifiers.shift));
            }
        }
        let p = row - vec2(48., 0.);
        let paused = self.player.paused;
        let resp = hit(
            ui,
            Rect::from_center_size(p, Vec2::splat(44.)),
            "mini-play",
            if paused {
                crate::i18n::tr("Слушать", "Play")
            } else {
                crate::i18n::tr("Пауза", "Pause")
            },
        );
        let r = resp.rect.shrink(2. * motion::press(&resp));
        accent_fill(ui, r, 12, motion::hover(&resp));
        symbol(
            ui,
            p,
            if paused { icon::PLAY } else { icon::PAUSE },
            24.,
            c.on_accent,
            true,
        );
        if resp.clicked() {
            self.play_pause();
        }
    }
}
