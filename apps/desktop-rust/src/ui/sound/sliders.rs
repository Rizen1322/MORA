use super::*;
use std::ops::RangeInclusive;

const BANDS: [&str; 10] = [
    "31", "62", "125", "250", "500", "1k", "2k", "4k", "8k", "16k",
];

pub(super) fn field(
    ui: &mut Ui,
    title: &str,
    text: &str,
    value: &mut f64,
    range: RangeInclusive<f64>,
    step: f64,
    reset: f64,
) -> bool {
    let c = palette(ui.ctx());
    let r = row(ui, ui.available_width(), 34.);
    label(
        ui,
        r.min + vec2(0., 10.),
        title,
        13.,
        c.primary,
        r.width() - 98.,
    );
    ui.painter().text(
        r.right_top() + vec2(0., 10.),
        Align2::RIGHT_CENTER,
        text,
        FontId::proportional(13.),
        c.primary,
    );
    let track = rect(r.min + vec2(2., 19.5), r.width(), 20.);
    slider(ui, track, title, value, range, step, reset)
}

// egui counts successive clicks across the entire window. A click on a
// neighbouring band must not complete a double-click on this slider.
fn reset_click(response: &Response) -> bool {
    if !response.clicked_by(PointerButton::Primary) {
        return false;
    }
    let Some(pos) = response.interact_pointer_pos() else {
        return false;
    };
    let ctx = &response.ctx;
    let key = Id::new("last-sound-slider-click");
    let now = ctx.input(|i| i.time);
    let options = ctx.options(|o| o.input_options.clone());
    ctx.data_mut(|d| {
        let last = d.get_temp::<(Id, Pos2, f64)>(key);
        d.insert_temp(key, (response.id, pos, now));
        last.is_some_and(|(id, point, time)| {
            id == response.id
                && now - time < options.max_double_click_delay
                && pos.distance(point) <= options.max_click_dist
        })
    })
}

fn slider(
    ui: &Ui,
    r: Rect,
    name: &str,
    value: &mut f64,
    range: RangeInclusive<f64>,
    step: f64,
    reset: f64,
) -> bool {
    let c = palette(ui.ctx());
    let vertical = r.width() < r.height();
    let (a, b) = if vertical {
        (
            r.center_bottom() - vec2(0., 7.5),
            r.center_top() + vec2(0., 7.5),
        )
    } else {
        (
            r.left_center() + vec2(7.5, 0.),
            r.right_center() - vec2(7.5, 0.),
        )
    };
    let resp = ui
        .interact(r, ui.id().with(("slider", name)), Sense::click_and_drag())
        .on_hover_cursor(CursorIcon::PointingHand)
        .on_hover_text(crate::i18n::tr("Двойной щелчок — сбросить", "Double-click to reset"));
    resp.widget_info(|| WidgetInfo::slider(ui.is_enabled(), *value, name));
    let before = *value;
    let (min, max) = (*range.start(), *range.end());
    if reset_click(&resp) {
        *value = reset;
    } else if let Some(p) = resp.interact_pointer_pos() {
        let t = (p - a).dot(b - a) / (b - a).length_sq();
        *value = (lerp(range, t as f64) / step).round() * step;
    } else if resp.has_focus() {
        ui.input_mut(|input| {
            if input.consume_key(Modifiers::NONE, Key::ArrowUp)
                || input.consume_key(Modifiers::NONE, Key::ArrowRight)
            {
                *value += step;
            }
            if input.consume_key(Modifiers::NONE, Key::ArrowDown)
                || input.consume_key(Modifiers::NONE, Key::ArrowLeft)
            {
                *value -= step;
            }
            if input.consume_key(Modifiers::NONE, Key::Home) {
                *value = min;
            }
            if input.consume_key(Modifiers::NONE, Key::End) {
                *value = max;
            }
        });
    }
    if before != *value {
        *value = ((*value * 100.).round() / 100.).clamp(min, max);
        if *value == -0. {
            *value = 0.;
        }
    }
    let fraction = ((*value - min) / (max - min)) as f32;
    let center = a + (b - a) * fraction;
    let radius = 7.5 + 0.8 * motion::hover(&resp) + 0.5 * motion::press(&resp);
    let paint = ui.painter();
    if vertical {
        let rail = r.shrink2(vec2(7., 1.));
        paint.rect(
            rail,
            4,
            c.tint(38),
            Stroke::new(1_f32, c.tint(86)),
            StrokeKind::Inside,
        );
        let mut fill = rail.shrink(1.);
        fill.set_top(center.y);
        paint.rect_filled(fill, 3, c.accent);
        paint.circle_filled(center, radius, c.accent);
    } else {
        let rail = Rect::from_center_size(r.center(), vec2(r.width(), 5.));
        paint.rect_filled(rail, 3, c.tint(40));
        paint.rect_filled(
            Rect::from_min_max(rail.min, pos2(center.x, rail.bottom())),
            3,
            c.accent,
        );
        paint.circle_filled(center, radius + 4., c.accent.gamma_multiply(0.13));
        paint.circle_filled(
            center + vec2(0., 1.),
            radius + 1.,
            Color32::from_black_alpha(38),
        );
        paint.circle_filled(center, radius, c.primary);
    }
    if resp.has_focus() && !resp.hovered() {
        paint.rect_stroke(
            r.expand(1.),
            8,
            Stroke::new(1.5_f32, c.soft),
            StrokeKind::Outside,
        );
    }
    *value != before
}

pub(super) fn bands(ui: &mut Ui, tone: &mut Tone) {
    let c = palette(ui.ctx());
    let area = row(ui, ui.available_width(), 198.);
    let fade = motion::toggle(ui.ctx(), ui.id().with("eq-enabled"), tone.enabled, 0.16);
    let mut group = ui.new_child(UiBuilder::new().max_rect(area));
    group.multiply_opacity(0.55 + 0.45 * fade);
    group.painter().rect_filled(area, 16, c.card);
    // Both native mixers apply EQ at 44.1 kHz, before device resampling.
    let stride = (area.width() - 6.) / 10.;
    for (i, hz) in BANDS.into_iter().enumerate() {
        let x = area.left() + 3. + (i as f32 + 0.5) * stride;
        let y = area.top();
        let db = &mut tone.gains[i];
        let number = Rect::from_center_size(pos2(x, y + 19.5), vec2((stride - 2.).min(40.), 18.));
        tone.enabled |= edit_gain(&mut group, number, hz, db);
        let rail = rect(pos2(x - 11., y + 35.), 22., 132.);
        tone.enabled |= slider(&group, rail, &crate::i18n::format_tr!("{hz} Гц", "{hz} Hz"), db, -12.0..=12.0, 0.5, 0.);
        group.painter().text(
            pos2(x, y + 181.),
            Align2::CENTER_CENTER,
            hz,
            FontId::proportional(10.),
            c.muted,
        );
    }
}

fn edit_gain(ui: &mut Ui, r: Rect, hz: &str, value: &mut f64) -> bool {
    let c = palette(ui.ctx());
    let id = ui.id().with(("gain-db", hz));
    let editing = ui.memory(|m| m.has_focus(id));
    let mut text = if editing {
        ui.data(|d| d.get_temp::<String>(id))
    } else {
        None
    }
    .unwrap_or_else(|| value.to_string());
    if editing {
        ui.painter().rect(
            r,
            6,
            c.control,
            Stroke::new(2_f32, c.accent),
            StrokeKind::Outside,
        );
    }
    let mut field = ui.new_child(UiBuilder::new().max_rect(r));
    field.spacing_mut().interact_size = r.size();
    let resp = field.add_sized(
        r.size(),
        TextEdit::singleline(&mut text)
            .id(id)
            .frame(false)
            .char_limit(6)
            .margin(Margin::ZERO)
            .font(FontId::proportional(10.))
            .text_color(c.text)
            .horizontal_align(Align::Center)
            .vertical_align(Align::Center),
    );
    if resp.gained_focus()
        && let Some(mut state) = TextEdit::load_state(ui.ctx(), id)
    {
        state.cursor.set_char_range(Some(text::CCursorRange::two(
            text::CCursor::new(0),
            text::CCursor::new(text.chars().count()),
        )));
        TextEdit::store_state(ui.ctx(), id, state);
    }
    let old = *value;
    if resp.changed()
        && let Ok(v) = text.trim().replace(',', ".").parse::<f64>()
        && v.is_finite()
    {
        *value = (v * 2. + 0.5).floor().clamp(-24., 24.) / 2.;
    }
    if resp.has_focus() {
        ui.data_mut(|d| d.insert_temp(id, text));
    } else if editing || resp.lost_focus() {
        ui.data_mut(|d| d.remove::<String>(id));
    }
    *value != old
}
