use super::*;
use std::path::PathBuf;

mod quality;

impl Mora {
    pub(super) fn playback_options(&mut self, ui: &mut Ui) -> bool {
        let mut changed = false;
        group(ui, crate::i18n::tr("Воспроизведение", "Playback"), |ui| {
            changed |= self.quality_options(ui);
            changed |= toggle(
                ui,
                crate::i18n::tr(
                    "Продолжать радио после конца очереди",
                    "Continue radio after queue ends",
                ),
                crate::i18n::tr(
                    "Когда альбом или плейлист доиграл, дальше без паузы звучит похожая музыка по мотивам последних дослушанных треков. Не включается при повторе.",
                    "When an album or playlist finishes, similar music based on your recently completed tracks plays seamlessly. Disabled when repeat is on.",
                ),
                &mut self.wave_settings.continue_radio,
                true,
            );
            changed |= toggle(
                ui,
                crate::i18n::tr("Локальные треки при слабой сети", "Local tracks on a weak connection"),
                crate::i18n::tr(
                    "Если интернет медленный или пропал, радио временно переключится на музыку с устройства.",
                    "If the connection slows down or drops, radio temporarily switches to music on this device.",
                ),
                &mut self.shell.offline_fallback,
                true,
            );
            let target = &mut self.player.mix["loudnessTarget"];
            let current = target.as_f64().unwrap_or_default().round() as i32;
            let custom = format!(
                "{} ({current} LUFS)",
                crate::i18n::tr("Свой уровень", "Custom")
            );
            let mut options = vec![
                (0, crate::i18n::tr("Выключено", "Off")),
                (-14, crate::i18n::tr("Громче (−14 LUFS)", "Louder (−14 LUFS)")),
                (
                    -16,
                    crate::i18n::tr(
                        "Обычно (−16 LUFS) · рекомендуется",
                        "Normal (−16 LUFS) · recommended",
                    ),
                ),
                (
                    -18,
                    crate::i18n::tr(
                        "Тише, больше запаса (−18 LUFS)",
                        "Quieter, more headroom (−18 LUFS)",
                    ),
                ),
            ];
            if !options.iter().any(|(v, _)| *v == current) {
                options.push((current, &custom));
            }
            if let Some(new) = choice(
                ui,
                crate::i18n::tr("Выравнивание громкости", "Loudness normalization"),
                crate::i18n::tr(
                    "Треки звучат одинаково громко, без перегрузки.",
                    "Keeps tracks at a consistent volume without clipping.",
                ),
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
        group(ui, crate::i18n::tr("Оформление", "Appearance"), |ui| {
            changed |= theme_swatches(ui, &mut self.shell.mode);
            if action(
                ui,
                crate::i18n::tr("Своё оформление", "Custom appearance"),
                crate::i18n::tr(
                    "Шрифты, скругления, блоки главной, Моей волны и плеера, боковое меню, свой CSS или JSON.",
                    "Fonts, corner radii, Home/Wave/Player blocks, sidebar, custom CSS or JSON.",
                ),
                crate::i18n::tr("Настроить", "Customize"),
                true,
            ) {
                self.open_appearance();
            }
            if let Some(new) = choice(
                ui,
                crate::i18n::tr("Язык интерфейса", "Interface language"),
                crate::i18n::tr(
                    "По умолчанию используется язык операционной системы.",
                    "Uses your operating system language by default.",
                ),
                self.shell.language,
                &[
                    (
                        crate::i18n::Lang::Auto,
                        crate::i18n::tr("Как в системе", "System default"),
                    ),
                    (crate::i18n::Lang::Ru, crate::i18n::tr("Русский", "Russian")),
                    (crate::i18n::Lang::En, "English"),
                ],
                true,
            ) {
                self.shell.language = new;
                crate::i18n::set_lang(new);
                changed = true;
            }
            if let Some(reduced) = choice(
                ui,
                crate::i18n::tr("Анимации", "Animations"),
                crate::i18n::tr(
                    "«Минимум движения» заменяет визуализации статичным оформлением.",
                    "Reduced motion replaces animations with a static layout.",
                ),
                self.shell.reduced_motion,
                &[
                    (false, crate::i18n::tr("Полные анимации", "Full animations")),
                    (true, crate::i18n::tr("Минимум движения", "Reduced motion")),
                ],
                true,
            ) {
                self.shell.reduced_motion = reduced;
                changed = true;
            }
        });
        group(ui, crate::i18n::tr("Списки треков", "Track lists"), |ui| {
            changed |= toggle(
                ui,
                crate::i18n::tr("Компактные строки", "Compact rows"),
                "",
                &mut self.shell.compact_rows,
                true,
            );
            changed |= toggle(
                ui,
                crate::i18n::tr("Обложки в списках", "Track artwork"),
                "",
                &mut self.shell.track_artwork,
                true,
            );
            changed |= toggle(
                ui,
                crate::i18n::tr("Длительность треков", "Track duration"),
                "",
                &mut self.shell.track_duration,
                true,
            );
        });
        changed
    }

    pub(super) fn library_options(&mut self, ui: &mut Ui) -> bool {
        let mut changed = false;
        group(ui, crate::i18n::tr("Офлайн", "Offline"), |ui| {
            let count = self
                .tracks
                .iter()
                .filter(|t| t.collected() && t.available && t.local_path().is_some())
                .count();
            if action(
                ui,
                crate::i18n::tr("На устройстве", "On device"),
                &format!(
                    "{} {}",
                    home::count_text(count),
                    crate::i18n::tr(
                        "из медиатеки доступны без сети.",
                        "from your library available offline."
                    ),
                ),
                crate::i18n::tr("Открыть", "Open"),
                true,
            ) {
                self.lists.downloads_only = false;
                self.select_list(lists::View::Offline);
            }
            if action(
                ui,
                crate::i18n::tr("Добавить музыку", "Add music"),
                crate::i18n::tr(
                    "Выберите файлы или перетащите папку в окно MORA.",
                    "Choose files or drag a folder into the MORA window.",
                ),
                crate::i18n::tr("Импорт", "Import"),
                true,
            ) {
                self.navigate(Page::Import);
            }
        });
        changed |= self.shell.prefs.folders.show(ui, &self.tracks);
        group(ui, crate::i18n::tr("Медиатека", "Library"), |ui| {
            self.verify_files(ui);
            changed |= toggle(
                ui,
                crate::i18n::tr("Фоновый анализ только в простое", "Background analysis only when idle"),
                crate::i18n::tr(
                    "Запускать после двух минут простоя. Текущий и следующий треки готовятся сразу.",
                    "Runs after two minutes of idle time. Current and next tracks are prepared immediately.",
                ),
                &mut self.scan.power.only_idle,
                true,
            );
            let count = self
                .tracks
                .iter()
                .filter(|t| audio::Scan::eligible(t) && t.features.is_none())
                .count();
            let caption = if count == 0 {
                crate::i18n::tr(
                    "Все доступные файлы проанализированы",
                    "All available files analyzed",
                )
                .to_owned()
            } else {
                format!(
                    "{} · {}",
                    crate::i18n::tr("Осталось проанализировать", "Remaining to analyze"),
                    home::count_text(count)
                )
            };
            if action(
                ui,
                crate::i18n::tr("Анализ звука", "Audio analysis"),
                &caption,
                crate::i18n::tr("Доанализировать", "Analyze remaining"),
                count > 0,
            ) {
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
                        (0, _) => crate::i18n::tr(
                            "Локальных файлов в медиатеке нет",
                            "No local files in library",
                        )
                        .into(),
                        (_, true) => format!(
                            "{} · {total}",
                            crate::i18n::tr("Все файлы на месте", "All files found")
                        ),
                        _ => format!(
                            "{} {} / {total}",
                            crate::i18n::tr("Не удалось найти", "Missing"),
                            missing.len()
                        ),
                    };
                    s.missing = missing;
                    s.checking = None;
                }
                Err(mpsc::TryRecvError::Disconnected) => {
                    s.verify = crate::i18n::tr("Проверка прервана", "Check interrupted").into();
                    s.checking = None;
                }
                Err(mpsc::TryRecvError::Empty) => {}
            }
        }
        let desc = if s.verify.is_empty() {
            crate::i18n::tr(
                "Найти треки, файлы которых перемещены или удалены.",
                "Find tracks whose files were moved or deleted.",
            )
        } else {
            &s.verify
        };
        if action(
            ui,
            crate::i18n::tr("Проверить файлы", "Verify files"),
            desc,
            crate::i18n::tr("Проверить", "Verify"),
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
            s.verify = crate::i18n::tr("Проверяем файлы…", "Verifying files…").into();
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
                crate::i18n::tr("Не найдены", "Missing files"),
                &s.missing[0].to_string_lossy(),
                crate::i18n::tr("Скопировать список", "Copy list"),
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
        group(ui, crate::i18n::tr("Приложение", "Application"), |ui| {
            let mut active = self.shell.prefs.media_keys && self.transport.is_some();
            let hint = if self.transport.is_some() {
                crate::i18n::tr(
                    "Управление воспроизведением (Play/Pause, Next, Prev), когда окно MORA свёрнуто.",
                    "Control playback (Play/Pause, Next, Prev) when MORA is minimized.",
                )
            } else {
                crate::i18n::tr(
                    "Системный плеер недоступен на этом устройстве.",
                    "System media controls are unavailable on this device.",
                )
            };
            if toggle(
                ui,
                crate::i18n::tr("Глобальные горячие клавиши", "Global media keys"),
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
                    crate::i18n::tr("Сворачивать в трей при закрытии", "Minimize to tray on close"),
                    crate::i18n::tr(
                        "Музыка продолжит играть. Чтобы закрыть приложение, выберите «Выйти из MORA» в меню значка.",
                        "Music keeps playing. To quit the app, choose \"Quit MORA\" from the tray menu.",
                    ),
                    &mut self.close_to_tray,
                    self.tray.is_some(),
                );
            }
            if action(
                ui,
                crate::i18n::tr("Звук и эквалайзер", "Sound & equalizer"),
                crate::i18n::tr(
                    "Режимы прослушивания, скорость, высота тона и баланс каналов.",
                    "Listening modes, speed, pitch, and channel balance.",
                ),
                crate::i18n::tr("Настроить", "Configure"),
                true,
            ) {
                self.toggle_sound();
            }
            if let Some(dir) = &self.store.dir {
                let path = dir.to_string_lossy();
                if action(
                    ui,
                    crate::i18n::tr("Папка медиатеки", "Library folder"),
                    &path,
                    crate::i18n::tr("Открыть папку", "Open folder"),
                    true,
                ) && let Err(error) = open_folder(dir)
                {
                    self.player.error = error.to_string();
                }
            }
            if action(
                ui,
                crate::i18n::tr("Добавить папку", "Add folder"),
                crate::i18n::tr(
                    "MORA прочитает теги и обложки из файлов во вложенных папках.",
                    "MORA will read tags and artwork from files in subfolders.",
                ),
                crate::i18n::tr("Выбрать папку…", "Choose folder…"),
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
            let title = crate::i18n::tr("Версия", "Version");
            #[cfg(windows)]
            if crate::update::Updates::installed() {
                let status = self.updates.status_text();
                if action(
                    ui,
                    title,
                    &format!("{version} · {status}"),
                    self.updates.action_label(),
                    !self.updates.is_busy(),
                ) && self.updates.trigger_action(ui.ctx())
                {
                    self.tray = None;
                }
                if let Some(frac) = self.updates.progress_fraction() {
                    let c = palette(ui.ctx());
                    let rail = row(ui, ui.available_width(), 4.);
                    ui.painter().rect_filled(rail, 2, c.control);
                    let mut fill = rail;
                    fill.max.x = fill.min.x + rail.width() * frac.clamp(0., 1.);
                    ui.painter().rect_filled(fill, 2, c.accent);
                    ui.add_space(6.);
                }
                if toggle(
                    ui,
                    crate::i18n::tr("Автоматическое обновление", "Automatic updates"),
                    crate::i18n::tr(
                        "Автоматически проверять и загружать новые версии в фоне.",
                        "Automatically check for and download new versions in the background.",
                    ),
                    &mut self.auto_update,
                    true,
                ) {
                    self.updates.auto_update = self.auto_update;
                    changed = true;
                }
                return;
            }
            setting(ui, title, &version, 0.);
        });
        group(ui, crate::i18n::tr("Знакомство с MORA", "Getting started"), |ui| {
            if action(
                ui,
                crate::i18n::tr("Обучение", "Tutorial"),
                crate::i18n::tr(
                    "Подключение источника, AutoMix и первые лайки.",
                    "Connecting a source, AutoMix, and your first likes.",
                ),
                crate::i18n::tr("Открыть обучение", "Open tutorial"),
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
        group(ui, crate::i18n::tr("Другие сочетания", "Other shortcuts"), |ui| {
            for (name, keys) in [
                (crate::i18n::tr("Быстрые команды и поиск", "Quick commands & search"), "Ctrl+K"),
                (crate::i18n::tr("Поиск в текущем разделе", "Search in current section"), "Ctrl+F"),
                (crate::i18n::tr("Открыть файлы", "Open files"), "Ctrl+O"),
                (crate::i18n::tr("Добавить папку", "Add folder"), "Ctrl+Shift+O"),
                (crate::i18n::tr("Текст песни", "Lyrics"), "Ctrl+L"),
                (crate::i18n::tr("Оформление приложения", "App appearance"), "Ctrl+Shift+,"),
                (crate::i18n::tr("Назад и вперёд", "Back & forward"), "Alt+← / Alt+→"),
                (crate::i18n::tr("Закрыть панель или свернуть плеер", "Close panel or minimize player"), "Esc"),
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
        group(ui, crate::i18n::tr("Служебные сведения", "System info"), |ui| {
            setting(ui, crate::i18n::tr("Декодер", "Decoder"), "MORA Decode · Symphonia (Rust)", 0.);
            let active = usize::from(self.scan.busy());
            let details = format!(
                "{} {} · {} {}. {} {active} · {} {}",
                crate::i18n::tr("Анализатор", "Analyzer"),
                library::ANALYZER,
                crate::i18n::tr("планировщик", "planner"),
                mora_audio::plan::VERSION,
                crate::i18n::tr("В работе", "Active"),
                crate::i18n::tr("в очереди", "queued"),
                self.scan.remaining().saturating_sub(active)
            );
            setting(ui, crate::i18n::tr("Анализ звука", "Audio analysis"), &details, 0.);
            setting(
                ui,
                crate::i18n::tr("Звук для переходов (PCM)", "Transition audio (PCM)"),
                crate::i18n::tr(
                    "Стерео · 44,1 кГц · 32 бита. Временные файлы удаляются автоматически после воспроизведения.",
                    "Stereo · 44.1 kHz · 32-bit. Temporary files are removed automatically after playback.",
                ),
                0.,
            );
            if action(
                ui,
                crate::i18n::tr("Переходы AutoMix", "AutoMix transitions"),
                crate::i18n::tr(
                    "Посмотреть точки входа, выхода и результаты переходов.",
                    "Inspect entry/exit points and transition results.",
                ),
                crate::i18n::tr("Диагностика", "Diagnostics"),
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
            crate::i18n::tr("Тёмная", "Dark"),
            crate::i18n::tr("Классическая тёмная", "Classic dark"),
            0x0c0d0f,
            0x191b1f,
            0x4ade9a,
        ),
        (
            Mode::Amoled,
            crate::i18n::tr("AMOLED Чёрная", "AMOLED Black"),
            crate::i18n::tr("Чистый чёрный фон", "Pure black background"),
            0x000000,
            0x0d0d0d,
            0x4ade9a,
        ),
        (
            Mode::Dynamic,
            crate::i18n::tr("Динамическая обложка", "Dynamic cover"),
            crate::i18n::tr("Палитра текущего трека", "Current track palette"),
            0x0c1014,
            0x275675,
            0xf5c86e,
        ),
        (
            Mode::Light,
            crate::i18n::tr("Светлая", "Light"),
            crate::i18n::tr("Дневной режим", "Daytime mode"),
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
