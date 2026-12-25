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
        self.status = "Загрузка плейлиста…".into();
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
                (Preview::Likes, icon::HEART, "Любимые"),
                (Preview::Playlists, icon::PLAYLIST, "Мои плейлисты"),
            ] {
                if yandex::button(ui, ico, text, preview.as_ref() == Some(&view), true) {
                    self.preview_yandex(view);
                }
            }
            if yandex::button(
                ui,
                icon::DOWNLOAD_SIMPLE,
                "Импортировать любимые в MORA",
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
                        if button(ui, "Остановить загрузку", false, true) {
                            self.pending = None;
                            self.status = format!("Загрузка остановлена · {}", self.results.len());
                        }
                    } else if self.yandex_likes.as_ref().is_some_and(|l| l.more())
                        && button(ui, "Загрузить ещё", false, true)
                    {
                        self.load_yandex_likes(false);
                    }
                    if !self.results.is_empty()
                        && button(ui, "Сохранить показанные в MORA", false, true)
                    {
                        self.lists.new_playlist(self.results.clone());
                    }
                    if button(ui, "Открыть каталог", false, true) {
                        self.switch_page(Page::Online(Catalog::Yandex));
                        if let Preview::Tracks(title, url) = &preview {
                            self.open_yandex_card(Card {
                                kind: Kind::Playlist,
                                title: title.clone(),
                                url: url.clone(),
                                caption: "Мои плейлисты".into(),
                                image: None,
                            });
                        } else {
                            self.yandex_collection(preview == Preview::Playlists);
                        }
                    }
                    if button(ui, "Закрыть", false, true) {
                        self.close_yandex_preview();
                    }
                });
            });
    }
}
