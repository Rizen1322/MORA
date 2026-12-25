use super::*;
use collection::sleeve::Sleeve;
use std::f32::consts::TAU;

#[derive(Clone, Default)]
struct Covers {
    current: Option<String>,
    previous: Option<String>,
    since: f64,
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
        sleeve(colors.card).paint(ui, None);
        glyph(
            ui,
            r.center(),
            icon::MUSIC_NOTES,
            r.width() * 0.32,
            colors.muted,
        );
        let now = ui.input(|i| i.time);
        let blend = self
            .player
            .local
            .as_ref()
            .and_then(|s| s.blend())
            .and_then(|(a, b, k)| {
                Some((
                    self.player.queue.get(a)?,
                    self.player.queue.get(b)?,
                    k.clamp(0., 1.),
                ))
            })
            .filter(|_| !reduced);
        let (from, to, k) = if let Some((a, b, k)) = blend {
            (self.cover_uri(ui, a), self.cover_uri(ui, b), k)
        } else {
            (None, self.cover_uri(ui, track), 1.)
        };
        let (previous, k) = ui.data_mut(|d| {
            let covers = d.get_temp_mut_or_default::<Covers>(id.with("images"));
            if blend.is_some() || reduced {
                covers.current = to.as_deref().map(str::to_owned);
                covers.previous = None;
                return (None, k);
            }
            if covers.current.as_deref() != to.as_deref() {
                covers.previous =
                    std::mem::replace(&mut covers.current, to.as_deref().map(str::to_owned));
                covers.since = now;
            }
            let progress = ((now - covers.since) as f32 / 1.1).clamp(0., 1.);
            if progress >= 1. {
                covers.previous = None;
            }
            (
                covers.previous.clone(),
                if covers.previous.is_some() {
                    progress
                } else {
                    1.
                },
            )
        });
        if let Some(uri) = from.as_deref().or(previous.as_deref()) {
            sleeve(colors.card).paint(ui, Some(uri));
        }
        if k < 1. {
            ui.ctx().request_repaint();
        }
        if let Some(uri) = to {
            let mut layer = ui.new_child(UiBuilder::new().max_rect(r));
            layer.multiply_opacity(k * k * (3. - 2. * k));
            sleeve(if k < 1. {
                Color32::TRANSPARENT
            } else {
                colors.card
            })
            .paint(&layer, Some(&uri));
        }
        if shine > 0. {
            sleeve(colors.card).reflect(tilt, shine).paint(ui, None);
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
