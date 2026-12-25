use super::*;
use crate::{
    radio::Channel,
    wave::{Diversity, Mode, Mood},
};

fn source_title(source: Channel) -> &'static str {
    match source {
        Channel::Own => "Моя коллекция",
        Channel::Yandex => "Яндекс Музыка",
        _ => source.name(),
    }
}

impl Mora {
    fn active_channel(&self) -> Option<Channel> {
        self.player
            .radio
            .as_ref()
            .filter(|r| !r.starting())
            .map(|r| r.choice.channel)
    }

    pub(super) fn wave_page(&mut self, ui: &mut Ui) {
        if self.shell.wave_autostart && self.pending.is_none() {
            self.shell.wave_autostart = false;
            if !self.results.is_empty() {
                self.start_wave(0);
            }
        }
        let w = ui.available_width();
        let top = row(ui, w, 76.);
        display(
            ui,
            top.min + vec2(0., 33.),
            "Моя волна",
            (w * 0.072).clamp(29., 49.),
            WHITE,
            w - 105.,
        );
        let link = rect(top.right_top() - vec2(92., -16.), 92., 34.);
        let response = hit(ui, link, "wave-library", "Медиатека");
        medium(
            ui,
            link.left_center(),
            "Медиатека",
            13.,
            if response.hovered() { WHITE } else { TEXT },
            76.,
        );
        glyph(
            ui,
            link.right_center() - vec2(7., 0.),
            icon::ARROW_UP_RIGHT,
            14.,
            TEXT,
        );
        if response.clicked() {
            self.navigate(Page::Library);
            return;
        }

        let stacked = w < 795.;
        let left_w = if stacked {
            w
        } else {
            ((w - 16.) * 0.4185).round().clamp(342., 500.)
        };
        let spotify = self.player.spotify.is_some() || self.choice.channel == Channel::Spotify;
        let left_h = if spotify { 725. } else { 681. };
        let count = if self.active_channel().is_some() {
            self.player
                .queue
                .len()
                .saturating_sub(self.player.index + 1)
        } else {
            self.results.len()
        };
        let preview_h = count.clamp(1, 5) as f32 * 57.;
        let right_h = 435. + preview_h + if self.shell.wave_details { 96. } else { 0. };
        let main = row(
            ui,
            w,
            if stacked {
                left_h + right_h + 16.
            } else {
                left_h.max(right_h)
            },
        );
        let left = rect(main.min, left_w, left_h);
        let right = if stacked {
            rect(left.left_bottom() + vec2(0., 16.), w, right_h)
        } else {
            rect(left.right_top() + vec2(16., 0.), w - left_w - 16., right_h)
        };
        surface_card(ui, left);
        surface_card(ui, right);
        self.wave_source(ui, left, spotify);
        if self.page != Page::Online(Catalog::Wave) {
            return;
        }
        self.on_air(ui, right, count);
        if !self.status.is_empty() {
            ui.label(&self.status);
        }
        ui.horizontal_wrapped(|ui|{
            self.mix_menu(ui);
            let mut changed=false;
            ui.menu_button("Радио",|ui|{
                changed|=ui.checkbox(&mut self.wave_settings.continue_radio,"Радио после очереди")
                    .on_hover_text("Искать похожую музыку по названию и исполнителю дослушанных треков. Если сеть недоступна, продолжит локальная волна.").changed();
            });
            if changed {self.save_settings();}
            if self.pending.is_none() && self.active_channel()!=Some(self.choice.channel) && ui.button("Обновить подборку").clicked(){self.preview();}
        });
    }

    fn wave_source(&mut self, ui: &mut Ui, r: Rect, spotify: bool) {
        let pad = if r.width() > 380. { 26. } else { 18. };
        let p = r.min + vec2(pad, 36.);
        let w = r.width() - 2. * pad;
        bold(ui, p, "Источник", 16., WHITE, w);
        let mut selected = None;
        for (i, (ch, ico, connected)) in [
            (Channel::Own, icon::MUSIC_NOTES, true),
            (Channel::Online, icon::WAVEFORM, true),
            (
                Channel::Yandex,
                icon::RADIO,
                self.store.accounts.yandex.is_some(),
            ),
            (
                Channel::Spotify,
                icon::SPOTIFY_LOGO,
                self.player.spotify.is_some(),
            ),
        ]
        .into_iter()
        .take(if spotify { 4 } else { 3 })
        .enumerate()
        {
            let area = rect(p + vec2(0., 24. + i as f32 * 44.), w, 40.);
            let active = self.choice.channel == ch;
            let name = source_title(ch);
            let resp = hit(
                ui,
                area,
                ("source", name),
                if connected {
                    ""
                } else {
                    "Подключить аккаунт"
                },
            );
            if active || resp.hovered() {
                ui.painter().rect(
                    area,
                    9,
                    if active {
                        Color32::from_rgb(32, 54, 49)
                    } else {
                        wash(10)
                    },
                    Stroke::new(
                        1_f32,
                        if active {
                            MINT.gamma_multiply(0.52)
                        } else {
                            LINE
                        },
                    ),
                    StrokeKind::Inside,
                );
            }
            let fg = if !connected {
                MUTED
            } else if active {
                WHITE
            } else {
                TEXT
            };
            if connected {
                glyph(ui, area.left_center() + vec2(18., 0.), ico, 15., fg);
                medium(
                    ui,
                    area.left_center() + vec2(35., 0.),
                    name,
                    13.,
                    fg,
                    w - 48.,
                );
            } else {
                label(
                    ui,
                    area.left_center() + vec2(11., 0.),
                    &format!("{name}   ↗"),
                    13.,
                    fg,
                    w - 22.,
                );
            }
            if resp.clicked() {
                if !connected {
                    self.navigate(if ch == Channel::Spotify {
                        Page::Spotify
                    } else {
                        Page::Online(Catalog::Yandex)
                    });
                    return;
                }
                if !active {
                    selected = Some(ch);
                }
            }
        }
        if let Some(ch) = selected {
            self.choice = radio::Choice {
                channel: ch,
                ..Default::default()
            };
            self.save_settings();
            self.shell.wave_autostart = false;
            self.preview();
        }
        let y = if spotify { 246. } else { 202. };
        let start = rect(
            r.min + vec2(pad, y),
            if self.active_channel() == Some(self.choice.channel) {
                101.
            } else {
                130.
            },
            43.,
        );
        let active = self.active_channel() == Some(self.choice.channel);
        let playing = active && !self.player.paused;
        let available = active || !self.results.is_empty();
        let label = if playing {
            "Пауза"
        } else if active {
            "Играть"
        } else {
            "Запустить"
        };
        if solid_button(
            ui,
            start,
            "play-wave",
            if playing { icon::PAUSE } else { icon::PLAY },
            label,
            true,
            available,
        ) {
            if active {
                self.player.toggle()
            } else {
                self.start_wave(0);
            }
        }
        if active
            && solid_button(
                ui,
                rect(start.right_top() + vec2(8., 0.), 43., 43.),
                "next-wave",
                icon::SKIP_FORWARD,
                "",
                false,
                true,
            )
        {
            self.player.step(1);
        }
        if self.pending.is_some() && !active {
            medium(
                ui,
                start.right_center() + vec2(12., 0.),
                "Подбираем треки…",
                12.,
                TEXT,
                w - start.width() - 14.,
            );
        }
        let div = start.bottom() + 25.;
        ui.painter()
            .hline(r.x_range(), div, Stroke::new(1_f32, LINE));
        self.wave_tuning(ui, rect(pos2(p.x, div + 22.), w, r.bottom() - div - 32.));
    }

    fn wave_tuning(&mut self, ui: &mut Ui, r: Rect) {
        let w = r.width();
        let p = r.min;
        glyph(ui, p + vec2(10., 14.), icon::SLIDERS_HORIZONTAL, 18., TEXT);
        bold(
            ui,
            p + vec2(26., 14.),
            "Настроить звучание",
            16.,
            WHITE,
            w - 28.,
        );
        if w > 357. {
            ui.painter().text(
                r.right_top() + vec2(0., 14.),
                Align2::RIGHT_CENTER,
                "Для следующих треков",
                FontId::proportional(12.),
                TEXT,
            );
        }
        let mut changed = false;
        if self.choice.channel == Channel::Yandex {
            let frame = rect(p + vec2(0., 42.), w, r.height() - 42.);
            ui.scope_builder(UiBuilder::new().max_rect(frame), |ui| {
                ScrollArea::vertical().id_salt("wave-ya").show(ui, |ui| {
                    if self.tuning.loading() {
                        ui.label("Получаем настройки…");
                    } else if let Some(error) = &self.tuning.error {
                        ui.label(error);
                        if ui.button("Повторить").clicked() {
                            self.tuning.fetch(&self.store.accounts);
                        }
                    } else if self.tuning.groups.is_empty() {
                        ui.label("Яндекс не вернул настройки");
                    }
                    let seeds = &mut self.wave_settings.yandex_seeds;
                    let mut refresh = false;
                    for group in &self.tuning.groups {
                        ui.menu_button(&group.name, |ui| {
                            let mut selected = group
                                .choices
                                .iter()
                                .find(|(k, _)| seeds.contains(k))
                                .map_or("", |(k, _)| k.as_str());
                            let mut clicked =
                                ui.radio_value(&mut selected, "", "По умолчанию").changed();
                            for (seed, label) in &group.choices {
                                clicked |= ui
                                    .radio_value(&mut selected, seed.as_str(), label)
                                    .changed();
                            }
                            if clicked {
                                group.select(seeds, selected);
                                refresh = true;
                            }
                        });
                    }
                    if refresh {
                        self.change_yandex_filter();
                        changed = true;
                    }
                });
            });
        } else {
            let s = &mut self.wave_settings;
            for (name, y) in [
                ("Энергия", 48.),
                ("Характер", 162.),
                ("Подбор для сведения", 276.),
            ] {
                bold(ui, p + vec2(0., y), name, 13., TEXT, w);
            }
            changed |= segments(
                ui,
                rect(p + vec2(0., 66.), w, 46.),
                "mood",
                &mut s.mood,
                &[
                    (Mood::Calm, "Спокойнее"),
                    (Mood::Normal, "В моём ритме"),
                    (Mood::Energetic, "Бодрее"),
                ],
            );
            label(
                ui,
                p + vec2(0., 128.),
                match s.mood {
                    Mood::Calm => "Выдохнуть и замедлиться",
                    Mood::Normal => "Знакомый ритм вашего дня",
                    Mood::Energetic => "Добавить движения",
                },
                12.,
                TEXT,
                w,
            );
            changed |= segments(
                ui,
                rect(p + vec2(0., 180.), w, 46.),
                "diversity",
                &mut s.diversity,
                &[
                    (Diversity::Familiar, "Любимое"),
                    (Diversity::Balanced, "Вперемешку"),
                    (Diversity::Discover, "Открытия"),
                ],
            );
            label(
                ui,
                p + vec2(0., 242.),
                match s.diversity {
                    Diversity::Familiar => "Больше знакомой музыки",
                    Diversity::Balanced => "Знакомые треки и новые находки",
                    Diversity::Discover => "Больше новых треков",
                },
                12.,
                TEXT,
                w,
            );
            let area = rect(p + vec2(0., 295.), w, 43.);
            let mut mix = s.mode == Mode::Mix;
            ui.painter().rect(
                area,
                9,
                wash(12),
                Stroke::new(1_f32, LINE),
                StrokeKind::Inside,
            );
            glyph(
                ui,
                area.left_center() + vec2(21., 0.),
                icon::LIGHTNING,
                17.,
                if mix { SOFT } else { TEXT },
            );
            medium(
                ui,
                area.left_center() + vec2(39., 0.),
                "Для микса",
                12.,
                if mix { WHITE } else { TEXT },
                w - 90.,
            );
            if switch(ui, area, "mix-wave", &mut mix) {
                s.mode = if mix { Mode::Mix } else { Mode::Normal };
                changed = true;
            }
            label(
                ui,
                p + vec2(0., 354.),
                if mix {
                    "Близкие темп и тональность получают приоритет"
                } else {
                    "Подбор прежде всего по вашему вкусу"
                },
                12.,
                TEXT,
                w,
            );
        }
        if changed {
            self.shell.home_stamp = None;
            self.save_settings();
            if self.active_channel() != Some(self.choice.channel) {
                self.preview();
            }
        }
    }

    fn on_air(&mut self, ui: &mut Ui, r: Rect, count: usize) {
        let p = r.min + vec2(26., 36.);
        let w = r.width() - 52.;
        bold(ui, p, "В эфире", 16., WHITE, w);
        let source = self.active_channel();
        let current = source.and(self.player.current());
        let streaming = current.is_some() && !self.player.paused;
        let status = if streaming {
            "Играет"
        } else if current.is_some() {
            "Пауза"
        } else {
            "Ожидание"
        };
        let fg = if streaming { SOFT } else { MUTED };
        ui.painter().text(
            p + vec2(w, 0.),
            Align2::RIGHT_CENTER,
            status,
            FontId::proportional(12.5),
            fg,
        );
        ui.painter().circle_filled(
            p + vec2(w - if current.is_some() { 51. } else { 73. }, 0.),
            3.,
            fg,
        );
        let side = 156_f32.min((w * 0.34).round());
        let info = p + vec2(side + 22., 0.);
        let text_w = w - side - 22.;
        if let Some(t) = current {
            let art = rect(p + vec2(0., 25.), side, side);
            self.cover(ui, t, art.min, side);
            bold(
                ui,
                info + vec2(0., 54.),
                &t.title,
                if text_w > 280. { 28. } else { 21. },
                WHITE,
                text_w,
            );
            label(ui, info + vec2(0., 86.), &t.artist, 13., TEXT, text_w);
            medium(
                ui,
                info + vec2(0., 114.),
                source_title(source.unwrap()),
                12.,
                TEXT,
                text_w,
            );
            let mut reaction = None;
            for (x, val, name, ico) in [
                (19., 1, "Нравится", icon::HEART),
                (61., -1, "Не нравится", icon::HEART_BREAK),
            ] {
                if icon_button(ui, info + vec2(x, 149.), name, ico, 21., t.reaction == val)
                    .clicked()
                {
                    reaction = Some(if t.reaction == val { 0 } else { val });
                }
            }
            if hit(ui, art, "wave-full", "Открыть плеер").clicked() {
                self.shell.full = true;
            }
            let duration = t.duration;
            let progress = p + vec2(0., 196.);
            let played = (self.player.pos / duration.max(0.1)).clamp(0., 1.);
            ui.painter().line_segment(
                [progress, progress + vec2(w, 0.)],
                Stroke::new(3_f32, wash(40)),
            );
            ui.painter().line_segment(
                [progress, progress + vec2(w * played, 0.)],
                Stroke::new(3_f32, MINT),
            );
            label(
                ui,
                progress + vec2(0., 16.),
                &time(self.player.pos),
                12.,
                TEXT,
                58.,
            );
            ui.painter().text(
                progress + vec2(w, 16.),
                Align2::RIGHT_CENTER,
                time(duration),
                FontId::proportional(12.),
                TEXT,
            );
            if let Some(plan) = self.player.local.as_ref().and_then(|s| s.next_plan()) {
                ui.painter()
                    .circle_filled(progress + vec2(3., 42.), 2.5, MINT);
                let seconds = plan["duration"].as_f64().unwrap_or_default();
                let text = if seconds < 0.1 {
                    format!("Следующий переход · {}", discord::style(plan))
                } else {
                    format!(
                        "Следующий переход · {} · {seconds:.1} с",
                        discord::style(plan)
                    )
                };
                label(ui, progress + vec2(11., 42.), &text, 12., TEXT, w - 15.);
            }
            if let Some(value) = reaction {
                self.react(t.clone(), value);
            }
        } else {
            if let Some(t) = self.results.first() {
                self.cover(ui, t, p + vec2(0., 25.), side);
            } else {
                glyph(ui, p + vec2(side * 0.5, 110.), icon::WAVEFORM, 45., SOFT);
            }
            bold(
                ui,
                info + vec2(0., 83.),
                source_title(self.choice.channel),
                20.,
                WHITE,
                text_w,
            );
            label(
                ui,
                info + vec2(0., 115.),
                "Выберите источник и запустите волну",
                12.,
                TEXT,
                text_w,
            );
        }

        let div = r.top() + 308.;
        ui.painter()
            .hline(r.x_range(), div, Stroke::new(1_f32, LINE));
        let p = pos2(p.x, div + 36.);
        bold(ui, p, "На подходе", 16., WHITE, w);
        ui.painter().text(
            p + vec2(w, 0.),
            Align2::RIGHT_CENTER,
            home::count_text(count),
            FontId::proportional(12.5),
            TEXT,
        );
        let active = source.is_some();
        let upcoming = if active {
            self.player
                .queue
                .get(self.player.index + 1..)
                .unwrap_or_default()
        } else {
            &self.results
        };
        let mut choose = None;
        for (i, t) in upcoming.iter().take(5).enumerate() {
            let row = rect(p + vec2(0., 23. + i as f32 * 57.), w, 57.);
            let resp = hit(ui, row, ("wave-next", i), &t.reason);
            if resp.hovered() {
                ui.painter().rect_filled(row, 9, wash(11));
            }
            label(
                ui,
                row.left_center() + vec2(5., 0.),
                &format!("{:02}", i + 1),
                11.,
                TEXT,
                24.,
            );
            self.cover(ui, t, row.min + vec2(31., 7.), 44.);
            let info = row.left_center() + vec2(84., -10.);
            bold(ui, info, &t.title, 13.5, WHITE, w - 108.);
            label(ui, info + vec2(0., 21.), &t.artist, 12., TEXT, w - 108.);
            if resp.hovered() {
                symbol(
                    ui,
                    row.right_center() - vec2(14., 0.),
                    icon::PLAY,
                    16.,
                    SOFT,
                    true,
                );
            }
            if resp.clicked() {
                choose = Some(i);
            }
        }
        if upcoming.is_empty() {
            label(
                ui,
                p + vec2(0., 52.),
                "Следующие треки появятся здесь",
                13.,
                TEXT,
                w,
            );
        }
        if let Some(i) = choose {
            if active {
                self.player.jump(self.player.index + 1 + i)
            } else {
                self.start_wave(i);
            }
        }
        let div = p.y + 48. + count.clamp(1, 5) as f32 * 57.;
        ui.painter()
            .hline(r.x_range(), div, Stroke::new(1_f32, LINE));
        let details = rect(pos2(p.x, div), w, 43.);
        let open = self.shell.wave_details;
        symbol(
            ui,
            details.left_center() + vec2(5., 0.),
            if open {
                icon::CARET_DOWN
            } else {
                icon::CARET_RIGHT
            },
            10.,
            MUTED,
            true,
        );
        label(
            ui,
            details.left_center() + vec2(16., 0.),
            "Как собирается подборка?",
            12.,
            TEXT,
            w - 22.,
        );
        if hit(ui, details, "wave-info", "").clicked() {
            self.shell.wave_details = !open;
        }
        if open {
            ui.scope_builder(UiBuilder::new().max_rect(rect(details.left_bottom(),w,94.)),|ui|{
                ui.label(match self.choice.channel{
                    Channel::Own=>"Волна учитывает лайки, историю и пропуски. Для микса MORA дополнительно сравнивает темп и тональность проанализированных записей.",
                    Channel::Yandex=>"Музыку рекомендует Яндекс. Настройки применяются к следующей подборке и сохраняют уже готовый переход.",
                    Channel::Online=>"MORA ищет похожую музыку в YouTube Music и SoundCloud и учитывает ваши оценки.",
                    Channel::Spotify=>"Подборка из доступного каталога, вашей библиотеки, недавних и часто прослушиваемых треков Spotify."
                });
            });
        }
    }
}
