use super::*;
use crate::spotify::{Control, Repeat};
mod full;
pub(super) mod mini;
mod queue;
mod sleeve;

use appearance::Scrubber;
use serde_json::Value;

enum Slider<'a> {
    Volume,
    Position {
        tail: f32,
        duration: f32,
        style: Scrubber,
        peaks: &'a [Value],
    },
}

fn peaks(samples: &[Value]) -> impl Iterator<Item = f32> + '_ {
    let n = samples.len().min(96);
    (0..n).map(move |i| {
        let start = i * samples.len() / n;
        let end = (i + 1) * samples.len() / n;
        samples[start..end]
            .iter()
            .filter_map(Value::as_f64)
            .fold(0., f64::max)
            .clamp(0.08, 1.) as f32
    })
}

fn bar(ui: &Ui, start: Pos2, w: f32, value: f32, kind: Slider<'_>) -> Option<f32> {
    let c = palette(ui.ctx());
    let volume = matches!(kind, Slider::Volume);
    let (tail, duration, style, data) = match kind {
        Slider::Volume => (0., 0., Scrubber::Bar, &[][..]),
        Slider::Position {
            tail,
            duration,
            style,
            peaks,
        } => (tail, duration, style, peaks),
    };
    let wave = style == Scrubber::Waveform && !data.is_empty();
    let height = if wave { 34. } else { 20. };
    let area = rect(start - vec2(0., height * 0.5), w, height);
    let id = ui.id().with(if volume { "volume" } else { "position" });
    let resp = ui
        .interact(area, id, Sense::click_and_drag())
        .on_hover_cursor(CursorIcon::PointingHand);
    let active =
        resp.is_pointer_button_down_on() || resp.dragged() || resp.drag_stopped() || resp.clicked();
    let next = active
        .then(|| ui.input(|i| i.pointer.latest_pos()))
        .flatten()
        .map(|pos| ((pos.x - start.x) / w).clamp(0., 1.));
    let frac = next.unwrap_or(value).clamp(0., 1.);
    let end = start + vec2(w * frac, 0.);
    let hover = motion::toggle(
        ui.ctx(),
        id.with("handle"),
        resp.hovered() || resp.dragged(),
        0.15,
    );
    let painter = ui.painter();
    if wave {
        let bars = data.len().min(96);
        let step = w / bars as f32;
        let width = (step * 0.68).max(1.25);
        if tail > 0. {
            let zone = rect(area.right_top() - vec2(w * tail, 0.), w * tail, height);
            painter.rect_filled(zone, 3, c.glow.gamma_multiply(0.09));
            painter.vline(zone.left(), zone.y_range(), Stroke::new(1.5_f32, c.glow));
        }
        for (i, sample) in peaks(data).enumerate() {
            let progress = (i as f32 + 0.5) / bars as f32;
            let col = if progress >= 1. - tail {
                c.glow.gamma_multiply(0.72)
            } else if progress <= frac {
                c.accent
            } else {
                c.tint(76)
            };
            let center = start + vec2(w * progress, 0.);
            let size = vec2(width, (sample * (height - 4.)).max(2.4));
            painter.rect_filled(Rect::from_center_size(center, size), 1, col);
        }
        painter.vline(end.x, area.y_range(), Stroke::new(1.5_f32, c.primary));
    } else {
        let thickness = if style == Scrubber::Minimal {
            2.
        } else {
            4. + hover
        };
        painter.line_segment(
            [start, start + vec2(w, 0.)],
            Stroke::new(thickness, c.tint(43)),
        );
        if tail > 0. {
            painter.line_segment(
                [start + vec2(w - w * tail, 0.), start + vec2(w, 0.)],
                Stroke::new(thickness, c.glow.gamma_multiply(0.35)),
            );
        }
        painter.line_segment([start, end], Stroke::new(thickness, c.accent));
        if volume || hover > 0. {
            let radius = if volume { 5.5 + hover } else { hover * 6. };
            painter.circle_filled(end, radius * 1.6, c.accent.gamma_multiply(0.14));
            painter.circle_filled(end, radius, if volume { c.accent } else { c.primary });
        }
    }
    if !volume
        && duration > 0.
        && (resp.hovered() || resp.dragged())
        && let Some(pos) = ui.input(|i| i.pointer.latest_pos())
    {
        let h_frac = ((pos.x - start.x) / w).clamp(0., 1.);
        let hx = start.x + w * h_frac;
        let tip = time(h_frac * duration);
        painter.vline(
            hx,
            area.y_range(),
            Stroke::new(1_f32, c.primary.gamma_multiply(0.45)),
        );
        let galley = painter.layout_no_wrap(tip, FontId::proportional(11.), c.primary);
        let pill_w = galley.size().x + 12.;
        let screen = ui.ctx().screen_rect();
        let pill = Rect::from_center_size(
            pos2(
                hx.clamp(
                    screen.left() + pill_w * 0.5 + 4.,
                    screen.right() - pill_w * 0.5 - 4.,
                ),
                (area.top() - 14.).max(screen.top() + 14.),
            ),
            vec2(pill_w, 20.),
        );
        let tip_painter = ui
            .ctx()
            .layer_painter(LayerId::new(Order::Tooltip, id.with("time-tip")));
        tip_painter.rect(pill, 6, c.panel, (1., c.line), StrokeKind::Inside);
        tip_painter.galley(pill.center() - galley.size() * 0.5, galley, c.primary);
    }
    next.filter(|_| volume || resp.clicked() || resp.drag_stopped())
}

impl Mora {
    pub(super) fn transport(&mut self, ui: &mut Ui) {
        let r = ui.max_rect();
        surface(ui, r, self.shell.tint, true);
        let dock = &self.shell.appearance.dock;
        let blocks = dock
            .order
            .iter()
            .filter(|k| dock.visible(k))
            .cloned()
            .collect::<Vec<_>>();
        let count = blocks.len();
        let center_width = if dock.visible("playback") {
            (r.width() * 0.32 + 60.).clamp(298., 570.)
        } else {
            0.
        };
        let side_width = (r.width() - center_width)
            / count.saturating_sub(usize::from(center_width > 0.)).max(1) as f32;
        let adjusted = self
            .shell
            .appearance
            .frames
            .contains_key(&appearance::Area::Dock);
        let mut widths = blocks
            .iter()
            .map(|key| {
                let base = if count == 1 {
                    r.width()
                } else if key == "playback" {
                    center_width
                } else {
                    side_width
                };
                let weight = self
                    .shell
                    .appearance
                    .frame(appearance::Area::Dock, key)
                    .span
                    .unwrap_or(12);
                base * weight as f32 / 12.
            })
            .collect::<Vec<_>>();
        if adjusted && count > 0 {
            let extra = (r.width() - count as f32 * 246.).max(0.);
            let sum = widths.iter().sum::<f32>();
            for w in &mut widths {
                *w = 246. + extra * (*w / sum);
            }
        }
        let mut left = r.left();
        for (key, w) in blocks.into_iter().zip(widths) {
            let area = rect(pos2(left, r.top()), w, r.height());
            let mut slot = ui.new_child(UiBuilder::new().id_salt(&key).max_rect(area));
            slot.set_clip_rect(area.intersect(ui.clip_rect()));
            let ui = &mut slot;
            appearance::mark(ui, appearance::Area::Dock, &key, area);
            match key.as_str() {
                "track" => self.dock_track(ui, area),
                "playback" => {
                    let center = area.center() + vec2(0., 1.);
                    let width = (w - 104.).clamp(152., 488.);
                    self.playback_keys(ui, center - vec2(0., 12.), false, 0.);
                    self.seekbar(ui, center + vec2(0., 20.), width);
                }
                "tools" => self.dock_tools(ui, area),
                _ => {}
            }
            left += w;
        }
        if self.shell.appearance.layout.show_whisper_bar
            && !self.lyrics.open
            && !self.shell.full
            && let Some(lyric) = self
                .lyrics
                .active_line(ui.ctx(), &self.store, &self.player)
                .map(str::to_owned)
        {
            let c = palette(ui.ctx());
            let max_w = (r.width() - 80.).clamp(180., 520.);
            let galley = ui
                .painter()
                .layout_no_wrap(lyric.clone(), FontId::proportional(12.), c.soft);
            let pill_w = (galley.size().x + 28.).min(max_w);
            let pill_pos = pos2(r.center().x - pill_w * 0.5, r.top() - 32.);
            let mut open_lyrics = false;
            Area::new(Id::new("whisper-bar-area"))
                .order(Order::Foreground)
                .fixed_pos(pill_pos)
                .show(ui.ctx(), |ui| {
                    let pill = rect(Pos2::ZERO, pill_w, 26.);
                    let (resp, painter) = ui.allocate_painter(pill.size(), Sense::click());
                    let resp = resp
                        .on_hover_cursor(CursorIcon::PointingHand)
                        .on_hover_text(crate::i18n::tr("Открыть текст песни", "Open lyrics"));
                    let bg = Color32::from_rgba_unmultiplied(c.panel.r(), c.panel.g(), c.panel.b(), 235);
                    let fg = blend(c.soft, c.primary, motion::hover(&resp));
                    let rect_local = resp.rect;
                    painter.rect(rect_local, 13, bg, (1., c.line), StrokeKind::Inside);
                    let clipped = painter.with_clip_rect(rect_local.shrink2(vec2(12., 0.)));
                    clipped.text(
                        rect_local.center(),
                        Align2::CENTER_CENTER,
                        &lyric,
                        FontId::proportional(12.),
                        fg,
                    );
                    if resp.clicked() {
                        open_lyrics = true;
                    }
                });
            if open_lyrics {
                self.show_lyrics(true);
            }
        }
    }

    fn dock_track(&mut self, ui: &mut Ui, r: Rect) {
        let colors = palette(ui.ctx());
        let width = ui.ctx().screen_rect().width();
        let side = (width * 0.043).clamp(42., 60.);
        let left = r.left_center() + vec2((width * 0.015).clamp(14., 22.), 1.);
        if let Some(t) = self.player.current() {
            let max_width = (r.width() - side - 134.).max(36.);
            let text_width = [
                (&t.title, font("bold", 14.)),
                (&t.artist, FontId::proportional(12.)),
            ]
            .into_iter()
            .map(|(s, font)| {
                ui.painter()
                    .layout_no_wrap(s.to_owned(), font, colors.text)
                    .size()
                    .x
            })
            .fold(0., f32::max)
            .min(max_width);
            let cover = rect(left - vec2(0., side * 0.5), side, side);
            ui.data_mut(|d| d.insert_temp(Id::new("dock-cover-rect"), cover));
            let response = hit(
                ui,
                cover,
                "now-playing",
                crate::i18n::tr("Открыть плеер", "Open player"),
            );
            let hover = motion::hover(&response);
            let area = cover.expand(1.5 * hover - motion::press(&response));
            let options = TextureOptions::LINEAR.with_mipmap_mode(Some(TextureFilter::Linear));
            for neighbor in [
                self.player.index.checked_sub(1),
                player::next_index(
                    &self.player.queue,
                    self.player.index,
                    self.player.repeat,
                    false,
                ),
                self.player.index.checked_add(2),
            ]
            .into_iter()
            .flatten()
            {
                if let Some(nt) = self.player.queue.get(neighbor)
                    && let Some(n_uri) = self.cover_uri(ui, nt)
                {
                    let _ = ui.ctx().try_load_texture(&n_uri, options, Default::default());
                }
            }
            let last_key = Id::new("dock-last-cover-uri");
            let current_uri = self.cover_uri(ui, t).map(|u| u.into_owned());
            match current_uri
                .as_deref()
                .map(|u| (u, ui.ctx().try_load_texture(u, options, Default::default())))
            {
                Some((u, Ok(load::TexturePoll::Ready { .. }))) => {
                    ui.data_mut(|d| d.insert_temp(last_key, u.to_owned()));
                    self.cover(ui, t, area.min, area.width());
                }
                Some((_, Ok(load::TexturePoll::Pending { .. }))) => {
                    ui.ctx().request_repaint();
                    if let Some(prev) = ui.data(|d| d.get_temp::<String>(last_key)) {
                        let w = area.width();
                        let radius = if w > 250. {
                            palette(ui.ctx()).cover_radius as f32
                        } else if w > 85. {
                            12.
                        } else if w < 55. {
                            7.
                        } else {
                            10.
                        };
                        let seed = if t.album.is_empty() { &t.id } else { &t.album };
                        collection::sleeve::Sleeve::new(area.center(), w, Color32::TRANSPARENT)
                            .radius(radius)
                            .artwork(ui, Some(prev.as_str()), seed, None);
                    } else {
                        self.cover(ui, t, area.min, area.width());
                    }
                }
                _ => {
                    ui.data_mut(|d| d.remove::<String>(last_key));
                    self.cover(ui, t, area.min, area.width());
                }
            }
            if response.clicked() {
                self.shell.full = true;
            }
            let amount = motion::arrive(ui.ctx(), ui.id().with(("dock-swap", &t.id)), 0., 0.38);
            let p = left + vec2(side + 10., -10. + 6. * (1. - amount));
            let title = motion::text_link(
                ui,
                p,
                &t.title,
                font("bold", 14.),
                colors.primary.gamma_multiply(amount),
                max_width,
            );
            let artist = motion::artist_links(
                ui,
                p + vec2(0., 19.),
                t,
                12.,
                colors.text.gamma_multiply(amount),
                max_width,
            );
            if title {
                self.open_track_page(&t.clone());
            } else if let Some(name) = artist {
                self.open_track_artist(&t.clone(), &name);
            }
            self.now_actions(ui, left + vec2(side + 29. + text_width, 0.), false);
        } else {
            label(
                ui,
                left,
                crate::i18n::tr("Ничего не играет", "Nothing playing"),
                14.,
                colors.muted,
                206.,
            );
        }
    }

    fn dock_tools(&mut self, ui: &mut Ui, r: Rect) {
        let c = palette(ui.ctx());
        let dock = &self.shell.appearance.dock;
        let end = r.right_center() + vec2(0., 1.);
        let volume = dock.show_volume.unwrap_or(true);
        let queue = if volume { 228. } else { 84. };
        if dock.show_next_preview == Some(true)
            && r.width() - queue > 96.
            && let Some(i) = player::next_index(
                &self.player.queue,
                self.player.index,
                self.player.repeat,
                false,
            )
        {
            let next = &self.player.queue[i];
            let rect = rect(
                r.left_center() + vec2(12., -21.),
                r.width() - queue - 40.,
                42.,
            );
            let resp = hit(ui, rect, "dock-next", &next.title);
            label(
                ui,
                rect.left_center() - vec2(0., 8.),
                crate::i18n::tr("Далее", "Next"),
                11.,
                c.muted,
                rect.width(),
            );
            medium(
                ui,
                rect.left_center() + vec2(0., 10.),
                &next.title,
                12.,
                blend(c.text, c.primary, motion::hover(&resp)),
                rect.width(),
            );
            if resp.clicked() {
                self.show_queue(true);
            }
        }
        if icon_button(
            ui,
            end - vec2(queue, 0.),
            crate::i18n::tr("Очередь", "Queue"),
            icon::QUEUE,
            20.,
            self.shell.queue,
        )
        .clicked()
        {
            self.show_queue(!self.shell.queue);
        }
        if volume {
            self.volume_keys(ui, end - vec2(181., 0.), 80.);
        }
        if icon_button(
            ui,
            end - vec2(41., 0.),
            crate::i18n::tr("Развернуть плеер", "Expand player"),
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
                crate::i18n::tr("Убрать из любимого", "Remove from Favorites")
            } else {
                crate::i18n::tr("В любимое", "Add to Favorites")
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
                crate::i18n::tr("Режим вечеринки и караоке", "Party mode and karaoke"),
                icon::TEXT_AA,
                20.,
                self.lyrics.open,
            )
            .clicked()
        {
            self.sound_open = false;
            self.lyrics.open_party();
        }
        let menu = icon_button(
            ui,
            p + vec2(if full { 76. } else { 37. }, 0.),
            crate::i18n::tr("Ещё", "More"),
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
                use lists::menu::{self, Section};
                menu::show(ui, popup, if full { 232. } else { 312. }, |m| {
                    if m.page() != Section::Main {
                        self.mix_items(m, Section::Mix);
                        return None;
                    }
                    let reaction = self.player.current().map_or(0, |t| t.reaction);
                    let dislike = if reaction < 0 {
                        crate::i18n::tr("Отменить «Не нравится»", "Undo dislike")
                    } else {
                        crate::i18n::tr("Не нравится", "Dislike")
                    };
                    if m.item(icon::HEART_BREAK, dislike) {
                        action = Some(controls::Action::React(if reaction < 0 { 0 } else { -1 }));
                    } else if full {
                        if reaction >= 0
                            && m.item(
                                icon::RADIO,
                                crate::i18n::tr("Похожее на этот трек", "Similar to this track"),
                            )
                        {
                            action = Some(controls::Action::Station(false));
                        } else {
                            return None;
                        }
                    } else if m.item(
                        icon::MICROPHONE_STAGE,
                        crate::i18n::tr("Текст песни", "Lyrics"),
                    ) {
                        self.show_lyrics(!self.lyrics.open);
                    } else if m.item(
                        icon::ENVELOPE_SIMPLE,
                        crate::i18n::tr("Музыкальная открытка", "Music postcard"),
                    ) {
                        self.open_postcard();
                    } else if m.item(
                        icon::SLIDERS_HORIZONTAL,
                        crate::i18n::tr("Звук", "Sound"),
                    ) {
                        self.toggle_sound();
                    } else {
                        if self.shell.appearance.dock.show_mix_controls != Some(false)
                            && !self.player.streaming()
                        {
                            let text = self.transition_label();
                            m.section(
                                icon::WAVEFORM,
                                text.as_deref().unwrap_or("AutoMix"),
                                Section::Mix,
                            );
                        }
                        if m.item(
                            icon::USERS_THREE,
                            crate::i18n::tr("Совместное прослушивание", "Listen together"),
                        ) {
                            self.navigate(Page::Room);
                        } else if self.shell.room.active_code().is_some()
                            && m.item(
                                icon::HEART,
                                crate::i18n::tr("Отправить сердце в комнату", "Send heart to room"),
                            )
                        {
                            self.shell.room.react("❤️");
                        } else if m.item(
                            icon::PICTURE_IN_PICTURE,
                            crate::i18n::tr("Мини-плеер", "Mini player"),
                        ) {
                            self.shell.mini.open(m.ui.ctx());
                        } else {
                            self.widgets(m.ui, "player-bar");
                            return None;
                        }
                    }
                    Some(())
                })
            },
        );
        if let Some(cmd) = action
            && let Some(t) = self.player.current()
        {
            self.apply_action(t.clone(), cmd);
        }
    }

    pub(in crate::ui) fn volume_keys(&mut self, ui: &Ui, p: Pos2, width: f32) {
        let volume = self.player.volume;
        let muted = volume < 0.005;
        let icon = if muted {
            icon::SPEAKER_SLASH
        } else if volume < 0.5 {
            icon::SPEAKER_LOW
        } else {
            icon::SPEAKER_HIGH
        };
        let tip = if muted {
            crate::i18n::tr("Включить звук", "Unmute")
        } else {
            crate::i18n::tr("Выключить звук", "Mute")
        };
        if icon_button(ui, p, tip, icon, 20., muted).clicked() {
            self.toggle_mute();
        }
        self.volume_bar(ui, p + vec2(30., 0.), width);
    }

    fn volume_bar(&mut self, ui: &Ui, start: Pos2, width: f32) {
        if let Some(v) = bar(ui, start, width, self.player.volume, Slider::Volume)
            && v != self.player.volume
        {
            self.player.volume = v;
            self.player.set_volume();
            self.sound_dirty = true;
        }
        if self.sound_dirty && !self.sound_open && !ui.input(|i| i.pointer.primary_down()) {
            self.sound_dirty = false;
            self.save_settings();
        }
    }

    pub(in crate::ui) fn playback_keys(&mut self, ui: &mut Ui, p: Pos2, full: bool, beat: f32) {
        let colors = palette(ui.ctx());
        let w = ui.max_rect().width();
        let scale = if full { (w / 204.).clamp(0.8, 1.6) } else { 1. };
        let radius = if full {
            (w * 0.16)
                .clamp(16., 32.)
                .min(ui.max_rect().height() * 0.49)
        } else {
            19.
        };
        let pstate = &self.player;
        let sp = pstate.spotify.as_ref().filter(|s| {
            pstate.streaming()
                && (s.remote.is_some() || s.native.as_ref().is_some_and(|s| s.connected()))
        });
        let (shuffle, repeat) =
            sp.map_or((pstate.shuffled, pstate.repeat), |s| (s.shuffle, s.repeat));
        let wave = pstate.radio.as_ref().is_some_and(|r| !r.starting());
        let mut change = None;
        for (x, name, glyph, active) in [
            (-90., crate::i18n::tr("Вперемешку", "Shuffle"), icon::SHUFFLE, shuffle),
            (
                90.,
                crate::i18n::tr("Повтор", "Repeat"),
                if repeat == Repeat::One {
                    icon::REPEAT_ONCE
                } else {
                    icon::REPEAT
                },
                repeat != Repeat::Off,
            ),
        ] {
            if self.lyrics.party || w < 190. {
                break;
            }
            let pos = p + vec2(x * scale, 0.);
            let size = if full { 21. } else { 18. };
            if sp.is_some() || (pstate.can_edit() && (!wave || x > 0.)) {
                if icon_button(ui, pos, name, glyph, size, active).clicked() {
                    change = Some(x > 0.);
                }
            } else {
                symbol(
                    ui,
                    pos,
                    glyph,
                    size,
                    colors.muted.gamma_multiply(0.55),
                    false,
                );
            }
        }
        if let Some(again) = change {
            if again {
                let mode = match repeat {
                    Repeat::Off if wave => Repeat::One,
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
            (-1, crate::i18n::tr("Предыдущий", "Previous"), icon::SKIP_BACK),
            (1, crate::i18n::tr("Следующий", "Next"), icon::SKIP_FORWARD),
        ] {
            let at = p + vec2(index as f32 * 46. * scale, 0.);
            if w < 112. {
                break;
            }
            let resp = hit(
                ui,
                Rect::from_center_size(at, Vec2::splat(35. * scale)),
                name,
                name,
            );
            let hover = motion::hover(&resp);
            let press = motion::press(&resp);
            ui.painter()
                .circle_filled(at, 15. * scale, colors.tint((18. * hover) as u8));
            let size = if full { 27. } else { 19. };
            symbol(
                ui,
                at,
                icon,
                size * (1. + 0.06 * hover - 0.12 * press),
                blend(colors.text, colors.primary, hover),
                true,
            );
            if resp.clicked() {
                self.player
                    .step_with_transition(index, !ui.input(|i| i.modifiers.shift));
            }
        }
        let playing = !self.player.paused;
        let play = hit(
            ui,
            Rect::from_center_size(p, Vec2::splat(2. * radius)),
            "toggle",
            if playing {
                crate::i18n::tr("Пауза · Пробел", "Pause · Space")
            } else {
                crate::i18n::tr("Воспроизвести · Пробел", "Play · Space")
            },
        );
        if full {
            let hover = motion::hover(&play);
            let press = motion::press(&play);
            let radius = radius * (1. + hover * 0.055 - press * 0.10);
            let r = Rect::from_center_size(p, Vec2::splat(2. * radius));
            let glow = epaint::Shadow {
                offset: [0, 3],
                blur: ((18. + beat * 40.) * (radius / 32.).min(1.)) as u8,
                spread: 0,
                color: colors.accent.gamma_multiply(0.18 + 0.38 * beat),
            };
            ui.painter().add(glow.as_shape(r, CornerRadius::same(40)));
            accent_fill(ui, r, 40, hover);
            symbol(
                ui,
                p,
                if playing { icon::PAUSE } else { icon::PLAY },
                radius * 0.875,
                colors.on_accent,
                true,
            );
        } else {
            play_circle(ui, p, radius, playing, play.hovered());
        }
        if play.clicked() {
            self.play_pause();
        }
    }

    pub(in crate::ui) fn seekbar(&mut self, ui: &Ui, p: Pos2, width: f32) {
        let colors = palette(ui.ctx());
        let duration = self.player.current().map_or(0., |t| t.duration);
        let pos = self.player.pos;
        let left = p - vec2(width / 2., 0.);
        let tail = self
            .player
            .local
            .as_ref()
            .and_then(audio::Session::seekbar_plan)
            .and_then(|plan| plan["aExit"].as_f64())
            .map_or(0., |start| {
                (1. - start as f32 / duration.max(0.01)).clamp(0., 1.)
            });
        ui.painter().text(
            left - vec2(10., 0.),
            Align2::RIGHT_CENTER,
            time(pos),
            FontId::proportional(12.),
            colors.muted,
        );
        label(
            ui,
            left + vec2(width + 10., 0.),
            &time(duration),
            12.,
            colors.muted,
            47.,
        );
        let slider = Slider::Position {
            tail: if self.shell.appearance.layout.show_transition_tail {
                tail
            } else {
                0.
            },
            duration,
            style: self.shell.appearance.scrubber_style,
            peaks: self
                .player
                .local
                .as_ref()
                .and_then(|s| s.peaks(self.player.index))
                .unwrap_or_default(),
        };
        if let Some(f) = bar(ui, left, width.max(1.), pos / duration.max(0.01), slider)
            && duration > 0.
        {
            self.player.seek(f * duration);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wave_repeat_button_loops_current_track_without_advancing_the_queue() {
        let ctx = Context::default();
        install_theme(&ctx);
        let mut m = Mora::from_store(store::Store::open(None).unwrap(), String::new(), []);
        m.player.queue = vec![
            Catalog::Yandex.track("1", "A").unwrap(),
            Catalog::Yandex.track("2", "B").unwrap(),
        ];
        m.player.radio = Some(radio::Session::new(Default::default()));
        let pointer = pos2(290., 60.);
        let click = |m: &mut Mora| {
            for pressed in [None, Some(true), Some(false)] {
                let mut events = vec![Event::PointerMoved(pointer)];
                if let Some(pressed) = pressed {
                    events.push(Event::PointerButton {
                        pos: pointer,
                        button: PointerButton::Primary,
                        pressed,
                        modifiers: Modifiers::NONE,
                    });
                }
                let _ = ctx.run(
                    RawInput {
                        screen_rect: Some(rect(Pos2::ZERO, 400., 120.)),
                        events,
                        ..Default::default()
                    },
                    |ctx| {
                        CentralPanel::default()
                            .show(ctx, |ui| m.playback_keys(ui, pos2(200., 60.), false, 0.));
                    },
                );
            }
        };
        click(&mut m);
        assert!(m.player.repeat == Repeat::One);
        assert_eq!(
            player::next_index(&m.player.queue, 0, m.player.repeat, false),
            Some(0)
        );
        assert_eq!(
            player::next_index(&m.player.queue, 0, m.player.repeat, true),
            Some(1)
        );
        click(&mut m);
        assert!(m.player.repeat == Repeat::Off);
        assert!(m.player.radio.is_some());
        assert_eq!(m.player.queue.len(), 2);
    }

    #[test]
    fn volume_tracks_the_pointer_from_press_and_seek_waits_for_release() {
        let ctx = Context::default();
        let pointer = pos2(110., 50.);
        let button = |pressed| Event::PointerButton {
            pos: pointer,
            button: PointerButton::Primary,
            pressed,
            modifiers: Modifiers::NONE,
        };
        for volume in [true, false] {
            let frame = |events| {
                let mut value = None;
                let _ = ctx.run(
                    RawInput {
                        screen_rect: Some(rect(Pos2::ZERO, 300., 200.)),
                        events,
                        ..Default::default()
                    },
                    |ctx| {
                        CentralPanel::default().show(ctx, |ui| {
                            let slider = if volume {
                                Slider::Volume
                            } else {
                                Slider::Position {
                                    tail: 0.,
                                    duration: 0.,
                                    style: Scrubber::Bar,
                                    peaks: &[],
                                }
                            };
                            value = bar(ui, pos2(50., 50.), 80., 0.3, slider);
                        });
                    },
                );
                value
            };
            frame(vec![]);
            frame(vec![Event::PointerMoved(pointer)]);
            assert_eq!(frame(vec![button(true)]), volume.then_some(0.75));
            assert_eq!(frame(vec![button(false)]), Some(0.75));
        }
    }
}
