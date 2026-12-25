use super::*;

impl Mora {
    pub(super) fn wave_tuning(&mut self, ui: &mut Ui, r: Rect) {
        let colors = palette(ui.ctx());
        let w = r.width();
        let narrow = w < 334.;
        let top = r.min + vec2(0., if narrow { 21. } else { 10. });
        glyph(
            ui,
            top + vec2(10., 0.),
            icon::SLIDERS_HORIZONTAL,
            if narrow { 14. } else { 19. },
            colors.text,
        );
        let title = if narrow {
            "Настроить\nзвучание"
        } else {
            "Настроить звучание"
        };
        let detail = if narrow {
            "Для следующих\nтреков"
        } else {
            "Для следующих треков"
        };
        ui.painter().text(
            top + vec2(if narrow { 22. } else { 26. }, 0.),
            Align2::LEFT_CENTER,
            title,
            font("bold", 16.),
            colors.primary,
        );
        ui.painter().text(
            pos2(r.right(), top.y),
            Align2::RIGHT_CENTER,
            detail,
            FontId::proportional(12.),
            colors.text,
        );
        let p = r.min + vec2(0., if narrow { 17. } else { -4. });
        let mut changed = false;
        if self.choice.channel == Channel::Yandex {
            let frame = rect(p + vec2(0., 42.), w, r.bottom() - p.y - 42.);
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
                medium(ui, p + vec2(0., y), name, 13., colors.text, w);
            }
            changed |= tune_segment(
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
                colors.text,
                w,
            );
            changed |= tune_segment(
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
                    Diversity::Familiar => "Ближе к тому, что уже нравится",
                    Diversity::Balanced => "Знакомые треки и новые находки",
                    Diversity::Discover => "Больше музыки, которую вы ещё не слышали",
                },
                12.,
                colors.text,
                w,
            );
            let area = rect(p + vec2(0., 295.), w, 43.);
            let mut mix = s.mode == Mode::Mix;
            ui.painter().rect(
                area,
                9,
                colors.tint(12).lerp_to_gamma(
                    colors.accent.gamma_multiply(0.12),
                    motion::toggle(ui.ctx(), ui.id().with("mix-tint"), mix, 0.18),
                ),
                Stroke::new(1_f32, colors.line),
                StrokeKind::Inside,
            );
            glyph(
                ui,
                area.left_center() + vec2(21., 0.),
                icon::LIGHTNING,
                17.,
                if mix { colors.soft } else { colors.text },
            );
            medium(
                ui,
                area.left_center() + vec2(39., 0.),
                "Для микса",
                12.,
                if mix { colors.primary } else { colors.text },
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
                    "Больше совместимых по ритму треков"
                } else {
                    "Подбор прежде всего по вашему вкусу"
                },
                12.,
                colors.text,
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
}

fn tune_segment<T: Copy + PartialEq>(
    ui: &Ui,
    r: Rect,
    key: &str,
    value: &mut T,
    options: &[(T, &str); 3],
) -> bool {
    let c = palette(ui.ctx());
    ui.painter().rect(
        r,
        9,
        blend(c.card, c.panel, 0.72),
        Stroke::new(1_f32, c.line),
        StrokeKind::Inside,
    );
    let r = r.shrink(4.);
    let stride = (r.width() + 3.) / 3.;
    let selected = options
        .iter()
        .position(|(item, _)| item == value)
        .unwrap_or_default();
    let x = motion::slide(ui.ctx(), ui.id().with(key), selected as f32, 0.18);
    ui.painter().rect(
        rect(r.min + vec2(x * stride, 0.), stride - 3., 38.),
        6,
        blend(c.control, c.hover, 0.48),
        Stroke::new(1_f32, c.line),
        StrokeKind::Inside,
    );
    let mut changed = false;
    for (i, &(item, name)) in options.iter().enumerate() {
        let cell = rect(r.min + vec2(i as f32 * stride, 0.), stride - 3., 38.);
        let resp = hit(ui, cell, (key, i), "");
        let hover = motion::hover(&resp);
        ui.painter()
            .rect_filled(cell, 6, c.tint(11).gamma_multiply(hover));
        let color = blend(
            c.text,
            c.primary,
            hover.max(motion::toggle(
                ui.ctx(),
                resp.id.with("focus"),
                selected == i,
                0.18,
            )),
        );
        let name = if name == "В моём ритме" && cell.width() < 94. {
            "В моём\nритме"
        } else {
            name
        };
        ui.painter().text(
            cell.center(),
            Align2::CENTER_CENTER,
            name,
            FontId::proportional(if cell.width() < 76. { 10. } else { 12. }),
            color,
        );
        if resp.clicked() && *value != item {
            *value = item;
            changed = true;
        }
    }
    changed
}
