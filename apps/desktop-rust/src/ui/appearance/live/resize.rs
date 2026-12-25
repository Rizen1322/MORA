use super::*;

// Keep the starting geometry until release. In particular, dragging across a
// neighbour must not switch to reordering or add a new undo step every frame.
pub(in crate::ui::appearance) struct Resize {
    pub(super) key: String,
    pub(super) grip: Grip,
    pub(super) origin: Pos2,
    pub(super) bounds: Rect,
    pub(super) frame: BlockFrame,
    pub(super) grid: Option<Grid>,
}

#[derive(Clone, Copy, Default)]
pub(super) struct Grip {
    side: i8,
    bottom: bool,
}

impl Grip {
    pub(super) fn at(r: Rect, p: Pos2, horizontal: bool, vertical: bool) -> Self {
        let bottom = vertical && r.bottom() - p.y < 10.;
        let edge = if bottom { 20. } else { 10. };
        let side = if !horizontal {
            0
        } else if p.x - r.left() < edge {
            -1
        } else if r.right() - p.x < edge {
            1
        } else {
            0
        };
        Self { side, bottom }
    }

    pub(super) fn active(self) -> bool {
        self.side != 0 || self.bottom
    }

    pub(super) fn cursor(self) -> CursorIcon {
        match (self.side, self.bottom) {
            (-1, true) => CursorIcon::ResizeNeSw,
            (1, true) => CursorIcon::ResizeNwSe,
            (0, true) => CursorIcon::ResizeVertical,
            (0, false) => CursorIcon::Grab,
            _ => CursorIcon::ResizeHorizontal,
        }
    }

    pub(super) fn paint(
        painter: &Painter,
        r: Rect,
        horizontal: bool,
        vertical: bool,
        ink: Color32,
    ) {
        let handle = |p, size| painter.rect_filled(Rect::from_center_size(p, size), 3, ink);
        if horizontal {
            let size = vec2(4., r.height().min(42.) * 0.46);
            handle(r.left_center() + vec2(3., 0.), size);
            handle(r.right_center() - vec2(3., 0.), size);
        }
        if vertical {
            handle(
                r.center_bottom() - vec2(0., 3.),
                vec2(r.width().min(56.) * 0.46, 4.),
            );
            if horizontal {
                for (p, x) in [(r.left_bottom(), 1.), (r.right_bottom(), -1.)] {
                    painter.line_segment(
                        [p + vec2(4. * x, -12.), p + vec2(12. * x, -4.)],
                        Stroke::new(2_f32, ink),
                    );
                }
            }
        }
    }
}

impl Resize {
    pub(super) fn preview(&self, pos: Pos2) -> (BlockFrame, Rect) {
        let delta = pos - self.origin;
        let mut frame = self.frame;
        let mut r = self.bounds;
        let width = r.width() + delta.x * self.grip.side as f32;
        if self.grip.side != 0 && delta.x.abs() >= 4. {
            if let Some(g) = self.grid {
                let col = (((r.left() - g.x) / g.step).round() as i32 + 1).clamp(1, 11);
                let current = (((r.width() + g.gap) / g.step).round() as i32).clamp(2, 13 - col);
                let end = col + current;
                let left = self.grip.side < 0;
                let span = (((width + g.gap) / g.step).round() as i32)
                    .clamp(2, if left { end - 1 } else { 13 - col });
                if span != current {
                    let start = if left { end - span } else { col };
                    frame.span = Some(span as u8);
                    frame.column = Some(start as u8);
                    r.min.x = g.x + (start - 1) as f32 * g.step;
                    r.max.x = r.min.x + span as f32 * g.step - g.gap;
                }
            } else {
                let old = frame.span.unwrap_or(12) as f32;
                let span = (old * width / r.width()).round().clamp(6., 18.);
                if span != old {
                    frame.span = Some(span as u8);
                    let width = r.width() * span / old;
                    if self.grip.side < 0 {
                        r.min.x = r.right() - width;
                    } else {
                        r.set_width(width);
                    }
                }
            }
        }
        if self.grip.bottom && delta.y.abs() >= 4. {
            let h = (((r.height() + delta.y) / 8.).round() * 8.).clamp(32., 1200.);
            frame.height = Some(h as u16);
            frame.fixed_height = true;
            r.set_height(h);
        }
        (frame, r)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn drag(p: Pos2) -> Resize {
        let bounds = rect(pos2(300., 200.), 592., 64.);
        Resize {
            key: "meta".into(),
            origin: p,
            grip: Grip::at(bounds, p, true, true),
            bounds,
            frame: BlockFrame::default(),
            grid: Some(Grid {
                x: 100.,
                gap: 8.,
                step: 100.,
            }),
        }
    }

    #[test]
    fn left_corner_keeps_the_right_edge_and_snaps_height() {
        let d = drag(pos2(302., 262.));
        let (f, r) = d.preview(d.origin + vec2(-120., 21.));
        assert_eq!((f.span, f.column, f.height), (Some(7), Some(2), Some(88)));
        assert!(f.fixed_height);
        assert_eq!(r.right(), d.bounds.right());
        let (f, _) = d.preview(d.origin - vec2(2000., 2000.));
        assert_eq!((f.span, f.column, f.height), (Some(8), Some(1), Some(32)));
    }

    #[test]
    fn right_edge_changes_width_only_and_respects_the_grid() {
        let d = drag(pos2(890., 224.));
        let (f, r) = d.preview(d.origin + vec2(180., 54.));
        assert_eq!((f.span, f.column, f.height), (Some(8), Some(3), None));
        assert_eq!(r.left(), d.bounds.left());
        assert_eq!(d.preview(d.origin + vec2(2000., 0.)).0.span, Some(10));
        assert_eq!(d.preview(d.origin - vec2(2000., 0.)).0.span, Some(2));
        assert_eq!(d.preview(d.origin + vec2(28., 2.)).0, d.frame);
    }

    #[test]
    fn dock_and_sidebar_only_expose_supported_axes() {
        let mut d = drag(pos2(890., 262.));
        d.grid = None;
        d.grip = Grip::at(d.bounds, d.origin, true, false);
        let (f, _) = d.preview(d.origin + vec2(450., 22.));
        assert_eq!((f.span, f.height), (Some(18), None));
        d.grip = Grip::at(d.bounds, d.origin, false, true);
        let (f, _) = d.preview(d.origin + vec2(450., 22.));
        assert_eq!((f.span, f.height), (None, Some(88)));
    }

    #[test]
    fn dragging_the_live_border_commits_exactly_one_undo_step() {
        let ctx = Context::default();
        install_theme(&ctx);
        let mut editor = Editor {
            area: Area::Player,
            live: true,
            ..Default::default()
        };
        let mut cfg = Config::default();
        cfg.normalize();
        let mut frame = |events: Vec<Event>| {
            let _ = ctx.run(
                RawInput {
                    screen_rect: Some(rect(Pos2::ZERO, 1400., 780.)),
                    events,
                    ..Default::default()
                },
                |ctx| {
                    prepare_layout(ctx, Some(&editor));
                    CentralPanel::default().show(ctx, |ui| {
                        mark_grid(ui, Area::Player, 100., 1192., 8.);
                        mark(ui, Area::Player, "meta", rect(pos2(100., 200.), 1192., 64.));
                    });
                    editor.live_layout(ctx, &mut cfg);
                },
            );
            (editor.undo.len(), cfg.frame(Area::Player, "meta"))
        };
        let click = |pos, pressed| Event::PointerButton {
            pos,
            button: PointerButton::Primary,
            pressed,
            modifiers: Modifiers::NONE,
        };
        let from = pos2(1289., 231.);
        let to = pos2(990., 240.);
        frame(vec![]);
        frame(vec![Event::PointerMoved(from)]);
        frame(vec![click(from, true)]);
        assert_eq!(
            frame(vec![Event::PointerMoved(to)]),
            (0, BlockFrame::default())
        );
        let (count, f) = frame(vec![click(to, false)]);
        assert_eq!((count, f.span, f.height), (1, Some(9), None));
    }
}
