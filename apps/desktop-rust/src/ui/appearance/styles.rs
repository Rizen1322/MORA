use super::*;
use config::Area;

use fields::*;

pub(super) fn style(ui: &mut Ui, cfg: &mut Config) {
    let c = palette(ui.ctx());
    let w = ui.available_width();
    heading(ui, crate::i18n::tr("АКЦЕНТНЫЙ ЦВЕТ", "ACCENT COLOR"));
    ui.add_space(4.);
    let mut color = cfg.custom_vars.get("--accent").cloned();
    accents(ui, crate::i18n::tr("По теме", "Match theme"), &mut color);
    if let Some(col) = color {
        cfg.custom_vars.insert("--accent".into(), col);
    } else {
        cfg.custom_vars.remove("--accent");
    }
    font_select(
        ui,
        crate::i18n::tr("Шрифт приложения", "App font"),
        &mut cfg.app.font_family,
        crate::i18n::tr("Стандартный MORA", "MORA default"),
    );
    range(
        ui,
        crate::i18n::tr("Скругление карточек и панелей", "Card and panel corners"),
        crate::i18n::tr("Влияет на карточки, панели и док", "Applies to cards, panels and dock"),
        &mut cfg.app.radius,
        14,
        36,
    );
    range(
        ui,
        crate::i18n::tr("Глубина стекла (Blur)", "Glass blur"),
        crate::i18n::tr("Размытие док-панели, чата и всплывающих окон", "Blur for the dock, chat and pop-ups"),
        &mut cfg.app.glass_blur,
        18,
        32,
    );
    range(
        ui,
        crate::i18n::tr("Интенсивность подсветки обложки", "Cover glow intensity"),
        crate::i18n::tr("Насыщенность фонового свечения от обложки трека", "Strength of the background glow from the cover"),
        &mut cfg.app.ambient_intensity,
        100,
        100,
    );
    ui.add_space(4.);
    heading(ui, crate::i18n::tr("ПРЕСЕТЫ ПЛЕЕРА", "PLAYER PRESETS"));
    let desc = [
        crate::i18n::tr("Полоса, винил и живой фон", "Progress bar, vinyl and live background"),
        crate::i18n::tr("Простой прогресс-бар без визуального шума", "Simple progress bar without distractions"),
        crate::i18n::tr("Крупный винил, крупная обложка и волна", "Large vinyl, large cover and waveform"),
        crate::i18n::tr("Максимум воздуха, тонкая линия и тишина", "Open space and a fine line"),
        crate::i18n::tr("Волна по центру, живой градиент и геометрический гротеск", "Centered waveform, live gradient and geometric sans"),
        crate::i18n::tr("Классический винил, антиква и тёплая витрина", "Classic vinyl, serif type and warm colors"),
    ];
    let area = row(ui, w, 282.);
    let step = (w + 10.) / 2.;
    for (i, (id, name)) in PRESETS.into_iter().enumerate() {
        let name = crate::i18n::label(name);
        let p = area.min + vec2(step * (i % 2) as f32, 95. * (i / 2) as f32);
        let r = rect(p, step - 10., 85.);
        let resp = hit(ui, r, id, "");
        choice(ui, r, &resp, cfg.preset == id, 14);
        bold(
            ui,
            p + vec2(15., 23.),
            name,
            14.,
            c.primary,
            r.width() - 30.,
        );
        let mut job = text::LayoutJob::simple(
            desc[i].into(),
            FontId::proportional(12.),
            c.text,
            r.width() - 30.,
        );
        job.wrap.max_rows = 2;
        let galley = ui.painter().layout_job(job);
        ui.painter().galley(p + vec2(15., 42.), galley, c.text);
        if resp.clicked() {
            cfg.use_preset(id);
        }
    }
    heading(ui, crate::i18n::tr("ПОЛОСА ТРЕКА", "TRACK PROGRESS"));
    let r = row(ui, w, 40.);
    segments(
        ui,
        r,
        "progress",
        &mut cfg.scrubber_style,
        &[
            (Scrubber::Bar, crate::i18n::tr("Обычная полоса", "Standard bar")),
            (Scrubber::Waveform, crate::i18n::tr("Волна (Waveform)", "Waveform")),
            (Scrubber::Minimal, crate::i18n::tr("Тонкая линия", "Thin line")),
        ],
    );
    let mut radius = Some(cfg.layout.cover_radius);
    range(
        ui,
        crate::i18n::tr("Скругление обложки", "Cover corners"),
        crate::i18n::tr("Обложка в полном плеере", "Cover in full player"),
        &mut radius,
        20,
        36,
    );
    cfg.layout.cover_radius = radius.unwrap_or(20);
}

pub(super) fn layout(ui: &mut Ui, cfg: &mut Config, area: &mut Area, has_track: bool) -> bool {
    let c = palette(ui.ctx());
    let w = ui.available_width();
    let step = (w + 8.) / 4.;
    let bounds = row(ui, w, 88.);
    for (i, (a, name)) in Area::ALL.into_iter().enumerate() {
        let name = crate::i18n::label(name);
        let r = rect(
            bounds.min + vec2(step * (i % 4) as f32, 48. * (i / 4) as f32),
            step - 8.,
            40.,
        );
        let resp = hit(ui, r, ("layout-tab", a), "");
        choice(ui, r, &resp, *area == a, 11);
        ui.painter().text(
            r.center(),
            Align2::CENTER_CENTER,
            name,
            font("medium", 13.),
            if a == *area { c.primary } else { c.text },
        );
        if resp.clicked() {
            *area = a;
        }
    }
    ui.add_space(6.);
    let r = row(ui, w, 42.);
    let edit = has_track || *area != Area::Player;
    let live = solid_button(
        ui,
        rect(r.min, 341_f32.min(w), 42.),
        "start-layout",
        icon::CROSSHAIR,
        if edit {
            crate::i18n::tr("Редактировать прямо в приложении", "Edit in the app")
        } else {
            crate::i18n::tr("Выберите трек, чтобы увидеть плеер", "Choose a track to see the player")
        },
        false,
        edit,
    );
    let r = row(ui, w, 43.);
    let (order, hidden) = cfg.parts(*area);
    let name = crate::i18n::format_tr!("Видно {} из {}. Скрытое можно вернуть.", "Showing {} of {}. Hidden blocks can be restored.",
        order.len() - hidden.len(),
        order.len()
    );
    label(ui, r.left_center(), &name, 12., c.text, w - 250.);
    let reset = rect(r.right_center() - vec2(237., 17.), 237., 34.);
    let resp = hit(ui, reset, "reset-placement", "");
    choice(ui, reset, &resp, false, 17);
    glyph(
        ui,
        reset.left_center() + vec2(19., 0.),
        icon::ARROW_COUNTER_CLOCKWISE,
        16.,
        c.primary,
    );
    medium(
        ui,
        reset.left_center() + vec2(34., 0.),
        crate::i18n::tr("Сбросить порядок и видимость", "Reset order and visibility"),
        12.,
        c.primary,
        200.,
    );
    if resp.clicked() {
        *order = area.blocks().iter().map(|(id, _)| id.to_string()).collect();
        hidden.clear();
        cfg.frames.remove(area);
    }
    match area {
        Area::Player => {
            heading(ui, crate::i18n::tr("АКЦЕНТ ПОЛНОГО ПЛЕЕРА", "FULL PLAYER ACCENT"));
            let p = &mut cfg.layout;
            accents(ui, crate::i18n::tr("Как в приложении", "Match app"), &mut p.accent);
            font_select(ui, crate::i18n::tr("Шрифт плеера", "Player font"), &mut p.font_family, crate::i18n::tr("Как в приложении", "Match app"));
            CollapsingHeader::new(crate::i18n::tr("Обложка и дополнительные элементы плеера", "Cover and extra player elements")).show(ui, |ui| {
                heading(ui, crate::i18n::tr("РАСПОЛОЖЕНИЕ ОБЛОЖКИ", "COVER POSITION"));
                let r = row(ui, ui.available_width(), 40.);
                segments(
                    ui,
                    r,
                    "cover-position",
                    &mut p.cover_position,
                    &[
                        (Cover::Left, crate::i18n::tr("Слева", "Left")),
                        (Cover::Right, crate::i18n::tr("Справа", "Right")),
                        (Cover::Center, crate::i18n::tr("По центру", "Center")),
                        (Cover::Ambient, crate::i18n::tr("Фон + компактно", "Compact overlay")),
                    ],
                );
                heading(ui, crate::i18n::tr("ЭЛЕМЕНТЫ ИНТЕРФЕЙСА", "INTERFACE ELEMENTS"));
                toggle(ui, crate::i18n::tr("Виниловая пластинка за обложкой", "Vinyl behind cover"), &mut p.show_vinyl);
                toggle(ui, crate::i18n::tr("Обложка", "Cover"), &mut p.show_cover);
                toggle(ui, crate::i18n::tr("Статус-пилюля AutoMix", "AutoMix status badge"), &mut p.show_automix_pill);
                toggle(ui, crate::i18n::tr("Строка текста в плеере (Whisper Bar)", "Lyrics line (Whisper Bar)"), &mut p.show_whisper_bar);
                toggle(ui, crate::i18n::tr("Подсветка зоны перехода на полосе", "Highlight transition on progress bar"), &mut p.show_transition_tail);
                toggle(
                    ui,
                    crate::i18n::tr("Регулятор громкости в полноэкранном плеере", "Volume slider in full player"),
                    &mut p.show_volume,
                );
                toggle(
                    ui,
                    crate::i18n::tr("Панель за кнопками управления", "Panel behind controls"),
                    &mut p.show_control_panel,
                );
            });
        }
        Area::Home => {
            heading(ui, crate::i18n::tr("АКЦЕНТ ГЛАВНОЙ", "HOME ACCENT"));
            accents(ui, crate::i18n::tr("Как в приложении", "Match app"), &mut cfg.home.accent);
            font_select(
                ui,
                crate::i18n::tr("Шрифт главной", "Home font"),
                cfg.home.font_family.get_or_insert_default(),
                crate::i18n::tr("Как в приложении", "Match app"),
            );
        }
        Area::Sidebar => {
            for (id, name) in [
                ("wave", crate::i18n::tr("Моя волна", "My Wave")),
                ("liked", crate::i18n::tr("Любимое", "Favorites")),
                ("stats", crate::i18n::tr("Статистика", "Statistics")),
            ] {
                let mut visible = cfg.sidebar.visible(id);
                toggle(ui, name, &mut visible);
                visibility(&mut cfg.sidebar.hidden_items, id, visible);
            }
        }
        Area::Dock => {
            for (name, value, default) in [
                (crate::i18n::tr("Действия AutoMix", "AutoMix actions"), &mut cfg.dock.show_mix_controls, true),
                (crate::i18n::tr("«Дальше»", "Up next"), &mut cfg.dock.show_next_preview, false),
                (crate::i18n::tr("Громкость", "Volume"), &mut cfg.dock.show_volume, true),
            ] {
                let mut v = value.unwrap_or(default);
                toggle(ui, name, &mut v);
                if v != value.unwrap_or(default) {
                    *value = Some(v);
                }
            }
        }
        _ => {}
    }
    ui.add_space(10.);
    heading(ui, crate::i18n::tr("БЛОКИ И ПОРЯДОК", "BLOCKS AND ORDER"));
    let titles: Vec<_> = cfg
        .blocks
        .iter()
        .filter(|b| b.area == *area)
        .map(|b| (b.id.clone(), b.title.clone()))
        .collect();
    let (order, hidden) = cfg.parts(*area);
    let mut reordered = false;
    for i in 0..order.len() {
        let id = &order[i];
        let name = area
            .blocks()
            .iter()
            .find(|(key, _)| *key == id)
            .map(|(_, label)| crate::i18n::label(label))
            .or_else(|| {
                titles
                    .iter()
                    .find(|(key, _)| key == id && !key.is_empty())
                    .map(|(_, title)| title.as_str())
            })
            .filter(|title| !title.is_empty())
            .unwrap_or(id);
        let r = row(ui, w, 45.);
        ui.painter().rect_filled(r, 10, c.card);
        let mut visible = !hidden.contains(id);
        if switch(ui, rect(r.min + vec2(14., 11.), 40., 23.), id, &mut visible) {
            if visible || hidden.len() + 1 < order.len() {
                visibility(hidden, id, visible);
            }
        }
        medium(
            ui,
            r.left_center() + vec2(70., 0.),
            name,
            13.5,
            if visible { c.primary } else { c.muted },
            w - 165.,
        );
        if order.len() > 1 {
            for (delta, off, ico) in [(-1, 60., icon::ARROW_UP), (1, 24., icon::ARROW_DOWN)] {
                let Some(j) = i.checked_add_signed(delta).filter(|&j| j < order.len()) else {
                    continue;
                };
                let p = r.right_center() - vec2(off, 0.);
                let resp = hit(
                    ui,
                    Rect::from_center_size(p, Vec2::splat(30.)),
                    ("order", i, delta),
                    crate::i18n::tr("Изменить порядок", "Reorder"),
                );
                glyph(
                    ui,
                    p,
                    ico,
                    16.,
                    if resp.hovered() { c.soft } else { c.text },
                );
                if resp.clicked() {
                    order.swap(i, j);
                    reordered = true;
                    break;
                }
            }
        }
    }
    if reordered {
        cfg.unpin_rows(*area);
    }
    live
}

fn visibility(hidden: &mut Vec<String>, id: &str, visible: bool) {
    if visible {
        hidden.retain(|v| v != id);
    } else if !hidden.iter().any(|k| k == id) {
        hidden.push(id.to_owned());
    }
}

pub(super) fn backdrops(ui: &mut Ui, cfg: &mut Config) {
    let c = palette(ui.ctx());
    let l = &mut cfg.layout;
    toggle(ui, crate::i18n::tr("Показывать фон полного плеера", "Show full player background"), &mut l.show_backdrop);
    ui.add_space(7.);
    let w = ui.available_width();
    let side = (w - 10.) * 0.5;
    let area = row(ui, w, 5. * 167.);
    for (i, (bg, title, subtitle)) in Background::ALL.into_iter().enumerate() {
        let title = crate::i18n::label(title);
        let subtitle = crate::i18n::label(subtitle);
        let p = area.min + vec2(i as f32 % 2. * (side + 10.), (i / 2) as f32 * 167.);
        let r = rect(p, side, 157.);
        if !ui.is_rect_visible(r) {
            continue;
        }
        let active = l.show_backdrop && l.backdrop_style == bg;
        let resp = hit(ui, r, ("backdrop", i), "");
        choice(ui, r, &resp, active, 14);
        preview(ui, rect(p + vec2(15., 13.), side - 30., 79.), bg);
        bold(
            ui,
            p + vec2(15., 112.),
            title,
            14.,
            if active { c.soft } else { c.primary },
            side - 30.,
        );
        label(ui, p + vec2(15., 136.), subtitle, 12., c.text, side - 30.);
        if resp.clicked() {
            l.backdrop_style = bg;
            l.show_backdrop = true;
            cfg.preset = "custom".into();
        }
    }
    let mut v = Some(l.backdrop_reaction);
    range(
        ui,
        crate::i18n::tr("Реакция на музыку", "React to music"),
        crate::i18n::tr("Интенсивность движения при воспроизведении", "Motion intensity during playback"),
        &mut v,
        65,
        100,
    );
    if l.backdrop_reaction != v.unwrap_or(65) {
        l.backdrop_reaction = v.unwrap_or(65);
        cfg.preset = "custom".into();
    }
}

fn preview(ui: &Ui, r: Rect, style: Background) {
    let id = Id::new(("backdrop-preview", style));
    let tex = ui
        .data(|d| d.get_temp::<TextureHandle>(id))
        .unwrap_or_else(|| {
            let mut pixels = Vec::with_capacity(160 * 40);
            for y in 0..40 {
                for x in 0..160 {
                    let u = x as f32 / 160.;
                    let v = y as f32 / 40.;
                    let glow =
                        |x: f32, y: f32| (1. - ((u - x) * 1.32).hypot((v - y) * 0.89)).max(0.);
                    let c = match style {
                        Background::Amoled => blend(Color32::BLACK, rgb(0x173b38), glow(0.25, 1.1)),
                        Background::Cover => blend(
                            blend(rgb(0x553643), rgb(0x181d38), (u + v) * 0.5),
                            rgb(0xb37362),
                            glow(0.25, 0.15),
                        ),

                        Background::Spectrum => blend(
                            rgb(if x % 8 < 3 { 0x2d5a5d } else { 0x152428 }),
                            rgb(0x11493e),
                            v * v,
                        ),
                        Background::Aurora => blend(
                            blend(rgb(0x101d24), rgb(0x364e81), glow(1., -0.18)),
                            rgb(0x72b5ad),
                            glow(0.45, -0.06),
                        ),
                        _ => blend(
                            blend(rgb(0x202534), rgb(0x603661), (u + v) * 0.5),
                            rgb(0x57878c),
                            glow(0.3, 0.29),
                        ),
                    };
                    pixels.push(c);
                }
            }
            let tex = ui.ctx().load_texture(
                "Backdrop preview",
                ColorImage {
                    size: [160, 40],
                    pixels,
                },
                TextureOptions::LINEAR,
            );
            ui.data_mut(|d| d.insert_temp(id, tex.clone()));
            tex
        });
    Image::new(&tex).corner_radius(9).paint_at(ui, r);
}
