//! SleeveScene.tsx and music-studio.css. The print and its shadow share
//! the sleeve's local coordinates, including its perspective while hovering.
use super::*;
use ab_glyph::{Font, FontRef, point};
use emath::Rot2;

#[derive(Clone, Copy)]
struct Plane {
    center: Pos2,
    origin: Pos2,
    roll: Rot2,
    yaw: Rot2,
    pitch: Rot2,
}

impl Plane {
    fn new(center: Pos2, origin: Pos2, roll: f32, yaw: f32, pitch: f32) -> Self {
        let rotate = |angle: f32| Rot2::from_angle(angle.to_radians());
        Self {
            center,
            origin,
            roll: rotate(roll),
            yaw: rotate(yaw),
            pitch: rotate(pitch),
        }
    }

    fn pos(self, local: Vec2, depth: f32) -> Pos2 {
        let v = self.roll * local;
        let yz = self.pitch * vec2(v.y, depth);
        let xz = self.yaw * vec2(yz.y, v.x);
        self.origin + (self.center - self.origin + vec2(xz.y, yz.x)) * (850. / (850. - xz.x))
    }
}

// Subdivide the plane so affine GPU triangles also follow the perspective
// across the sleeve, not just at its corners. Rounded corners stay local.
pub(super) fn surface(
    ui: &Ui,
    side: f32,
    radius: f32,
    project: impl Fn(Vec2) -> Pos2,
    texture: Option<(TextureId, Vec2)>,
    tint: impl Fn(Vec2) -> Color32,
    edge: Color32,
) {
    const STEPS: u32 = 16;
    let mut mesh = Mesh::with_texture(texture.map_or(TextureId::default(), |t| t.0));
    let mut left = Vec::new();
    let mut right = Vec::new();
    // Sample each quarter-circle by angle, independently of the perspective
    // grid. Two segments per sqrt(pixel radius) bound chord error to 0.08 px
    // before projection, even for small corners on a full-screen sleeve.
    let radius = radius.clamp(0., side * 0.5);
    let arc = (2. * (radius * ui.ctx().pixels_per_point()).sqrt()).ceil() as u32;
    let r = radius / side;
    let flat = 0.5 - r;
    let middle = (2. * flat * STEPS as f32).ceil() as u32;
    let rows = arc * 2 + middle;
    for row in 0..=rows {
        let end = row.min(rows - row);
        let (y, half_width) = if end < arc {
            let angle = std::f32::consts::FRAC_PI_2 * end as f32 / arc as f32;
            let (sin, cos) = angle.sin_cos();
            let sign = if row < arc { -1. } else { 1. };
            (sign * (flat + r * cos), flat + r * sin)
        } else {
            let t = (row - arc) as f32 / middle.max(1) as f32;
            ((2. * t - 1.) * flat, 0.5)
        };
        for col in 0..=STEPS {
            let x = (2. * col as f32 / STEPS as f32 - 1.) * half_width;
            let unit = vec2(x, y);
            let pos = project(unit * side);
            let uv = texture.map_or(epaint::WHITE_UV, |(_, crop)| pos2(0.5, 0.5) + unit * crop);
            mesh.vertices.push(epaint::Vertex {
                pos,
                uv,
                color: tint(unit + Vec2::splat(0.5)),
            });
            if col == 0 {
                left.push(pos);
            }
            if col == STEPS {
                right.push(pos);
            }
            if row > 0 && col > 0 {
                let i = row * (STEPS + 1) + col;
                mesh.add_triangle(i - STEPS - 2, i - 1, i);
                mesh.add_triangle(i - STEPS - 2, i, i - STEPS - 1);
            }
        }
    }
    ui.painter().add(Shape::mesh(mesh));
    if edge != Color32::TRANSPARENT {
        right.extend(left.into_iter().rev());
        ui.painter()
            .add(Shape::closed_line(right, Stroke::new(1_f32, edge)));
    }
}

// Rasterize the same bundled Phosphor Fill glyph as the text UI. Padding
// lets the CSS 7px drop-shadow spread around the actual heart silhouette.
pub(super) fn glyph_mask(
    glyph: &str,
    size: f32,
    variant: egui_phosphor::Variant,
) -> ::image::GrayImage {
    let font = FontRef::try_from_slice(variant.font_bytes()).unwrap();
    let pad = (256. - size) / 2.;
    let glyph = font
        .glyph_id(glyph.chars().next().unwrap())
        .with_scale_and_position(size, point(pad, pad + size * 15. / 16.));
    let outline = font.outline_glyph(glyph).unwrap();
    let start = outline.px_bounds().min;
    let mut mask = ::image::GrayImage::new(256, 256);
    outline.draw(|x, y, a| {
        mask[(x + start.x as u32, y + start.y as u32)] = ::image::Luma([(a * 255.).round() as u8]);
    });
    mask
}

fn ink_mask(liked: bool, shadow: bool) -> ColorImage {
    let glyph = if liked {
        icon::HEART
    } else {
        icon::MUSIC_NOTES
    };
    let size = if liked { 184. } else { 160. };
    let mask = glyph_mask(glyph, size, egui_phosphor::Variant::Fill);
    let blur = shadow.then(|| ::image::imageops::fast_blur(&mask, 14.));
    let pixels = mask
        .enumerate_pixels()
        .map(|(x, y, p)| {
            let a = p[0];
            let back = blur.as_ref().map_or(0, |b| b[(x, y.saturating_sub(14))][0]);
            let alpha = a + (u32::from(back) * 136 * u32::from(255 - a) / (255 * 255)) as u8;
            Color32::from_rgba_premultiplied(a, a, a, alpha)
        })
        .collect();
    ColorImage {
        size: [256, 256],
        pixels,
    }
}

fn print(ui: &Ui, plane: Plane, liked: bool, shadow: bool, side: f32, color: Color32) {
    let key = Id::new(("sleeve-print", liked, shadow));
    let texture = ui
        .data(|d| d.get_temp::<TextureHandle>(key))
        .unwrap_or_else(|| {
            let texture = ui.ctx().load_texture(
                "Phosphor sleeve",
                ink_mask(liked, shadow),
                TextureOptions::LINEAR,
            );
            ui.data_mut(|d| d.insert_temp(key, texture.clone()));
            texture
        });
    surface(
        ui,
        side,
        0.,
        |p| plane.pos(p, 0.),
        Some((texture.id(), Vec2::splat(1.))),
        |_| color,
        Color32::TRANSPARENT,
    );
}

fn drop_shadow(ui: &Ui, center: Pos2, side: f32, radius: u8, alpha: u8) {
    ui.painter().add(
        Shadow {
            color: Color32::from_black_alpha(alpha),
            offset: [0, 13],
            blur: 24,
            spread: 0,
        }
        .as_shape(Rect::from_center_size(center, Vec2::splat(side)), radius),
    );
}

pub(in crate::ui::collection) fn heart_card(ui: &Ui, center: Pos2, side: f32, hover: f32) {
    let accent = palette(ui.ctx()).accent;
    let card = Plane::new(center, center, -2. * hover, 0., 0.);
    let end = blend(rgb(0x241924), accent, 0.25);
    drop_shadow(ui, center, side, 18, 51);
    surface(
        ui,
        side,
        18.,
        |p| card.pos(p, 0.),
        None,
        |v| blend(accent, end, v.x * 0.412 + v.y * 0.588),
        Color32::TRANSPARENT,
    );
    print(
        ui,
        card,
        true,
        false,
        side * 0.42 * 128. / 92.,
        Color32::WHITE,
    );
}

fn vinyl(ui: &Ui, center: Pos2, origin: Pos2, size: f32, hover: f32) {
    let accent = palette(ui.ctx()).accent;
    let stock = blend(rgb(0x202020), accent, 0.12);
    let shadow = blend(rgb(0x101010), accent, 0.08);
    let plane = Plane::new(center, origin, 0., -18. + hover * 6., 0.);
    let rot = Rot2::from_angle((hover * 15.).to_radians());
    let place = |p| plane.pos(rot * p + vec2(12. * hover, 0.), 0.);
    drop_shadow(ui, place(Vec2::ZERO), size, (0.5 * size) as u8, 85);
    let ring = |radius: f32| {
        (0..96)
            .map(|i| place(Vec2::angled(std::f32::consts::TAU * i as f32 / 96.) * radius))
            .collect()
    };
    ui.painter().add(Shape::convex_polygon(
        ring(size * 0.5),
        rgb(0x101010),
        Stroke::new(1_f32, accent.gamma_multiply(0.24)),
    ));
    for i in 0..(size / 8.).ceil() as usize {
        let radius = 4. * i as f32;
        for (r, color) in [(radius + 0.5, shadow), (radius + 1.7, stock)] {
            if (size * 0.15..size * 0.5).contains(&r) {
                ui.painter()
                    .add(Shape::closed_line(ring(r), Stroke::new(1.12_f32, color)));
            }
        }
    }
    surface(
        ui,
        size,
        size * 0.5,
        place,
        None,
        |p| {
            let t = (0.588 * p.x + 0.412 * p.y - 0.525).abs() / 0.275;
            accent.gamma_multiply(0.09 * (1. - t).max(0.))
        },
        Color32::TRANSPARENT,
    );
    let start = blend(accent, Color32::WHITE, 0.3);
    let end = blend(rgb(0x303030), accent, 0.5);
    surface(
        ui,
        size * 0.3,
        size * 0.15,
        place,
        None,
        |p| blend(start, end, (p.x + p.y) * 0.5),
        wash(68),
    );
    ui.painter().add(Shape::convex_polygon(
        ring(size * 0.02),
        shadow,
        Stroke::NONE,
    ));
}

pub(in crate::ui::collection) fn scene(ui: &Ui, hero: Rect, uri: Option<&str>, liked: bool) {
    let accent = palette(ui.ctx()).accent;
    let stock = blend(rgb(0x202020), accent, 0.12);
    let shadow = blend(rgb(0x101010), accent, 0.08);
    let edge = accent.gamma_multiply(0.24);
    let small = hero.width() < 810.;
    let (scene, side, top, disc, diameter) = if liked && small {
        (
            rect(hero.min + vec2(0., 10.), 204., 190.),
            132.,
            vec2(74., 88.),
            vec2(132., 88.),
            136.,
        )
    } else if liked {
        (
            rect(hero.min + vec2(0., 10.), 256., 235.),
            165.,
            vec2(92.5, 109.5),
            vec2(166., 110.),
            168.,
        )
    } else {
        let size = (hero.width() / 760.).min(1.);
        let w = (hero.width() - 20.) / 2.2;
        let r = rect(hero.right_center() - vec2(w, 152. * size), w, 280. * size);
        (
            r,
            180. * size,
            vec2(w * 0.5 - 20. * size, 132. * size),
            vec2(w * 0.5 + 70. * size, 134. * size),
            184. * size,
        )
    };
    let over = ui.rect_contains_pointer(scene);
    let hover = motion::bounce(ui.ctx(), ui.id().with(("sleeve", liked)), over, 0.8);
    let origin = scene.center();
    let center = scene.min + top - vec2(0., 5. * hover);
    let stack = Plane::new(
        center,
        origin,
        -9. + 6. * hover,
        -18. + 11. * hover,
        10. - 6. * hover,
    );

    let glow = scene.size() * vec2(0.94, 0.75);
    let spot = origin + vec2(0., scene.height() * 0.075);
    surface(
        ui,
        glow.x,
        0.,
        |p| spot + p * (glow / glow.x),
        None,
        |p| accent.gamma_multiply(0.12 * (1. - (p - Vec2::splat(0.5)).length() * 2.).max(0.)),
        Color32::TRANSPARENT,
    );
    vinyl(ui, scene.min + disc, origin, diameter, hover);
    for (offset, z, degrees, start, end, border) in [
        (vec2(24., -9.), -28., 12_f32, stock, shadow, edge),
        (
            vec2(11., -4.),
            -14.,
            6.,
            blend(rgb(0x303030), accent, 0.24),
            stock,
            Color32::TRANSPARENT,
        ),
    ] {
        let rotation = Rot2::from_angle(degrees.to_radians());
        let project = |p| stack.pos(rotation * p + offset, z);
        drop_shadow(ui, project(Vec2::ZERO), side, 15, 68);
        surface(
            ui,
            side,
            15.,
            project,
            None,
            |v| blend(start, end, (v.x + v.y) * 0.5),
            border,
        );
        ui.painter().line_segment(
            [-1., 1.].map(|x| project(vec2(x * (side * 0.5 - 15.), 1. - side * 0.5))),
            Stroke::new(1_f32, edge),
        );
    }
    let cover = uri.and_then(|uri| {
        match ui.ctx().try_load_texture(
            uri,
            TextureOptions::LINEAR.with_mipmap_mode(Some(TextureFilter::Linear)),
            Default::default(),
        ) {
            Ok(load::TexturePoll::Ready { texture }) => Some((
                texture.id,
                Vec2::splat(texture.size.min_elem()) / texture.size,
            )),
            _ => None,
        }
    });
    let project = |p| stack.pos(p, 0.);
    drop_shadow(ui, center, side, 15, 68);
    surface(
        ui,
        side,
        15.,
        project,
        cover,
        |p| {
            if cover.is_some() {
                return Color32::WHITE;
            }
            let t = p.x * 0.412 + p.y * 0.588;
            if !liked {
                return blend(stock, shadow, t);
            }
            let base = blend(stock, shadow, (t / 0.82).min(1.));
            let v = (p - vec2(0.19, 0.1)) / vec2(0.81, 0.9);
            let light = (1. - v.length() / (0.66 * std::f32::consts::SQRT_2)).max(0.);
            blend(base, accent, light * 0.42)
        },
        edge,
    );
    ui.painter().line_segment(
        [-1., 1.].map(|x| project(vec2(x * (side * 0.5 - 15.), 1. - side * 0.5))),
        Stroke::new(1_f32, edge),
    );
    if cover.is_none() {
        let print_side = if liked { 128. } else { side.min(128.) };
        print(
            ui,
            stack,
            liked,
            true,
            print_side,
            blend(accent, Color32::WHITE, 0.3),
        );
    }
    surface(
        ui,
        side,
        15.,
        project,
        None,
        |p| {
            let t = (p.x + p.y) * 0.5;
            if t < 0.4 {
                wash((26. * (1. - t / 0.4)) as u8)
            } else {
                Color32::from_black_alpha((51. * (t - 0.4) / 0.6) as u8)
            }
        },
        Color32::TRANSPARENT,
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn heart_mask_has_transparent_corners_and_casts_a_shadow_below_the_ink() {
        let print = ink_mask(true, true);
        let plain = ink_mask(true, false);
        assert_eq!(print[(0, 0)], Color32::TRANSPARENT);
        assert_eq!(print[(128, 128)], Color32::WHITE);
        assert_eq!(plain[(128, 228)], Color32::TRANSPARENT);
        assert_eq!(print[(128, 228)].r(), 0);
        assert!(print[(128, 228)].a() > 5);
        let span = |y| (0..256).filter(|x| plain[(*x, y)].r() > 128).count();
        let width = (0..256).map(span).max().unwrap();
        assert!((158..=162).contains(&width));
    }

    #[test]
    fn sleeve_and_print_rotate_together_and_hover_lifts_the_stack() {
        let origin = pos2(128., 117.5);
        let center = pos2(92.5, 109.5);
        let rest = Plane::new(center, origin, -9., -18., 10.);
        let hover = Plane::new(center - vec2(0., 5.), origin, -3., -7., 4.);
        for plane in [rest, hover] {
            let heart = plane.pos(vec2(40., 0.), 0.) - plane.pos(Vec2::ZERO, 0.);
            let sleeve = plane.pos(vec2(82.5, 0.), 0.) - plane.pos(Vec2::ZERO, 0.);
            assert!(heart.y < -1.);
            assert!((heart.normalized() - sleeve.normalized()).length() < 0.001);
        }
        assert!(hover.pos(Vec2::ZERO, 0.).y < rest.pos(Vec2::ZERO, 0.).y);
    }
}
