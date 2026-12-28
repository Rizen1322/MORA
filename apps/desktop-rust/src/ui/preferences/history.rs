use super::*;

#[derive(Default)]
pub(super) struct Timeline {
    revision: Option<u64>,
    records: Vec<store::statistics::Listen>,
    error: String,
    confirm: bool,
}

impl Mora {
    pub(in crate::ui) fn history_page(&mut self, ui: &mut Ui) {
        if self.settings_header(ui, History).is_none() {
            return;
        }
        let c = palette(ui.ctx());
        let w = ui.available_width();
        let data = &mut self.shell.prefs.timeline;
        let version = self.store.changes();
        if data.revision != Some(version) {
            data.revision = Some(version);
            match self.store.listens() {
                Ok(records) => {
                    data.records = records;
                    data.error.clear();
                }
                Err(e) => data.error = e.to_string(),
            }
        }
        if !data.error.is_empty() {
            if action(
                ui,
                crate::i18n::tr("Не удалось загрузить историю", "Could not load history"),
                &data.error,
                crate::i18n::tr("Повторить", "Retry"),
                true,
            ) {
                data.revision = None;
            }
            return;
        }
        if data.records.is_empty() {
            ui.add_space(12.);
            let r = row(ui, w, 23.);
            label(ui, r.left_center(), crate::i18n::tr("История пуста.", "History is empty."), 14., c.text, w);
            return;
        }
        ui.add_space(8.);
        let button = row(ui, 164., 34.);
        if solid_button(
            ui,
            button,
            "clear-history",
            "",
            crate::i18n::tr("Очистить историю", "Clear history"),
            false,
            true,
        ) {
            data.confirm = true;
        }
        ui.add_space(16.);
        let h = if self.shell.compact_rows { 48. } else { 56. };
        let mut play = None;
        let mut action = None;
        let records = &self.shell.prefs.timeline.records;
        let show_time = self.shell.track_duration;
        for (i, r) in visible_rows(ui, w, records.len(), h) {
            let rec = &records[i];
            let track = self
                .tracks
                .iter()
                .chain(&self.player.queue)
                .chain(&self.results)
                .find(|t| t.id == rec.play.id);
            let active =
                track.is_some() && self.player.current().is_some_and(|t| t.id == rec.play.id);
            let hover = if let Some(t) = track.filter(|t| t.available) {
                let resp = hit(ui, r, ("history", i), crate::i18n::tr("Слушать", "Play"));
                if resp.clicked() {
                    play = Some(t.clone());
                }
                motion::hover(&resp)
            } else {
                0.
            };
            if active || hover > 0. {
                let base = if active {
                    blend(c.panel, c.accent, 0.12)
                } else {
                    c.panel
                };
                ui.painter()
                    .rect_filled(r, 10, blend(base, c.control, hover));
            }
            let mut left = r.left() + 10.;
            if self.shell.track_artwork
                && let Some(t) = track
            {
                let size = if h < 50. { 36. } else { 40. };
                self.cover(ui, t, pos2(left, r.center().y - size / 2.), size);
                left += size + 12.;
            }
            let mut right = r.right() - 12.;
            if show_time {
                ui.painter().text(
                    pos2(right, r.center().y),
                    Align2::RIGHT_CENTER,
                    time(rec.play.played_ms as f32 / 1000.),
                    FontId::proportional(13.),
                    c.text,
                );
                right -= 65.;
            }
            let (tag, fg) = match rec.reason.as_str() {
                "finished" => (crate::i18n::tr("дослушан", "finished"), c.text),
                "transition" => (crate::i18n::tr("AutoMix-переход", "AutoMix transition"), c.soft),
                "skip" => (crate::i18n::tr("пропущен", "skipped"), c.glow),
                "stop" => (crate::i18n::tr("остановлен", "stopped"), c.text),
                "error" => (crate::i18n::tr("ошибка", "error"), rgb(0xfa887a)),
                _ => (crate::i18n::tr("играл", "played"), c.text),
            };
            if w >= 640. {
                let text = ui
                    .painter()
                    .layout_no_wrap(tag.into(), font("medium", 12.), fg);
                let chip = rect(
                    pos2(right - 146., r.center().y - 12.),
                    text.size().x + 18.,
                    24.,
                );
                ui.painter().rect_filled(chip, 12, blend(c.card, fg, 0.12));
                ui.painter()
                    .galley(chip.center() - text.size() / 2., text, fg);
                right -= 160.;
            }
            if w >= 436. {
                right -= 158.;
                label(ui, pos2(right, r.center().y), &rec.date, 13., c.text, 150.);
            }
            let title = pos2(left, r.center().y - 9.);
            let credit = pos2(left, r.center().y + 10.);
            let color = if active { c.soft } else { c.primary };
            let width = right - left - 10.;
            if let Some(t) = track {
                if motion::text_link(ui, title, &t.title, font("medium", 14.), color, width) {
                    action = Some((t.clone(), controls::Action::Album));
                }
                if let Some(name) = motion::artist_links(ui, credit, t, 12., c.text, width) {
                    action = Some((t.clone(), controls::Action::NamedArtist(name)));
                }
                if w < 640. && !t.artist.is_empty() {
                    let offset = ui
                        .painter()
                        .layout_no_wrap(t.artist.clone(), FontId::proportional(12.), c.text)
                        .size()
                        .x;
                    if width - offset > 32. {
                        label(
                            ui,
                            credit + vec2(offset, 0.),
                            &format!(" · {tag}"),
                            12.,
                            c.text,
                            width - offset,
                        );
                    }
                }
            } else {
                medium(ui, title, crate::i18n::tr("Нет в медиатеке", "Not in library"), 14., color, width);
                if w < 640. {
                    label(ui, credit, tag, 12., c.text, width);
                }
            }
        }
        if let Some((track, cmd)) = action {
            self.apply_action(track, cmd);
        } else if let Some(t) = play {
            self.player.start(vec![t], 0);
        }
        if self.shell.prefs.timeline.confirm {
            self.confirm_clear_history(ui.ctx());
        }
    }

    fn confirm_clear_history(&mut self, ctx: &Context) {
        let c = palette(ctx);
        let mut cancel = false;
        let mut confirmed = false;
        let frame = Frame::NONE
            .fill(c.card)
            .inner_margin(24)
            .corner_radius(c.radius.unwrap_or(20))
            .stroke(Stroke::new(1_f32, c.line));
        let response = Modal::new(Id::new("confirm-history"))
            .frame(frame)
            .show(ctx, |ui| {
                let width = (ctx.screen_rect().width() - 72.).clamp(240., 402.);
                ui.set_width(width);
                let r = row(ui, width, 32.);
                bold(
                    ui,
                    r.left_center(),
                    crate::i18n::tr("Очистить историю?", "Clear history?"),
                    22.,
                    c.primary,
                    width,
                );
                ui.add_space(8.);
                ui.label(crate::i18n::tr("Записи о прослушиваниях в этом профиле будут удалены. История из прежней версии MORA будет скрыта. «Моя волна» начнёт учиться заново, лайки сохранятся.", "Listening history for this profile will be deleted. History from the previous version of MORA will be hidden. My Wave will learn your taste again. Your likes will be kept."));
                ui.add_space(14.);
                ui.horizontal(|ui| {
                    let r = row(ui, 112., 36.);
                    cancel = solid_button(ui, r, "cancel-clear", "", crate::i18n::tr("Отмена", "Cancel"), false, true);
                    let clear = RichText::new(crate::i18n::tr("Очистить", "Clear"))
                        .font(font("bold", 13.))
                        .color(rgb(0x270703));
                    confirmed = ui
                        .add(
                            Button::new(clear)
                                .fill(rgb(0xfa887a))
                                .corner_radius(18)
                                .min_size(vec2(112., 36.)),
                        )
                        .clicked();
                });
            });
        if response.should_close() || cancel || confirmed {
            self.shell.prefs.timeline.confirm = false;
        }
        if confirmed {
            if let Err(e) = self.store.clear_history() {
                self.player.error = e.to_string();
                return;
            }
            self.history.clear();
            self.results.clear();
            for track in self.tracks.iter_mut().chain(&mut self.player.queue) {
                track.plays = 0;
                track.last_played = 0;
            }
            self.shell.prefs.timeline = Default::default();
            self.shell.home_stamp = None;
        }
    }
}
