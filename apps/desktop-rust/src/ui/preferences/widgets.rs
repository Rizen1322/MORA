use super::*;
use std::sync::Arc;

pub(super) fn group(ui: &mut Ui, title: &str, body: impl FnOnce(&mut Ui)) {
    let c = palette(ui.ctx());
    let r = row(ui, ui.available_width(), 27.);
    bold(ui, r.min + vec2(2., 9.), title, 13., c.text, r.width() - 4.);
    Frame::NONE
        .fill(c.card)
        .corner_radius(c.radius.unwrap_or(20))
        .stroke(Stroke::new(1_f32, c.line))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            body(ui);
        });
    ui.add_space(28.);
}

pub(in crate::ui) fn wrapped(
    ui: &Ui,
    text: &str,
    face: FontId,
    color: Color32,
    width: f32,
    line_height: f32,
) -> Arc<Galley> {
    let mut job = text::LayoutJob::simple(text.into(), face, color, width.max(1.));
    job.sections[0].format.line_height = Some(line_height);
    ui.painter().layout_job(job)
}

pub(super) fn divider(ui: &Ui) {
    if ui.min_rect().height() > 0. {
        let p = ui.next_widget_position();
        ui.painter().hline(
            p.x + 16. ..=p.x + ui.available_width(),
            p.y,
            Stroke::new(1_f32, palette(ui.ctx()).line),
        );
    }
}

// Rows with wide controls stack underneath their captions on smaller panels.
pub(super) fn setting(ui: &mut Ui, title: &str, desc: &str, control: f32) -> Rect {
    control_rect(ui, title, desc, vec2(control, 38.))
}

pub(super) fn control_rect(ui: &mut Ui, title: &str, desc: &str, size: Vec2) -> Rect {
    let control = size.x;
    let c = palette(ui.ctx());
    divider(ui);
    let w = ui.available_width();
    let stacked = control > 0. && (w < 560. && control >= 200. || w - control < 205.);
    let available = w - 30.;
    let copy = if stacked || control == 0. {
        available
    } else {
        available - control - 15.
    };
    let name = wrapped(ui, title, font("medium", 15.), c.primary, copy, 20.);
    let hint = (!desc.is_empty()).then(|| {
        wrapped(
            ui,
            desc,
            FontId::proportional(12.8),
            c.text,
            copy.min(518.),
            19.5,
        )
    });
    let text_h = name.size().y + hint.as_ref().map_or(0., |h| 3. + h.size().y);
    let h = if stacked {
        text_h + size.y + 8.
    } else if control > 0. {
        text_h.max(32.)
    } else {
        text_h
    };
    let r = row(ui, w, h + 29.);
    let top = r.top() + 14.;
    let p = pos2(
        r.left() + 15.,
        top + if stacked { 0. } else { (h - text_h) / 2. },
    );
    ui.painter().galley(p, name, c.primary);
    if let Some(hint) = hint {
        let at = p + vec2(0., text_h - hint.size().y);
        ui.painter().galley(at, hint, c.text);
    }
    if stacked {
        rect(pos2(p.x, top + text_h + 8.), available, size.y)
    } else {
        rect(
            pos2(r.right() - 15. - control, r.center().y - size.y / 2.),
            control,
            size.y,
        )
    }
}

pub(super) fn action(ui: &mut Ui, title: &str, desc: &str, caption: &str, enabled: bool) -> bool {
    let w = ui
        .painter()
        .layout_no_wrap(caption.into(), font("bold", 13.), Color32::WHITE)
        .size()
        .x
        + 32.;
    let area = setting(ui, title, desc, w);
    let target = rect(area.min + vec2(0., 2.), w.min(area.width()), 34.);
    solid_button(ui, target, title, "", caption, false, enabled)
}

pub(super) fn toggle(
    ui: &mut Ui,
    title: &str,
    desc: &str,
    value: &mut bool,
    enabled: bool,
) -> bool {
    let area = setting(ui, title, desc, 46.);
    switch_at(ui, area, title, value, enabled)
}

pub(in crate::ui) fn switch_at(
    ui: &Ui,
    r: Rect,
    name: &str,
    value: &mut bool,
    enabled: bool,
) -> bool {
    let c = palette(ui.ctx());
    let id = ui.id().with(("option", name));
    let mut changed = false;
    let mut hover = 0.;
    let mut pressed = 0.;
    let track = Rect::from_center_size(r.center(), vec2(46., 28.));
    if enabled {
        let response = ui
            .interact(r, id, Sense::click())
            .on_hover_cursor(CursorIcon::PointingHand);
        response.widget_info(|| WidgetInfo::selected(WidgetType::Checkbox, true, *value, name));
        changed = response.clicked();
        if changed {
            *value = !*value;
        }
        hover = motion::hover(&response);
        pressed = motion::press(&response);
        if response.has_focus() && !response.hovered() {
            ui.painter().rect_stroke(
                track.expand(3.),
                17,
                Stroke::new(2_f32, c.soft),
                StrokeKind::Inside,
            );
        }
    }
    let v = motion::toggle(ui.ctx(), id.with("fill"), *value, 0.18);
    let position = motion::bounce(ui.ctx(), id.with("thumb"), *value, 0.24);
    let alpha = if enabled { 1. } else { 0.4 };
    let bg = blend(blend(c.hover, c.muted, hover * 0.2), c.accent, v);
    ui.painter()
        .rect_filled(track, 14, bg.gamma_multiply(alpha));
    let center = r.center() + vec2(18. * position - 9., 0.);
    ui.painter()
        .circle_filled(center + vec2(0., 1.5), 10., Color32::from_black_alpha(48));
    ui.painter().circle_filled(
        center,
        10. - 0.8 * pressed,
        blend(c.text, c.on_accent, v).gamma_multiply(alpha),
    );
    changed
}

pub(super) fn choice<T: Copy + PartialEq>(
    ui: &mut Ui,
    title: &str,
    desc: &str,
    selected: T,
    items: &[(T, &str)],
    enabled: bool,
) -> Option<T> {
    let c = palette(ui.ctx());
    let width = items
        .iter()
        .map(|(_, label)| {
            ui.painter()
                .layout_no_wrap((*label).into(), font("medium", 13.), c.primary)
                .size()
                .x
        })
        .fold(0., f32::max)
        + 37.;
    let width = width.clamp(210., 305.);
    let area = setting(ui, title, desc, width);
    let r = rect(area.min, width.min(area.width()), 38.);
    select_at(ui, r, title, selected, items, enabled)
}

pub(in crate::ui) fn select_at<T: Copy + PartialEq>(
    ui: &mut Ui,
    r: Rect,
    title: &str,
    selected: T,
    items: &[(T, &str)],
    enabled: bool,
) -> Option<T> {
    let c = palette(ui.ctx());
    let text = items
        .iter()
        .find(|(value, _)| *value == selected)
        .map_or(crate::i18n::tr("Свой вариант", "Custom"), |(_, s)| *s);
    let button = enabled.then(|| hit(ui, r, ("choice", title), text));
    let hover = button.as_ref().map_or(0., motion::hover);
    let bg = blend(c.control, c.hover, hover);
    let fg = if enabled { c.text } else { c.muted };
    ui.painter()
        .rect(r, 19, bg, Stroke::new(1_f32, c.line), StrokeKind::Inside);
    medium(
        ui,
        r.left_center() + vec2(14., 0.),
        text,
        13.,
        fg,
        r.width() - 34.,
    );
    let tip = r.right_center() - vec2(18., 0.);
    ui.painter().add(Shape::convex_polygon(
        vec![
            tip + vec2(-4., -3.),
            tip + vec2(4., -3.),
            tip + vec2(0., 4.),
        ],
        fg,
        Stroke::NONE,
    ));
    let button = button?;
    let id = button.id.with("menu");
    if button.clicked() {
        ui.memory_mut(|m| m.toggle_popup(id));
    }
    let mut result = None;
    popup::popup_above_or_below_widget(
        ui,
        id,
        &button,
        AboveOrBelow::Below,
        popup::PopupCloseBehavior::CloseOnClick,
        |ui| {
            ui.set_min_width(r.width() - 14.);
            ui.spacing_mut().item_spacing.y = 4.;
            ScrollArea::vertical()
                .id_salt(id)
                .max_height(280.)
                .show(ui, |ui| {
                    for &(value, label) in items {
                        if ui.selectable_label(value == selected, label).clicked()
                            && value != selected
                        {
                            result = Some(value)
                        }
                    }
                });
        },
    );
    result
}

pub(in crate::ui) fn entry(
    ui: &mut Ui,
    title: &str,
    hint: &str,
    value: &mut String,
    enabled: bool,
    secret: bool,
) -> Response {
    let c = palette(ui.ctx());
    let r = row(ui, ui.available_width(), 44.);
    let id = ui.id().with(("setting-field", title));
    let focus = ui.memory(|m| m.has_focus(id));
    let border = if focus { c.accent } else { c.tint(40) };
    ui.painter().rect(
        r,
        12,
        c.card,
        Stroke::new(1_f32, border),
        StrokeKind::Inside,
    );
    let mut input = ui.new_child(UiBuilder::new().max_rect(r));
    if !enabled {
        input.disable();
    }
    input.add_sized(
        r.size(),
        TextEdit::singleline(value)
            .id(id)
            .password(secret)
            .font(FontId::proportional(14.))
            .frame(false)
            .vertical_align(Align::Center)
            .margin(Margin::symmetric(14, 8))
            .text_color(c.primary)
            .hint_text(RichText::new(hint).color(c.muted)),
    )
}

pub(in crate::ui) fn button(ui: &mut Ui, title: &str, primary: bool, enabled: bool) -> bool {
    let width = ui
        .painter()
        .layout_no_wrap(title.into(), font("bold", 13.), Color32::WHITE)
        .size()
        .x
        + 32.;
    let r = row(ui, width, 34.);
    solid_button(ui, r, title, "", title, primary, enabled)
}

pub(super) fn note(ui: &mut Ui, text: &str, color: Color32) {
    let text = wrapped(
        ui,
        text,
        FontId::proportional(12.),
        color,
        ui.available_width(),
        18.,
    );
    let r = row(ui, ui.available_width(), text.size().y);
    ui.painter().galley(r.min, text, color);
}
