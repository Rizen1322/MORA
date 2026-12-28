use super::*;

pub(super) struct Overlay {
    query: String,
    cursor: usize,
    first: bool,
    glass: appearance::glass::Glass,
}

struct Item {
    group: &'static str,
    label: String,
    detail: String,
    icon: &'static str,
    action: Action,
}
impl Item {
    fn new(
        group: &'static str,
        label: &str,
        detail: &str,
        icon: &'static str,
        action: Action,
    ) -> Self {
        Self {
            group,
            label: label.into(),
            detail: detail.into(),
            icon,
            action,
        }
    }
    fn matches(&self, q: &str) -> bool {
        self.label.to_lowercase().contains(q) || self.detail.to_lowercase().contains(q)
    }
}

fn items(app: &Mora, query: &str) -> Vec<Item> {
    let q = query.trim().to_lowercase();
    let mut result = Vec::new();
    if !q.is_empty() {
        for (i, t) in app.tracks.iter().enumerate() {
            if !t.collected() || !t.available || app.shell.hidden.contains(&t.id) {
                continue;
            }
            let haystack = format!("{} {} {}", t.title, t.artist, t.album).to_lowercase();
            if !haystack.contains(&q) {
                continue;
            }
            let byline = if t.album.is_empty() {
                t.artist.clone()
            } else {
                format!("{} · {}", t.artist, t.album)
            };
            result.push(Item::new(
                crate::i18n::tr("Треки в медиатеке", "Tracks in your library"),
                &t.title,
                &byline,
                icon::MUSIC_NOTES,
                Action::Track(i),
            ));
            if result.len() == 12 {
                break;
            }
        }
    }
    let playing = app.player.current().is_some() && !app.player.paused;
    let shuffle = app.shuffle_active();
    let mix = app.player.mix["enabled"] == true;
    let keys = &app.shell.prefs.commands;
    let actions = [
        (
            Action::Play,
            if playing {
                crate::i18n::tr("Пауза", "Pause")
            } else {
                crate::i18n::tr("Продолжить воспроизведение", "Resume playback")
            },
            if playing { icon::PAUSE } else { icon::PLAY },
        ),
        (Action::Step(1), crate::i18n::tr("Следующий трек", "Next track"), icon::SKIP_FORWARD),
        (Action::Step(-1), crate::i18n::tr("Предыдущий трек", "Previous track"), icon::SKIP_BACK),
        (
            Action::Shuffle,
            if shuffle {
                crate::i18n::tr("Выключить перемешивание", "Turn shuffle off")
            } else {
                crate::i18n::tr("Включить перемешивание", "Turn shuffle on")
            },
            icon::SHUFFLE,
        ),
        (
            Action::Sound,
            if app.sound_open {
                crate::i18n::tr("Закрыть панель звука и EQ", "Close sound and EQ panel")
            } else {
                crate::i18n::tr("Открыть звук и 10-полосный EQ", "Open sound and 10-band EQ")
            },
            icon::SLIDERS_HORIZONTAL,
        ),
        (Action::Queue, crate::i18n::tr("Открыть / скрыть очередь", "Show or hide queue"), icon::QUEUE),
        (
            Action::Editor,
            crate::i18n::tr("Открыть редактор оформления", "Open appearance editor"),
            icon::PAINT_BRUSH,
        ),
        (Action::Full, crate::i18n::tr("Полноэкранный плеер", "Full-screen player"), icon::VINYL_RECORD),
        (
            Action::Theme(Mode::Dark),
            crate::i18n::tr("Тема · Тёмная", "Theme · Dark"),
            icon::PAINT_BRUSH,
        ),
        (
            Action::Theme(Mode::Amoled),
            crate::i18n::tr("Тема · AMOLED Чёрная", "Theme · AMOLED Black"),
            icon::PAINT_BRUSH,
        ),
        (
            Action::Theme(Mode::Dynamic),
            crate::i18n::tr("Тема · Динамическая обложка", "Theme · Dynamic cover"),
            icon::PAINT_BRUSH,
        ),
        (
            Action::Theme(Mode::Light),
            crate::i18n::tr("Тема · Светлая", "Theme · Light"),
            icon::PAINT_BRUSH,
        ),
        (
            Action::Mix,
            if mix {
                crate::i18n::tr("Выключить AutoMix", "Turn AutoMix off")
            } else {
                crate::i18n::tr("Включить AutoMix", "Turn AutoMix on")
            },
            icon::WAVEFORM,
        ),
    ];
    for (action, title, ico) in actions {
        let detail = if action == Action::Editor {
            command_label("Ctrl+Shift+,")
        } else {
            keys.label(action)
        };
        let item = Item::new(crate::i18n::tr("Действия", "Actions"), title, &detail, ico, action);
        if item.matches(&q) {
            result.push(item);
        }
    }
    for (action, title, path, ico) in [
        (Action::Page(Page::Home), crate::i18n::tr("Главная", "Home"), "#/", icon::HOUSE),
        (
            Action::Page(Page::Online(Catalog::Wave)),
            crate::i18n::tr("Моя волна", "My Wave"),
            "#/wave",
            icon::WAVEFORM,
        ),
        (
            Action::Page(Page::Search),
            crate::i18n::tr("Поиск", "Search"),
            "#/search",
            icon::MAGNIFYING_GLASS,
        ),
        (
            Action::Page(Page::Library),
            crate::i18n::tr("Коллекция", "Collection"),
            "#/library",
            icon::BOOKS,
        ),
        (
            Action::Page(Page::Favorites),
            crate::i18n::tr("Любимое", "Favorites"),
            "#/liked",
            icon::HEART,
        ),
        (
            Action::Page(Page::Stats),
            crate::i18n::tr("Статистика", "Statistics"),
            "#/stats",
            icon::CHART_BAR,
        ),
        (
            Action::Settings(Playback),
            crate::i18n::tr("Настройки", "Settings"),
            "#/settings",
            icon::GEAR_SIX,
        ),
        (
            Action::Settings(Transitions),
            crate::i18n::tr("Настройки AutoMix", "AutoMix settings"),
            "#/settings/automix",
            icon::WAVEFORM,
        ),
        (
            Action::Settings(Scrobble),
            crate::i18n::tr("Интеграции", "Integrations"),
            "#/settings/integrations",
            icon::SHARE_NETWORK,
        ),
        (
            Action::Settings(Downloads),
            crate::i18n::tr("Загрузки", "Downloads"),
            "#/downloads",
            icon::DOWNLOAD_SIMPLE,
        ),
        (
            Action::Settings(Sources),
            crate::i18n::tr("Источники", "Sources"),
            "#/sources",
            icon::PLUGS,
        ),
        (
            Action::Settings(History),
            crate::i18n::tr("История", "History"),
            "#/history",
            icon::CLOCK_COUNTER_CLOCKWISE,
        ),
        (
            Action::Settings(Diagnostics),
            crate::i18n::tr("Диагностика AutoMix", "AutoMix diagnostics"),
            "#/diagnostics",
            icon::CHART_LINE,
        ),
        (
            Action::Settings(System),
            crate::i18n::tr("Горячие клавиши", "Keyboard shortcuts"),
            "#/settings/system",
            icon::KEYBOARD,
        ),
        (
            Action::Settings(Discord),
            "Discord Rich Presence",
            "#/settings/integrations/discord",
            icon::DISCORD_LOGO,
        ),
        (
            Action::Page(Page::Room),
            crate::i18n::tr("Совместное прослушивание", "Listen together"),
            "#/room",
            icon::USERS_THREE,
        ),
        (
            Action::Page(Page::Spotify),
            "Spotify",
            "#/spotify",
            icon::SPOTIFY_LOGO,
        ),
        (
            Action::Page(Page::Online(Catalog::Yandex)),
            crate::i18n::tr("Яндекс Музыка", "Yandex Music"),
            "#/yandex",
            icon::VINYL_RECORD,
        ),
        (
            Action::Page(Page::Online(Catalog::Music)),
            "YouTube Music",
            "#/youtube-music",
            icon::PLAY_CIRCLE,
        ),
        (
            Action::Page(Page::Online(Catalog::YouTube)),
            "YouTube",
            "#/youtube",
            icon::YOUTUBE_LOGO,
        ),
        (
            Action::Page(Page::Online(Catalog::SoundCloud)),
            "SoundCloud",
            "#/soundcloud",
            icon::SOUNDCLOUD_LOGO,
        ),
        (
            Action::Page(Page::Import),
            crate::i18n::tr("Импорт", "Import"),
            "#/import",
            icon::DOWNLOAD_SIMPLE,
        ),
    ] {
        let item = Item::new(crate::i18n::tr("Разделы", "Sections"), title, path, ico, action);
        if item.matches(&q) {
            result.push(item);
        }
    }
    if !q.is_empty() {
        for (i, p) in app.shell.playlists.iter().enumerate() {
            if p.name.to_lowercase().contains(&q) {
                result.push(Item::new(
                    crate::i18n::tr("Плейлисты", "Playlists"),
                    &p.name,
                    &home::count_text(p.count),
                    icon::PLAYLIST,
                    Action::Playlist(i),
                ));
            }
            if result.len() >= 20 {
                break;
            }
        }
    }
    result.truncate(if q.is_empty() { 14 } else { 20 });
    result
}

impl Overlay {
    pub(super) fn open() -> Self {
        Self {
            query: String::new(),
            cursor: 0,
            first: true,
            glass: Default::default(),
        }
    }
    pub(super) fn show(&mut self, app: &Mora, ctx: &Context) -> (bool, Option<Action>) {
        let size = ctx.screen_rect().size();
        let c = palette(ctx);
        let width = (size.x - 34.).clamp(240., 618.);
        let height = (size.y - 96.).clamp(190., 520.);
        let id = Id::new("command-palette");
        let text_id = id.with("search");
        let blur = app.shell.appearance.app.glass_blur.unwrap_or(8);
        // The first invisible sizing pass can run while the background is captured.
        // Reserve focus immediately so the first typed character belongs to search.
        if self.glass.prepare(ctx, id, blur) && AreaState::load(ctx, id).is_some() {
            ctx.memory_mut(|m| m.request_focus(text_id));
            return (false, None);
        }
        let frame = Frame::NONE
            .fill(c.card)
            .corner_radius(c.radius.unwrap_or(20))
            .stroke(Stroke::new(1_f32, c.tint(42)))
            .shadow(epaint::Shadow {
                offset: [0, 28],
                blur: 70,
                spread: 0,
                color: Color32::from_black_alpha(140),
            });
        let mut close = false;
        let mut action = None;
        let (up, down, enter) = ctx.input_mut(|i| {
            (
                i.consume_key(Modifiers::NONE, Key::ArrowUp),
                i.consume_key(Modifiers::NONE, Key::ArrowDown),
                i.consume_key(Modifiers::NONE, Key::Enter),
            )
        });
        let reveal = motion::arrive(ctx, id.with("reveal"), 0., 0.17);
        let area =
            Modal::default_area(id).anchor(Align2::CENTER_TOP, vec2(0., 64. - 6. * (1. - reveal)));
        let response = Modal::new(id)
            .area(area)
            .frame(frame)
            .backdrop_color(Color32::from_rgba_unmultiplied(6, 7, 9, 184))
            .show(ctx, |ui| {
                ui.set_width(width);
                ui.spacing_mut().item_spacing = Vec2::ZERO;
                let head = row(ui, width, 56.);
                glyph(
                    ui,
                    head.left_center() + vec2(23., 0.),
                    icon::MAGNIFYING_GLASS,
                    18.,
                    c.muted,
                );
                let input = rect(head.min + vec2(42., 12.), width - 98., 32.);
                if self.first {
                    ctx.memory_mut(|m| m.request_focus(text_id));
                }
                let edit = ui
                    .new_child(
                        UiBuilder::new()
                            .max_rect(input)
                            .layout(Layout::centered_and_justified(Direction::TopDown)),
                    )
                    .add(
                        TextEdit::singleline(&mut self.query)
                            .id(text_id)
                            .frame(false)
                            .vertical_align(Align::Center)
                            .font(FontId::proportional(15.))
                            .text_color(c.primary)
                            .hint_text(
                                RichText::new(crate::i18n::tr("Поиск треков, разделов и быстрых команд…", "Search tracks, sections and quick commands…"))
                                    .color(c.muted),
                            ),
                    );
                edit.request_focus();
                close = icon_button(
                    ui,
                    head.right_center() - vec2(30., 0.),
                    crate::i18n::tr("Закрыть", "Close"),
                    icon::X,
                    18.,
                    false,
                )
                .clicked();
                ui.painter()
                    .hline(head.x_range(), head.bottom(), Stroke::new(1_f32, c.line));
                let items = items(app, &self.query);
                if edit.changed() {
                    self.cursor = 0;
                }
                let count = items.len().max(1);
                self.cursor = if up {
                    (self.cursor + count - 1) % count
                } else if down {
                    (self.cursor + 1) % count
                } else {
                    self.cursor.min(count - 1)
                };
                if enter {
                    action = items.get(self.cursor).map(|item| item.action);
                }
                ui.add_space(8.);
                let mut list = ScrollArea::vertical()
                    .id_salt("commands")
                    .max_height(height - 114.)
                    .auto_shrink([false, true]);
                if self.first || edit.changed() {
                    list = list.vertical_scroll_offset(0.);
                }
                list.show(ui, |ui| {
                    if items.is_empty() {
                        let r = row(ui, width, 54.);
                        label(
                            ui,
                            r.left_center() + vec2(16., 0.),
                            crate::i18n::tr("Ничего не найдено", "Nothing found"),
                            13.,
                            c.text,
                            width - 32.,
                        );
                    }
                    let mut last = "";
                    for (i, item) in items.iter().enumerate() {
                        if item.group != last {
                            last = item.group;
                            let r = row(ui, width, 28.);
                            bold(
                                ui,
                                r.left_center() + vec2(18., 2.),
                                &last.to_uppercase(),
                                11.,
                                c.muted,
                                width - 36.,
                            );
                        }
                        let r = row(ui, width, 38.).shrink2(vec2(8., 0.));
                        let resp = hit(ui, r, ("command", i), "");
                        if resp.hovered() && ui.input(|i| i.pointer.delta() != Vec2::ZERO) {
                            self.cursor = i;
                        }
                        let active = self.cursor == i;
                        if active && (up || down) {
                            resp.scroll_to_me(None);
                        }
                        if resp.clicked() {
                            action = Some(item.action);
                        }
                        let tint = motion::toggle(ctx, resp.id.with("selected"), active, 0.12);
                        let hover = motion::hover(&resp).max(tint);
                        let fg = blend(c.text, c.primary, hover);
                        ui.painter()
                            .rect_filled(r, 12, blend(c.card, c.control, hover));
                        glyph(
                            ui,
                            r.left_center() + vec2(20.5, 0.),
                            item.icon,
                            17.,
                            blend(fg, c.soft, tint),
                        );
                        let text_width = r.width() - 51.;
                        let detail = ui
                            .painter()
                            .layout_no_wrap(item.detail.clone(), FontId::proportional(12.), c.muted)
                            .size()
                            .x
                            .min(text_width * 0.45);
                        medium(
                            ui,
                            r.left_center() + vec2(39., 0.),
                            &item.label,
                            14.,
                            fg,
                            text_width - detail - 12.,
                        );
                        label(
                            ui,
                            r.right_center() - vec2(detail + 12., 0.),
                            &item.detail,
                            12.,
                            c.muted,
                            detail + 1.,
                        );
                    }
                });
                ui.add_space(8.);
                let foot = row(ui, width, 40.);
                ui.painter()
                    .hline(foot.x_range(), foot.top(), Stroke::new(1_f32, c.line));
                let mut p = foot.left_center() + vec2(14., 0.);
                for (key, name, w) in [
                    ("↑↓", crate::i18n::tr("выбор", "pick"), 28.),
                    ("Enter", crate::i18n::tr("выполнить", "run"), 46.),
                    ("Esc", crate::i18n::tr("закрыть", "close"), 34.),
                ] {
                    let r = rect(p - vec2(0., 10.), w, 20.);
                    ui.painter().rect(
                        r,
                        6,
                        c.control,
                        Stroke::new(1_f32, c.tint(42)),
                        StrokeKind::Inside,
                    );
                    ui.painter().text(
                        r.center(),
                        Align2::CENTER_CENTER,
                        key,
                        FontId::monospace(11.),
                        c.text,
                    );
                    let text = ui.painter().layout_no_wrap(
                        name.into(),
                        FontId::proportional(12.),
                        c.muted,
                    );
                    let size = text.size();
                    if p.x + w + size.x < foot.right() - 6. {
                        ui.painter()
                            .galley(p + vec2(w + 5., -size.y / 2.), text, c.muted);
                    }
                    p.x += w + size.x + 21.;
                }
            });
        self.first = false;
        close |= action.is_some() || response.should_close();
        if close {
            ctx.memory_mut(|m| m.surrender_focus(text_id));
        }
        (close, action)
    }
}
