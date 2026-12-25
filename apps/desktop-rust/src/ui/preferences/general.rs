use super::*;
use std::path::PathBuf;

mod quality;

impl Mora {
    pub(super) fn playback_options(&mut self, ui: &mut Ui) -> bool {
        let mut changed = false;
        group(ui, "Воспроизведение", |ui| {
            changed |= self.quality_options(ui);
            changed |= toggle(
                ui,
                "Продолжать радио после конца очереди",
                "Когда альбом или плейлист доиграл, дальше без паузы звучит похожая музыка по мотивам последних дослушанных треков. Без сети — «Моя волна» из медиатеки. Не включается при повторе.",
                &mut self.wave_settings.continue_radio,
                true,
            );
            let target = &mut self.player.mix["loudnessTarget"];
            let current = target.as_f64().unwrap_or_default().round() as i32;
            let custom = format!("Свой уровень ({current} LUFS)");
            let mut options = vec![
                (0, "Выключено"),
                (-14, "Громче (−14 LUFS)"),
                (-16, "Обычно (−16 LUFS) · рекомендуется"),
                (-18, "Тише, больше запаса (−18 LUFS)"),
            ];
            if !options.iter().any(|(v, _)| *v == current) {
                options.push((current, &custom));
            }
            if let Some(new) = choice(
                ui,
                "Выравнивание громкости",
                "Треки звучат одинаково громко, без перегрузки.",
                current,
                &options,
                true,
            ) {
                *target = if new == 0 { Value::Null } else { json!(new) };
                self.player.update_mix();
                changed = true;
            }
        });
        changed
    }

    pub(super) fn appearance_options(&mut self, ui: &mut Ui) -> bool {
        let mut changed = false;
        group(ui, "Оформление", |ui| {
            changed |= theme_swatches(ui, &mut self.shell.mode);
            if action(
                ui,
                "Своё оформление",
                "Шрифты, скругления, блоки главной, Моей волны и плеера, боковое меню, свой CSS или JSON.",
                "Настроить",
                true,
            ) {
                self.open_appearance();
            }
            if let Some(reduced) = choice(
                ui,
                "Анимации",
                "«Минимум движения» заменяет визуализации статичным оформлением.",
                self.shell.reduced_motion,
                &[(false, "Полные анимации"), (true, "Минимум движения")],
                true,
            ) {
                self.shell.reduced_motion = reduced;
                changed = true;
            }
        });
        group(ui, "Списки треков", |ui| {
            changed |= toggle(
                ui,
                "Компактные строки",
                "",
                &mut self.shell.compact_rows,
                true,
            );
            changed |= toggle(
                ui,
                "Обложки в списках",
                "",
                &mut self.shell.track_artwork,
                true,
            );
            changed |= toggle(
                ui,
                "Длительность треков",
                "",
                &mut self.shell.track_duration,
                true,
            );
        });
        changed
    }

    pub(super) fn library_options(&mut self, ui: &mut Ui) -> bool {
        let mut changed = false;
        group(ui, "Офлайн", |ui| {
            let count = self
                .tracks
                .iter()
                .filter(|t| t.collected() && t.available && t.local_path().is_some())
                .count();
            if action(
                ui,
                "На устройстве",
                &format!(
                    "{} из медиатеки доступны без сети.",
                    home::count_text(count)
                ),
                "Открыть",
                true,
            ) {
                self.select_list(lists::View::Offline);
            }
            if action(
                ui,
                "Добавить музыку",
                "Выберите файлы или перетащите папку в окно MORA.",
                "Импорт",
                true,
            ) {
                self.navigate(Page::Import);
            }
        });
        changed |= self.shell.prefs.folders.show(ui, &self.tracks);
        group(ui, "Медиатека", |ui| {
            self.verify_files(ui);
            changed |= toggle(
                ui,
                "Фоновый анализ только в простое",
                "Запускать после двух минут простоя. Текущий и следующий треки готовятся сразу.",
                &mut self.scan.power.only_idle,
                true,
            );
            let count = self
                .tracks
                .iter()
                .filter(|t| audio::Scan::eligible(t) && t.features.is_none())
                .count();
            let caption = if count == 0 {
                "Все доступные файлы проанализированы".to_owned()
            } else {
                format!("Осталось проанализировать · {}", home::count_text(count))
            };
            if action(ui, "Анализ звука", &caption, "Доанализировать", count > 0)
            {
                self.scan.request(&self.tracks, false);
            }
        });
        self.backup_options(ui);
        changed
    }

    fn verify_files(&mut self, ui: &mut Ui) {
        let s = &mut self.shell.prefs;
        if let Some(rx) = &s.checking {
            match rx.try_recv() {
                Ok((total, missing)) => {
                    s.verify = match (total, missing.is_empty()) {
                        (0, _) => "Локальных файлов в медиатеке нет".into(),
                        (_, true) => format!("Все файлы на месте · {total}"),
                        _ => format!("Не удалось найти {} из {total} файлов", missing.len()),
                    };
                    s.missing = missing;
                    s.checking = None;
                }
                Err(mpsc::TryRecvError::Disconnected) => {
                    s.verify = "Проверка прервана".into();
                    s.checking = None;
                }
                Err(mpsc::TryRecvError::Empty) => {}
            }
        }
        let desc = if s.verify.is_empty() {
            "Найти треки, файлы которых перемещены или удалены."
        } else {
            &s.verify
        };
        if action(
            ui,
            "Проверить файлы",
            desc,
            "Проверить",
            s.checking.is_none(),
        ) {
            let paths: Vec<_> = self
                .tracks
                .iter()
                .filter(|t| t.collected())
                .filter_map(|t| t.local_path().map(PathBuf::from))
                .collect();
            let (tx, rx) = mpsc::channel();
            let ctx = ui.ctx().clone();
            s.checking = Some(rx);
            s.verify = "Проверяем файлы…".into();
            s.missing.clear();
            tokio::task::spawn_blocking(move || {
                let total = paths.len();
                let missing = paths.into_iter().filter(|p| !p.is_file()).collect();
                let _ = tx.send((total, missing));
                ctx.request_repaint();
            });
        }
        if !s.missing.is_empty()
            && action(
                ui,
                "Не найдены",
                &s.missing[0].to_string_lossy(),
                "Скопировать список",
                true,
            )
        {
            ui.ctx().copy_text(
                s.missing
                    .iter()
                    .map(|p| p.to_string_lossy())
                    .collect::<Vec<_>>()
                    .join("\n"),
            );
        }
    }

    pub(super) fn application_options(&mut self, ui: &mut Ui) -> bool {
        let mut changed = false;
        group(ui, "Приложение", |ui| {
            let mut active = self.shell.prefs.media_keys && self.transport.is_some();
            let hint = if self.transport.is_some() {
                "Управление воспроизведением (Play/Pause, Next, Prev), когда окно MORA свёрнуто."
            } else {
                "Системный плеер недоступен на этом устройстве."
            };
            if toggle(
                ui,
                "Глобальные горячие клавиши",
                hint,
                &mut active,
                self.transport.is_some(),
            ) && let Some(transport) = &mut self.transport
            {
                match transport.enable(ui.ctx(), active) {
                    Ok(()) => {
                        self.shell.prefs.media_keys = active;
                        changed = true;
                    }
                    Err(e) => self.player.error = e,
                }
            }
            #[cfg(windows)]
            {
                changed |= toggle(
                    ui,
                    "Сворачивать в трей при закрытии",
                    "Музыка продолжит играть. Чтобы закрыть приложение, выберите «Выйти из MORA» в меню значка.",
                    &mut self.close_to_tray,
                    self.tray.is_some(),
                );
            }
            changed |= toggle(
                ui,
                "Свернуть боковое меню",
                "Кнопка в верхнем левом углу вернёт меню.",
                &mut self.shell.collapsed,
                true,
            );
            if action(
                ui,
                "Звук и эквалайзер",
                "Режимы прослушивания, скорость, высота тона и баланс каналов.",
                "Настроить",
                true,
            ) {
                self.toggle_sound();
            }
            if let Some(dir) = &self.store.dir {
                let path = dir.to_string_lossy();
                if action(ui, "Папка медиатеки", &path, "Открыть папку", true)
                    && let Err(error) = open_folder(dir)
                {
                    self.player.error = error.to_string();
                }
            }
            if action(
                ui,
                "Добавить папку",
                "MORA прочитает теги и обложки из файлов во вложенных папках.",
                "Выбрать папку…",
                self.picker.is_none(),
            ) {
                self.choose_music(ui.ctx(), true);
            }
            let version = format!(
                "MORA {} · {} · {}",
                env!("CARGO_PKG_VERSION"),
                std::env::consts::OS,
                std::env::consts::ARCH
            );
            if action(ui, "Версия", &version, "Скопировать", true) {
                ui.ctx().copy_text(version);
            }
            #[cfg(windows)]
            if crate::update::Updates::installed()
                && action(ui, "Обновления", self.updates.message, "Проверить", true)
            {
                self.updates.check();
            }
        });
        group(ui, "Знакомство с MORA", |ui| {
            if action(
                ui,
                "Обучение",
                "Подключение источника, AutoMix и первые лайки.",
                "Открыть обучение",
                true,
            ) {
                self.open_guide();
            }
        });
        changed
    }

    pub(super) fn system_options(&mut self, ui: &mut Ui) {
        let c = palette(ui.ctx());
        self.hotkey_options(ui);
        group(ui, "Другие сочетания", |ui| {
            for (name, keys) in [
                ("Быстрые команды и поиск", "Ctrl+K"),
                ("Поиск в текущем разделе", "Ctrl+F"),
                ("Открыть файлы", "Ctrl+O"),
                ("Добавить папку", "Ctrl+Shift+O"),
                ("Текст песни", "Ctrl+L"),
                ("Оформление приложения", "Ctrl+Shift+,"),
                ("Назад и вперёд", "Alt+← / Alt+→"),
                ("Закрыть панель или свернуть плеер", "Esc"),
            ] {
                let keys = commands::command_label(keys);
                let width = ui
                    .painter()
                    .layout_no_wrap(keys.clone(), font("medium", 13.), c.text)
                    .size()
                    .x
                    + 25.;
                let r = setting(ui, name, "", width).shrink2(vec2(0., 3.));
                ui.painter().rect(
                    r,
                    9,
                    c.control,
                    Stroke::new(1_f32, c.line),
                    StrokeKind::Inside,
                );
                medium(
                    ui,
                    r.left_center() + vec2(12., 0.),
                    &keys,
                    13.,
                    c.text,
                    width - 20.,
                );
            }
        });
        group(ui, "Служебные сведения", |ui| {
            setting(ui, "Декодер", "MORA Decode · Symphonia (Rust)", 0.);
            let active = usize::from(self.scan.busy());
            let details = format!(
                "Анализатор {} · планировщик {}. В работе {active} · в очереди {}",
                library::ANALYZER,
                mora_audio::plan::VERSION,
                self.scan.remaining().saturating_sub(active)
            );
            setting(ui, "Анализ звука", &details, 0.);
            setting(
                ui,
                "Звук для переходов (PCM)",
                "Стерео · 44,1 кГц · 32 бита. Временные файлы удаляются автоматически после воспроизведения.",
                0.,
            );
            if action(
                ui,
                "Переходы AutoMix",
                "Посмотреть точки входа, выхода и результаты переходов.",
                "Диагностика",
                true,
            ) {
                self.open_settings(Section::Diagnostics);
            }
        });
    }
}

fn open_folder(dir: &std::path::Path) -> std::io::Result<()> {
    #[cfg(windows)]
    let executable = "explorer.exe";
    #[cfg(target_os = "macos")]
    let executable = "open";
    #[cfg(not(any(windows, target_os = "macos")))]
    let executable = "xdg-open";
    let mut child = std::process::Command::new(executable)
        .arg(std::path::absolute(dir)?)
        .spawn()?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

fn theme_swatches(ui: &mut Ui, current: &mut Mode) -> bool {
    let c = palette(ui.ctx());
    let modes = [
        (
            Mode::Dark,
            "Тёмная",
            "Классическая тёмная",
            0x0c0d0f,
            0x191b1f,
            0x4ade9a,
        ),
        (
            Mode::Amoled,
            "AMOLED Чёрная",
            "Чистый чёрный фон",
            0x000000,
            0x0d0d0d,
            0x4ade9a,
        ),
        (
            Mode::Dynamic,
            "Динамическая обложка",
            "Палитра текущего трека",
            0x0c1014,
            0x275675,
            0xf5c86e,
        ),
        (
            Mode::Light,
            "Светлая",
            "Дневной режим",
            0xf4f7f5,
            0xffffff,
            0x138452,
        ),
    ];
    let w = ui.available_width();
    let cols = if w >= 662. { 4 } else { 2 };
    let width = (w - 22.) / cols as f32 - 10.;
    let height = if width >= 205. { 110. } else { 143. };
    let area = row(ui, w, 18. + (height + 10.) * (modes.len() / cols) as f32);
    let mut changed = false;
    for (i, (mode, name, desc, bg, surface, accent)) in modes.into_iter().enumerate() {
        let p = area.min
            + vec2(
                16. + (i % cols) as f32 * (width + 10.),
                14. + (i / cols) as f32 * (height + 10.),
            );
        let r = rect(p, width, height);
        let resp = hit(ui, r, ("theme", i), name);
        let hover = motion::hover(&resp);
        let press = motion::press(&resp);
        let selected = motion::toggle(ui.ctx(), resp.id.with("active"), *current == mode, 0.16);
        let r = r.translate(vec2(0., press - hover));
        let fill = blend(c.control, blend(c.card, c.accent, 0.14), selected);
        let border = blend(
            blend(c.control, c.muted, 0.2 + hover * 0.3),
            c.accent,
            selected,
        );
        ui.painter()
            .rect(r, 14, fill, Stroke::new(1_f32, border), StrokeKind::Inside);
        let p = r.min + vec2(11., 11.);
        let preview = rect(p, width - 22., 36.);
        ui.painter().rect(
            preview,
            9,
            rgb(bg),
            Stroke::new(1_f32, Color32::from_rgba_unmultiplied(128, 128, 128, 64)),
            StrokeKind::Inside,
        );
        ui.painter()
            .circle_filled(preview.left_center() + vec2(17., 0.), 7., rgb(surface));
        ui.painter()
            .circle_filled(preview.left_center() + vec2(37., 0.), 7., rgb(accent));
        let title = wrapped(
            ui,
            name,
            font("bold", 13.),
            c.primary,
            preview.width(),
            17.5,
        );
        let desc = wrapped(
            ui,
            desc,
            FontId::proportional(12.),
            c.muted,
            preview.width(),
            16.,
        );
        let offset = title.size().y + 52.;
        ui.painter().galley(p + vec2(0., 44.), title, c.primary);
        ui.painter().galley(p + vec2(0., offset), desc, c.muted);
        if resp.clicked() && *current != mode {
            *current = mode;
            changed = true;
        }
    }
    changed
}
