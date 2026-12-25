use super::*;

impl Mora {
    pub(super) fn search_box(&mut self, ui: &mut Ui, r: Rect) {
        ui.painter().rect(
            r,
            23,
            wash(21),
            Stroke::new(1_f32, LINE),
            StrokeKind::Inside,
        );
        glyph(
            ui,
            r.left_center() + vec2(23., 0.),
            icon::MAGNIFYING_GLASS,
            17.,
            TEXT,
        );
        let mut field = r.shrink2(vec2(0., 10.));
        field.min.x += 42.;
        field.max.x -= 32.;
        let response = ui.new_child(UiBuilder::new().max_rect(r)).put(
            field,
            TextEdit::singleline(&mut self.filter)
                .id_salt("library-search")
                .frame(false)
                .desired_width(field.width())
                .hint_text("Название, исполнитель, альбом, жанр")
                .font(FontId::proportional(14.)),
        );
        if self.shell.focus_search {
            response.request_focus();
            self.shell.focus_search = false;
        }
        if !self.filter.is_empty()
            && icon_button(
                ui,
                r.right_center() - vec2(18., 0.),
                "Очистить фильтр",
                icon::X,
                14.,
                false,
            )
            .clicked()
        {
            self.filter.clear();
        }
    }

    pub(super) fn collection_bar(&mut self, ui: &mut Ui, custom: bool) -> Option<bool> {
        let w = ui.available_width();
        let split = w < 800.;
        let r = row(ui, w, if split { 93. } else { 46. });
        let field = if split { w } else { (w - 550.).min(420.) };
        self.search_box(ui, rect(r.min, field, 46.));
        let p = if split {
            r.min + vec2(0., 53.)
        } else {
            r.min + vec2(field + 10., 6.)
        };
        let narrow = w < 540.;
        let sort = rect(
            p - vec2(0., if split { 0. } else { 5. }),
            139_f32.min(w * 0.43),
            if split { 34. } else { 44. },
        );
        let menu = control(ui, sort, "library-sort", Color32::from_rgb(35, 38, 43));
        let b = &mut self.shell.collection;
        let name = if custom && b.sort == Sort::Added && !b.ascending {
            "По порядку"
        } else {
            b.sort.name(!b.ascending)
        };
        bold(
            ui,
            sort.left_center() + vec2(12., 0.),
            name,
            12.5,
            WHITE,
            sort.width() - 31.,
        );
        glyph(
            ui,
            sort.right_center() - vec2(17., 0.),
            icon::CARET_DOWN,
            11.,
            TEXT,
        );
        let popup = menu.id.with("sort");
        if menu.clicked() {
            ui.memory_mut(|m| m.toggle_popup(popup));
        }
        popup::popup_above_or_below_widget(
            ui,
            popup,
            &menu,
            AboveOrBelow::Below,
            popup::PopupCloseBehavior::CloseOnClick,
            |ui| {
                ui.spacing_mut().item_spacing.y = 5.;
                for key in [
                    Sort::Added,
                    Sort::Title,
                    Sort::Artist,
                    Sort::Album,
                    Sort::Duration,
                    Sort::Bpm,
                    Sort::Plays,
                ] {
                    let name = if key == Sort::Added && custom {
                        "По порядку"
                    } else {
                        key.name(true)
                    };
                    if ui.selectable_label(key == b.sort, name).clicked() {
                        b.set_sort(key);
                    }
                }
                if !custom
                    && ui
                        .selectable_label(b.sort == Sort::Added && b.ascending, "Сначала старые")
                        .clicked()
                {
                    b.sort = Sort::Added;
                    b.ascending = true;
                }
            },
        );
        let mut x = sort.right() + 10.;
        let mut clicked = None;
        for (i, (icon, text, width)) in [
            (icon::PLAY, "Слушать", 109.),
            (icon::SHUFFLE, "Вперемешку", 135.),
            (icon::COPY, "Дубликаты", 126.),
        ]
        .into_iter()
        .enumerate()
        {
            let width = if narrow {
                ((w - sort.width() - 30.) / 3.).min(54.)
            } else {
                width
            };
            let area = rect(pos2(x, p.y), width, 34.);
            let active = i == 0 || i == 2 && b.filters.duplicates;
            if solid_button(
                ui,
                area,
                text,
                icon,
                if narrow { "" } else { text },
                active,
                true,
            ) {
                if i == 2 {
                    b.filters.duplicates = !b.filters.duplicates;
                } else {
                    clicked = Some(i == 1);
                }
            }
            if narrow {
                ui.interact(area, ui.id().with(("tip", i)), Sense::hover())
                    .on_hover_text(text);
            }
            x += width + 10.;
        }
        clicked
    }

    pub(super) fn analysis_bar(&mut self, ui: &mut Ui) {
        let mut total = 0;
        let mut done = 0;
        for t in self
            .tracks
            .iter()
            .filter(|t| t.collected() && audio::Scan::eligible(t))
        {
            total += 1;
            if t.features.is_some() {
                done += 1;
            }
        }
        if total == 0 {
            return;
        }
        ui.add_space(14.);
        let w = ui.available_width();
        let split = w < 685.;
        let r = row(ui, w, if split { 105. } else { 64. });
        surface_card(ui, r);
        let p = r.min + vec2(19., 32.);
        glyph(ui, p + vec2(7., 0.), icon::WAVEFORM, 17., SOFT);
        bold(
            ui,
            p + vec2(31., -10.),
            &format!("Проанализировано {done} / {total}"),
            13.,
            WHITE,
            199.,
        );
        let running = usize::from(self.scan.busy());
        let waiting = self.scan.waiting(total - done);
        let state = if waiting + running > 0 {
            format!("В работе: {running} · в очереди: {waiting}")
        } else if done == total {
            "Анализ завершён".into()
        } else {
            "Ожидают анализа".into()
        };
        label(ui, p + vec2(31., 10.), &state, 12., MUTED, 192.);
        let missing = total - done;
        let actions = if missing > 0 { 348. } else { 178. };
        let width = (if split { w } else { w - actions - 13. }) - 260.;
        if width > 24. {
            let progress = rect(p + vec2(219., -2.), width, 5.);
            ui.painter().rect_filled(progress, 3, wash(31));
            let mut fill = progress;
            fill.set_width(progress.width() * done as f32 / total as f32);
            ui.painter().rect_filled(fill, 3, SOFT);
        }
        let right = r.right() - 17.;
        let p = if split {
            r.min + vec2(14., 58.)
        } else {
            pos2(right - actions, r.center().y - 17.)
        };
        let width = if split { (w - 35.) / 2. } else { 163. };
        if missing > 0
            && solid_button(
                ui,
                rect(p, width, 34.),
                "scan-missing",
                "",
                &format!("Доанализировать ({missing})"),
                false,
                true,
            )
        {
            self.scan.request(&self.tracks, false);
        }
        let x = if missing > 0 { p.x + width + 7. } else { p.x };
        if solid_button(
            ui,
            rect(pos2(x, p.y), 178_f32.min(right - x), 34.),
            "scan-all",
            "",
            "Проанализировать всё",
            false,
            true,
        ) {
            self.scan.request(&self.tracks, true);
        }
    }

    pub(super) fn collection_filters(&mut self, ui: &mut Ui) {
        let b = &mut self.shell.collection;
        let r = row(ui, ui.available_width(), 49.);
        let resp = hit(ui, rect(r.min, 175., 49.), "expand-filters", "");
        if resp.clicked() {
            b.expanded = !b.expanded;
        }
        let c = if resp.hovered() { WHITE } else { MUTED };
        symbol(
            ui,
            r.left_center() + vec2(3., 0.),
            if b.expanded {
                icon::CARET_DOWN
            } else {
                icon::CARET_RIGHT
            },
            9.,
            c,
            true,
        );
        label(
            ui,
            r.left_center() + vec2(13., 0.),
            "Уточнить подборку",
            12.,
            c,
            161.,
        );
        if !b.expanded {
            return;
        }
        let f = &mut b.filters;
        ui.scope(|ui| {
            ui.spacing_mut().item_spacing = vec2(10., 7.);
            ui.horizontal_wrapped(|ui| {
                for (value, name) in [
                    (&mut f.liked, "Любимое"),
                    (&mut f.no_dislikes, "Без «не нравится»"),
                    (&mut f.analyzed, "Анализ готов"),
                    (&mut f.beat, "С ритмом"),
                    (&mut f.issues, "Проблемы"),
                ] {
                    ui.toggle_value(value, name);
                }
            });
            ui.horizontal_wrapped(|ui| {
                ui.label("BPM");
                for (text, hint) in [
                    (&mut f.min_bpm, "от"),
                    (&mut f.max_bpm, "до"),
                    (&mut f.camelot, "Тон"),
                ] {
                    ui.add(
                        TextEdit::singleline(text)
                            .hint_text(hint)
                            .desired_width(52.)
                            .char_limit(5),
                    );
                }
                for (i, name) in ["Спокойные", "Средние", "Энергичные"].iter().enumerate()
                {
                    if ui.selectable_label(f.energy == i + 1, *name).clicked() {
                        f.energy = if f.energy == i + 1 { 0 } else { i + 1 };
                    }
                }
                if ui.button("Сбросить").clicked() {
                    *f = Filters::default();
                }
            });
        });
        ui.add_space(15.);
    }
}
