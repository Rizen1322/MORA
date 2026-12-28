use super::*;
use crate::wave::online;

pub(super) struct Task(pub(super) tokio::task::JoinHandle<()>);

impl Drop for Task {
    fn drop(&mut self) {
        self.0.abort();
    }
}

impl Mora {
    pub(crate) fn reset_home_source(&mut self) {
        self.shell.home = Home::default();
        self.shell.home_stamp = None;
    }

    pub(crate) fn refresh_spotify_home(&mut self) {
        if self.shell.home.channel == Channel::Spotify {
            self.shell.home.loaded = false;
        }
    }

    fn spotify_home(&mut self, ctx: &Context) {
        let Some(sp) = self.player.spotify.as_ref() else {
            return;
        };
        let home = &mut self.shell.home;
        if home.channel != Channel::Spotify || home.loaded {
            return;
        }
        if home.personal.is_none() {
            let api = sp.api.clone();
            let library = self.tracks.clone();
            let settings = self.wave_settings.clone();
            let (tx, rx) = mpsc::channel();
            home.personal = Some(rx);
            home.discovery_task = Some(Task(tokio::spawn(async move {
                let shelves = api.personal().await;
                let mut pool = shelves
                    .saved
                    .iter()
                    .chain(&shelves.top)
                    .chain(&shelves.recent)
                    .cloned()
                    .collect();
                online::filter_artists(&mut pool, &library);
                let taste = online::Taste {
                    library: &library,
                    settings: &settings,
                    recent: &[],
                    anchor: None,
                    focus: None,
                    now: store::now(),
                };
                let mix = taste.rank(pool, &HashSet::new());
                let _ = tx.send((shelves, mix));
            })));
        }
        let (mut shelves, mut mix) = match home.personal.as_ref().unwrap().try_recv() {
            Ok(data) => data,
            Err(mpsc::TryRecvError::Empty) => {
                ctx.request_repaint_after(Duration::from_millis(80));
                return;
            }
            Err(_) => (
                spotify::Personal {
                    error: Some("Загрузка Spotify прервана".into()),
                    ..Default::default()
                },
                vec![],
            ),
        };
        for list in [
            &mut shelves.saved,
            &mut shelves.recent,
            &mut shelves.top,
            &mut mix,
        ] {
            self.apply_local_state(list);
            let mut seen = HashSet::new();
            list.retain(|t| {
                t.reaction >= 0 && !self.shell.hidden.contains(&t.id) && seen.insert(t.id.clone())
            });
            list.truncate(16);
        }
        let home = &mut self.shell.home;
        home.loaded = true;
        home.personal = None;
        home.discovery_task = None;
        home.service_error = shelves.error;
        home.liked = shelves.saved;
        home.recent = shelves.recent;
        home.top = shelves.top;
        home.mix = mix;
    }

    pub(super) fn home_sources(&mut self, ui: &mut Ui) {
        let mut selected = self.choice.channel;
        ui.horizontal_wrapped(|ui| {
            for source in [
                Channel::Own,
                Channel::Online,
                Channel::Yandex,
                Channel::Spotify,
            ] {
                if ui
                    .selectable_label(selected == source, channel_name(source))
                    .clicked()
                {
                    selected = source;
                }
            }
        });
        if selected != self.choice.channel {
            self.select_source(selected);
            self.refresh_home();
        }
        if selected != Channel::Spotify || !self.shell.home.connected {
            return;
        }
        self.spotify_home(ui.ctx());
        ui.add_space(8.);
        ui.horizontal_wrapped(|ui| {
            if ui.link("Открыть каталог Spotify").clicked() {
                self.navigate(Page::Spotify);
            }
            ui.label("Подборка MORA основана на вашей истории, сохранённых треках и топе Spotify.");
        });
        if let Some(message) = &self.shell.home.service_error {
            let wait = self
                .player
                .spotify
                .as_ref()
                .and_then(|s| s.api.wait_message());
            ui.label(wait.as_ref().unwrap_or(message));
            if wait.is_some() {
                ui.ctx().request_repaint_after(Duration::from_secs(1));
            } else if ui.button("Обновить Spotify").clicked() {
                self.shell.home.loaded = false;
                self.shell.home.service_error = None;
            }
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn app() -> Mora {
        let mut db = store::Store::open(None).unwrap();
        db.accounts = Default::default();
        let mut m = Mora::from_store(db, String::new(), []);
        m.switch_page(Page::Home);
        m
    }

    fn frame(m: &mut Mora, ctx: &Context) -> FullOutput {
        ctx.run(
            RawInput {
                screen_rect: Some(Rect::from_min_size(Pos2::ZERO, vec2(980., 2200.))),
                ..Default::default()
            },
            |ctx| {
                CentralPanel::default().show(ctx, |ui| m.home(ui));
            },
        )
    }

    #[tokio::test]
    async fn spotify_home_switches_drop_old_responses_keep_queue_and_reuse_catalog() {
        let ctx = Context::default();
        install_theme(&ctx);
        let mut m = app();
        let song = json!({"uri":"spotify:track:0123456789012345678901","name":"Fixture","artists":[{"name":"Art"}],"duration_ms":90000});
        let rows = json!({"items":[{"track":song}]});
        let (account, server) = spotify::Spotify::mock(vec![
            (200, rows.clone()),
            (200, rows.clone()),
            (200, rows),
            (200, json!({"items":[]})),
            (200, json!({"items":[]})),
        ])
        .await;
        m.player.spotify = Some(account);
        m.store.accounts.yandex = Some("fixture".into());
        let mut t = Catalog::Yandex.track("4:2", "Old").unwrap();
        t.reaction = 1;
        m.tracks.push(t.clone());
        m.player.queue.push(t.clone());
        m.switch_page(Page::Online(Catalog::Yandex));
        assert_eq!(m.choice.channel, Channel::Yandex);
        m.switch_page(Page::Home);
        m.refresh_home();
        let (tx, rx) = mpsc::channel();
        m.shell.home.pending = Some(rx);
        let (ya, r) = mpsc::channel();
        m.shell.home.ya_discovery_pending = Some(r);
        m.shell.home.ya_chart.push(t.clone());
        m.select_source(Channel::Spotify);
        assert!(tx.send(Reply::Results(Ok(vec![t]))).is_err());
        assert!(ya.send(Err("stale".into())).is_err());
        // Switch before the first frame can submit a request to the old provider.
        m.select_source(Channel::Yandex);
        m.select_source(Channel::Spotify);
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                frame(&mut m, &ctx);
                if m.shell.home.loaded {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let h = &m.shell.home;
        assert!(
            h.service_error.is_none() && h.ya_chart.is_empty() && h.ya_discovery_pending.is_none()
        );
        for list in [&h.recent, &h.top, &h.liked, &h.mix] {
            assert_eq!(list.len(), 1);
            assert!(matches!(list[0].source, library::Source::Spotify(_)));
        }
        assert_eq!(m.player.queue[0].title, "Old");
        assert_eq!(m.tracks.last().unwrap().reaction, 1);
        m.navigate(Page::Spotify);
        tokio::time::timeout(Duration::from_secs(5), async {
            while m.pending.is_some() {
                m.poll();
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert_eq!(m.results.len(), 1);
        let calls = server.await.unwrap();
        assert_eq!(calls.len(), 5);
        assert_eq!(
            calls
                .iter()
                .filter(|s| s.contains("recently-played"))
                .count(),
            1
        );
        m.switch_page(Page::Home);
        m.select_source(Channel::Yandex);
        m.refresh_home();
        assert!(m.shell.home.mix.is_empty() && m.shell.home.top.is_empty());
        m.select_source(Channel::Spotify);
        m.refresh_home();
        let (old, stale) = mpsc::channel();
        m.shell.home.personal = Some(stale);
        m.spotify_logout();
        assert!(old.send((Default::default(), vec![])).is_err());
        assert!(m.shell.home.recent.is_empty() && m.shell.home.mix.is_empty());
        assert_eq!(m.tracks.last().unwrap().reaction, 1);
    }

    #[tokio::test]
    async fn spotify_home_quota_stops_even_across_repaints() {
        let ctx = Context::default();
        install_theme(&ctx);
        let mut m = app();
        let (account, server) =
            spotify::Spotify::mock(vec![(429, json!({"error":{"reason":"QUOTA_EXCEEDED"}}))]).await;
        m.player.spotify = Some(account);
        m.select_source(Channel::Spotify);
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                frame(&mut m, &ctx);
                if m.shell.home.loaded {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        for _ in 0..5 {
            frame(&mut m, &ctx);
        }
        assert!(
            m.shell
                .home
                .service_error
                .as_ref()
                .unwrap()
                .contains("квот")
        );
        assert!(m.shell.home.personal.is_none() && m.shell.home.pending.is_none());
        assert_eq!(server.await.unwrap().len(), 1);
    }
}
