use super::*;
use collection::sleeve::Sleeve;
use std::f32::consts::TAU;

#[derive(Clone, Debug, PartialEq)]
struct Cover {
    id: String,
    uri: Option<String>,
    seed: String,
}

#[derive(Clone, Default)]
struct Covers {
    current: Option<Cover>,
    previous: Option<Cover>,
    since: f64,
    last_frame: u64,
    opacity: f32,
}

impl Covers {
    fn snap(&mut self, next: &Cover, now: f64) {
        self.current = Some(next.clone());
        self.previous = None;
        self.opacity = 1.;
        self.since = now;
    }

    fn layers(
        &mut self,
        now: f64,
        next: &Cover,
        blend: Option<(Cover, f32)>,
        reduced: bool,
    ) -> (Option<Cover>, f32) {
        if let Some((a, k)) = blend.filter(|(a, _)| !reduced && a.id != next.id) {
            self.current = Some(next.clone());
            self.previous = Some(a);
            self.opacity = k * k * (3. - 2. * k);
            self.since = now;
        } else if self.current.as_ref() != Some(next) {
            self.previous = self.current.replace(next.clone());
            self.opacity = 0.;
            self.since = now;
        }
        let t = ((now - self.since) as f32 / 0.8).clamp(0., 1.);
        let opacity = 1. - (1. - self.opacity) * (1. - t).powi(3);
        if reduced || opacity >= 0.999 || self.previous.is_none() {
            self.previous = None;
            return (None, 1.);
        }
        (self.previous.clone(), opacity)
    }
}

impl Mora {
    pub(in crate::ui) fn full_cover(&mut self, ui: &mut Ui, mut r: Rect, beat: f32) {
        let Some(track) = self.player.current() else {
            return;
        };
        let colors = palette(ui.ctx());
        let layout = &self.shell.appearance.layout;
        let reduced = self.shell.reduced_motion;
        let id = ui.id().with("player-sleeve");
        let response = ui.interact(r, id, Sense::drag());
        let offset = response
            .interact_pointer_pos()
            .or_else(|| response.hover_pos())
            .filter(|_| !reduced)
            .map_or(Vec2::ZERO, |p| {
                ((p - r.center()) / r.width()).clamp(Vec2::splat(-0.5), Vec2::splat(0.5))
            });
        let tilt = vec2(
            motion::slide(ui.ctx(), id.with("yaw"), offset.x, 0.15),
            motion::slide(ui.ctx(), id.with("pitch"), offset.y, 0.15),
        );
        let shine = motion::toggle(
            ui.ctx(),
            id.with("shine"),
            (response.hovered() || response.dragged()) && !reduced,
            0.24,
        );
        r = r.expand(0.01 * beat * r.width());
        let radius = layout.cover_radius.min((r.width() / 2.) as u8);
        let shadow = epaint::Shadow {
            offset: [0, 29],
            blur: 73,
            spread: 0,
            color: Color32::from_black_alpha(126),
        };
        let corners = CornerRadius::same(radius);
        ui.painter().add(shadow.as_shape(r.shrink(5.), corners));
        if beat > 0. {
            let glow = epaint::Shadow {
                offset: [0, 0],
                blur: 105,
                spread: (beat * 15.) as u8,
                color: self.shell.tint.gamma_multiply(0.4 * beat),
            };
            ui.painter().add(glow.as_shape(r, corners));
        }
        let face = Sleeve::new(r.center(), r.width(), colors.card)
            .radius(radius as f32)
            .tilt(tilt.x * 19., -tilt.y * 19.);
        if layout.show_vinyl {
            vinyl(
                ui,
                face,
                r.width(),
                !self.player.paused,
                reduced,
                self.lyrics.party,
            );
        }
        let image = |t: &Track| Cover {
            id: t.id.clone(),
            seed: if t.album.is_empty() { &t.id } else { &t.album }.clone(),
            uri: self.cover_uri(ui, t).map(|u| u.into_owned()),
        };
        let blend = self
            .player
            .local
            .as_ref()
            .filter(|_| !reduced)
            .and_then(|s| s.blend())
            .and_then(|(a, b, k)| {
                Some((
                    image(self.player.queue.get(a)?),
                    image(self.player.queue.get(b)?),
                    k.clamp(0., 1.),
                ))
            });
        let (next, from) = match blend {
            Some((a, b, k)) => (b, Some((a, k))),
            None => (image(track), None),
        };
        let now = ui.input(|i| i.time);
        let frame = ui.ctx().cumulative_pass_nr();
        let (previous, k) = ui.data_mut(|d| {
            let covers = d.get_temp_mut_or_default::<Covers>(id.with("images"));
            if covers.last_frame > 0 && frame > covers.last_frame + 2 {
                covers.snap(&next, now);
            }
            covers.last_frame = frame;
            covers.layers(now, &next, from, reduced)
        });
        if let Some(old) = previous {
            face.artwork(ui, old.uri.as_deref(), &old.seed, Some(tilt));
            ui.ctx().request_repaint();
        }
        let mut layer = ui.new_child(UiBuilder::new().max_rect(r));
        layer.multiply_opacity(k);
        face.artwork(&layer, next.uri.as_deref(), &next.seed, Some(tilt));
        if shine > 0. {
            face.reflect(ui, tilt, shine);
        }
        if response.drag_started() {
            let x = ui
                .input(|i| i.pointer.press_origin())
                .map_or(r.center().x, |p| p.x);
            ui.data_mut(|d| d.insert_temp(id.with("swipe"), x));
        }
        if response.drag_stopped()
            && let Some(start) = ui.data(|d| d.get_temp::<f32>(id.with("swipe")))
            && let Some(pos) = ui.input(|i| i.pointer.latest_pos())
            && (pos.x - start).abs() > r.width() * 0.2
        {
            self.player.step(if pos.x < start { 1 } else { -1 });
        }
    }
}

fn vinyl(ui: &Ui, face: Sleeve, side: f32, playing: bool, reduced: bool, party: bool) {
    let c = palette(ui.ctx());
    let id = ui.id().with("player-vinyl");
    let lift = motion::toggle(ui.ctx(), id, playing, 0.7);
    // Draw the whole record behind the projected sleeve. The sleeve itself
    // occludes the grooves, so there is no horizontal cut during a drag.
    let center = if party {
        vec2(0.221 * side, 0.)
    } else {
        vec2(0., side * (-0.132 - 0.072 * lift))
    };
    let radius = side * if party { 0.46 } else { 0.4 };
    let rim: [Vec2; 96] = std::array::from_fn(|i| Vec2::angled(TAU * i as f32 / 96.));
    let ring = |r: f32| {
        rim.iter()
            .map(|&unit| face.project(center + unit * r))
            .collect()
    };
    let painter = ui.painter();
    let base = if c.dynamic {
        rgb(0x0d0d0e)
    } else {
        rgb(0x07100c)
    };
    let ink = if c.dynamic {
        rgb(0x171719)
    } else {
        rgb(0x0e1c15)
    };
    painter.add(Shape::convex_polygon(
        ring(radius),
        blend(base, c.accent, 0.08),
        Stroke::NONE,
    ));
    let groove = blend(ink, c.accent, 0.18);
    for i in 0..(radius * 0.4 / 3.) as i32 {
        painter.add(Shape::closed_line(
            ring(radius - 3. * i as f32),
            Stroke::new(1.25_f32, groove),
        ));
    }
    let dt = ui.input(|i| i.stable_dt.min(0.1));
    let angle = ui.data_mut(|d| {
        let phase = d.get_temp_mut_or_default::<f32>(id.with("rotation"));
        if playing && !reduced {
            *phase = (*phase + dt * TAU / if party { 7. } else { 3.6 }) % TAU;
        }
        *phase
    });
    if playing && !reduced {
        ui.ctx().request_repaint_after(Duration::from_millis(16));
    }
    let mut mesh = Mesh::default();
    for n in 0..2 {
        let start = mesh.vertices.len() as u32;
        mesh.colored_vertex(face.project(center), wash(0));
        for j in -8..=8_i32 {
            let rad = angle + n as f32 * TAU * 0.5 + j as f32 * TAU / 160.;
            mesh.colored_vertex(
                face.project(center + Vec2::angled(rad) * radius),
                wash(((8 - j.abs()) * 3) as u8),
            );
            if j > -8 {
                let v = mesh.vertices.len() as u32;
                mesh.add_triangle(start, v - 2, v - 1);
            }
        }
    }
    painter.add(Shape::mesh(mesh));
}

#[test]
fn record_rim_and_sheen_stay_on_the_cover_plane_even_at_maximum_tilt() {
    let ctx = Context::default();
    let center = pos2(450., 310.);
    for (yaw, pitch, party) in [(9.5, 9.5, false), (-9.5, -9.5, false), (9.5, -9.5, true)] {
        let face = Sleeve::new(center, 400., Color32::BLACK).tilt(yaw, pitch);
        let out = ctx.run(
            RawInput {
                screen_rect: Some(rect(Pos2::ZERO, 900., 650.)),
                ..Default::default()
            },
            |ctx| {
                CentralPanel::default().show(ctx, |ui| vinyl(ui, face, 400., true, true, party));
            },
        );
        let disk = if party {
            vec2(88.4, 0.)
        } else {
            vec2(0., -81.6)
        };
        let radius = if party { 184. } else { 160. };
        let (rim, clip) = out
            .shapes
            .iter()
            .find_map(|s| match &s.shape {
                Shape::Path(p) if p.fill != Color32::TRANSPARENT => Some((&p.points, s.clip_rect)),
                _ => None,
            })
            .unwrap();
        assert!(rim.iter().all(|&p| clip.contains(p)));
        for (i, direction) in [Vec2::RIGHT, Vec2::DOWN, Vec2::LEFT, Vec2::UP]
            .into_iter()
            .enumerate()
        {
            let projected = face.project(disk + radius * direction);
            assert!(projected.distance(rim[i * rim.len() / 4]) < 0.001);
        }
        let sheen = out
            .shapes
            .iter()
            .find_map(|s| match &s.shape {
                Shape::Mesh(m) => Some(m.vertices[0].pos),
                _ => None,
            })
            .unwrap();
        assert!(sheen.distance(face.project(disk)) < 0.001);
    }
}

#[test]
fn placeholder_and_real_artwork_crossfade_even_after_an_early_handoff() {
    let a = Cover {
        id: "a".into(),
        seed: "Альбом".into(),
        uri: Some("bytes://synthetic".into()),
    };
    let b = Cover {
        id: "b".into(),
        seed: "Другая запись".into(),
        uri: None,
    };
    let mut state = Covers::default();
    assert_eq!(state.layers(0., &a, None, false).1, 1.);
    let (from, k) = state.layers(1., &b, Some((a.clone(), 0.5)), false);
    assert_eq!(from.unwrap().id, "a");
    assert_eq!(k, 0.5);
    let (from, k) = state.layers(1.05, &b, None, false);
    assert!(from.is_some() && (0.5..0.8).contains(&k));
    assert_eq!(state.layers(2., &b, None, false).1, 1.);
    assert_eq!(state.layers(3., &a, None, false).1, 0.);
    assert_eq!(state.layers(3.2, &a, None, true).1, 1.);
}

#[test]
fn full_cover_snaps_immediately_after_reopening_on_a_new_track() {
    let cover = |id: &str| Cover {
        id: id.into(),
        uri: None,
        seed: id.into(),
    };
    let mut state = Covers::default();
    let a = cover("a");
    let b = cover("b");
    assert_eq!(state.layers(1.0, &a, None, false), (None, 1.));
    state.snap(&b, 2.0);
    assert_eq!(state.layers(2.0, &b, None, false), (None, 1.));
}

#[test]
fn full_cover_rounding_follows_the_projected_arc_at_any_radius() {
    let ctx = Context::default();
    for radius in [0., 8., 26., 128., 255.] {
        let face = Sleeve::new(pos2(400., 400.), 640., Color32::BLACK)
            .radius(radius)
            .tilt(9.5, -9.5);
        let out = ctx.run(RawInput::default(), |ctx| {
            CentralPanel::default().show(ctx, |ui| face.reflect(ui, Vec2::ZERO, 1.));
        });
        let path = out
            .shapes
            .iter()
            .find_map(|s| match &s.shape {
                Shape::Path(p) if p.closed => Some(&p.points),
                _ => None,
            })
            .unwrap();
        for sign in [vec2(1., 1.), vec2(1., -1.), vec2(-1., 1.), vec2(-1., -1.)] {
            for i in 0..=90 {
                let arc = Vec2::angled((i as f32).to_radians()) * radius;
                let p = face.project(sign * (Vec2::splat(320. - radius) + arc));
                assert!(
                    path.windows(2).any(|line| {
                        let v = line[1] - line[0];
                        let t = (v.dot(p - line[0]) / v.length_sq()).clamp(0., 1.);
                        p.distance(line[0] + v * t) < 0.2
                    }),
                    "radius {radius}, angle {i}"
                );
            }
        }
    }
}
