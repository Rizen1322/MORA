//! Both the row's ⋯ button and its context menu use the same keyboard cursor
//! and the same actions. A section is discarded as soon as the menu closes.
use super::*;
use crate::{library::Source, player::Edit};

#[derive(Default, Debug, Clone, Copy, PartialEq, Hash)]
pub(in crate::ui) enum Section {
    #[default]
    Main,
    Discover,
    Info,
    Manage,
    RemoveSpotify,
    Smart,
    Queue,
    Played,
    Mix,
    Style,
    Lab,
    Group(&'static str),
    Effect(usize),
    Rate,
    Blend,
}

#[derive(Default, Clone, Copy)]
struct State {
    last: u64,
    section: Section,
    keyboard: Option<usize>,
    count: usize,
}

pub(in crate::ui) struct Menu<'a> {
    pub(in crate::ui) ui: &'a mut Ui,
    state: State,
    index: usize,
    enter: bool,
}

impl Menu<'_> {
    pub(in crate::ui) fn page(&self) -> Section {
        self.state.section
    }

    pub(in crate::ui) fn note(&mut self, text: &str) {
        let c = palette(self.ui.ctx());
        let w = self.ui.available_width();
        let galley =
            self.ui
                .painter()
                .layout(text.to_owned(), FontId::proportional(12.), c.text, w - 24.);
        let r = row(self.ui, w, galley.size().y + 14.);
        self.ui
            .painter()
            .galley(r.min + vec2(12., 7.), galley, c.text);
    }

    pub(in crate::ui) fn choice(&mut self, title: &str, selected: bool) -> bool {
        self.button(
            if selected {
                icon::CHECK_CIRCLE
            } else {
                icon::CIRCLE
            },
            title,
            selected,
            false,
        )
    }

    pub(in crate::ui) fn toggle(&mut self, title: &str, value: &mut bool) -> bool {
        let changed = self.button(
            if *value {
                icon::TOGGLE_RIGHT
            } else {
                icon::TOGGLE_LEFT
            },
            title,
            *value,
            false,
        );
        if changed {
            *value = !*value;
        }
        changed
    }

    pub(in crate::ui) fn item(&mut self, icon: &str, title: &str) -> bool {
        self.button(icon, title, false, false)
    }

    fn button(&mut self, icon: &str, title: &str, checked: bool, more: bool) -> bool {
        let c = palette(self.ui.ctx());
        let index = self.index;
        self.index += 1;
        let r = row(self.ui, self.ui.available_width(), 40.);
        let resp = hit(self.ui, r, (index, title), "");
        let focus = self.state.keyboard == Some(index);
        if focus && !self.ui.clip_rect().contains_rect(r) {
            self.ui.scroll_to_rect(r, None);
        }
        let hover = motion::toggle(
            self.ui.ctx(),
            resp.id.with("ink"),
            resp.hovered() || focus,
            0.13,
        );
        self.ui
            .painter()
            .rect_filled(r, 10, c.accent.gamma_multiply(0.15 * hover));
        let p = r.left_center();
        symbol(
            self.ui,
            p + vec2(21., 0.),
            icon,
            18.,
            if checked { c.soft } else { c.primary },
            checked,
        );
        let inset = if more { 65. } else { 51. };
        label(
            self.ui,
            p + vec2(40., 0.),
            title,
            14.,
            c.primary,
            r.width() - inset,
        );
        if more {
            glyph(
                self.ui,
                r.right_center() - vec2(19., 0.),
                icon::CARET_RIGHT,
                16.,
                c.primary,
            );
        }
        let clicked = resp.clicked() || focus && self.enter;
        if resp.hovered()
            && self
                .ui
                .painter()
                .layout_no_wrap(title.into(), FontId::proportional(14.), c.primary)
                .size()
                .x
                > r.width() - inset
        {
            resp.on_hover_text(title);
        }
        clicked
    }

    pub(in crate::ui) fn section(&mut self, icon: &str, title: &str, next: Section) {
        if self.button(icon, title, false, icon != icon::ARROW_LEFT) {
            self.state.section = next;
            self.state.keyboard = None;
            self.enter = false;
            self.ui.ctx().request_repaint();
        }
    }

    pub(in crate::ui) fn separator(&mut self) {
        let r = row(self.ui, self.ui.available_width(), 9.);
        self.ui.painter().hline(
            r.x_range(),
            r.center().y,
            Stroke::new(1_f32, palette(self.ui.ctx()).line),
        );
    }
}

pub(in crate::ui) fn chip(ui: &mut Ui, icon: &str, title: &str, selected: bool) -> Response {
    let c = palette(ui.ctx());
    let w = ui
        .painter()
        .layout_no_wrap(title.to_owned(), font("medium", 13.), c.primary)
        .size()
        .x;
    let r = row(ui, (w + 49.).min(ui.max_rect().width()), 34.);
    let resp = hit(ui, r, (icon, title), "");
    let hover = motion::hover(&resp);
    let active = motion::toggle(ui.ctx(), resp.id.with("active"), selected, 0.18);
    let bg = blend(c.control, c.hover, hover).lerp_to_gamma(c.accent.gamma_multiply(0.14), active);
    let ink = blend(c.text, c.soft, active.max(hover * 0.4));
    ui.painter()
        .rect(r, 17, bg, Stroke::new(1_f32, c.line), StrokeKind::Inside);
    glyph(ui, r.left_center() + vec2(18., 0.), icon, 16., ink);
    medium(
        ui,
        r.left_center() + vec2(32., 0.),
        title,
        13.,
        ink,
        r.width() - 39.,
    );
    resp
}

pub(in crate::ui) fn dropdown<T>(
    ui: &mut Ui,
    title: &str,
    width: f32,
    draw: impl FnOnce(&mut Menu<'_>) -> Option<T>,
) -> Option<T> {
    let trigger = chip(ui, icon::CARET_DOWN, title, false);
    let id = trigger.id.with("popup");
    if trigger.clicked() {
        ui.memory_mut(|m| m.toggle_popup(id));
    }
    popup::popup_above_or_below_widget(
        ui,
        id,
        &trigger,
        AboveOrBelow::Below,
        popup::PopupCloseBehavior::CloseOnClickOutside,
        |ui| show(ui, id, width, draw),
    )
    .flatten()
}

pub(in crate::ui) fn show<T>(
    ui: &mut Ui,
    key: impl std::hash::Hash,
    width: f32,
    draw: impl FnOnce(&mut Menu<'_>) -> Option<T>,
) -> Option<T> {
    let c = palette(ui.ctx());
    let id = ui.id().with(("list-menu", key));
    let pass = ui.ctx().cumulative_pass_nr();
    let mut state = ui
        .data_mut(|d| d.remove_temp::<State>(id))
        .filter(|s| s.last + 1 >= pass)
        .unwrap_or_default();
    state.last = pass;
    let (up, down, enter) = ui.input_mut(|i| {
        if i.pointer.delta().length_sq() > 0. {
            state.keyboard = None;
        }
        (
            i.consume_key(Modifiers::NONE, Key::ArrowUp),
            i.consume_key(Modifiers::NONE, Key::ArrowDown),
            i.consume_key(Modifiers::NONE, Key::Enter),
        )
    });
    let count = state.count.max(1);
    if up {
        state.keyboard = Some((state.keyboard.unwrap_or(0) + count - 1) % count);
    } else if down {
        state.keyboard = Some(state.keyboard.map_or(0, |i| (i + 1) % count));
    }
    let origin = ui.cursor().min;
    let shape = ui.painter().add(Shape::Noop);
    let large = state.section != Section::Main;
    let width =
        if large { width.max(264.) } else { width }.min(ui.ctx().screen_rect().width() - 28.);
    ui.set_width(width);
    ui.spacing_mut().item_spacing.y = 0.;
    // Popup areas remember the previous page's height. Let a longer submenu
    // grow again before constraining the excess to a scroll area.
    let height = (ui.ctx().screen_rect().height() - 36.).clamp(120., 550.);
    ui.set_max_height(height);
    let (choice, state) = ScrollArea::vertical()
        .max_height(height)
        .id_salt((id, state.section))
        .auto_shrink([false, true])
        .show(ui, |ui| {
            ui.set_width(width);
            let mut menu = Menu {
                ui,
                state,
                index: 0,
                enter,
            };
            let choice = draw(&mut menu);
            menu.state.count = menu.index;
            (choice, menu.state)
        })
        .inner;
    let r = rect(origin, width, ui.cursor().top() - origin.y).expand(8.);
    let fill = blend(c.card, c.accent, if c.light { 0.08 } else { 0.12 });
    ui.painter()
        .set(shape, Shape::rect_filled(r, c.radius.unwrap_or(15), fill));
    if choice.is_some() {
        ui.close_menu();
        ui.memory_mut(|m| m.close_popup());
    } else {
        ui.data_mut(|d| d.insert_temp(id, state));
    }
    choice
}

pub(in crate::ui) fn track(
    ui: &mut Ui,
    t: &Track,
    p: &Playback,
    index: Option<usize>,
    extra: impl FnOnce(&mut Menu<'_>) -> Option<Action>,
) -> Option<Action> {
    let mut copy = None;
    let chosen = show(ui, (&t.id, index), 218., |m| {
        let section = m.state.section;
        if section != Section::Main {
            m.section(
                icon::ARROW_LEFT,
                crate::i18n::tr("Назад", "Back"),
                if section == Section::RemoveSpotify {
                    Section::Manage
                } else {
                    Section::Main
                },
            );
        }
        let mut action = None;
        match section {
            Section::Main => {
                if t.available && m.item(icon::PLAY, crate::i18n::tr("Слушать", "Play")) {
                    action = Some(Action::Play(index));
                }
                if (p.current().is_none() || p.can_edit())
                    && index.is_none_or(|i| i > p.index + 1)
                    && m.item(icon::ARROW_BEND_DOWN_RIGHT, crate::i18n::tr("Играть следующим", "Play next"))
                {
                    action = Some(index.map_or(Action::Enqueue(true), |i| {
                        Action::Queue(Edit::Move(i, p.index + 1))
                    }));
                }
                let external = p.external_queue().is_some();
                if (!external || matches!(t.source, Source::Spotify(_)))
                    && m.item(
                        icon::LIST_PLUS,
                        if external {
                            crate::i18n::tr("В очередь Spotify Connect", "Queue on Spotify Connect")
                        } else {
                            crate::i18n::tr("Добавить в очередь", "Add to queue")
                        },
                    )
                {
                    action = Some(Action::Enqueue(false));
                }
                if m.item(icon::MUSIC_NOTES_PLUS, crate::i18n::tr("Добавить в плейлист", "Add to playlist")) {
                    action = Some(Action::AddPlaylist);
                }
                if t.available && m.item(icon::ENVELOPE_SIMPLE, crate::i18n::tr("Музыкальная открытка", "Music postcard"))
                {
                    action = Some(Action::Postcard);
                }
                if m.item(icon::SWAP, crate::i18n::tr("Другой источник", "Other source")) {
                    action = Some(Action::Replace);
                }
                m.separator();
                m.section(icon::RADIO, crate::i18n::tr("Найти похожее", "Find similar"), Section::Discover);
                m.section(icon::VINYL_RECORD, crate::i18n::tr("Сведения о треке", "Track info"), Section::Info);
                m.section(icon::PENCIL_SIMPLE, crate::i18n::tr("Ещё действия", "More actions"), Section::Manage);
                let liked = t.reaction > 0;
                let disliked = t.reaction < 0;
                if m.button(
                    icon::HEART,
                    if liked {
                        crate::i18n::tr("Убрать из любимого", "Remove from Favorites")
                    } else {
                        crate::i18n::tr("Нравится", "Like")
                    },
                    liked,
                    false,
                ) {
                    action = Some(Action::React(if liked { 0 } else { 1 }));
                }
                if m.button(
                    icon::HEART_BREAK,
                    if disliked {
                        crate::i18n::tr("Снять дизлайк", "Remove dislike")
                    } else {
                        crate::i18n::tr("Не нравится", "Dislike")
                    },
                    disliked,
                    false,
                ) {
                    action = Some(Action::React(if disliked { 0 } else { -1 }));
                }
            }
            Section::Discover => {
                if m.item(icon::RADIO, crate::i18n::tr("Похожее на этот трек", "Similar to this track")) {
                    action = Some(Action::Station(false));
                }
                if !t.artist.is_empty()
                    && (t.yandex_artist.is_some()
                        || !matches!(t.source, Source::Remote(Catalog::Yandex, _)))
                    && m.item(icon::RADIO, crate::i18n::tr("Радио по исполнителю", "Artist radio"))
                {
                    action = Some(Action::Station(true));
                }
            }
            Section::Info => {
                let spotify = t.spotify_links.as_ref().filter(|_| p.spotify.is_some());
                if let Some(parent) = spotify.and_then(|s| s.parent.as_ref()) {
                    let title = if parent.starts_with("spotify:show:") {
                        crate::i18n::tr("Открыть подкаст", "Open podcast")
                    } else {
                        crate::i18n::tr("К альбому", "Go to album")
                    };
                    if m.item(icon::VINYL_RECORD, title) {
                        action = Some(Action::SpotifyOpen(parent.clone()));
                    }
                } else if !t.album.is_empty()
                    && t.collected()
                    && m.item(icon::VINYL_RECORD, crate::i18n::tr("К альбому", "Go to album"))
                {
                    action = Some(Action::Album);
                }
                if let Some(artist) = spotify.and_then(|s| s.artist.as_ref()) {
                    if m.item(icon::USER, crate::i18n::tr("Открыть артиста", "Open artist")) {
                        action = Some(Action::SpotifyOpen(artist.clone()));
                    }
                } else if let Some(id) = &t.soundcloud_artist {
                    if m.item(icon::SOUNDCLOUD_LOGO, crate::i18n::tr("Открыть артиста SoundCloud", "Open SoundCloud artist")) {
                        action = Some(Action::SoundCloudArtist(id.clone()));
                    }
                } else if !t.artist.is_empty() && t.collected() && m.item(icon::USER, &t.artist) {
                    action = Some(Action::Artist);
                }
                if let Some(url) = spotify::public_link(t)
                    && m.item(icon::LINK, crate::i18n::tr("Скопировать ссылку Spotify", "Copy Spotify link"))
                {
                    copy = Some(url);
                }
                m.separator();
                let c = palette(m.ui.ctx());
                let r = row(m.ui, m.ui.available_width(), 50.);
                let pos = r.left_top() + vec2(12., 14.);
                bold(m.ui, pos, &t.title, 14., c.primary, r.width() - 24.);
                let info = format!("{} · {}", t.artist, time(t.duration));
                label(
                    m.ui,
                    pos + vec2(0., 20.),
                    &info,
                    12.,
                    c.text,
                    r.width() - 24.,
                );
            }
            Section::Manage => {
                if t.available && matches!(t.source, Source::Remote(..)) {
                    if t.downloaded {
                        m.note(crate::i18n::tr("Скачано на устройство", "Downloaded to device"));
                    } else if p.downloading(t) {
                        m.note(crate::i18n::tr("Скачивание…", "Downloading…"));
                    } else if m.item(icon::DOWNLOAD_SIMPLE, crate::i18n::tr("Скачать на устройство", "Download to device")) {
                        action = Some(Action::Download);
                    }
                }
                if m.item(icon::STACK, crate::i18n::tr("В медиатеку", "Add to library")) {
                    action = Some(Action::Save);
                }
                if let Some(i) = index.filter(|i| p.can_edit() && *i > p.index) {
                    if i > p.index + 1 && m.item(icon::ARROW_UP, crate::i18n::tr("Выше", "Move up")) {
                        action = Some(Action::Queue(Edit::Move(i, i - 1)));
                    }
                    if i + 1 < p.queue.len() && m.item(icon::ARROW_DOWN, crate::i18n::tr("Ниже", "Move down")) {
                        action = Some(Action::Queue(Edit::Move(i, i + 1)));
                    }
                    if m.item(icon::X, crate::i18n::tr("Убрать из очереди", "Remove from queue")) {
                        action = Some(Action::Queue(Edit::Remove(i)));
                    }
                }
                if matches!(t.source, Source::Spotify(_)) {
                    for (title, cmd) in [
                        (crate::i18n::tr("Сохранить в Spotify", "Save to Spotify"), Action::SpotifySave(true)),
                        (crate::i18n::tr("В плейлист Spotify", "Add to Spotify playlist"), Action::SpotifyPlaylist),
                        (crate::i18n::tr("Убрать из Spotify", "Remove from Spotify"), Action::SpotifySave(false)),
                    ] {
                        if m.item(icon::SPOTIFY_LOGO, title) {
                            action = Some(cmd);
                        }
                    }
                }
                if let Some(cmd) = extra(m) {
                    action = Some(cmd);
                }
            }
            Section::RemoveSpotify => {
                m.note(crate::i18n::tr("Если трек повторяется, исчезнут все его копии в этом плейлисте Spotify.", "All copies of this track will be removed from this Spotify playlist."));
                if m.item(icon::TRASH, crate::i18n::tr("Убрать все вхождения", "Remove all copies")) {
                    action = Some(Action::SpotifyRemove);
                }
            }
            _ => {}
        }
        action
    });
    if let Some(url) = copy {
        ui.ctx().copy_text(url);
        ui.close_menu();
        ui.memory_mut(|m| m.close_popup());
    }
    chosen
}
