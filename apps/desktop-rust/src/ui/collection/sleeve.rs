use super::*;

// CSS transforms from music-studio.css, with the perspective divide applied
// after rotating the surface around its local origin.
pub(in crate::ui) struct Sleeve {
    center: Pos2,
    side: f32,
    radius: f32,
    reflection: Option<Vec2>,
    roll: f32,
    yaw: f32,
    pitch: f32,
    start: Color32,
    end: Color32,
}

impl Sleeve {
    pub(in crate::ui) fn new(center: Pos2, side: f32, color: Color32) -> Self {
        Self {
            center,
            side,
            radius: 0.08,
            reflection: None,
            roll: 0.,
            yaw: 0.,
            pitch: 0.,
            start: color,
            end: color,
        }
    }

    pub(in crate::ui) fn radius(mut self, points: f32) -> Self {
        self.radius = (points / self.side).clamp(0., 0.5);
        self
    }

    pub(in crate::ui) fn reflect(mut self, p: Vec2, amount: f32) -> Self {
        self.reflection = Some(p * 0.9);
        self.start = wash((51. * amount) as u8);
        self
    }

    pub(super) fn gradient(mut self, end: Color32) -> Self {
        self.end = end;
        self
    }

    pub(super) fn rotate(mut self, degrees: f32) -> Self {
        self.roll = degrees.to_radians();
        self
    }

    pub(in crate::ui) fn tilt(mut self, yaw: f32, pitch: f32) -> Self {
        self.yaw = yaw.to_radians();
        self.pitch = pitch.to_radians();
        self
    }

    pub(in crate::ui) fn paint(self, ui: &Ui, uri: Option<&str>) {
        let texture = uri.and_then(|s| {
            match ui.ctx().try_load_texture(
                s,
                TextureOptions::LINEAR.with_mipmap_mode(Some(TextureFilter::Linear)),
                Default::default(),
            ) {
                Ok(load::TexturePoll::Ready { texture }) => Some(texture),
                _ => None,
            }
        });
        let uv = if texture.is_some() {
            pos2(0.5, 0.5)
        } else {
            epaint::WHITE_UV
        };
        let crop = texture.map_or(Vec2::ZERO, |t| Vec2::splat(t.size.min_elem()) / t.size);
        let mut mesh = Mesh::with_texture(texture.map_or(TextureId::default(), |t| t.id));
        let rotation = emath::Rot2::from_angle(self.roll);
        let (sx, cx) = self.pitch.sin_cos();
        let (sy, cy) = self.yaw.sin_cos();
        let vertex = |unit: Vec2| {
            let v = rotation * (unit * self.side);
            let depth = -sy * v.x + cy * sx * v.y;
            let position = vec2(cy * v.x + sy * sx * v.y, cx * v.y) * (850. / (850. - depth));
            let shade = (unit.x + unit.y + 1.) * 0.5;
            let color = if let Some(center) = self.reflection {
                self.start
                    .gamma_multiply((1. - (unit - center).length() / 0.59).max(0.))
            } else if texture.is_some() && self.pitch == 0. {
                Color32::WHITE
            } else if texture.is_some() {
                blend(
                    Color32::WHITE,
                    Color32::BLACK,
                    0.2 * (shade - 0.4).max(0.) / 0.6,
                )
            } else {
                blend(self.start, self.end, shade)
            };
            epaint::Vertex {
                pos: self.center + position,
                uv: uv + unit * crop,
                color,
            }
        };
        mesh.vertices
            .push(vertex(self.reflection.unwrap_or(Vec2::ZERO)));
        for corner in 0..4 {
            let dx = if corner == 0 || corner == 3 { 1. } else { -1. };
            let dy = if corner < 2 { 1. } else { -1. };
            for j in 0..=6 {
                let a = (corner as f32 + j as f32 / 6.) * std::f32::consts::FRAC_PI_2;
                let unit =
                    vec2(dx, dy) * (0.5 - self.radius) + vec2(a.cos(), a.sin()) * self.radius;
                mesh.vertices.push(vertex(unit));
            }
        }
        for i in 1..=28 {
            mesh.add_triangle(0, i, i % 28 + 1);
        }
        ui.painter().add(Shape::mesh(mesh));
    }
}

mod scene;
pub(super) use scene::{heart_card, scene};
