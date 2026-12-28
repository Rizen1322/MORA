use super::*;
mod blocks;
mod config;
pub(in crate::ui) mod css;
mod fields;
pub(super) mod glass;
mod grid;
pub(super) use grid::BlockFrame;
mod live;
pub(super) use live::{mark, mark_grid, prepare_layout};
mod styles;
mod widgets;
pub(super) use config::Area;
pub(super) use config::*;
pub(super) use widgets::Plugin;

#[derive(Default, Clone, Copy, PartialEq, Eq, Hash)]
enum Tab {
    #[default]
    Style,
    Layout,
    Backdrops,
    Code,
    Plugins,
}

#[derive(Default)]
pub(super) struct Editor {
    tab: Tab,
    area: config::Area,
    undo: Vec<Config>,
    redo: Vec<Config>,
    preview: bool,
    code: String,
    message: String,
    message_error: bool,
    include_profile_in_prompt: bool,
    plugin: String,
    plugin_status: String,
    drag: bool,
    glass: glass::Glass,
    live: bool,
    moving: Option<String>,
    resizing: Option<live::Resize>,
    selected: Option<String>,
}

impl Mora {
    pub(super) fn open_appearance(&mut self) {
        self.shell.editor = Some(Editor {
            area: if self.shell.full {
                config::Area::Player
            } else if self.page == Page::Online(Catalog::Wave) {
                config::Area::Wave
            } else {
                config::Area::Home
            },
            ..Default::default()
        });
    }

    pub(crate) fn appearance_panel(&mut self, ctx: &Context) {
        if ctx.input_mut(|i| i.consume_key(Modifiers::COMMAND | Modifiers::SHIFT, Key::Comma)) {
            if self.shell.editor.is_some() {
                self.shell.editor = None;
                self.save_settings();
                return;
            }
            self.open_appearance();
        }
        let Some(editor) = &mut self.shell.editor else {
            return;
        };
        if editor.live {
            editor.live_layout(ctx, &mut self.shell.appearance);
            if !editor.live {
                self.save_settings();
            }
            return;
        }
        let current = palette(ctx);
        let key = Id::new("mora-palette");
        ctx.data_mut(|d| d.insert_temp(key, glass::colors()));
        let close = editor.show(
            ctx,
            &mut self.shell.appearance,
            &mut self.shell.plugins,
            self.player.current().is_some(),
        );
        ctx.data_mut(|d| d.insert_temp(key, current));
        if editor.live {
            editor.glass = Default::default();
            editor.selected = None;
            self.shell.full = editor.area == Area::Player;
            self.shell.queue = false;
            match editor.area {
                Area::Home => self.navigate(Page::Home),
                Area::Wave => self.navigate(Page::Online(Catalog::Wave)),
                Area::Sidebar => self.shell.collapsed = false,
                _ => {}
            }
        }
        if close {
            self.shell.editor = None;
            self.save_settings();
        }
    }
}

impl Shell {
    pub(crate) fn plugin_settings(&self) -> serde_json::Value {
        serde_json::json!(&self.plugins)
    }
}

impl Editor {
    fn show(
        &mut self,
        ctx: &Context,
        config: &mut Config,
        plugins: &mut Vec<Plugin>,
        has_track: bool,
    ) -> bool {
        let c = palette(ctx);
        let width = (ctx.screen_rect().width() - 44.).clamp(240., 760.);
        let height = (ctx.screen_rect().height() * 0.86).clamp(330., 720.);
        if self.preview {
            self.glass = Default::default();
            eframe::egui::Area::new(Id::new("return-editor"))
                .anchor(Align2::CENTER_TOP, vec2(0., 49.))
                .order(Order::Foreground)
                .show(ctx, |ui| {
                    let r = row(ui, 208., 36.);
                    if solid_button(
                        ui,
                        r,
                        "return",
                        icon::PAINT_BRUSH,
                        crate::i18n::tr("Вернуться в редактор", "Back to editor"),
                        true,
                        true,
                    ) {
                        self.preview = false;
                    }
                });
            if ctx.input_mut(|i| i.consume_key(Modifiers::NONE, Key::Escape)) {
                self.preview = false;
            }
            return false;
        }
        let id = Id::new("appearance-editor");
        if self
            .glass
            .prepare(ctx, id, config.app.glass_blur.unwrap_or(10))
        {
            return false;
        }
        let before = config.clone();
        let mut history = false;
        let mut close = false;
        let frame = Frame::NONE
            .fill(c.bg)
            .corner_radius(22)
            .shadow(epaint::Shadow {
                offset: [0, 28],
                blur: 80,
                spread: 0,
                color: Color32::from_black_alpha(153),
            })
            .stroke(Stroke::new(1_f32, c.accent.gamma_multiply(0.33)));
        let response = Modal::new(id)
            .frame(frame)
            .backdrop_color(Color32::from_rgba_unmultiplied(3, 6, 8, 194))
            .show(ctx, |ui| {
                ui.set_width(width);
                ui.visuals_mut().dark_mode = true;
                ui.visuals_mut().override_text_color = Some(c.primary);
                ui.visuals_mut().selection.bg_fill = c.accent.gamma_multiply(0.4);
                ui.visuals_mut().extreme_bg_color = rgb(0x080c0f);
                ui.spacing_mut().item_spacing.y = 0.;
                let head = row(ui, width, 106.);
                let p = head.min + vec2(22., 32.);
                bold(
                    ui,
                    p,
                    crate::i18n::tr("Оформление приложения", "App appearance"),
                    18.,
                    c.primary,
                    width - 142.,
                );
                if width > 430. {
                    let badge = rect(p + vec2(244., -10.), 27., 21.);
                    ui.painter()
                        .rect_filled(badge, 6, c.accent.gamma_multiply(0.15));
                    bold(
                        ui,
                        badge.left_center() + vec2(6., 0.),
                        "V2",
                        10.5,
                        c.soft,
                        23.,
                    );
                }
                label(
                    ui,
                    p + vec2(0., 35.),
                    crate::i18n::tr(
                        "Открыть редактор в любой момент · Ctrl+Shift+,",
                        "Open editor anytime · Ctrl+Shift+,",
                    ),
                    12.,
                    c.text,
                    width - 150.,
                );
                let eye = head.right_center() - vec2(84., 0.);
                let peek = icon_button(
                    ui,
                    eye,
                    crate::i18n::tr("Предпросмотр", "Preview"),
                    icon::EYE,
                    21.,
                    false,
                );
                if peek.hovered() || peek.has_focus() {
                    ui.painter().rect_stroke(
                        Rect::from_center_size(eye, Vec2::splat(44.)),
                        12,
                        Stroke::new(2_f32, c.soft),
                        StrokeKind::Inside,
                    );
                }
                if peek.clicked() {
                    self.preview = true;
                }
                if icon_button(
                    ui,
                    head.right_center() - vec2(41., 0.),
                    crate::i18n::tr("Закрыть", "Close"),
                    icon::X,
                    22.,
                    false,
                )
                .clicked()
                {
                    close = true;
                }
                ui.painter()
                    .hline(head.x_range(), head.bottom(), Stroke::new(1_f32, c.line));
                let tabs = row(ui, width, 53.);
                self.tabs(ui, tabs);
                let bounds = row(ui, width, height - 227.);
                ui.scope_builder(UiBuilder::new().max_rect(bounds), |ui| {
                    ui.set_clip_rect(bounds);
                    ScrollArea::vertical()
                        .id_salt(("editor", self.tab))
                        .auto_shrink(false)
                        .show(ui, |ui| {
                            let r = ui.max_rect();
                            let content = rect(r.min + vec2(22., 0.), width - 46., bounds.height());
                            ui.scope_builder(UiBuilder::new().max_rect(content), |ui| {
                                ui.set_width(content.width());
                                ui.spacing_mut().item_spacing = vec2(9., 7.);
                                ui.add_space(16.);
                                match self.tab {
                                    Tab::Style => styles::style(ui, config),
                                    Tab::Layout => {
                                        self.live =
                                            styles::layout(ui, config, &mut self.area, has_track)
                                    }
                                    Tab::Backdrops => styles::backdrops(ui, config),
                                    Tab::Code => self.code_editor(ui, config),
                                    Tab::Plugins => self.plugins(ui, plugins),
                                }
                                ui.add_space(20.);
                            });
                        });
                });
                let footer = row(ui, width, 68.);
                ui.painter()
                    .hline(footer.x_range(), footer.top(), Stroke::new(1_f32, c.line));
                let p = footer.left_center();
                for (name, ico, offset, redo) in [
                    (
                        crate::i18n::tr("Отменить", "Undo"),
                        icon::ARROW_COUNTER_CLOCKWISE,
                        40.,
                        false,
                    ),
                    (
                        crate::i18n::tr("Вернуть", "Redo"),
                        icon::ARROW_CLOCKWISE,
                        84.,
                        true,
                    ),
                ] {
                    let (from, to) = if redo {
                        (&mut self.redo, &mut self.undo)
                    } else {
                        (&mut self.undo, &mut self.redo)
                    };
                    let point = p + vec2(offset, 0.);
                    if from.is_empty() {
                        glyph(ui, point, ico, 16., c.muted.gamma_multiply(0.5));
                    } else if icon_button(ui, point, name, ico, 17., false).clicked()
                        && let Some(last) = from.pop()
                    {
                        to.push(std::mem::replace(config, last));
                        history = true;
                    }
                }
                if solid_button(
                    ui,
                    rect(footer.center() - vec2(69., 17.), 138., 34.),
                    "reset-config",
                    icon::ARROW_COUNTER_CLOCKWISE,
                    crate::i18n::tr("Сбросить всё", "Reset all"),
                    false,
                    true,
                ) {
                    *config = Config::default();
                    config.normalize();
                }
                if solid_button(
                    ui,
                    rect(footer.right_center() - vec2(94., 17.), 72., 34.),
                    "editor-done",
                    "",
                    crate::i18n::tr("Готово", "Done"),
                    true,
                    true,
                ) {
                    close = true
                }
            });
        self.remember(ctx, config, before, history);
        close || response.should_close()
    }

    fn remember(&mut self, ctx: &Context, config: &Config, before: Config, history: bool) {
        let dragging = ctx.input(|i| i.pointer.is_decidedly_dragging());
        let changed = before != *config;
        if changed && !history && !self.drag {
            if self.undo.len() >= 32 {
                self.undo.remove(0);
            }
            self.undo.push(before);
            self.redo.clear();
        }
        self.drag = dragging && (self.drag || changed);
    }

    fn tabs(&mut self, ui: &mut Ui, r: Rect) {
        let c = palette(ui.ctx());
        ui.painter()
            .hline(r.x_range(), r.bottom(), Stroke::new(1_f32, c.line));
        let mut p = r.min + vec2(22., 13.);
        for (tab, name, ico, w) in [
            (
                Tab::Style,
                crate::i18n::tr("Стиль", "Style"),
                icon::PAINT_BRUSH,
                91.,
            ),
            (
                Tab::Layout,
                crate::i18n::tr("Редактор макета", "Layout editor"),
                icon::SLIDERS,
                156.,
            ),
            (
                Tab::Backdrops,
                crate::i18n::tr("Фоны", "Backdrops"),
                icon::SPARKLE,
                87.,
            ),
            (Tab::Code, "CSS / JSON", icon::CODE, 117.),
            (
                Tab::Plugins,
                crate::i18n::tr("Плагины", "Plugins"),
                icon::PUZZLE_PIECE,
                109.,
            ),
        ] {
            let area = rect(p, w, 40.);
            let resp = hit(ui, area, ("theme", tab), "");
            let active = self.tab == tab;
            if active {
                ui.painter().rect_filled(
                    area,
                    CornerRadius {
                        nw: 12,
                        ne: 12,
                        sw: 0,
                        se: 0,
                    },
                    c.accent.gamma_multiply(0.15),
                );
                ui.painter().hline(
                    area.x_range(),
                    area.bottom() - 1.,
                    Stroke::new(2_f32, c.accent),
                );
            }
            let color = if active {
                c.soft
            } else if resp.hovered() {
                c.primary
            } else {
                c.muted
            };
            glyph(ui, area.left_center() + vec2(22., 0.), ico, 16., color);
            bold(
                ui,
                area.left_center() + vec2(39., 0.),
                name,
                13.,
                color,
                w - 40.,
            );
            if resp.clicked() && self.tab != tab {
                self.tab = tab;
                self.message.clear();
                self.message_error = false;
            }
            p.x += w + 4.;
        }
    }

    fn code_editor(&mut self, ui: &mut Ui, cfg: &mut Config) {
        let c = palette(ui.ctx());
        let w = ui.available_width();
        Frame::NONE
            .fill(c.panel)
            .corner_radius(16)
            .stroke(Stroke::new(1_f32, c.accent.gamma_multiply(0.28)))
            .inner_margin(16)
            .show(ui, |ui| {
                ui.set_width((w - 32.).max(1.));
                ui.spacing_mut().item_spacing.y = 8.;
                ui.label(
                    RichText::new(crate::i18n::tr(
                        "Оформление через нейросеть",
                        "AI-assisted styling",
                    ))
                    .strong()
                    .size(15.)
                    .color(c.primary),
                );
                ui.label(
                    RichText::new(crate::i18n::tr(
                        "1. Скопируйте промпт и опишите желаемый стиль в любом ИИ-чате.\n2. Вставьте полученный CSS или JSON в поле ниже.\n3. Нажмите «Проверить» или «Применить» (поддерживаются блоки ```css / ```json).",
                        "1. Copy the prompt and describe the desired style in any AI chat.\n2. Paste the resulting CSS or JSON below.\n3. Click \"Validate\" or \"Apply\" (```css / ```json code blocks are supported).",
                    ))
                    .size(12.5)
                    .color(c.text),
                );
                ui.checkbox(
                    &mut self.include_profile_in_prompt,
                    crate::i18n::tr(
                        "Прикрепить текущий профиль к промпту",
                        "Attach current profile to prompt",
                    ),
                );
                let btn_w = (ui.available_width()).min(286.);
                let r = row(ui, btn_w, 36.);
                if solid_button(
                    ui,
                    r,
                    "copy-ai-prompt",
                    icon::SPARKLE,
                    crate::i18n::tr("Скопировать промпт для нейросети", "Copy AI prompt"),
                    true,
                    true,
                ) {
                    let mut prompt = String::from(crate::i18n::tr(AI_STYLE_PROMPT, AI_STYLE_PROMPT_EN));
                    if self.include_profile_in_prompt
                        && let Ok(json) = serde_json::to_string_pretty(cfg)
                    {
                        prompt.push_str(crate::i18n::tr("\n\nТЕКУЩИЙ ПРОФИЛЬ ПОЛЬЗОВАТЕЛЯ:\n", "\n\nCURRENT USER PROFILE:\n"));
                        prompt.push_str(&json);
                    }
                    ui.ctx().copy_text(prompt);
                    self.message = crate::i18n::tr(
                        "Промпт для нейросети скопирован в буфер обмена",
                        "AI prompt copied to clipboard",
                    )
                    .into();
                    self.message_error = false;
                }
            });

        ui.add_space(6.);
        ui.horizontal_wrapped(|ui| {
            if ui
                .button(crate::i18n::tr("Загрузить текущий JSON", "Load current JSON"))
                .clicked()
            {
                self.code = serde_json::to_string_pretty(cfg).unwrap_or_default();
                self.message.clear();
                self.message_error = false;
            }
            if ui
                .button(crate::i18n::tr("Открыть CSS", "Open CSS"))
                .clicked()
            {
                self.code = cfg.custom_css.clone();
                self.message.clear();
                self.message_error = false;
            }
            if ui
                .button(crate::i18n::tr("Скопировать профиль", "Copy profile"))
                .clicked()
            {
                ui.ctx()
                    .copy_text(serde_json::to_string_pretty(cfg).unwrap_or_default());
                self.message =
                    crate::i18n::tr("Профиль скопирован", "Profile copied").into();
                self.message_error = false;
            }
        });
        ui.add(
            TextEdit::multiline(&mut self.code)
                .font(TextStyle::Monospace)
                .desired_rows(12)
                .desired_width(ui.available_width())
                .char_limit(262144)
                .hint_text(":root { --accent: #ff6b8b; --bg: #0c0e14; --mora-radius: 16px; }"),
        );
        ui.horizontal_wrapped(|ui| {
            if ui
                .button(crate::i18n::tr("Применить", "Apply"))
                .clicked()
            {
                match import_style(&self.code, cfg) {
                    Ok(0) => {
                        self.message =
                            crate::i18n::tr("Стиль применён", "Style applied").into();
                        self.message_error = false;
                    }
                    Ok(n) => {
                        let details = css::Rules::parse(&cfg.custom_css).skipped_items;
                        self.message = if details.is_empty() {
                            format!(
                                "{}: {n}",
                                crate::i18n::tr(
                                    "Стиль применён частично. Пропущено правил и свойств",
                                    "Style partially applied. Skipped rules/properties",
                                )
                            )
                        } else {
                            format!(
                                "{} ({n}): {}",
                                crate::i18n::tr(
                                    "Стиль применён частично (пропущено)",
                                    "Style partially applied (skipped)",
                                ),
                                details.join(", ")
                            )
                        };
                        self.message_error = false;
                    }
                    Err(e) => {
                        self.message = e.into();
                        self.message_error = true;
                    }
                }
            }
            if ui
                .button(crate::i18n::tr("Проверить", "Validate"))
                .clicked()
            {
                match inspect_style(&self.code) {
                    Ok((0, kind)) => {
                        self.message = format!(
                            "{} ({kind})",
                            crate::i18n::tr("Проверка пройдена", "Validation passed")
                        );
                        self.message_error = false;
                    }
                    Ok((n, kind)) => {
                        let details = css::Rules::parse(&self.code).skipped_items;
                        self.message = if details.is_empty() {
                            format!(
                                "{kind}: {} — {n}",
                                crate::i18n::tr(
                                    "будет пропущено правил/свойств",
                                    "rules/properties will be skipped",
                                )
                            )
                        } else {
                            format!(
                                "{kind}: {} {n} ({})",
                                crate::i18n::tr("будет пропущено", "will be skipped"),
                                details.join(", ")
                            )
                        };
                        self.message_error = false;
                    }
                    Err(e) => {
                        self.message = e.into();
                        self.message_error = true;
                    }
                }
            }
            ui.checkbox(
                &mut cfg.css_enabled,
                crate::i18n::tr("Использовать CSS", "Use CSS"),
            );
            if ui
                .button(crate::i18n::tr("Удалить CSS", "Delete CSS"))
                .clicked()
            {
                cfg.custom_css.clear();
                self.code.clear();
                self.message.clear();
                self.message_error = false;
            }
        });
        if !self.message.is_empty() {
            ui.label(
                RichText::new(&self.message)
                    .size(12.5)
                    .color(if self.message_error { c.glow } else { c.soft }),
            );
        }
    }
}

const AI_STYLE_PROMPT_EN: &str = r##"Design a theme for the native MORA desktop music player (Rust / egui, appearance editor V2).
Follow the user's style request below. Return ONLY CSS or a MORA V2 JSON profile, with no explanation.

CSS for colors, themes and corner radii
- Selectors: :root, html, body, .app, .home-page, .full-player, .player, .sidebar, .dock, .wave-page, :root[data-theme="dark"], :root[data-theme="amoled"], :root[data-theme="light"], :root[data-theme="dynamic"].
- Colors (#rgb/#rrggbb/#rrggbbaa, rgb(), rgba(), hsl(), hsla(), var(--...)):
  --accent (primary accent), --accent-soft (soft text/accent), --on-accent (accent button text), --glow (glow/errors),
  --bg (background, alias background-color), --line (borders, alias border-color),
  --text (primary, alias color), --text-2 (secondary), --text-3 (muted, alias --muted),
  --surface-1 (cards, alias --card), --surface-2 (panels, alias --panel), --surface-3 (controls), --surface-4 (hover).
- Radii (px or rem, 0..36px): --mora-radius (cards/panels), --radius-art (covers).
- The renderer ignores other selectors, gradients, shadows, fonts, @keyframes, url(), display, position and padding. Omit these.

MORA V2 JSON profile for layouts, player backgrounds, fonts and blocks
Required field "version": 2. Optional camelCase fields:
- "preset": "studio" | "yandex-clean" | "vinyl-club" | "minimal" | "neon-studio" | "warm-analog"
- "scrubberStyle": "bar" | "waveform" | "minimal"
- "layout": {
    "coverPosition": "left" | "right" | "center" | "ambient",
    "coverRadius": 0..36,
    "showCover": bool, "showVinyl": bool, "showAutomixPill": bool, "showBackdrop": bool,
    "backdropStyle": "shader" | "cover" | "amoled" | "spectrum" | "aurora" | "gradient-ascii" | "neon-glyphs" | "pattern-waves" | "micro-slats",
    "backdropReaction": 0..100, "showVolume": bool, "showControlPanel": bool,
    "fontFamily": "inherit" | "system" | "grotesk" | "mono" | "serif",
    "accent": "#rrggbb"
  }
- "app": { "fontFamily": "inherit"|"system"|"grotesk"|"mono"|"serif", "radius": 0..36, "glassBlur": 0..32, "ambientIntensity": 0..100 }
- "customVars": { "--accent": "#...", ... }, "customCss": "...", "cssEnabled": true

USER REQUEST:
"##;

const AI_STYLE_PROMPT: &str = r##"Ты дизайнер темы для нативного десктопного музыкального плеера MORA (Rust / egui, редактор оформления V2).
Ниже пользователь опишет желаемый стиль. Верни ТОЛЬКО один готовый результат — либо чистый CSS, либо JSON-профиль MORA V2, без пояснений.

ФОРМАТ 1 — CSS (если просят цвета, тему, скругления или палитру):
- Поддерживаемые селекторы: :root, html, body, .app, .home-page, .full-player, .player, .sidebar, .dock, .wave-page, :root[data-theme="dark"], :root[data-theme="amoled"], :root[data-theme="light"], :root[data-theme="dynamic"].
- Поддерживаемые переменные цветов (HEX #rgb/#rrggbb/#rrggbbaa, rgb(), rgba(), hsl(), hsla(), var(--...)):
  --accent (основной акцент), --accent-soft (мягкий текст/акцент), --on-accent (текст на акцентных кнопках), --glow (свечение/ошибки),
  --bg (общий фон, алиас background-color), --line (границы, алиас border-color),
  --text (основной текст, алиас color), --text-2 (вторичный текст), --text-3 (приглушённый текст, алиас --muted),
  --surface-1 (карточки, алиас --card), --surface-2 (панели, алиас --panel), --surface-3 (контролы), --surface-4 (hover).
- Поддерживаемые радиусы (в px или rem, 0..36px): --mora-radius (скругление карточек/панелей), --radius-art (скругление обложек).
- НЕ используй произвольные селекторы, градиенты, тени, шрифты, @keyframes, url(), display/position/padding — они не выполняются в нативном рендерере.

ФОРМАТ 2 — JSON-профиль MORA V2 (если просят изменить ещё и макет, фон плеера, шрифты или блоки):
Обязательно "version": 2. Поля (все необязательные, camelCase):
- "preset": "studio" | "yandex-clean" | "vinyl-club" | "minimal" | "neon-studio" | "warm-analog"
- "scrubberStyle": "bar" | "waveform" | "minimal"
- "layout": {
    "coverPosition": "left" | "right" | "center" | "ambient",
    "coverRadius": 0..36,
    "showCover": bool, "showVinyl": bool, "showAutomixPill": bool, "showBackdrop": bool,
    "backdropStyle": "shader" | "cover" | "amoled" | "spectrum" | "aurora" | "gradient-ascii" | "neon-glyphs" | "pattern-waves" | "micro-slats",
    "backdropReaction": 0..100, "showVolume": bool, "showControlPanel": bool,
    "fontFamily": "inherit" | "system" | "grotesk" | "mono" | "serif",
    "accent": "#rrggbb"
  }
- "app": { "fontFamily": "inherit"|"system"|"grotesk"|"mono"|"serif", "radius": 0..36, "glassBlur": 0..32, "ambientIntensity": 0..100 }
- "customVars": { "--accent": "#...", ... }, "customCss": "...", "cssEnabled": true

ЗАПРОС ПОЛЬЗОВАТЕЛЯ:
"##;

fn inspect_style(s: &str) -> Result<(usize, &'static str), &'static str> {
    let s = css::strip_code_fence(s);
    if s.len() > 256 * 1024 {
        return Err(crate::i18n::tr("Профиль больше 256 КБ", "Profile exceeds 256 KB"));
    }
    if !s.starts_with('{') {
        let rules = css::Rules::parse(s);
        if rules.is_empty() {
            return Err(crate::i18n::tr("Нет поддерживаемых цветов или радиусов CSS.", "No supported CSS colors or radii."));
        }
        return Ok((rules.skipped, "CSS"));
    }
    let raw: serde_json::Value = serde_json::from_str(s).map_err(|_| crate::i18n::tr("Проверьте синтаксис JSON", "Check JSON syntax"))?;
    if raw["version"] != 2 {
        return Err(crate::i18n::tr("Нужен профиль MORA версии 2", "A MORA v2 profile is required"));
    }
    let mut profile: Config =
        serde_json::from_value(raw).map_err(|_| crate::i18n::tr("Неизвестный параметр в профиле", "Unknown profile parameter"))?;
    profile.normalize();
    Ok((css::Rules::parse(&profile.custom_css).skipped, "JSON V2"))
}

fn import_style(s: &str, cfg: &mut Config) -> Result<usize, &'static str> {
    let s = css::strip_code_fence(s);
    if s.len() > 256 * 1024 {
        return Err(crate::i18n::tr("Профиль больше 256 КБ", "Profile exceeds 256 KB"));
    }
    if !s.starts_with('{') {
        let rules = css::Rules::parse(s);
        if rules.is_empty() {
            return Err(crate::i18n::tr("Нет поддерживаемых цветов или радиусов CSS. Текущий стиль сохранён.", "No supported CSS colors or radii. Current style kept."));
        }
        cfg.custom_css = s.into();
        cfg.css_enabled = true;
        return Ok(rules.skipped);
    }
    let raw: serde_json::Value = serde_json::from_str(s).map_err(|_| crate::i18n::tr("Проверьте синтаксис JSON", "Check JSON syntax"))?;
    if raw["version"] != 2 {
        return Err(crate::i18n::tr("Нужен профиль MORA версии 2", "A MORA v2 profile is required"));
    }
    let mut profile: Config =
        serde_json::from_value(raw).map_err(|_| crate::i18n::tr("Неизвестный параметр в профиле", "Unknown profile parameter"))?;
    profile.normalize();
    *cfg = profile;
    Ok(css::Rules::parse(&cfg.custom_css).skipped)
}
