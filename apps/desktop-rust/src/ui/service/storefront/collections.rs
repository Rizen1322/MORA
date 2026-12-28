use super::*;
use spotify::Collection;

fn collection_link(uri: &str) -> Option<String> {
    let View::Open(canonical) = View::query(Kind::Track, uri) else {
        return None;
    };
    let (kind, id) = canonical.strip_prefix("spotify:")?.split_once(':')?;
    Some(format!("https://open.spotify.com/{kind}/{id}"))
}

fn cover(ui: &Ui, collection: &Collection, art: Rect) {
    let c = palette(ui.ctx());
    let circle = collection.uri.starts_with("spotify:artist:");
    let radius = if circle {
        (art.width() * 0.5) as u8
    } else {
        10
    };
    ui.painter().rect_filled(art, radius, c.control);
    glyph(
        ui,
        art.center(),
        if circle {
            icon::USER
        } else {
            icon::MUSIC_NOTES
        },
        art.width() * 0.35,
        c.muted,
    );
    if let Some(src) = &collection.cover {
        if circle {
            Image::new(src).corner_radius(radius).paint_at(ui, art);
        } else {
            artwork(ui, src, art);
        }
    }
}

enum Pick {
    Open(String),
    Save(String, bool),
    Shelf(View),
}

fn pick(ui: &Ui, c: &Collection, response: Response) -> Option<Pick> {
    let mut out = None;
    response.context_menu(|ui| {
        lists::menu::show(ui, &c.uri, 264., |m| {
            for (icon, title, add) in [
                (icon::PLUS_CIRCLE, crate::i18n::tr("Сохранить в Spotify", "Save to Spotify"), true),
                (icon::MINUS_CIRCLE, crate::i18n::tr("Убрать из Spotify", "Remove from Spotify"), false),
            ] {
                if m.item(icon, title) {
                    out = Some(Pick::Save(c.uri.clone(), add));
                    return Some(());
                }
            }
            if let Some(url) = collection_link(&c.uri)
                && m.item(icon::LINK, crate::i18n::tr("Скопировать ссылку Spotify", "Copy Spotify link"))
            {
                m.ui.ctx().copy_text(url);
                return Some(());
            }
            None
        });
    });
    if response.clicked() {
        ui.data_mut(|d| d.insert_temp(Id::new(("spotify-collection", &c.uri)), c.name.clone()));
        out = Some(Pick::Open(c.uri.clone()));
    }
    out
}

fn playlists(ui: &mut Ui, lists: &[Collection]) -> Option<Pick> {
    let c = palette(ui.ctx());
    let w = ui.available_width();
    let cols = (((w + 10.) / 320.) as usize).clamp(1, lists.len().max(1));
    let width = (w + 10.) / cols as f32 - 10.;
    for (line, strip) in visible_rows(ui, w, lists.len().div_ceil(cols), 88.) {
        for col in 0..cols {
            let i = line * cols + col;
            let Some(list) = lists.get(i) else {
                break;
            };
            let r = rect(strip.min + vec2(col as f32 * (width + 10.), 0.), width, 78.);
            let mut cell = ui.new_child(
                UiBuilder::new()
                    .id_salt(("spotify-playlist", i))
                    .max_rect(r),
            );
            let ui = &mut cell;
            ui.painter().rect(
                r,
                14,
                c.card,
                Stroke::new(1_f32, c.line),
                StrokeKind::Inside,
            );
            let area = rect(r.min + Vec2::splat(7.), width - 58., 64.);
            let resp = hit(ui, area, "playlist", &list.name);
            let over = motion::hover(&resp);
            ui.painter()
                .rect_filled(area, 10, c.hover.gamma_multiply(over));
            cover(ui, list, rect(area.min + Vec2::splat(4.), 56., 56.));
            bold(
                ui,
                area.left_center() + vec2(70., 0.),
                &list.name,
                14.,
                c.primary,
                area.width() - 110.,
            );
            glyph(
                ui,
                area.right_center() - vec2(16. - 2. * over, 0.),
                icon::ARROW_RIGHT,
                17.,
                c.muted,
            );
            if icon_button(
                ui,
                r.right_center() - vec2(29., 0.),
                crate::i18n::tr("Открыть в Spotify", "Open in Spotify"),
                icon::ARROW_SQUARE_OUT,
                18.,
                false,
            )
            .clicked()
                && let Some(url) = collection_link(&list.uri)
            {
                ui.ctx().open_url(OpenUrl::new_tab(url));
            }
            if let Some(action) = pick(ui, list, resp) {
                return Some(action);
            }
        }
    }
    None
}

fn tiles(ui: &mut Ui, items: &[Collection], cols: usize, side: f32) -> Option<Pick> {
    let c = palette(ui.ctx());
    let width = cols as f32 * (side + 16.) - 16.;
    for (line, strip) in visible_rows(ui, width, items.len().div_ceil(cols), side + 85.) {
        for col in 0..cols {
            let i = line * cols + col;
            let Some(item) = items.get(i) else {
                break;
            };
            let area = rect(
                strip.min + vec2(col as f32 * (side + 16.), 8.),
                side,
                side + 57.,
            );
            if !ui.is_rect_visible(area) {
                continue;
            }
            let resp = hit(ui, area, ("catalog-card", i, &item.uri), "");
            let hover = motion::hover(&resp);
            let enter = motion::arrive(
                ui.ctx(),
                resp.id.with("enter"),
                i.min(4) as f32 * 0.036,
                0.42,
            );
            let mut card = ui.new_child(UiBuilder::new().max_rect(area));
            card.multiply_opacity(enter);
            let ui = &mut card;
            let art = rect(
                area.min + vec2(0., 8. * (1. - enter) - 3. * hover),
                side,
                side,
            );
            cover(ui, item, art);
            medium(
                ui,
                art.left_bottom() + vec2(0., 21.),
                &item.name,
                14.,
                blend(c.primary, c.soft, hover),
                side,
            );
            label(
                ui,
                art.left_bottom() + vec2(0., 42.),
                &item.description,
                12.,
                c.text,
                side,
            );
            if let Some(action) = pick(ui, item, resp) {
                return Some(action);
            }
        }
    }
    None
}

fn shelf_view(uri: &str) -> View {
    match uri.split(':').nth(1) {
        Some("playlist") => View::Playlists,
        Some("artist") => View::TopArtists,
        Some("show") => View::Shows,
        _ => View::Albums,
    }
}

impl Mora {
    fn spotify_pick(&mut self, action: Pick) {
        match action {
            Pick::Save(uri, add) => self.spotify_save(&library::Source::Spotify(uri), add),
            Pick::Open(uri) => self.browse_spotify(View::Open(uri), false, true),
            Pick::Shelf(view) => self.browse_spotify(view, false, true),
        }
    }

    pub(super) fn spotify_shelves(&mut self, ui: &mut Ui) {
        let w = ui.available_width();
        let side = ((w - 64.) / 5.).clamp(126., 210.);
        for shelf in self
            .sp
            .collections
            .chunk_by(|a, b| shelf_view(&a.uri) == shelf_view(&b.uri))
        {
            let view = shelf_view(&shelf[0].uri);
            let view = if let View::SearchAll(query) = &self.sp.current {
                let kind = match view {
                    View::Playlists => Kind::Playlist,
                    View::TopArtists => Kind::Artist,
                    View::Shows => Kind::Show,
                    _ => Kind::Album,
                };
                View::Search(kind, query.clone())
            } else {
                view
            };
            let name = title(&view);
            if home::section(ui, name, crate::i18n::tr("Показать все", "Show all")) {
                self.spotify_pick(Pick::Shelf(view));
                return;
            }
            ui.add_space(6.);
            let pick = ScrollArea::horizontal()
                .id_salt(name)
                .auto_shrink(false)
                .max_height(side + 85.)
                .scroll_bar_visibility(scroll_area::ScrollBarVisibility::AlwaysHidden)
                .show(ui, |ui| tiles(ui, shelf, shelf.len(), side))
                .inner;
            if let Some(action) = pick {
                self.spotify_pick(action);
                return;
            }
            ui.add_space(12.);
        }
    }

    pub(super) fn spotify_collections(&mut self, ui: &mut Ui) {
        let items = &self.sp.collections;
        let Some(first) = items.first() else {
            return;
        };
        let selected = if first.uri.starts_with("spotify:playlist:") {
            playlists(ui, items)
        } else {
            let width = ui.available_width();
            let cols = (((width + 16.) / 168.) as usize).max(1);
            tiles(ui, items, cols, (width + 16.) / cols as f32 - 16.)
        };
        if let Some(action) = selected {
            self.spotify_pick(action);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const URI: &str = "spotify:playlist:aaaaaaaaaaaaaaaaaaaaaa";

    #[test]
    fn playlist_selection_keeps_the_uri_and_title() {
        let ctx = Context::default();
        install_theme(&ctx);
        let fixture = Collection {
            uri: URI.into(),
            name: "Тестовый плейлист".into(),
            description: String::new(),
            cover: None,
        };
        let pos = pos2(95., 42.);
        let button = |pressed| Event::PointerButton {
            pos,
            button: PointerButton::Primary,
            pressed,
            modifiers: Modifiers::NONE,
        };
        let mut picked = None;
        for events in [
            vec![],
            vec![Event::PointerMoved(pos), button(true)],
            vec![button(false)],
        ] {
            let input = RawInput {
                screen_rect: Some(rect(Pos2::ZERO, 345., 240.)),
                events,
                ..Default::default()
            };
            let _ = ctx.run(input, |ctx| {
                CentralPanel::default().frame(Frame::NONE).show(ctx, |ui| {
                    if let Some(action) = playlists(ui, std::slice::from_ref(&fixture)) {
                        picked = Some(action);
                    }
                });
            });
        }
        assert!(matches!(picked,Some(Pick::Open(ref uri)) if uri==URI));
        assert_eq!(
            ctx.data(|d| d.get_temp::<String>(Id::new(("spotify-collection", URI)))),
            Some(fixture.name)
        );
    }

    #[test]
    fn shelves_links_and_imports_match_collection_types() {
        for (kind, view, import) in [
            ("playlist", View::Playlists, true),
            ("album", View::Albums, true),
            ("artist", View::TopArtists, false),
            ("show", View::Shows, false),
        ] {
            let uri = format!("spotify:{kind}:aaaaaaaaaaaaaaaaaaaaaa");
            assert_eq!(shelf_view(&uri), view);
            assert_eq!(
                collection_link(&uri),
                Some(format!(
                    "https://open.spotify.com/{kind}/aaaaaaaaaaaaaaaaaaaaaa"
                ))
            );
            assert_eq!(may_import(&View::Open(uri)), import);
        }
        assert!(may_import(&View::Saved));
        assert!(collection_link("spotify:album:bad").is_none());
        assert!(
            collection_link("https://example.invalid/playlist/aaaaaaaaaaaaaaaaaaaaaa").is_none()
        );
    }
}
