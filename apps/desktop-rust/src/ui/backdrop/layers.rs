//! Sharp foreground details remain native vectors over the soft colour field.
use super::*;
use std::f32::consts::PI;

pub(super) fn spectrum(p: &Painter, r: Rect, art: [Rgb; 2], bands: &[f32; 16], gain: f32) {
    let key = Id::new("full-player-spectrum");
    let colors = art.map(color);
    let tex = p
        .ctx()
        .data(|d| d.get_temp::<([Color32; 2], TextureHandle)>(key))
        .filter(|(old, _)| old == &colors)
        .map(|(_, tex)| tex)
        .unwrap_or_else(|| {
            let pixels = (0..64)
                .map(|y| {
                    let t = y as f32 / 63.;
                    color(mix(art[1], art[0], t)).gamma_multiply(0.52 - 0.4 * t)
                })
                .collect();
            let tex = p.ctx().load_texture(
                "Spectrum",
                ColorImage {
                    size: [1, 64],
                    pixels,
                },
                TextureOptions::LINEAR,
            );
            p.ctx()
                .data_mut(|d| d.insert_temp(key, (colors, tex.clone())));
            tex
        });
    let gap = (r.width() * 0.011).clamp(4., 18.);
    let width = (0.9 * r.width() - gap * 15.) / 16.;
    if width <= 0. {
        return;
    }
    let height = (r.height() * 0.45).min(360.);
    for (i, &band) in bands.iter().enumerate() {
        let h = height * (0.04 + 0.96 * (band * gain).clamp(0., 1.));
        let x = r.left() + 0.05 * r.width() + (width + gap) * i as f32;
        let area = rect(pos2(x, r.bottom() - h), width, h);
        let radius = (width * 0.5).min(h * 0.5).min(12.) as u8;
        let corners = CornerRadius {
            nw: radius,
            ne: radius,
            sw: 0,
            se: 0,
        };
        p.add(
            epaint::RectShape::filled(area, corners, Color32::WHITE)
                .with_texture(tex.id(), Rect::from_min_max(pos2(0., 0.), pos2(1., 1.))),
        );
    }
}

pub(super) fn shade(p: &Painter, r: Rect, layered: bool) {
    let mut mesh = epaint::Mesh::default();
    let mut gradient = |y: f32, alpha: u8| {
        let color = Color32::from_black_alpha(alpha);
        let i = mesh.vertices.len() as u32;
        mesh.colored_vertex(pos2(r.left(), y), color);
        mesh.colored_vertex(pos2(r.right(), y), color);
        if i >= 2 {
            mesh.add_triangle(i - 2, i - 1, i);
            mesh.add_triangle(i - 1, i + 1, i);
        }
    };
    if layered {
        gradient(r.top(), 85);
        gradient(r.top() + r.height() * 0.26, 0);
        gradient(r.bottom(), 119);
    } else {
        gradient(r.top(), 100);
        gradient((r.top() + 48.).min(r.bottom()), 0);
    }
    p.add(mesh);
}

pub(super) fn pattern(p: &Painter, r: Rect, style: Background, phase: f32, art: [Rgb; 2]) {
    // PatternBackdrop.tsx renders at up to 960 px width, then stretches the
    // canvas. Draw directly at display scale so glyphs stay crisp on HiDPI.
    let scale = (r.width() / 960.).max(1.);
    let w = r.width() / scale;
    let h = r.height() / scale;
    let at = |x, y| r.min + vec2(x * scale, y * scale);
    let neon = style == Background::NeonGlyphs;
    let ink = |source, neutral: [u8; 3]| color(mix(source, neutral.map(|c| c as f32 / 255.), 0.41));
    let a = ink(art[0], [188, 206, 232]);
    let b = ink(
        art[1],
        if neon {
            [244, 145, 226]
        } else {
            [192, 220, 244]
        },
    );
    match style {
        Background::PatternWaves => {
            for row in 0..24 {
                let depth = row as f32 / 23.;
                let c = if row % 5 == 0 { b } else { a };
                let points = (0..=w as usize + 10)
                    .step_by(10)
                    .map(|x| {
                        let u = x as f32 / w;
                        let fold = (u * 7.2 - phase * 0.34 + depth * 2.4).sin() * 0.115
                            + (u * 4.5 + phase * 0.17).cos() * 0.105;
                        let v = 0.15 + depth * 0.71 + fold * (PI * (0.12 + u * 0.8)).sin();
                        at(x as f32, h * v)
                    })
                    .collect();
                p.add(Shape::line(
                    points,
                    epaint::PathStroke::new_uv(1.2 * scale, move |_, pos| {
                        let uv = (pos - r.min) / r.size();
                        let alpha = field::pattern_mask(uv.x, uv.y);
                        c.gamma_multiply(alpha * (0.075 + 0.35 * (PI * depth).sin()))
                    }),
                ));
            }
        }
        Background::MicroSlats => {
            for row in 0..((h + 24.) / 29.).ceil() as usize {
                for col in 0..(w / 15.).ceil() as usize {
                    let x = (col * 15) as f32;
                    let light =
                        0.5 + 0.5 * (col as f32 * 0.17 + row as f32 * 0.43 - phase * 0.7).sin();
                    let y = row as f32 * 29. + (x / w * 10. + row as f32 * 0.13).sin() * 18.;
                    let c = if (col + row) % 11 == 0 { b } else { a };
                    let stroke = Stroke::new(
                        (1.5 + light * 3.5) * scale,
                        c.gamma_multiply(field::pattern_mask(x / w, y / h) * (0.05 + 0.38 * light)),
                    );
                    p.line_segment([at(x, y), at(x + 2.5, y + 9. + light * 10.)], stroke);
                }
            }
        }
        Background::GradientAscii | Background::NeonGlyphs => {
            let (symbols, step, size) = if neon {
                ("01+÷λ×∴∷⋮", 23., 13.)
            } else {
                ("·:+=*#%@", 15., 11.)
            };
            let glyphs: Vec<_> = symbols
                .chars()
                .map(|ch| {
                    p.layout_no_wrap(
                        ch.to_string(),
                        FontId::monospace(size * scale),
                        Color32::WHITE,
                    )
                })
                .collect();
            for row in 0..(h / step).ceil() as usize {
                let y = row as f32 * step;
                let v = y / h;
                for col in 0..(w * 0.91 / step).ceil() as usize {
                    let grain = ((col * 67 + row * 113 + col * row * 23) % 97) as f32 / 97.;
                    if grain > if neon { 0.34 } else { 0.88 } {
                        continue;
                    }
                    let x = col as f32 * step + if neon && row % 2 == 1 { 7. } else { 0. };
                    let u = x / w;
                    let light = if neon {
                        (0.66 - ((u - 0.29) * 1.15).hypot(v - 0.49)).max(0.)
                            * (0.68 + 0.32 * (17. * u + 16. * v - phase).sin())
                    } else {
                        let arc = 0.68 - 0.36 * (u * 3.1 + 0.26 + phase * 0.1).sin();
                        (-(v - arc).abs() * 12.).exp() * (0.88 - u * 0.43)
                    };
                    if light < 0.035 {
                        continue;
                    }
                    let fraction = if neon { grain / 0.34 } else { light };
                    let g = &glyphs[(fraction * (glyphs.len() - 1) as f32) as usize];
                    let c = if grain < 0.19 { b } else { a };
                    p.galley_with_override_text_color(
                        at(x, y) - g.size() * 0.5,
                        g.clone(),
                        c.gamma_multiply(
                            field::pattern_mask(u, v) * light * if neon { 0.8 } else { 0.52 },
                        ),
                    );
                }
            }
        }
        _ => {}
    }
}
