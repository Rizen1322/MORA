use super::*;

fn has_ascii_ci(haystack: &str, needle: &[u8]) -> bool {
    haystack
        .as_bytes()
        .windows(needle.len())
        .any(|w| w.eq_ignore_ascii_case(needle))
}

// Keep unstructured credits consistent with lib/artists.ts. A catalogue's
// explicit credits take precedence, since an artist's name can contain commas.
pub(super) fn artist_names(value: &str) -> Vec<&str> {
    if !value.bytes().any(|b| b == b',' || b == b';')
        && !has_ascii_ci(value, b"feat")
        && !has_ascii_ci(value, b"ft")
    {
        let trimmed = value.trim();
        return if trimmed.is_empty() {
            Vec::new()
        } else {
            vec![trimmed]
        };
    }
    static DELIMITER: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?i)\s*[,;]\s*|\s+(?:feat|ft)\.?\s+").unwrap()
    });
    let mut seen = std::collections::HashSet::new();
    DELIMITER
        .split(value)
        .map(str::trim)
        .filter(|s| !s.is_empty() && seen.insert(s.to_lowercase()))
        .collect()
}

fn text_link_measured(
    ui: &Ui,
    p: Pos2,
    text: &str,
    face: FontId,
    color: Color32,
    width: f32,
) -> (bool, f32) {
    if width <= 1.
        || text.is_empty()
        || !ui
            .clip_rect()
            .expand(face.size)
            .intersects(rect(p - vec2(0., face.size), width, face.size * 2.))
    {
        return (false, 0.);
    }
    let mut job = text::LayoutJob::simple_singleline(text.to_owned(), face, Color32::PLACEHOLDER);
    job.wrap.max_width = width;
    job.wrap.max_rows = 1;
    let galley = ui.painter().layout_job(job);
    let size = galley.size();
    let r = rect(p - vec2(0., size.y * 0.5), size.x.min(width), size.y);
    if !ui.is_rect_visible(r) {
        return (false, size.x);
    }
    let origin = ui.max_rect().min;
    let key = (
        "text-link",
        text,
        (p.x - origin.x).round() as i32,
        (p.y - origin.y).round() as i32,
    );
    let tip = if galley.elided { text } else { "" };
    let resp = hit(ui, r, key, tip);
    let amount = hover(&resp);
    let ink = blend(color, palette(ui.ctx()).primary, amount);
    ui.painter().galley(p - vec2(0., size.y * 0.5), galley, ink);
    if amount > 0. {
        ui.painter().hline(
            r.x_range(),
            r.bottom() - 1.,
            (1., ink.gamma_multiply(amount)),
        );
    }
    (resp.clicked(), size.x)
}

pub(super) fn text_link(
    ui: &Ui,
    p: Pos2,
    text: &str,
    face: FontId,
    color: Color32,
    width: f32,
) -> bool {
    text_link_measured(ui, p, text, face, color, width).0
}

pub(super) fn artist_links(
    ui: &Ui,
    mut p: Pos2,
    t: &Track,
    size: f32,
    color: Color32,
    width: f32,
) -> Option<String> {
    if width <= 1.
        || !ui
            .clip_rect()
            .expand(size)
            .intersects(rect(p - vec2(0., size), width, size * 2.))
    {
        return None;
    }
    let mut names: Vec<_> = t
        .artist_links
        .iter()
        .map(|(name, _)| name.trim())
        .filter(|s| !s.is_empty())
        .collect();
    if names.is_empty() {
        names = artist_names(&t.artist);
    }
    if names.is_empty() {
        label(ui, p, crate::i18n::tr("Неизвестный исполнитель", "Unknown artist"), size, color, width);
        return None;
    }
    let font = FontId::proportional(size);
    let end = p.x + width;
    let mut clicked = None;
    let mut comma_galley = None;
    for (i, name) in names.into_iter().enumerate() {
        if i > 0 {
            let comma = comma_galley.get_or_insert_with(|| {
                ui.painter()
                    .layout_no_wrap(", ".into(), font.clone(), color)
            });
            let cw = comma.size().x;
            if p.x + cw <= end {
                ui.painter().galley(
                    p - vec2(0., comma.size().y * 0.5),
                    comma.clone(),
                    color,
                );
            }
            p.x += cw;
        }
        let (hit_artist, drawn_w) = text_link_measured(ui, p, name, font.clone(), color, end - p.x);
        if hit_artist {
            clicked = Some(name.to_owned());
        }
        p.x += drawn_w;
        if p.x >= end {
            break;
        }
    }
    clicked
}

#[derive(Clone, Copy, Default)]
struct Spotlight {
    local: Vec2,
    strength: f32,
}

impl Spotlight {
    fn follow(&mut self, point: Option<Vec2>, over: bool, dt: f32) -> bool {
        let target = if over { 1. } else { 0. };
        let dt = dt.clamp(0.001, 0.05);
        let point = point.unwrap_or(self.local);
        if over && self.strength < 0.02 {
            self.local = point;
        }
        self.local += (point - self.local) * (1. - (-dt / 0.081).exp());
        let decay = if over { 0.1 } else { 0.32 };
        self.strength += (target - self.strength) * (1. - (-dt / decay).exp());
        if (target - self.strength).abs() < 0.002 {
            self.strength = target;
        }
        self.strength != target || over && (self.local - point).length_sq() > 0.01
    }
}

fn falloff(x: f32) -> f32 {
    let x = x.clamp(0., 1.);
    (-4.6 * x * x).exp() * (1. - x.powi(6))
}

// Same 240px spot and narrower rim as ListeningSpotlight. The pointer is
// stored in card coordinates so a scroll never displaces the light source.
pub(super) fn spotlight(ui: &Ui, r: Rect, id: Id, radius: u8, art: Color32) {
    if reduced(ui.ctx()) || !ui.is_rect_visible(r) {
        return;
    }
    let id = id.with("spotlight");
    let over = ui.rect_contains_pointer(r);
    let point = ui.ctx().pointer_hover_pos().map(|p| p - r.min);
    let mut spot = ui.data(|d| d.get_temp::<Spotlight>(id)).unwrap_or_default();
    if spot.follow(point, over, ui.input(|i| i.stable_dt)) {
        ui.ctx().request_repaint();
    }
    ui.data_mut(|d| d.insert_temp(id, spot));
    if spot.strength <= 0. {
        return;
    }
    let pointer = r.min + spot.local;
    let tint = blend(art, palette(ui.ctx()).accent, 0.45);
    let key = Id::new("spotlight-mask");
    let texture = ui
        .data(|d| d.get_temp::<TextureHandle>(key))
        .unwrap_or_else(|| {
            let pixels = (0..64 * 64)
                .map(|i| {
                    let d = vec2((i % 64) as f32 - 31.5, (i / 64) as f32 - 31.5).length() / 31.5;
                    let x = ((d - 0.14) / 0.86).clamp(0., 1.);
                    let smooth = 1. - x * x * (3. - 2. * x);
                    wash(((smooth * 0.3 + falloff(x) * 0.7) * 255.) as u8)
                })
                .collect();
            let texture = ui.ctx().load_texture(
                "Spotlight",
                ColorImage {
                    size: [64, 64],
                    pixels,
                },
                TextureOptions::LINEAR,
            );
            ui.data_mut(|d| d.insert_temp(key, texture.clone()));
            texture
        });
    let uv = Rect::from_center_size(
        pos2(0.5, 0.5) + (r.center() - pointer) / 480.,
        r.size() / 480.,
    );
    Image::new(&texture)
        .uv(uv)
        .tint(tint.gamma_multiply(0.14 * spot.strength))
        .corner_radius(radius)
        .paint_at(ui, r);
    let mut corners = Vec::new();
    epaint::tessellator::path::rounded_rectangle(
        &mut corners,
        r.shrink(0.5),
        CornerRadius::same(radius).into(),
    );
    let mut outline = Vec::new();
    for (&a, &b) in corners.iter().zip(corners.iter().cycle().skip(1)) {
        let count = (a.distance(b) / 12.).ceil().max(1.) as u32;
        outline.extend((0..count).map(|i| a.lerp(b, i as f32 / count as f32)));
    }
    let edge = epaint::PathStroke::new_uv(1_f32, move |_, p| {
        tint.gamma_multiply(0.34 * spot.strength * falloff(pointer.distance(p) / 144.))
    });
    ui.painter().add(Shape::closed_line(outline, edge));
}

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
    fn spotlight_tracks_the_pointer_and_fades_without_lighting_other_cards() {
        let mut spot = Spotlight::default();
        let a = vec2(16., 32.);
        let b = vec2(240., 128.);
        assert!(spot.follow(Some(a), true, 0.04));
        assert_eq!(spot.local, a);
        assert!(spot.follow(Some(b), true, 0.04));
        assert!(spot.local.x > a.x && spot.local.x < b.x);
        for _ in 0..60 {
            spot.follow(None, false, 0.05);
        }
        assert_eq!(spot.strength, 0.);
        assert_eq!(falloff(1.), 0.);
        assert_eq!(falloff(0.), 1.);
    }

    #[test]
    fn artist_credits_split_unstructured_lists_and_keep_bands_together() {
        assert_eq!(
            artist_names("Лист, Тень feat. Гость; ЛИСТ ft Звук & Свет"),
            ["Лист", "Тень", "Гость", "Звук & Свет"]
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
