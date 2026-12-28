use super::*;
use rand::seq::SliceRandom;

pub(in crate::ui::service::search) fn relation(t: &Track, kind: Kind) -> Option<Card> {
    let library::Source::Remote(Catalog::Yandex, id) = &t.source else {
        return None;
    };
    let (path, title, caption, image) = match kind {
        Kind::Artist => (
            format!("artist/{}", t.yandex_artist.as_deref()?),
            &t.artist,
            crate::i18n::tr("Исполнитель", "Artist").into(),
            None,
        ),
        Kind::Album => (
            format!("album/{}", id.split_once(':')?.1),
            &t.album,
            t.artist.clone(),
            t.cover.clone(),
        ),
        _ => return None,
    };
    if title.trim().is_empty() || !path.split_once('/')?.1.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    Some(Card {
        kind,
        url: format!("https://music.yandex.ru/{path}"),
        title: title.clone(),
        caption,
        image,
    })
}

pub(in crate::ui::service::search) fn link(
    ui: &Ui,
    p: Pos2,
    w: f32,
    t: &Track,
    kind: Kind,
) -> Option<Card> {
    let c = palette(ui.ctx());
    let text = if kind == Kind::Artist {
        &t.artist
    } else {
        &t.album
    };
    let Some(item) = relation(t, kind) else {
        label(ui, p, text, 13., c.text, w);
        return None;
    };
    let width = ui
        .painter()
        .layout_no_wrap(text.clone(), FontId::proportional(13.), c.text)
        .size()
        .x
        .min(w);
    let response = hit(
        ui,
        rect(p - vec2(0., 10.), width, 20.),
        ("ya-link", &item.url),
        "",
    );
    label(
        ui,
        p,
        text,
        13.,
        blend(c.text, c.soft, motion::hover(&response)),
        w,
    );
    response.clicked().then_some(item)
}

impl Mora {
    pub(in crate::ui::service) fn spotify_artist_detail(&mut self, ui: &mut Ui) -> bool {
        let Some(uri) = self.sp.current.artist_uri() else {
            return false;
        };
        let artist = self.sp.artist.as_ref().filter(|a| a.uri == uri);
        let card = Card {
            kind: Kind::Artist,
            title: artist.map_or_else(|| crate::i18n::tr("Артист Spotify", "Spotify artist").into(), |a| a.name.clone()),
            caption: crate::i18n::tr("Исполнитель", "Artist").into(),
            image: artist.and_then(|a| a.cover.clone()),
            url: uri.into(),
        };
        match self.detail_card(ui, &card) {
            Some(Open::Back) => self.spotify_artist_back(),
            Some(Open::Search) => self.search_music(),
            _ => return false,
        }
        true
    }

    pub(super) fn ya_detail(&mut self, ui: &mut Ui, card: &Card) -> Option<Open> {
        self.detail_card(ui, card)
    }

    fn detail_card(&mut self, ui: &mut Ui, card: &Card) -> Option<Open> {
        let spotify = self.page == Page::Spotify;
        let c = palette(ui.ctx());
        let w = ui.available_width();
        let top = row(ui, w, 38.);
        if solid_button(
            ui,
            rect(top.min, 38., 38.),
            "ya-back",
            icon::ARROW_LEFT,
            "",
            false,
            true,
        ) {
            return Some(Open::Back);
        }
        let search = rect(top.min + vec2(50., 0.), 86., 38.);
        let resp = hit(ui, search, "ya-return", crate::i18n::tr("Поиск", "Search"));
        let text = blend(c.text, c.soft, motion::hover(&resp));
        glyph(
            ui,
            search.left_center() + vec2(14., 0.),
            icon::MAGNIFYING_GLASS,
            16.,
            text,
        );
        label(
            ui,
            search.left_center() + vec2(30., 0.),
            crate::i18n::tr("Поиск", "Search"),
            13.,
            text,
            56.,
        );
        if resp.clicked() {
            return Some(Open::Search);
        }
        if spotify {
            let width = (w - 140.).clamp(72., 260.);
            let area = rect(top.right_top() - vec2(width, 0.), width, 38.);
            let name = self
                .player
                .remote()
                .map(|r| format!("Connect · {}", r.device.name));
            let btn = hit(ui, area, "artist-connect", "Spotify Connect");
            glyph(
                ui,
                area.left_center() + vec2(12., 0.),
                icon::DEVICES,
                16.,
                c.soft,
            );
            medium(
                ui,
                area.left_center() + vec2(27., 0.),
                name.as_deref().unwrap_or("Spotify Connect"),
                13.,
                c.text,
                width - 27.,
            );
            if btn.clicked() && self.sp.devices.is_empty() {
                self.spotify_devices();
            }
            crate::ui::service::storefront::popup_menu(ui, &btn, |m| self.spotify_devices_menu(m));
        } else {
            label(
                ui,
                top.right_center() - vec2(89., 0.),
                if self.page == Page::Online(Catalog::Music) { Catalog::Music.name() } else { Catalog::Yandex.name() },
                12.,
                c.muted,
                89.,
            );
        }
        ui.add_space(26.);
        let narrow = w < 790.;
        let pad = if narrow { 20. } else { 34. };
        let size = if narrow { (w * 0.25).min(146.) } else { 224. };
        let artist = card.kind == Kind::Artist;
        let album = card.kind == Kind::Album;
        let gap = if narrow { 20. } else { 36. };
        let left = if narrow { pad } else { pad + size + gap };
        let available = (w - left - pad).max(1.);
        let controls = [
            (
                icon::PLAY,
                if album {
                    crate::i18n::tr("Слушать альбом", "Play album")
                } else {
                    crate::i18n::tr("Слушать", "Play")
                },
            ),
            (
                icon::SHUFFLE,
                if artist || narrow {
                    ""
                } else {
                    crate::i18n::tr("Вперемешку", "Shuffle")
                },
            ),
            (icon::RADIO, crate::i18n::tr("Радио артиста", "Artist radio")),
            (icon::PLAYLIST, crate::i18n::tr("Сохранить", "Save")),
            (icon::HEART, crate::i18n::tr("Лайкнуть все", "Like all")),
        ];
        let mut offset = vec2(left, if narrow { 182. } else { 234. });
        let buttons = controls.map(|(ico, text)| {
            if self.results.is_empty()
                || (ico == icon::RADIO && !artist)
                || (spotify && (ico == icon::RADIO || ico == icon::HEART))
            {
                return None;
            }
            let width = if text.is_empty() {
                44.
            } else {
                ui.painter()
                    .layout_no_wrap(text.into(), font("bold", 13.), c.primary)
                    .size()
                    .x
                    + 56.
            }
            .min(available);
            if offset.x > left && offset.x + width > w - pad {
                offset.x = left;
                offset.y += 50.;
            }
            let start = offset;
            offset.x += width + 8.;
            Some((ico, text, start, width))
        });
        let height = (offset.y + 42. + pad).max(if narrow { 286. } else { 310. });
        let r = row(ui, w, height);
        ui.painter().rect(
            r,
            24,
            c.card,
            Stroke::new(1_f32, c.line),
            StrokeKind::Inside,
        );
        let image = rect(
            r.min + vec2(pad, if narrow { pad } else { 43. }),
            size,
            size,
        );
        art(ui, image, card);
        let p = image.right_top() + vec2(gap, 0.);
        let width = r.right() - pad - p.x;
        let scale = if narrow { 0.65 } else { 1. };
        label(
            ui,
            p,
            if artist {
                crate::i18n::tr("Исполнитель", "Artist")
            } else if card.kind == Kind::Album {
                crate::i18n::tr("Альбом", "Album")
            } else {
                crate::i18n::tr("Плейлист", "Playlist")
            },
            13.,
            c.text,
            width,
        );
        let base = 60_f32 * scale;
        let measured = ui
            .painter()
            .layout_no_wrap(card.title.clone(), font("display", base), c.primary)
            .size()
            .x;
        let fitted = (base * width / measured.max(1.)).clamp(28., base);
        display(
            ui,
            p + vec2(0., 60. * scale),
            &card.title,
            fitted,
            c.primary,
            width,
        );
        let caption = p + vec2(0., 122. * scale);
        if card.kind == Kind::Album
            && let Some(t) = self.results.first()
        {
            if self.page == Page::Online(Catalog::Music) {
                if let Some(name) = motion::artist_links(ui, caption, t, 14., c.text, width) {
                    let id = t.artist_links.iter().find(|(n, _)| n == &name).map(|(_, id)| id.as_str());
                    return Some(Open::Card(catalog::music_artist::card(&name, id)));
                }
            } else if let Some(item) = link(ui, caption, width, t, Kind::Artist) {
                return Some(Open::Card(item));
            }
        } else if !artist {
            medium(ui, caption, &card.caption, 15., c.primary, width);
        } else if card.caption != crate::i18n::tr("Исполнитель", "Artist") {
            label(ui, caption, &card.caption, 13., c.text, width);
        }
        if let Some(first) = self.results.first() {
            let duration =
                (self.results.iter().map(|t| t.duration).sum::<f32>() / 60.).round() as u32;
            let mut pieces = vec![];
            if card.kind == Kind::Album
                && let Some(year) = first.year
            {
                pieces.push(year.to_string());
            }
            if artist && !first.genre.is_empty() {
                pieces.push(first.genre.clone());
            }
            pieces.push(home::count_text(self.results.len()));
            if duration > 0 {
                pieces.push(crate::i18n::format_tr!("{duration} мин", "{duration} min"));
            }
            label(
                ui,
                p + vec2(
                    0.,
                    if artist && card.caption == crate::i18n::tr("Исполнитель", "Artist") {
                        122.
                    } else {
                        157.
                    } * scale,
                ),
                &pieces.join(" · "),
                13.,
                c.text,
                width,
            );
            for (ico, text, start, width) in buttons.into_iter().flatten() {
                let button = rect(r.min + start, width, 42.);
                if !solid_button(ui, button, ico, ico, text, ico == icon::PLAY, true) {
                    continue;
                }
                match ico {
                    icon::PLAY => self.player.start(self.results.clone(), 0),
                    icon::SHUFFLE => {
                        let mut queue = self.results.clone();
                        queue.shuffle(&mut rand::rng());
                        self.player.start(queue, 0);
                        self.player.shuffled = true;
                    }
                    icon::RADIO => self.play_station(self.results[0].clone(), true),
                    icon::PLAYLIST => self
                        .lists
                        .copy_playlist(card.title.clone(), self.results.clone()),
                    icon::HEART => {
                        for track in self.results.clone().into_iter().filter(|t| t.reaction <= 0) {
                            self.react(track, 1);
                        }
                    }
                    _ => unreachable!(),
                }
            }
        }
        None
    }
}
