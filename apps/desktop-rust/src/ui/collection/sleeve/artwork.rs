use super::*;

// Keep the JS seed's UTF-16 code units and unsigned wrapping for old albums.
fn seed_colors(seed: &str) -> [Color32; 2] {
    let hash = seed
        .encode_utf16()
        .fold(0u32, |h, c| h.wrapping_mul(31).wrapping_add(c as u32));
    let hue = (hash % 360) as f32 / 30.;
    [0.32, 0.12].map(|l| {
        let f = |n: f32| {
            let k = (n + hue) % 12.;
            (255. * l * (1. - 0.35 * (k - 3.).min(9. - k).clamp(-1., 1.))).round() as u8
        };
        Color32::from_rgb(f(0.), f(8.), f(4.))
    })
}

impl Sleeve {
    pub(in crate::ui) fn project(self, p: Vec2) -> Pos2 {
        let (sy, cy) = self.yaw.sin_cos();
        let (sx, cx) = self.pitch.sin_cos();
        let depth = sx * p.y - cx * sy * p.x;
        self.center + vec2(cy * p.x, cx * p.y + sx * sy * p.x) * (1000. / (1000. - depth))
    }

    pub(in crate::ui) fn artwork(
        self,
        ui: &Ui,
        uri: Option<&str>,
        seed: &str,
        parallax: Option<Vec2>,
    ) {
        let radius = self.side * self.radius;
        let texture = uri.and_then(|uri| {
            let options = TextureOptions::LINEAR.with_mipmap_mode(Some(TextureFilter::Linear));
            match ui.ctx().try_load_texture(uri, options, Default::default()) {
                Ok(load::TexturePoll::Ready { texture }) => Some(texture),
                _ => None,
            }
        });
        if let Some(texture) = texture {
            let crop = Vec2::splat(texture.size.min_elem()) / texture.size;
            if parallax.is_none() {
                let r = Rect::from_center_size(self.center, Vec2::splat(self.side));
                Image::new(texture)
                    .uv(Rect::from_center_size(pos2(0.5, 0.5), crop))
                    .corner_radius(radius)
                    .paint_at(ui, r);
            } else {
                scene::surface(
                    ui,
                    self.side,
                    radius,
                    |p| self.project(p),
                    Some((texture.id, crop)),
                    |_| Color32::WHITE,
                    wash(15),
                );
            }
            return;
        }
        let [a, b] = seed_colors(seed);
        scene::surface(
            ui,
            self.side,
            radius,
            |p| self.project(p),
            None,
            |p| {
                let base = blend(a, b, p.x * 0.4563 + p.y * 0.5437);
                let light = (1. - (p - vec2(0.3, 0.2)).length() / 0.42).max(0.);
                blend(base, Color32::WHITE, 0.1 * light)
            },
            Color32::TRANSPARENT,
        );
        let ink = Color32::from_rgba_unmultiplied(236, 245, 238, 140);
        if let Some(tilt) = parallax {
            let side = self.side * 0.22 * 256. / 160.;
            for shadow in [true, false] {
                let key = Id::new(("player-note", shadow));
                let tex = ui
                    .data(|d| d.get_temp::<TextureHandle>(key))
                    .unwrap_or_else(|| {
                        let t = ui.ctx().load_texture(
                            "Music notes",
                            note(shadow),
                            TextureOptions::LINEAR,
                        );
                        ui.data_mut(|d| d.insert_temp(key, t.clone()));
                        t
                    });
                let (offset, color) = if shadow {
                    (vec2(0., 8.) - tilt * 16., Color32::from_black_alpha(49))
                } else {
                    (Vec2::ZERO, ink)
                };
                scene::surface(
                    ui,
                    side,
                    0.,
                    |p| self.project(p + tilt * 40. + offset),
                    Some((tex.id(), Vec2::splat(1.))),
                    |_| color,
                    Color32::TRANSPARENT,
                );
            }
        } else {
            let size = (self.side * 0.35).max(14.);
            symbol(
                ui,
                self.center,
                icon::MUSIC_NOTES_SIMPLE,
                size,
                ink.gamma_multiply(0.2),
                true,
            );
            glyph(ui, self.center, icon::MUSIC_NOTES_SIMPLE, size, ink);
        }
    }

    pub(in crate::ui) fn reflect(self, ui: &Ui, p: Vec2, amount: f32) {
        let point = p * 0.9 + Vec2::splat(0.5);
        let corner = point.max(Vec2::splat(1.) - point);
        let (sin, cos) = (127. + p.x * 30.).to_radians().sin_cos();
        let axis = vec2(sin, -cos) / (sin.abs() + cos.abs());
        scene::surface(
            ui,
            self.side,
            self.side * self.radius,
            |q| self.project(q),
            None,
            |q| {
                let radial = (1. - ((q - point) / corner).length() / 0.8344).max(0.);
                let s = axis.dot(q - Vec2::splat(0.5)) + 0.5;
                let beam = ((s - 0.29) / 0.18).min((0.64 - s) / 0.17).max(0.);
                wash(((51. * radial + 22. * beam) * amount) as u8)
            },
            wash((51. * amount) as u8),
        )
    }
}

fn note(shadow: bool) -> ColorImage {
    let outline = scene::glyph_mask(
        icon::MUSIC_NOTES_SIMPLE,
        160.,
        egui_phosphor::Variant::Regular,
    );
    let fill = scene::glyph_mask(icon::MUSIC_NOTES_SIMPLE, 160., egui_phosphor::Variant::Fill);
    let mut mask = ::image::GrayImage::from_fn(256, 256, |x, y| {
        ::image::Luma([outline[(x, y)][0].max(fill[(x, y)][0] / 5)])
    });
    if shadow {
        mask = ::image::imageops::fast_blur(&mask, 20.)
    }
    ColorImage {
        size: [256, 256],
        pixels: mask.into_raw().into_iter().map(wash).collect(),
    }
}

#[test]
fn placeholder_uses_the_desktop_seed_and_parallax_note() {
    assert_eq!(
        seed_colors("Север 🌙"),
        [
            Color32::from_rgb(53, 87, 110),
            Color32::from_rgb(20, 33, 41)
        ]
    );
    let face = Sleeve::new(pos2(300., 200.), 340., Color32::BLACK).tilt(9., -7.);
    assert_eq!(face.project(Vec2::ZERO), face.center);
    assert!(face.project(vec2(20., -14.)).x > face.center.x + 18.);
    let normal = note(false);
    let shadow = note(true);
    assert!(normal.pixels.iter().any(|c| c.a() == 255));
    assert!(
        normal
            .pixels
            .iter()
            .zip(shadow.pixels)
            .any(|(a, b)| a.a() == 0 && b.a() > 12)
    );
}
