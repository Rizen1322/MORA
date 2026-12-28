use super::*;
use catalog::youtube::browse::{self, AlbumPage, ArtistPage};
use tokio::sync::oneshot;

#[derive(Clone)]
pub(in crate::ui) enum View {
    Artist(ArtistPage),
    Album(AlbumPage),
}

#[derive(Default)]
pub(in crate::ui) struct Board {
    view: Option<View>,
    previous: Option<ArtistPage>,
    pending: Option<oneshot::Receiver<Result<View, String>>>,
    error: Option<String>,
    loading_title: String,
}

impl Board {
    pub(in crate::ui) fn is_open(&self) -> bool {
        self.view.is_some() || self.pending.is_some() || self.error.is_some()
    }

    pub(in crate::ui) fn close(&mut self) -> bool {
        let was_open = self.is_open();
        self.view = None;
        self.previous = None;
        self.pending = None;
        self.error = None;
        self.loading_title.clear();
        was_open
    }

    fn back(&mut self) {
        if matches!(self.view, Some(View::Album(_)))
            && let Some(prev) = self.previous.take()
        {
            self.view = Some(View::Artist(prev));
            self.error = None;
            self.pending = None;
            return;
        }
        self.close();
    }

    pub(in crate::ui) fn open_artist(&mut self, browse_id: Option<String>, name: String) {
        self.view = None;
        self.previous = None;
        self.error = None;
        self.loading_title = name.clone();
        let (mut tx, rx) = oneshot::channel();
        self.pending = Some(rx);
        tokio::spawn(async move {
            tokio::select! {
                _ = tx.closed() => {},
                res = browse::artist(browse_id, name) => {
                    let _ = tx.send(res.map(View::Artist).map_err(|e| e.to_string()));
                }
            }
        });
    }

    pub(in crate::ui) fn open_album(&mut self, browse_id: String, title: String) {
        if let Some(View::Artist(artist)) = self.view.take() {
            self.previous = Some(artist);
        }
        self.error = None;
        self.loading_title = title;
        let (mut tx, rx) = oneshot::channel();
        self.pending = Some(rx);
        tokio::spawn(async move {
            tokio::select! {
                _ = tx.closed() => {},
                res = browse::album(browse_id) => {
                    let _ = tx.send(res.map(View::Album).map_err(|e| e.to_string()));
                }
            }
        });
    }
}

impl Mora {
    pub(in crate::ui) fn open_youtube_artist(&mut self, browse_id: Option<String>, name: String) {
        self.shell.search.yt_detail.open_artist(browse_id, name);
    }

    pub(in crate::ui) fn close_youtube_detail(&mut self) -> bool {
        self.shell.search.yt_detail.close()
    }

    pub(in crate::ui) fn youtube_detail_view(&mut self, ui: &mut Ui) {
        let board = &mut self.shell.search.yt_detail;
        if let Some(rx) = board.pending.as_mut() {
            match rx.try_recv() {
                Err(oneshot::error::TryRecvError::Empty) => {
                    ui.ctx().request_repaint_after(Duration::from_millis(80));
                }
                Ok(Ok(view)) => {
                    board.pending = None;
                    board.error = None;
                    board.view = Some(view);
                }
                Ok(Err(err)) => {
                    board.pending = None;
                    board.error = Some(err);
                }
                Err(_) => {
                    board.pending = None;
                    board.error = Some(
                        crate::i18n::tr("Запрос прерван", "Request interrupted").into(),
                    );
                }
            }
        }

        let c = palette(ui.ctx());
        ui.add_space(10.);
        let top = row(ui, ui.available_width(), 34.);
        let back_rect = rect(top.min, 108., 32.);
        if solid_button(
            ui,
            back_rect,
            "yt-detail-back",
            icon::ARROW_LEFT,
            crate::i18n::tr("Назад", "Back"),
            false,
            true,
        ) {
            self.shell.search.yt_detail.back();
            return;
        }
        line(
            ui,
            top.right_center(),
            "YouTube Music",
            font("medium", 13.),
            c.muted,
            120.,
        );

        if self.shell.search.yt_detail.pending.is_some() {
            ui.add_space(26.);
            let title = self.shell.search.yt_detail.loading_title.clone();
            let text = if title.is_empty() {
                crate::i18n::tr("Загружаем…", "Loading…").into()
            } else {
                format!("{} {title}…", crate::i18n::tr("Загружаем", "Loading"))
            };
            ui.label(RichText::new(text).color(c.muted).size(14.));
            return;
        }

        if let Some(err) = self.shell.search.yt_detail.error.clone() {
            ui.add_space(26.);
            ui.label(RichText::new(err).color(c.glow).size(14.));
            return;
        }

        let Some(view) = self.shell.search.yt_detail.view.clone() else {
            return;
        };

        match view {
            View::Artist(mut page) => {
                self.apply_local_state(&mut page.tracks);
                self.draw_youtube_artist(ui, &page);
            }
            View::Album(mut page) => {
                self.apply_local_state(&mut page.tracks);
                self.draw_youtube_album(ui, &page);
            }
        }
    }

    fn draw_youtube_artist(&mut self, ui: &mut Ui, page: &ArtistPage) {
        let c = palette(ui.ctx());
        ui.add_space(14.);
        let w = ui.available_width();
        let cover_side = if w < 520. { 92. } else { 132. };
        let hero_h = cover_side + 32.;
        let hero = row(ui, w, hero_h);
        ui.painter()
            .rect(hero, 14, c.card, Stroke::new(1_f32, c.line), StrokeKind::Inside);

        let art = rect(hero.min + vec2(16., 16.), cover_side, cover_side);
        ui.painter()
            .rect_filled(art, 12, blend(c.panel, c.accent, 0.14));
        glyph(ui, art.center(), icon::USER, cover_side * 0.34, c.soft);
        if let Some(uri) = &page.cover {
            artwork(ui, uri, art);
        }

        let info_x = art.right() + 18.;
        let info_w = (hero.right() - info_x - 16.).max(100.);
        line(
            ui,
            pos2(info_x, art.top() + 12.),
            crate::i18n::tr("Исполнитель", "Artist"),
            FontId::proportional(12.),
            c.muted,
            info_w,
        );
        bold(
            ui,
            pos2(info_x, art.top() + 40.),
            &page.name,
            if w < 520. { 20. } else { 26. },
            c.primary,
            info_w,
        );

        let btn_y = art.bottom() - 36.;
        let play_rect = rect(pos2(info_x, btn_y), 132., 34.);
        if solid_button(
            ui,
            play_rect,
            "yt-artist-play",
            icon::PLAY,
            crate::i18n::tr("Слушать", "Play"),
            true,
            !page.tracks.is_empty(),
        ) {
            self.player.start(page.tracks.clone(), 0);
        }
        let wave_rect = rect(pos2(play_rect.right() + 10., btn_y), 168., 34.);
        if solid_button(
            ui,
            wave_rect,
            "yt-artist-wave",
            icon::RADIO,
            crate::i18n::tr("Волна по артисту", "Artist radio"),
            false,
            !page.tracks.is_empty(),
        ) && let Some(first) = page.tracks.first()
        {
            self.play_station(first.clone(), true);
        }

        if !page.tracks.is_empty() {
            ui.add_space(24.);
            let heading = row(ui, ui.available_width(), 24.);
            bold(
                ui,
                heading.left_center(),
                crate::i18n::tr("Популярные треки", "Popular tracks"),
                16.,
                c.primary,
                heading.width(),
            );
            ui.add_space(8.);
            self.draw_youtube_tracks(ui, &page.tracks, "yt-artist-track");
        }

        if !page.releases.is_empty() {
            ui.add_space(24.);
            let heading = row(ui, ui.available_width(), 24.);
            bold(
                ui,
                heading.left_center(),
                crate::i18n::tr("Альбомы и синглы", "Albums & singles"),
                16.,
                c.primary,
                heading.width(),
            );
            let side = ((ui.available_width() - 64.) / 5.).clamp(107., 210.);
            let len = page.releases.len();
            let mut open_album = None;
            ScrollArea::horizontal()
                .id_salt(("yt_artist_releases", &page.browse_id))
                .auto_shrink(false)
                .scroll_bar_visibility(scroll_area::ScrollBarVisibility::AlwaysHidden)
                .max_height(side + 86.)
                .show(ui, |ui| {
                    let bounds = row(ui, (side + 16.) * len as f32 - 16., side + 86.);
                    for (i, rel) in page.releases.iter().enumerate() {
                        let p = bounds.min + vec2(i as f32 * (side + 16.), 14.);
                        let area = rect(p, side, side + 60.);
                        if !ui.is_rect_visible(area) {
                            continue;
                        }
                        let response = hit(ui, area, ("yt-rel", i), "");
                        let art = rect(p, side, side);
                        let hover = motion::toggle(
                            ui.ctx(),
                            response.id.with("hover"),
                            response.hovered() || response.has_focus(),
                            0.18,
                        );
                        ui.painter()
                            .rect_filled(art, 12, blend(c.card, c.accent, 0.14));
                        glyph(ui, art.center(), icon::VINYL_RECORD, side * 0.31, c.soft);
                        if let Some(uri) = &rel.cover {
                            artwork(ui, uri, art);
                        }
                        motion::spotlight(ui, art, response.id, 12, self.shell.tint);
                        let color = blend(c.primary, c.soft, hover * 0.4);
                        medium(ui, p + vec2(0., side + 28.), &rel.title, 14., color, side);
                        label(ui, p + vec2(0., side + 49.), &rel.subtitle, 12., c.text, side);
                        if response.clicked() {
                            open_album = Some((rel.browse_id.clone(), rel.title.clone()));
                        }
                    }
                });
            if let Some((bid, title)) = open_album {
                self.shell.search.yt_detail.open_album(bid, title);
            }
        }
    }

    fn draw_youtube_album(&mut self, ui: &mut Ui, page: &AlbumPage) {
        let c = palette(ui.ctx());
        ui.add_space(14.);
        let w = ui.available_width();
        let cover_side = if w < 520. { 96. } else { 140. };
        let hero_h = cover_side + 32.;
        let hero = row(ui, w, hero_h);
        ui.painter()
            .rect(hero, 14, c.card, Stroke::new(1_f32, c.line), StrokeKind::Inside);

        let art = rect(hero.min + vec2(16., 16.), cover_side, cover_side);
        ui.painter()
            .rect_filled(art, 12, blend(c.panel, c.accent, 0.14));
        glyph(ui, art.center(), icon::VINYL_RECORD, cover_side * 0.34, c.soft);
        if let Some(uri) = &page.cover {
            artwork(ui, uri, art);
        }

        let info_x = art.right() + 18.;
        let info_w = (hero.right() - info_x - 16.).max(100.);
        line(
            ui,
            pos2(info_x, art.top() + 10.),
            crate::i18n::tr("Альбом", "Album"),
            FontId::proportional(12.),
            c.muted,
            info_w,
        );
        bold(
            ui,
            pos2(info_x, art.top() + 36.),
            &page.title,
            if w < 520. { 19. } else { 24. },
            c.primary,
            info_w,
        );
        let sub = if page.year.is_empty() {
            page.artist.clone()
        } else if page.artist.is_empty() {
            page.year.clone()
        } else {
            format!("{} • {}", page.artist, page.year)
        };
        label(ui, pos2(info_x, art.top() + 62.), &sub, 13., c.text, info_w);

        let btn_y = art.bottom() - 36.;
        let play_rect = rect(pos2(info_x, btn_y), 160., 34.);
        if solid_button(
            ui,
            play_rect,
            "yt-album-play",
            icon::PLAY,
            crate::i18n::tr("Слушать альбом", "Play album"),
            true,
            !page.tracks.is_empty(),
        ) {
            self.player.start(page.tracks.clone(), 0);
        }
        let shuffle_rect = rect(pos2(play_rect.right() + 10., btn_y), 146., 34.);
        if solid_button(
            ui,
            shuffle_rect,
            "yt-album-shuffle",
            icon::SHUFFLE,
            crate::i18n::tr("Вперемешку", "Shuffle"),
            false,
            !page.tracks.is_empty(),
        ) {
            let mut tracks = page.tracks.clone();
            use rand::seq::SliceRandom;
            tracks.shuffle(&mut rand::rng());
            self.player.start(tracks, 0);
        }

        if !page.tracks.is_empty() {
            ui.add_space(24.);
            let heading = row(ui, ui.available_width(), 24.);
            bold(
                ui,
                heading.left_center(),
                crate::i18n::tr("Треки", "Tracks"),
                16.,
                c.primary,
                heading.width(),
            );
            ui.add_space(8.);
            self.draw_youtube_tracks(ui, &page.tracks, "yt-album-track");
        }
    }

    fn draw_youtube_tracks(&mut self, ui: &mut Ui, tracks: &[Track], salt: &str) {
        let c = palette(ui.ctx());
        let playing = self.player.current().map(|t| t.id.as_str());
        let mut play = None;
        let mut action = None;
        for (i, t) in tracks.iter().enumerate() {
            let area = row(ui, ui.available_width(), 58.);
            if !ui.is_rect_visible(area) {
                continue;
            }
            let active = playing == Some(t.id.as_str());
            let response = hit(ui, area, (salt, i), "");
            let hover = motion::hover(&response);
            if active || hover > 0. {
                ui.painter().rect_filled(
                    area,
                    10,
                    if active {
                        c.accent.gamma_multiply(0.14)
                    } else {
                        c.tint(18)
                    },
                );
            }
            self.cover(ui, t, area.left_center() + vec2(8., -21.), 42.);
            let tx = area.left() + 62.;
            let tw = (area.width() - 126.).max(40.);
            medium(
                ui,
                area.left_center() + vec2(62., -8.),
                &t.title,
                14.,
                if active { c.accent } else { c.primary },
                tw,
            );
            label(
                ui,
                area.left_center() + vec2(62., 11.),
                &t.artist,
                12.,
                c.text,
                tw,
            );
            let _ = tx;
            if t.duration > 0. {
                let s = t.duration.round() as u32;
                let dur = format!("{}:{:02}", s / 60, s % 60);
                ui.painter().text(
                    pos2(area.right() - 14., area.center().y),
                    Align2::RIGHT_CENTER,
                    dur,
                    FontId::proportional(12.),
                    c.muted,
                );
            }
            if response.clicked() {
                play = Some(i);
            }
            response.context_menu(|ui| {
                if let Some(cmd) = controls::actions(ui, t, &self.player, None) {
                    action = Some((t.clone(), cmd));
                }
            });
        }
        if let Some((track, cmd)) = action {
            self.apply_action(track, cmd);
        } else if let Some(i) = play {
            self.player.start(tracks.to_vec(), i);
        }
    }
}
