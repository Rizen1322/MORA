use super::*;
use catalog::yandex::catalogue::{Card, Kind};

#[derive(Clone, PartialEq, Eq)]
pub(super) enum Preview {
    Likes,
    Playlists,
    Tracks(String, String),
}

impl Mora {
    fn close_yandex_preview(&mut self) {
        self.shell.prefs.sources.preview = None;
        self.pending = None;
        self.results.clear();
        self.online_playlists.clear();
        self.yandex_likes = None;
        self.status.clear();
    }

    pub(in crate::ui) fn open_yandex_selection(&mut self, title: String, url: String) {
        self.close_yandex_preview();
        self.shell.prefs.sources.preview = Some(Preview::Tracks(title, url.clone()));
        let accounts = catalog::Accounts {
            yandex: self.store.accounts.yandex.clone(),
            ..Default::default()
        };
        let (tx, rx) = mpsc::channel();
        self.pending = Some(rx);
        self.status = crate::i18n::tr("Загрузка плейлиста…", "Loading playlist…").into();
        tokio::spawn(async move {
            let result = catalog::search(Catalog::Yandex, &url, &accounts).await;
            let _ = tx.send(crate::Reply::Results(result.map_err(|e| e.to_string())));
        });
    }

    fn preview_yandex(&mut self, view: Preview) {
        let open = self.shell.prefs.sources.preview.as_ref() != Some(&view);
        self.close_yandex_preview();
        if open {
            if view == Preview::Likes {
                self.load_yandex_likes(false);
            } else {
                self.yandex_library();
            }
            self.shell.prefs.sources.preview = Some(view);
        }
    }

    pub(super) fn yandex_collection_card(&mut self, ui: &mut Ui) {
        let c = palette(ui.ctx());
        if self.pending.is_none()
            && self.results.is_empty()
            && self.online_playlists.is_empty()
            && self.status.is_empty()
        {
            self.shell.prefs.sources.preview = None;
        }
        let preview = self.shell.prefs.sources.preview.clone();
        ui.add_space(8.);
        ui.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing = Vec2::splat(8.);
            for (view, ico, text) in [
                (Preview::Likes, icon::HEART, crate::i18n::tr("Любимые", "Liked tracks")),
                (Preview::Playlists, icon::PLAYLIST, crate::i18n::tr("Мои плейлисты", "My playlists")),
            ] {
                if yandex::button(ui, ico, text, preview.as_ref() == Some(&view), true) {
                    self.preview_yandex(view);
                }
            }
            if yandex::button(
                ui,
                icon::DOWNLOAD_SIMPLE,
                crate::i18n::tr("Импортировать любимые в MORA", "Import liked tracks into MORA"),
                false,
                !self.yandex_sync.imports.disabled,
            ) {
                self.shell.prefs.sources.jump_to_import = true;
            }
        });
        let Some(preview) = self.shell.prefs.sources.preview.clone() else {
            return;
        };
        ui.add_space(12.);
        Frame::NONE
            .fill(c.panel)
            .inner_margin(14)
            .corner_radius(14)
            .show(ui, |ui| {
                ui.set_width(ui.available_width());
                if let Preview::Tracks(title, _) = &preview {
                    let r = row(ui, ui.available_width(), 31.);
                    bold(ui, r.left_center(), title, 16., c.primary, r.width());
                }
                if !self.status.is_empty() {
                    yandex::paragraph(ui, &self.status, c.text);
                    ui.add_space(8.);
                }
                let tracks = self.results.len();
                if tracks != 0 || !self.online_playlists.is_empty() {
                    ScrollArea::vertical()
                        .id_salt("yandex-preview")
                        .max_height((ui.ctx().screen_rect().height() * 0.43).min(400.))
                        .show(ui, |ui| {
                            if preview == Preview::Playlists {
                                self.provider_playlists(ui);
                            } else {
                                self.search_rows(ui, 0..tracks, tracks, false);
                            }
                        });
                    ui.add_space(10.);
                }
                ui.horizontal_wrapped(|ui| {
                    ui.spacing_mut().item_spacing = Vec2::splat(8.);
                    if self.pending.is_some() {
                        if button(ui, crate::i18n::tr("Остановить загрузку", "Stop loading"), false, true) {
                            self.pending = None;
                            self.status = crate::i18n::format_tr!("Загрузка остановлена · {}", "Loading stopped · {}", self.results.len());
                        }
                    } else if self.yandex_likes.as_ref().is_some_and(|l| l.more())
                        && button(ui, crate::i18n::tr("Загрузить ещё", "Load more"), false, true)
                    {
                        self.load_yandex_likes(false);
                    }
                    if !self.results.is_empty()
                        && button(ui, crate::i18n::tr("Сохранить показанные в MORA", "Save shown tracks to MORA"), false, true)
                    {
                        self.lists.new_playlist(self.results.clone());
                    }
                    if button(ui, crate::i18n::tr("Открыть каталог", "Open catalog"), false, true) {
                        self.switch_page(Page::Online(Catalog::Yandex));
                        if let Preview::Tracks(title, url) = &preview {
                            self.open_catalog_card(Card {
                                kind: Kind::Playlist,
                                title: title.clone(),
                                url: url.clone(),
                                caption: crate::i18n::tr("Мои плейлисты", "My playlists").into(),
                                image: None,
                            });
                        } else {
                            self.yandex_collection(preview == Preview::Playlists);
                        }
                    }
                    if button(ui, crate::i18n::tr("Закрыть", "Close"), false, true) {
                        self.close_yandex_preview();
                    }
                });
            });
    }
}
