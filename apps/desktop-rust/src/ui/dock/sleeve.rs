use super::*;
use collection::sleeve::Sleeve;
use std::f32::consts::TAU;

#[derive(Clone, PartialEq)]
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
    opacity: f32,
}

impl Covers {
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
            .hover_pos()
            .filter(|_| !reduced)
            .map_or(Vec2::ZERO, |p| (p - r.center()) / r.width());
        let tilt = vec2(
            motion::slide(ui.ctx(), id.with("yaw"), offset.x, 0.15),
            motion::slide(ui.ctx(), id.with("pitch"), offset.y, 0.15),
        );
        let shine = motion::toggle(
            ui.ctx(),
            id.with("shine"),
            response.hovered() && !reduced,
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
        if layout.show_vinyl {
            vinyl(ui, r, !self.player.paused, reduced, self.lyrics.party);
        }
        let sleeve = |color| {
            Sleeve::new(r.center(), r.width(), color)
                .radius(radius as f32)
                .tilt(tilt.x * 19., -tilt.y * 19.)
        };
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
        let (previous, k) = ui.data_mut(|d| {
            d.get_temp_mut_or_default::<Covers>(id.with("images"))
                .layers(now, &next, from, reduced)
        });
        let face = sleeve(colors.card);
        if let Some(old) = previous {
            face.artwork(ui, old.uri.as_deref(), &old.seed, Some(tilt));
            ui.ctx().request_repaint();
        }
        let mut layer = ui.new_child(UiBuilder::new().max_rect(r));
        layer.multiply_opacity(k);
        face.artwork(&layer, next.uri.as_deref(), &next.seed, Some(tilt));
        if shine > 0. {
            sleeve(colors.card).reflect(ui, tilt, shine);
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

fn vinyl(ui: &Ui, r: Rect, playing: bool, reduced: bool, party: bool) {
    let c = palette(ui.ctx());
    let id = ui.id().with("player-vinyl");
    let lift = motion::toggle(ui.ctx(), id, playing, 0.7);
    let center = if party {
        r.center() + vec2(0.221 * r.width(), 0.)
    } else {
        r.center_top() + vec2(0., r.width() * (0.368 - 0.072 * lift))
    };
    let radius = r.width() * if party { 0.46 } else { 0.4 };
    let clip = if party {
        r.expand(radius)
    } else {
        rect(
            r.left_top() - vec2(20., radius),
            r.width() + 40.,
            radius + 12.,
        )
    };
    let painter = ui.painter().with_clip_rect(ui.clip_rect().intersect(clip));
    painter.circle_filled(center, radius, blend(rgb(0x07100c), c.accent, 0.08));
    let groove = blend(rgb(0x0e1c15), c.accent, 0.18);
    for i in 0..(radius * 0.4 / 3.) as i32 {
        painter.circle_stroke(
            center,
            radius - 3. * i as f32,
            Stroke::new(1.25_f32, groove),
        );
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
        ui.ctx().request_repaint_after(Duration::from_millis(32));
    }
    let mut mesh = Mesh::default();
    for n in 0..2 {
        let start = mesh.vertices.len() as u32;
        mesh.colored_vertex(center, wash(0));
        for j in -8..=8_i32 {
            let rad = angle + n as f32 * TAU * 0.5 + j as f32 * TAU / 160.;
            mesh.colored_vertex(
                center + Vec2::angled(rad) * radius,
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
