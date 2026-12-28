use super::*;
use controls::Action;

pub(super) fn empty(ui: &mut Ui, title: &str, detail: &str, offer: bool) -> bool {
    let c = palette(ui.ctx());
    ui.add_space(26.);
    let pad = (ui.available_width() * 0.06).clamp(16., 32.);
    let text_width = (ui.available_width() - 2. * pad - 66.).max(60.);
    let body = ui
        .painter()
        .layout(detail.into(), FontId::proportional(14.), c.text, text_width);
    let buttons = if offer { 56. } else { 0. };
    let r = row(
        ui,
        ui.available_width(),
        2. * pad + 2. + 50_f32.max(30. + body.size().y) + buttons,
    );
    ui.painter()
        .rect_stroke(r, 16, Stroke::new(1_f32, c.line), StrokeKind::Inside);
    let tile = rect(r.min + Vec2::splat(pad + 1.), 48., 48.);
    ui.painter().rect_filled(tile, 8, c.card);
    glyph(ui, tile.center(), icon::MAGNIFYING_GLASS, 24., c.soft);
    let p = tile.min + vec2(64., 12.);
    bold(ui, p, title, 18., c.primary, text_width);
    ui.painter().galley(p + vec2(0., 18.), body, c.text);
    offer
        && ui
            .new_child(UiBuilder::new().max_rect(r))
            .put(
                rect(pos2(p.x, r.bottom() - pad - 45.), text_width.min(225.), 44.),
                Button::new(crate::i18n::tr("Искать во всех источниках", "Search all sources")),
            )
            .clicked()
}

fn section(ui: &mut Ui, title: &str, action: Option<String>, show: impl FnOnce(&mut Ui)) -> bool {
    let c = palette(ui.ctx());
    ui.add_space(26.);
    let pad = (ui.available_width() * 0.025).clamp(12., 22.).round() as i8;
    Frame::new()
        .inner_margin(pad)
        .corner_radius(18)
        .stroke(Stroke::new(1_f32, c.line))
        .fill(c.panel)
        .show(ui, |ui| {
            let w = ui.available_width();
            let r = row(ui, w, 26.);
            bold(ui, r.left_center(), title, 17., c.primary, w - 64.);
            let clicked = action.is_some_and(|text| {
                ui.new_child(UiBuilder::new().max_rect(r))
                    .put(
                        rect(r.right_top() - vec2(76., 0.), 76., 27.),
                        Button::new(text).frame(false),
                    )
                    .clicked()
            });
            ui.add_space(7.);
            show(ui);
            clicked
        })
        .inner
}

pub(super) fn retry_button(ui: &mut Ui, message: &str) -> bool {
    let c = palette(ui.ctx());
    let w = ui.available_width();
    let width = (w - 144.).max(60.);
    let body = ui
        .painter()
        .layout(message.into(), FontId::proportional(14.), c.text, width);
    let r = row(ui, w, body.size().y.max(36.));
    ui.painter()
        .galley(r.left_center() - vec2(0., body.size().y / 2.), body, c.text);
    solid_button(
        ui,
        Rect::from_center_size(r.right_center() - vec2(67., 0.), vec2(134., 36.)),
        "retry",
        icon::ARROW_CLOCKWISE,
        crate::i18n::tr("Повторить", "Retry"),
        false,
        true,
    )
}

pub(super) fn waiting(ui: &mut Ui) {
    let c = palette(ui.ctx());
    let animated = !motion::reduced(ui.ctx());
    let time = ui.input(|i| i.time) as f32;
    let mut repaint = false;
    for i in 0..3 {
        if i > 0 {
            ui.add_space(8.);
        }
        let r = row(ui, ui.available_width(), 52.);
        ui.painter().rect_filled(r, 12, c.card);
        if animated && ui.is_rect_visible(r) {
            let wave = (time / 1.2).fract() * 2. - 0.5;
            let panel = ui.painter().with_clip_rect(r.intersect(ui.clip_rect()));
            for x in -18..=18 {
                let t = x as f32 / 36.;
                let left = r.left() + r.width() * (wave + t);
                panel.rect_filled(
                    rect(pos2(left, r.top()), r.width() / 36., 52.),
                    0,
                    c.tint(10).gamma_multiply(1. - t.abs() * 2.),
                );
            }
            repaint = true;
        }
    }
    if repaint {
        ui.ctx().request_repaint_after(Duration::from_millis(32));
    }
}

impl Mora {
    pub(super) fn recent_searches(&mut self, ui: &mut Ui) {
        if self.shell.search.recent.is_empty() {
            empty(
                ui,
                crate::i18n::tr("Найдите музыку", "Find music"),
                crate::i18n::tr("Введите название трека, имя исполнителя или вставьте ссылку.", "Enter a track title or artist name, or paste a link."),
                false,
            );
            return;
        }
        let c = palette(ui.ctx());
        ui.add_space(26.);
        let r = row(ui, ui.available_width(), 32.);
        bold(
            ui,
            r.left_center(),
            crate::i18n::tr("Недавно искали", "Recent searches"),
            17.,
            c.primary,
            r.width() - 86.,
        );
        if ui
            .new_child(UiBuilder::new().max_rect(r))
            .put(
                rect(r.right_top() - vec2(85., 0.), 85., 32.),
                Button::new(crate::i18n::tr("Очистить", "Clear")).frame(false),
            )
            .clicked()
        {
            self.shell.search.recent.clear();
            self.save_settings();
            return;
        }
        ui.add_space(8.);
        let mut selected = None;
        ui.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing = Vec2::splat(8.);
            for q in &self.shell.search.recent {
                if ui
                    .add(
                        Button::new(format!("{}  {}", icon::CLOCK, q))
                            .corner_radius(22)
                            .min_size(vec2(44., 44.))
                            .fill(c.card),
                    )
                    .clicked()
                {
                    selected = Some(q.clone());
                }
            }
        });
        if let Some(q) = selected {
            self.query = q;
            self.run_search(ui.ctx());
        }
    }

    pub(in crate::ui) fn provider_playlists(&mut self, ui: &mut Ui) {
        let c = palette(ui.ctx());
        let w = ui.available_width();
        let cols = (((w + 10.) / 320.) as usize).max(1);
        let width = (w + 10.) / cols as f32 - 10.;
        ui.add_space(16.);
        let header = row(ui, w, 32.);
        bold(ui, header.left_center(), crate::i18n::tr("Мои плейлисты", "My playlists"), 16., c.primary, w);
        ui.add_space(8.);
        for (line, strip) in visible_rows(ui, w, self.online_playlists.len().div_ceil(cols), 88.) {
            for col in 0..cols {
                let Some(list) = self.online_playlists.get(line * cols + col) else {
                    break;
                };
                let r = rect(strip.min + vec2(col as f32 * (width + 10.), 0.), width, 78.);
                let resp = hit(ui, r, ("online-playlist", line, col), &list.name);
                let hover = motion::hover(&resp);
                ui.painter().rect(
                    r,
                    14,
                    blend(c.card, c.control, hover),
                    Stroke::new(1_f32, c.line),
                    StrokeKind::Inside,
                );
                let art = rect(r.min + Vec2::splat(11.), 56., 56.);
                ui.painter()
                    .rect_filled(art, 10, blend(c.control, c.accent, 0.12));
                glyph(ui, art.center(), icon::PLAYLIST, 24., c.soft);
                let p = r.left_center() + vec2(79., -11.);
                medium(ui, p, &list.name, 14., c.primary, width - 130.);
                label(
                    ui,
                    p + vec2(0., 22.),
                    &home::count_text(list.count as usize),
                    12.,
                    c.text,
                    width - 130.,
                );
                glyph(
                    ui,
                    r.right_center() - vec2(23. - hover * 2., 0.),
                    icon::ARROW_RIGHT,
                    17.,
                    c.muted,
                );
                if resp.clicked() {
                    if self.page == Page::Settings {
                        return self.open_yandex_selection(list.name.clone(), list.url.clone());
                    }
                    if self.page == Page::Online(Catalog::Yandex) {
                        return self.open_catalog_card(catalog::yandex::catalogue::Card {
                            kind: Kind::Playlist,
                            title: list.name.clone(),
                            url: list.url.clone(),
                            caption: crate::i18n::tr("Мои плейлисты", "My playlists").into(),
                            image: None,
                        });
                    }
                    self.query = list.url.clone();
                    self.request();
                    return;
                }
            }
        }
    }

    pub(in crate::ui) fn provider_tracks(&mut self, ui: &mut Ui) {
        let page = self.page;
        let title = match page {
            Page::Spotify => {
                self.shell.search.rows = 0;
                self.shell.search.activate = false;
                self.shell.search.cursor = 0;
                return self.search_rows(ui, 0..self.results.len(), self.results.len(), false);
            }
            Page::Online(k) => k.name(),
            _ => return,
        };
        if !self.results.is_empty() {
            section(ui, title, None, |ui| {
                self.search_rows(ui, 0..self.results.len(), self.results.len(), false)
            });
        } else if matches!(page,Page::Online(k) if SOURCES.contains(&k)) {
            if self.pending.is_some() {
                section(ui, title, None, waiting);
            } else if self.query.trim().is_empty() && self.online_playlists.is_empty() {
                self.recent_searches(ui);
            } else if self.status == crate::i18n::tr("Нет треков", "No tracks")
                && empty(
                    ui,
                    crate::i18n::tr("Ничего не нашлось", "Nothing found"),
                    crate::i18n::tr("Проверьте название или попробуйте имя исполнителя.", "Check the title or try the artist's name."),
                    true,
                )
            {
                self.choose_scope(ui.ctx(), Page::Search, Scope::All);
            }
        }
    }

    pub(super) fn grouped_results(&mut self, ui: &mut Ui) {
        let local = self.shell.search.local;
        let all = self.shell.search.scope == Scope::All;
        if local == 0
            && self
                .shell
                .search
                .slots
                .iter()
                .all(|(_, slot)| matches!(slot,Slot::Ready(range) if range.is_empty()))
        {
            if empty(
                ui,
                crate::i18n::tr("Ничего не нашлось", "Nothing found"),
                crate::i18n::tr("Проверьте название или попробуйте имя исполнителя.", "Check the title or try the artist's name."),
                !all,
            ) {
                self.choose_scope(ui.ctx(), Page::Search, Scope::All);
            }
            return;
        }
        if local > 0 {
            let n = if all { local.min(4) } else { local };
            if section(
                ui,
                crate::i18n::tr("Моя музыка", "My music"),
                (n < local).then(|| crate::i18n::format_tr!("Все {local}", "All {local}")),
                |ui| self.search_rows(ui, 0..n, n, true),
            ) {
                self.choose_scope(ui.ctx(), Page::Search, Scope::Local);
                return;
            }
        }
        for i in 0..self.shell.search.slots.len() {
            let Some((kind, slot)) = self.shell.search.slots.get(i) else {
                break;
            };
            let kind = *kind;
            let name = match kind {
                Page::Online(k) => k.name(),
                Page::Spotify => "Spotify",
                _ => continue,
            };
            match slot {
                Slot::Waiting => {
                    section(ui, name, None, waiting);
                }
                Slot::Failed(msg) => {
                    let mut retry = false;
                    section(ui, name, None, |ui| {
                        retry = ui.push_id(kind, |ui| retry_button(ui, msg)).inner;
                    });
                    if retry {
                        self.shell.search.load_source(
                            kind,
                            &self.query,
                            &self.store.accounts,
                            self.player.spotify.as_ref().map(|s| &s.api),
                            ui.ctx(),
                        );
                    }
                }
                Slot::Ready(items) => {
                    let items = items.clone();
                    let n = items.len();
                    if section(
                        ui,
                        name,
                        (n > 6).then(|| crate::i18n::format_tr!("Ещё {}", "{} more", n - 6)),
                        |ui| {
                            if n == 0 {
                                let r = row(ui, ui.available_width(), 36.);
                                label(
                                    ui,
                                    r.left_center() - vec2(0., 5.),
                                    crate::i18n::tr("Ничего не нашлось.", "No results found."),
                                    13.,
                                    palette(ui.ctx()).text,
                                    r.width(),
                                );
                            } else {
                                self.search_rows(ui, items, 6, false);
                            }
                        },
                    ) {
                        if kind == Page::Spotify {
                            self.sp.kind = Some(spotify::Kind::Track);
                        }
                        self.choose_scope(ui.ctx(), kind, Scope::All);
                        return;
                    }
                }
            }
        }
    }

    pub(in crate::ui) fn search_rows(
        &mut self,
        ui: &mut Ui,
        range: Range<usize>,
        limit: usize,
        local: bool,
    ) {
        self.catalog_rows(ui, range, limit, local, None);
    }

    pub(super) fn catalog_rows(
        &mut self,
        ui: &mut Ui,
        range: Range<usize>,
        limit: usize,
        local: bool,
        detail: Option<Kind>,
    ) -> Option<catalog::yandex::catalogue::Card> {
        let items = self.results.get(range.clone())?;
        let c = palette(ui.ctx());
        let w = ui.available_width();
        let mut command = None;
        let spotify = self.page == Page::Spotify;
        let ya = self.page == Page::Online(Catalog::Yandex);
        let height = if ya {
            68.
        } else if spotify {
            57.
        } else {
            62.
        };
        let (selected, activate) = if self.page == Page::Settings {
            (None, false)
        } else {
            self.shell
                .search
                .section(ui, items.len().min(limit), height)
        };
        let mut selection = selected.filter(|_| activate);
        let id = Id::new(("results", self.page, range.start, &self.query));
        let progress = motion::arrive(ui.ctx(), id, 0., 0.23);
        for (i, r) in visible_rows(ui, w, items.len().min(limit), height) {
            let t = &items[i];
            let r = r.translate(vec2(0., 6. * (1. - progress)));
            let active = self
                .player
                .current()
                .is_some_and(|v| v.source.same_recording(&t.source));
            let mut cell = ui.new_child(UiBuilder::new().id_salt(id.with((&t.id, i))).max_rect(r));
            let ui = &mut cell;
            ui.multiply_opacity(0.94 + 0.06 * progress);
            let response = hit(ui, r, "play", &t.reason);
            let over = motion::toggle(
                ui.ctx(),
                response.id.with("over"),
                response.contains_pointer() || response.has_focus() || selected == Some(i),
                0.14,
            );
            if i > 0 && !ya {
                ui.painter()
                    .hline(r.x_range(), r.top(), Stroke::new(1_f32, c.line));
            }
            let fill = if spotify {
                c.card.gamma_multiply(if active { 1. } else { over })
            } else {
                c.tint(13).gamma_multiply(over)
            };
            ui.painter().rect_filled(r, 8, fill);
            if response.clicked() {
                selection = Some(i);
            }
            let gutter = if ya { 54. } else { 32. };
            if active {
                equalizer(
                    ui,
                    r.left_center() + vec2(gutter * 0.5, 0.),
                    !self.player.paused,
                );
            } else if ya {
                label(
                    ui,
                    r.left_center() + vec2(22., 0.),
                    &(i + 1).to_string(),
                    14.,
                    c.text,
                    32.,
                );
            }
            let size = if ya { 42. } else { 44. };
            let art = rect(r.left_center() + vec2(gutter, -size * 0.5), size, size);
            self.cover(ui, t, art.min, art.width());
            if over > 0. {
                ui.painter()
                    .rect_filled(art, 8, Color32::from_black_alpha((95. * over) as u8));
                symbol(
                    ui,
                    art.center(),
                    icon::PLAY,
                    19.,
                    Color32::WHITE.gamma_multiply(over),
                    true,
                );
            }
            let right = r.right_center() - vec2(26., 0.);
            let dots = icon_button(ui, right, crate::i18n::tr("Ещё", "More"), icon::DOTS_THREE, 18., false);
            let mut menu = |ui: &mut Ui| {
                let cmd = lists::menu::track(ui, t, &self.player, None, |items| {
                    if self.page == Page::Spotify
                        && matches!(&self.sp.current,spotify::View::Open(uri) if uri.starts_with("spotify:playlist:"))
                        && !self.sp.busy()
                    {
                        items.section(
                            icon::TRASH,
                            crate::i18n::tr("Убрать из плейлиста Spotify", "Remove from Spotify playlist"),
                            lists::menu::Section::RemoveSpotify,
                        );
                    }
                    None
                });
                if let Some(cmd) = cmd {
                    command = Some((t.clone(), cmd));
                }
            };
            response.context_menu(&mut menu);
            let popup_id = dots.id.with("menu");
            if dots.clicked() {
                ui.memory_mut(|m| m.toggle_popup(popup_id));
            }
            popup::popup_above_or_below_widget(
                ui,
                popup_id,
                &dots,
                AboveOrBelow::Below,
                popup::PopupCloseBehavior::CloseOnClickOutside,
                &mut menu,
            );
            let mut dx = 38.;
            if spotify
                && w > 360.
                && let Some(url) = spotify::public_link(t)
            {
                if icon_button(
                    ui,
                    right - vec2(dx, 0.),
                    crate::i18n::tr("Открыть в Spotify", "Open in Spotify"),
                    icon::ARROW_SQUARE_OUT,
                    18.,
                    false,
                )
                .clicked()
                {
                    ui.ctx().open_url(OpenUrl::new_tab(url));
                }
                dx += 38.;
            }
            if w > 440.
                && (self.player.external_queue().is_none()
                    || matches!(t.source, library::Source::Spotify(_)))
            {
                if icon_button(
                    ui,
                    right - vec2(dx, 0.),
                    crate::i18n::tr("В очередь", "Queue"),
                    icon::LIST_PLUS,
                    17.,
                    false,
                )
                .clicked()
                {
                    command = Some((t.clone(), Action::Enqueue(false)));
                }
                dx += 38.;
            }
            if ya && w > 560. {
                if icon_button(
                    ui,
                    right - vec2(dx, 0.),
                    crate::i18n::tr("Не нравится", "Dislike"),
                    icon::THUMBS_DOWN,
                    17.,
                    t.reaction < 0,
                )
                .clicked()
                {
                    command = Some((
                        t.clone(),
                        Action::React(if t.reaction < 0 { 0 } else { -1 }),
                    ));
                }
                dx += 36.;
            }
            if w > 255. {
                let liked = t.reaction > 0;
                if icon_button(
                    ui,
                    right - vec2(dx, 0.),
                    crate::i18n::tr("Нравится", "Like"),
                    icon::HEART,
                    17.,
                    liked,
                )
                .clicked()
                {
                    command = Some((t.clone(), Action::React(if liked { 0 } else { 1 })));
                }
                dx += 31.;
            }
            if w > 360. && self.shell.track_duration && t.duration > 0. {
                dx += 27.;
                label(
                    ui,
                    right - vec2(dx, 0.),
                    &time(t.duration),
                    12.,
                    c.muted,
                    46.,
                );
            }
            if spotify && w > 560. {
                dx += 12.;
                symbol(
                    ui,
                    right - vec2(dx, 0.),
                    icon::PLAY,
                    16.,
                    if active { c.soft } else { c.primary },
                    true,
                );
                dx += 12.;
            }
            let p = art.right_center() + vec2(12., 0.);
            let mut max = right.x - p.x - dx - 8.;
            if ya && w > 790. && detail != Some(Kind::Album) {
                let x = r.left() + w * 0.534;
                if !local
                    && let Some(card) =
                        yandex::link(ui, pos2(x, p.y), right.x - dx - x - 10., t, Kind::Album)
                {
                    return Some(card);
                }
                if local {
                    label(
                        ui,
                        pos2(x, p.y),
                        &t.album,
                        13.,
                        c.text,
                        right.x - dx - x - 10.,
                    );
                }
                max = x - p.x - 12.;
            }
            if self.page == Page::Settings {
                medium(
                    ui,
                    p - vec2(0., 11.),
                    &t.title,
                    14.,
                    if active { c.soft } else { c.primary },
                    max,
                );
                label(ui, p + vec2(0., 11.), &t.artist, 13., c.text, max);
                continue;
            }
            if motion::text_link(
                ui,
                p - vec2(0., 11.),
                &t.title,
                font("medium", 14.),
                if active { c.soft } else { c.primary },
                max,
            ) {
                command = Some((t.clone(), Action::Album));
            }
            let byline = p + vec2(0., 11.);
            if spotify
                && t.artist_links.len() <= 1
                && let Some(links) = t.spotify_links.as_deref()
                && (links.artist.is_some() || t.artist == t.album)
            {
                if let Some(uri) = spotify_byline(ui, byline, max, t, links) {
                    command = Some((t.clone(), Action::SpotifyOpen(uri)));
                }
            } else {
                let extra = if local && max > 190. { 99. } else { 0. };
                if let Some(name) = motion::artist_links(ui, byline, t, 13., c.text, max - extra) {
                    command = Some((t.clone(), Action::NamedArtist(name)));
                }
                if extra > 0. {
                    let width = ui
                        .painter()
                        .layout_no_wrap(t.artist.clone(), FontId::proportional(13.), c.text)
                        .size()
                        .x
                        .min(max - extra);
                    label(
                        ui,
                        byline + vec2(width, 0.),
                        crate::i18n::tr(" · В медиатеке", " · In library"),
                        13.,
                        c.text,
                        extra,
                    );
                }
            }
        }
        if let Some((t, action)) = command {
            self.apply_action(t, action);
        } else if let Some(i) = selection {
            self.player.start(items.to_vec(), i);
            // The artist view paginates releases, not playback tracks.
            if self.page == Page::Spotify && self.sp.current.artist_uri().is_none() {
                self.player.tail = self.sp.cursor.clone().map(spotify::Tail::new);
            }
            if !self.query.trim().is_empty() {
                self.shell.search.remember(&self.query);
                self.save_settings();
            }
        }
        None
    }

    pub(super) fn lyric_results(&mut self, ui: &mut Ui) {
        let coverage = crate::i18n::tr("Поиск по доступным текстам песен в вашей медиатеке.", "Search available lyrics in your library.");
        if !self.query.chars().any(char::is_alphanumeric) {
            empty(ui, crate::i18n::tr("Найдите песню по строке", "Find a song by its lyrics"), coverage, false);
            return;
        }
        let Some(results) = self.shell.search.lyrics.as_ref() else {
            ui.add_space(26.);
            ui.weak(crate::i18n::tr("Ищем по текстам…", "Searching lyrics…"));
            return;
        };
        let Ok(found) = results else {
            ui.add_space(26.);
            if retry_button(ui, crate::i18n::tr("Не удалось выполнить поиск по текстам.", "Could not search lyrics."))
            {
                self.run_search(ui.ctx());
            }
            return;
        };
        if found.items.is_empty() {
            empty(
                ui,
                crate::i18n::tr("Совпадений нет", "No matches"),
                if found.indexed {
                    crate::i18n::tr("Попробуйте более короткую строчку или соседние слова.", "Try a shorter line or the words around it.")
                } else {
                    crate::i18n::tr("В медиатеке пока нет доступных текстов.", "No lyrics available in your library yet.")
                },
                false,
            );
            return;
        }
        let mut play = None;
        let mut navigate = None;
        let count = found.items.len();
        section(ui, crate::i18n::tr("Совпадения в текстах", "Lyrics matches"), None, |ui| {
            ui.weak(coverage);
            let c = palette(ui.ctx());
            let w = ui.available_width();
            let (selected, activate) = self.shell.search.section(ui, count, 78.);
            let Some(Ok(found)) = self.shell.search.lyrics.as_ref() else {
                return;
            };
            if let Some(i) = selected
                && activate
            {
                let (t, line) = &found.items[i];
                play = Some((t.clone(), line.position));
            }
            for (i, r) in visible_rows(ui, w, found.items.len(), 78.) {
                let (t, line) = &found.items[i];
                let response = hit(ui, r, ("lyrics", i), &line.text);
                if response.clicked() {
                    play = Some((t.clone(), line.position));
                }
                ui.painter().rect_filled(
                    r,
                    10,
                    c.tint(13).gamma_multiply(if selected == Some(i) {
                        1.
                    } else {
                        motion::hover(&response)
                    }),
                );
                if self
                    .player
                    .current()
                    .is_some_and(|v| v.source.same_recording(&t.source))
                {
                    equalizer(ui, r.left_center() + vec2(16., 0.), !self.player.paused);
                }
                self.cover(ui, t, r.min + vec2(32., 17.), 44.);
                let p = r.left_center() + vec2(88., 0.);
                if motion::text_link(
                    ui,
                    p - vec2(0., 21.),
                    &t.title,
                    font("medium", 14.),
                    c.primary,
                    w - 168.,
                ) {
                    navigate = Some((t.clone(), Action::Album));
                }
                if let Some(name) = motion::artist_links(ui, p, t, 13., c.text, w - 168.) {
                    navigate = Some((t.clone(), Action::NamedArtist(name)));
                }
                label(ui, p + vec2(0., 21.), &line.text, 14., c.soft, w - 168.);
                symbol(
                    ui,
                    r.right_center() - vec2(65., 0.),
                    icon::PLAY,
                    14.,
                    c.muted,
                    true,
                );
                label(
                    ui,
                    r.right_center() - vec2(49., 0.),
                    &line.position.map(time).unwrap_or_else(|| crate::i18n::tr("Текст", "Lyrics").into()),
                    12.,
                    c.muted,
                    46.,
                );
            }
        });
        if let Some((t, action)) = navigate {
            self.apply_action(t, action);
        } else if let Some((t, pos)) = play {
            self.player.start_at(vec![t], 0, pos.unwrap_or(0.));
            if pos.is_none() {
                self.show_lyrics(true);
            }
        }
    }
}

fn spotify_byline(ui: &Ui, p: Pos2, w: f32, t: &Track, links: &spotify::Links) -> Option<String> {
    let c = palette(ui.ctx());
    let album = w >= 216. && !t.album.is_empty() && t.album != t.artist && links.parent.is_some();
    let mut next = None;
    let mut link = |pos: Pos2, name: &str, target: Option<&String>, width: f32| {
        let width = ui
            .painter()
            .layout_no_wrap(name.into(), FontId::proportional(13.), c.text)
            .size()
            .x
            .min(width);
        let mut color = c.text;
        if let Some(uri) = target
            && width > 1.
        {
            let action = hit(
                ui,
                rect(pos - vec2(0., 9.), width, 18.),
                ("spotify-related", uri),
                name,
            );
            color = blend(color, c.soft, motion::hover(&action));
            if action.clicked() {
                next = Some(uri.clone());
            }
        }
        label(ui, pos, name, 13., color, width + 1.);
        width
    };
    let artist = links
        .artist
        .as_ref()
        .or_else(|| links.parent.as_ref().filter(|_| t.artist == t.album));
    let offset = link(p, &t.artist, artist, if album { w * 0.52 } else { w });
    if album {
        ui.painter()
            .circle_filled(p + vec2(offset + 8., 0.), 1.3, c.muted);
        link(
            p + vec2(offset + 16., 0.),
            &t.album,
            links.parent.as_ref(),
            w - offset - 16.,
        );
    }
    next
}

#[test]
fn spotify_artist_and_album_open_instead_of_starting_playback() {
    let ctx = Context::default();
    install_theme(&ctx);
    let links = spotify::Links {
        artist: Some("spotify:artist:aaaaaaaaaaaaaaaaaaaaaa".into()),
        parent: Some("spotify:album:bbbbbbbbbbbbbbbbbbbbbb".into()),
        ..Default::default()
    };
    let mut track = Track::new(
        "one".into(),
        library::Source::Spotify("spotify:track:cccccccccccccccccccccc".into()),
        "Тест".into(),
    );
    track.artist = "Artist".into();
    track.album = "Album".into();
    for (x, expected) in [(12., &links.artist), (65., &links.parent)] {
        let pos = pos2(x, 21.);
        let button = |pressed| Event::PointerButton {
            pos,
            button: PointerButton::Primary,
            pressed,
            modifiers: Modifiers::NONE,
        };
        let mut target = None;
        for events in [
            vec![],
            vec![Event::PointerMoved(pos), button(true)],
            vec![button(false)],
        ] {
            let _ = ctx.run(
                RawInput {
                    events,
                    ..Default::default()
                },
                |ctx| {
                    CentralPanel::default().frame(Frame::NONE).show(ctx, |ui| {
                        let play = hit(ui, rect(Pos2::ZERO, 380., 57.), "play", "");
                        target = spotify_byline(ui, pos2(5., 21.), 360., &track, &links);
                        assert!(!play.clicked());
                    });
                },
            );
        }
        assert_eq!(&target, expected);
    }
}
