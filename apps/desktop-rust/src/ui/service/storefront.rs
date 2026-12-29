use super::*;
use spotify::Kind;

mod collections;

fn title(view: &View) -> &'static str {
    match view {
        View::Home => crate::i18n::tr("Недавние и любимые треки", "Recent and liked tracks"),
        View::Music | View::Top => crate::i18n::tr("Мой топ", "My top tracks"),
        View::Podcasts | View::Episodes => crate::i18n::tr("Мои выпуски", "My episodes"),
        View::Saved => crate::i18n::tr("Любимые треки Spotify", "Spotify liked tracks"),
        View::Playlists => crate::i18n::tr("Мои плейлисты", "My playlists"),
        View::Albums => crate::i18n::tr("Мои альбомы", "My albums"),
        View::Artists => crate::i18n::tr("Мои артисты", "My artists"),
        View::TopArtists => crate::i18n::tr("Мои топ-артисты", "My top artists"),
        View::Shows => crate::i18n::tr("Мои подкасты", "My podcasts"),
        View::Recent => crate::i18n::tr("Недавно слушали", "Recently played"),
        View::Search(Kind::Album, q) if q == "tag:new" => crate::i18n::tr("Новинки", "New releases"),
        View::Find => crate::i18n::tr("Поиск Spotify", "Search Spotify"),
        View::SearchAll(_) => crate::i18n::tr("Треки", "Tracks"),
        View::Search(kind, _) => crate::i18n::label(KINDS.iter().find(|(k, _)| k == kind).unwrap().1),
        View::Open(uri) => match uri.split(':').nth(1) {
            Some("artist") => crate::i18n::tr("Релизы", "Releases"),
            Some("playlist") => crate::i18n::tr("Плейлист Spotify", "Spotify playlist"),
            Some("album") => crate::i18n::tr("Альбом Spotify", "Spotify album"),
            Some("show") => crate::i18n::tr("Подкаст Spotify", "Spotify podcast"),
            Some("episode") => crate::i18n::tr("Выпуск Spotify", "Spotify episode"),
            _ => crate::i18n::tr("Трек Spotify", "Spotify track"),
        },
    }
}

fn may_import(view: &View) -> bool {
    matches!(view, View::Saved)
        || matches!(view,View::Open(uri) if uri.starts_with("spotify:playlist:")||uri.starts_with("spotify:album:"))
}

pub(super) fn popup_menu(
    ui: &Ui,
    anchor: &Response,
    content: impl FnOnce(&mut lists::menu::Menu<'_>) -> Option<()>,
) {
    let id = anchor.id.with("menu");
    if anchor.clicked() {
        ui.memory_mut(|m| m.toggle_popup(id));
    }
    popup::popup_above_or_below_widget(
        ui,
        id,
        anchor,
        AboveOrBelow::Below,
        popup::PopupCloseBehavior::CloseOnClickOutside,
        |ui| lists::menu::show(ui, id, 248., content),
    );
}

fn tab(ui: &mut Ui, name: &str, ico: &str, active: bool) -> Response {
    let c = palette(ui.ctx());
    let width = ui
        .painter()
        .layout_no_wrap(name.into(), font("medium", 14.), c.primary)
        .size()
        .x;
    let r = row(ui, width + 56., 44.);
    let resp = hit(ui, r, ("spotify-tab", name), "");
    let selected = motion::toggle(ui.ctx(), resp.id.with("active"), active, 0.17);
    let hover = motion::hover(&resp);
    ui.painter().rect(
        r,
        22,
        c.tint((14. * hover) as u8)
            .lerp_to_gamma(c.accent.gamma_multiply(0.13), selected),
        Stroke::new(1_f32, c.line.gamma_multiply(selected)),
        StrokeKind::Inside,
    );
    let fg = blend(c.text, c.primary, hover.max(selected));
    glyph(ui, r.left_center() + vec2(23., 0.), ico, 18., fg);
    medium(
        ui,
        r.left_center() + vec2(40., 0.),
        name,
        14.,
        fg,
        width + 3.,
    );
    resp
}

fn search(
    ui: &mut Ui,
    query: &mut String,
    kind: &mut Option<Kind>,
    focus: &mut bool,
) -> Option<View> {
    let c = palette(ui.ctx());
    let w = ui.available_width();
    let r = row(ui, w, 58.);
    ui.painter().rect(
        r,
        29,
        c.card,
        Stroke::new(1_f32, c.line),
        StrokeKind::Inside,
    );
    glyph(
        ui,
        r.left_center() + vec2(25., 0.),
        icon::MAGNIFYING_GLASS,
        20.,
        c.muted,
    );
    let submit = rect(r.right_top() + vec2(-99., 8.), 91., 42.);
    let old = *kind;
    let field = rect(
        r.min + vec2(47., 7.),
        (submit.left() - r.left() - 81.).max(20.),
        44.,
    );
    let resp = ui.new_child(UiBuilder::new().max_rect(r)).put(
        field,
        TextEdit::singleline(query)
            .id(Id::new("search-input"))
            .font(FontId::proportional(14.))
            .char_limit(250)
            .frame(false)
            .margin(Margin::symmetric(0, 12))
            .desired_width(field.width())
            .hint_text(crate::i18n::tr("Поиск Spotify", "Search Spotify")),
    );
    if resp.has_focus() {
        ui.painter()
            .rect_stroke(r, 29, Stroke::new(1_f32, c.soft), StrokeKind::Inside);
    }
    if !query.is_empty()
        && icon_button(
            ui,
            submit.left_center() - vec2(17., 0.),
            crate::i18n::tr("Очистить запрос", "Clear search"),
            icon::X,
            15.,
            false,
        )
        .clicked()
    {
        query.clear();
        *focus = true;
    }
    if *focus {
        resp.request_focus();
        *focus = false;
    }
    let entered = resp.lost_focus() && ui.input(|i| i.key_pressed(Key::Enter));
    let go = solid_button(
        ui,
        submit,
        "spotify-submit",
        "",
        crate::i18n::tr("Найти", "Search"),
        true,
        !query.trim().is_empty(),
    );
    ui.add_space(8.);
    ui.horizontal_wrapped(|ui| {
        ui.spacing_mut().item_spacing = Vec2::splat(6.);
        ui.spacing_mut().button_padding = vec2(10., 7.);
        ui.selectable_value(kind, None, crate::i18n::tr("Всё", "All"));
        for (k, name) in KINDS {
            ui.selectable_value(kind, Some(k), crate::i18n::label(name));
        }
    });
    (!query.trim().is_empty() && (go || entered || old != *kind))
        .then(|| View::search(*kind, query))
}

impl Mora {
    fn spotify_navigation(&mut self, ui: &mut Ui) {
        let c = palette(ui.ctx());
        ui.add_space(18.);
        let before = self.query.clone();
        let mut next = search(
            ui,
            &mut self.query,
            &mut self.sp.kind,
            &mut self.shell.focus_search,
        );
        let now = ui.input(|i| i.time);
        if self.query != before {
            self.sp.cancel_catalog();
            self.pending = None;
            self.sp.importing = None;
            self.sp.cursor = None;
            self.results.clear();
            self.sp.collections.clear();
            self.status.clear();
            if self.query.trim().is_empty() {
                next = Some(View::Find);
            } else if next.is_none() {
                self.sp.search_due = Some(now + 0.35);
                self.status = crate::i18n::tr("Поиск…", "Search…").into();
            }
        }
        if let Some(due) = self.sp.search_due
            && next.is_none()
        {
            if now >= due {
                next = Some(View::search(self.sp.kind, &self.query));
            } else {
                ui.ctx()
                    .request_repaint_after(Duration::from_secs_f64(due - now));
            }
        }
        ui.add_space(16.);
        let mut back = false;
        ui.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing = Vec2::splat(8.);
            if !self.sp.previous.is_empty() && tab(ui, crate::i18n::tr("Назад", "Back"), icon::ARROW_LEFT, false).clicked()
            {
                back = true;
                next = self.sp.previous.pop();
            }
            for (name, ico, view) in [
                (crate::i18n::tr("Главная", "Home"), icon::HOUSE, View::Home),
                (crate::i18n::tr("Мои плейлисты", "My playlists"), icon::PLAYLIST, View::Playlists),
                (crate::i18n::tr("Любимое", "Favorites"), icon::HEART, View::Saved),
                (crate::i18n::tr("Мои альбомы", "My albums"), icon::DISC, View::Albums),
                (crate::i18n::tr("Мои артисты", "My artists"), icon::MICROPHONE_STAGE, View::Artists),
            ] {
                let active =
                    self.sp.current == view || view == View::Home && self.sp.current.home();
                if tab(ui, name, ico, active).clicked() {
                    next = Some(view);
                }
            }
            let more = tab(ui, crate::i18n::tr("Ещё", "More"), icon::CARET_DOWN, false);
            popup_menu(ui, &more, |m| {
                for view in [
                    View::Shows,
                    View::Episodes,
                    View::Recent,
                    View::Top,
                    View::TopArtists,
                    View::Search(Kind::Album, "tag:new".into()),
                ] {
                    if m.choice(title(&view), self.sp.current == view) {
                        next = Some(view);
                        return Some(());
                    }
                }
                m.separator();
                if m.item(icon::MUSIC_NOTES_PLUS, crate::i18n::tr("Создать плейлист", "Create playlist")) {
                    self.choose_spotify_playlist(None);
                    return Some(());
                }
                None
            });
            let target = self
                .player
                .remote()
                .map(|r| format!("Connect · {}", r.device.name));
            let devices = tab(
                ui,
                target.as_deref().unwrap_or("Connect"),
                icon::DEVICES,
                target.is_some(),
            );
            if devices.clicked() && self.sp.devices.is_empty() {
                self.spotify_devices();
            }
            popup_menu(ui, &devices, |ui| self.spotify_devices_menu(ui));
            let btn = row(ui, 36., 44.);
            if icon_button(
                ui,
                btn.center(),
                crate::i18n::tr("Очередь", "Queue"),
                icon::QUEUE,
                20.,
                self.shell.queue,
            )
            .clicked()
            {
                self.show_queue(!self.shell.queue);
            }
        });
        if self.sp.current.home() {
            ui.add_space(8.);
            let area = row(ui, ui.available_width().min(336.), 36.);
            let mut active = match self.sp.current {
                View::Music => 1,
                View::Podcasts => 2,
                _ => 0,
            };
            if segments(
                ui,
                area,
                "spotify-shelf",
                &mut active,
                &[(0, crate::i18n::tr("Все", "All")), (1, crate::i18n::tr("Музыка", "Music")), (2, crate::i18n::tr("Подкасты", "Podcasts"))],
            ) {
                next = Some([View::Home, View::Music, View::Podcasts][active].clone());
            }
        }
        ui.add_space(10.);
        let divider = row(ui, ui.available_width(), 1.);
        ui.painter()
            .hline(divider.x_range(), divider.top(), Stroke::new(1_f32, c.line));
        if let Some(view) = next {
            if !matches!(&view, View::Search(_,q) if q != "tag:new")
                && !matches!(&view, View::SearchAll(_))
                && !matches!(&view, View::Open(_) if !back)
            {
                self.query.clear();
            }
            self.browse_spotify(view, false, !back);
        }
    }

    fn spotify_results_header(&mut self, ui: &mut Ui) {
        let c = palette(ui.ctx());
        let view = &self.sp.current;
        let heading = match view {
            View::Open(uri) => ui
                .data(|d| d.get_temp::<String>(Id::new(("spotify-collection", uri))))
                .or_else(|| {
                    let track = self.results.first()?;
                    if uri.starts_with("spotify:album:") || uri.starts_with("spotify:show:") {
                        Some(track.album.clone())
                    } else {
                        None
                    }
                })
                .filter(|s| !s.is_empty()),
            _ => None,
        };
        let import = may_import(view) && (!self.results.is_empty() || self.sp.cursor.is_some());
        let create = *view == View::Playlists;
        let has_action = import || create;
        let w = ui.available_width();
        let same_line = has_action && w > 440.;
        let r = row(ui, w, if same_line { 34. } else { 26. });
        bold(
            ui,
            r.left_center(),
            heading.as_deref().unwrap_or_else(|| title(view)),
            16.,
            c.primary,
            if same_line { w - 196. } else { w },
        );
        if has_action {
            let btn = if same_line {
                rect(r.right_top() - vec2(180., 0.), 180., 34.)
            } else {
                ui.add_space(8.);
                row(ui, 180., 34.)
            };
            let cancel = self.sp.importing.is_some();
            let (ico, name) = if create {
                (icon::PLUS, crate::i18n::tr("Создать плейлист", "Create playlist"))
            } else if cancel {
                (icon::X, crate::i18n::tr("Отменить импорт", "Cancel import"))
            } else {
                (icon::PLUS, crate::i18n::tr("В плейлист MORA", "Add to MORA playlist"))
            };
            if solid_button(
                ui,
                btn,
                "spotify-view-action",
                ico,
                name,
                false,
                cancel || self.pending.is_none(),
            ) {
                if create {
                    self.choose_spotify_playlist(None);
                } else if cancel {
                    self.sp.importing = None;
                    self.pending = None;
                    self.status.clear();
                } else {
                    self.import_spotify();
                }
            }
        }
        ui.add_space(14.);
    }

    pub(super) fn spotify_catalog(&mut self, ui: &mut Ui) {
        let artist = self.sp.current.artist_uri().is_some();
        if artist {
            if self.spotify_artist_detail(ui) {
                return;
            }
        } else {
            self.spotify_navigation(ui);
            if self.sp.current.artist_uri().is_some() {
                return;
            }
        }
        ui.add_space(16.);
        if let Some(sp) = self
            .player
            .spotify
            .as_mut()
            .filter(|s| !s.notice.is_empty())
        {
            ui.horizontal_wrapped(|ui| {
                ui.label(&sp.notice);
                if sp.native.is_none()
                    && !sp.connecting()
                    && ui.button(crate::i18n::tr("Подключить плеер заново", "Reconnect player")).clicked()
                {
                    sp.connect_player(self.player.volume, self.player.sound.quality);
                }
            });
            ui.add_space(12.);
        }
        if self.sp.current == View::Find && self.sp.search_due.is_none() {
            ui.label(crate::i18n::tr("Введите запрос или выберите раздел медиатеки Spotify.", "Enter a search term or choose a section of your Spotify library."));
            return;
        }
        let empty = self.results.is_empty() && self.sp.collections.is_empty();
        let overview = matches!(self.sp.current, View::SearchAll(_));
        if overview && !self.results.is_empty() {
            if home::section(ui, crate::i18n::tr("Треки", "Tracks"), crate::i18n::tr("Показать все", "Show all")) {
                self.browse_spotify(View::Search(Kind::Track, self.query.clone()), false, true);
                return;
            }
            self.provider_tracks(ui);
        }
        if (self.sp.current.home() || overview) && !self.sp.collections.is_empty() {
            self.spotify_shelves(ui);
        }
        if artist {
            if !self.results.is_empty() {
                ui.heading(crate::i18n::tr("Треки", "Tracks"));
                ui.add_space(8.);
                self.provider_tracks(ui);
            }
            if !self.sp.collections.is_empty() {
                ui.add_space(20.);
                ui.heading(crate::i18n::tr("Дискография", "Discography"));
                ui.add_space(12.);
                self.spotify_collections(ui);
            }
        } else if !overview && (!self.sp.current.home() || !self.results.is_empty()) {
            self.spotify_results_header(ui);
            if !self.sp.current.home() {
                self.spotify_collections(ui);
            }
        }
        if !artist && !overview && !self.results.is_empty() {
            self.provider_tracks(ui);
        }
        let wait = self
            .player
            .spotify
            .as_ref()
            .and_then(|sp| sp.api.wait_message());
        if wait.is_some() {
            ui.ctx().request_repaint_after(Duration::from_secs(1));
        }
        if !self.status.is_empty() || empty || wait.is_some() {
            ui.add_space(8.);
            let c = palette(ui.ctx());
            let mut retry = false;
            Frame::NONE
                .fill(c.card)
                .corner_radius(14)
                .inner_margin(16)
                .show(ui, |ui| {
                    ui.set_width(ui.available_width());
                    let message = if self.status.is_empty() || self.status == crate::i18n::tr("Ничего не найдено", "Nothing found")
                    {
                        if self.sp.current == View::Playlists {
                            crate::i18n::tr("У вас пока нет плейлистов.", "You have no playlists yet.")
                        } else {
                            crate::i18n::tr("Ничего не найдено", "Nothing found")
                        }
                    } else {
                        &self.status
                    };
                    ui.horizontal_wrapped(|ui| {
                        if self.pending.is_some() {
                            ui.spinner();
                        }
                        ui.label(RichText::new(wait.as_deref().unwrap_or(message)).color(c.text));
                        if wait.is_none()
                            && self.sp.search_due.is_none()
                            && self.pending.is_none()
                            && ui.button(crate::i18n::tr("Повторить", "Retry")).clicked()
                        {
                            retry = true;
                        }
                    });
                });
            if retry {
                if let Some(sp) = &self.player.spotify {
                    sp.api.retry_sections();
                }
                self.browse_spotify(self.sp.current.clone(), false, false);
            }
        }
        if self.sp.cursor.is_some() && self.pending.is_none() {
            ui.add_space(14.);
            let r = row(ui, ui.available_width(), 34.);
            if solid_button(
                ui,
                rect(r.right_top() - vec2(154., 0.), 154., 34.),
                "spotify-more",
                icon::CARET_DOWN,
                crate::i18n::tr("Показать ещё", "Show more"),
                false,
                true,
            ) {
                self.browse_spotify(self.sp.current.clone(), true, false);
            }
        }
    }
}

#[test]
fn catalog_fits_narrow_and_wide_windows_without_replacing_queue() {
    use crate::library::Source;
    let ctx = Context::default();
    install_theme(&ctx);
    let mut app = Mora::from_store(store::Store::open(None).unwrap(), String::new(), []);
    app.page = Page::Spotify;
    let uri = "spotify:track:aaaaaaaaaaaaaaaaaaaaaa".to_string();
    let mut track = Track::new(uri.clone(), Source::Spotify(uri), "Тестовый трек".into());
    track.artist = "Тестовый артист".into();
    track.album = "Тестовый альбом".into();
    app.player.queue.push(track.clone());
    app.results.push(track);
    app.sp.collections = ["playlist", "show", "album", "artist"]
        .map(|kind| spotify::Collection {
            uri: format!("spotify:{kind}:bbbbbbbbbbbbbbbbbbbbbb"),
            name: "Коллекция".into(),
            description: "Тест".into(),
            cover: None,
        })
        .into();
    for width in [340., 600., 1096.] {
        let _ = ctx.run(
            RawInput {
                screen_rect: Some(rect(Pos2::ZERO, width, 2000.)),
                ..Default::default()
            },
            |ctx| {
                CentralPanel::default().frame(Frame::NONE).show(ctx, |ui| {
                    ui.spacing_mut().item_spacing.y = 0.;
                    app.spotify_catalog(ui);
                    assert!(
                        ui.min_rect().width() <= width + 1.,
                        "{width}: {:?}",
                        ui.min_rect()
                    );
                    assert!(ui.min_rect().height() > 900.);
                });
            },
        );
    }
    assert!(app.pending.is_none());
    assert_eq!(app.player.queue.len(), 1);
    assert_eq!(app.player.queue[0].id, app.results[0].id);
}

#[cfg(test)]
mod search_tests {
    use super::*;
    use crate::radio::Channel;
    use crate::ui::service::search::Scope;
    use serde_json::json;

    fn app() -> Mora {
        let mut db = store::Store::open(None).unwrap();
        db.accounts = Default::default();
        Mora::from_store(db, String::new(), [])
    }

    #[test]
    fn search_follows_wave_without_fetching_catalog_or_sending_a_stale_query() {
        let mut m = app();
        m.player.spotify = Some(spotify::Spotify::fixture());
        m.store.accounts.yandex = Some("test".into());
        for (channel, page, scope) in [
            (Channel::Yandex, Page::Online(Catalog::Yandex), Scope::All),
            (Channel::Spotify, Page::Spotify, Scope::All),
            (Channel::Own, Page::Search, Scope::Local),
            (Channel::Online, Page::Search, Scope::All),
        ] {
            m.switch_page(Page::Online(Catalog::Wave));
            m.select_source(channel);
            m.query = "old".into();
            m.search_music();
            assert_eq!(m.page, page);
            assert!(m.shell.search.scope == scope && m.shell.focus_search);
            assert!(m.pending.is_none() && !m.shell.search.loading() && m.query.is_empty());
            if channel == Channel::Spotify {
                assert_eq!(m.sp.current, View::Find);
            }
        }
        m.switch_page(Page::Home);
        m.select_source(Channel::Spotify);
        m.player.spotify = None;
        m.search_music();
        assert_eq!(m.page, Page::Search);
        assert!(m.shell.search.scope == Scope::All);
    }

    fn frame(m: &mut Mora, ctx: &Context, time: f64, events: Vec<Event>) -> FullOutput {
        ctx.run(
            RawInput {
                time: Some(time),
                events,
                screen_rect: Some(rect(Pos2::ZERO, 940., 2000.)),
                ..Default::default()
            },
            |ctx| {
                CentralPanel::default().show(ctx, |ui| m.browser(ui));
            },
        )
    }

    fn label_position(out: &FullOutput, label: &str) -> Pos2 {
        out.shapes
            .iter()
            .find_map(|s| match &s.shape {
                Shape::Text(t) if t.galley.text() == label => {
                    Some(t.visual_bounding_rect().center())
                }
                _ => None,
            })
            .unwrap_or_else(|| panic!("missing {label}"))
    }

    async fn poll(m: &mut Mora) {
        tokio::time::timeout(Duration::from_secs(3), async {
            while m.pending.is_some() {
                m.poll();
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn spotify_artist_card_shows_matching_tracks_and_releases_then_restores_search() {
        let mut m = app();
        let ctx = Context::default();
        install_theme(&ctx);
        let artist = "spotify:artist:0123456789012345678901";
        let (account, server) = spotify::Spotify::mock(vec![
            (200, json!({"artists":{"items":[{"name":"Sample Band","uri":artist}]}})),
            (200, json!({"items":[{"name":"Record","uri":"spotify:album:0123456789012345678901"}]})),
            (200, json!({"tracks":{"items":[
                {"name":"Song","uri":"spotify:track:0123456789012345678901","duration_ms":90000,"artists":[{"name":"Sample Band","uri":artist}]},
                {"name":"Wrong","uri":"spotify:track:aaaaaaaaaaaaaaaaaaaaaa","duration_ms":90000,"artists":[{"name":"Sample Band","uri":"spotify:artist:aaaaaaaaaaaaaaaaaaaaaa"}]}
            ]}})),
        ]).await;
        m.player.spotify = Some(account);
        m.select_source(Channel::Spotify);
        m.search_music();
        let initial = View::Search(Kind::Artist, "Sample".into());
        m.browse_spotify(initial.clone(), false, true);
        poll(&mut m).await;
        frame(&mut m, &ctx, 0., vec![]);
        let out = frame(&mut m, &ctx, 0.6, vec![]);
        let pos = label_position(&out, "Sample Band");
        let press = |pressed| Event::PointerButton {
            pos,
            button: PointerButton::Primary,
            pressed,
            modifiers: Modifiers::NONE,
        };
        frame(
            &mut m,
            &ctx,
            0.7,
            vec![Event::PointerMoved(pos), press(true)],
        );
        frame(&mut m, &ctx, 0.8, vec![press(false)]);
        poll(&mut m).await;
        assert_eq!(m.sp.current, View::Open(artist.into()));
        assert_eq!(m.sp.collections[0].name, "Record");
        assert_eq!(m.results.len(), 1);
        assert_eq!(m.results[0].title, "Song");
        frame(&mut m, &ctx, 1., vec![]);
        let out = frame(&mut m, &ctx, 1.3, vec![]);
        for label in [
            "Поиск",
            "Исполнитель",
            "Sample Band",
            "Треки",
            "Дискография",
            "Слушать",
            "Record",
        ] {
            label_position(&out, label);
        }
        m.spotify_artist_back();
        poll(&mut m).await;
        assert_eq!(m.sp.current, initial);
        assert_eq!(m.query, "Sample");
        assert_eq!(m.sp.collections[0].name, "Sample Band");
        let log = server.await.unwrap();
        assert_eq!(log.len(), 3);
        assert!(log[1].contains("/albums?limit=10 "));
        assert!(log[2].contains("q=artist%3A%22Sample+Band%22"));
    }

    #[tokio::test]
    async fn spotify_current_artist_survives_bad_release_response_and_search_shortcut() {
        let mut m = app();
        let artist = "spotify:artist:0123456789012345678901";
        let (account, server)=spotify::Spotify::mock(vec![
            (400,json!({"error":{"status":400}})),
            (200,json!({"tracks":{"items":[{"name":"Song","uri":"spotify:track:0123456789012345678901","duration_ms":90000,"artists":[{"name":"Second","uri":artist}]}]}})),
        ]).await;
        m.player.spotify = Some(account);
        let mut t = spotify::reference("0123456789012345678901").unwrap();
        t.artist = "First, Second".into();
        t.artist_links = vec![
            (
                "First".into(),
                "spotify:artist:aaaaaaaaaaaaaaaaaaaaaa".into(),
            ),
            ("Second".into(), artist.into()),
        ];
        m.player.queue.push(t.clone());
        m.open_track_artist(&t, "Second");
        poll(&mut m).await;
        assert_eq!(m.page, Page::Spotify);
        assert_eq!(m.sp.current, View::Open(artist.into()));
        assert_eq!(m.results[0].title, "Song");
        assert!(m.status.contains("400"));
        m.search_music();
        assert_eq!(m.sp.current, View::Find);
        assert!(m.sp.artist.is_none() && m.results.is_empty() && m.pending.is_none());
        assert_eq!(m.player.queue[0].id, t.id);
        let calls = server.await.unwrap();
        assert_eq!(calls.len(), 2);
        assert!(calls[0].starts_with("GET /v1/artists/0123456789012345678901/albums?limit=10 "));
        assert!(calls[1].contains("q=artist%3A%22Second%22"));
    }

    #[tokio::test]
    async fn spotify_artist_link_reads_album_credits_and_keeps_releases_on_rate_limit() {
        let mut m = app();
        let artist = "spotify:artist:0123456789012345678901";
        let (account, server)=spotify::Spotify::mock(vec![
            (200,json!({"items":[{"name":"Record","uri":"spotify:album:0123456789012345678901","artists":[{"name":"Second","uri":artist}]}]})),
            (429,json!({"error":{"status":429}})),
        ]).await;
        m.player.spotify = Some(account);
        m.switch_page(Page::Spotify);
        m.query = "https://open.spotify.com/artist/0123456789012345678901?si=fake".into();
        m.request();
        poll(&mut m).await;
        assert_eq!(m.sp.artist.as_ref().unwrap().name, "Second");
        assert_eq!(m.sp.collections[0].name, "Record");
        assert!(m.results.is_empty() && m.status.contains("429"));
        assert_eq!(server.await.unwrap().len(), 2);
    }

    #[tokio::test]
    async fn spotify_search_row_replaces_yandex_even_when_player_is_offline() {
        let mut m = app();
        let ctx = Context::default();
        install_theme(&ctx);
        let old = Catalog::Yandex.track("4:2", "Old").unwrap();
        m.player.start(vec![old.clone()], 0);
        *m.tracks = vec![old];
        let uri = "spotify:track:0123456789012345678901";
        let data = json!({"tracks":{"items":[{"name":"Song","uri":uri,"duration_ms":90000,
            "artists":[{"name":"Artist"}]}]}});
        let (account, server) = spotify::Spotify::mock(vec![(200, data), (503, json!({}))]).await;
        m.player.spotify = Some(account);
        m.select_source(Channel::Spotify);
        m.search_music();
        frame(&mut m, &ctx, 0., vec![]);
        frame(&mut m, &ctx, 0.1, vec![Event::Text("query".into())]);
        frame(&mut m, &ctx, 0.6, vec![]);
        poll(&mut m).await;
        frame(&mut m, &ctx, 0.7, vec![]);
        let output = frame(&mut m, &ctx, 1., vec![]);
        // The title opens the album. Click the play area of the same row.
        let pos = label_position(&output, "Song") + vec2(240., 10.);
        let press = |pressed| Event::PointerButton {
            pos,
            button: PointerButton::Primary,
            pressed,
            modifiers: Modifiers::NONE,
        };
        frame(
            &mut m,
            &ctx,
            1.1,
            vec![Event::PointerMoved(pos), press(true)],
        );
        frame(&mut m, &ctx, 1.2, vec![press(false)]);
        tokio::time::timeout(Duration::from_secs(3), async {
            while m.player.loading() {
                m.poll_spotify();
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        for _ in 0..5 {
            m.refill_wave();
            m.player.tick(&m.store, &mut m.tracks);
        }
        assert!(m.player.streaming());
        assert_eq!(m.player.queue.len(), 1);
        assert!(m.player.dormant && m.player.paused);
        assert!(m.player.error.contains("недоступен"));
        let calls = server.await.unwrap();
        assert_eq!(calls.len(), 2);
        assert!(calls[1].starts_with("GET /v1/me/player/devices "));
    }

    #[tokio::test]
    async fn spotify_search_input_groups_one_request_and_tabs_keep_the_query() {
        let mut m = app();
        let ctx = Context::default();
        install_theme(&ctx);
        let artist = json!({"name":"Artist", "uri":"spotify:artist:0123456789012345678901"});
        let data = json!({
            "tracks":{"items":[{"name":"Song","artists":[artist],"uri":"spotify:track:0123456789012345678901","duration_ms":90000}],"next":"search?offset=5"},
            "artists":{"items":[artist]},
            "albums":{"items":[{"name":"Album","uri":"spotify:album:0123456789012345678901"}]},
            "playlists":{"items":[null,{"name":"Playlist","uri":"spotify:playlist:0123456789012345678901"}]},
            "shows":{"items":[]}
        });
        let (account, server) = spotify::Spotify::mock(vec![
            (200, data),
            (
                200,
                json!({"artists":{"items":[artist],"next":"search?offset=10"}}),
            ),
        ])
        .await;
        m.player.spotify = Some(account);
        m.select_source(Channel::Spotify);
        m.switch_page(Page::Home);
        m.search_music();
        frame(&mut m, &ctx, 0., vec![]);
        frame(&mut m, &ctx, 0.1, vec![Event::Text("a".into())]);
        frame(&mut m, &ctx, 0.23, vec![Event::Text(" & b".into())]);
        frame(&mut m, &ctx, 0.48, vec![]);
        assert!(m.pending.is_none() && m.sp.search_due.is_some());
        frame(&mut m, &ctx, 0.65, vec![]);
        poll(&mut m).await;
        assert_eq!(m.sp.current, View::SearchAll("a & b".into()));
        assert_eq!(m.results.len(), 1);
        assert_eq!(m.sp.collections.len(), 3);
        assert!(m.sp.cursor.is_none());
        let output = frame(&mut m, &ctx, 0.71, vec![]);
        for name in [
            "Всё",
            "Треки",
            "Артисты",
            "Альбомы",
            "Плейлисты",
            "Подкасты",
            "Выпуски",
        ] {
            label_position(&output, name);
        }
        let pos = label_position(&output, "Артисты");
        let press = |pressed| Event::PointerButton {
            pos,
            button: PointerButton::Primary,
            pressed,
            modifiers: Modifiers::NONE,
        };
        frame(
            &mut m,
            &ctx,
            0.8,
            vec![Event::PointerMoved(pos), press(true)],
        );
        frame(&mut m, &ctx, 0.9, vec![press(false)]);
        poll(&mut m).await;
        assert_eq!(m.query, "a & b");
        assert_eq!(m.sp.current, View::Search(Kind::Artist, m.query.clone()));
        assert_eq!(m.sp.collections.len(), 1);
        assert!(m.sp.cursor.is_some() && m.results.is_empty());
        let clear = frame(&mut m, &ctx, 1.0, vec![]);
        let all = label_position(&clear, "Все источники");
        let click = |pressed| Event::PointerButton {
            pos: all,
            button: PointerButton::Primary,
            pressed,
            modifiers: Modifiers::NONE,
        };
        frame(
            &mut m,
            &ctx,
            1.1,
            vec![Event::PointerMoved(all), click(true)],
        );
        frame(&mut m, &ctx, 1.2, vec![click(false)]);
        assert_eq!(m.page, Page::Search);
        assert!(m.shell.search.scope == Scope::All);
        assert_eq!(m.query, "a & b");
        let log = server.await.unwrap();
        assert_eq!(log.len(), 2);
        assert!(log[0].contains("type=track%2Cartist%2Calbum%2Cplaylist%2Cshow&q=a+%26+b"));
        assert!(log[1].contains("type=artist&q=a+%26+b"));
    }
}
