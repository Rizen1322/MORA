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

pub(super) fn scene(ui: &Ui, hero: Rect, uri: Option<&str>, liked: bool) {
    let colors = palette(ui.ctx());
    let accent = colors.accent;
    let stock = blend(rgb(0x202020), accent, 0.12);
    let shadow = blend(rgb(0x101010), accent, 0.08);
    let scale = if liked {
        (hero.width() / 760.).min(1.) * 165. / 180.
    } else {
        (hero.width() / 760.).min(1.)
    };
    let center = if liked {
        hero.min + vec2(101. * scale, 118.)
    } else {
        hero.min + vec2(hero.width() * 0.775 - 16. * scale, hero.height() * 0.435)
    };
    let over = ui.rect_contains_pointer(Rect::from_center_size(center, vec2(360., 280.) * scale));
    let hover = motion::bounce(ui.ctx(), Id::new("library-sleeve"), over, 0.8);
    let disc = center + vec2(if liked { 80. } else { 90. } + 12. * hover, 2.) * scale;
    let radius = vec2((-18. + hover * 6.).to_radians().cos(), 1.) * 92. * scale;
    let shadow_rect = Rect::from_center_size(center, Vec2::splat(177. * scale));
    ui.painter().add(
        Shadow {
            color: Color32::from_black_alpha(85),
            offset: [0, 15],
            blur: 30,
            spread: 0,
        }
        .as_shape(shadow_rect, 15),
    );
    ui.painter()
        .add(Shape::ellipse_filled(disc, radius, shadow));
    for n in 1..=23 {
        ui.painter().add(Shape::ellipse_stroke(
            disc,
            radius * (n as f32 / 23.),
            Stroke::new(1.2_f32, stock),
        ));
    }
    ui.painter().add(Shape::ellipse_filled(
        disc,
        radius * 0.3,
        blend(rgb(0x303030), accent, 0.5),
    ));
    let top = center - vec2(4., 5. * hover * scale);
    for (layer, start, end) in [
        (2., stock, shadow),
        (1., blend(rgb(0x303030), accent, 0.24), stock),
        (
            0.,
            if liked {
                blend(stock, accent, 0.48)
            } else {
                stock
            },
            shadow,
        ),
    ] {
        let offset = vec2(15., -4.) * (layer * scale);
        Sleeve::new(top + offset, (180. - 3. * layer) * scale, start)
            .gradient(end)
            .rotate(-9. + 6. * (hover + layer))
            .tilt(-18. + 11. * hover, 10. - 6. * hover)
            .paint(ui, if layer == 0. { uri } else { None });
    }
    if uri.is_none() {
        symbol(
            ui,
            top,
            if liked {
                icon::HEART
            } else {
                icon::MUSIC_NOTES
            },
            if liked { 92. } else { 80. } * scale,
            blend(accent, Color32::WHITE, 0.3),
            true,
        );
    }
}
