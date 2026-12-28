use super::*;

pub(super) fn heading(ui: &mut Ui, name: &str) {
    let c = palette(ui.ctx());
    let r = row(ui, ui.available_width(), 19.);
    bold(ui, r.left_center(), name, 11.5, c.muted, r.width());
}

pub(super) fn choice(ui: &Ui, r: Rect, resp: &Response, selected: bool, radius: u8) {
    let c = palette(ui.ctx());
    let select = motion::toggle(ui.ctx(), resp.id.with("selected"), selected, 0.14);
    let bg = blend(c.card, c.hover, motion::hover(resp));
    let bg = blend(bg, blend(c.bg, c.accent, 0.16), select);
    ui.painter().rect(
        r,
        radius,
        bg,
        Stroke::new(1_f32, blend(c.line, c.accent, select)),
        StrokeKind::Inside,
    );
}

pub(super) fn accents(ui: &mut Ui, name: &str, color: &mut Option<String>) {
    let c = palette(ui.ctx());
    let active = color.as_deref().and_then(parse_hex);
    let items = [
        (name, 0),
        (crate::i18n::tr("Мята", "Mint"), 0x4ade9a),
        (crate::i18n::tr("Роза", "Rose"), 0xff6b8b),
        (crate::i18n::tr("Янтарь", "Amber"), 0xf59e0b),
        (crate::i18n::tr("Небо", "Sky"), 0x60a5fa),
        (crate::i18n::tr("Фиолет", "Purple"), 0xa78bfa),
        (crate::i18n::tr("Рубин", "Ruby"), 0xf87171),
        (crate::i18n::tr("Свой цвет", "Custom color"), 0),
    ];
    let w = ui.available_width();
    let mut r = row(ui, w, 34.);
    let mut x = r.left();
    for (i, (text, value)) in items.into_iter().enumerate() {
        let width = (ui
            .painter()
            .layout_no_wrap(text.into(), font("medium", 12.), c.text)
            .size()
            .x
            + 47.)
            .ceil();
        if x + width > r.right() {
            r = row(ui, w, 34.);
            x = r.left();
        }
        let pill = rect(pos2(x, r.top()), width, 34.);
        let pos = pill.left_center() + vec2(19., 0.);
        let dot = (value != 0).then(|| rgb(value));
        let custom = i == items.len() - 1;
        let resp = hit(ui, pill, ("choose-color", i), "");
        let selected = if custom {
            active.is_some_and(|v| !items.iter().any(|(_, hex)| rgb(*hex) == v))
        } else {
            dot == active
        };
        choice(ui, pill, &resp, selected, 18);
        if i == 0 {
            let paint = ui.painter();
            for j in 0..24 {
                let v = std::f32::consts::TAU / 24.;
                let point = |i: f32| pos + Vec2::angled(i * v) * 7.;
                let col = Color32::from(ecolor::Hsva::new(0.7 - j as f32 / 24., 0.6, 0.95, 1.));
                paint.add(Shape::convex_polygon(
                    vec![pos, point(j as f32), point(j as f32 + 1.1)],
                    col,
                    Stroke::NONE,
                ));
            }
        } else {
            ui.painter()
                .circle_filled(pos, 7., dot.or(active).unwrap_or(c.accent));
        }
        medium(
            ui,
            pos + vec2(14., 0.),
            text,
            12.,
            if selected { c.primary } else { c.text },
            width - 36.,
        );
        if custom {
            let id = resp.id.with("picker");
            if resp.clicked() {
                ui.memory_mut(|m| m.toggle_popup(id));
            }
            popup::popup_above_or_below_widget(
                ui,
                id,
                &resp,
                AboveOrBelow::Below,
                popup::PopupCloseBehavior::CloseOnClickOutside,
                |ui| {
                    let mut col = active.unwrap_or(c.accent);
                    if color_picker::color_picker_color32(ui, &mut col, color_picker::Alpha::Opaque)
                    {
                        *color = Some(format!("#{:02x}{:02x}{:02x}", col.r(), col.g(), col.b()));
                    }
                },
            );
        } else if resp.clicked() {
            *color = dot.map(|_| format!("#{value:06x}"));
        }
        x += width + 8.;
    }
    ui.add_space(8.);
}

pub(super) fn font_select(ui: &mut Ui, name: &str, face: &mut Typeface, inherit: &str) {
    let c = palette(ui.ctx());
    let items = [
        (Typeface::Inherit, inherit),
        (Typeface::System, crate::i18n::tr("Системный", "System")),
        (Typeface::Grotesk, crate::i18n::tr("Геометрический гротеск", "Geometric sans")),
        (Typeface::Mono, crate::i18n::tr("Моноширинный", "Monospace")),
        (Typeface::Serif, crate::i18n::tr("Антиква", "Serif")),
    ];
    let r = row(ui, ui.available_width(), 62.);
    let select = rect(r.right_center() - vec2(178., 19.), 178., 38.);
    let resp = hit(ui, select, ("typeface", name), "");
    let id = resp.id.with("popup");
    if resp.clicked() {
        ui.memory_mut(|m| m.toggle_popup(id));
    }
    let current = items
        .iter()
        .find(|(t, _)| t == face)
        .map_or(inherit, |(_, n)| *n);
    label(ui, r.left_center(), name, 14., c.primary, r.width() - 185.);
    ui.painter().rect(
        select,
        19,
        blend(c.control, c.hover, motion::hover(&resp)),
        Stroke::new(1_f32, c.line),
        StrokeKind::Inside,
    );
    medium(
        ui,
        select.left_center() + vec2(15., 0.),
        current,
        12.5,
        c.primary,
        select.width() - 48.,
    );
    glyph(
        ui,
        select.right_center() - vec2(17., 0.),
        icon::CARET_DOWN,
        12.,
        c.text,
    );
    popup::popup_above_or_below_widget(
        ui,
        id,
        &resp,
        AboveOrBelow::Below,
        popup::PopupCloseBehavior::CloseOnClick,
        |ui| {
            ui.set_min_width(186.);
            for (f, n) in items {
                ui.selectable_value(face, f, n);
            }
        },
    );
}

pub(super) fn toggle(ui: &mut Ui, name: &str, v: &mut bool) {
    let c = palette(ui.ctx());
    let r = row(ui, ui.available_width(), 39.);
    let resp = hit(ui, r, ("toggle", name), "");
    if resp.clicked() {
        *v = !*v;
    }
    ui.painter()
        .rect_filled(r, 10, blend(c.card, c.hover, motion::hover(&resp)));
    label(
        ui,
        r.left_center() + vec2(12., 0.),
        name,
        13.,
        c.primary,
        r.width() - 52.,
    );
    let p = r.right_center() - vec2(22., 0.);
    let k = motion::toggle(ui.ctx(), resp.id.with("checked"), *v, 0.14);
    ui.painter().rect(
        Rect::from_center_size(p, Vec2::splat(14.)),
        3,
        blend(c.bg, c.accent, k),
        Stroke::new(1_f32, c.muted),
        StrokeKind::Inside,
    );
    if *v {
        glyph(ui, p, icon::CHECK, 12., c.bg);
    }
}

pub(super) fn range(
    ui: &mut Ui,
    name: &str,
    hint: &str,
    value: &mut Option<u8>,
    default: u8,
    max: u8,
) {
    let c = palette(ui.ctx());
    let r = row(ui, ui.available_width(), 69.);
    let text_w = r.width() - 248.;
    let start = r.right_center() - vec2(234., 0.);
    let resp = ui
        .interact(
            rect(start - vec2(8., 16.), 144., 32.),
            ui.id().with(("range", name)),
            Sense::click_and_drag(),
        )
        .on_hover_cursor(CursorIcon::PointingHand);
    if let Some(p) = resp.interact_pointer_pos() {
        *value = Some((((p.x - start.x) / 128.).clamp(0., 1.) * max as f32).round() as u8);
    }
    let val = value.unwrap_or(default);
    let p = start + vec2(128. * val as f32 / max as f32, 0.);
    let active = motion::toggle(
        ui.ctx(),
        resp.id.with("over"),
        resp.hovered() || resp.dragged(),
        0.14,
    );
    let painter = ui.painter();
    painter.line_segment(
        [start, start + vec2(128., 0.)],
        Stroke::new(5_f32, c.tint(42)),
    );
    painter.line_segment([start, p], Stroke::new(5_f32, c.accent));
    painter.circle_filled(p, 10. + active * 3., c.accent.gamma_multiply(0.13));
    painter.circle_filled(p, 6. + active, c.primary);
    medium(
        ui,
        r.left_center() - vec2(0., 10.),
        name,
        14.,
        c.primary,
        text_w,
    );
    label(
        ui,
        r.left_center() + vec2(0., 10.),
        hint,
        12.,
        c.muted,
        text_w,
    );
    let text = if max == 100 {
        format!("{val}%")
    } else if value.is_some() {
        format!("{val} px")
    } else {
        crate::i18n::tr("По теме", "Match theme").into()
    };
    painter.text(
        r.right_center() - vec2(40., 0.),
        Align2::RIGHT_CENTER,
        text,
        FontId::proportional(12.),
        c.text,
    );
    let p = r.right_center() - vec2(15., 0.);
    let reset = hit(
        ui,
        Rect::from_center_size(p, Vec2::splat(30.)),
        ("reset", name),
        crate::i18n::tr("Сбросить", "Reset"),
    );
    glyph(
        ui,
        p,
        icon::ARROW_COUNTER_CLOCKWISE,
        15.,
        if value.is_some() {
            c.text
        } else {
            c.muted.gamma_multiply(0.45)
        },
    );
    if reset.clicked() {
        *value = None;
    }
}
