use super::*;
use spotify::Kind;

mod collections;

fn title(view: &View, tracks: &[Track]) -> &'static str {
    match view {
        View::Home => "Недавние и любимые треки",
        View::Music | View::Top => "Мой топ",
        View::Podcasts | View::Episodes => "Мои выпуски",
        View::Saved => "Любимые треки Spotify",
        View::Playlists => "Мои плейлисты",
        View::Albums => "Мои альбомы",
        View::Artists => "Мои артисты",
        View::TopArtists => "Мои топ-артисты",
        View::Shows => "Мои подкасты",
        View::Recent => "Недавно слушали",
        View::Search(Kind::Album, q) if q == "tag:new" => "Новинки",
        View::Search(..) => "Результаты поиска",
        View::Releases(_) => "Релизы",
        View::Open(uri) => match uri.split(':').nth(1) {
            Some("artist") if tracks.is_empty() => "Релизы",
            Some("artist") => "Популярные треки",
            Some("playlist") => "Плейлист Spotify",
            Some("album") => "Альбом Spotify",
            Some("show") => "Подкаст Spotify",
            Some("episode") => "Выпуск Spotify",
            _ => "Трек Spotify",
        },
    }
}

fn may_import(view: &View) -> bool {
    matches!(view, View::Saved)
        || matches!(view,View::Open(uri) if uri.starts_with("spotify:playlist:")||uri.starts_with("spotify:album:"))
}

fn popup_menu(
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

fn search(ui: &mut Ui, query: &mut String, kind: &mut Kind, focus: &mut bool) -> Option<View> {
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
    let kind_width = if w > 540. { 127. } else { 34. };
    let category = rect(submit.min - vec2(kind_width + 8., 0.), kind_width, 42.);
    let pick = hit(ui, category, "spotify-search-kind", "Тип поиска");
    let current = KINDS.iter().find(|(k, _)| k == kind).unwrap().1;
    let fg = blend(c.text, c.primary, motion::hover(&pick));
    if kind_width > 34. {
        ui.painter().text(
            category.right_center() - vec2(27., 0.),
            Align2::RIGHT_CENTER,
            current,
            font("medium", 13.),
            fg,
        );
    }
    glyph(
        ui,
        category.right_center() - vec2(12., 0.),
        icon::CARET_DOWN,
        15.,
        fg,
    );
    let old = *kind;
    popup_menu(ui, &pick, |m| {
        for (k, name) in KINDS {
            if m.choice(name, *kind == k) {
                *kind = k;
                return Some(());
            }
        }
        None
    });
    let field = rect(
        r.min + vec2(47., 7.),
        (category.left() - r.left() - 81.).max(20.),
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
            .hint_text(if w > 490. {
                "Название трека или исполнитель"
            } else {
                "Поиск Spotify"
            }),
    );
    if resp.has_focus() {
        ui.painter()
            .rect_stroke(r, 29, Stroke::new(1_f32, c.soft), StrokeKind::Inside);
    }
    if !query.is_empty()
        && icon_button(
            ui,
            category.left_center() - vec2(17., 0.),
            "Очистить запрос",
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
        "Найти",
        true,
        !query.trim().is_empty(),
    );
    (!query.trim().is_empty() && (go || entered || old != *kind)).then(|| View::query(*kind, query))
}

impl Mora {
    fn spotify_navigation(&mut self, ui: &mut Ui) {
        let c = palette(ui.ctx());
        ui.add_space(18.);
        let mut next = search(
            ui,
            &mut self.query,
            &mut self.sp.kind,
            &mut self.shell.focus_search,
        );
        ui.add_space(16.);
        let mut back = false;
        ui.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing = Vec2::splat(8.);
            if !self.sp.previous.is_empty() && tab(ui, "Назад", icon::ARROW_LEFT, false).clicked()
            {
                back = true;
                next = self.sp.previous.pop();
            }
            for (name, ico, view) in [
                ("Главная", icon::HOUSE, View::Home),
                ("Плейлисты", icon::PLAYLIST, View::Playlists),
                ("Любимое", icon::HEART, View::Saved),
                ("Альбомы", icon::DISC, View::Albums),
                ("Артисты", icon::MICROPHONE_STAGE, View::Artists),
            ] {
                let active =
                    self.sp.current == view || view == View::Home && self.sp.current.home();
                if tab(ui, name, ico, active).clicked() {
                    next = Some(view);
                }
            }
            let more = tab(ui, "Ещё", icon::CARET_DOWN, false);
            popup_menu(ui, &more, |m| {
                for view in [
                    View::Shows,
                    View::Episodes,
                    View::Recent,
                    View::Top,
                    View::TopArtists,
                    View::Search(Kind::Album, "tag:new".into()),
                ] {
                    if m.choice(title(&view, &[]), self.sp.current == view) {
                        next = Some(view);
                        return Some(());
                    }
                }
                m.separator();
                if m.item(icon::MUSIC_NOTES_PLUS, "Создать плейлист") {
                    self.choose_spotify_playlist(None);
                    return Some(());
                }
                None
            });
            let devices = tab(ui, "Connect", icon::DEVICES, self.player.remote().is_some());
            popup_menu(ui, &devices, |ui| self.spotify_devices_menu(ui));
            let btn = row(ui, 36., 44.);
            if icon_button(
                ui,
                btn.center(),
                "Очередь",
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
                &[(0, "Все"), (1, "Музыка"), (2, "Подкасты")],
            ) {
                next = Some([View::Home, View::Music, View::Podcasts][active].clone());
            }
        }
        ui.add_space(10.);
        let divider = row(ui, ui.available_width(), 1.);
        ui.painter()
            .hline(divider.x_range(), divider.top(), Stroke::new(1_f32, c.line));
        if let Some(view) = next {
            match &view {
                View::Search(k, q) if q != "tag:new" => {
                    self.query = q.clone();
                    self.sp.kind = *k;
                }
                View::Open(_) if !back => {}
                _ => self.query.clear(),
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
        let artist = matches!(view,View::Open(uri) if uri.starts_with("spotify:artist:"));
        let create = *view == View::Playlists;
        let has_action = import || artist || create;
        let w = ui.available_width();
        let same_line = has_action && w > 440.;
        let r = row(ui, w, if same_line { 34. } else { 26. });
        bold(
            ui,
            r.left_center(),
            heading
                .as_deref()
                .unwrap_or_else(|| title(view, &self.results)),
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
                (icon::PLUS, "Создать плейлист")
            } else if artist {
                (icon::DISC, "Релизы")
            } else if cancel {
                (icon::X, "Отменить импорт")
            } else {
                (icon::PLUS, "В плейлист MORA")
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
                } else if artist && let View::Open(uri) = view {
                    self.browse_spotify(View::Releases(uri.clone()), false, true);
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
        self.spotify_navigation(ui);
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
                    && ui.button("Подключить плеер заново").clicked()
                {
                    sp.connect_player(self.player.volume, self.player.sound.quality);
                }
            });
            ui.add_space(12.);
        }
        let empty = self.results.is_empty() && self.sp.collections.is_empty();
        if self.sp.current.home() && !self.sp.collections.is_empty() {
            self.spotify_shelves(ui);
        }
        if !self.sp.current.home() || !self.results.is_empty() {
            self.spotify_results_header(ui);
            if !self.sp.current.home() {
                self.spotify_collections(ui);
            }
        }
        if !self.results.is_empty() {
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
                    let message = if self.status.is_empty() || self.status == "Ничего не найдено"
                    {
                        if self.sp.current == View::Playlists {
                            "У вас пока нет плейлистов."
                        } else {
                            "Ничего не найдено"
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
                            && self.pending.is_none()
                            && ui.button("Повторить").clicked()
                        {
                            retry = true;
                        }
                    });
                });
            if retry {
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
                "Показать ещё",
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
