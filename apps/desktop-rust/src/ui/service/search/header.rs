use super::*;

impl Mora {
    pub(super) fn search_header(&mut self, ui: &mut Ui) {
        let connected = self.player.spotify.is_some();
        let c = palette(ui.ctx());
        let w = ui.available_width();
        let ya = self.page == Page::Online(Catalog::Yandex);
        let size = (w * 0.075).clamp(34., 54.);
        let title = row(ui, w, size * 1.11);
        display(
            ui,
            title.left_center() + vec2(0., 1.),
            if ya {
                crate::i18n::tr("Яндекс Музыка", "Yandex Music")
            } else {
                crate::i18n::tr("Поиск", "Search")
            },
            size * 0.985,
            c.primary,
            w,
        );
        ui.add_space(24.);
        let accounts = &self.store.accounts;
        let enabled = |page| available(page, accounts, connected);
        let more = match self.page {
            Page::Online(k) if EXTRA.contains(&k) => Some(k),
            _ => None,
        };
        let has_menu = !ya && EXTRA.iter().any(|k| enabled(Page::Online(*k)));
        let mut standard = vec![
            (crate::i18n::tr("Все", "All"), 51_f32, Page::Search, Scope::All),
            (
                "YouTube Music",
                126.,
                Page::Online(Catalog::Music),
                Scope::All,
            ),
            ("YouTube", 85., Page::Online(Catalog::YouTube), Scope::All),
            (
                "SoundCloud",
                107.,
                Page::Online(Catalog::SoundCloud),
                Scope::All,
            ),
            (
                crate::i18n::tr("Яндекс Музыка", "Yandex Music"),
                136.,
                Page::Online(Catalog::Yandex),
                Scope::All,
            ),
            (crate::i18n::tr("Моя музыка", "My music"), 112., Page::Search, Scope::Local),
            (crate::i18n::tr("По строке", "By lyrics"), 98., Page::Search, Scope::Lyrics),
            ("Spotify", 78., Page::Spotify, Scope::All),
        ];
        standard.retain(|t| enabled(t.2));
        if has_menu {
            standard.push((
                more.map_or(crate::i18n::tr("Ещё", "More"), Catalog::name),
                match more {
                    Some(Catalog::Subsonic) => 208.,
                    Some(_) => 110.,
                    None => 76.,
                },
                Page::Online(more.unwrap_or(Catalog::Subsonic)),
                Scope::All,
            ));
        }
        let yandex = [
            (crate::i18n::tr("Всё", "All"), 51., self.page, Scope::All),
            (crate::i18n::tr("Треки", "Tracks"), 67., self.page, Scope::Yandex(Kind::Track)),
            (crate::i18n::tr("Исполнители", "Artists"), 117., self.page, Scope::Yandex(Kind::Artist)),
            (crate::i18n::tr("Альбомы", "Albums"), 90., self.page, Scope::Yandex(Kind::Album)),
            (crate::i18n::tr("Плейлисты", "Playlists"), 103., self.page, Scope::Yandex(Kind::Playlist)),
            (crate::i18n::tr("Медиатека", "Library"), 102., self.page, Scope::Local),
            (crate::i18n::tr("Другие источники", "Other sources"), 170., Page::Search, Scope::All),
        ];
        let tabs = if ya {
            yandex.as_slice()
        } else {
            standard.as_slice()
        };
        let total = tabs.iter().map(|t| t.1 + 4.).sum::<f32>() + 14.;
        let shrink = ((total - w) / tabs.len() as f32).ceil().clamp(0., 8.);
        let mut next = vec2(9., 77.);
        let cells: Vec<_> = tabs
            .iter()
            .map(|&(name, width, page, scope)| {
                let width = (width - shrink).min(w - 18.);
                if next.x + width > w - 9. {
                    next.x = 9.;
                    next.y += 48.;
                }
                if ya && page == Page::Search {
                    next.x = w - width - 9.;
                }
                let cell = (name, width, page, scope, next);
                next.x += width + 4.;
                cell
            })
            .collect();
        let area = row(ui, w, next.y + 53.);
        ui.painter().rect(
            area,
            16,
            c.panel,
            Stroke::new(1_f32, c.line),
            StrokeKind::Inside,
        );
        let field = rect(area.min + vec2(9., 9.), w - 18., 56.);
        ui.painter().rect(
            field,
            8,
            c.card,
            Stroke::new(1_f32, c.tint(41)),
            StrokeKind::Inside,
        );
        let mut input = field.shrink2(vec2(51., 18.));
        input.max.x = input.max.x.max(input.min.x + 8.);
        let hint = if ya {
            crate::i18n::tr("Трек, исполнитель или альбом", "Track, artist or album")
        } else if self.shell.search.scope == Scope::Lyrics {
            crate::i18n::tr("Введите строчку песни", "Enter a line from a song")
        } else {
            crate::i18n::tr("Исполнитель, трек или ссылка", "Artist, track or link")
        };
        let resp = ui.new_child(UiBuilder::new().max_rect(field)).put(
            input,
            TextEdit::singleline(&mut self.query)
                .id(Id::new("search-input"))
                .frame(false)
                .desired_width(input.width())
                .hint_text(RichText::new(hint).color(c.text))
                .font(FontId::proportional(16.))
                .char_limit(if self.page == Page::Online(Catalog::SoundCloud) {
                    500
                } else if ya {
                    300
                } else {
                    200
                })
                .margin(Margin::ZERO),
        );
        let button = hit(ui, rect(field.min, 49., 56.), "submit-search", crate::i18n::tr("Найти", "Search"));
        glyph(
            ui,
            field.left_center() + vec2(28., 0.),
            icon::MAGNIFYING_GLASS,
            22.,
            if button.hovered() { c.soft } else { c.text },
        );
        let clear = !self.query.is_empty()
            && icon_button(
                ui,
                field.right_center() - vec2(28., 0.),
                crate::i18n::tr("Очистить запрос", "Clear search"),
                icon::X,
                17.,
                false,
            )
            .clicked();
        if clear {
            self.query.clear();
        }
        let mount = !self.shell.search.mounted;
        if clear || mount || self.shell.focus_search {
            resp.request_focus();
            self.shell.focus_search = false;
            self.shell.search.mounted = true;
        }
        let focus = motion::toggle(ui.ctx(), resp.id.with("focus"), resp.has_focus(), 0.14);
        if focus > 0. {
            ui.painter().rect_stroke(
                field.expand(4.),
                12,
                Stroke::new(2_f32, c.soft.gamma_multiply(focus)),
                StrokeKind::Inside,
            );
        }
        let mut choice = None;
        for (i, (name, width, page, scope, offset)) in cells.into_iter().enumerate() {
            let r = rect(area.min + offset, width, 44.);
            let active = self.page == page && self.shell.search.scope == scope;
            let response = hit(ui, r, ("scope", i), "");
            let hover = motion::hover(&response);
            let selected = motion::toggle(ui.ctx(), response.id.with("selected"), active, 0.16);
            ui.painter().rect(
                r,
                8,
                c.card
                    .gamma_multiply(hover)
                    .lerp_to_gamma(c.control, selected),
                Stroke::new(1_f32, c.tint(41).gamma_multiply(selected)),
                StrokeKind::Inside,
            );
            let color = if ya && page == Page::Search {
                c.soft
            } else {
                blend(c.text, c.primary, hover.max(selected))
            };
            let menu = has_menu && i == tabs.len() - 1;
            let text_width = width - if menu { 36. } else { 16. };
            let text = ui
                .painter()
                .layout_no_wrap(name.into(), font("medium", 14.), color);
            let p = r.center()
                - vec2(
                    (text.size().x.min(text_width) + if menu { 18. } else { 0. }) * 0.5,
                    text.size().y * 0.5,
                );
            ui.painter().galley(p, text, color);
            if active {
                let x = motion::slide(
                    ui.ctx(),
                    Id::new(("scope-marker", offset.y as i32)),
                    offset.x + width * 0.5,
                    0.23,
                );
                ui.painter().rect_filled(
                    rect(area.min + vec2(x - 12., offset.y + 40.), 24., 2.),
                    2,
                    c.soft,
                );
            }
            if ya && page == Page::Search {
                glyph(
                    ui,
                    r.right_center() - vec2(12., 0.),
                    icon::ARROW_RIGHT,
                    15.,
                    color,
                );
            }
            if menu {
                glyph(
                    ui,
                    r.right_center() - vec2(17., 0.),
                    icon::CARET_DOWN,
                    14.,
                    color,
                );
                let id = response.id.with("more");
                if response.clicked() {
                    ui.memory_mut(|m| m.toggle_popup(id));
                }
                popup::popup_above_or_below_widget(
                    ui,
                    id,
                    &response,
                    AboveOrBelow::Below,
                    popup::PopupCloseBehavior::CloseOnClick,
                    |ui| {
                        lists::menu::show(ui, id, 218., |m| {
                            for kind in EXTRA.into_iter().filter(|k| enabled(Page::Online(*k))) {
                                if m.choice(kind.name(), Some(kind) == more) {
                                    choice = Some((Page::Online(kind), Scope::All));
                                    return Some(());
                                }
                            }
                            None
                        });
                    },
                );
            } else if response.clicked() && !active {
                choice = Some((page, scope));
            }
        }
        if let Some((page, scope)) = choice {
            if page == Page::Online(Catalog::Yandex) && self.store.accounts.yandex.is_none() {
                self.connect_yandex();
            } else {
                self.choose_scope(ui.ctx(), page, scope);
            }
            return;
        }
        let entered = resp.lost_focus() && ui.input(|i| i.key_pressed(Key::Enter));
        let search = &mut self.shell.search;
        search.activate = false;
        if (self.page == Page::Search || ya)
            && !resp.changed()
            && search.deadline.is_none()
            && search.rows > 0
        {
            if entered {
                search.cursor = search.cursor.clamp(1, search.rows);
                search.activate = true;
                resp.request_focus();
                return;
            }
            if !resp.has_focus() {
                search.cursor = 0;
            } else if ui.input(|i| i.key_pressed(Key::ArrowDown)) {
                search.cursor = (search.cursor + 1).min(search.rows);
            } else if ui.input(|i| i.key_pressed(Key::ArrowUp)) {
                search.cursor = search.cursor.saturating_sub(1);
            }
        }
        let submit = button.clicked() || entered;
        let now = ui.input(|i| i.time);
        if (resp.changed() || clear || submit)
            && ya
            && matches!(search.scope, Scope::Likes | Scope::Playlists)
        {
            search.scope = Scope::All;
        }
        if resp.changed() || clear {
            self.shell.search.cancel();
            if self.page != Page::Spotify {
                self.pending = None;
                self.sc_next = None;
                self.results.clear();
                self.online_playlists.clear();
                self.status.clear();
                self.yandex_likes = None;
            }
            if ya
                || !self.query.trim().is_empty()
                    && matches!(
                        self.page,
                        Page::Search
                            | Page::Online(Catalog::Music | Catalog::YouTube | Catalog::SoundCloud)
                    )
            {
                self.shell.search.deadline = Some(now + 0.22);
            }
        }
        if submit || self.shell.search.deadline.is_some_and(|at| at <= now) {
            self.run_search(ui.ctx());
        } else if let Some(at) = self.shell.search.deadline {
            ui.ctx()
                .request_repaint_after(Duration::from_secs_f64(at - now));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn search_header_uses_only_available_sources_and_wraps_at_desktop_widths() {
        for desktop in [900., 1240., 1440.] {
            let width = (desktop - 290_f32).min(1048.);
            for (ya, spotify, extras) in [
                (false, false, false),
                (true, false, false),
                (false, true, false),
                (true, true, true),
            ] {
                let mut m = Mora::from_store(store::Store::open(None).unwrap(), String::new(), []);
                m.switch_page(Page::Search);
                m.player.spotify = spotify.then(spotify::Spotify::fixture);
                m.store.accounts = catalog::Accounts {
                    yandex: ya.then(|| "fixture".into()),
                    subsonic: extras.then(|| "fixture".into()),
                    ..Default::default()
                };
                let ctx = Context::default();
                install_theme(&ctx);
                let out = ctx.run(
                    RawInput {
                        screen_rect: Some(rect(Pos2::ZERO, width, 780.)),
                        ..Default::default()
                    },
                    |ctx| {
                        CentralPanel::default().frame(Frame::NONE).show(ctx, |ui| {
                            m.search_header(ui);
                            assert!(ui.min_rect().width() <= width + 1.);
                        });
                    },
                );
                let labels = out
                    .shapes
                    .into_iter()
                    .filter_map(|s| match s.shape {
                        Shape::Text(t) if !t.galley.text().is_empty() => {
                            assert!(
                                t.visual_bounding_rect().right() <= width + 1.,
                                "{} overflows {desktop}",
                                t.galley.text()
                            );
                            Some(t.galley.text().to_owned())
                        }
                        _ => None,
                    })
                    .collect::<Vec<_>>();
                let index = |label: &str| labels.iter().position(|v| v == label);
                assert_eq!(index("Яндекс Музыка").is_some(), ya);
                assert_eq!(index("Spotify").is_some(), spotify);
                assert_eq!(index("Ещё").is_some(), extras);
                if ya {
                    assert!(index("SoundCloud") < index("Яндекс Музыка"));
                    assert!(index("Яндекс Музыка") < index("Моя музыка"));
                }
                let all = sources(&m.store.accounts, spotify).collect::<Vec<_>>();
                assert_eq!(all.contains(&Page::Online(Catalog::Yandex)), ya);
                assert_eq!(all.contains(&Page::Spotify), spotify);
                assert_eq!(all.contains(&Page::Online(Catalog::Subsonic)), extras);
                assert!(
                    SOURCES
                        .iter()
                        .all(|kind| all.contains(&Page::Online(*kind)))
                );
            }
        }
    }

    #[test]
    fn logout_clears_the_disabled_scope_without_sending_the_previous_query() {
        for page in [
            Page::Spotify,
            Page::Online(Catalog::Yandex),
            Page::Online(Catalog::Subsonic),
        ] {
            let mut m = Mora::from_store(store::Store::open(None).unwrap(), String::new(), []);
            m.store.accounts = Default::default();
            m.switch_page(page);
            m.query = "before".into();
            m.shell.search.scope = Scope::Likes;
            m.reset_unavailable_search();
            assert!(m.page == Page::Search && m.shell.search.scope == Scope::All);
            assert!(m.query.is_empty() && !m.shell.search.submitted() && m.pending.is_none());
        }
    }
}
