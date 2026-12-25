use super::*;

fn heading(ui: &mut Ui, title: &str) {
    let r = row(ui, ui.available_width(), 45.);
    bold(ui, r.left_center(), title, 32., WHITE, r.width());
    ui.add_space(16.);
}

impl Mora {
    pub(super) fn source_links(&mut self, ui: &mut Ui) {
        ui.horizontal_wrapped(|ui| {
            for page in [
                Page::Online(Catalog::Yandex),
                Page::Online(Catalog::Music),
                Page::Online(Catalog::YouTube),
                Page::Online(Catalog::SoundCloud),
                Page::Spotify,
                Page::Online(Catalog::Subsonic),
                Page::Online(Catalog::Jamendo),
                Page::Online(Catalog::Audius),
            ] {
                let name = if let Page::Online(k) = page {
                    k.name()
                } else {
                    "Spotify"
                };
                if ui.button(name).clicked() {
                    self.navigate(page);
                }
            }
        });
    }

    pub(super) fn import_page(&mut self, ui: &mut Ui) {
        heading(ui, "Импорт");
        home::section(ui, "Добавить в медиатеку", "");
        ui.horizontal_wrapped(|ui| {
            if ui.button("Выбрать файлы").clicked() {
                self.choose_music(ui.ctx(), false);
            }
            if ui.button("Добавить папку").clicked() {
                self.choose_music(ui.ctx(), true);
            }
        });
        ui.label("Можно перетащить файлы и папки прямо в окно MORA.");
        ui.add_space(20.);
        home::section(ui, "Музыкальные сервисы", "");
        self.source_links(ui);
    }

    pub(super) fn wave_page(&mut self, ui: &mut Ui) {
        if self.shell.wave_autostart && self.pending.is_none() {
            self.shell.wave_autostart = false;
            if !self.results.is_empty() {
                self.start_wave(0);
            }
        }
        heading(ui, "Моя волна");
        self.wave_controls(ui);
        if !self.status.is_empty() {
            ui.label(&self.status);
        }
        self.content(ui, self.page);
    }

    pub(super) fn settings_page(&mut self, ui: &mut Ui) {
        heading(ui, "Настройки");
        home::section(ui, "Воспроизведение", "");
        ui.horizontal_wrapped(|ui| {
            if ui.button("Звук и эквалайзер").clicked() {
                self.sound_open = true;
            }
            self.mix_menu(ui);
            if ui.button("Discord Rich Presence").clicked() {
                self.sound_open = true;
            }
        });
        ui.add_space(20.);
        home::section(ui, "Источники", "");
        self.source_links(ui);
        ui.add_space(20.);
        home::section(ui, "Медиатека", "");
        if ui.button("Импорт").clicked() {
            self.navigate(Page::Import);
        }
    }

    pub(super) fn stats(&mut self, ui: &mut Ui) {
        heading(ui, "Статистика");
        let n = self.history.len();
        let minutes: i64 = self.history.iter().map(|p| p.played_ms).sum::<i64>() / 60000;
        ui.label(format!(
            "Записей в истории · {n}     Время · {} ч {} мин",
            minutes / 60,
            minutes % 60
        ));
        ui.add_space(14.);
        if ui.button("Вся история").clicked() {
            self.select_list(lists::View::History);
            return;
        }
        let mut play = None;
        for listen in self.history.iter().take(30) {
            if let Some(t) = self.tracks.iter().find(|t| t.id == listen.id) {
                let r = row(ui, ui.available_width(), 58.);
                let resp = hit(ui, r, (listen.at, &listen.id), "Слушать");
                self.cover(ui, t, r.min + vec2(4., 4.), 50.);
                bold(
                    ui,
                    r.min + vec2(66., 18.),
                    &t.title,
                    14.,
                    WHITE,
                    r.width() - 166.,
                );
                label(
                    ui,
                    r.min + vec2(66., 40.),
                    &t.artist,
                    12.,
                    TEXT,
                    r.width() - 166.,
                );
                label(
                    ui,
                    r.right_center() - vec2(84., 0.),
                    &time(listen.played_ms as f32 / 1000.),
                    13.,
                    TEXT,
                    80.,
                );
                if resp.clicked() {
                    play = Some(t.clone());
                }
            }
        }
        if let Some(t) = play {
            self.player.start(vec![t], 0);
        }
    }
}
