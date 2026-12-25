use super::*;
mod detail;
use catalog::yandex::catalogue::{self, Card, Kind, Results, View};
pub(super) use detail::{link, relation};
use tokio::sync::oneshot;

#[derive(Default)]
pub(super) struct Board {
    pub(super) view: Option<View>,
    pub(super) pending: Option<oneshot::Receiver<Result<Results, String>>>,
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
        let (mut tx, rx) = oneshot::channel();
        self.pending = Some(rx);
        self.view = Some(view.clone());
        self.error = None;
        self.page = page;
        if page == 0 {
            self.best = None;
            self.cards.clear();
            self.more = false;
            self.popular = 0;
        }
        tokio::spawn(async move {
            tokio::select! {
                _=tx.closed()=>{},
                result=catalogue::load(&accounts,view,page)=>{
                    let _=tx.send(result.map_err(|e|e.to_string()));
                }
            }
        });
    }

    fn poll(&mut self, ui: &Ui, tracks: &mut Vec<Track>) {
        let Some(rx) = &mut self.pending else { return };
        let result = match rx.try_recv() {
            Err(oneshot::error::TryRecvError::Empty) => {
                ui.ctx().request_repaint_after(Duration::from_millis(100));
                return;
            }
            Err(_) => Err("Запрос прерван".into()),
            Ok(data) => data,
        };
        self.pending = None;
        match result {
            Err(error) => self.error = Some(error),
            Ok(mut data) => {
                if self.page > 0 {
                    let mut known: std::collections::HashSet<_> =
                        tracks.iter().map(|t| t.id.clone()).collect();
                    data.tracks.retain(|t| known.insert(t.id.clone()));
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
    pub(in crate::ui) fn open_yandex_card(&mut self, card: Card) {
        self.results.clear();
        self.yandex_likes = None;
        self.online_playlists.clear();
        let board = &mut self.shell.search.yandex;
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
            Scope::Yandex(kind) => View::Query(q.into(), Some(kind)),
            _ => View::Query(q.into(), None),
        };
        self.shell
            .search
            .yandex
            .load(self.store.accounts.clone(), view, 0);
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

    pub(super) fn yandex_detail_open(&self) -> bool {
        matches!(self.shell.search.yandex.view, Some(View::Detail(_)))
    }

    pub(super) fn yandex_results(&mut self, ui: &mut Ui) {
        if self.shell.search.scope == Scope::Local {
            let n = self.results.len();
            let title = if self.query.is_empty() {
                "Ваша музыка".into()
            } else {
                format!("В медиатеке · {n}")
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
        let action = self.yandex_sections(ui, &board, &view);
        if self.shell.search.yandex.view.is_some() {
            board.previous.push(view);
            self.shell.search.yandex.previous = board.previous;
            return;
        }
        if self.page != Page::Online(Catalog::Yandex) || self.store.accounts.yandex.is_none() {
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
            Some(Open::Search) => {
                self.shell.search.scope = Scope::All;
                self.request_yandex();
                return;
            }
            Some(Open::Back) => {
                if let Some(view) = board.previous.pop() {
                    self.results.clear();
                    board.load(self.store.accounts.clone(), view, 0);
                } else {
                    self.request_yandex();
                    return;
                }
            }
            Some(Open::AllTracks) => board.popular = 0,
            Some(Open::Page(page)) => board.load(self.store.accounts.clone(), view, page),
            None => {}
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
}

fn more_button(ui: &mut Ui) -> bool {
    ui.add_space(16.);
    let r = row(ui, 168., 40.);
    solid_button(
        ui,
        r,
        "ya-more",
        icon::CARET_DOWN,
        "Показать ещё",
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
            section(ui, "Яндекс Музыка", None, rows::waiting);
            return None;
        }
        if all && let Some(kind) = b.best {
            section(ui, "Лучшее совпадение", None, |ui| {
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
            let n = if b.popular > 0 {
                b.popular.min(self.results.len())
            } else {
                self.results.len()
            };
            let title = if b.popular > 0 {
                "Популярное"
            } else if home {
                "Ваши любимые треки"
            } else {
                "Треки"
            };
            if section(
                ui,
                title,
                (all && b.more).then(|| "Больше треков".into()),
                |ui| {
                    if let Some(card) = self.catalog_rows(ui, 0..n, n, false, detail) {
                        open = Some(Open::Card(card));
                    }
                },
            ) {
                open = Some(Open::Type(Kind::Track));
            }
            if b.popular > 0 && (b.popular < self.results.len() || b.more) {
                ui.add_space(12.);
                let r = row(ui, 195., 36.);
                if solid_button(
                    ui,
                    r,
                    "ya-all-tracks",
                    "",
                    "Показать все треки",
                    false,
                    true,
                ) {
                    return Some(Open::AllTracks);
                }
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
                Kind::Artist if home => "Исполнители из вашей коллекции",
                Kind::Artist if matches!(view, View::Detail(_)) => "Похожие исполнители",
                Kind::Artist => "Исполнители",
                Kind::Album if detail == Some(Kind::Artist) => "Дискография",
                Kind::Album => "Альбомы и синглы",
                _ => "Плейлисты",
            };
            let action = all.then(|| {
                if kind == Kind::Artist {
                    "Показать всех".into()
                } else {
                    "Показать все".into()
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
        if let Some(msg) = &b.error {
            ui.add_space(18.);
            if rows::retry_button(ui, msg) {
                return Some(Open::Page(b.page));
            }
        } else if b.pending.is_some() {
            ui.add_space(16.);
            ui.spinner();
        } else if self.results.is_empty() && b.cards.is_empty() {
            rows::empty(
                ui,
                if home {
                    "Найдите музыку в каталоге"
                } else {
                    "Ничего не нашлось"
                },
                "Введите название трека, имя исполнителя или название альбома.",
                false,
            );
        } else if b.popular == 0 && b.more && more_button(ui) {
            return Some(Open::Page(b.page + 1));
        }
        if let View::Detail(card) = view {
            ui.add_space(18.);
            if ui.link("Открыть на Яндекс Музыке ↗").clicked() {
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
        Image::new(url)
            .texture_options(TextureOptions::LINEAR.with_mipmap_mode(Some(TextureFilter::Linear)))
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
            Kind::Album => "Альбом",
            Kind::Artist => "Исполнитель",
            Kind::Track => "Трек",
            Kind::Playlist => "Плейлист",
        },
        13.,
        c.text,
        width,
    );
    bold(ui, p - vec2(0., 2.), &item.title, 29., c.primary, width);
    let hint = if item.kind == Kind::Track {
        "Слушать"
    } else {
        "Открыть страницу →"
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
