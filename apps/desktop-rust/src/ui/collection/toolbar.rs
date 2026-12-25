use super::*;

impl Mora {
    pub(super) fn search_box(&mut self, ui: &mut Ui, r: Rect) {
        let colors = palette(ui.ctx());
        ui.painter().rect(
            r,
            23,
            colors.tint(21),
            Stroke::new(1_f32, colors.line),
            StrokeKind::Inside,
        );
        glyph(
            ui,
            r.left_center() + vec2(23., 0.),
            icon::MAGNIFYING_GLASS,
            17.,
            colors.text,
        );
        let mut field = r.shrink2(vec2(0., 10.));
        field.min.x += 42.;
        field.max.x -= 32.;
        let response = ui.new_child(UiBuilder::new().max_rect(r)).put(
            field,
            TextEdit::singleline(&mut self.filter)
                .id(ui.id().with("library-search"))
                .frame(false)
                .desired_width(field.width())
                .hint_text(if self.page == Page::Favorites {
                    "Найти то самое"
                } else if matches!(self.lists.view, lists::View::Playlist(_)) {
                    "Найти в плейлисте"
                } else {
                    "Название, исполнитель, альбом, жанр"
                })
                .font(FontId::proportional(14.)),
        );
        if self.shell.focus_search {
            response.request_focus();
            self.shell.focus_search = false;
        }
        let focus = motion::toggle(
            ui.ctx(),
            response.id.with("focus"),
            response.has_focus(),
            0.18,
        );
        if focus > 0. {
            ui.painter().rect_stroke(
                r,
                23,
                Stroke::new(1_f32, colors.soft.gamma_multiply(focus)),
                StrokeKind::Inside,
            );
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
        let colors = palette(ui.ctx());
        let w = ui.available_width();
        let favorites = self.page == Page::Favorites;
        let playlist = matches!(self.lists.view, lists::View::Playlist(_));
        let split = w < if favorites || playlist { 435. } else { 800. };
        let r = row(ui, w, if split { 93. } else { 46. });
        let field = if split {
            w
        } else if favorites || playlist {
            (w - 233.).min(390.)
        } else {
            (w - 550.).min(420.)
        };
        self.search_box(ui, rect(r.min, field, 46.));
        let p = if split {
            r.min + vec2(0., 53.)
        } else if playlist {
            r.min + vec2(((w + field) * 0.5 - 97.).max(field + 10.), 6.)
        } else {
            r.min + vec2(field + 10., 6.)
        };
        let narrow = w < 540.;
        let sort = rect(
            p - vec2(0., if split { 0. } else { 5. }),
            139_f32.min(w * 0.43),
            if split { 34. } else { 44. },
        );
        let menu = control(ui, sort, "library-sort", colors.control);
        let b = &mut self.shell.collection;
        let name = if custom && b.sort == Sort::Added && !b.ascending {
            if playlist {
                "Как в плейлисте"
            } else {
                "По порядку"
            }
        } else {
            b.sort.name(!b.ascending)
        };
        bold(
            ui,
            sort.left_center() + vec2(12., 0.),
            name,
            12.5,
            colors.primary,
            sort.width() - 31.,
        );
        glyph(
            ui,
            sort.right_center() - vec2(17., 0.),
            icon::CARET_DOWN,
            11.,
            colors.text,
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
                lists::menu::show(ui, popup, 218., |items| {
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
                            if playlist {
                                "Как в плейлисте"
                            } else {
                                "По порядку"
                            }
                        } else {
                            key.name(true)
                        };
                        let on = key == b.sort && (custom || key != Sort::Added || !b.ascending);
                        if items.choice(name, on) {
                            b.set_sort(key);
                            if playlist && key == Sort::Added {
                                b.ascending = false;
                            }
                            return Some(());
                        }
                    }
                    if !custom
                        && items.choice("Сначала старые", b.sort == Sort::Added && b.ascending)
                    {
                        b.sort = Sort::Added;
                        b.ascending = true;
                        return Some(());
                    }
                    None
                });
            },
        );
        if favorites || playlist {
            return None;
        }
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
        let colors = palette(ui.ctx());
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
        glyph(ui, p + vec2(7., 0.), icon::WAVEFORM, 17., colors.soft);
        let summary = format!("Проанализировано {done} / {total}");
        let space = ui
            .painter()
            .layout_no_wrap(summary.clone(), font("bold", 13.), colors.primary)
            .size()
            .x
            .max(164.)
            + 4.;
        bold(
            ui,
            p + vec2(31., -10.),
            &summary,
            13.,
            colors.primary,
            space,
        );
        let running = usize::from(self.scan.busy());
        let waiting = self.scan.waiting(total - done);
        let state = if waiting + running > 0 {
            format!("В работе: {running} · в очереди: {waiting}")
        } else if done == total {
            "Вся медиатека готова к AutoMix".into()
        } else {
            format!("Ожидают анализа: {}", total - done)
        };
        label(ui, p + vec2(31., 10.), &state, 12., colors.muted, 192.);
        let missing = total - done;
        let actions = if missing > 0 { 348. } else { 178. };
        let width = (if split { w } else { w - actions - 13. }) - space - 91.;
        if width > 24. {
            let progress = rect(p + vec2(space + 50., -2.), width, 5.);
            ui.painter().rect_filled(progress, 3, colors.tint(31));
            let mut fill = progress;
            let amount = motion::slide(
                ui.ctx(),
                ui.id().with("analysis-progress"),
                done as f32 / total as f32,
                0.35,
            );
            fill.set_width(progress.width() * amount);
            ui.painter().rect_filled(fill, 3, colors.soft);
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
        let colors = palette(ui.ctx());
        let b = &mut self.shell.collection;
        let r = row(ui, ui.available_width(), 49.);
        let resp = hit(ui, rect(r.min, 175., 49.), "expand-filters", "");
        if resp.clicked() {
            b.expanded = !b.expanded;
        }
        let c = blend(colors.muted, colors.primary, motion::hover(&resp));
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
