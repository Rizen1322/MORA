use super::*;

fn heading(ui: &mut Ui, title: &str, with_heart: bool) -> Rect {
    let c = palette(ui.ctx());
    ui.add_space(14.);
    let r = row(ui, ui.available_width(), 46.);
    ui.painter()
        .hline(r.x_range(), r.top(), Stroke::new(1_f32, c.line));
    let p = r.left_bottom() - vec2(0., 14.);
    let indent = if with_heart { 30. } else { 0. };
    if with_heart {
        glyph(ui, p + vec2(10., 0.), icon::HEART, 20., c.primary);
    }
    bold(
        ui,
        p + vec2(indent, 0.),
        title,
        18.,
        c.primary,
        r.width() - indent,
    );
    r
}

impl Mora {
    pub(crate) fn poll_yandex_sources(&mut self, ctx: &Context) {
        if self.store.accounts.yandex.is_none() || !self.yandex_sync.imports.active() {
            return;
        }
        let mut imports = std::mem::take(&mut self.yandex_sync.imports);
        if let Err(e) = imports.poll(self) {
            imports.pause(true);
            imports.error = e.to_string();
        } else if let Some(id) = imports.saved.as_ref().filter(|id| !id.is_empty()) {
            match self.store.playlists() {
                Ok(lists) => {
                    if !self.shell.playlists.iter().any(|p| p.id == *id) {
                        self.shell.pinned_playlists.push(id.clone());
                        self.save_settings();
                    }
                    self.shell.playlists = lists;
                }
                Err(e) => self.player.error = e.to_string(),
            }
        }
        if imports.active() {
            ctx.request_repaint_after(Duration::from_millis(100));
        }
        self.yandex_sync.imports = imports;
    }

    pub(super) fn yandex_options(&mut self, ui: &mut Ui) {
        heading(ui, crate::i18n::tr("Синхронизация с Яндексом", "Yandex Sync"), false);
        let mut sync = self.yandex_sync.options();
        let mut manual = !self.yandex_sync.imports.disabled;
        let mut auto = self.yandex_sync.imports.automatic;
        let mut feedback = self.feedback.enabled;
        let mut settings = [
            (
                crate::i18n::tr("Лайки", "Likes"),
                crate::i18n::tr(
                    "Отметка «Нравится» в MORA ставит лайк в Яндекс Музыке, снятие — убирает его. Оценка всегда сохраняется в MORA.",
                    "Liking in MORA likes the track on Yandex Music; unliking removes it. Ratings are always saved in MORA.",
                ),
                &mut sync.likes,
            ),
            (
                crate::i18n::tr("Дизлайки", "Dislikes"),
                crate::i18n::tr(
                    "Отметка «Не нравится» в MORA ставит дизлайк в Яндекс Музыке, снятие — убирает его.",
                    "Disliking in MORA dislikes the track on Yandex Music; undoing removes it.",
                ),
                &mut sync.dislikes,
            ),
            (
                crate::i18n::tr("Импорт лайков", "Import likes"),
                crate::i18n::tr(
                    "Разрешить перенос лайков Яндекса в «Любимое» или выбранный плейлист MORA.",
                    "Allow importing Yandex likes into Favorites or a chosen MORA playlist.",
                ),
                &mut manual,
            ),
            (
                crate::i18n::tr("Новые лайки при запуске", "New likes on startup"),
                crate::i18n::tr(
                    "Добавлять в «Любимое» новые лайки из Яндекса после включения.",
                    "Add new Yandex likes to Favorites automatically on startup.",
                ),
                &mut auto,
            ),
            (
                crate::i18n::tr("Обучение «Моей волны»", "My Wave training"),
                crate::i18n::tr(
                    "Рассказывать Яндексу, что прозвучало и что пропущено, чтобы «Моя волна» подстраивалась. Волна работает и без этого.",
                    "Report played and skipped tracks to Yandex so My Wave adapts. Wave also works without this.",
                ),
                &mut feedback,
            ),
        ];
        let cols = if ui.available_width() >= 675. { 2 } else { 1 };
        let width = (ui.available_width() + 28.) / cols as f32 - 28.;
        for line in settings.chunks_mut(cols) {
            ui.horizontal_top(|ui| {
                ui.spacing_mut().item_spacing.x = 28.;
                for (title, hint, value) in line {
                    ui.allocate_ui_with_layout(
                        vec2(width, 0.),
                        Layout::top_down(Align::Min),
                        |ui| {
                            ui.set_width(width);
                            toggle(ui, title, hint, value, true);
                        },
                    );
                }
            });
        }
        if feedback != self.feedback.enabled {
            self.feedback.enabled = feedback;
            self.feedback.reset();
            self.save_settings();
        }
        if sync != self.yandex_sync.options()
            && let Err(e) = self.yandex_sync.configure(&self.store, sync)
        {
            self.player.error = e.to_string();
        }
        let imports = &mut self.yandex_sync.imports;
        if manual == imports.disabled || auto != imports.automatic {
            if let Err(e) = imports.configure(&self.store, manual, auto) {
                self.player.error = e.to_string();
            }
            ui.ctx().request_repaint();
        }
        if let Some(status) = self.yandex_sync.status()
            && action(
                ui,
                crate::i18n::tr("Синхронизация", "Sync"),
                &status,
                crate::i18n::tr("Повторить сейчас", "Retry now"),
                true,
            )
        {
            self.yandex_sync.retry();
        }
        heading(ui, crate::i18n::tr("Воспроизведение", "Playback"), false);
        let mut uncensored = self.player.uncensored;
        if toggle(
            ui,
            crate::i18n::tr("Восстановленные треки", "Uncensored tracks"),
            crate::i18n::tr(
                "Сначала искать запись в FckCensorData, затем в FkCensorData. Если подходящей версии нет, играет обычный трек из Яндекс Музыки.",
                "Look up the recording in FckCensorData first, then FkCensorData. Falls back to the regular Yandex Music track if unavailable.",
            ),
            &mut uncensored,
            true,
        ) {
            self.player.set_uncensored(uncensored);
            if uncensored {
                catalog::yandex::uncensored::warm(self.store.dir.clone());
            }
            self.save_settings();
        }
        if self.player.uncensored {
            let st = catalog::yandex::uncensored::status();
            let c = palette(ui.ctx());
            let info = if st.loading && !st.ready {
                crate::i18n::tr("Загрузка каталога восстановленных треков…", "Loading restored track catalog…").to_owned()
            } else if st.ready {
                crate::i18n::format_tr!("Каталог готов · {} треков (FckCensorData: {}, FkCensorData: {})", "Catalog ready · {} tracks (FckCensorData: {}, FkCensorData: {})",
                    st.entries, st.fck, st.fk
                )
            } else if let Some(err) = st.error {
                crate::i18n::format_tr!("Каталог недоступен: {err}", "Catalog unavailable: {err}")
            } else {
                String::new()
            };
            if !info.is_empty() {
                yandex::paragraph(ui, &info, c.muted);
            }
        }
    }

    pub(super) fn yandex_likes_form(&mut self, ui: &mut Ui) {
        let c = palette(ui.ctx());
        let job = &mut self.yandex_sync.imports;
        if job.disabled && job.target.is_none() && job.message.is_empty() {
            return;
        }
        let r = heading(ui, crate::i18n::tr("Импорт любимых треков", "Import liked tracks"), true);
        if std::mem::take(&mut self.shell.prefs.sources.jump_to_import) {
            ui.scroll_to_rect(rect(r.min, r.width(), 260.), Some(Align::Min));
        }
        ui.add_space(9.);
        if let Some(target) = &job.target {
            let (done, total) = job.progress();
            let label = if !job.error.is_empty() {
                crate::i18n::tr("Нужен повтор", "Retry needed")
            } else if job.paused {
                crate::i18n::tr("На паузе", "Paused")
            } else if total == 0 {
                crate::i18n::tr("Получаем список…", "Fetching list…")
            } else {
                crate::i18n::tr("Подготавливаем треки", "Preparing tracks")
            };
            let progress = if total > 0 {
                format!(" · {done} / {total}")
            } else {
                String::new()
            };
            yandex::paragraph(
                ui,
                &format!("{label}{progress} · {}", target.label()),
                c.primary,
            );
            if total > 0 {
                ui.add_space(10.);
                let rail = row(ui, ui.available_width(), 5.);
                ui.painter().rect_filled(rail, 3, c.hover);
                let mut fill = rail;
                fill.max.x = fill.min.x + rail.width() * done as f32 / total as f32;
                ui.painter().rect_filled(fill, 3, c.soft);
            }
            if !job.error.is_empty() {
                ui.add_space(10.);
                yandex::paragraph(ui, &job.error, c.glow);
            }
            ui.add_space(12.);
            ui.horizontal_wrapped(|ui| {
                ui.spacing_mut().item_spacing = Vec2::splat(8.);
                let text = if !job.error.is_empty() {
                    crate::i18n::tr("Повторить", "Retry")
                } else if job.paused {
                    crate::i18n::tr("Продолжить", "Resume")
                } else {
                    crate::i18n::tr("Приостановить", "Pause")
                };
                if button(ui, text, false, true) {
                    job.pause(!job.paused);
                    ui.ctx().request_repaint();
                }
                if button(ui, crate::i18n::tr("Завершить импорт", "Finish import"), false, true)
                    && let Err(e) = job.cancel(&self.store)
                {
                    self.player.error = e.to_string();
                }
            });
        } else if !job.disabled {
            yandex::paragraph(
                ui,
                crate::i18n::tr(
                    "Сохраните лайки Яндекса в «Любимое» или соберите из них плейлист MORA.",
                    "Save your Yandex likes to Favorites or create a MORA playlist from them.",
                ),
                c.text,
            );
            ui.add_space(14.);
            let target = &mut self.shell.prefs.sources.target;
            if destination(ui, &self.shell.playlists, target) {
                if let Err(e) = job.start(&self.store, target.clone()) {
                    self.player.error = e.to_string();
                }
                ui.ctx().request_repaint();
            }
        }
        if !job.message.is_empty() {
            ui.add_space(12.);
            yandex::paragraph(ui, &job.message, c.text);
        }
        if let Some(id) = job.saved.clone() {
            ui.add_space(9.);
            if id.is_empty() {
                if button(ui, crate::i18n::tr("Открыть Любимое", "Open Favorites"), false, true) {
                    self.navigate(Page::Favorites);
                }
            } else if button(ui, crate::i18n::tr("Открыть плейлист", "Open playlist"), false, true) {
                self.open_list(&id);
            }
        }
    }
}

fn destination(ui: &mut Ui, lists: &[store::Playlist], target: &mut Destination) -> bool {
    let c = palette(ui.ctx());
    let mut choices = vec![
        ("", crate::i18n::tr("Любимое", "Favorites")),
        ("new", crate::i18n::tr("Новый плейлист", "New playlist")),
    ];
    choices.extend(
        lists
            .iter()
            .filter(|x| x.native)
            .map(|p| (p.id.as_str(), p.name.as_str())),
    );
    let current = match &*target {
        Destination::Existing(id, _) => id.clone(),
        Destination::New(_) => "new".into(),
        _ => String::new(),
    };
    let mut start = false;
    let width = ui.available_width().min(300.);
    ui.horizontal_wrapped(|ui| {
        ui.spacing_mut().item_spacing = Vec2::splat(12.);
        let selector = row(ui, width, 69.);
        label(
            ui,
            selector.left_top() + vec2(0., 10.),
            crate::i18n::tr("Куда сохранить", "Save to"),
            14.,
            c.primary,
            width,
        );
        if let Some(id) = select_at(
            ui,
            rect(selector.min + vec2(0., 25.), width, 44.),
            crate::i18n::tr("Куда сохранить", "Save to"),
            current.as_str(),
            &choices,
            true,
        ) {
            *target = match id {
                "" => Destination::Favorites,
                "new" => Destination::New(String::new()),
                _ => Destination::Existing(
                    id.into(),
                    choices.iter().find(|c| c.0 == id).unwrap().1.into(),
                ),
            };
        }
        if let Destination::New(name) = target {
            let field = row(ui, width, 69.);
            label(
                ui,
                field.left_top() + vec2(0., 10.),
                crate::i18n::tr("Название плейлиста", "Playlist name"),
                14.,
                c.primary,
                width,
            );
            let area = rect(field.min + vec2(0., 25.), width, 44.);
            let mut input = ui.new_child(
                UiBuilder::new()
                    .max_rect(area)
                    .layout(Layout::top_down(Align::Min)),
            );
            entry(
                &mut input,
                crate::i18n::tr("Название плейлиста", "Playlist name"),
                crate::i18n::tr("Любимое из Яндекса", "Yandex favorites"),
                name,
                true,
                false,
            );
            if let Some((i, _)) = name.char_indices().nth(120) {
                name.truncate(i);
            }
        }
        let slot = row(ui, 172., 69.);
        start = solid_button(
            ui,
            rect(slot.min + vec2(0., 25.), 172., 44.),
            "start-ya-import",
            "",
            crate::i18n::tr("Начать импорт", "Start import"),
            true,
            !target.label().trim().is_empty(),
        );
    });
    start
}
