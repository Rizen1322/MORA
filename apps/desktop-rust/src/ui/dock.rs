use super::*;
use crate::spotify::{Control, Repeat};
mod full;

fn bar(ui: &Ui, start: Pos2, w: f32, value: f32, id: &str, tail: f32) -> Option<f32> {
    let rect = rect(start - vec2(0., 10.), w, 20.);
    let resp = ui
        .interact(rect, ui.id().with(id), Sense::click_and_drag())
        .on_hover_cursor(CursorIcon::PointingHand);
    let next = resp
        .interact_pointer_pos()
        .map(|pos| ((pos.x - start.x) / w).clamp(0., 1.));
    let end = start + vec2(w * next.unwrap_or(value).clamp(0., 1.), 0.);
    let painter = ui.painter();
    painter.line_segment([start, start + vec2(w, 0.)], Stroke::new(4_f32, wash(43)));
    if tail > 0. {
        painter.line_segment(
            [start + vec2(w - w * tail, 0.), start + vec2(w, 0.)],
            Stroke::new(4_f32, GLOW.gamma_multiply(0.35)),
        );
    }
    painter.line_segment(
        [start, end],
        Stroke::new(4_f32, if id == "volume" { WHITE } else { MINT }),
    );
    if id == "volume" || resp.hovered() || resp.dragged() {
        painter.circle_filled(end, 9., MINT.gamma_multiply(0.14));
        painter.circle_filled(end, 6., WHITE);
    }
    next
}
impl Mora {
    pub(super) fn transport(&mut self, ui: &mut Ui) {
        let r = ui.max_rect();
        surface(ui, r, self.shell.tint, true);
        let center = r.center() + vec2(0., 1.);
        let width = (r.width() * 0.32 - 44.).clamp(208., 460.);
        let left = r.left_center() + vec2(22., 1.);
        if let Some(t) = self.player.current() {
            let max_width = (center.x - width * 0.5 - left.x - 221.).max(60.);
            let text_width = [
                (&t.title, font("bold", 14.)),
                (&t.artist, FontId::proportional(12.)),
            ]
            .into_iter()
            .map(|(s, font)| {
                ui.painter()
                    .layout_no_wrap(s.to_owned(), font, TEXT)
                    .size()
                    .x
            })
            .fold(0., f32::max)
            .min(max_width);
            let area = rect(left - vec2(0., 30.), 74. + text_width, 60.);
            let response = hit(ui, area, "now-playing", "Открыть плеер");
            self.cover(ui, t, area.min, 60.);
            bold(ui, left + vec2(70., -10.), &t.title, 14., WHITE, max_width);
            label(ui, left + vec2(70., 9.), &t.artist, 12., TEXT, max_width);
            if response.clicked() {
                self.shell.full = true;
            }
            self.now_actions(ui, left + vec2(97. + text_width, 0.), false);
        } else {
            label(ui, left, "Нет воспроизведения", 14., MUTED, 206.);
        }
        self.playback_keys(ui, center - vec2(0., 12.), false);
        self.seekbar(ui, center + vec2(0., 20.), width);
        let end = r.right_center() + vec2(0., 1.);
        if icon_button(
            ui,
            end - vec2(228., 0.),
            "Очередь",
            icon::QUEUE,
            20.,
            self.shell.queue,
        )
        .clicked()
        {
            self.shell.queue = !self.shell.queue
        }
        self.volume_keys(ui, end - vec2(181., 0.));
        if icon_button(
            ui,
            end - vec2(41., 0.),
            "Развернуть плеер",
            icon::ARROWS_OUT_SIMPLE,
            18.,
            false,
        )
        .clicked()
            && self.player.current().is_some()
        {
            self.shell.full = true;
        }
    }

    fn now_actions(&mut self, ui: &mut Ui, p: Pos2, full: bool) {
        let Some(t) = self.player.current() else {
            return;
        };
        let liked = t.reaction > 0;
        let mut action = None;
        if icon_button(
            ui,
            p,
            if liked {
                "Убрать из любимого"
            } else {
                "В любимое"
            },
            icon::HEART,
            20.,
            liked,
        )
        .clicked()
        {
            action = Some(controls::Action::React(if liked { 0 } else { 1 }));
        }
        if full
            && icon_button(
                ui,
                p + vec2(38., 0.),
                "Текст песни · Ctrl+L",
                icon::TEXT_AA,
                20.,
                self.lyrics.open,
            )
            .clicked()
        {
            self.lyrics.open = !self.lyrics.open;
        }
        let menu = icon_button(
            ui,
            p + vec2(if full { 76. } else { 37. }, 0.),
            "Ещё",
            icon::DOTS_THREE,
            21.,
            false,
        );
        let popup = ui.id().with(("current-track", &t.id));
        if menu.clicked() {
            ui.memory_mut(|m| m.toggle_popup(popup));
        }
        popup::popup_above_or_below_widget(
            ui,
            popup,
            &menu,
            AboveOrBelow::Above,
            popup::PopupCloseBehavior::CloseOnClickOutside,
            |ui| {
                ui.set_min_width(215.);
                if ui.button("Текст песни · Ctrl+L").clicked() {
                    self.lyrics.open = !self.lyrics.open;
                    ui.memory_mut(|m| m.close_popup());
                }
                if let Some(cmd) = controls::actions(ui, t, &self.player, None) {
                    action = Some(cmd);
                    ui.memory_mut(|m| m.close_popup());
                }
            },
        );
        if let Some(cmd) = action {
            self.apply_action(t.clone(), cmd);
        }
    }

    fn volume_keys(&mut self, ui: &Ui, p: Pos2) {
        let volume = self.player.volume;
        let icon = if volume < 0.01 {
            icon::SPEAKER_SLASH
        } else if volume < 0.5 {
            icon::SPEAKER_LOW
        } else {
            icon::SPEAKER_HIGH
        };
        if icon_button(ui, p, "Звук", icon, 20., self.sound_open).clicked() {
            self.sound_open = !self.sound_open;
        }
        if let Some(v) = bar(ui, p + vec2(30., 0.), 80., volume, "volume", 0.) {
            self.player.volume = v;
            self.player.set_volume();
            self.sound_dirty = true;
        }
        if self.sound_dirty && !self.sound_open && !ui.input(|i| i.pointer.primary_down()) {
            self.sound_dirty = false;
            self.save_settings();
        }
    }

    fn playback_keys(&mut self, ui: &mut Ui, p: Pos2, full: bool) {
        let scale = if full { 1.6 } else { 1. };
        let radius = if full { 32. } else { 19. };
        let pstate = &self.player;
        let sp = pstate.spotify.as_ref().filter(|s| {
            pstate.streaming()
                && (s.remote.is_some() || s.native.as_ref().is_some_and(|s| s.connected()))
        });
        let (shuffle, repeat) =
            sp.map_or((pstate.shuffled, pstate.repeat), |s| (s.shuffle, s.repeat));
        let enabled =
            sp.is_some() || pstate.can_edit() && pstate.radio.as_ref().is_none_or(|r| r.starting());
        let mut change = None;
        for (x, name, glyph, active) in [
            (-90., "Вперемешку", icon::SHUFFLE, shuffle),
            (
                90.,
                "Повтор",
                if repeat == Repeat::One {
                    icon::REPEAT_ONCE
                } else {
                    icon::REPEAT
                },
                repeat != Repeat::Off,
            ),
        ] {
            let pos = p + vec2(x * scale, 0.);
            let size = if full { 21. } else { 18. };
            if enabled {
                if icon_button(ui, pos, name, glyph, size, active).clicked() {
                    change = Some(x > 0.);
                }
            } else {
                symbol(ui, pos, glyph, size, MUTED.gamma_multiply(0.55), false);
            }
        }
        if let Some(again) = change {
            if again {
                let mode = match repeat {
                    Repeat::Off => Repeat::All,
                    Repeat::All => Repeat::One,
                    Repeat::One => Repeat::Off,
                };
                if sp.is_some() {
                    let s = self.player.spotify.as_mut().unwrap();
                    s.repeat = mode;
                    s.control(Control::Repeat(mode));
                } else {
                    self.player.repeat = mode
                }
            } else if sp.is_some() {
                let s = self.player.spotify.as_mut().unwrap();
                s.shuffle = !shuffle;
                s.control(Control::Shuffle(!shuffle));
            } else {
                self.player.shuffle();
            }
        }
        for (index, name, icon) in [
            (-1, "Предыдущий", icon::SKIP_BACK),
            (1, "Следующий", icon::SKIP_FORWARD),
        ] {
            let at = p + vec2(index as f32 * 46. * scale, 0.);
            let resp = hit(
                ui,
                Rect::from_center_size(at, Vec2::splat(35. * scale)),
                name,
                name,
            );
            symbol(
                ui,
                at,
                icon,
                if full { 27. } else { 19. },
                if resp.hovered() { WHITE } else { TEXT },
                true,
            );
            if resp.clicked() {
                self.player.step(index);
            }
        }
        let playing = !self.player.paused;
        let play = hit(
            ui,
            Rect::from_center_size(p, Vec2::splat(2. * radius)),
            "toggle",
            if playing {
                "Пауза · Пробел"
            } else {
                "Воспроизвести · Пробел"
            },
        );
        if full {
            ui.painter()
                .circle_filled(p, if play.hovered() { radius + 2. } else { radius }, MINT);
            symbol(
                ui,
                p,
                if playing { icon::PAUSE } else { icon::PLAY },
                28.,
                BG,
                true,
            );
        } else {
            play_circle(ui, p, radius, playing, play.hovered());
        }
        if play.clicked() {
            self.play_pause();
        }
    }

    fn seekbar(&mut self, ui: &Ui, p: Pos2, width: f32) {
        let duration = self.player.current().map_or(0., |t| t.duration);
        let pos = self.player.pos;
        let left = p - vec2(width / 2., 0.);
        let tail = self
            .player
            .local
            .as_ref()
            .and_then(|s| s.next_plan())
            .and_then(|plan| plan["aExit"].as_f64())
            .map_or(0., |start| {
                (1. - start as f32 / duration.max(0.01)).clamp(0., 1.)
            });
        ui.painter().text(
            left - vec2(10., 0.),
            Align2::RIGHT_CENTER,
            time(pos),
            FontId::proportional(12.),
            MUTED,
        );
        label(
            ui,
            left + vec2(width + 10., 0.),
            &time(duration),
            12.,
            MUTED,
            47.,
        );
        if let Some(f) = bar(ui, left, width, pos / duration.max(0.01), "position", tail)
            && duration > 0.
        {
            self.player.seek(f * duration);
        }
    }

    pub(super) fn queue_panel(&mut self, ui: &mut Ui) {
        let panel = ui.max_rect();
        surface(ui, panel, self.shell.tint, false);
        let bounds = panel.shrink2(vec2(13., 14.));
        ui.scope_builder(UiBuilder::new().max_rect(bounds), |ui| {
            ui.set_clip_rect(bounds);
            let w = bounds.width();
            let title = row(ui, w, 36.);
            bold(
                ui,
                title.left_center() + vec2(6., 0.),
                "Очередь",
                20.,
                WHITE,
                w - 42.,
            );
            if icon_button(
                ui,
                title.right_center() - vec2(16., 0.),
                "Закрыть очередь",
                icon::X,
                17.,
                false,
            )
            .clicked()
            {
                self.shell.queue = false;
            }
            ui.horizontal_wrapped(|ui| {
                self.queue_menu(ui);
                self.mix_menu(ui);
                if ui
                    .add_enabled(!self.player.queue.is_empty(), Button::new(icon::PLAYLIST))
                    .on_hover_text("Сохранить как плейлист")
                    .clicked()
                {
                    self.lists.new_playlist(self.player.queue.clone());
                }
            });
            ui.add_space(6.);
            ScrollArea::vertical()
                .id_salt("queue-items")
                .auto_shrink(false)
                .show(ui, |ui| {
                    self.content(ui, Page::Queue);
                });
        });
    }
}
