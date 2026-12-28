use super::*;

/// PartyMode's two-column desktop grid folds to one column on narrow displays.
fn stage_rects(r: Rect, queue: f32) -> (Rect, Rect) {
    // Keep the grid orientation fixed as the drawer slides in. On narrow
    // viewports the drawer overlays the stage, keeping the transport visible.
    let w = r.width() - queue.min((r.width() - 560.).max(0.));
    let h = r.height();
    let side = (0.05 * w).clamp(24., 72.);
    let stage = rect(r.min + vec2(side, 90.), w - 2. * side, h - 234.);
    let portrait = r.width() <= 580. || (r.width() <= 820. && h > r.width());
    if portrait {
        let size = (h * 0.3).min(210.).min(stage.height() * 0.44).max(1.);
        let cover =
            Rect::from_center_size(stage.center_top() + vec2(0., size * 0.5), Vec2::splat(size));
        let words = Rect::from_min_max(stage.left_top() + vec2(0., size + 52.), stage.max);
        (cover, words)
    } else {
        let gap = (w * 0.04).clamp(24., 64.);
        let column = ((stage.width() - gap) * 0.9 / 2.2).max(260.);
        let size = (h * 0.42)
            .min(380.)
            .min(column * 0.8)
            .min(stage.height() - 42.)
            .max(1.);
        let center = stage.left_center() + vec2(column / 2., -16.);
        let height = (h * 0.62).min(540.).min(stage.height());
        let words = rect(
            stage.left_center() + vec2(column + gap, -height * 0.5),
            stage.width() - column - gap,
            height,
        );
        (Rect::from_center_size(center, Vec2::splat(size)), words)
    }
}

impl Mora {
    pub(in crate::ui) fn party_mode(&mut self, ctx: &Context) {
        let Some(track) = self.player.current() else {
            self.lyrics.party = false;
            return;
        };
        self.lyrics.refresh(ctx, &self.store, track);
        if !self.commands_open()
            && !self.shell.editing()
            && !self.sound_open
            && !ctx.memory(|m| m.top_modal_layer().is_some() || m.any_popup_open())
            && ctx.input_mut(|i| i.consume_key(Modifiers::NONE, Key::Escape))
        {
            if self.shell.queue {
                self.shell.queue = false;
            } else {
                self.lyrics.leaving = true;
            }
            ctx.request_repaint();
        }
        let queue = motion::toggle(ctx, Id::new("queue-slide"), self.shell.queue, 0.26);
        let enter = motion::arrive(ctx, Id::new("party-enter"), 0., 0.30);
        let exit = motion::toggle(ctx, Id::new("party-close"), self.lyrics.leaving, 0.21);
        let colors = palette(ctx);
        CentralPanel::default().frame(Frame::NONE).show(ctx, |ui| {
            let r = ui.max_rect();
            let beat = backdrop::paint(
                ui,
                r,
                &self.player,
                self.shell.tint,
                &appearance::PlayerLayout::default(),
                self.shell.reduced_motion,
                self.shell.appearance.app.ambient_intensity.unwrap_or(100),
            );
            if exit >= 1. {
                self.lyrics.party = false;
                ctx.request_repaint();
                return;
            }
            let alpha = enter * (1. - exit);
            ui.set_opacity(alpha);
            let area = r.translate(vec2(0., 8. * (1. - alpha)));
            self.party_header(ui, area);
            let drawer = (area.width() * 0.32)
                .clamp(338., 396.)
                .min(area.width() - 24.);
            let slide = drawer * queue;
            let (cover, words) = stage_rects(area, slide);
            self.full_cover(ui, cover, beat);
            let next = self
                .player
                .local
                .as_ref()
                .and_then(|s| s.blend())
                .map(|(_, b, _)| b)
                .or_else(|| {
                    crate::player::next_index(
                        &self.player.queue,
                        self.player.index,
                        self.player.repeat,
                        false,
                    )
                });
            if let Some(t) = next.and_then(|i| self.player.queue.get(i)) {
                let w = (cover.width() * 1.2).min(area.width() - 48.);
                let p = cover.center_bottom() + vec2(-w / 2., 26.);
                let text = crate::i18n::format_tr!("Дальше · {} · {}", "Next · {} · {}", t.title, t.artist);
                label(ui, p, &text, 12., colors.text, w);
                if hit(
                    ui,
                    rect(p - vec2(0., 10.), w, 20.),
                    "party-next",
                    crate::i18n::tr("Перейти к очереди", "Go to queue"),
                )
                .clicked()
                {
                    self.show_queue(true);
                    ctx.request_repaint();
                }
            }
            if words.width() > 36. && words.height() > 32. {
                let mut lyrics =
                    ui.new_child(UiBuilder::new().max_rect(words.shrink2(vec2(12., 0.))));
                let mut clip = words;
                clip.max.x = clip.max.x.min(area.right() - slide);
                lyrics.set_clip_rect(clip);
                self.lyrics.variants(&mut lyrics);
                let duration = self.player.current().map_or(0., |t| t.duration);
                if let Some(target) =
                    self.lyrics
                        .stage(&mut lyrics, self.player.pos, duration, !self.player.paused)
                {
                    self.player.seek(target);
                }
            }
            let side = (0.05 * r.width()).clamp(24., 72.);
            let mut shade = Mesh::default();
            let footer = rect(area.left_bottom() - vec2(0., 136.), area.width(), 136.);
            for point in [
                footer.left_top(),
                footer.right_top(),
                footer.left_bottom(),
                footer.right_bottom(),
            ] {
                let a = if point.y == footer.top() { 0 } else { 216 };
                shade.colored_vertex(point, Color32::from_rgba_unmultiplied(4, 9, 7, a));
            }
            shade.add_triangle(0, 1, 2);
            shade.add_triangle(2, 1, 3);
            ui.painter().add(shade);
            self.seekbar(
                ui,
                area.center_bottom() - vec2(0., 112.),
                (r.width() - 2. * side - 102.).max(1.),
            );
            let at = area.left_bottom() + vec2(side, -56.);
            let wide = area.width() > 480.;
            let button = rect(at - vec2(8., 18.), if wide { 100. } else { 36. }, 36.);
            let response = hit(ui, button, "party-queue", crate::i18n::tr("Очередь", "Queue"));
            let hover = motion::hover(&response);
            let ink = blend(
                blend(colors.muted, colors.primary, hover),
                colors.soft,
                queue,
            );
            ui.painter()
                .rect_filled(button, 18, colors.tint((hover * 18.) as u8));
            glyph(ui, at + vec2(10., 0.), icon::QUEUE, 18., ink);
            if wide {
                label(ui, at + vec2(28., 0.), crate::i18n::tr("Очередь", "Queue"), 13., ink, 64.);
            }
            if response.clicked() {
                self.show_queue(!self.shell.queue);
                ctx.request_repaint();
            }
            self.playback_keys(ui, area.center_bottom() - vec2(0., 56.), true, beat);
            let right = area.right_bottom() - vec2(side, 56.);
            let percent = area.width() >= 680.;
            let width = (area.width() * 0.10).clamp(44., 128.);
            let end = right - vec2(if percent { 48. } else { 6. }, 0.);
            self.volume_keys(ui, end - vec2(width + 30., 0.), width);
            if percent {
                ui.painter().text(
                    right,
                    Align2::RIGHT_CENTER,
                    format!("{:.0}%", self.player.volume * 100.),
                    font("medium", 12.),
                    colors.muted,
                );
            }
            if slide > 1. {
                let panel = rect(
                    area.right_top() + vec2(-slide, 68.),
                    drawer - 18.,
                    area.height() - 210.,
                );
                let mut content = ui.new_child(
                    UiBuilder::new()
                        .id_salt("party-queue-panel")
                        .max_rect(panel),
                );
                content.multiply_opacity(queue);
                content.set_clip_rect(panel.intersect(r));
                self.drawer(&mut content);
            }
        });
    }

    fn party_header(&mut self, ui: &mut Ui, area: Rect) {
        let colors = palette(ui.ctx());
        let top = area.left_top();
        shell::window_bar(ui, rect(top, area.width(), 40.));
        if icon_button(
            ui,
            top + vec2(48., 38.),
            crate::i18n::tr("Закрыть режим вечеринки", "Exit party mode"),
            icon::CARET_DOWN,
            24.,
            false,
        )
        .clicked()
        {
            self.lyrics.leaving = true;
            ui.ctx().request_repaint();
        }
        let has_mix = area.width() >= 820.
            && self
                .player
                .local
                .as_ref()
                .is_some_and(|s| s.next_plan().is_some());
        if has_mix {
            self.transition_badge(ui, area.right_top() + vec2(-436., 38.), 280., true);
        }
        label(
            ui,
            top + vec2(80., 25.),
            crate::i18n::tr("Режим вечеринки", "Party mode"),
            12.,
            colors.muted,
            180.,
        );
        if let Some(t) = self.player.current() {
            let width = area.width() - if has_mix { 528. } else { 244. };
            let start = top + vec2(80., 47.);
            let face = font("bold", 18.);
            let title = ui
                .painter()
                .layout_no_wrap(t.title.clone(), face.clone(), colors.primary);
            let max = if t.artist.is_empty() {
                width
            } else {
                width * 0.62
            };
            let w = title.size().x.min(max);
            if motion::text_link(ui, start, &t.title, face, colors.primary, max) {
                self.lyrics.party = false;
                self.open_track_page(&t.clone());
            } else if !t.artist.is_empty() {
                bold(ui, start + vec2(w + 4., 0.), "—", 18., colors.primary, 21.);
                if let Some(name) = motion::artist_links(
                    ui,
                    start + vec2(w + 26., 0.),
                    t,
                    18.,
                    colors.primary,
                    width - w - 26.,
                ) {
                    self.lyrics.party = false;
                    self.open_track_artist(&t.clone(), &name);
                }
            }
        }
    }
}

#[test]
fn karaoke_grid_fits_landscape_and_portrait() {
    for size in [
        vec2(1440., 1040.),
        vec2(920., 560.),
        vec2(768., 1024.),
        vec2(500., 760.),
    ] {
        let r = Rect::from_min_size(Pos2::ZERO, size);
        let (cover, words) = stage_rects(r, 0.);
        assert!(r.contains_rect(cover) && r.contains_rect(words));
        assert!(words.is_positive() && !cover.intersects(words));
        assert!(words.bottom() <= size.y - 143.);
        if size.x >= 900. {
            let slide = (size.x * 0.32).clamp(338., 396.);
            let (cover, words) = stage_rects(r, slide);
            assert!(words.width() > 210. && !cover.intersects(words));
            assert!(words.right() < r.right() - slide);
        }
    }
}

#[tokio::test]
async fn party_queue_and_transport_share_the_normal_player_and_hotkeys() {
    let ctx = Context::default();
    install_theme(&ctx);
    let mut store = Store::open(None).unwrap();
    store.accounts = Default::default();
    let mut app = Mora::from_store(store, String::new(), []);
    let tracks = (0..3).map(|i| {
        let name = format!("Пример {i}");
        let mut t = Track::new(
            name.clone(),
            library::Source::File(format!("karaoke-{i}.wav").into()),
            name,
        );
        t.duration = 90.;
        t
    });
    app.player.start(tracks.collect(), 0);
    app.shell.full = true;
    app.shell.reduced_motion = true;
    app.lyrics.open_party();
    let frame = |app: &mut Mora, events| {
        ctx.run(
            RawInput {
                screen_rect: Some(rect(Pos2::ZERO, 900., 600.)),
                events,
                ..Default::default()
            },
            |ctx| {
                motion::configure(ctx, true);
                app.full_player(ctx, 1., 1., f32::from(app.shell.queue));
                app.command_palette(ctx);
            },
        )
    };
    let press = |app: &mut Mora, key, modifiers| {
        let events = [true, false].map(|pressed| Event::Key {
            key,
            physical_key: Some(key),
            pressed,
            repeat: false,
            modifiers,
        });
        frame(app, events.into());
    };
    let position = |app: &mut Mora, text: &str| {
        frame(app, vec![])
            .shapes
            .iter()
            .find_map(|s| match &s.shape {
                Shape::Text(t) if t.galley.text() == text => {
                    Some(t.visual_bounding_rect().center())
                }
                _ => None,
            })
            .unwrap_or_else(|| panic!("Missing {text}"))
    };
    let click = |app: &mut Mora, text| {
        let pos = position(app, text);
        for pressed in [true, false] {
            frame(
                app,
                vec![
                    Event::PointerMoved(pos),
                    Event::PointerButton {
                        pos,
                        button: PointerButton::Primary,
                        pressed,
                        modifiers: Modifiers::NONE,
                    },
                ],
            );
        }
    };
    // At 900 px the slider spans x=717..807, clear of the centered transport.
    let pos = pos2(739.5, 544.);
    frame(&mut app, vec![Event::PointerMoved(pos)]);
    for pressed in [true, false] {
        frame(&mut app, vec![Event::PointerMoved(pos), Event::PointerButton {
            pos, button: PointerButton::Primary, pressed, modifiers: Modifiers::NONE,
        }]);
    }
    assert_eq!(app.player.volume, 0.25);
    assert!(position(&mut app, "25%").x > 807.);
    click(&mut app, icon::SPEAKER_LOW);
    assert_eq!(app.player.volume, 0.);
    click(&mut app, icon::SPEAKER_SLASH);
    assert_eq!(app.player.volume, 0.25);
    click(&mut app, crate::i18n::tr("Очередь", "Queue"));
    assert!(app.shell.queue && app.lyrics.party);
    assert!(position(&mut app, crate::i18n::tr("Сейчас играет", "Now playing")).x > 560.);
    click(&mut app, icon::SKIP_FORWARD);
    assert_eq!(app.player.index, 1);
    click(&mut app, icon::SKIP_BACK);
    assert_eq!(app.player.index, 0);
    press(&mut app, Key::ArrowRight, Modifiers::SHIFT);
    assert_eq!(app.player.index, 1);
    press(&mut app, Key::ArrowLeft, Modifiers::SHIFT);
    assert_eq!(app.player.index, 0);
    press(&mut app, Key::Space, Modifiers::NONE);
    assert!(app.player.paused);
    press(&mut app, Key::Escape, Modifiers::NONE);
    assert!(!app.shell.queue && app.lyrics.party);
    press(&mut app, Key::Q, Modifiers::NONE);
    assert!(app.shell.queue && app.lyrics.party);
    press(&mut app, Key::Q, Modifiers::NONE);
    press(&mut app, Key::Escape, Modifiers::NONE);
    assert!(!app.shell.queue && !app.lyrics.party && app.shell.full);
}
