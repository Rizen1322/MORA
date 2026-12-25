use super::*;
use crate::spotify::{Control, KINDS, Remote, Repeat, View};

impl Mora {
    pub(crate) fn spotify_playlist_panel(&mut self, ctx: &Context) {
        let (Some(picker), Some(sp)) = (&mut self.sp.playlist, &self.player.spotify) else {
            return;
        };
        picker.poll();
        let mut open = true;
        let mut target = None;
        let mut create = false;
        Window::new("Плейлист Spotify")
            .open(&mut open)
            .collapsible(false)
            .resizable(false)
            .anchor(Align2::CENTER_CENTER, Vec2::ZERO)
            .show(ctx, |ui| {
                ui.label("Новый приватный плейлист");
                ui.horizontal(|ui| {
                    ui.add(
                        TextEdit::singleline(&mut picker.name)
                            .hint_text("Название")
                            .char_limit(100),
                    );
                    let text = if picker.track.is_some() {
                        "Создать и добавить"
                    } else {
                        "Создать"
                    };
                    create = ui
                        .add_enabled(!picker.name.trim().is_empty(), Button::new(text))
                        .clicked();
                });
                if picker.track.is_some() {
                    ui.separator();
                    ui.label("Добавить в существующий плейлист");
                    ScrollArea::vertical().max_height(280.).show(ui, |ui| {
                        for c in &picker.lists {
                            if ui.button(&c.name).clicked() {
                                target = Some(c.uri.clone());
                            }
                        }
                        if picker.pending.is_some() {
                            ui.spinner();
                        } else if picker.cursor.is_some() && ui.button("Показать ещё").clicked()
                        {
                            picker.fetch(sp.api.clone());
                        }
                    });
                    if !picker.error.is_empty() {
                        ui.colored_label(Color32::LIGHT_RED, &picker.error);
                    }
                }
            });
        if !open || ctx.input(|i| i.key_pressed(Key::Escape)) {
            self.sp.playlist = None;
        } else if create || target.is_some() {
            self.update_spotify_playlist(target);
        }
    }

    pub(super) fn spotify_controls(&mut self, ui: &mut Ui) {
        if self.player.spotify.is_none() {
            ui.horizontal_wrapped(|ui| {
                if self.sp.logging_in() {
                    if let Some(url) = self.sp.sign_in_link() {
                        ui.hyperlink_to("Открыть вход", url.as_str());
                        if ui.button("Скопировать ссылку").clicked() {
                            ui.ctx().copy_text(url.to_string());
                        }
                    }
                    if ui.button("Отменить").clicked() {
                        self.spotify_logout();
                    }
                } else {
                    if ui
                        .add_enabled(
                            !self.sp.busy(),
                            Button::new(RichText::new("Войти в Spotify").color(BG).size(16.))
                                .fill(MINT)
                                .corner_radius(16)
                                .min_size(vec2(166., 40.)),
                        )
                        .clicked()
                    {
                        self.spotify_login(false);
                    }
                    ui.checkbox(&mut self.sp.remember, "Запомнить вход");
                    if self.sp.env_client.is_some() {
                        ui.label("Client ID из MORA_SPOTIFY_CLIENT_ID");
                    } else {
                        ui.menu_button("Свой Client ID", |ui| {
                            ui.set_width(325.);
                            ui.hyperlink_to(
                                "Spotify Developer Dashboard",
                                "https://developer.spotify.com/dashboard",
                            );
                            ui.label("Включите Web API и добавьте Redirect URI");
                            ui.horizontal(|ui| {
                                ui.monospace(spotify::CALLBACK);
                                if ui.button("Копировать").clicked() {
                                    ui.ctx().copy_text(spotify::CALLBACK.into());
                                }
                            });
                            ui.label("Только Client ID. Client Secret не нужен.");
                            ui.add(
                                TextEdit::singleline(&mut self.sp.client_input)
                                    .desired_width(315.)
                                    .hint_text("Пусто для стандартного входа"),
                            );
                            if ui.button("Сбросить").clicked() {
                                self.sp.client_input.clear();
                            }
                        });
                    }
                }
                ui.label("Требуется Premium");
                ui.label(&self.status);
            });
            return;
        }

        let mut go = None;
        ui.horizontal_wrapped(|ui| {
            if !self.sp.previous.is_empty() && ui.button("Назад").clicked() {
                go = self.sp.previous.pop();
            }
            ui.menu_button("Библиотека", |ui| {
                if ui.button("Создать плейлист").clicked() {
                    self.choose_spotify_playlist(None);
                    ui.close_menu();
                }
                ui.separator();
                for (title, view) in [
                    ("Главная Spotify",View::Home),
                    ("Любимые треки", View::Saved),
                    ("Мои плейлисты", View::Playlists),
                    ("Альбомы", View::Albums),
                    ("Артисты", View::Artists),
                    ("Подкасты", View::Shows),
                    ("Мои выпуски", View::Episodes),
                    ("Недавние", View::Recent),
                    ("Мой топ", View::Top),
                    ("Мои топ-артисты", View::TopArtists),
                    ("Новинки", View::Search(spotify::Kind::Album, "tag:new".into())),
                ] {
                    if ui
                        .selectable_label(self.sp.current == view, title)
                        .clicked()
                    {
                        self.query.clear();
                        self.sp.previous.clear();
                        go = Some(view);
                        ui.close_menu();
                    }
                }
            });
            let kind = KINDS.iter().find(|(k, _)| *k == self.sp.kind).unwrap().1;
            ui.menu_button(kind, |ui| {
                for (k, name) in KINDS {
                    if ui.radio_value(&mut self.sp.kind, k, name).clicked() {
                        if !self.query.trim().is_empty() {
                            go = Some(View::query(k, &self.query));
                        }
                        ui.close_menu();
                    }
                }
            });
            if let View::Open(uri) = &self.sp.current
                && uri.starts_with("spotify:artist:")
                && ui.button("Релизы").clicked()
            {
                go = Some(View::Releases(uri.clone()));
                self.sp.previous.push(self.sp.current.clone());
            }
            ui.menu_button("Connect", |ui| self.spotify_devices_menu(ui));
            if self.sp.importing.is_some() {
                if ui.button("Отменить импорт").clicked() {
                    self.pending = None;
                    self.sp.importing = None;
                    self.status.clear();
                }
            } else if self.pending.is_none()
                && (self.sp.current == View::Saved
                    || matches!(&self.sp.current, View::Open(uri)
                        if uri.starts_with("spotify:playlist:") || uri.starts_with("spotify:album:")))
                && (!self.results.is_empty() || self.sp.cursor.is_some())
                && ui.button("В плейлист MORA").clicked()
            {
                self.import_spotify();
            }
            if ui.button("Выйти").clicked() {
                self.spotify_logout();
            }
            if !self.status.is_empty() {
                ui.label(&self.status);
            }
        });
        if self.sp.current.home() {
            ui.horizontal_wrapped(|ui| {
                for (title, view) in [
                    ("Все", View::Home),
                    ("Музыка", View::Music),
                    ("Подкасты", View::Podcasts),
                ] {
                    if ui
                        .selectable_label(self.sp.current == view, title)
                        .clicked()
                        && self.sp.current != view
                    {
                        self.query.clear();
                        go = Some(view);
                    }
                }
            });
        }
        if let Some(view) = go {
            self.browse_spotify(view, false, false);
        }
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
                    sp.connect_player(self.player.volume);
                }
            });
        }
    }

    fn spotify_devices_menu(&mut self, ui: &mut Ui) {
        let local = self.player.native().is_some_and(|s| s.connected());
        let streaming = self.player.streaming();
        let playing = streaming && !self.player.paused;
        if local
            && ui
                .selectable_label(self.player.remote().is_none(), "MORA · этот компьютер")
                .clicked()
        {
            if let Err(e) = self.player.native().unwrap().take_over() {
                self.status = e.to_string();
            } else {
                self.player.spotify.as_mut().unwrap().remote = None;
            }
            ui.close_menu();
        }
        let Some(sp) = self.player.spotify.as_mut() else {
            return;
        };
        for d in &self.sp.devices {
            let on = sp.remote.as_ref().is_some_and(|r| r.device.id == d.id);
            if ui.selectable_label(on, &d.name).clicked() {
                sp.remote = Some(Remote::select(sp.api.clone(), d.clone(), playing));
                ui.close_menu();
            }
        }
        if streaming && (local || sp.remote.is_some()) {
            ui.separator();
            if ui.checkbox(&mut sp.shuffle, "Вперемешку").changed() {
                sp.control(Control::Shuffle(sp.shuffle));
            }
            for (mode, label) in [
                (Repeat::Off, "Без повтора"),
                (Repeat::All, "Повторять очередь"),
                (Repeat::One, "Повторять трек"),
            ] {
                if ui.radio_value(&mut sp.repeat, mode, label).changed() {
                    sp.control(Control::Repeat(mode));
                }
            }
        }
        ui.separator();
        if self.sp.fetching.is_some() {
            ui.label("Загрузка…");
        } else if ui.button("Обновить устройства").clicked() {
            self.spotify_devices();
        }
    }

    pub(super) fn spotify_collections(&mut self, ui: &mut Ui) {
        let w = ui.available_width() - 12.;
        let mut selection = None;
        let mut save = None;
        for (i, r) in visible_rows(ui, w, self.sp.collections.len(), 60.) {
            let c = &self.sp.collections[i];
            let response = control(ui, r, ("collection", i), PANEL);
            if response.clicked() {
                selection = Some(c.uri.clone());
            }
            response.context_menu(|ui| {
                for (title, add) in [("Сохранить в Spotify", true), ("Убрать из Spotify", false)]
                {
                    if ui.button(title).clicked() {
                        save = Some((c.uri.clone(), add));
                        ui.close_menu();
                    }
                }
            });
            let art = rect(r.min + vec2(8., 6.), 48., 48.);
            ui.painter().rect_filled(art, 9, CARD);
            glyph(ui, art.center(), icon::MUSIC_NOTES, 18., MUTED);
            if let Some(src) = &c.cover {
                Image::new(src).corner_radius(9).paint_at(ui, art);
            }
            label(
                ui,
                r.left_center() + vec2(72., 0.),
                &c.name,
                16.,
                WHITE,
                w * 0.52 - 84.,
            );
            label(
                ui,
                r.left_center() + vec2(w * 0.54, 0.),
                &c.description,
                14.,
                MUTED,
                w * 0.46 - 48.,
            );
            glyph(
                ui,
                r.right_center() - vec2(19., 0.),
                icon::CARET_RIGHT,
                17.,
                MUTED,
            );
        }
        if let Some(uri) = selection {
            self.browse_spotify(View::Open(uri), false, true);
        }
        if let Some((uri, add)) = save {
            self.spotify_save(&library::Source::Spotify(uri), add);
        }
    }
}
