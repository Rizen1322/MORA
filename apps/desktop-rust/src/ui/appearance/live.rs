use super::config::Area;
use super::*;
use eframe::egui;
mod resize;
use resize::Grip;
pub(super) use resize::Resize;

#[derive(Clone, Copy)]
struct Grid {
    x: f32,
    step: f32,
    gap: f32,
}

#[derive(Clone)]
struct Target {
    key: String,
    bounds: Rect,
    visible: Rect,
}

#[derive(Default, Clone)]
struct Targets {
    area: Area,
    items: Vec<Target>,
    grid: Option<Grid>,
}

pub(in crate::ui) fn prepare_layout(ctx: &Context, editor: Option<&Editor>) {
    ctx.data_mut(|d| {
        let id = Id::new("live-layout");
        if let Some(editor) = editor.filter(|e| e.live) {
            d.insert_temp(
                id,
                Targets {
                    area: editor.area,
                    ..Default::default()
                },
            );
        } else {
            d.remove::<Targets>(id);
        }
    });
}

pub(in crate::ui) fn mark_grid(ui: &Ui, area: Area, x: f32, width: f32, gap: f32) {
    ui.data_mut(|d| {
        let id = Id::new("live-layout");
        if let Some(mut targets) = d.get_temp::<Targets>(id)
            && targets.area == area
        {
            targets.grid = Some(Grid {
                x,
                step: (width + gap) / 12.,
                gap,
            });
            d.insert_temp(id, targets);
        }
    });
}

pub(in crate::ui) fn mark(ui: &Ui, area: Area, key: &str, bounds: Rect) {
    let r = bounds.intersect(ui.clip_rect());
    if r.width() < 12. || r.height() < 12. {
        return;
    }
    ui.data_mut(|d| {
        let id = Id::new("live-layout");
        if let Some(mut targets) = d.get_temp::<Targets>(id)
            && targets.area == area
        {
            targets.items.push(Target {
                key: key.to_owned(),
                bounds,
                visible: r,
            });
            d.insert_temp(id, targets);
        }
    });
}

impl Editor {
    pub(super) fn live_layout(&mut self, ctx: &Context, cfg: &mut Config) {
        let c = palette(ctx);
        let before = cfg.clone();
        let Targets { items, grid, .. } = ctx
            .data(|d| d.get_temp::<Targets>(Id::new("live-layout")))
            .unwrap_or_default();
        let area = self.area;
        let pointer = ctx.pointer_latest_pos();
        let over = pointer
            .and_then(|p| items.iter().find(|t| t.visible.contains(p)))
            .map(|t| t.key.clone());
        let names = area.blocks();
        self.selected = self
            .selected
            .take()
            .filter(|s| names.iter().any(|(id, _)| id == s))
            .or_else(|| items.first().map(|t| t.key.clone()));
        let mut drop = false;
        let horizontal = grid.is_some() || area == Area::Dock && items.len() > 1;
        for Target {
            key,
            bounds,
            visible,
        } in &items
        {
            let vertical = area != Area::Dock && visible.bottom() >= bounds.bottom() - 0.5;
            let id = Id::new(("edit", area, key));
            let selected = self.selected.as_ref() == Some(key);
            let hover = over.as_ref() == Some(key);
            let color = if hover {
                c.primary
            } else if selected {
                c.accent
            } else {
                c.soft.gamma_multiply(0.65)
            };
            let target = hover && self.moving.is_some();
            egui::Area::new(id)
                .fixed_pos(visible.min)
                .order(Order::Foreground)
                .movable(false)
                .constrain(false)
                .fade_in(false)
                .show(ctx, |ui| {
                    let (r, resp) = ui.allocate_exact_size(visible.size(), Sense::click_and_drag());
                    ui.painter().rect(
                        r,
                        10,
                        if target {
                            color.gamma_multiply(0.2)
                        } else {
                            c.bg.gamma_multiply(0.07)
                        },
                        Stroke::new(if selected || hover { 2_f32 } else { 1_f32 }, color),
                        StrokeKind::Inside,
                    );
                    let name = names
                        .iter()
                        .find(|(k, _)| k == key)
                        .map_or(key.as_str(), |(_, n)| crate::i18n::label(n));
                    let w = ui
                        .painter()
                        .layout_no_wrap(name.into(), font("bold", 12.), c.text)
                        .size()
                        .x
                        + 44.;
                    let tag = rect(r.min + vec2(4., 4.), w.min(r.width() - 8.), 23.);
                    ui.painter().rect_filled(tag, 7, c.bg.gamma_multiply(0.95));
                    glyph(
                        ui,
                        tag.left_center() + vec2(13., 0.),
                        icon::DOTS_SIX_VERTICAL,
                        15.,
                        color,
                    );
                    medium(
                        ui,
                        tag.left_center() + vec2(27., 0.),
                        name,
                        12.,
                        c.primary,
                        tag.width() - 33.,
                    );
                    if selected || hover {
                        Grip::paint(ui.painter(), r, horizontal, vertical, color);
                    }
                    if resp.clicked() || resp.drag_started() {
                        self.selected = Some(key.clone());
                    }
                    if resp.drag_started_by(PointerButton::Primary)
                        && let Some(origin) = ctx.input(|i| i.pointer.press_origin())
                    {
                        let grip = Grip::at(*bounds, origin, horizontal, vertical);
                        if grip.active() {
                            self.resizing = Some(Resize {
                                key: key.clone(),
                                grip,
                                origin,
                                bounds: *bounds,
                                frame: cfg.frame(area, key),
                                grid,
                            });
                        } else {
                            self.moving = Some(key.clone());
                        }
                    }
                    if resp.drag_stopped() {
                        drop = true;
                    }
                    if resp.dragged() {
                        ctx.set_cursor_icon(CursorIcon::Grabbing);
                    } else if resp.hovered()
                        && let Some(p) = pointer
                    {
                        ctx.set_cursor_icon(Grip::at(*bounds, p, horizontal, vertical).cursor());
                    }
                });
        }
        let escape = ctx.input_mut(|i| i.consume_key(Modifiers::NONE, Key::Escape));
        if escape || !ctx.input(|i| i.focused) {
            let editing = self.resizing.take().is_some() || self.moving.take().is_some();
            if escape && !editing {
                self.live = false;
            }
        } else if let Some(drag) = &self.resizing {
            let (frame, r) = drag.preview(pointer.unwrap_or(drag.origin));
            ctx.set_cursor_icon(drag.grip.cursor());
            if ctx.input(|i| i.pointer.primary_released()) {
                if frame != drag.frame {
                    cfg.set_frame(area, &drag.key, frame);
                    ctx.request_repaint();
                }
                self.resizing = None;
            } else if !ctx.input(|i| i.pointer.primary_down()) {
                self.resizing = None;
            } else {
                let painter =
                    ctx.layer_painter(LayerId::new(Order::Tooltip, Id::new("resize-preview")));
                painter.rect(
                    r,
                    8,
                    c.accent.gamma_multiply(0.18),
                    Stroke::new(1_f32, c.accent),
                    StrokeKind::Inside,
                );
                let center = r.intersect(ctx.screen_rect()).center();
                painter.rect_filled(Rect::from_center_size(center, vec2(108., 24.)), 7, c.bg);
                painter.text(
                    center,
                    Align2::CENTER_CENTER,
                    format!("{:.0} × {:.0}", r.width(), r.height()),
                    font("bold", 12.),
                    c.primary,
                );
            }
        } else if drop || ctx.input(|i| i.pointer.primary_released()) {
            if let Some(from) = self.moving.take()
                && let Some(target) = over
                && from != target
            {
                let (order, _) = cfg.parts(area);
                if let (Some(a), Some(b)) = (
                    order.iter().position(|k| k == &from),
                    order.iter().position(|k| k == &target),
                ) {
                    let key = order.remove(a);
                    order.insert(b, key);
                    cfg.unpin_rows(area);
                }
            }
        }
        let docked = matches!(area, Area::Dock | Area::Sidebar);
        egui::Area::new(Id::new("layout-tools"))
            .order(Order::Tooltip)
            .anchor(
                if docked {
                    Align2::CENTER_TOP
                } else {
                    Align2::CENTER_BOTTOM
                },
                vec2(
                    0.,
                    if docked {
                        54.
                    } else if area == Area::Player {
                        -15.
                    } else {
                        -103.
                    },
                ),
            )
            .movable(false)
            .show(ctx, |ui| {
                Frame::NONE
                    .fill(c.bg)
                    .corner_radius(17)
                    .inner_margin(10)
                    .stroke(Stroke::new(1_f32, c.line))
                    .show(ui, |ui| {
                        ui.spacing_mut().interact_size.y = 34.;
                        ui.horizontal(|ui| {
                            ui.strong(crate::i18n::tr("Макет", "Layout"));
                            let current = self.selected.as_deref().unwrap_or("");
                            let label = names
                                .iter()
                                .find(|(key, _)| *key == current)
                                .map_or(crate::i18n::tr("Блок", "Block"), |(_, n)| crate::i18n::label(n));
                            ComboBox::from_id_salt("layout-block")
                                .width(173.)
                                .selected_text(label)
                                .show_ui(ui, |ui| {
                                    for (key, name) in names {
                                        ui.selectable_value(
                                            &mut self.selected,
                                            Some((*key).into()),
                                            crate::i18n::label(name),
                                        );
                                    }
                                });
                            if let Some(key) = self.selected.as_deref() {
                                let (order, hidden) = cfg.parts(area);
                                let hide = !hidden.iter().any(|id| id == key);
                                if ui
                                    .add_enabled(
                                        !hide || hidden.len() + 1 < order.len(),
                                        Button::new(if hide {
                                            crate::i18n::tr("Скрыть", "Hide")
                                        } else {
                                            crate::i18n::tr("Показать", "Show")
                                        }),
                                    )
                                    .clicked()
                                {
                                    if hide {
                                        hidden.push(key.to_owned());
                                    } else {
                                        hidden.retain(|id| id != key);
                                    }
                                }
                                if let Some(i) = order.iter().position(|id| id == key) {
                                    for (enabled, icon, step) in [
                                        (i > 0, icon::ARROW_UP, -1),
                                        (i + 1 < order.len(), icon::ARROW_DOWN, 1),
                                    ] {
                                        if ui
                                            .add_enabled(enabled, Button::new(icon))
                                            .on_hover_text(crate::i18n::tr("Изменить порядок", "Reorder"))
                                            .clicked()
                                        {
                                            order.swap(i, i.saturating_add_signed(step));
                                            cfg.unpin_rows(area);
                                            break;
                                        }
                                    }
                                }
                                let mut frame = cfg.frame(area, key);
                                if area != Area::Sidebar {
                                    let mut span = frame.width(area, key);
                                    let range = if area == Area::Dock { 6..=18 } else { 2..=12 };
                                    if ui
                                        .add(DragValue::new(&mut span).range(range).prefix(crate::i18n::tr("Шир. ", "W. ")))
                                        .on_hover_text(crate::i18n::tr("Ширина блока в колонках", "Block width in columns"))
                                        .changed()
                                    {
                                        frame.span = Some(span);
                                    }
                                }
                                if area != Area::Dock {
                                    let mut height = frame.height.unwrap_or_else(|| {
                                        items
                                            .iter()
                                            .find(|t| t.key == key)
                                            .map_or(48, |t| t.bounds.height() as u16)
                                    });
                                    if ui
                                        .add(
                                            DragValue::new(&mut height)
                                                .range(30..=1200)
                                                .suffix(" px"),
                                        )
                                        .on_hover_text(crate::i18n::tr("Высота блока", "Block height"))
                                        .changed()
                                    {
                                        frame.height = Some(height);
                                        frame.fixed_height = true;
                                    }
                                }
                                if ui
                                    .button(icon::ARROW_COUNTER_CLOCKWISE)
                                    .on_hover_text(crate::i18n::tr("Вернуть размер", "Reset size"))
                                    .clicked()
                                {
                                    frame = BlockFrame::default();
                                }
                                if frame != cfg.frame(area, key) {
                                    cfg.set_frame(area, key, frame);
                                }
                            }
                            if ui.button(crate::i18n::tr("Готово", "Done")).clicked() {
                                self.live = false;
                            }
                        });
                    });
            });
        self.remember(ctx, cfg, before, false);
    }
}
