use super::*;

impl Mora {
    pub(super) fn on_air(&mut self, ui: &mut Ui, r: Rect, container: f32) {
        let c = palette(ui.ctx());
        let p = r.min + vec2(0., 10.);
        let w = r.width();
        bold(ui, p, crate::i18n::tr("В эфире", "On air"), 16., c.primary, w);
        let source = self.active_channel();
        let current = source.and(self.player.current());
        let playing = current.is_some() && !self.player.paused;
        let busy = self.pending.is_some() || (playing && self.player.loading());
        let status = if self.pending.is_some() {
            crate::i18n::tr("Подбор треков", "Picking tracks")
        } else if busy {
            crate::i18n::tr("Загрузка", "Loading")
        } else if playing {
            crate::i18n::tr("Играет", "Playing")
        } else if current.is_some() {
            crate::i18n::tr("На паузе", "Paused")
        } else {
            crate::i18n::tr("Ожидание", "Standby")
        };
        let live = playing || busy;
        let ink = if live { c.soft } else { c.text };
        let text = ui.painter().layout_no_wrap(status.into(), font("medium", 12.), ink);
        let width = text.size().x + 32.;
        let badge = rect(pos2(r.right() - width, p.y - 12.), width, 24.);
        let dot = if live { c.accent } else { c.muted };
        ui.painter().rect_filled(badge, 12, dot.gamma_multiply(0.12));
        ui.painter().circle_filled(badge.left_center() + vec2(12., 0.), 3., dot);
        ui.painter().galley(
            badge.left_center() + vec2(21., -text.size().y * 0.5),
            text,
            ink,
        );
        let (Some(t), Some(source)) = (current, source) else {
            self.idle_station(ui, rect(r.min + vec2(0., 40.), w, 60.), container);
            return;
        };
        let side = (container * 0.18).clamp(72., 156.).min(w * 0.43);
        let gap = (container * 0.025).clamp(12., 22.);
        let center = p.y + 25. + side.max(135.) * 0.5;
        let art = rect(pos2(p.x, center - side * 0.5), side, side);
        let resp = hit(ui, art, "wave-full", crate::i18n::tr("Открыть плеер", "Open player"));
        if resp.clicked() {
            self.shell.full = true;
        }
        let enter = motion::arrive(ui.ctx(), ui.id().with(("on-air", &t.id)), 0., 0.28);
        let mut content = ui.new_child(UiBuilder::new().max_rect(r));
        content.multiply_opacity(enter);
        let content = &mut content;
        let zoom = 1. + 0.015 * motion::hover(&resp) - 0.02 * (1. - enter);
        let art = Rect::from_center_size(art.center(), art.size() * zoom);
        content.painter().add(
            Shadow {
                offset: [0, 7],
                blur: 18,
                spread: 0,
                color: Color32::from_black_alpha(30),
            }
            .as_shape(art, 10),
        );
        self.cover(content, t, art.min, art.width());
        let info = pos2(p.x + side + gap, center + 5. * (1. - enter));
        let text_w = w - side - gap;
        let size = (container * 0.03).clamp(17., 29.);
        if motion::text_link(
            content,
            info - vec2(0., 49.),
            &t.title,
            font("bold", size),
            c.primary,
            text_w,
        ) {
            self.open_track_page(&t.clone());
            return;
        }
        if let Some(name) =
            motion::artist_links(content, info - vec2(0., 17.), t, 13., c.text, text_w)
        {
            self.open_track_artist(&t.clone(), &name);
            return;
        }
        let source_text = match self.active_station_label() {
            Some(station) => format!("{} · {}", source_title(source), station),
            None => source_title(source).into(),
        };
        label(
            content,
            info + vec2(0., 11.),
            &source_text,
            12.,
            c.text,
            text_w,
        );
        let mut reaction = None;
        for (x, val, name, ico) in [
            (19., 1, crate::i18n::tr("Нравится", "Like"), icon::HEART),
            (61., -1, crate::i18n::tr("Не нравится, убрать из волны", "Dislike and remove from My Wave"), icon::HEART_BREAK),
        ] {
            if icon_button(
                content,
                info + vec2(x, 46.),
                name,
                ico,
                21.,
                t.reaction == val,
            )
            .clicked()
            {
                reaction = Some(if t.reaction == val { 0 } else { val });
            }
        }
        let duration = t.duration;
        let pos = self.player.pos;
        let progress = pos2(p.x, center + side.max(135.) * 0.5 + 15.5);
        let frac = if duration > 0. {
            (pos / duration).clamp(0., 1.)
        } else {
            0.
        };
        let bar = rect(progress - vec2(0., 1.5), w, 3.);
        ui.painter().rect_filled(bar, 2, c.tint(41));
        ui.painter()
            .rect_filled(rect(bar.min, w * frac, 3.), 2, c.accent);
        label(ui, progress + vec2(0., 16.), &time(pos), 11., c.text, 58.);
        ui.painter().text(
            progress + vec2(w, 16.),
            Align2::RIGHT_CENTER,
            time(duration),
            FontId::proportional(11.),
            c.text,
        );
        if let Some(plan) = self
            .player
            .local
            .as_ref()
            .and_then(audio::Session::next_plan)
        {
            ui.painter()
                .circle_filled(progress + vec2(3., 42.), 2.5, c.accent);
            label(
                ui,
                progress + vec2(11., 42.),
                &crate::i18n::format_tr!("Следующий переход · {}", "Next transition · {}", discord::style(plan)),
                11.,
                c.text,
                w - 15.,
            );
        }
        if let Some(value) = reaction {
            self.apply_action(t.clone(), controls::Action::React(value));
        }
    }

    fn idle_station(&self, ui: &Ui, r: Rect, container: f32) {
        let c = palette(ui.ctx());
        let own = self.choice.channel == Channel::Own;
        let tracks = self
            .tracks
            .iter()
            .filter(|t| t.collected() && !self.shell.hidden.contains(&t.id));
        let n = if own { tracks.clone().count() } else { 0 };
        let side = (container * 0.06).clamp(42., 60.);
        let p = r.left_center();
        let mut width = if r.width() < 285. { 44. } else { 60. };
        if n > 0 {
            let count = (((r.width() - 205.) / (side + 6.)).floor().clamp(1., 3.) as usize).min(n);
            width = (side + 6.) * count as f32 - 6.;
            for (i, t) in tracks.take(count).enumerate() {
                self.cover(ui, t, p + vec2(i as f32 * (side + 6.), -side * 0.5), side);
            }
        } else {
            let center = p + vec2(width * 0.5, 0.);
            let radius = width * 0.5;
            let icon = match self.choice.channel {
                Channel::Own => icon::MUSIC_NOTES,
                Channel::Online => icon::WAVEFORM,
                Channel::Spotify => icon::SPOTIFY_LOGO,
                Channel::Yandex => icon::RADIO,
            };
            ui.painter().circle_filled(center, radius, c.accent.gamma_multiply(0.08));
            ui.painter().circle_stroke(center, radius - 4., (1., c.accent.gamma_multiply(0.24)));
            glyph(ui, center, icon, width * 0.48, c.soft);
        }
        let text = p + vec2(width + 16., 0.);
        let w = r.right() - text.x;
        let detail = match self.choice.channel {
            Channel::Own if n > 0 => home::count_text(n),
            Channel::Own => crate::i18n::tr("Добавьте музыку в медиатеку", "Add music to your library").into(),
            Channel::Online => crate::i18n::tr("Подборка по вашему вкусу", "Picked for you").into(),
            _ => crate::i18n::tr("Рекомендации вашего аккаунта", "Your account recommendations").into(),
        };
        bold(
            ui,
            text - vec2(0., 12.),
            source_title(self.choice.channel),
            if w < 185. { 16. } else { 19. },
            c.primary,
            w,
        );
        label(ui, text + vec2(0., 12.), &detail, 13., c.text, w);
    }

    pub(super) fn up_next(&mut self, ui: &mut Ui, r: Rect, count: usize) {
        let c = palette(ui.ctx());
        let p = r.min + vec2(0., 10.);
        let w = r.width();
        bold(ui, p, crate::i18n::tr("На подходе", "Up next"), 16., c.primary, w);
        let active = self.active_channel() == Some(self.choice.channel);
        let filling = active
            && self
                .player
                .radio
                .as_ref()
                .is_some_and(radio::Session::pending);
        if count > 0 {
            ui.painter().text(
                p + vec2(w, 0.),
                Align2::RIGHT_CENTER,
                if filling {
                    crate::i18n::tr("Подбор треков", "Picking tracks").into()
                } else {
                    home::count_text(count)
                },
                FontId::proportional(12.),
                c.text,
            );
        }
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
            let row = rect(p + vec2(0., 25. + i as f32 * 57.), w, 54.);
            let resp = hit(ui, row, ("wave-next", i), &t.reason);
            let hover = motion::toggle(
                ui.ctx(),
                resp.id.with("focus"),
                resp.hovered() || resp.has_focus(),
                0.18,
            );
            ui.painter()
                .rect_filled(row, 8, c.tint(17).gamma_multiply(hover));
            label(
                ui,
                row.left_center() + vec2(5., 0.),
                &format!("{:02}", i + 1),
                11.,
                c.text,
                24.,
            );
            self.cover(ui, t, row.min + vec2(31., 5.), 44.);
            let info = row.left_center() + vec2(84., -10.);
            if motion::text_link(ui, info, &t.title, font("medium", 13.), c.primary, w - 108.) {
                self.open_track_page(&t.clone());
                return;
            }
            if let Some(name) =
                motion::artist_links(ui, info + vec2(0., 21.), t, 12., c.text, w - 108.)
            {
                self.open_track_artist(&t.clone(), &name);
                return;
            }
            symbol(
                ui,
                row.right_center() - vec2(14., 0.),
                icon::PLAY,
                17.,
                c.soft.gamma_multiply(hover),
                true,
            );
            if resp.clicked() {
                choose = Some(i);
            }
        }
        if upcoming.is_empty() {
            let text = ui.painter().layout(
                if filling || self.pending.is_some() {
                    crate::i18n::tr("Подбираем следующие треки…", "Finding more tracks…")
                } else if active {
                    crate::i18n::tr("Пока нет следующих треков.", "Nothing up next yet.")
                } else {
                    crate::i18n::tr("Запустите волну, чтобы увидеть следующие треки.", "Start My Wave to see upcoming tracks.")
                }
                .into(),
                FontId::proportional(12.),
                c.text,
                w,
            );
            ui.painter().galley(p + vec2(0., 26.), text, c.text);
        }
        if active && count > 5 {
            let area = rect(r.left_bottom() - vec2(0., 39.), 145., 39.);
            let response = hit(ui, area, "wave-to-queue", crate::i18n::tr("Вся очередь", "Full queue"));
            ui.painter().rect_filled(
                area,
                20,
                c.tint(12 + (motion::hover(&response) * 12.) as u8),
            );
            medium(
                ui,
                area.left_center() + vec2(18., 0.),
                crate::i18n::tr("Вся очередь", "Full queue"),
                13.,
                c.primary,
                95.,
            );
            glyph(
                ui,
                area.right_center() - vec2(19., 0.),
                icon::ARROW_UP_RIGHT,
                15.,
                c.text,
            );
            if response.clicked() {
                self.show_queue(true);
            }
        }
        if let Some(i) = choose {
            if active {
                self.player.jump(self.player.index + 1 + i)
            } else {
                self.start_wave(i);
            }
        }
    }
}

#[tokio::test]
async fn idle_station_fits_narrow_and_regular_cards() {
    let ctx = Context::default();
    install_theme(&ctx);
    let mut app = Mora::from_store(crate::store::Store::open(None).unwrap(), String::new(), []);
    app.choice.channel = Channel::Online;
    for width in [220., 460.] {
        let area = rect(pos2(32., 32.), width, 100.);
        let frame = ctx.run(RawInput::default(), |ctx| {
            CentralPanel::default().show(ctx, |ui| app.on_air(ui, area, 960.));
        });
        let bounds = |label: &str| {
            frame.shapes.iter().find_map(|s| match &s.shape {
                Shape::Text(t) if t.galley.text() == label => Some(t.visual_bounding_rect()),
                _ => None,
            }).unwrap_or_else(|| panic!("Missing {label} at {width}"))
        };
        let header = bounds(crate::i18n::tr("В эфире", "On air"));
        let badge = bounds(crate::i18n::tr("Ожидание", "Standby"));
        let title = bounds(source_title(Channel::Online));
        assert!(header.right() + 21. < badge.left());
        assert!(title.top() > header.bottom() && area.contains_rect(title));
        assert!(badge.right() < area.right());
    }
}
