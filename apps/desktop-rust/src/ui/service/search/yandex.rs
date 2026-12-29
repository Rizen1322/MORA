use super::*;
mod detail;
use catalog::yandex::catalogue::{self, Card, Kind, Results, View};
pub(super) use detail::{link, relation};
use tokio::sync::oneshot;

type Pending = oneshot::Receiver<Result<Results, String>>;

fn request(work: impl Future<Output = anyhow::Result<Results>> + Send + 'static) -> Pending {
    let (mut tx, rx) = oneshot::channel();
    tokio::spawn(async move {
        tokio::select! {
            _=tx.closed()=>{},
            result=work=>{let _=tx.send(result.map_err(|e|e.to_string()));}
        }
    });
    rx
}

fn receive(ui: &Ui, pending: &mut Option<Pending>) -> Option<Result<Results, String>> {
    let data = match pending.as_mut()?.try_recv() {
        Err(oneshot::error::TryRecvError::Empty) => {
            ui.ctx().request_repaint_after(Duration::from_millis(100));
            return None;
        }
        Err(_) => Err(crate::i18n::tr("Запрос прерван", "Request interrupted").into()),
        Ok(data) => data,
    };
    *pending = None;
    Some(data)
}

#[derive(Default)]
pub(super) struct Board {
    pub(super) view: Option<View>,
    pub(super) pending: Option<Pending>,
    music: bool,
    releases: Option<Pending>,
    release_page: u32,
    release_error: Option<String>,
    expanded: bool,
    cards: Vec<Card>,
    best: Option<Kind>,
    previous: Vec<View>,
    page: u32,
    more: bool,
    popular: usize,
    error: Option<String>,
}

impl Board {
    fn load(&mut self, accounts: catalog::Accounts, view: View, page: u32) {
        self.view = Some(view.clone());
        self.error = None;
        self.page = page;
        if page == 0 {
            self.best = None;
            self.cards.clear();
            self.more = false;
            self.popular = 0;
            self.expanded = false;
            self.release_error = None;
            self.releases = None;
            if self.music && let View::Detail(card) = view {
                self.pending = Some(request(catalog::music_artist::load(card)));
                return;
            }
            if let View::Detail(card) = &view
                && card.kind == Kind::Artist
            {
                self.load_releases(accounts.clone(), card.clone(), 0);
            }
        }
        self.pending = Some(request(async move {
            catalogue::load(&accounts, view, page).await
        }));
    }

    fn load_releases(&mut self, accounts: catalog::Accounts, artist: Card, page: u32) {
        self.release_page = page;
        self.release_error = None;
        self.releases = Some(request(async move {
            catalogue::releases(&accounts, &artist, page).await
        }));
    }

    fn poll_releases(&mut self, ui: &Ui) -> Option<u32> {
        if self.page == 0 && self.pending.is_some() {
            return None;
        }
        let data = match receive(ui, &mut self.releases)? {
            Ok(data) => data,
            Err(error) => {
                self.release_error = Some(crate::i18n::format_tr!("Не удалось загрузить дискографию. {error}", "Could not load discography. {error}"));
                return None;
            }
        };
        // Keep brief-info covers as a fallback until the first full page arrives.
        if self.release_page == 0 && !data.cards.is_empty() {
            self.cards.retain(|c| c.kind != Kind::Album);
        }
        let mut known: std::collections::HashSet<_> =
            self.cards.iter().map(|c| c.url.clone()).collect();
        let before = self.cards.len();
        let empty = data.cards.is_empty();
        self.cards.extend(
            data.cards
                .into_iter()
                .filter(|c| known.insert(c.url.clone())),
        );
        (data.more && (empty || before < self.cards.len()) && self.release_page < 999)
            .then_some(self.release_page + 1)
    }

    fn next_tracks(&self) -> Option<u32> {
        (self.expanded && self.more && self.pending.is_none() && self.error.is_none())
            .then_some(self.page + 1)
    }

    fn poll(&mut self, ui: &Ui, tracks: &mut Vec<Track>) {
        let Some(result) = receive(ui, &mut self.pending) else {
            return;
        };
        match result {
            Err(error) => self.error = Some(error),
            Ok(mut data) => {
                if self.page > 0 {
                    // Local state can replace a catalog id with the library row id.
                    let known: std::collections::HashSet<_> =
                        tracks.iter().map(|t| t.source.recording()).collect();
                    let mut seen = std::collections::HashSet::new();
                    let had_tracks = !data.tracks.is_empty();
                    data.tracks.retain(|t| {
                        !known.contains(&t.source.recording()) && seen.insert(t.id.clone())
                    });
                    if self.expanded && had_tracks && data.tracks.is_empty() {
                        data.more = false;
                    }
                    let mut known: std::collections::HashSet<_> =
                        self.cards.iter().map(|c| c.url.clone()).collect();
                    data.cards.retain(|c| known.insert(c.url.clone()));
                } else {
                    self.best = data.best;
                    self.popular = data.popular;
                    if let Some(artist) = data.artist {
                        self.view = Some(View::Detail(artist));
                    }
                }
                self.more = data.more && self.page < 999;
                self.cards.extend(data.cards);
                tracks.extend(data.tracks);
            }
        }
    }
}

impl Mora {
    pub(in crate::ui) fn open_catalog_card(&mut self, card: Card) {
        self.results.clear();
        self.yandex_likes = None;
        self.online_playlists.clear();
        let board = &mut self.shell.search.yandex;
        board.music = self.page == Page::Online(Catalog::Music);
        if let Some(previous) = board.view.take() {
            board.previous.push(previous);
        }
        if board.previous.len() > 32 {
            board.previous.remove(0);
        }
        self.shell.search.scope = Scope::All;
        board.load(self.store.accounts.clone(), View::Detail(card), 0);
    }

    pub(crate) fn request_yandex(&mut self) {
        self.shell.search.cancel();
        self.online_playlists.clear();
        self.results.clear();
        self.yandex_likes = None;
        self.pending = None;
        self.status.clear();
        if self.shell.search.scope == Scope::Local {
            let query = normalize(&self.query);
            let terms: Vec<_> = query.split_whitespace().collect();
            self.results.extend(
                self.tracks
                    .iter()
                    .filter(|t| {
                        t.collected()
                            && !self.shell.hidden.contains(&t.id)
                            && matches_track(t, &terms)
                    })
                    .cloned(),
            );
            return;
        }
        if self.store.accounts.yandex.is_none() {
            return;
        }
        let q = self.query.trim();
        let view = match self.shell.search.scope {
            Scope::Likes => return self.load_yandex_likes(false),
            Scope::Playlists => return self.yandex_library(),
            _ if q.is_empty() => View::Home,
            _ if let Some(item) = catalog::yandex::artist_card(q) => View::Detail(item),
            Scope::Yandex(kind) => View::Query(q.into(), Some(kind)),
            _ => View::Query(q.into(), None),
        };
        let track_link = matches!(view, View::Detail(_))
            && q.split(['?', '#'])
                .next()
                .is_some_and(|s| s.trim_end_matches('/').ends_with("/tracks"));
        if matches!(view, View::Detail(_)) {
            self.query.clear();
        }
        self.shell
            .search
            .yandex
            .load(self.store.accounts.clone(), view, 0);
        self.shell.search.yandex.expanded = track_link;
    }

    pub(in crate::ui) fn yandex_collection(&mut self, playlists: bool) {
        self.query.clear();
        self.shell.search.scope = if playlists {
            Scope::Playlists
        } else {
            Scope::Likes
        };
        self.request_yandex();
    }

    pub(super) fn catalog_detail_open(&self) -> bool {
        matches!(self.shell.search.yandex.view, Some(View::Detail(_)))
    }

    pub(in crate::ui) fn close_catalog_detail(&mut self) -> bool {
        if !self.catalog_detail_open() {
            return false;
        }
        self.shell.search.yandex = Default::default();
        self.results.clear();
        true
    }

    pub(super) fn music_artist_hit(&mut self, ui: &mut Ui) -> bool {
        let query = normalize(&self.query);
        if query.is_empty() || self.pending.is_some() {
            return false;
        }
        let Some((name, id)) = self.results.iter().flat_map(|t| &t.artist_links)
            .find(|(name, _)| normalize(name) == query) else { return false };
        let card = catalog::music_artist::card(name, Some(id));
        ui.add_space(16.);
        if hero(ui, &card) {
            self.open_catalog_card(card);
            return true;
        }
        false
    }

    pub(super) fn yandex_results(&mut self, ui: &mut Ui) {
        if self.shell.search.scope == Scope::Local {
            let n = self.results.len();
            let title = if self.query.is_empty() {
                crate::i18n::tr("Ваша музыка", "Your music").into()
            } else {
                crate::i18n::format_tr!("В медиатеке · {n}", "In library · {n}")
            };
            section(ui, &title, None, |ui| self.search_rows(ui, 0..n, n, true));
            return;
        }
        if self.store.accounts.yandex.is_none() {
            ui.add_space(18.);
            self.provider_controls(ui, Catalog::Yandex);
            return;
        }
        if self.page != Page::Online(Catalog::Yandex) {
            return;
        }
        if matches!(self.shell.search.scope, Scope::Likes | Scope::Playlists) {
            if !self.status.is_empty() {
                ui.add_space(10.);
                ui.label(&self.status);
            }
            if self.online_playlists.is_empty() {
                self.provider_tracks(ui);
            } else {
                self.provider_playlists(ui);
            }
            if self.pending.is_none()
                && self.yandex_likes.as_ref().is_some_and(|l| l.more())
                && more_button(ui)
            {
                self.load_yandex_likes(false);
            }
            return;
        }
        if self.query.is_empty()
            && !self.shell.search.recent.is_empty()
            && !matches!(self.shell.search.yandex.view, Some(View::Detail(_)))
        {
            self.recent_searches(ui);
        }
        self.catalog_sections(ui);
    }

    pub(super) fn catalog_sections(&mut self, ui: &mut Ui) {
        let page = self.page;
        let mut board = std::mem::take(&mut self.shell.search.yandex);
        let old = self.results.len();
        board.poll(ui, &mut self.results);
        if self.results.len() > old {
            let mut tracks = self.results.split_off(old);
            self.apply_local_state(&mut tracks);
            self.results.append(&mut tracks);
        }
        let Some(view) = board.view.clone() else {
            return;
        };
        if let View::Detail(artist) = &view
            && let Some(page) = board.poll_releases(ui)
        {
            board.load_releases(self.store.accounts.clone(), artist.clone(), page);
        }
        let action = self.yandex_sections(ui, &board, &view);
        if self.shell.search.yandex.view.is_some() {
            board.previous.push(view);
            self.shell.search.yandex.previous = board.previous;
            return;
        }
        if self.page != page || (!board.music && self.store.accounts.yandex.is_none()) {
            return;
        }
        if matches!(
            action,
            Some(Open::Back | Open::Card(_) | Open::Search | Open::Type(_))
        ) {
            ui.scroll_to_rect(rect(ui.min_rect().min, 1., 1.), Some(Align::Min));
        }
        match action {
            Some(Open::Type(kind)) => {
                self.choose_scope(ui.ctx(), self.page, Scope::Yandex(kind));
                return;
            }
            Some(Open::Card(item)) => {
                if !self.query.trim().is_empty() {
                    self.shell.search.remember(&self.query);
                    self.save_settings();
                }
                board.previous.push(view);
                if board.previous.len() > 32 {
                    board.previous.remove(0);
                }
                self.results.clear();
                board.load(self.store.accounts.clone(), View::Detail(item), 0);
            }
            Some(Open::Search) if board.music => {
                self.results.clear();
                self.shell.focus_search = true;
                return;
            }
            Some(Open::Search) => {
                self.shell.search.scope = Scope::All;
                self.request_yandex();
                return;
            }
            Some(Open::Back) => {
                if let Some(view) = board.previous.pop() {
                    self.results.clear();
                    board.load(self.store.accounts.clone(), view, 0);
                } else if board.music {
                    self.results.clear();
                    if self.query.trim().is_empty() {
                        self.music_artist_back();
                    } else {
                        self.request();
                    }
                    return;
                } else {
                    self.request_yandex();
                    return;
                }
            }
            Some(Open::AllTracks) | None => {
                if action.is_some() {
                    board.expanded = !board.expanded;
                }
                if let Some(page) = board.next_tracks() {
                    board.load(self.store.accounts.clone(), view, page);
                }
            }
            Some(Open::Releases) => {
                if let View::Detail(card) = view {
                    board.load_releases(self.store.accounts.clone(), card, board.release_page);
                }
            }
            Some(Open::Page(page)) => board.load(self.store.accounts.clone(), view, page),
        }
        if board.pending.is_some() || board.releases.is_some() {
            ui.ctx().request_repaint_after(Duration::from_millis(100));
        }
        self.shell.search.yandex = board;
    }
}

enum Open {
    Type(Kind),
    Card(Card),
    Search,
    Back,
    Page(u32),
    AllTracks,
    Releases,
}

fn more_button(ui: &mut Ui) -> bool {
    ui.add_space(16.);
    let r = row(ui, 168., 40.);
    solid_button(
        ui,
        r,
        "ya-more",
        icon::CARET_DOWN,
        crate::i18n::tr("Показать ещё", "Show more"),
        false,
        true,
    )
}

impl Mora {
    fn yandex_sections(&mut self, ui: &mut Ui, b: &Board, view: &View) -> Option<Open> {
        let mut open = None;
        let home = matches!(view, View::Home);
        let all = matches!(view, View::Query(_, None));
        if let View::Detail(card) = view
            && let Some(action) = self.ya_detail(ui, card)
        {
            return Some(action);
        }
        let detail = match view {
            View::Detail(card) => Some(card.kind),
            _ => None,
        };
        if b.pending.is_some() && b.page == 0 {
            section(ui, if b.music { Catalog::Music.name() } else { Catalog::Yandex.name() }, None, rows::waiting);
            return None;
        }
        if all && let Some(kind) = b.best {
            section(ui, crate::i18n::tr("Лучшее совпадение", "Top match"), None, |ui| {
                if kind == Kind::Track
                    && let Some(t) = self.results.first()
                {
                    let item = Card {
                        kind,
                        url: String::new(),
                        title: t.title.clone(),
                        caption: t.artist.clone(),
                        image: t.cover.clone(),
                    };
                    if hero(ui, &item) {
                        self.player.start(self.results.clone(), 0);
                        self.shell.search.remember(&self.query);
                        self.save_settings();
                    }
                } else if let Some(card) = b.cards.iter().find(|c| c.kind == kind)
                    && hero(ui, card)
                {
                    open = Some(Open::Card(card.clone()));
                }
            });
        }
        if !self.results.is_empty() {
            let n = if !b.expanded && b.popular > 0 {
                b.popular.min(self.results.len())
            } else {
                self.results.len()
            };
            let title = if b.expanded {
                crate::i18n::tr("Все треки", "All tracks")
            } else if b.popular > 0 {
                crate::i18n::tr("Популярное", "Popular")
            } else if home {
                crate::i18n::tr("Ваши любимые треки", "Your liked tracks")
            } else {
                crate::i18n::tr("Треки", "Tracks")
            };
            if section(
                ui,
                title,
                (all && b.more).then(|| crate::i18n::tr("Больше треков", "More tracks").into()),
                |ui| {
                    if let Some(card) = self.catalog_rows(ui, 0..n, n, false, detail) {
                        open = Some(Open::Card(card));
                    }
                },
            ) {
                open = Some(Open::Type(Kind::Track));
            }
            if detail == Some(Kind::Artist) && (b.popular < self.results.len() || b.more) {
                ui.add_space(12.);
                let r = row(ui, 195., 36.);
                if solid_button(
                    ui,
                    r,
                    "ya-all-tracks",
                    "",
                    if b.expanded {
                        crate::i18n::tr("Свернуть", "Minimize")
                    } else {
                        crate::i18n::tr("Показать все треки", "Show all tracks")
                    },
                    false,
                    true,
                ) {
                    return Some(Open::AllTracks);
                }
            }
        }
        if detail == Some(Kind::Artist) {
            if let Some(msg) = &b.error {
                if rows::retry_button(ui, msg) {
                    return Some(Open::Page(b.page));
                }
            } else if b.pending.is_some() {
                ui.weak(crate::i18n::tr("Загружаю треки…", "Loading tracks…"));
            } else if self.results.is_empty() && b.more && !b.expanded {
                return Some(Open::AllTracks);
            }
        }
        let mut kinds = [Kind::Artist, Kind::Album, Kind::Playlist];
        if detail == Some(Kind::Artist) {
            kinds.swap(0, 1);
        }
        for kind in kinds {
            let items: Vec<_> = b
                .cards
                .iter()
                .filter(|c| c.kind == kind)
                .take(if all { 8 } else { usize::MAX })
                .collect();
            if items.is_empty() {
                continue;
            }
            let title = match kind {
                Kind::Artist if home => crate::i18n::tr("Исполнители из вашей коллекции", "Artists in your collection"),
                Kind::Artist if matches!(view, View::Detail(_)) => crate::i18n::tr("Похожие исполнители", "Similar artists"),
                Kind::Artist => crate::i18n::tr("Исполнители", "Artists"),
                Kind::Album if detail == Some(Kind::Artist) => crate::i18n::tr("Дискография", "Discography"),
                Kind::Album => crate::i18n::tr("Альбомы и синглы", "Albums and singles"),
                _ => crate::i18n::tr("Плейлисты", "Playlists"),
            };
            let action = all.then(|| {
                if kind == Kind::Artist {
                    crate::i18n::tr("Показать всех", "Show all").into()
                } else {
                    crate::i18n::tr("Показать все", "Show all").into()
                }
            });
            if section(ui, title, action, |ui| {
                if let Some(card) = grid(ui, &items) {
                    open = Some(Open::Card(card));
                }
            }) {
                open = Some(Open::Type(kind));
            }
        }
        if let Some(msg) = &b.release_error {
            ui.add_space(12.);
            if ui
                .push_id("discography", |ui| rows::retry_button(ui, msg))
                .inner
            {
                return Some(Open::Releases);
            }
        } else if b.releases.is_some() {
            ui.weak(crate::i18n::tr("Загружаю дискографию…", "Loading discography…"));
        }
        if detail != Some(Kind::Artist)
            && let Some(msg) = &b.error
        {
            ui.add_space(18.);
            if rows::retry_button(ui, msg) {
                return Some(Open::Page(b.page));
            }
        } else if detail != Some(Kind::Artist) && b.pending.is_some() {
            ui.add_space(16.);
            ui.spinner();
        } else if self.results.is_empty()
            && b.cards.is_empty()
            && b.error.is_none()
            && b.releases.is_none()
        {
            rows::empty(
                ui,
                if home {
                    crate::i18n::tr("Найдите музыку в каталоге", "Find music in the catalog")
                } else {
                    crate::i18n::tr("Ничего не нашлось", "Nothing found")
                },
                crate::i18n::tr("Введите название трека, имя исполнителя или название альбома.", "Enter a track title, artist name or album title."),
                false,
            );
        } else if detail != Some(Kind::Artist) && b.popular == 0 && b.more && more_button(ui) {
            return Some(Open::Page(b.page + 1));
        }
        if let View::Detail(card) = view && !card.url.is_empty() {
            ui.add_space(18.);
            let label = if b.music {
                crate::i18n::tr("Открыть в YouTube Music ↗", "Open in YouTube Music ↗")
            } else {
                crate::i18n::tr("Открыть на Яндекс Музыке ↗", "Open in Yandex Music ↗")
            };
            if ui.link(label).clicked() {
                ui.ctx().open_url(OpenUrl::new_tab(card.url.clone()));
            }
        }
        open
    }
}

fn section(ui: &mut Ui, title: &str, action: Option<String>, show: impl FnOnce(&mut Ui)) -> bool {
    let c = palette(ui.ctx());
    ui.add_space(38.);
    let r = row(ui, ui.available_width(), 30.);
    bold(
        ui,
        r.left_center(),
        title,
        22.,
        c.primary,
        r.width() - if action.is_some() { 132. } else { 0. },
    );
    let clicked = action.is_some_and(|text| {
        let area = rect(r.right_top() - vec2(128., 0.), 128., 30.);
        let resp = hit(ui, area, ("ya-section", title), "");
        let text = ui.painter().layout_no_wrap(
            text,
            font("medium", 13.),
            blend(c.muted, c.soft, motion::hover(&resp)),
        );
        ui.painter().galley(
            area.right_center() - vec2(text.size().x, text.size().y / 2.),
            text,
            c.text,
        );
        resp.clicked()
    });
    ui.add_space(20.);
    show(ui);
    clicked
}

fn art(ui: &Ui, r: Rect, item: &Card) {
    let c = palette(ui.ctx());
    let round = item.kind == Kind::Artist;
    let radius = if round {
        (r.width() / 2.).round() as u8
    } else {
        12
    };
    ui.painter().rect_filled(r, radius, c.card);
    if let Some(url) = item.image.as_deref() {
        let mut photo = Image::new(url);
        if round && let Ok(load::ImagePoll::Ready { image }) = ui.ctx().try_load_image(url, Default::default()) {
            let size = vec2(image.width() as f32, image.height() as f32);
            photo = photo.uv(Rect::from_center_size(pos2(0.5, 0.5), Vec2::splat(size.min_elem()) / size));
        }
        photo.texture_options(TextureOptions::LINEAR.with_mipmap_mode(Some(TextureFilter::Linear)))
            .corner_radius(radius)
            .paint_at(ui, r);
    } else {
        glyph(
            ui,
            r.center(),
            if round { icon::USER } else { icon::MUSIC_NOTES },
            r.width() * 0.32,
            c.muted,
        );
    }
}

fn hero(ui: &mut Ui, item: &Card) -> bool {
    let c = palette(ui.ctx());
    let r = row(ui, ui.available_width().min(780.), 164.);
    let resp = hit(ui, r, "ya-best", &item.title);
    let hover = motion::hover(&resp);
    ui.painter().rect(
        r,
        20,
        blend(c.card, c.control, hover),
        Stroke::new(1_f32, c.line),
        StrokeKind::Inside,
    );
    let image = rect(r.min + Vec2::splat(24.), 116., 116.);
    art(ui, image, item);
    let p = r.left_center() + vec2(164., 0.);
    let width = r.width() - 188.;
    label(
        ui,
        p - vec2(0., 37.),
        match item.kind {
            Kind::Album => crate::i18n::tr("Альбом", "Album"),
            Kind::Artist => crate::i18n::tr("Исполнитель", "Artist"),
            Kind::Track => crate::i18n::tr("Трек", "Track"),
            Kind::Playlist => crate::i18n::tr("Плейлист", "Playlist"),
        },
        13.,
        c.text,
        width,
    );
    bold(ui, p - vec2(0., 2.), &item.title, 29., c.primary, width);
    let hint = if item.kind == Kind::Track {
        crate::i18n::tr("Слушать", "Play")
    } else {
        crate::i18n::tr("Открыть страницу →", "Open page →")
    };
    label(
        ui,
        p + vec2(0., 38.),
        hint,
        13.,
        blend(c.text, c.soft, hover),
        width,
    );
    resp.clicked()
}

fn grid(ui: &mut Ui, items: &[&Card]) -> Option<Card> {
    let c = palette(ui.ctx());
    let w = ui.available_width();
    let cols = (((w + 12.) / 160.) as usize).max(1);
    let width = (w + 12.) / cols as f32 - 12.;
    let height = width + 52.;
    for (i, strip) in visible_rows(ui, w, items.len().div_ceil(cols), height + 12.) {
        for j in 0..cols {
            let Some(card) = items.get(i * cols + j) else {
                break;
            };
            let r = rect(
                strip.min + vec2((width + 12.) * j as f32, 0.),
                width,
                height,
            );
            let resp = hit(ui, r, ("ya-card", &card.url, i, j), &card.title);
            let hover = motion::hover(&resp);
            let r = r.translate(vec2(0., -hover * 2.));
            ui.painter().rect(
                r,
                16,
                blend(c.panel, c.card, hover),
                Stroke::new(1_f32, blend(c.line, c.soft, hover * 0.4)),
                StrokeKind::Inside,
            );
            let image = rect(r.min + Vec2::splat(11.), width - 22., width - 22.);
            art(ui, image, card);
            medium(
                ui,
                image.left_bottom() + vec2(0., 20.),
                &card.title,
                15.,
                c.primary,
                image.width(),
            );
            label(
                ui,
                image.left_bottom() + vec2(0., 41.),
                &card.caption,
                13.,
                c.muted,
                image.width(),
            );
            if resp.clicked() {
                return Some((*card).clone());
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    fn song(id: &str) -> Track {
        let mut t = Catalog::Yandex.track(id, "Проверка").unwrap();
        t.artist = "Тестовый исполнитель".into();
        t.album = "Альбом".into();
        t.yandex_artist = Some("17".into());
        t
    }

    fn app() -> Mora {
        let mut store = store::Store::open(None).unwrap();
        store.accounts = catalog::Accounts {
            yandex: Some("fixture".into()),
            ..Default::default()
        };
        let mut m = Mora::from_store(store, String::new(), []);
        m.switch_page(Page::Online(Catalog::Yandex));
        m.query = "fixture".into();
        m
    }

    fn render(m: &mut Mora, width: f32) -> Vec<String> {
        let ctx = Context::default();
        install_theme(&ctx);
        let output = ctx.run(
            RawInput {
                screen_rect: Some(rect(Pos2::ZERO, width, 1600.)),
                ..Default::default()
            },
            |ctx| {
                motion::configure(ctx, true);
                CentralPanel::default().frame(Frame::NONE).show(ctx, |ui| {
                    m.browser(ui);
                    assert!(ui.min_rect().width() <= width + 1.);
                });
            },
        );
        output
            .shapes
            .into_iter()
            .filter_map(|s| match s.shape {
                Shape::Text(t) => Some(t.galley.text().to_owned()),
                _ => None,
            })
            .collect()
    }

    fn response(m: &mut Mora, data: Results) {
        let (tx, rx) = oneshot::channel();
        m.shell.search.yandex.pending = Some(rx);
        assert!(tx.send(Ok(data)).is_ok());
    }

    #[test]
    fn music_artist_shows_release_and_radio_controls_without_a_yandex_account() {
        for width in [590., 1048.] {
            let mut m = Mora::from_store(store::Store::open(None).unwrap(), String::new(), []);
            m.switch_page(Page::Online(Catalog::Music));
            let artist = catalog::music_artist::card("Solo", Some("UCsolo"));
            m.shell.search.yandex = Board {
                music: true,
                view: Some(View::Detail(artist)),
                ..Default::default()
            };
            let mut song = Catalog::Music.track("abcdefghijk", "Song").unwrap();
            song.artist = "Solo".into();
            response(&mut m, Results {
                tracks: vec![song],
                popular: 5,
                cards: vec![Card {
                    kind: Kind::Album, title: "Record".into(), caption: "2025".into(),
                    url: "https://music.youtube.com/browse/MPREabc".into(), image: None,
                }, catalog::music_artist::card("Guest", Some("UCguest"))],
                ..Default::default()
            });
            let screen = render(&mut m, width);
            for text in ["Solo", "Song", "Record", "Guest", crate::i18n::tr("Радио артиста", "Artist radio")] {
                assert!(screen.iter().any(|s| s == text), "{screen:?}");
            }
            assert!(screen.iter().all(|text| !text.contains(Catalog::Yandex.name())));
        }
    }

    #[test]
    fn catalog_displays_fixture_sections_and_deduplicates_only_page_overlap() {
        for width in [590., 1096.] {
            let mut m = app();
            let t = song("4:2");
            let artist = detail::relation(&t, Kind::Artist).unwrap();
            let album = detail::relation(&t, Kind::Album).unwrap();
            m.shell.search.yandex.view = Some(View::Query(m.query.clone(), None));
            response(
                &mut m,
                Results {
                    tracks: vec![t.clone()],
                    cards: vec![artist.clone(), album.clone()],
                    best: Some(Kind::Artist),
                    more: true,
                    ..Default::default()
                },
            );
            let labels = render(&mut m, width);
            for text in [
                "Яндекс Музыка",
                "Лучшее совпадение",
                "Плейлисты",
                "Альбомы и синглы",
                "Показать ещё",
            ] {
                assert!(
                    labels.iter().any(|label| label == text),
                    "{width}: {text} not in {labels:?}"
                );
            }
            m.shell.search.yandex.page = 1;
            response(
                &mut m,
                Results {
                    tracks: vec![t.clone(), song("7:5")],
                    cards: vec![album.clone()],
                    ..Default::default()
                },
            );
            render(&mut m, width);
            assert_eq!(m.shell.search.yandex.cards.len(), 2);
            assert_eq!(m.results.len(), 2);
            for card in [artist, album] {
                m.results.clear();
                m.shell.search.yandex = Board {
                    view: Some(View::Detail(card)),
                    ..Default::default()
                };
                response(
                    &mut m,
                    Results {
                        tracks: vec![t.clone(), t.clone()],
                        ..Default::default()
                    },
                );
                let labels = render(&mut m, width);
                assert!(labels.iter().any(|text| text == "Сохранить"));
                assert_eq!(m.results.len(), 2);
            }
        }
    }

    #[test]
    fn detail_actions_fit_artist_and_album_cards_at_every_breakpoint() {
        let ctx = Context::default();
        install_theme(&ctx);
        let mut m = app();
        *m.results = vec![song("4:2")];
        for kind in [Kind::Artist, Kind::Album] {
            let card = detail::relation(&m.results[0], kind).unwrap();
            for w in [324., 402., 565., 750., 790., 830., 925., 1096.] {
                let out = ctx.run(
                    RawInput {
                        screen_rect: Some(rect(Pos2::ZERO, w, 800.)),
                        ..Default::default()
                    },
                    |ctx| {
                        CentralPanel::default().frame(Frame::NONE).show(ctx, |ui| {
                            m.ya_detail(ui, &card);
                        });
                    },
                );
                let hero = out
                    .shapes
                    .iter()
                    .find_map(|s| match &s.shape {
                        Shape::Rect(p) if p.rect.width() >= w - 1. && p.rect.height() > 200. => {
                            Some(p.rect)
                        }
                        _ => None,
                    })
                    .unwrap();
                let like = out
                    .shapes
                    .iter()
                    .find_map(|s| match &s.shape {
                        Shape::Text(t) if t.galley.text() == "Лайкнуть все" => {
                            Some(t.visual_bounding_rect())
                        }
                        _ => None,
                    })
                    .unwrap_or_else(|| panic!("missing like action at {w}"));
                assert!(
                    hero.shrink(14.).contains_rect(like),
                    "{w}: {hero:?}, {like:?}"
                );
            }
        }
    }

    #[test]
    fn active_recording_has_three_left_bars_instead_of_a_number() {
        let ctx = Context::default();
        install_theme(&ctx);
        let mut m = app();
        *m.results = vec![song("4:2")];
        m.player.queue = vec![song("4")];
        m.player.paused = false;
        for page in [
            Page::Online(Catalog::Yandex),
            Page::Spotify,
            Page::Search,
            Page::Settings,
        ] {
            m.page = page;
            let out = ctx.run(RawInput::default(), |ctx| {
                motion::configure(ctx, true);
                CentralPanel::default()
                    .frame(Frame::NONE)
                    .show(ctx, |ui| m.search_rows(ui, 0..1, 1, false));
            });
            assert!(
                !out.shapes
                    .iter()
                    .any(|s| matches!(&s.shape,Shape::Text(t) if t.galley.text()=="1"))
            );
            let bars=out.shapes.iter().filter(|s| matches!(&s.shape,Shape::Rect(p) if p.rect.right()<40. && p.rect.width()==3.)).count();
            assert_eq!(bars, 3, "{page:?}");
        }
    }

    #[test]
    fn paged_artist_keeps_tracks_and_discography_independent() {
        let ctx = Context::default();
        let mut b = Board::default();
        let mut tracks = vec![];
        let ready = |value| {
            let (tx, rx) = oneshot::channel();
            assert!(tx.send(value).is_ok());
            Some(rx)
        };
        let _ = ctx.run(RawInput::default(), |ctx| {
            CentralPanel::default().show(ctx, |ui| {
                for page in 0..3 {
                    let start = 50 * page;
                    let mut songs: Vec<_> = (start..(start + 50).min(123))
                        .map(|id| song(&format!("{}:2", id + 1)))
                        .collect();
                    if page > 0 {
                        songs.insert(0, song("1:99"));
                    }
                    b.page = page;
                    b.pending = ready(Ok(Results {
                        tracks: songs,
                        more: page < 2,
                        popular: 5,
                        ..Default::default()
                    }));
                    b.poll(ui, &mut tracks);
                    if page == 0 {
                        assert_eq!(b.next_tracks(), None);
                        tracks[0].id = "local-row".into();
                        b.expanded = true;
                    }
                    assert_eq!(b.next_tracks(), (page < 2).then_some(page + 1));
                }
                assert_eq!(tracks.len(), 123);
                b.cards
                    .push(detail::relation(&tracks[0], Kind::Artist).unwrap());
                for page in 0..4 {
                    b.release_page = page;
                    let start = page * 20;
                    if page == 2 {
                        b.releases = ready(Err("fixture".to_string()));
                        assert_eq!(b.poll_releases(ui), None);
                        assert_eq!(b.cards.len(), 41);
                        assert!(b.release_error.take().is_some());
                    }
                    let cards = (start..(start + 20).min(63))
                        .map(|id| {
                            detail::relation(&song(&format!("2:{}", id + 1)), Kind::Album).unwrap()
                        })
                        .collect();
                    b.releases = ready(Ok(Results {
                        cards,
                        more: page < 3,
                        ..Default::default()
                    }));
                    assert_eq!(b.poll_releases(ui), (page < 3).then_some(page + 1));
                }
                assert_eq!(b.cards.len(), 64);
                assert_eq!(tracks.len(), 123);
            });
        });
    }

    #[test]
    fn artist_album_and_playlist_cover_never_overlap_track_text() {
        let ctx = Context::default();
        install_theme(&ctx);
        let mut m = app();
        *m.results = vec![song("4:2")];
        for kind in [Kind::Album, Kind::Artist, Kind::Playlist] {
            for w in [324., 600., 980.] {
                let mut render = || {
                    ctx.run(
                        RawInput {
                            screen_rect: Some(rect(Pos2::ZERO, w, 200.)),
                            events: vec![Event::PointerMoved(pos2(74., 34.))],
                            ..Default::default()
                        },
                        |ctx| {
                            motion::configure(ctx, true);
                            CentralPanel::default().frame(Frame::NONE).show(ctx, |ui| {
                                m.catalog_rows(ui, 0..1, 1, false, Some(kind));
                            });
                        },
                    )
                };
                render();
                let out = render();
                let bounds = |txt: &str| {
                    out.shapes
                        .iter()
                        .find_map(|s| match &s.shape {
                            Shape::Text(t) if t.galley.text() == txt => {
                                Some(t.visual_bounding_rect())
                            }
                            _ => None,
                        })
                        .unwrap_or_else(|| panic!("{kind:?} {w}: missing {txt}"))
                };
                let play = bounds(icon::PLAY);
                assert!((play.center().x - 75.).abs() < 3.);
                assert!(bounds("Проверка").left() >= 106.);
                assert!(bounds("Тестовый исполнитель").left() >= 106.);
            }
        }
    }

    #[test]
    fn leaving_cancels_the_old_provider_and_local_scope_has_no_network() {
        let mut m = app();
        let (tx, rx) = oneshot::channel();
        m.shell.search.yandex.pending = Some(rx);
        m.shell.search.scope = Scope::Local;
        m.request_yandex();
        assert!(tx.is_closed());
        assert!(!m.shell.search.loading() && !m.shell.search.submitted());
    }
}
