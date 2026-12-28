use super::*;

pub(super) enum Action {
    None,
    Close,
    Save,
}

impl Report {
    pub(super) fn show(
        &mut self,
        ui: &mut Ui,
        library: &Library<'_>,
        lists: &[store::Playlist],
        enabled: bool,
    ) -> Action {
        const PAGE: usize = 80;
        let c = palette(ui.ctx());
        let w = ui.available_width();
        let top = row(ui, w, 44.);
        bold(
            ui,
            top.left_center(),
            &crate::i18n::format_tr!("{} · {} треков", "{} · {} tracks", self.source, self.rows.len()),
            20.,
            c.primary,
            w - 44.,
        );
        if icon_button(
            ui,
            top.right_center() - vec2(16., 0.),
            crate::i18n::tr("Закрыть отчёт", "Close report"),
            icon::X,
            18.,
            false,
        )
        .clicked()
        {
            return Action::Close;
        }
        let (mut matched, mut uncertain, mut missing) = (0, 0, 0);
        for r in &self.rows {
            if r.track(library).is_none() {
                missing += 1;
            } else if r.uncertain() {
                uncertain += 1;
            } else {
                matched += 1;
            }
        }
        ui.horizontal_wrapped(|ui| {
            ui.colored_label(c.soft, crate::i18n::format_tr!("Найдено {matched}", "Matched {matched}"));
            ui.colored_label(rgb(0xe4b663), crate::i18n::format_tr!("Проверьте {uncertain}", "Review {uncertain}"));
            ui.weak(crate::i18n::format_tr!("Не найдено {missing}", "Missing {missing}"));
        });
        if self.partial {
            ui.label(crate::i18n::tr("Источник вернул часть списка или в нём больше 5000 позиций.", "The source returned a partial list or the list exceeds 5,000 items."));
            ui.checkbox(
                &mut self.confirm_partial,
                crate::i18n::tr("Создать из доступной части списка", "Use the available part of the list"),
            );
        }
        ui.add_space(12.);
        let first = self.page * PAGE;
        let end = (first + PAGE).min(self.rows.len());
        let wide = w > 680.;
        ScrollArea::vertical()
            .id_salt(("report", self.page))
            .max_height(380.)
            .auto_shrink([false, true])
            .show(ui, |ui| {
                for (i, row_data) in self.rows.iter_mut().enumerate().take(end).skip(first) {
                    let r = row(ui, ui.available_width(), if wide { 62. } else { 107. });
                    if !ui.is_rect_visible(r) {
                        continue;
                    }
                    ui.push_id(i, |ui| {
                        if row_data.draw(ui, r, i, library, wide) {
                            self.picking = Some(i);
                            self.query = row_data.item.title.clone();
                        }
                    });
                }
            });
        if self.rows.len() > PAGE {
            ui.horizontal(|ui| {
                if ui.add_enabled(first > 0, Button::new(crate::i18n::tr("Назад", "Back"))).clicked() {
                    self.page -= 1;
                }
                ui.label(crate::i18n::format_tr!("{}–{} из {}", "{}–{} of {}", first + 1, end, self.rows.len()));
                if ui
                    .add_enabled(end < self.rows.len(), Button::new(crate::i18n::tr("Дальше", "Next")))
                    .clicked()
                {
                    self.page += 1;
                }
            });
        }
        self.pick(ui.ctx(), library);
        ui.add_space(12.);
        if uncertain > 0 {
            ui.checkbox(
                &mut self.with_uncertain,
                crate::i18n::format_tr!("Добавить и непроверенные ({uncertain})", "Include unverified matches ({uncertain})"),
            );
        }
        if missing > 0 {
            ui.weak(
                crate::i18n::tr("Пропущенные позиции можно найти вручную. Порядок треков и повторы сохранятся.", "You can find missing items manually. Track order and duplicates will be preserved."),
            );
        }
        ui.add_space(8.);
        let target = lists.iter().find(|p| self.target.as_ref() == Some(&p.id));
        ComboBox::from_id_salt("import-target")
            .selected_text(target.map_or(crate::i18n::tr("Новый плейлист", "New playlist"), |p| &p.name))
            .width(w.min(320.))
            .show_ui(ui, |ui| {
                ui.selectable_value(&mut self.target, None, crate::i18n::tr("Новый плейлист", "New playlist"));
                for p in lists.iter().filter(|p| p.native) {
                    ui.selectable_value(&mut self.target, Some(p.id.clone()), &p.name);
                }
            });
        if self.target.is_none() {
            ui.add(
                TextEdit::singleline(&mut self.name)
                    .hint_text(crate::i18n::tr("Название плейлиста", "Playlist name"))
                    .char_limit(200)
                    .desired_width(w.min(360.)),
            );
        } else {
            ui.weak(crate::i18n::tr("Записи, уже добавленные в этот плейлист, будут пропущены.", "Tracks already added to this playlist will be skipped."));
        }
        let count = matched + if self.with_uncertain { uncertain } else { 0 };
        let can_save = enabled
            && self.picking.is_none()
            && count > 0
            && (!self.partial || self.confirm_partial)
            && (self.target.is_some() || !self.name.trim().is_empty());
        ui.add_space(12.);
        let submit = row(ui, 244_f32.min(w), 38.);
        let text = if self.target.is_none() {
            crate::i18n::format_tr!("Создать плейлист · {count}", "Create playlist · {count}")
        } else {
            crate::i18n::tr("Добавить в плейлист", "Add to playlist").into()
        };
        if solid_button(
            ui,
            submit,
            "save-import",
            icon::CHECK,
            &text,
            true,
            can_save,
        ) {
            Action::Save
        } else {
            Action::None
        }
    }

    fn pick(&mut self, ctx: &Context, library: &Library<'_>) {
        let Some(i) = self.picking else { return };
        let c = palette(ctx);
        let mut open = true;
        let mut selected = None;
        let frame = Frame::NONE
            .fill(c.card)
            .inner_margin(24)
            .corner_radius(c.radius.unwrap_or(20))
            .stroke(Stroke::new(1_f32, c.line))
            .shadow(epaint::Shadow {
                offset: [0, 24],
                blur: 64,
                spread: 0,
                color: Color32::from_black_alpha(125),
            });
        let response = Modal::new(Id::new("import-pick"))
            .frame(frame)
            .backdrop_color(if c.light {
                Color32::from_rgba_unmultiplied(16, 32, 24, 97)
            } else {
                Color32::from_rgba_unmultiplied(6, 7, 9, 184)
            })
            .show(ctx, |ui| {
                let width = (ctx.screen_rect().width() - 72.).clamp(280., 460.);
                ui.set_width(width);
                let top = row(ui, width, 34.);
                bold(
                    ui,
                    top.left_center(),
                    crate::i18n::tr("Найти в медиатеке", "Search library"),
                    18.,
                    c.primary,
                    width - 36.,
                );
                if icon_button(
                    ui,
                    top.right_center() - vec2(16., 0.),
                    crate::i18n::tr("Закрыть", "Close"),
                    icon::X,
                    18.,
                    false,
                )
                .clicked()
                {
                    open = false;
                }
                ui.add_space(6.);
                ui.label(format!(
                    "{} · {}",
                    self.rows[i].item.artist, self.rows[i].item.title
                ));
                ui.add(
                    TextEdit::singleline(&mut self.query)
                        .hint_text(crate::i18n::tr("Название или исполнитель", "Title or artist"))
                        .desired_width(f32::INFINITY),
                );
                let q = self.query.to_lowercase().replace('ё', "е");
                let mut hits: Vec<_> = library
                    .values()
                    .filter(|t| {
                        let haystack = format!("{} {}", t.artist, t.title)
                            .to_lowercase()
                            .replace('ё', "е");
                        q.split_whitespace().all(|word| haystack.contains(word))
                    })
                    .collect();
                hits.sort_by_key(|t| (&t.title, &t.artist, &t.id));
                if hits.is_empty() {
                    ui.weak(crate::i18n::tr("Совпадений нет. Измените запрос или добавьте файлы в медиатеку.", "No matches. Change your search or add files to your library."));
                }
                ScrollArea::vertical().max_height(365.).show(ui, |ui| {
                    for t in hits.into_iter().take(80) {
                        let text = format!("{} — {} · {}", t.artist, t.title, time(t.duration));
                        if ui.selectable_label(false, text).clicked() {
                            selected = Some(t.id.clone());
                        }
                    }
                });
            });
        if let Some(id) = selected {
            self.rows[i].choice = Some(Choice::Manual(id));
            open = false;
        }
        if !open || response.should_close() {
            self.picking = None;
        }
    }
}

impl Row {
    fn draw(&mut self, ui: &mut Ui, r: Rect, i: usize, library: &Library<'_>, wide: bool) -> bool {
        let c = palette(ui.ctx());
        let pos = r.left_top() + vec2(6., 18.);
        label(ui, pos, &(i + 1).to_string(), 12., c.muted, 36.);
        let cell = if wide {
            (r.width() - 166.) * 0.5
        } else {
            r.width() - 157.
        };
        let origin = pos + vec2(38., 0.);
        bold(ui, origin, &self.item.title, 14., c.primary, cell);
        let info = if self.item.duration > 0. {
            format!("{} · {}", self.item.artist, time(self.item.duration))
        } else {
            self.item.artist.clone()
        };
        label(ui, origin + vec2(0., 20.), &info, 12., c.muted, cell);
        let match_pos = origin
            + if wide {
                vec2(cell + 12., 0.)
            } else {
                vec2(0., 47.)
            };
        if let Some(t) = self.track(library) {
            let caption = match self.choice {
                Some(Choice::Source(_)) => crate::i18n::tr("Из плейлиста", "From playlist").to_owned(),
                Some(Choice::Manual(_)) => crate::i18n::tr("Выбрано вами", "Your choice").to_owned(),
                Some(Choice::Local(_, score)) => format!(
                    "{} · {score}%",
                    if self.uncertain() {
                        crate::i18n::tr("Проверьте", "Review")
                    } else {
                        crate::i18n::tr("Найдено", "Matched")
                    }
                ),
                None => unreachable!(),
            };
            let ink = if self.uncertain() {
                rgb(0xe4b663)
            } else {
                c.soft
            };
            medium(ui, match_pos, &t.title, 14., c.primary, cell);
            label(
                ui,
                match_pos + vec2(0., 20.),
                &format!("{caption} · {}", t.artist),
                12.,
                ink,
                cell,
            );
        } else {
            label(ui, match_pos, crate::i18n::tr("Не найдено", "Missing"), 13., c.muted, cell);
        }
        let p = r.right_center() - vec2(17., 0.);
        if self.uncertain()
            && icon_button(
                ui,
                p - vec2(64., 0.),
                crate::i18n::tr("Принять вариант", "Accept match"),
                icon::CHECK,
                17.,
                true,
            )
            .clicked()
            && let Some(Choice::Local(id, _)) = self.choice.take()
        {
            self.choice = Some(Choice::Manual(id));
        }
        if matches!(self.choice, Some(Choice::Local(..) | Choice::Manual(_)))
            && icon_button(ui, p, crate::i18n::tr("Не добавлять", "Skip"), icon::X, 17., false).clicked()
        {
            self.choice = None;
        }
        ui.painter().line_segment(
            [r.left_bottom(), r.right_bottom()],
            Stroke::new(1_f32, c.line),
        );
        icon_button(
            ui,
            p - vec2(32., 0.),
            crate::i18n::tr("Найти вручную", "Find manually"),
            icon::MAGNIFYING_GLASS,
            17.,
            false,
        )
        .clicked()
    }
}
