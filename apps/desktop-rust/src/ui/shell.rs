use super::*;
use crate::store::Playlist;
mod navigation;

pub struct Shell {
    pub(crate) room: crate::room::Room,
    pub(super) mix_export: Option<mix_export::Dialog>,
    pub(super) postcard: Option<postcard::Postcard>,
    pub(super) mini: dock::mini::Mini,
    pub(crate) pinned_playlists: Vec<String>,
    pub(crate) compact_rows: bool,
    pub(crate) track_artwork: bool,
    pub(crate) track_duration: bool,
    pub(super) prefs: preferences::Preferences,
    pub(super) playlist_import: pages::PlaylistImport,
    pub(crate) reduced_motion: bool,
    pub(crate) offline_fallback: bool,
    offline_notice_until: Option<std::time::Instant>,
    pub(super) editor: Option<appearance::Editor>,
    pub(super) plugins: Vec<appearance::Plugin>,
    pub(crate) mode: Mode,
    pub language: crate::i18n::Lang,
    pub(super) appearance: appearance::Config,
    history: navigation::History,
    pub(super) playlists: Vec<Playlist>,
    pub(super) collection: collection::Browser,
    pub(crate) hidden: std::collections::HashSet<String>,
    pub(super) focus_search: bool,
    pub(crate) search: service::Search,
    pub collapsed: bool,
    expand_narrow_sidebar: bool,
    pub queue: bool,
    // Keep the outgoing panel's contents while its width animates to zero.
    pub(super) sound_drawer: bool,
    pub(super) outputs: sound::Devices,
    pub full: bool,
    pub(super) tint: Color32,
    pub(super) home: home::Home,
    pub(super) wave_autostart: bool,
    pub(super) wave_details: bool,
    pub home_stamp: Option<(usize, usize, i64)>,
}

impl Shell {
    pub(crate) fn switched_to_local(&mut self) {
        self.offline_notice_until = self.offline_fallback.then(|| {
            std::time::Instant::now() + Duration::from_secs(4)
        });
    }

    fn offline_notice(&mut self, ctx: &Context) {
        let Some(until) = self.offline_notice_until else { return };
        let left = until.saturating_duration_since(std::time::Instant::now());
        if !self.offline_fallback || left.is_zero() {
            self.offline_notice_until = None;
            return;
        }
        ctx.request_repaint_after(left);
        let update = LayerId::new(Order::Foreground, Id::new("mora-update-toast"));
        if ctx.memory(|m| m.areas().visible_last_frame(&update)) {
            return;
        }
        // Paint above the transport without creating a hit target or moving the page.
        let painter = ctx.layer_painter(LayerId::new(Order::Tooltip, Id::new("offline-notice")));
        let colors = palette(ctx);
        let screen = ctx.screen_rect();
        let text = crate::i18n::tr("Слабая сеть · играют локальные треки", "Weak connection · playing local tracks");
        let line = painter.layout(text.into(), font("medium", 13.), colors.primary, (screen.width() - 92.).max(1.));
        let size = line.size() + vec2(54., 24.);
        let corner = screen.right_bottom() - vec2(18., 102.);
        let r = Rect::from_min_size(corner - size, size);
        painter.rect_filled(r, 12, colors.card);
        painter.text(r.left_center() + vec2(21., 0.), Align2::CENTER_CENTER, icon::WIFI_SLASH, FontId::proportional(17.), colors.accent);
        painter.galley(r.min + vec2(40., 12.), line, colors.primary);
    }

    pub(crate) fn compact_on_top(&self) -> bool {
        self.mini.on_top
    }

    pub(crate) fn editing(&self) -> bool {
        self.editor.is_some()
    }

    pub(crate) fn show_whisper_bar(&self) -> bool {
        self.appearance.layout.show_whisper_bar
    }

    pub fn new(db: &store::Store, settings: &serde_json::Value) -> Self {
        let mut appearance: appearance::Config =
            serde_json::from_value(settings["appearance"].clone()).unwrap_or_default();
        appearance.normalize();
        let playlists = db.playlists().unwrap_or_default();
        let pinned_playlists = serde_json::from_value(settings["sidebarPlaylistIds"].clone())
            .unwrap_or_else(|_| playlists.iter().map(|p| p.id.clone()).collect());
        let mut search = service::Search::default();
        search.recent =
            serde_json::from_value(settings["recentSearches"].clone()).unwrap_or_default();
        let mode: Mode =
            serde_json::from_value(settings["ui"]["theme"].clone()).unwrap_or_default();
        let language: crate::i18n::Lang =
            serde_json::from_value(settings["ui"]["language"].clone()).unwrap_or_default();
        crate::i18n::set_lang(language);
        Self {
            postcard: None,
            mini: dock::mini::Mini::new(settings["compactOnTop"] != false),
            mix_export: None,
            room: Default::default(),
            prefs: preferences::Preferences::from_settings(settings),
            playlist_import: Default::default(),
            reduced_motion: settings["ui"]["motion"] == "reduced",
            offline_fallback: settings["offlineFallback"] == true,
            offline_notice_until: None,
            editor: None,
            plugins: appearance::Plugin::load(&settings["nativePlugins"]),
            mode,
            language,
            appearance,
            history: Default::default(),
            playlists,
            pinned_playlists,
            compact_rows: settings["ui"]["compactTrackRows"] == true,
            track_artwork: settings["ui"]["showTrackArtwork"] != false,
            track_duration: settings["ui"]["showTrackDuration"] != false,
            collection: Default::default(),
            hidden: db.hidden_tracks().unwrap_or_default(),
            focus_search: false,
            search,
            collapsed: settings["sidebarCollapsed"] == true,
            expand_narrow_sidebar: false,
            queue: false,
            sound_drawer: false,
            outputs: Default::default(),
            full: false,
            tint: Mode::Dark.palette(Color32::BLACK).panel,
            home: Default::default(),
            wave_autostart: false,
            wave_details: false,
            home_stamp: None,
        }
    }

    pub(crate) fn appearance_settings(&self) -> serde_json::Value {
        // Distinguish an intentional reset from the untouched default layout
        // saved automatically by Rust previews before desktop.json was read.
        let mut saved = serde_json::json!(&self.appearance);
        saved["nativeProfileVersion"] = serde_json::json!(1);
        saved
    }

    pub(crate) fn desktop_appearance(
        current: &serde_json::Value,
        desktop: &serde_json::Value,
    ) -> Option<serde_json::Value> {
        if !matches!(desktop["version"].as_u64(), Some(1 | 2)) {
            return None;
        }
        let mut stock = appearance::Config::default();
        stock.normalize();
        if let Ok(mut existing) = serde_json::from_value::<appearance::Config>(current.clone()) {
            existing.normalize();
            if existing != stock {
                return None;
            }
        }
        Some(serde_json::json!(appearance::Config::from_desktop(
            desktop
        )?))
    }
}

// Copy only known fields. Provider errors can contain signed URLs or local paths.
fn playback_report(kind: Catalog, pos: f32, message: &str) -> String {
    let lower = message.to_lowercase();
    let cause = [
        ("timeout", &["timeout", "timed out", "вовремя", "не отвечает", "not responding"][..]),
        ("network", &["соединени", "connection", "connect to", "network"]),
        ("access", &["ограничил", "restricted", "sign in", "войдите"]),
        ("no-stream", &["no public audio", "нет открытого аудио"]),
    ].into_iter().find(|(_, words)| words.iter().any(|w| lower.contains(w)))
        .map_or("unknown", |(name, _)| name);
    let status = ["401", "403", "404", "410", "429", "500", "502", "503", "504"]
        .into_iter().find(|code| lower.contains(&format!("http {code}"))).unwrap_or("-");
    let stage = if pos > 0. { "playback" } else { "startup" };
    format!("MORA {} · {} {} · {} · {stage} · {cause} · HTTP {status}",
        env!("CARGO_PKG_VERSION"), std::env::consts::OS, std::env::consts::ARCH, kind.name())
}

#[test]
fn diagnostics_never_copy_raw_provider_errors() {
    let report = playback_report(Catalog::SoundCloud, 0.,
        "secret-title · HTTP 403 https://host?token=private /home/user/music");
    assert!(report.contains("SoundCloud · startup") && report.contains("HTTP 403"));
    for secret in ["secret", "private", "https:", "home"] {
        assert!(!report.contains(secret));
    }
}

impl Mora {
    pub(super) fn playback_error(&mut self, ui: &mut Ui) {
        if self.player.error.is_empty() {
            return;
        }
        Frame::NONE
            .fill(palette(ui.ctx()).card)
            .corner_radius(12)
            .inner_margin(12)
            .show(ui, |ui| {
                ui.set_width(ui.available_width());
                ui.spacing_mut().item_spacing.y = 6.;
                ui.horizontal_wrapped(|ui| {
                    if ui.small_button(icon::X).clicked() {
                        self.player.error.clear();
                    }
                    ui.label(&self.player.error);
                });
                if self.player.dormant
                    && let Some(track) = self.player.current()
                    && let library::Source::Remote(kind, _) = track.source
                    && self.player.unavailable_ids.contains(&track.id)
                {
                    let track = track.clone();
                    ui.horizontal_wrapped(|ui| {
                        if ui.button(crate::i18n::tr("Повторить", "Retry")).clicked() {
                            self.player.toggle();
                        }
                        if ui.button(crate::i18n::tr("Другой источник", "Other source")).clicked() {
                            self.open_versions(track);
                        }
                        if ui.small_button(crate::i18n::tr("Скопировать диагностику", "Copy diagnostics")).clicked() {
                            ui.ctx().copy_text(playback_report(kind, self.player.pos, &self.player.error));
                        }
                    });
                }
                if self.player.streaming() && self.player.dormant && self.player.spotify.is_some() {
                    ui.horizontal_wrapped(|ui| {
                        for d in &self.sp.devices {
                            if ui.button(crate::i18n::format_tr!("Играть · {}", "Play · {}", d.name)).clicked() {
                                self.play_on_device(d.clone());
                                return;
                            }
                        }
                        if self.sp.fetching.is_some() {
                            ui.spinner();
                        } else if ui.button(crate::i18n::tr("Обновить устройства Connect", "Refresh Connect devices")).clicked()
                        {
                            self.spotify_devices();
                        }
                        if let Some(url) = self.player.current().and_then(spotify::public_link) {
                            ui.hyperlink_to(crate::i18n::tr("Открыть в Spotify", "Open in Spotify"), url);
                        }
                    });
                }
            });
        ui.add_space(8.);
    }

    pub(in crate::ui) fn music_artist_back(&mut self) {
        if self.shell.history.can_step(false) {
            self.history_step(false);
        } else {
            self.shell.focus_search = true;
        }
    }

    pub(in crate::ui) fn spotify_artist_back(&mut self) {
        if let Some(view) = self.sp.previous.pop() {
            self.browse_spotify(view, false, false);
        } else if self.shell.history.can_step(false) {
            self.history_step(false);
        } else {
            self.search_music();
        }
    }

    pub(in crate::ui) fn search_music(&mut self) {
        use radio::Channel;
        use service::search::Scope;
        // A focus shortcut in an open catalog keeps the user's explicit filter.
        if self.page == Page::Spotify && self.sp.current.artist_uri().is_some() {
            self.sp.kind = None;
            self.sp.previous.clear();
            self.browse_spotify(spotify::View::Find, false, false);
        } else if self.close_catalog_detail() {
            self.shell.search.scope = Scope::All;
            if self.page == Page::Online(Catalog::Yandex) {
                self.request_yandex();
            }
        } else if !matches!(self.page, Page::Spotify | Page::Online(Catalog::Yandex)) {
            let page = match self.choice.channel {
                Channel::Spotify if self.player.spotify.is_some() => Page::Spotify,
                Channel::Yandex if self.store.accounts.yandex.is_some() => {
                    Page::Online(Catalog::Yandex)
                }
                _ => Page::Search,
            };
            if self.page != page {
                // Opening Search should not fetch the provider's home feed.
                self.switch_page(page);
                if page == Page::Spotify {
                    self.sp.kind = None;
                    self.sp.current = spotify::View::Find;
                }
                if page == Page::Search && self.choice.channel == Channel::Own {
                    self.shell.search.resume(Scope::Local, false);
                }
            }
        }
        self.shell.focus_search = true;
    }

    pub(in crate::ui) fn show_queue(&mut self, open: bool) {
        self.shell.queue = open;
        if open {
            self.lyrics.open = false;
            self.sound_open = false;
        }
    }

    pub(crate) fn show_lyrics(&mut self, open: bool) {
        self.lyrics.open = open;
        if open {
            self.shell.queue = false;
            self.sound_open = false;
        }
    }

    pub(in crate::ui) fn toggle_sound(&mut self) {
        self.sound_open = !self.sound_open;
        if self.sound_open {
            self.shell.queue = false;
            self.lyrics.open = false;
            self.lyrics.party = false;
        }
    }

    pub fn draw(&mut self, ctx: &Context) {
        appearance::prepare_layout(ctx, self.shell.editor.as_ref());
        motion::configure(ctx, self.shell.reduced_motion);
        let (art, colors) = window_colors(ctx, &self.player, &self.shell, self.page == Page::Home);
        self.shell.tint = art;
        colors.apply(ctx);
        let style = &self.shell.appearance;
        let font = if self.shell.full {
            style.layout.font_family
        } else if self.page == Page::Home {
            style.home.font_family.unwrap_or_default()
        } else {
            appearance::Typeface::Inherit
        };
        typefaces::apply(
            ctx,
            if font == appearance::Typeface::Inherit {
                style.app.font_family
            } else {
                font
            },
        );
        if self.shell.mini.active() {
            if self.player.current().is_none()
                || self.shell.full
                || self.lyrics.open
                || self.sound_open
                || self.shell.editing()
                || ctx.input_mut(|i| i.consume_key(Modifiers::NONE, Key::Escape))
            {
                self.shell.mini.expand(ctx);
            } else {
                self.mini_player(ctx);
                return;
            }
        }
        self.shell.offline_notice(ctx);
        let shortcuts = !self.shell.editing()
            && !self.commands_open()
            && !ctx.memory(|m| m.top_modal_layer().is_some() || m.any_popup_open());
        if shortcuts && ctx.input_mut(|i| i.consume_key(Modifiers::COMMAND, Key::F)) {
            if matches!(self.page, Page::Favorites | Page::Library)
                && !matches!(self.lists.view, lists::View::History)
            {
                self.shell.focus_search = true
            } else {
                self.search_music();
            }
        }
        if shortcuts && (!ctx.wants_keyboard_input() || self.page == Page::Search) {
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
            if !ctx.wants_keyboard_input()
                && self.lists.versions.is_none()
                && !self.lyrics.open
                && !self.lyrics.party
                && ctx.input_mut(|i| i.consume_key(Modifiers::NONE, Key::Escape))
            {
                if self.sound_open {
                    self.toggle_sound();
                } else if self.shell.full {
                    self.shell.full = false;
                } else {
                    self.shell.queue = false;
                }
            }
        }
        self.shell.full &= self.player.current().is_some();
        self.lyrics.party &= self.shell.full;
        let open = self.shell.queue || self.sound_open;
        if open {
            self.shell.sound_drawer = self.sound_open;
        }
        let queue = motion::toggle(
            ctx,
            Id::new("queue-slide"),
            open,
            if self.lyrics.open { 0. } else { 0.26 },
        );
        let cover = motion::toggle(ctx, Id::new("expand-cover"), self.shell.full, 0.36);
        let layer = motion::toggle(ctx, Id::new("expand-player"), self.shell.full, 0.26);
        if layer < 1. {
            self.workspace(ctx, queue);
        }
        if cover > 0. || layer > 0. {
            self.full_player(ctx, cover, layer, queue);
        }
        self.follow_block_link(ctx);
        resize(ctx);
    }

    fn workspace(&mut self, ctx: &Context, queue: f32) {
        let colors = palette(ctx);
        let w = ctx.screen_rect().width();
        let drawer = (self.shell.queue || self.sound_open) && w < 1170.;
        if w > 1024. || drawer || self.shell.collapsed {
            self.shell.expand_narrow_sidebar = false;
        }
        let expanded =
            !self.shell.collapsed && !drawer && (w > 1024. || self.shell.expand_narrow_sidebar);
        let sidebar = motion::slide(
            ctx,
            Id::new("sidebar-slide"),
            if expanded { 232. } else { 76. },
            0.24,
        )
        .round();
        TopBottomPanel::top("titlebar")
            .show_separator_line(false)
            .exact_height(40.)
            .frame(Frame::NONE.fill(colors.bg))
            .show(ctx, |ui| {
                self.titlebar(ui, sidebar, expanded);
            });
        TopBottomPanel::bottom("transport")
            .show_separator_line(false)
            .exact_height(86.)
            .frame(Frame::NONE.fill(colors.bg))
            .show(ctx, |ui| {
                self.transport(ui);
            });
        SidePanel::left("sidebar")
            .exact_width(sidebar)
            .resizable(false)
            .show_separator_line(false)
            .frame(Frame::NONE.fill(colors.bg))
            .show(ctx, |ui| {
                ui.set_clip_rect(ui.max_rect());
                self.sidebar(ui);
            });
        if queue > 0. {
            let width = 350.;
            SidePanel::right("queue-panel")
                .exact_width((width * queue).max(1.))
                .resizable(false)
                .show_separator_line(false)
                .frame(Frame::NONE.fill(colors.bg))
                .show(ctx, |ui| {
                    let area = ui.max_rect();
                    let r = rect(area.min, width - 10., area.height());
                    let mut content = ui.new_child(UiBuilder::new().max_rect(r));
                    content.set_clip_rect(r.intersect(area));
                    content.set_opacity(queue);
                    self.drawer(&mut content);
                });
        }
        CentralPanel::default()
            .frame(Frame::NONE.fill(colors.bg).inner_margin(Margin {
                left: 0,
                right: 10,
                top: 0,
                bottom: 6,
            }))
            .show(ctx, |ui| {
                let panel = ui.max_rect();
                page_surface(ui, panel, self.shell.tint, self.page);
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
                    let target = self.shell.history.jump.take();
                    let mut page_scroll = ScrollArea::vertical()
                        .id_salt(("main-page", self.page, name))
                        .auto_shrink(false);
                    if let Some(y) = target {
                        page_scroll = page_scroll.vertical_scroll_offset(y);
                    }
                    let offset = page_scroll
                        .show(ui, |ui| {
                            let panel = ui.max_rect();
                            let pad = if panel.width() < 620. { 17. } else { 41. };
                            let limit = if matches!(self.page, Page::Home | Page::Import) { 908. } else { 1450. };
                            let width = (panel.width() - pad * 2. - 8.).min(limit);
                            let top =
                                panel.min + vec2(((panel.width() - width - 8.) * 0.5).round(), 26.);
                            let bounds = rect(top, width, panel.height().max(0.));
                            ui.scope_builder(UiBuilder::new().max_rect(bounds), |ui| {
                                ui.set_width(width);
                                if let Some(job) = self.imports.front() {
                                    ui.label(format!(
                                        "{} · {}",
                                        crate::i18n::tr("Импортировано треков", "Imported tracks"),
                                        job.count
                                    ));
                                }
                                if self.page != Page::Home {
                                    self.playback_error(ui);
                                }
                                match self.page {
                                    Page::Home => self.home(ui),
                                    Page::Library | Page::Favorites => self.collection_page(ui),
                                    Page::Room => self.room_page(ui),
                                    Page::Stats => self.stats(ui),
                                    Page::Settings => self.settings_page(ui),
                                    Page::Import => self.import_page(ui),
                                    Page::Online(Catalog::Wave) => self.wave_page(ui),
                                    _ => self.browser(ui),
                                }
                                ui.add_space(28.);
                            });
                        })
                        .state
                        .offset
                        .y;
                    let loading = self.pending.is_some() || self.shell.search.loading();
                    self.shell.history.scrolled(offset, target, loading);
                });
            });
    }

    fn titlebar(&mut self, ui: &mut Ui, sidebar: f32, expanded: bool) {
        let colors = palette(ui.ctx());
        let r = ui.max_rect();
        window_bar(ui, r);
        let p = r.left_center();
        if icon_button(
            ui,
            p + vec2(28., 0.),
            if expanded {
                crate::i18n::tr("Свернуть меню", "Collapse sidebar")
            } else {
                crate::i18n::tr("Развернуть меню", "Expand sidebar")
            },
            icon::SIDEBAR_SIMPLE,
            18.,
            expanded,
        )
        .clicked()
        {
            self.shell.collapsed = expanded;
            self.shell.expand_narrow_sidebar = !expanded && r.width() <= 1024.;
            if !self.shell.collapsed && r.width() < 1170. {
                self.shell.queue = false;
                self.sound_open = false;
            }
            self.save_settings();
        }
        for (x, icon, tip, forward, enabled) in [
            (
                62.,
                icon::CARET_LEFT,
                crate::i18n::tr("Назад", "Back"),
                false,
                self.shell.history.can_step(false),
            ),
            (
                96.,
                icon::CARET_RIGHT,
                crate::i18n::tr("Вперёд", "Forward"),
                true,
                self.shell.history.can_step(true),
            ),
        ] {
            let at = p + vec2(x, 0.);
            if enabled {
                if icon_button(ui, at, tip, icon, 16., false).clicked() {
                    self.history_step(forward);
                }
            } else {
                glyph(ui, at, icon, 16., colors.muted.gamma_multiply(0.45));
            }
        }
        let search = rect(
            r.min + vec2((sidebar + 46.).max(122.), 4.),
            (r.width() * 0.32).min(300.),
            32.,
        );
        let binding = self.shell.search_shortcut();
        let tip = format!(
            "{} · {binding}",
            crate::i18n::tr("Поиск музыки", "Search music")
        );
        let resp = hit(ui, search, "title-search", &tip);
        ui.painter().rect(
            search,
            16,
            colors.tint(if resp.hovered() { 24 } else { 15 }),
            Stroke::new(1_f32, colors.line),
            StrokeKind::Inside,
        );
        glyph(
            ui,
            search.left_center() + vec2(19., 0.),
            icon::MAGNIFYING_GLASS,
            14.,
            colors.text,
        );
        let key = ui
            .painter()
            .layout_no_wrap(binding, FontId::proportional(12.), colors.text);
        let width = (key.size().x + 12.).max(21.);
        let fits = width + 93. <= search.width();
        label(
            ui,
            search.left_center() + vec2(35., 0.),
            crate::i18n::tr("Поиск музыки", "Search music"),
            13.,
            colors.text,
            search.width() - 45. - if fits { width } else { 0. },
        );
        if fits {
            let shortcut = rect(search.right_center() - vec2(width + 7., 10.), width, 20.);
            ui.painter().rect(
                shortcut,
                6,
                colors.control,
                Stroke::new(1_f32, colors.tint(42)),
                StrokeKind::Inside,
            );
            ui.painter()
                .galley(shortcut.center() - key.size() / 2., key, colors.text);
        }
        if resp.clicked() {
            self.search_music();
        }
    }

    fn sidebar(&mut self, ui: &mut Ui) {
        let colors = palette(ui.ctx());
        let r = ui.max_rect();
        let p = r.min;
        let width = r.width() - 28.;
        let labels = ((width - 168.) / 36.).clamp(0., 1.);
        let compact = labels == 0.;
        let short = ui.ctx().screen_rect().height() <= 900.;
        let item_height = if short { 38. } else { 44. };
        let openness = ((r.width() - 76.) / 156.).clamp(0., 1.);
        let logo_x = 20. + 4. * openness;
        Image::new(include_image!("../../../web/public/logo-mark.png"))
            .paint_at(ui, rect(p + vec2(logo_x, 10.), 36., 25.));
        if !compact {
            line(
                ui,
                p + vec2(71., 23.),
                "MORA",
                font("display", 18.),
                colors.primary.gamma_multiply(labels),
                108.,
            );
        }
        if hit(
            ui,
            rect(p + vec2(14., 0.), width, 40.),
            "logo",
            crate::i18n::tr("Главная", "Home"),
        )
        .clicked()
        {
            self.navigate(Page::Home)
        }
        let y = r.bottom() - if short { 54. } else { 61. };
        let nav = rect(p + vec2(0., 51.), r.width(), y - p.y - 51.);
        ui.scope_builder(UiBuilder::new().max_rect(nav), |ui| {
            ui.set_clip_rect(nav.intersect(ui.clip_rect()));
            ScrollArea::vertical()
                .id_salt("left-nav")
                .auto_shrink(false)
                .show(ui, |ui| {
                    let config = &self.shell.appearance.sidebar;
                    let mut next = None;
                    let mut list = None;
                    ui.spacing_mut().item_spacing.y = 0.;
                    ui.add_space(if short { 1. } else { 12. });
                    for key in config.order.iter().filter(|key|config.visible(key)) {
                        if compact && key.starts_with("custom-") {
                            continue;
                        }
                        let start = ui.cursor().min;
                        let frame = self.shell.appearance.frame(appearance::Area::Sidebar, key);
                        let bounds = rect(start, r.width(), frame.size(f32::INFINITY));
                        let mut draw = |ui: &mut Ui| match key.as_str() {
                            "primary" | "library" => {
                                let pages = if key=="primary" {
                                    [
                                        ("",Page::Home,crate::i18n::tr("Главная", "Home"),icon::HOUSE),
                                        ("",Page::Search,crate::i18n::tr("Поиск", "Search"),icon::MAGNIFYING_GLASS),
                                        ("wave",Page::Online(Catalog::Wave),crate::i18n::tr("Моя волна", "My Wave"),icon::WAVEFORM),
                                    ]
                                }else{
                                    let heading = row(ui, width, if short {30.} else {36.});
                                    if compact {
                                        let p=heading.left_center()+vec2(38.,0.);
                                        ui.painter().hline(p.x-14. ..=p.x+14.,p.y,Stroke::new(1_f32,colors.line));
                                    } else {
                                        medium(ui,heading.left_center()+vec2(26.,-4.),crate::i18n::tr("ВАША МУЗЫКА", "YOUR MUSIC"),11.,colors.muted.gamma_multiply(labels),width);
                                    }
                                    [
                                        ("",Page::Library,crate::i18n::tr("Коллекция", "Collection"),icon::BOOKS),
                                        ("liked",Page::Favorites,crate::i18n::tr("Любимое", "Favorites"),icon::HEART),
                                        ("stats",Page::Stats,crate::i18n::tr("Статистика", "Statistics"),icon::CHART_BAR),
                                    ]
                                };
                                for (item,page,name,ico) in pages {
                                    if !config.visible(item) {continue;}
                                    let active = page==self.page && !(page==Page::Library && self.lists.has_selection())
                                        || page==Page::Search && matches!(self.page,Page::Spotify|Page::Online(_)) && self.page!=Page::Online(Catalog::Wave);
                                    let r = rect(row(ui,width,item_height+2.).min+vec2(14.,0.),width,item_height);
                                    if nav_button(ui,r,name,ico,active) {next=Some(page);}
                                    if item=="wave" && self.player.radio.is_some() {
                                        let dot = (r.right_top()+vec2(-7.,8.)).lerp(r.right_center()-vec2(16.,0.),openness);
                                        let pulse = if !self.shell.reduced_motion && !self.player.paused {
                                            ui.ctx().request_repaint_after(Duration::from_millis(48));
                                            ui.input(|i| (i.time as f32 * 3.35).sin()+1.)
                                        }else{0.};
                                        ui.painter().circle_filled(dot,7.+pulse,colors.glow.gamma_multiply(0.13-pulse*0.035));
                                        ui.painter().circle_filled(dot,3.5,colors.glow);
                                    }
                                }
                                ui.add_space(if short {14.} else {22.});
                            }
                            "playlists" => {
                                let heading = row(ui,width,48.*openness);
                                if !compact {
                                    let title = heading.left_center() + vec2(24.,-1.);
                                    medium(ui,title,crate::i18n::tr("ПЛЕЙЛИСТЫ", "PLAYLISTS"),11.,colors.muted,width-72.);
                                    if icon_button(ui,title + vec2(width - 77., 0.), crate::i18n::tr("Импорт", "Import"), icon::DOWNLOAD_SIMPLE,17.,false).clicked() {
                                        next=Some(Page::Import);
                                    }
                                    if icon_button(ui,title+vec2(width-39.,0.),crate::i18n::tr("Создать плейлист", "Create playlist"),icon::PLUS,18.,false).clicked() {
                                        self.lists.new_playlist(vec![]);
                                    }
                                }
                                let mut empty = true;
                                for item in self.shell.playlists.iter().filter(|p|self.shell.pinned_playlists.contains(&p.id)) {
                                    empty=false;
                                    let r=rect(row(ui,width,56.).min+vec2(14.,0.),width,54.);
                                    if !ui.is_rect_visible(r) {continue;}
                                    let active = matches!(&self.lists.view,lists::View::Playlist(p) if p.id==item.id);
                                    let resp = hit(ui,r,("pin",&item.id),&item.name);
                                    let k = motion::hover(&resp);
                                    ui.painter().rect_filled(r,10,if active {colors.accent.gamma_multiply(0.13)}else{colors.tint((14.*k) as u8)});
                                    let p=r.min+vec2(4.+2.*openness,7.);
                                    let cover=rect(p,40.,40.);
                                    ui.painter().rect_filled(cover,7,colors.card);
                                    glyph(ui,cover.center(),icon::PLAYLIST,20.,colors.muted);
                                    if let Some(uri)=&item.cover { artwork(ui,uri,cover); }
                                    if !compact {
                                        bold(ui,p+vec2(50.,11.),&item.name,13.5,colors.primary,width-64.);
                                        label(ui,p+vec2(50.,30.),&home::count_text(item.count),12.,colors.muted,width-64.);
                                    }
                                    if resp.clicked() {list=Some(item.clone());}
                                }
                                if empty && !compact && ui.ctx().screen_rect().height() > 760. {
                                    let r=row(ui,width,48.).translate(vec2(24.,1.));
                                    let resp=hit(ui,r,"pin-prompt",crate::i18n::tr("Открыть коллекцию", "Open collection"));
                                    let fg=blend(colors.muted,colors.text,motion::hover(&resp));
                                    for (i,text) in [
                                        crate::i18n::tr("Закрепить плейлисты из", "Pin playlists from"),
                                        crate::i18n::tr("коллекции", "your collection"),
                                    ].iter().enumerate() {
                                        label(ui,r.min+vec2(0.,11.+i as f32*17.),text,12.,fg,width-14.);
                                    }
                                    if resp.clicked(){next=Some(Page::Library);}
                                }
                                ui.add_space(22.);
                            }
                            _ => {
                                if let Some(block) = self.shell.appearance.custom(key) {
                                    let card = row(ui, width, block.height(ui, width)).translate(vec2(14., 0.));
                                    block.draw(ui, card);
                                    ui.add_space(10.);
                                }
                            }
                        };
                        let height = if frame.fixed_height {
                            let mut child = ui.new_child(UiBuilder::new().id_salt(key).max_rect(bounds));
                            child.shrink_clip_rect(bounds);
                            ScrollArea::vertical().id_salt(key).show(&mut child, draw);
                            ui.add_space(bounds.height() + 10.);
                            bounds.height()
                        } else {
                            draw(ui);
                            let natural = (ui.cursor().min.y - start.y - 10.).max(0.);
                            let height = frame.size(natural);
                            ui.add_space(height - natural);
                            height
                        };
                        appearance::mark(ui, appearance::Area::Sidebar, key, rect(start + vec2(14., 0.), width, height));
                    }
                    if let Some(list) = list {
                        self.select_list(lists::View::Playlist(list));
                    }
                    if let Some(page) = next {
                        if page == Page::Library {
                            self.select_list(lists::View::Library)
                        } else if page == Page::Search {
                            self.search_music();
                        } else {
                            self.navigate(page)
                        }
                    }
                });
        });
        ui.painter()
            .hline(r.x_range().shrink(14.), y, Stroke::new(1_f32, colors.line));
        if nav_button(
            ui,
            rect(pos2(p.x + 14., y + 6.), width, 44.),
            crate::i18n::tr("Настройки", "Settings"),
            icon::GEAR_SIX,
            self.page == Page::Settings,
        ) {
            self.navigate(Page::Settings);
        }
    }
}

fn nav_button(ui: &Ui, r: Rect, name: &str, ico: &str, active: bool) -> bool {
    let colors = palette(ui.ctx());
    let labels = ((r.width() - 168.) / 36.).clamp(0., 1.);
    let compact = labels == 0.;
    let response = hit(ui, r, (name, ico), if compact { name } else { "" });
    response.widget_info(|| WidgetInfo::selected(WidgetType::SelectableLabel, true, active, name));
    let hover = motion::hover(&response);
    let press = motion::press(&response);
    let selected = motion::toggle(ui.ctx(), response.id.with("active"), active, 0.22);
    let fg = blend(
        blend(colors.text, colors.primary, hover),
        colors.soft,
        selected,
    );
    let r = r.shrink2(vec2(1.7 * press, press));
    if hover > 0. || selected > 0. {
        ui.painter().rect_filled(
            r,
            11,
            blend(
                colors.tint((hover * 11.) as u8),
                colors.accent.gamma_multiply(0.13),
                selected,
            ),
        );
    }
    if selected > 0. {
        let bar = Rect::from_center_size(r.left_center() + vec2(1.5, 0.), vec2(3., 24. * selected));
        ui.painter()
            .rect_filled(bar, 2, colors.accent.gamma_multiply(selected));
    }
    if compact {
        symbol(ui, r.left_center() + vec2(24., 0.), ico, 22., fg, active);
        return response.clicked();
    }
    symbol(ui, r.left_center() + vec2(23., 0.), ico, 22., fg, active);
    medium(
        ui,
        r.left_center() + vec2(46., 0.),
        name,
        14.5,
        fg.gamma_multiply(labels),
        r.width() - 60.,
    );
    response.clicked()
}

pub(super) fn window_bar(ui: &mut Ui, r: Rect) {
    let colors = palette(ui.ctx());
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
        (
            ViewportCommand::Close,
            icon::X,
            crate::i18n::tr("Закрыть", "Close"),
        ),
        (
            ViewportCommand::Maximized(!maximized),
            if maximized {
                icon::SQUARES_FOUR
            } else {
                icon::SQUARE
            },
            crate::i18n::tr("Развернуть или восстановить", "Maximize or restore"),
        ),
        (
            ViewportCommand::Minimized(true),
            icon::MINUS,
            crate::i18n::tr("Свернуть", "Minimize"),
        ),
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
                    colors.tint(20)
                },
            );
        }
        glyph(
            ui,
            b.center(),
            icon,
            13.,
            if resp.hovered() {
                colors.primary
            } else {
                colors.text
            },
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

#[test]
fn offline_notice_is_opt_in_temporary_and_click_through() {
    let ctx = Context::default();
    install_theme(&ctx);
    let mut app = Mora::from_store(store::Store::open(None).unwrap(), String::new(), []);
    app.shell.switched_to_local();
    assert!(app.shell.offline_notice_until.is_none());
    app.shell.offline_fallback = true;
    app.save_settings();
    let mut shell = Shell::new(&app.store, &app.store.settings().unwrap());
    shell.switched_to_local();
    assert!(shell.offline_notice_until.is_some());
    let pos = pos2(710., 480.);
    let mut clicked = false;
    let mut draw = |shell: &mut Shell, events| {
        let input = RawInput { screen_rect: Some(rect(Pos2::ZERO, 800., 600.)), events, ..Default::default() };
        let output = ctx.run(input, |ctx| {
            CentralPanel::default().show(ctx, |ui| {
                clicked |= ui.interact(Rect::from_center_size(pos, vec2(60., 32.)), Id::new("behind"), Sense::click()).clicked();
            });
            shell.offline_notice(ctx);
        });
        output.shapes.iter().any(|s| matches!(&s.shape, Shape::Text(t) if t.galley.text() == icon::WIFI_SLASH))
    };
    assert!(draw(&mut shell, vec![]));
    for pressed in [true, false] {
        assert!(draw(&mut shell, vec![Event::PointerMoved(pos), Event::PointerButton {
            pos, button: PointerButton::Primary, pressed, modifiers: Modifiers::NONE,
        }]));
    }
    shell.offline_notice_until = Some(std::time::Instant::now());
    assert!(!draw(&mut shell, vec![]));
    assert!(clicked);
    assert!(app.player.error.is_empty());
}

#[test]
fn collapsing_sidebar_keeps_the_same_navigation_as_a_narrow_window() {
    let ctx = Context::default();
    install_theme(&ctx);
    let mut m = Mora::from_store(store::Store::open(None).unwrap(), String::new(), []);
    m.page = Page::Library;
    let mut render = |w, events| {
        let out = ctx.run(
            RawInput {
                screen_rect: Some(rect(Pos2::ZERO, w, 810.)),
                events,
                ..Default::default()
            },
            |ctx| {
                motion::configure(ctx, true);
                m.workspace(ctx, 0.);
            },
        );
        let text = |label: &str| {
            out.shapes.iter().find_map(|s| match &s.shape {
                Shape::Text(t) if t.galley.text() == label => {
                    Some(t.visual_bounding_rect().center())
                }
                _ => None,
            })
        };
        (text(icon::HOUSE).unwrap(), text("Главная").is_some())
    };
    let narrow = render(900., vec![]);
    assert!(!narrow.1 && (narrow.0.x - 38.).abs() < 3.);
    assert!(render(1400., vec![]).1);
    let pos = pos2(28., 20.);
    for expected in [false, true] {
        for pressed in [true, false] {
            render(
                1400.,
                vec![
                    Event::PointerMoved(pos),
                    Event::PointerButton {
                        pos,
                        pressed,
                        button: PointerButton::Primary,
                        modifiers: Modifiers::NONE,
                    },
                ],
            );
        }
        let (icon, expanded) = render(1400., vec![]);
        assert_eq!(expanded, expected);
        if !expanded {
            assert_eq!(icon, narrow.0);
        }
    }
}
