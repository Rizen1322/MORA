use super::*;
use eframe::egui::*;

impl Service {
    fn controls(&mut self, ui: &mut Ui, store: &Store) {
        if let Some(account) = &self.account {
            ui.label(format!("Подключено · в очереди {}", self.queue.len()));
            if self.login.busy() {
                ui.spinner();
            } else {
                let mut remember = self.login.saved;
                if ui
                    .checkbox(&mut remember, "Запомнить вход и очередь отправки")
                    .changed()
                {
                    if remember {
                        if let Ok(data) = serde_json::to_string(account) {
                            self.login.remember(&data);
                        }
                    } else {
                        if let Err(e) = store.save_outbox(&account.storage_key(), None) {
                            self.error = e.to_string();
                        }
                        self.login.forget();
                    }
                }
                if ui.button("Отключить и очистить очередь").clicked() {
                    self.disconnect(store);
                }
            }
        } else if self.request.is_some() || self.login.busy() {
            ui.spinner();
            if self.request.is_some() && ui.button("Отмена").clicked() {
                self.request = None;
            }
        } else {
            if let Some((_, link)) = &self.confirm {
                ui.hyperlink_to("Разрешить доступ на Last.fm", link.as_str());
            } else {
                if self.lastfm {
                    ui.hyperlink_to(
                        "Получить API Key и Shared Secret",
                        "https://www.last.fm/api/account/create",
                    );
                    ui.add(TextEdit::singleline(&mut self.key).hint_text("API Key"));
                } else {
                    ui.hyperlink_to(
                        "Получить токен ListenBrainz",
                        "https://listenbrainz.org/settings/",
                    );
                }
                ui.add(
                    TextEdit::singleline(&mut self.secret)
                        .password(true)
                        .hint_text(if self.lastfm {
                            "Shared Secret"
                        } else {
                            "Токен ListenBrainz"
                        }),
                );
            }
            let ready =
                !self.secret.trim().is_empty() && (!self.lastfm || !self.key.trim().is_empty());
            let label = if self.confirm.is_some() {
                "Доступ разрешён · включить"
            } else if self.lastfm {
                "Войти через браузер"
            } else {
                "Проверить и включить"
            };
            if ui.add_enabled(ready, Button::new(label)).clicked() {
                self.error.clear();
                self.run(
                    None,
                    api::connect(
                        self.lastfm,
                        self.key.trim().into(),
                        self.secret.trim().into(),
                        self.confirm.as_ref().map(|(t, _)| t.clone()),
                    ),
                );
            }
            if self.confirm.is_some() && ui.button("Начать заново").clicked() {
                self.confirm = None;
                self.secret.clear();
            }
        }
        if !self.error.is_empty() {
            ui.colored_label(Color32::LIGHT_RED, &self.error);
        }
    }
}

impl Scrobbler {
    pub fn show(&mut self, ctx: &Context, store: &Store) -> bool {
        if !self.open {
            return false;
        }
        let before = self.settings();
        Window::new("Скробблинг").open(&mut self.open)
            .collapsible(false).resizable(false).default_width(395.)
            .anchor(Align2::CENTER_CENTER,Vec2::ZERO).show(ctx,|ui|{
            ui.label("Подключённые сервисы получают текущий трек и новые прослушивания. Предыдущая история остаётся в MORA.");
            for service in &mut self.services {
                ui.separator();
                ui.strong(if service.lastfm {"Last.fm"} else {"ListenBrainz"});
                service.controls(ui,store);
            }
        });
        if ctx.input(|i| i.key_pressed(Key::Escape)) {
            self.open = false;
        }
        before != self.settings()
    }
}
