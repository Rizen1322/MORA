use super::*;

pub(super) fn configure(ctx: &Context, reduced: bool) {
    let pass = ctx.cumulative_pass_nr();
    ctx.data_mut(|d| {
        d.insert_temp(Id::new("reduced-motion"), reduced);
        // Scrolling through a library must not retain an animation per track.
        d.get_temp_mut_or_default::<IdMap<Transition>>(Id::new("transitions"))
            .retain(|_, t| t.last + 1 >= pass);
    });
}

pub(super) fn reduced(ctx: &Context) -> bool {
    ctx.data(|d| d.get_temp(Id::new("reduced-motion")).unwrap_or(false))
}

// MORA's --ease and --spring are CSS cubic-beziers. Solve the x coordinate
// for time before evaluating y. The spring intentionally overshoots.
fn bezier(time: f32, x1: f32, y1: f32, x2: f32, y2: f32) -> f32 {
    if time <= 0. || time >= 1. {
        return time.clamp(0., 1.);
    }
    let curve = |t: f32, a: f32, b: f32| {
        let u = 1. - t;
        t * (3. * u * (u * a + t * b) + t * t)
    };
    let (mut lo, mut hi) = (0., 1.);
    for _ in 0..12 {
        let t = (lo + hi) * 0.5;
        if curve(t, x1, x2) < time {
            lo = t;
        } else {
            hi = t;
        }
    }
    curve((lo + hi) * 0.5, y1, y2)
}

fn ease(time: f32) -> f32 {
    bezier(time, 0.2, 0.8, 0.2, 1.)
}

fn spring(time: f32) -> f32 {
    bezier(time, 0.34, 1.4, 0.64, 1.)
}

#[derive(Clone, Copy)]
struct Transition {
    from: f32,
    to: f32,
    start: f64,
    last: u64,
}

fn tween(ctx: &Context, id: Id, to: f32, duration: f32, curve: fn(f32) -> f32) -> f32 {
    let now = ctx.input(|i| i.time);
    let pass = ctx.cumulative_pass_nr();
    let (value, running) = ctx.data_mut(|data| {
        let snap = data.get_temp(Id::new("reduced-motion")).unwrap_or(false) || duration <= 0.;
        let t = data
            .get_temp_mut_or_default::<IdMap<Transition>>(Id::new("transitions"))
            .entry(id)
            .or_insert(Transition {
                from: to,
                to,
                start: now,
                last: pass,
            });
        t.last = pass;
        if snap {
            t.from = to;
            t.to = to;
            return (to, false);
        }
        let elapsed = (now - t.start) as f32 / duration;
        let current = if t.from == t.to || elapsed >= 1. {
            t.to
        } else {
            lerp(t.from..=t.to, curve(elapsed))
        };
        if t.to != to {
            *t = Transition {
                from: current,
                to,
                start: now,
                last: pass,
            };
        }
        (current, t.from != to && (now - t.start) < duration as f64)
    });
    if running {
        ctx.request_repaint();
    }
    value
}

pub(super) fn slide(ctx: &Context, id: Id, target: f32, duration: f32) -> f32 {
    tween(ctx, id, target, duration, ease)
}

pub(super) fn toggle(ctx: &Context, id: Id, active: bool, duration: f32) -> f32 {
    slide(ctx, id, u8::from(active) as f32, duration)
}

pub(super) fn bounce(ctx: &Context, id: Id, active: bool, duration: f32) -> f32 {
    tween(ctx, id, u8::from(active) as f32, duration, spring)
}

pub(super) fn hover(resp: &Response) -> f32 {
    toggle(&resp.ctx, resp.id.with("hover"), resp.hovered(), 0.16)
}

pub(super) fn press(resp: &Response) -> f32 {
    bounce(
        &resp.ctx,
        resp.id.with("press"),
        resp.is_pointer_button_down_on(),
        0.16,
    )
}

pub(super) fn arrive(ctx: &Context, id: Id, delay: f32, duration: f32) -> f32 {
    let now = ctx.input(|i| i.time);
    let pass = ctx.cumulative_pass_nr();
    let snap = reduced(ctx);
    let start = ctx.data_mut(|data| {
        let (last, start) = data.get_temp_mut_or_insert_with(id, || (pass, now));
        if pass > *last + 1 {
            *start = now;
        }
        if snap {
            *start = f64::NEG_INFINITY;
        }
        *last = pass;
        *start
    });
    let progress = ((now - start) as f32 - delay) / duration;
    if progress < 1. {
        ctx.request_repaint();
    }
    ease(progress)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(ctx: &Context, now: f64, mut draw: impl FnMut()) {
        let _ = ctx.run(
            RawInput {
                time: Some(now),
                ..Default::default()
            },
            |_| draw(),
        );
    }

    #[test]
    fn css_easing_settles_and_spring_overshoots() {
        for curve in [ease, spring] {
            assert_eq!(curve(-1.), 0.);
            assert_eq!(curve(1.), 1.);
        }
        assert!(ease(0.5) > 0.9);
        assert!(spring(0.65) > 1.);
    }

    #[test]
    fn interrupted_hover_reverses_without_jumping() {
        let ctx = Context::default();
        let id = Id::new("item");
        frame(&ctx, 0., || assert_eq!(toggle(&ctx, id, false, 0.2), 0.));
        frame(&ctx, 1., || assert_eq!(toggle(&ctx, id, true, 0.2), 0.));
        frame(&ctx, 1.05, || {
            let at = toggle(&ctx, id, true, 0.2);
            assert!(at > 0. && at < 1.);
            assert_eq!(toggle(&ctx, id, false, 0.2), at);
        });
        frame(&ctx, 1.3, || assert_eq!(toggle(&ctx, id, false, 0.2), 0.));
    }

    #[test]
    fn scroll_drops_offscreen_transitions() {
        let ctx = Context::default();
        for row in 0..100 {
            frame(&ctx, row as f64, || {
                configure(&ctx, false);
                toggle(&ctx, Id::new(row), true, 0.1);
            });
        }
        let count = ctx.data(|d| {
            d.get_temp::<IdMap<Transition>>(Id::new("transitions"))
                .unwrap()
                .len()
        });
        assert_eq!(count, 2);
    }

    #[test]
    fn entry_replays_after_unmount_and_reduced_motion_skips_delays() {
        let ctx = Context::default();
        let id = Id::new("hero");
        frame(&ctx, 0., || assert_eq!(arrive(&ctx, id, 0.06, 0.52), 0.));
        frame(&ctx, 0.05, || assert_eq!(arrive(&ctx, id, 0.06, 0.52), 0.));
        frame(&ctx, 0.7, || assert_eq!(arrive(&ctx, id, 0.06, 0.52), 1.));
        frame(&ctx, 1., || {});
        frame(&ctx, 2., || assert_eq!(arrive(&ctx, id, 0., 0.52), 0.));
        frame(&ctx, 2.1, || {
            configure(&ctx, true);
            assert_eq!(arrive(&ctx, id, 0.06, 0.52), 1.);
            let knob = id.with("knob");
            assert_eq!(bounce(&ctx, knob, false, 0.24), 0.);
            assert_eq!(bounce(&ctx, knob, true, 0.24), 1.);
        });
    }
}
