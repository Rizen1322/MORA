use super::*;
use crate::store::Playlist;

pub struct Shell {
    history: Vec<Page>,
    cursor: usize,
    pub(super) playlists: Vec<Playlist>,
    pub(super) collection: collection::Browser,
    pub(crate) hidden: std::collections::HashSet<String>,
    pub(super) focus_search: bool,
    pub(super) last_source: Catalog,
    pub collapsed: bool,
    pub queue: bool,
    pub full: bool,
    pub(super) tint: Color32,
    pub(super) home: home::Home,
    pub(super) wave_autostart: bool,
    pub(super) wave_details: bool,
    pub home_stamp: Option<(usize, usize, i64)>,
}

impl Shell {
    pub fn new(db: &store::Store, settings: &serde_json::Value) -> Self {
        Self {
            history: vec![Page::Home],
            cursor: 0,
            playlists: db.playlists().unwrap_or_default(),
            collection: Default::default(),
            hidden: db.hidden_tracks().unwrap_or_default(),
            focus_search: false,
            last_source: Catalog::YouTube,
            collapsed: settings["sidebarCollapsed"] == true,
            queue: false,
            full: false,
            tint: PANEL,
            home: Default::default(),
            wave_autostart: false,
            wave_details: false,
            home_stamp: None,
        }
    }

    pub fn navigate(&mut self, from: Page, to: Page) {
        if let Page::Online(kind) = to
            && kind != Catalog::Wave
        {
            self.last_source = kind;
        }
        if from != to {
            self.focus_search = false;
            self.wave_autostart = false;
            self.collection = Default::default();
        }
        if Some(&to) == self.history.get(self.cursor) {
            return;
        }
        self.history.truncate(self.cursor + 1);
        self.history.push(to);
        if self.history.len() > 64 {
            self.history.remove(0);
        }
        self.cursor = self.history.len() - 1;
    }
}

impl Mora {
    fn history_step(&mut self, forward: bool) {
        let i = if forward {
            self.shell.cursor + 1
        } else {
            self.shell.cursor.saturating_sub(1)
        };
        if let Some(page) = self.shell.history.get(i).copied() {
            self.shell.cursor = i;
            self.navigate(page)
        }
    }

    fn search_music(&mut self) {
        if !matches!(self.page, Page::Spotify | Page::Online(_))
            || self.page == Page::Online(Catalog::Wave)
        {
            self.navigate(Page::Online(self.shell.last_source));
        }
        self.shell.focus_search = true;
    }

    pub fn draw(&mut self, ctx: &Context) {
        if ctx.input_mut(|i| i.consume_key(Modifiers::COMMAND, Key::F)) {
            if matches!(self.page, Page::Favorites | Page::Library) {
                self.shell.focus_search = true
            } else {
                self.search_music();
            }
        }
        if !ctx.wants_keyboard_input() {
            if ctx.input_mut(|i| i.consume_key(Modifiers::NONE, Key::Slash)) {
                self.search_music();
            }
            if ctx.input_mut(|i| i.consume_key(Modifiers::ALT, Key::ArrowLeft))
                || ctx.input(|i| i.pointer.button_clicked(PointerButton::Extra1))
            {
                self.history_step(false);
            }
            if ctx.input_mut(|i| i.consume_key(Modifiers::ALT, Key::ArrowRight))
                || ctx.input(|i| i.pointer.button_clicked(PointerButton::Extra2))
            {
                self.history_step(true);
            }
            if !self.lyrics.open
                && !self.sound_open
                && ctx.input_mut(|i| i.consume_key(Modifiers::NONE, Key::Escape))
            {
                if self.shell.full {
                    self.shell.full = false;
                } else {
                    self.shell.queue = false;
                }
            }
        }
        self.shell.tint = artwork_tint(ctx, self.player.current());
        let w = ctx.screen_rect().width();
        if self.shell.full && self.player.current().is_some() {
            self.full_player(ctx);
            resize(ctx);
            return;
        }
        self.shell.full = false;
        let sidebar = if self.shell.collapsed || (self.shell.queue && w < 1170.) {
            0.
        } else if w < 1050. {
            200.
        } else {
            232.
        };
        TopBottomPanel::top("titlebar")
            .exact_height(40.)
            .frame(Frame::NONE.fill(BG))
            .show(ctx, |ui| {
                self.titlebar(ui, sidebar);
            });
        TopBottomPanel::bottom("transport")
            .exact_height(86.)
            .frame(Frame::NONE.fill(BG))
            .show(ctx, |ui| {
                self.transport(ui);
            });
        if sidebar > 0. {
            SidePanel::left("sidebar")
                .exact_width(sidebar)
                .resizable(false)
                .show_separator_line(false)
                .frame(Frame::NONE.fill(BG))
                .show(ctx, |ui| self.sidebar(ui));
        }
        if self.shell.queue {
            SidePanel::right("queue-panel")
                .exact_width((w * 0.275).clamp(312., 398.))
                .resizable(false)
                .show_separator_line(false)
                .frame(Frame::NONE.fill(BG).inner_margin(Margin {
                    left: 0,
                    right: 10,
                    top: 0,
                    bottom: 6,
                }))
                .show(ctx, |ui| self.queue_panel(ui));
        }
        CentralPanel::default()
            .frame(Frame::NONE.fill(BG).inner_margin(Margin {
                left: if sidebar == 0. { 10 } else { 0 },
                right: 10,
                top: 0,
                bottom: 6,
            }))
            .show(ctx, |ui| {
                let panel = ui.max_rect();
                surface(ui, panel, self.shell.tint, false);
                let area = panel.shrink2(vec2(5., 10.));
                ui.scope_builder(UiBuilder::new().max_rect(area), |ui| {
                    ui.set_clip_rect(area);
                    let name = if self.page == Page::Library {
                        format!(
                            "{:?}-{:?}",
                            self.shell.collection.tab, self.shell.collection.group
                        )
                    } else if self.page == Page::Spotify {
                        format!("{:?}", self.sp.current)
                    } else {
                        String::new()
                    };
                    ScrollArea::vertical()
                        .id_salt(("main-page", self.page, name))
                        .auto_shrink(false)
                        .show(ui, |ui| {
                            let panel = ui.max_rect();
                            let pad = if panel.width() < 620. { 17. } else { 41. };
                            let limit = if self.page == Page::Home { 908. } else { 1450. };
                            let width = (panel.width() - pad * 2. - 8.).min(limit);
                            let top =
                                panel.min + vec2(((panel.width() - width - 8.) * 0.5).round(), 26.);
                            let bounds = rect(top, width, panel.height().max(0.));
                            ui.scope_builder(UiBuilder::new().max_rect(bounds), |ui| {
                                ui.set_width(width);
                                if let Some(job) = self.imports.front() {
                                    ui.label(format!("Импортировано треков · {}", job.count));
                                }
                                if !self.player.error.is_empty() {
                                    ui.horizontal_wrapped(|ui| {
                                        if ui.small_button(icon::X).clicked() {
                                            self.player.error.clear();
                                        }
                                        ui.colored_label(
                                            Color32::from_rgb(255, 149, 133),
                                            &self.player.error,
                                        );
                                    });
                                }
                                match self.page {
                                    Page::Home => self.home(ui),
                                    Page::Library | Page::Favorites => self.collection_page(ui),
                                    Page::Stats => self.stats(ui),
                                    Page::Settings => self.settings_page(ui),
                                    Page::Import => self.import_page(ui),
                                    Page::Online(Catalog::Wave) => self.wave_page(ui),
                                    _ => self.browser(ui),
                                }
                                ui.add_space(28.);
                            });
                        });
                });
            });
        resize(ctx);
    }

    fn titlebar(&mut self, ui: &mut Ui, sidebar: f32) {
        let r = ui.max_rect();
        window_bar(ui, r);
        let p = r.left_center();
        if icon_button(
            ui,
            p + vec2(28., 0.),
            if sidebar > 0. {
                "Скрыть меню"
            } else {
                "Показать меню"
            },
            icon::SIDEBAR_SIMPLE,
            18.,
            sidebar > 0.,
        )
        .clicked()
        {
            self.shell.collapsed = sidebar > 0.;
            if !self.shell.collapsed && r.width() < 1170. {
                self.shell.queue = false;
            }
            self.save_settings();
        }
        for (x, icon, tip, forward, enabled) in [
            (62., icon::CARET_LEFT, "Назад", false, self.shell.cursor > 0),
            (
                96.,
                icon::CARET_RIGHT,
                "Вперёд",
                true,
                self.shell.cursor + 1 < self.shell.history.len(),
            ),
        ] {
            let at = p + vec2(x, 0.);
            if enabled {
                if icon_button(ui, at, tip, icon, 16., false).clicked() {
                    self.history_step(forward);
                }
            } else {
                glyph(ui, at, icon, 16., Color32::from_gray(72));
            }
        }
        let search = rect(
            r.min + vec2((sidebar + 46.).max(122.), 4.),
            (r.width() * 0.32).min(300.),
            32.,
        );
        let resp = hit(ui, search, "title-search", "Поиск музыки · /");
        ui.painter().rect(
            search,
            16,
            wash(if resp.hovered() { 24 } else { 15 }),
            Stroke::new(1_f32, LINE),
            StrokeKind::Inside,
        );
        glyph(
            ui,
            search.left_center() + vec2(19., 0.),
            icon::MAGNIFYING_GLASS,
            14.,
            TEXT,
        );
        label(
            ui,
            search.left_center() + vec2(35., 0.),
            "Поиск музыки",
            13.,
            TEXT,
            search.width() - 66.,
        );
        let shortcut =
            Rect::from_center_size(search.right_center() - vec2(17., 0.), vec2(21., 20.));
        ui.painter().rect(
            shortcut,
            6,
            Color32::from_rgb(35, 38, 44),
            Stroke::new(1_f32, wash(42)),
            StrokeKind::Inside,
        );
        glyph(ui, shortcut.center(), "/", 12., TEXT);
        if resp.clicked() {
            self.search_music();
        }
    }

    fn sidebar(&mut self, ui: &mut Ui) {
        let r = ui.max_rect();
        let p = r.min;
        let width = r.width() - 28.;
        Image::new(include_image!("../../../web/public/logo-mark.png"))
            .paint_at(ui, rect(p + vec2(24., 6.), 36., 25.));
        line(
            ui,
            p + vec2(71., 19.),
            "MORA",
            font("display", 18.),
            WHITE,
            108.,
        );
        if hit(ui, rect(p + vec2(14., 0.), width, 40.), "logo", "Главная").clicked() {
            self.navigate(Page::Home)
        }
        let nav = rect(p + vec2(0., 51.), r.width(), r.height() - 112.);
        ui.scope_builder(UiBuilder::new().max_rect(nav), |ui| {
            ui.set_clip_rect(nav);
            ScrollArea::vertical()
                .id_salt("left-nav")
                .auto_shrink(false)
                .show(ui, |ui| {
                    let h = 430. + (self.shell.playlists.len().max(1) as f32) * 48.;
                    let p = ui.allocate_space(vec2(width, h)).1.min + vec2(14., 12.);
                    medium(ui, p + vec2(12., 174.), "ВАША МУЗЫКА", 11., MUTED, width);
                    let mut next = None;
                    for (y, page, name, ico) in [
                        (0., Page::Home, "Главная", icon::HOUSE),
                        (
                            46.,
                            Page::Online(self.shell.last_source),
                            "Поиск",
                            icon::MAGNIFYING_GLASS,
                        ),
                        (
                            92.,
                            Page::Online(Catalog::Wave),
                            "Моя волна",
                            icon::WAVEFORM,
                        ),
                        (196., Page::Library, "Медиатека", icon::BOOKS),
                        (242., Page::Favorites, "Любимое", icon::HEART),
                        (288., Page::Stats, "Статистика", icon::CHART_BAR),
                    ] {
                        let active = page == self.page
                            || (page == Page::Online(self.shell.last_source)
                                && self.page == Page::Spotify);
                        let row = rect(p + vec2(0., y), width, 44.);
                        if nav_button(ui, row, name, ico, active) {
                            next = Some(page);
                        }
                        if page == Page::Online(Catalog::Wave) && self.player.radio.is_some() {
                            let dot = row.right_center() - vec2(16., 0.);
                            ui.painter()
                                .circle_filled(dot, 7., GLOW.gamma_multiply(0.12));
                            ui.painter().circle_filled(dot, 3.5, GLOW);
                        }
                    }
                    let title = p + vec2(10., 379.);
                    medium(ui, title, "ПЛЕЙЛИСТЫ", 11., MUTED, width - 72.);
                    if icon_button(
                        ui,
                        title + vec2(width - 77., 0.),
                        "Импорт",
                        icon::ARROW_LINE_UP,
                        17.,
                        false,
                    )
                    .clicked()
                    {
                        next = Some(Page::Import)
                    }
                    if icon_button(
                        ui,
                        title + vec2(width - 39., 0.),
                        "Создать плейлист",
                        icon::PLUS,
                        18.,
                        false,
                    )
                    .clicked()
                    {
                        self.lists.new_playlist(vec![])
                    }
                    if self.shell.playlists.is_empty() {
                        let pos = p + vec2(10., 428.);
                        for (i, s) in ["Создайте первый плейлист", "кнопкой «+» или в меню трека."]
                            .iter()
                            .enumerate()
                        {
                            label(
                                ui,
                                pos + vec2(0., i as f32 * 20.),
                                s,
                                12.,
                                MUTED,
                                width - 15.,
                            );
                        }
                    }
                    let mut list = None;
                    for (i, item) in self.shell.playlists.iter().enumerate() {
                        let row = rect(p + vec2(0., 407. + i as f32 * 48.), width, 44.);
                        if !ui.is_rect_visible(row) {
                            continue;
                        }
                        let active =
                            matches!(&self.lists.view,lists::View::Playlist(p) if p.id==item.id);
                        ui.push_id(&item.id, |ui| {
                            if nav_button(ui, row, &item.name, icon::PLAYLIST, active) {
                                list = Some(item.clone())
                            }
                        });
                    }
                    if let Some(list) = list {
                        self.select_list(lists::View::Playlist(list));
                    }
                    if let Some(page) = next {
                        if page == Page::Library {
                            self.select_list(lists::View::Library)
                        } else if page == Page::Online(self.shell.last_source) {
                            self.navigate(page);
                            self.shell.focus_search = true;
                        } else {
                            self.navigate(page)
                        }
                    }
                });
        });
        let y = r.bottom() - 61.;
        ui.painter()
            .hline(r.x_range().shrink(14.), y, Stroke::new(1_f32, LINE));
        if nav_button(
            ui,
            rect(pos2(p.x + 14., y + 6.), width, 44.),
            "Настройки",
            icon::GEAR_SIX,
            self.page == Page::Settings,
        ) {
            self.navigate(Page::Settings);
        }
    }
}

fn nav_button(ui: &Ui, r: Rect, name: &str, ico: &str, active: bool) -> bool {
    let response = hit(ui, r, (name, ico), "");
    let fg = if active {
        SOFT
    } else if response.hovered() {
        WHITE
    } else {
        TEXT
    };
    if active || response.hovered() {
        ui.painter().rect_filled(
            r,
            11,
            if active {
                Color32::from_rgb(24, 46, 39)
            } else {
                wash(11)
            },
        );
        if active {
            ui.painter()
                .rect_filled(rect(r.left_center() - vec2(0., 12.), 3., 24.), 2, MINT);
        }
    }
    symbol(ui, r.left_center() + vec2(23., 0.), ico, 22., fg, active);
    medium(
        ui,
        r.left_center() + vec2(46., 0.),
        name,
        14.5,
        fg,
        r.width() - 60.,
    );
    response.clicked()
}

pub(super) fn window_bar(ui: &mut Ui, r: Rect) {
    let drag = ui.interact(r, ui.id().with("window_drag"), Sense::click_and_drag());
    let maximized = ui.input(|i| i.viewport().maximized.unwrap_or(false));
    if drag.double_clicked() {
        ui.ctx()
            .send_viewport_cmd(ViewportCommand::Maximized(!maximized));
    } else if drag.drag_started() {
        ui.ctx().send_viewport_cmd(ViewportCommand::StartDrag);
    }
    if cfg!(target_os = "macos") {
        return;
    }
    for (i, (cmd, icon, tip)) in [
        (ViewportCommand::Close, icon::X, "Закрыть"),
        (
            ViewportCommand::Maximized(!maximized),
            if maximized {
                icon::SQUARES_FOUR
            } else {
                icon::SQUARE
            },
            "Развернуть или восстановить",
        ),
        (ViewportCommand::Minimized(true), icon::MINUS, "Свернуть"),
    ]
    .into_iter()
    .enumerate()
    {
        let b = rect(
            r.right_top() - vec2(46. * (i as f32 + 1.), 0.),
            46.,
            r.height(),
        );
        let resp = hit(ui, b, tip, tip);
        if resp.hovered() {
            ui.painter().rect_filled(
                b,
                0,
                if i == 0 {
                    Color32::from_rgb(197, 41, 61)
                } else {
                    wash(20)
                },
            );
        }
        glyph(
            ui,
            b.center(),
            icon,
            13.,
            if resp.hovered() { WHITE } else { TEXT },
        );
        if resp.clicked() {
            ui.ctx().send_viewport_cmd(cmd)
        }
    }
}

fn resize(ctx: &Context) {
    if cfg!(target_os = "macos") || ctx.input(|i| i.viewport().maximized == Some(true)) {
        return;
    }
    let Some(p) = ctx.pointer_hover_pos() else {
        return;
    };
    let r = ctx.screen_rect().shrink(5.);
    use ResizeDirection::*;
    let (direction, icon) = match (
        p.x < r.left(),
        p.x > r.right(),
        p.y < r.top(),
        p.y > r.bottom(),
    ) {
        (true, _, true, _) => (NorthWest, CursorIcon::ResizeNwSe),
        (true, _, _, true) => (SouthWest, CursorIcon::ResizeNeSw),
        (_, true, true, _) => (NorthEast, CursorIcon::ResizeNeSw),
        (_, true, _, true) => (SouthEast, CursorIcon::ResizeNwSe),
        (true, _, _, _) => (West, CursorIcon::ResizeHorizontal),
        (_, true, _, _) => (East, CursorIcon::ResizeHorizontal),
        (_, _, true, _) => (North, CursorIcon::ResizeVertical),
        (_, _, _, true) => (South, CursorIcon::ResizeVertical),
        _ => return,
    };
    ctx.set_cursor_icon(icon);
    if ctx.input(|i| i.pointer.primary_pressed()) {
        ctx.send_viewport_cmd(ViewportCommand::BeginResize(direction));
    }
}
