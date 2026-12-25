use super::*;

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
        18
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
        s.spacing.scroll.bar_width = 7.;
        s.spacing.scroll.floating_width = 6.;
        s.spacing.scroll.dormant_handle_opacity = 0.23;
        s.spacing.scroll.interact_handle_opacity = 0.52;
        s.visuals.window_corner_radius = CornerRadius::same(15);
        s.visuals.window_fill = CARD;
        s.visuals.extreme_bg_color = BG;
        s.visuals.panel_fill = PANEL;
        s.visuals.faint_bg_color = wash(8);
        s.visuals.window_stroke = Stroke::new(1_f32, LINE);
        s.visuals.hyperlink_color = SOFT;
        s.visuals.selection.bg_fill = Color32::from_rgb(26, 65, 52);
        s.visuals.selection.stroke = Stroke::new(1_f32, SOFT);
        let widgets = &mut s.visuals.widgets;
        for (style, bg, fg) in [
            (&mut widgets.noninteractive, PANEL, TEXT),
            (&mut widgets.inactive, Color32::from_rgb(34, 37, 43), WHITE),
            (&mut widgets.hovered, Color32::from_rgb(45, 50, 57), WHITE),
            (&mut widgets.active, Color32::from_rgb(28, 66, 54), SOFT),
            (&mut widgets.open, Color32::from_rgb(32, 55, 47), SOFT),
        ] {
            style.weak_bg_fill = bg;
            style.bg_fill = bg;
            style.bg_stroke = Stroke::new(1_f32, LINE);
            style.fg_stroke = Stroke::new(1.3_f32, fg);
            style.corner_radius = CornerRadius::same(8);
            style.expansion = 0.;
        }
    });
}

pub(super) fn font(name: &'static str, size: f32) -> FontId {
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
            FontFamily::Name(f) if f.as_ref() == "bold" && font.size >= 22. => -font.size * 0.035,
            FontFamily::Name(f) if f.as_ref() == "bold" => -font.size * 0.02,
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

pub(super) fn bold(ui: &Ui, p: Pos2, text: &str, size: f32, color: Color32, width: f32) {
    line(ui, p, text, font("bold", size), color, width);
}
pub(super) fn medium(ui: &Ui, p: Pos2, text: &str, size: f32, color: Color32, width: f32) {
    line(ui, p, text, font("medium", size), color, width);
}
pub(super) fn symbol(ui: &Ui, p: Pos2, icon: &str, size: f32, color: Color32, fill: bool) {
    if fill {
        ui.painter()
            .text(p, Align2::CENTER_CENTER, icon, font("fill", size), color);
    } else {
        glyph(ui, p, icon, size, color);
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
    let r = Rect::from_center_size(p, Vec2::splat(32.));
    let resp = hit(ui, r, (name, icon), name);
    if resp.hovered() {
        ui.painter().rect_filled(r, 9, wash(15));
    }
    symbol(
        ui,
        p,
        icon,
        size,
        if active {
            SOFT
        } else if resp.hovered() {
            WHITE
        } else {
            TEXT
        },
        active,
    );
    resp
}

pub(super) fn play_circle(ui: &Ui, p: Pos2, radius: f32, playing: bool, hovered: bool) {
    let radius = if hovered { radius + 1. } else { radius };
    ui.painter()
        .circle_filled(p, radius, if hovered { Color32::WHITE } else { WHITE });
    symbol(
        ui,
        p + vec2(if playing { 0. } else { 1. }, 0.),
        if playing { icon::PAUSE } else { icon::PLAY },
        radius * 0.95,
        BG,
        true,
    );
}

pub(super) fn card(ui: &Ui, r: Rect, hover: bool) {
    ui.painter().rect(
        r,
        10,
        if hover {
            Color32::from_rgb(31, 34, 40)
        } else {
            CARD
        },
        Stroke::new(1_f32, LINE),
        StrokeKind::Inside,
    );
}

pub(super) fn row(ui: &mut Ui, w: f32, h: f32) -> Rect {
    ui.allocate_space(vec2(w, h)).1
}

pub(super) fn artwork_tint(ctx: &Context, t: Option<&Track>) -> Color32 {
    let fallback = Color32::from_rgb(42, 48, 58);
    let Some(uri) = t
        .and_then(|t| t.cover.as_ref())
        .filter(|s| !s.starts_with("subsonic:"))
    else {
        return fallback;
    };
    let key = Id::new("cover-tint");
    let id = Id::new(uri);
    if let Some((cached, tint)) = ctx.data(|d| d.get_temp::<(Id, Color32)>(key))
        && cached == id
    {
        return tint;
    }
    let Ok(load::ImagePoll::Ready { image }) = ctx.try_load_image(uri, load::SizeHint::default())
    else {
        return fallback;
    };
    let mut sum = [0_u32; 3];
    let mut count = 0;
    for c in image.pixels.iter().step_by(1 + image.pixels.len() / 512) {
        if c.a() < 180 {
            continue;
        }
        sum[0] += c.r() as u32;
        sum[1] += c.g() as u32;
        sum[2] += c.b() as u32;
        count += 1;
    }
    if count == 0 {
        return fallback;
    }
    let [r, g, b] = sum.map(|s| (s / count).min(186) as u8);
    let tint = Color32::from_rgb(r, g, b);
    ctx.data_mut(|d| d.insert_temp(key, (id, tint)));
    tint
}

// Match the radial artwork wash in desktop.css. Only resample when the
// artwork changes, independent of the window resolution or playback clock.
pub(super) fn surface(ui: &Ui, r: Rect, art: Color32, dock: bool) {
    let key = Id::new(("studio-surface", dock));
    let height = if dock {
        r.height()
    } else {
        r.height().min(246.)
    };
    let mut bounds = r;
    bounds.set_height(height);
    let texture = ui
        .data(|d| d.get_temp::<(Color32, TextureHandle)>(key))
        .filter(|(color, _)| *color == art);
    let handle = if let Some((_, handle)) = texture {
        handle
    } else {
        let mut pixels = Vec::with_capacity(256 * 64);
        let base = if dock {
            Color32::from_rgb(18, 20, 23)
        } else {
            PANEL
        };
        for y in 0..64 {
            for x in 0..256 {
                let (u, v) = (x as f32 / 255., y as f32 / 63.);
                let (dx, dy, opacity) = if dock {
                    ((u - 0.20) / 0.85, (v - 1.05) / 1.15, 0.52)
                } else {
                    ((u - 0.28) / 1.15, (v + 0.35) * 0.82, 0.32)
                };
                let intensity = (1. - dx.hypot(dy) / 0.8).max(0.) * opacity;
                let [r, g, b] =
                    [0, 1, 2].map(|i| lerp(base[i] as f32..=art[i] as f32, intensity) as u8);
                pixels.push(Color32::from_rgb(r, g, b));
            }
        }
        let handle = ui.ctx().load_texture(
            "Art",
            ColorImage {
                size: [256, 64],
                pixels,
            },
            TextureOptions::LINEAR,
        );
        ui.data_mut(|d| d.insert_temp(key, (art, handle.clone())));
        handle
    };
    let radius = if dock { 22 } else { 26 };
    if !dock {
        ui.painter().rect_filled(r, radius, PANEL);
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
            .hline(r.x_range().shrink(18.), r.top(), Stroke::new(1_f32, LINE));
    } else {
        ui.painter()
            .rect_stroke(r, radius, Stroke::new(1_f32, LINE), StrokeKind::Inside);
    }
}

pub(super) fn surface_card(ui: &Ui, r: Rect) {
    ui.painter().rect(
        r,
        18,
        Color32::from_rgb(27, 29, 33),
        Stroke::new(1_f32, LINE),
        StrokeKind::Inside,
    );
}

pub(super) fn display(ui: &Ui, p: Pos2, s: &str, size: f32, c: Color32, width: f32) {
    line(ui, p, s, font("display", size), c, width)
}

pub(super) fn solid_button(
    ui: &Ui,
    r: Rect,
    id: &str,
    ico: &str,
    text: &str,
    primary: bool,
    enabled: bool,
) -> bool {
    let resp = if enabled {
        Some(hit(ui, r, id, ""))
    } else {
        None
    };
    let hovered = resp.as_ref().is_some_and(|r| r.hovered());
    let mut bg = if primary {
        MINT
    } else {
        Color32::from_rgb(37, 40, 45)
    };
    if hovered {
        bg = if primary {
            SOFT
        } else {
            Color32::from_rgb(49, 52, 58)
        };
    }
    let c = if !enabled {
        MUTED
    } else if primary {
        Color32::from_rgb(4, 21, 13)
    } else {
        WHITE
    };
    if !enabled {
        bg = Color32::from_rgb(33, 35, 39);
    }
    let radius = if r.height() > 40. { 10 } else { 18 };
    ui.painter()
        .rect(r, radius, bg, Stroke::new(1_f32, LINE), StrokeKind::Inside);
    let center = r.center();
    if text.is_empty() {
        symbol(ui, center, ico, 20., c, true);
    } else if ico.is_empty() {
        let w = ui
            .painter()
            .layout_no_wrap(text.into(), font("bold", 13.), c)
            .size()
            .x
            .min(r.width() - 14.);
        bold(ui, center - vec2(w / 2., 0.), text, 13., c, w + 3.);
    } else {
        let offset = if r.height() > 40. { 25. } else { 20. };
        symbol(
            ui,
            r.left_center() + vec2(offset, 0.),
            ico,
            if r.height() > 40. { 21. } else { 16. },
            c,
            true,
        );
        bold(
            ui,
            r.left_center() + vec2(offset + 16., 0.),
            text,
            13.,
            c,
            r.width() - offset - 21.,
        );
    }
    resp.is_some_and(|r| r.clicked())
}

pub(super) fn switch(ui: &Ui, area: Rect, id: &str, value: &mut bool) -> bool {
    let response = hit(ui, area, id, "");
    if response.clicked() {
        *value = !*value;
    }
    let track = Rect::from_center_size(area.right_center() - vec2(25., 0.), vec2(30., 17.));
    ui.painter().rect_filled(
        track,
        9,
        if *value {
            MINT
        } else if response.hovered() {
            wash(65)
        } else {
            wash(36)
        },
    );
    ui.painter().circle_filled(
        track.center() + vec2(if *value { 6.5 } else { -6.5 }, 0.),
        5.5,
        if *value { BG } else { TEXT },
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
    ui.painter().rect(
        r,
        10,
        Color32::from_rgb(20, 22, 25),
        Stroke::new(1_f32, LINE),
        StrokeKind::Inside,
    );
    let r = r.shrink(4.);
    let w = r.width() / items.len() as f32;
    let mut changed = false;
    for (i, (v, name)) in items.iter().enumerate() {
        let part = rect(r.min + vec2(i as f32 * w, 0.), w, r.height());
        let selected = *value == *v;
        let resp = hit(ui, part, (id, i), "");
        if selected || resp.hovered() {
            ui.painter().rect(
                part,
                7,
                if selected {
                    Color32::from_rgb(40, 44, 51)
                } else {
                    wash(11)
                },
                Stroke::new(1_f32, LINE),
                StrokeKind::Inside,
            );
        }
        let size = if w < 96. { 11. } else { 12. };
        let font = font(if selected { "bold" } else { "medium" }, size);
        let width = ui
            .painter()
            .layout_no_wrap((*name).into(), font.clone(), TEXT)
            .size()
            .x
            .min(w - 4.);
        line(
            ui,
            part.center() - vec2(width / 2., 0.),
            name,
            font,
            if selected { WHITE } else { TEXT },
            width + 2.,
        );
        if resp.clicked() && !selected {
            *value = *v;
            changed = true;
        }
    }
    changed
}
