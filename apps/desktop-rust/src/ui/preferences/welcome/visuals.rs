use super::*;
use ab_glyph::{Font, FontRef, ScaleFont};
use std::sync::OnceLock;

// Sample the bundled typeface once. The guide animates the points, so the
// wordmark keeps its shape without a texture, video or browser surface.
fn dots() -> &'static [Pos2] {
    static DOTS: OnceLock<Vec<Pos2>> = OnceLock::new();
    DOTS.get_or_init(|| {
        let face =
            FontRef::try_from_slice(include_bytes!("../../../../assets/fonts/Unbounded-700.ttf"))
                .unwrap();
        let scaled = face.as_scaled(112.);
        let mut points = vec![];
        let mut offset = 0.;
        for c in "MORA".chars() {
            let g = scaled.scaled_glyph(c);
            let advance = scaled.h_advance(g.id) - 5.;
            if let Some(mask) = scaled.outline_glyph(g) {
                let top = mask.px_bounds().min;
                mask.draw(|x, y, coverage| {
                    if x % 5 == 0 && y % 5 == 0 && coverage > 0.38 {
                        points.push(pos2(offset + top.x + x as f32, top.y + y as f32));
                    }
                });
            }
            offset += advance;
        }
        let bounds = Rect::from_points(&points);
        for p in &mut points {
            *p = ((*p - bounds.min) / bounds.size()).to_pos2();
        }
        points
    })
}

pub(super) fn intro(ui: &mut Ui, w: f32) {
    let now = clock(ui);
    let screen = ui.ctx().screen_rect();
    let height = (screen.width() * 0.13).min(174.);
    let r = row(ui, w, height);
    let span = w * 0.79;
    let p = r.center() - vec2(span * 0.53, span * 0.082);
    for dot in dots() {
        let drift = (dot.x * 9. + now).sin();
        let wave = (dot.y * 5. + dot.x * 6. + now * 1.3).sin();
        let at = p + vec2(
            dot.x * span + wave * 5. + drift * (dot.y - 0.5) * 16.,
            dot.y * span * 0.166 + drift * 4. + wave * (dot.x - 0.5) * 12.,
        );
        ui.painter().rect_filled(
            Rect::from_center_size(at, Vec2::splat(2.2)),
            0,
            wash((200. + 40. * wave) as u8),
        );
    }
    ui.add_space(5.);
}

fn clock(ui: &Ui) -> f32 {
    if motion::reduced(ui.ctx()) {
        return 0.;
    }
    ui.ctx().request_repaint_after(Duration::from_millis(32));
    ui.input(|i| i.time as f32)
}

pub(super) fn backdrop(ui: &Ui, r: Rect, opening: bool) {
    let t = clock(ui);
    let mut mesh = Mesh::default();
    for y in 0..=16 {
        for x in 0..=26 {
            let p = vec2(x as f32 / 26., y as f32 / 16.);
            let wave = (p.x * 16. + p.y * 6. - t * 0.4).sin();
            let shade = (9. + (p.x * p.x) * (5. + 7. * p.y + wave * 1.5)) as u8;
            mesh.colored_vertex(r.min + p * r.size(), Color32::from_gray(shade));
            if x * y > 0 {
                let i = y * 27 + x;
                mesh.add_triangle(i - 28, i - 27, i);
                mesh.add_triangle(i, i - 1, i - 28);
            }
        }
    }
    ui.painter().add(Shape::mesh(mesh));
    if !opening {
        return;
    }
    let w = (r.width() * 0.86).min(1088.) * 0.51;
    let body = rect(
        pos2(
            r.center().x - 10.,
            r.center().y - (r.height() * 0.285).min(266.),
        ),
        w,
        (r.height() * 0.57).min(532.),
    );
    let painter = ui.painter().with_clip_rect(ui.clip_rect().intersect(body));
    let size = (w * 0.31).clamp(124., 154.);
    let stride = size + 13.;
    for i in -2..=2 {
        let shift = (t * (14. + 2. * i as f32)).rem_euclid(stride);
        for j in -3..=3 {
            let d = vec2(i as f32 * stride, j as f32 * stride + shift);
            let tilt = emath::Rot2::from_angle(-0.15);
            let p = body.center() + tilt * d;
            let alpha = (1. - (p - body.center()).length() / w).clamp(0., 1.);
            let point = |u: f32, v: f32| p + tilt * vec2((u - 0.5) * size, (v - 0.5) * size);
            painter.add(Shape::convex_polygon(
                vec![point(0., 0.), point(1., 0.), point(1., 1.), point(0., 1.)],
                wash((5. * alpha) as u8),
                Stroke::NONE,
            ));
            for k in 0..7 {
                let b = 0.25 + k as f32 * 0.25;
                painter.line_segment(
                    [
                        point((b - 1.).max(0.), b.min(1.)),
                        point(b.min(1.), (b - 1.).max(0.)),
                    ],
                    Stroke::new(3_f32, wash((13. * alpha) as u8)),
                );
            }
        }
    }
}

pub(super) fn record(ui: &Ui, p: Pos2, size: f32, i: usize, selected: bool, hover: f32) {
    let angle = [-0.16, -0.05, 0.055, 0.16][i % 4] * (1. - hover);
    let center = p + vec2(
        size * 0.5,
        size * 0.5 + [7., -1., -1., 7.][i % 4] - 7. * hover,
    );
    let tilt = emath::Rot2::from_angle(angle);
    let at = |x, y| center + tilt * vec2(x, y) * size;
    let painter = ui.painter();
    painter.add(Shape::convex_polygon(
        vec![at(-0.5, -0.5), at(0.5, -0.5), at(0.5, 0.5), at(-0.5, 0.5)],
        rgb(0x1d1d1d),
        Stroke::new(
            1_f32,
            if selected {
                Color32::WHITE
            } else {
                rgb(0x646464)
            },
        ),
    ));
    painter.circle_filled(center, size * 0.37, rgb(0x111111));
    for n in 0..=5 {
        painter.circle_stroke(
            center,
            size * (0.37 - n as f32 * 0.044),
            Stroke::new(0.75_f32, wash(if n == 0 { 86 } else { 36 })),
        );
    }
    painter.circle_filled(center, size * 0.116, rgb(0xc3c3c3));
    painter.text(
        at(0., -0.02),
        Align2::CENTER_CENTER,
        "MORA",
        font("display", size * 0.041),
        Color32::BLACK,
    );
    painter.circle_filled(at(0., 0.035), 1., Color32::BLACK);
    let heart = at(0.355, 0.355);
    painter.circle_filled(
        heart,
        12.,
        if selected {
            Color32::WHITE
        } else {
            rgb(0x101010)
        },
    );
    painter.circle_stroke(heart, 12., Stroke::new(1_f32, wash(44)));
    symbol(
        ui,
        heart,
        icon::HEART,
        14.,
        if selected {
            Color32::BLACK
        } else {
            Color32::WHITE
        },
        selected,
    );
}

pub(super) fn themes(ui: &mut Ui, current: &mut Mode) {
    let w = ui.available_width().min(704.);
    let size = (w - 36.) / 4.;
    let r = row(ui, w, 141.);
    for (i, (mode, name, bg, ink)) in [
        (Mode::Dark, "Тёмная", 0x202020, 0x444444),
        (Mode::Amoled, "AMOLED", 0x000000, 0x111111),
        (Mode::Dynamic, "По обложке", 0x323232, 0x555555),
        (Mode::Light, "Светлая", 0xededed, 0xcacaca),
    ]
    .into_iter()
    .enumerate()
    {
        let card = rect(r.min + vec2(i as f32 * (size + 12.), 0.), size, r.height());
        let res = hit(ui, card, ("guide-theme", i), name);
        if res.clicked() {
            *current = mode;
        }
        let active = *current == mode;
        let card = card.translate(-vec2(0., motion::hover(&res) * 2.));
        let p = ui.painter();
        p.rect(
            card,
            9,
            rgb(0x181818),
            if active {
                Stroke::new(2_f32, rgb(0xededed))
            } else {
                Stroke::new(1_f32, wash(66))
            },
            StrokeKind::Inside,
        );
        let sample = rect(card.min + vec2(8., 8.), size - 16., 92.);
        p.rect(
            sample,
            4,
            rgb(bg),
            Stroke::new(1_f32, wash(48)),
            StrokeKind::Inside,
        );
        let main = sample.shrink(7.);
        let sidebar = main.width() * 0.29;
        p.rect_filled(rect(main.min, sidebar, 60.), 2, rgb(ink));
        p.rect_filled(
            rect(
                main.min + vec2(sidebar + 4., 0.),
                main.width() - sidebar - 4.,
                60.,
            ),
            2,
            rgb(ink),
        );
        p.rect_filled(
            rect(main.min + vec2(0., 64.), main.width(), 14.),
            2,
            rgb(ink),
        );
        if mode == Mode::Dynamic {
            let mut mesh = Mesh::default();
            for corner in [
                sample.left_top(),
                sample.right_top(),
                sample.right_bottom(),
                sample.left_bottom(),
            ] {
                mesh.colored_vertex(corner, wash(if corner == sample.min { 58 } else { 0 }));
            }
            mesh.add_triangle(0, 1, 2);
            mesh.add_triangle(2, 3, 0);
            p.add(Shape::mesh(mesh));
        }
        bold(
            ui,
            card.min + vec2(11., 118.),
            name,
            13.2,
            rgb(0xf4f4f4),
            size - 22.,
        );
    }
}

pub(super) fn diagram(ui: &Ui, p: Pos2, w: f32, mode: usize) {
    let line = Stroke::new(1_f32, wash(54));
    let offset = motion::slide(
        ui.ctx(),
        ui.id().with("overlap"),
        [0.29, 0.16, 0.][mode],
        0.3,
    );
    let len = w * (1. + offset) * 0.45;
    let levels = [
        7, 17, 12, 26, 19, 34, 24, 40, 31, 16, 29, 22, 38, 29, 44, 34, 25, 30, 16, 25, 18, 12, 17,
        8,
    ];
    let painter = ui.painter();
    painter.hline(p.x..=p.x + w, p.y - 108., line);
    painter.hline(p.x + w * 0.05..=p.x + w * 0.95, p.y, line);
    for f in [0.25, 0.5, 0.75] {
        painter.vline(p.x + w * (0.05 + 0.9 * f), p.y - 64. ..=p.y + 64., line);
    }
    for i in 0..2 {
        let c = if i == 0 { wash(150) } else { wash(171) };
        let caption = if i == 0 {
            "Текущий трек"
        } else {
            "Следующий трек"
        };
        painter.text(
            p + vec2(i as f32 * w, -82.),
            if i == 0 {
                Align2::LEFT_CENTER
            } else {
                Align2::RIGHT_CENTER
            },
            caption,
            font("bold", 13.),
            rgb(0xbcbcbc),
        );
        for (j, h) in levels.iter().enumerate() {
            let x = p.x
                + w * 0.05
                + i as f32 * (w * 0.9 - len)
                + (j as f32 + 0.5) * len / levels.len() as f32;
            painter.vline(
                x,
                p.y - *h as f32..=p.y + *h as f32,
                Stroke::new(w / 112., c),
            );
        }
    }
    let text = [
        "MORA подбирает DJ-приём и точку перехода по ритму и структуре треков.",
        "Один трек затихает, пока другой набирает громкость. Темп не меняется.",
        "Следующий трек начинается после текущего.",
    ][mode];
    let hint = wrapped(ui, text, FontId::proportional(14.), rgb(0xf4f4f4), w, 20.);
    painter.hline(p.x..=p.x + w, p.y + 84. + hint.size().y, line);
    painter.galley(p + vec2(0., 70.), hint, Color32::WHITE);
}
