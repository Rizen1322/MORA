use super::*;

impl Mora {
    pub(super) fn home_connected(&self) -> bool {
        match self.choice.channel {
            Channel::Yandex => self.store.accounts.yandex.is_some(),
            Channel::Spotify => self.player.spotify.is_some(),
            _ => true,
        }
    }

    fn home_recommendations(&mut self, ctx: &Context) {
        let home = &self.shell.home;
        if home.channel == Channel::Spotify
            || !home.connected
            || home.failed
            || home.loaded
            || home.channel == Channel::Own
            || !home.mix.is_empty()
            || home.channel == Channel::Online && home.total == 0
        {
            return;
        }
        if home.pending.is_none() {
            let (rx, task) = self.radio_job(
                radio::Choice {
                    channel: home.channel,
                    ..Default::default()
                },
                &[],
                true,
                vec![],
            );
            self.shell.home.pending = Some(rx);
            self.shell.home.recommendation_task = task.map(providers::Task);
        }
        let Some(rx) = self.shell.home.pending.as_ref() else {
            return;
        };
        match rx.try_recv() {
            Err(mpsc::TryRecvError::Empty) => {
                ctx.request_repaint_after(Duration::from_millis(80));
                return;
            }
            Ok(Reply::Results(Ok(mut tracks))) => {
                self.apply_local_state(&mut tracks);
                let mut ids = HashSet::new();
                tracks.retain(|t| {
                    t.reaction >= 0
                        && !self.shell.hidden.contains(&t.id)
                        && ids.insert(t.id.clone())
                });
                self.shell.home.loaded = true;
                self.shell.home.mix = tracks;
            }
            _ => self.shell.home.failed = true,
        }
        self.shell.home.pending = None;
    }

    pub(super) fn home_yandex_discovery(&mut self, ctx: &Context) {
        let home = &self.shell.home;
        if home.channel != Channel::Yandex
            || !home.connected
            || home.ya_discovery_loaded
            || home.ya_discovery_failed
        {
            return;
        }
        if home.ya_discovery_pending.is_none() {
            let (tx, rx) = mpsc::channel();
            let accounts = self.store.accounts.clone();
            let task = tokio::spawn(async move {
                let _ = tx.send(
                    crate::catalog::yandex::catalogue::discovery(&accounts)
                        .await
                        .map_err(|e| e.to_string()),
                );
            });
            self.shell.home.discovery_task = Some(providers::Task(task));
            self.shell.home.ya_discovery_pending = Some(rx);
        }
        let Some(rx) = self.shell.home.ya_discovery_pending.as_ref() else {
            return;
        };
        match rx.try_recv() {
            Err(mpsc::TryRecvError::Empty) => {
                ctx.request_repaint_after(Duration::from_millis(80));
                return;
            }
            Ok(Ok(mut d)) => {
                self.apply_local_state(&mut d.tracks);
                d.tracks
                    .retain(|t| t.reaction >= 0 && !self.shell.hidden.contains(&t.id));
                self.shell.home.ya_releases = d.albums;
                self.shell.home.ya_chart = d.tracks;
                self.shell.home.ya_discovery_loaded = true;
            }
            _ => self.shell.home.ya_discovery_failed = true,
        }
        self.shell.home.ya_discovery_pending = None;
    }

    pub(super) fn home_youtube_discovery(&mut self, ctx: &Context) {
        if let Some(rx) = self.shell.home.yt_playlist_pending.as_ref() {
            match rx.try_recv() {
                Err(mpsc::TryRecvError::Empty) => {
                    ctx.request_repaint_after(Duration::from_millis(80));
                }
                Ok(Ok(mut tracks)) if !tracks.is_empty() => {
                    self.shell.home.yt_playlist_pending = None;
                    self.apply_local_state(&mut tracks);
                    self.player.start(tracks, 0);
                }
                Ok(Err(err)) => {
                    self.shell.home.yt_playlist_pending = None;
                    self.player.error = err;
                }
                _ => {
                    self.shell.home.yt_playlist_pending = None;
                }
            }
        }
        let home = &self.shell.home;
        if home.channel != Channel::Online || home.yt_failed {
            return;
        }
        if home.yt_feed.is_none() && home.yt_pending.is_none() {
            let (tx, rx) = mpsc::channel();
            let mood = home.yt_mood.clone();
            let task = tokio::spawn(async move {
                let _ = tx.send(
                    crate::catalog::youtube::home::fetch(mood)
                        .await
                        .map_err(|e| e.to_string()),
                );
            });
            self.shell.home.discovery_task = Some(providers::Task(task));
            self.shell.home.yt_pending = Some(rx);
        }
        let Some(rx) = self.shell.home.yt_pending.as_ref() else {
            return;
        };
        match rx.try_recv() {
            Err(mpsc::TryRecvError::Empty) => {
                ctx.request_repaint_after(Duration::from_millis(80));
                return;
            }
            Ok(Ok(mut feed)) => {
                if feed.chips.is_empty()
                    && let Some(prev) = &self.shell.home.yt_feed
                {
                    feed.chips = prev.chips.clone();
                }
                self.shell.home.yt_feed = Some(feed);
            }
            _ => self.shell.home.yt_failed = true,
        }
        self.shell.home.yt_pending = None;
    }

    pub(super) fn for_you(&mut self, ui: &mut Ui) {
        self.home_recommendations(ui.ctx());
        let c = palette(ui.ctx());
        ui.add_space(if self.shell.home.total == 0 { 24. } else { 29. });
        let source = self.choice.channel;
        let name = channel_name(source);
        let heading = row(ui, ui.available_width(), 26.);
        let source_width = if heading.width() < 225. { 24. } else { 140. };
        bold(
            ui,
            heading.left_center(),
            if source == Channel::Spotify {
                crate::i18n::tr("Для тебя · подборка MORA", "For you · MORA picks")
            } else {
                crate::i18n::tr("Для тебя", "For you")
            },
            16.,
            c.primary,
            heading.width() - source_width,
        );
        let action = hit(
            ui,
            rect(
                heading.right_top() - vec2(source_width, 0.),
                source_width,
                26.,
            ),
            "for-you-source",
            name,
        );
        let fg = blend(c.muted, c.primary, motion::hover(&action));
        if source_width > 24. {
            ui.painter().text(
                heading.right_center() - vec2(19., 0.),
                Align2::RIGHT_CENTER,
                name,
                font("medium", 13.),
                fg,
            );
        }
        glyph(
            ui,
            heading.right_center() - vec2(7., 0.),
            icon::ARROW_UP_RIGHT,
            14.,
            fg,
        );
        if action.clicked() {
            self.navigate(Page::Online(Catalog::Wave));
            return;
        }
        ui.add_space(13.);
        self.home_messages(ui);
        let home = &self.shell.home;
        let items = &home.mix;
        if source == Channel::Spotify && items.is_empty() && home.service_error.is_some() {
            return;
        }
        if items.is_empty() {
            let (message, button) = if !home.connected {
                (
                    if source == Channel::Spotify {
                        crate::i18n::tr("Подключите Spotify, чтобы увидеть рекомендации.", "Connect Spotify to see recommendations.")
                    } else {
                        crate::i18n::tr("Подключите Яндекс Музыку, чтобы увидеть рекомендации.", "Connect Yandex Music to see recommendations.")
                    },
                    crate::i18n::tr("Подключить", "Connect"),
                )
            } else if home.personal.is_some() || home.pending.is_some() {
                (crate::i18n::tr("Подбираем музыку…", "Picking music…"), "")
            } else if source == Channel::Spotify {
                (crate::i18n::tr("Пока нет треков в доступных разделах Spotify.", "No tracks in the available Spotify sections yet."), "")
            } else if home.failed {
                (crate::i18n::tr("Не удалось загрузить рекомендации.", "Could not load recommendations."), crate::i18n::tr("Повторить", "Retry"))
            } else if source == Channel::Online {
                (
                    crate::i18n::tr("Послушайте несколько треков, чтобы появились рекомендации.", "Play a few tracks to get recommendations."),
                    "",
                )
            } else if home.total == 0 {
                (crate::i18n::tr("Добавьте музыку в медиатеку, чтобы получить подборку.", "Add music to your library to get recommendations."), "")
            } else {
                (crate::i18n::tr("Пока нет подходящих треков.", "No matching tracks yet."), "")
            };
            let width = ui.available_width();
            let stacked = width < 300. && !button.is_empty();
            let body = ui.painter().layout(
                message.into(),
                FontId::proportional(13.),
                c.text,
                width
                    - if button.is_empty() || stacked {
                        0.
                    } else {
                        125.
                    },
            );
            let r = row(ui, width, body.size().y.max(66.));
            let btn = if stacked {
                row(ui, width.min(110.), 34.)
            } else {
                rect(r.left_center() + vec2(body.size().x + 10., -17.), 110., 34.)
            };
            ui.painter().galley(
                r.left_center() - vec2(0., body.size().y * 0.5),
                body,
                c.text,
            );
            if !button.is_empty() && solid_button(ui, btn, "home-connect", "", button, false, true)
            {
                if home.connected {
                    self.shell.home.failed = false;
                } else if source == Channel::Spotify {
                    self.navigate(Page::Spotify);
                } else {
                    self.connect_yandex();
                }
            }

            return;
        }
        let len = items.len().min(5);
        let width = ui.available_width();
        let cols = if width <= 390. {
            1
        } else if width <= 700. {
            2
        } else {
            3
        };
        let height = if cols == 3 {
            144.
        } else {
            len.div_ceil(cols) as f32 * 70. - 8.
        };
        let bounds = row(ui, width, height);
        let w = (width + 14.) / cols as f32 - 14.;
        let mut play = None;
        let mut action = None;
        for (i, t) in items.iter().take(len).enumerate() {
            let hero = i == 0 && cols == 3;
            let (col, y) = if hero {
                (0, 0.)
            } else if cols == 3 {
                (1 + (i - 1) % 2, if i < 3 { 0. } else { 76. })
            } else {
                (i % cols, (i / cols) as f32 * 70.)
            };
            let p = bounds.min + vec2(col as f32 * (w + 14.), y);
            let area = rect(
                p,
                w,
                if hero {
                    144.
                } else if cols == 3 {
                    68.
                } else {
                    62.
                },
            );
            let response = hit(ui, area, ("personal", i), &t.reason);
            let over = motion::hover(&response);
            if hero {
                ui.painter().rect_filled(area, 9, c.card);
            }
            motion::spotlight(ui, area, response.id, 9, self.shell.tint);
            self.cover(
                ui,
                t,
                if hero {
                    p + vec2(10., 10.)
                } else {
                    area.left_center() + vec2(7., -24.)
                },
                if hero { 76. } else { 48. },
            );
            let info = if hero {
                p + vec2(10., 103.)
            } else {
                area.left_center() + vec2(65., -10.)
            };
            let text_w = area.right() - info.x - 31.;
            bold(ui, info, &t.title, 13., c.primary, text_w);
            label(ui, info + vec2(0., 21.), &t.artist, 12., c.text, text_w);
            symbol(
                ui,
                pos2(area.right() - 21., info.y + 10.),
                icon::PLAY,
                16.,
                if hero {
                    c.primary
                } else {
                    c.primary.gamma_multiply(over)
                },
                true,
            );
            if response.clicked() {
                play = Some(i);
            }
            response.context_menu(|ui| {
                if let Some(cmd) = controls::actions(ui, t, &self.player, None) {
                    action = Some((t.clone(), cmd));
                }
            });
        }

        if let Some((track, cmd)) = action {
            self.apply_action(track, cmd);
        } else if let Some(i) = play {
            if self.player.current().is_some_and(|t| t.id == items[i].id) {
                if self.player.paused {
                    self.player.toggle();
                }
            } else {
                self.player.start(items[..len].to_vec(), i);
            }
        }
    }
}

#[test]
fn for_you_keeps_card_fill_and_moves_only_the_spotlight() {
    let ctx = Context::default();
    install_theme(&ctx);
    let mut m = Mora::from_store(store::Store::open(None).unwrap(), String::new(), []);
    m.shell.home.mix = vec![Catalog::Yandex.track("4:2", "Тест").unwrap()];
    let mut render = |x, time| {
        let out = ctx.run(
            RawInput {
                screen_rect: Some(rect(Pos2::ZERO, 900., 580.)),
                time: Some(time),
                events: vec![Event::PointerMoved(pos2(x, 125.))],
                ..Default::default()
            },
            |ctx| {
                motion::configure(ctx, false);
                CentralPanel::default()
                    .frame(Frame::NONE)
                    .show(ctx, |ui| m.for_you(ui));
            },
        );
        let mut fill = None;
        let mut uv = None;
        for s in out.shapes {
            if let Shape::Rect(p) = s.shape
                && p.rect.height() == 144.
            {
                if let Some(brush) = p.brush {
                    uv = Some(brush.uv.min.x);
                } else {
                    fill = Some(p.fill);
                }
            }
        }
        (fill.unwrap(), uv)
    };
    let (base, none) = render(720., 0.);
    assert!(none.is_none());
    let (over, left) = render(40., 0.3);
    let (moved, right) = render(180., 0.6);
    assert_eq!((over, moved), (base, base));
    assert!(left.unwrap() > right.unwrap());
}
