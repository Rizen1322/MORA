use super::*;
mod artwork_cache;

pub(super) const fn wash(a: u8) -> Color32 {
    Color32::from_rgba_premultiplied(a, a, a, a)
}

pub(super) fn artwork(ui: &Ui, uri: &str, r: Rect) {
    let cx = ui.ctx();
    let Ok(load::ImagePoll::Ready { image }) = cx.try_load_image(uri, Default::default()) else {
        return;
    };
    let size = vec2(image.width() as f32, image.height() as f32);
    let uv = Rect::from_center_size(pos2(0.5, 0.5), Vec2::splat(size.min_elem()) / size);
    let radius = if r.width() > 250. {
        palette(ui.ctx()).cover_radius
    } else if r.width() > 85. {
        12
    } else if r.width() < 55. {
        7
    } else {
        10
    };
    Image::new(uri)
        .uv(uv)
        .texture_options(TextureOptions::LINEAR.with_mipmap_mode(Some(TextureFilter::Linear)))
        .corner_radius(radius)
        .paint_at(ui, r);
}

pub fn install_theme(ctx: &Context) {
    artwork_cache::install(ctx);
    ctx.set_theme(Theme::Dark);
    let mut fonts = FontDefinitions::default();
    let mut fallback = fonts.families[&FontFamily::Proportional].clone();
    fallback.insert(0, "phosphor".into());
    for (name, data) in [
        (
            "Onest",
            FontData::from_static(include_bytes!("../../assets/fonts/Onest-400.ttf")),
        ),
        (
            "medium",
            FontData::from_static(include_bytes!("../../assets/fonts/Onest-500.ttf")),
        ),
        (
            "semibold",
            FontData::from_static(include_bytes!("../../assets/fonts/Onest-600.ttf")),
        ),
        (
            "bold",
            FontData::from_static(include_bytes!("../../assets/fonts/Onest-700.ttf")),
        ),
        (
            "display",
            FontData::from_static(include_bytes!("../../assets/fonts/Unbounded-700.ttf")),
        ),
        ("fill", egui_phosphor::Variant::Fill.font_data()),
    ] {
        fonts.font_data.insert(name.into(), data.into());
        let family = if name == "Onest" {
            FontFamily::Proportional
        } else {
            FontFamily::Name(name.into())
        };
        let mut keys = vec![name.into()];
        keys.extend_from_slice(&fallback);
        fonts.families.insert(family, keys);
    }
    fonts.font_data.insert(
        "phosphor".into(),
        egui_phosphor::Variant::Regular.font_data().into(),
    );
    super::typefaces::install(&mut fonts);
    ctx.set_fonts(fonts);
    ctx.style_mut(|s| {
        s.text_styles
            .insert(TextStyle::Body, FontId::proportional(14.));
        s.text_styles.insert(TextStyle::Button, font("medium", 13.));
        s.text_styles.insert(TextStyle::Heading, font("bold", 20.));
        s.text_styles
            .insert(TextStyle::Small, FontId::proportional(12.));
        s.spacing.interact_size.y = 28.;
        s.spacing.item_spacing = vec2(8., 6.);
        s.spacing.button_padding = vec2(10., 5.);
        s.spacing.menu_margin = Margin::same(7);
        s.spacing.scroll.bar_width = 6.;
        s.spacing.scroll.floating_width = 6.;
        s.spacing.scroll.dormant_handle_opacity = 0.16;
        s.spacing.scroll.active_handle_opacity = 0.22;
        s.spacing.scroll.interact_handle_opacity = 0.52;
    });
    Mode::Dark.palette(Color32::BLACK).apply(ctx);
}

pub(super) fn font(name: &'static str, size: f32) -> FontId {
    let name = if name == "bold" && size < 16. {
        "semibold"
    } else {
        name
    };
    FontId::new(size, FontFamily::Name(name.into()))
}

pub(super) fn line(ui: &Ui, p: Pos2, text: &str, font: FontId, color: Color32, width: f32) {
    if width <= 1.
        || text.is_empty()
        || !ui
            .clip_rect()
            .expand(font.size)
            .intersects(rect(p, width, font.size))
    {
        return;
    }
    let mut job = text::LayoutJob::simple_singleline(text.to_owned(), font.clone(), color);
    if let Some(section) = job.sections.first_mut() {
        section.format.extra_letter_spacing = match &font.family {
            FontFamily::Name(f) if f.as_ref() == "bold" && font.size >= 22. => -font.size * 0.02,
            FontFamily::Name(f) if f.as_ref() == "display" && font.size >= 50. => {
                -font.size * 0.065
            }
            FontFamily::Name(f) if f.as_ref() == "display" => -font.size * 0.03,
            _ => 0.,
        };
    }
    job.wrap.max_width = width;
    job.wrap.max_rows = 1;
    let galley = ui.painter().layout_job(job);
    ui.painter()
        .galley(p - vec2(0., galley.size().y / 2.), galley, color);
}

pub(crate) fn bold(ui: &Ui, p: Pos2, text: &str, size: f32, color: Color32, width: f32) {
    line(ui, p, text, font("bold", size), color, width);
}
pub(super) fn medium(ui: &Ui, p: Pos2, text: &str, size: f32, color: Color32, width: f32) {
    line(ui, p, text, font("medium", size), color, width);
}
pub(super) fn symbol(ui: &Ui, p: Pos2, icon: &str, size: f32, color: Color32, fill: bool) {
    let face = if fill { font("fill", size) } else { FontId::proportional(size) };
    if matches!(icon, icon::PLAY | icon::PAUSE) {
        // Center the visible glyph, independent of side bearings and UI scale.
        let galley = ui.painter().layout_no_wrap(icon.into(), face, color);
        let center = galley.mesh_bounds.center().to_vec2();
        ui.painter().galley(p - center, galley, color);
    } else {
        ui.painter().text(p, Align2::CENTER_CENTER, icon, face, color);
    }
}
pub(super) fn hit(ui: &Ui, r: Rect, key: impl std::hash::Hash, tip: &str) -> Response {
    let resp = ui
        .interact(r, ui.id().with(key), Sense::click())
        .on_hover_cursor(CursorIcon::PointingHand);
    if !tip.is_empty() {
        resp.on_hover_text(tip)
    } else {
        resp
    }
}
pub(super) fn icon_button(
    ui: &Ui,
    p: Pos2,
    name: &str,
    icon: &str,
    size: f32,
    active: bool,
) -> Response {
    let colors = palette(ui.ctx());
    let r = Rect::from_center_size(p, Vec2::splat(32.));
    let resp = hit(ui, r, (name, icon), name);
    let hover = motion::hover(&resp);
    let scale = 1. - 0.08 * motion::press(&resp);
    let shade = blend(colors.text, colors.primary, hover);
    let active_amount = motion::toggle(ui.ctx(), resp.id.with("active"), active, 0.16);
    if hover > 0. {
        ui.painter().rect_filled(
            Rect::from_center_size(p, r.size() * scale),
            9,
            colors.tint(15).gamma_multiply(hover),
        );
    }
    symbol(
        ui,
        p,
        icon,
        size * scale,
        blend(shade, colors.soft, active_amount),
        active,
    );
    resp
}

#[derive(Clone, Copy)]
struct EqualizerClock {
    phase: f32,
    last_time: f64,
}

fn equalizer_phase(ctx: &Context, playing: bool) -> f32 {
    let now = ctx.input(|i| i.time);
    let animate = playing && !motion::reduced(ctx);
    ctx.data_mut(|d| {
        let mut state = d
            .get_temp::<EqualizerClock>(Id::new("mora-equalizer-clock"))
            .unwrap_or(EqualizerClock {
                phase: 0.,
                last_time: now,
            });
        let dt = (now - state.last_time).clamp(0., 0.1);
        if animate && dt > 0. {
            state.phase = (state.phase + (dt / 0.9) as f32).rem_euclid(1.0);
        }
        state.last_time = now;
        d.insert_temp(Id::new("mora-equalizer-clock"), state);
        state.phase
    })
}

pub(super) fn equalizer(ui: &Ui, p: Pos2, playing: bool) {
    let colors = palette(ui.ctx());
    let phase = equalizer_phase(ui.ctx(), playing);
    if playing && !motion::reduced(ui.ctx()) {
        ui.ctx().request_repaint_after(Duration::from_millis(32));
    }
    for i in 0..3 {
        let t = (phase + i as f32 / 3.) * std::f32::consts::TAU;
        let height = 3. + 5.5 * (1. - t.cos());
        ui.painter().rect_filled(
            rect(p + vec2(i as f32 * 5. - 6.5, 7. - height), 3., height),
            2,
            colors.accent,
        );
    }
}

pub(super) fn play_circle(ui: &Ui, p: Pos2, radius: f32, playing: bool, hovered: bool) {
    let colors = palette(ui.ctx());
    let id = ui.next_auto_id().with(("play-circle", p.x.round() as i32));
    let hover = motion::bounce(ui.ctx(), id, hovered, 0.22);
    let down = hovered && ui.input(|i| i.pointer.primary_down());
    let press = motion::bounce(ui.ctx(), id.with("down"), down, 0.16);
    let radius = radius * (1. + 0.06 * hover - 0.08 * press);
    ui.painter().circle_filled(
        p,
        radius,
        blend(colors.primary, Color32::WHITE, hover.clamp(0., 1.)),
    );
    symbol(
        ui,
        p,
        if playing { icon::PAUSE } else { icon::PLAY },
        radius * 0.95,
        colors.bg,
        true,
    );
}

pub(super) fn card(ui: &Ui, r: Rect, hover: bool) {
    let colors = palette(ui.ctx());
    ui.painter().rect(
        r,
        10,
        blend(
            colors.card,
            colors.hover,
            motion::toggle(
                ui.ctx(),
                ui.next_auto_id().with(("card", r.left().round() as i32)),
                hover,
                0.16,
            ),
        ),
        Stroke::new(1_f32, colors.line),
        StrokeKind::Inside,
    );
}

pub(crate) fn row(ui: &mut Ui, w: f32, h: f32) -> Rect {
    ui.allocate_space(vec2(w, h)).1
}

fn cover_tint(ctx: &Context, t: Option<&Track>, peer: bool, fallback: Color32) -> Color32 {
    let Some(uri) = t.and_then(|t| backdrop::cover_uri(ctx, t)) else {
        return fallback;
    };
    let key = Id::new(("cover-tint", peer));
    let id = Id::new(uri.as_ref());
    let last = ctx.data(|d| d.get_temp::<(Id, Color32)>(key));
    if let Some((cached, tint)) = last
        && cached == id
    {
        return tint;
    }
    let image = match ctx.try_load_image(&uri, load::SizeHint::default()) {
        Ok(load::ImagePoll::Ready { image }) => image,
        // A pending download is not a new cover. Retain the previous tint.
        Ok(load::ImagePoll::Pending { .. }) => return last.map_or(fallback, |(_, c)| c),
        Err(_) => return fallback,
    };
    let tint = backdrop::artwork_color(&image);
    ctx.data_mut(|d| {
        d.insert_temp(key, (id, tint));
        if !peer {
            d.insert_temp(Id::new("postcard-cover"), (id, image));
        }
    });
    tint
}

// Lyrics can be drawn in a separate panel. Read the same animated colour
// used by the window, without advancing another set of transitions.
pub(super) fn artwork_tint(ctx: &Context, t: Option<&Track>) -> Color32 {
    ctx.data(|d| d.get_temp(Id::new("window-art")))
        .unwrap_or_else(|| cover_tint(ctx, t, false, Color32::from_gray(48)))
}

fn glide(ctx: &Context, key: &'static str, color: Color32) -> Color32 {
    let [r, g, b] = [0, 1, 2].map(|i| {
        motion::slide(ctx, Id::new(("palette", key, i)), color[i] as f32, 1.1).round() as u8
    });
    Color32::from_rgb(r, g, b)
}

pub(super) fn window_colors(
    ctx: &Context,
    player: &Playback,
    shell: &Shell,
    home: bool,
) -> (Color32, Palette) {
    let fallback = if shell.mode == Mode::Dynamic {
        Color32::from_gray(48)
    } else {
        rgb(0x1c4a34)
    };
    let sample = |track: Option<&Track>, peer| {
        let art = cover_tint(ctx, track, peer, fallback);
        let colors = shell.appearance.palette(shell.mode, art, shell.full, home);
        (art, colors)
    };
    let (mut art, mut colors) = sample(player.current(), false);
    if !shell.reduced_motion
        && let Some((a, b, k)) = player.local.as_ref().and_then(audio::Session::blend)
        && let (Some(a), Some(b)) = (player.queue.get(a), player.queue.get(b))
    {
        // Decode the opposite deck only. The queue's current track may have
        // switched to B before the end of the audio transition.
        let current_is_a = player.current().is_some_and(|t| t.id == a.id);
        let (other, next) = sample(Some(if current_is_a { b } else { a }), true);
        let k = k.clamp(0., 1.);
        let k = k * k * (3. - 2. * k);
        let k = if current_is_a { k } else { 1. - k };
        art = blend(art, other, k);
        colors.accent = blend(colors.accent, next.accent, k);
        colors.soft = blend(colors.soft, next.soft, k);
    }
    let art = glide(ctx, "art", art);
    colors.accent = glide(ctx, "accent", colors.accent);
    colors.soft = glide(ctx, "soft", colors.soft);
    colors.glow = glide(ctx, "glow", colors.glow);
    ctx.data_mut(|d| d.insert_temp(Id::new("window-art"), art));
    (art, colors)
}

pub(super) fn page_surface(ui: &Ui, r: Rect, art: Color32, page: Page) {
    let studio = matches!(page, Page::Home | Page::Online(Catalog::Wave));
    paint_surface(ui, r, art, false, studio);
}

pub(super) fn surface(ui: &Ui, r: Rect, art: Color32, dock: bool) {
    paint_surface(ui, r, art, dock, false);
}

// desktop.css places a second, wider ellipse over the theme gradient.
// Both layers share one intensity budget even on very saturated covers.
fn dock_color(c: Palette, art: Color32, u: f32, v: f32, aspect: f32) -> Color32 {
    let axis = (u * aspect + v) / (aspect + 1.);
    let [r, g, b, _] = art.to_array();
    let chroma = r.max(g).max(b) - r.min(g).min(b);
    let strength = c.ambient.min(100) as f32 / 100. * (150. / chroma.max(1) as f32).min(1.);
    let (a, b, opacity, radius) = match c.mode {
        Mode::Dark => (rgb(0x17191e), rgb(0x101114), 0.24, 0.40),
        Mode::Light => (rgb(0xffffff), rgb(0xeef4f0), 0.14, 0.45),
        Mode::Dynamic => {
            let companion = blend(Color32::BLACK, art, 0.35);
            (
                blend(c.panel, companion, strength * 0.94),
                c.panel,
                0.36,
                0.48,
            )
        }
        Mode::Amoled => return blend(rgb(0x0b0b0b), rgb(0x020202), v),
    };
    let base = blend(a, b, axis);
    let under = (1. - u.hypot((v - 0.8) / 0.8) / (std::f32::consts::SQRT_2 * radius)).max(0.);
    let dist = ((u - 0.20) / 0.85).hypot((v - 1.05) / 1.15);
    let wash = (1. - dist / 0.78).max(0.) * 0.52;
    blend(base, art, strength * (wash + (1. - wash) * under * opacity))
}

fn paint_surface(ui: &Ui, r: Rect, art: Color32, dock: bool, studio: bool) {
    let colors = palette(ui.ctx());
    let key = Id::new(("studio-surface", dock, studio));
    let art = if colors.dynamic {
        art
    } else {
        blend(art, rgb(0x1c4a34), 0.30 * backdrop::spruce_weight(art))
    };
    let art = if dock {
        art
    } else {
        blend(colors.panel, art, colors.ambient.min(100) as f32 / 100.)
    };
    let height = if dock {
        r.height()
    } else {
        r.height().min(246.)
    };
    let mut bounds = r;
    bounds.set_height(height);
    let aspect = if dock {
        r.width() * 3f32.sqrt() / height.max(1.)
    } else {
        0.
    };
    let cache = (art, colors, aspect);
    let stored = ui.data(|d| d.get_temp::<((Color32, Palette, f32), TextureHandle)>(key));
    let handle = match stored {
        Some((prev, handle)) if prev == cache => handle,
        Some((_, mut handle)) => {
            let mut pixels = Vec::with_capacity(64 * 16);
            let base = colors.panel;
            for y in 0..16 {
                for x in 0..64 {
                    let (u, v) = (x as f32 / 63., y as f32 / 15.);
                    if dock {
                        pixels.push(dock_color(colors, art, u, v, aspect));
                        continue;
                    }
                    let (dx, dy, opacity) = if studio {
                        ((u - 0.28) / 1.15, (v * 246. + 85.) / 300., 0.32)
                    } else {
                        (u - 0.4, (v * 246. + 190.) / 430., 0.30)
                    };
                    let intensity = (1. - dx.hypot(dy) / 0.80).max(0.) * opacity;
                    pixels.push(blend(base, art, intensity));
                }
            }
            handle.set(
                ColorImage {
                    size: [64, 16],
                    pixels,
                },
                TextureOptions::LINEAR,
            );
            ui.data_mut(|d| d.insert_temp(key, (cache, handle.clone())));
            handle
        }
        None => {
            let mut pixels = Vec::with_capacity(64 * 16);
            let base = colors.panel;
            for y in 0..16 {
                for x in 0..64 {
                    let (u, v) = (x as f32 / 63., y as f32 / 15.);
                    if dock {
                        pixels.push(dock_color(colors, art, u, v, aspect));
                        continue;
                    }
                    let (dx, dy, opacity) = if studio {
                        ((u - 0.28) / 1.15, (v * 246. + 85.) / 300., 0.32)
                    } else {
                        (u - 0.4, (v * 246. + 190.) / 430., 0.30)
                    };
                    let intensity = (1. - dx.hypot(dy) / 0.80).max(0.) * opacity;
                    pixels.push(blend(base, art, intensity));
                }
            }
            let handle = ui.ctx().load_texture(
                "Art",
                ColorImage {
                    size: [64, 16],
                    pixels,
                },
                TextureOptions::LINEAR,
            );
            ui.data_mut(|d| d.insert_temp(key, (cache, handle.clone())));
            handle
        }
    };
    let radius = colors.radius.unwrap_or(if dock { 22 } else { 26 });
    if !dock {
        ui.painter().rect_filled(r, radius, colors.panel);
    }
    let corners = CornerRadius {
        nw: radius,
        ne: radius,
        sw: 0,
        se: 0,
    };
    Image::new(&handle)
        .corner_radius(corners)
        .paint_at(ui, bounds);
    if dock {
        ui.painter()
            .with_clip_rect(r.with_max_y(r.top() + f32::from(radius).max(1.)))
            .rect_stroke(
                r,
                corners,
                Stroke::new(1_f32, colors.line),
                StrokeKind::Inside,
            );
    } else {
        ui.painter().rect_stroke(
            r,
            radius,
            Stroke::new(1_f32, colors.line),
            StrokeKind::Inside,
        );
    }
}

pub(super) fn surface_card(ui: &Ui, r: Rect) {
    let colors = palette(ui.ctx());
    ui.painter().rect(
        r,
        colors.radius.unwrap_or(18),
        colors.card,
        Stroke::new(1_f32, colors.line),
        StrokeKind::Inside,
    );
}

pub(super) fn display(ui: &Ui, p: Pos2, s: &str, size: f32, c: Color32, width: f32) {
    line(ui, p, s, font("display", size), c, width)
}

// Vertical accent wash used by .btn-primary and the collection play key.
pub(super) fn accent_fill(ui: &Ui, r: Rect, radius: u8, hover: f32) {
    let colors = palette(ui.ctx());
    let bottom = blend(colors.accent, colors.soft, hover * 0.22);
    let top = blend(colors.accent, colors.soft, 0.44 + hover * 0.38);
    let mut path = Vec::new();
    epaint::tessellator::path::rounded_rectangle(&mut path, r, CornerRadius::same(radius).into());
    let mut mesh = Mesh::default();
    mesh.colored_vertex(r.center(), blend(top, bottom, 0.5));
    for p in &path {
        mesh.colored_vertex(*p, blend(top, bottom, (p.y - r.top()) / r.height()));
    }
    for i in 1..=path.len() as u32 {
        mesh.add_triangle(0, i, i % path.len() as u32 + 1);
    }
    ui.painter().add(Shape::mesh(mesh));
}

pub(crate) fn solid_button(
    ui: &Ui,
    r: Rect,
    id: &str,
    ico: &str,
    text: &str,
    primary: bool,
    enabled: bool,
) -> bool {
    let colors = palette(ui.ctx());
    let resp = if enabled {
        Some(hit(ui, r, id, ""))
    } else {
        None
    };
    let hover = resp.as_ref().map_or(0., motion::hover);
    let press = resp.as_ref().map_or(0., motion::press);
    let tall = r.height() > 42.;
    let r = Rect::from_center_size(r.center(), r.size() * (1. - 0.03 * press));
    let bg = if !enabled {
        colors.control
    } else if primary {
        blend(colors.accent, colors.soft, hover)
    } else {
        blend(colors.control, colors.hover, hover)
    };
    let c = if !enabled {
        colors.muted
    } else if primary {
        colors.on_accent
    } else {
        colors.primary
    };
    let radius = if tall {
        10
    } else {
        (r.height() / 2.).round() as u8
    };
    if primary && enabled && !tall {
        accent_fill(ui, r, radius, hover);
    } else {
        ui.painter().rect(
            r,
            radius,
            bg,
            Stroke::new(1_f32, colors.line),
            StrokeKind::Inside,
        );
    }
    let center = r.center();
    if text.is_empty() {
        symbol(ui, center, ico, 20., c, ico != icon::ARROW_LEFT);
    } else if ico.is_empty() {
        let w = ui
            .painter()
            .layout_no_wrap(text.into(), font("bold", 13.), c)
            .size()
            .x
            .min(r.width() - 14.);
        bold(ui, center - vec2(w / 2., 0.), text, 13., c, w + 3.);
    } else {
        let icon_size = if tall {
            21.
        } else if r.height() > 40. {
            18.
        } else {
            16.
        };
        let gap = 8.;
        let max_text = (r.width() - icon_size - gap - 20.).max(0.);
        let text_w = ui
            .painter()
            .layout_no_wrap(text.into(), font("bold", 13.), c)
            .size()
            .x
            .min(max_text);
        let group_w = icon_size + gap + text_w;
        let left = r.center().x - group_w * 0.5;
        symbol(
            ui,
            pos2(left + icon_size * 0.5, center.y),
            ico,
            icon_size,
            c,
            matches!(ico, icon::PLAY | icon::PAUSE),
        );
        bold(
            ui,
            pos2(left + icon_size + gap, center.y),
            text,
            13.,
            c,
            text_w + 3.,
        );
    }
    resp.is_some_and(|r| r.clicked())
}

pub(super) fn switch(ui: &Ui, area: Rect, id: &str, value: &mut bool) -> bool {
    let colors = palette(ui.ctx());
    let response = hit(ui, area, id, "");
    if response.clicked() {
        *value = !*value;
    }
    let hover = motion::hover(&response);
    let checked = motion::toggle(ui.ctx(), response.id.with("checked"), *value, 0.18);
    let position = motion::bounce(ui.ctx(), response.id.with("knob"), *value, 0.24);
    let track = Rect::from_center_size(area.right_center() - vec2(25., 0.), vec2(30., 17.));
    let off = colors.tint((36. + 29. * hover) as u8);
    ui.painter()
        .rect_filled(track, 9, off.lerp_to_gamma(colors.accent, checked));
    ui.painter().circle_filled(
        track.center() + vec2(lerp(-6.5..=6.5, position), 0.),
        5.5,
        blend(colors.text, colors.on_accent, checked),
    );
    response.clicked()
}

pub(super) fn segments<T: Copy + PartialEq>(
    ui: &Ui,
    r: Rect,
    id: &str,
    value: &mut T,
    items: &[(T, &str)],
) -> bool {
    let colors = palette(ui.ctx());
    ui.painter().rect(
        r,
        10,
        colors.card,
        Stroke::new(1_f32, colors.line),
        StrokeKind::Inside,
    );
    let r = r.shrink(4.);
    let w = r.width() / items.len() as f32;
    let mut changed = false;
    if let Some(selected) = items.iter().position(|(v, _)| *v == *value) {
        let index = motion::slide(
            ui.ctx(),
            ui.id().with(("segment", id)),
            selected as f32,
            0.24,
        );
        ui.painter().rect(
            rect(r.min + vec2(index * w, 0.), w, r.height()),
            7,
            colors.hover,
            Stroke::new(1_f32, colors.line),
            StrokeKind::Inside,
        );
    }
    for (i, (v, name)) in items.iter().enumerate() {
        let part = rect(r.min + vec2(i as f32 * w, 0.), w, r.height());
        let selected = *value == *v;
        let resp = hit(ui, part, (id, i), "");
        let hover = motion::hover(&resp);
        if !selected && hover > 0. {
            ui.painter()
                .rect_filled(part, 7, colors.tint(11).gamma_multiply(hover));
        }
        let size = if w < 96. { 11. } else { 12. };
        let font = font(if selected { "bold" } else { "medium" }, size);
        let width = ui
            .painter()
            .layout_no_wrap((*name).into(), font.clone(), colors.text)
            .size()
            .x
            .min(w - 4.);
        line(
            ui,
            part.center() - vec2(width / 2., 0.),
            name,
            font,
            blend(
                colors.text,
                colors.primary,
                motion::toggle(ui.ctx(), resp.id.with("selected"), selected, 0.2).max(hover),
            ),
            width + 2.,
        );
        if resp.clicked() && !selected {
            *value = *v;
            changed = true;
        }
    }
    changed
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn play_circle_centers_visible_glyphs_at_different_scales() {
        let ctx = Context::default();
        install_theme(&ctx);
        let center = pos2(100., 100.);
        for scale in [1., 1.25, 2.] {
            ctx.set_pixels_per_point(scale);
            for (radius, playing) in [(16., false), (19., false), (19., true)] {
                let frame = ctx.run(RawInput::default(), |ctx| {
                    CentralPanel::default().show(ctx, |ui| {
                        play_circle(ui, center, radius, playing, false);
                    });
                });
                let text = frame.shapes.iter().find_map(|s| match &s.shape {
                    Shape::Text(t) => Some(t),
                    _ => None,
                }).unwrap();
                let actual = text.pos + text.galley.mesh_bounds.center().to_vec2();
                assert!(actual.distance(center) < 0.01, "{actual:?}");
            }
        }
    }

    #[test]
    fn dock_glow_fades_to_the_theme_and_bounds_saturated_art() {
        let red = rgb(0xff0000);
        for mode in [Mode::Dark, Mode::Dynamic] {
            let mut c = mode.palette(red);
            let peak = dock_color(c, red, 0.2, 1., 25.);
            assert!(peak.r() > peak.g() && peak.r() < 121, "{peak:?}");
            let edge = dock_color(c, red, 1., 1., 25.);
            assert!(edge.r() < 20);
            c.ambient = 0;
            assert_eq!(
                dock_color(c, red, 0.2, 1., 25.),
                dock_color(c, Color32::BLUE, 0.2, 1., 25.)
            );
        }
    }

    #[test]
    fn window_accent_buttons_and_ambient_share_the_transition_and_reduced_motion() {
        let ctx = Context::default();
        install_theme(&ctx);
        let mut app = Mora::from_store(store::Store::open(None).unwrap(), String::new(), []);
        app.shell.mode = Mode::Dynamic;
        app.shell.full = false;
        let mut t = Track::new(
            "one".into(),
            library::Source::File("fixture.wav".into()),
            "Маяк".into(),
        );
        t.cover = Some("bytes://synthetic".into());
        app.player.start(vec![t], 0);
        let mut sample = |now, target: Color32, reduced| {
            let mut observed = None;
            let _ = ctx.run(
                RawInput {
                    time: Some(now),
                    ..Default::default()
                },
                |ctx| {
                    app.shell.reduced_motion = reduced;
                    motion::configure(ctx, reduced);
                    ctx.data_mut(|d| {
                        d.insert_temp(
                            Id::new(("cover-tint", false)),
                            (Id::new("bytes://synthetic"), target),
                        )
                    });
                    let (tint, colors) = window_colors(ctx, &app.player, &app.shell, false);
                    colors.apply(ctx);
                    assert_eq!(artwork_tint(ctx, app.player.current()), tint);
                    assert_eq!(palette(ctx).accent, colors.accent);
                    assert_eq!(ctx.style().visuals.hyperlink_color, colors.soft);
                    observed = Some((tint, colors.accent, colors.soft));
                },
            );
            observed.unwrap()
        };
        let red = rgb(0x891210);
        let blue = rgb(0x10228f);
        let a = sample(0., red, false);
        assert_eq!(sample(0.1, blue, false), a);
        let mid = sample(0.23, blue, false);
        let b = sample(1.3, blue, false);
        for (start, during, end) in [(a.0, mid.0, b.0), (a.1, mid.1, b.1), (a.2, mid.2, b.2)] {
            assert!(start.r() > during.r() && during.r() > end.r());
            assert!(start.b() < during.b() && during.b() < end.b());
        }
        assert_eq!(sample(1.4, red, true), a);
    }

    #[test]
    fn equalizer_freezes_at_last_pose_on_pause_and_resumes_smoothly() {
        let ctx = Context::default();
        let step = |now, playing| {
            let mut phase = 0.;
            let _ = ctx.run(
                RawInput {
                    time: Some(now),
                    ..Default::default()
                },
                |ctx| {
                    motion::configure(ctx, false);
                    phase = equalizer_phase(ctx, playing);
                    assert_eq!(equalizer_phase(ctx, playing), phase);
                },
            );
            phase
        };

        assert_eq!(step(0.0, true), 0.0);
        let p1 = step(0.09, true);
        assert!((p1 - 0.1).abs() < 1e-4, "expected ~0.1, got {p1}");
        let p2 = step(0.18, true);
        assert!((p2 - 0.2).abs() < 1e-4, "expected ~0.2, got {p2}");

        // Pausing keeps the exact last pose across time.
        assert!((step(0.27, false) - p2).abs() < 1e-5);
        assert!((step(1.50, false) - p2).abs() < 1e-5);

        // Resuming advances smoothly from the frozen pose without jumping.
        let p3 = step(1.59, true);
        assert!((p3 - 0.3).abs() < 1e-4, "expected ~0.3, got {p3}");
    }
}
