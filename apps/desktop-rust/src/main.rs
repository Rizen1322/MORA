#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]
mod audio;
mod catalog;
use catalog::Catalog;
mod library;
#[rustfmt::skip]
#[path = "../../desktop-tauri/src-tauri/src/profile.rs"]
mod profile;
mod player;
mod spotify;
mod store;
mod ui;
mod wave;
use eframe::egui::*;
use library::Track;
use player::Playback;
use std::{sync::mpsc, time::Duration};

#[derive(PartialEq, Clone, Copy)]
enum Page {
    Home,
    Library,
    Favorites,
    Spotify,
    Online(Catalog),
    Queue,
}
enum Reply {
    Login(Option<spotify::Spotify>),
    Results(Result<Vec<Track>, String>),
}
struct Mora {
    page: Page,
    tracks: Vec<Track>,
    store: store::Store,
    wave_settings: wave::Settings,
    history: Vec<wave::Play>,
    results: Vec<Track>,
    query: String,
    filter: String,
    player: Playback,
    pending: Option<mpsc::Receiver<Reply>>,
    login: Option<mpsc::Receiver<Reply>>,
    status: String,
}
impl Mora {
    fn new() -> Self {
        let dir = library::data_dir();
        let mut error = String::new();
        let store = dir
            .map_err(anyhow::Error::msg)
            .and_then(store::Store::open)
            .unwrap_or_else(|e| {
                error = format!("Профиль недоступен. Настройки не сохраняются · {e}");
                store::Store::open(None).expect("in-memory profile")
            });
        let mut tracks = store.tracks().unwrap_or_else(|e| {
            error = format!("Ошибка чтения медиатеки · {e}");
            vec![]
        });
        let history = store.history().unwrap_or_default();
        let settings = store.settings().unwrap_or_default();
        let mut player = Playback::new(&settings);
        player.error = error;
        let wave_settings = serde_json::from_value(settings["wave"].clone()).unwrap_or_default();
        tracks.extend(
            std::env::args_os()
                .skip(1)
                .filter_map(|s| library::file(s.into())),
        );
        Self {
            page: Page::Home,
            tracks,
            wave_settings,
            history,
            store,
            player,
            results: vec![],
            query: String::new(),
            filter: String::new(),
            pending: None,
            login: None,
            status: String::new(),
        }
    }
    fn recommend(&self, session: &[String], current: Option<&Track>) -> Vec<Track> {
        let ctx = wave::Context {
            settings: &self.wave_settings,
            history: &self.history,
            current: current.map(|t| t.id.as_str()),
            session,
            exclude: &[],
            now: store::now(),
        };
        wave::recommend(&self.tracks, ctx, 6, rand::random)
            .into_iter()
            .map(|p| {
                let mut t = self.tracks[p.index].clone();
                t.reason = format!("{} · {:.3}", p.reasons.join(", "), p.score);
                t
            })
            .collect()
    }
    fn flush_history(&mut self) {
        for (play, reason) in self.player.take_history() {
            if let Err(e) = self.store.played(&play, reason) {
                self.player.error = e.to_string()
            }
            if !play.skipped
                && (play.played_ms > 30000 || matches!(reason, "finished" | "transition"))
            {
                if let Some(t) = self.tracks.iter_mut().find(|t| t.id == play.id) {
                    t.plays += 1
                }
            }
            self.history.insert(0, play);
            self.history.truncate(800);
        }
    }
    fn refill_wave(&mut self) {
        if !self.player.wave || self.player.queue.len().saturating_sub(self.player.index) > 2 {
            return;
        }
        let session: Vec<_> = self
            .player
            .queue
            .iter()
            .rev()
            .take(200)
            .rev()
            .map(|t| t.id.clone())
            .collect();
        let next = self.recommend(&session, self.player.queue.last());
        self.player.queue.extend(next);
    }
    fn navigate(&mut self, page: Page) {
        if page == self.page {
            return;
        }
        self.page = page;
        self.results.clear();
        self.query.clear();
        self.filter.clear();
        self.status.clear();
        self.pending = None;
        if page == Page::Online(Catalog::Wave)
            || (page == Page::Spotify && (self.player.spotify.is_some() || self.login.is_some()))
        {
            self.request()
        }
    }
    fn request(&mut self) {
        if self.pending.is_some() {
            return;
        }
        let page = self.page;
        if page == Page::Online(Catalog::Wave) {
            self.results = self.recommend(&[], self.player.current());
            self.status = if self.results.is_empty() {
                "Добавьте треки в медиатеку".into()
            } else {
                String::new()
            };
            return;
        }
        let token = self.player.spotify.as_ref().map(|s| s.token.clone());
        self.status = if token.is_some() || page != Page::Spotify {
            "Загрузка…"
        } else {
            "Завершите вход в браузере"
        }
        .into();
        let query = self.query.clone();
        let accounts = self.store.accounts.clone();
        let (tx, rx) = mpsc::channel();
        if page == Page::Spotify && token.is_none() {
            if self.login.is_some() {
                return;
            }
            self.login = Some(rx);
        } else {
            self.pending = Some(rx)
        }
        tokio::spawn(async move {
            let reply = if let Page::Online(kind) = page {
                Reply::Results(
                    catalog::search(kind, &query, &accounts)
                        .await
                        .map_err(|e| e.to_string()),
                )
            } else {
                match token {
                    Some(t) => Reply::Results(
                        spotify::search(t, query)
                            .await
                            .map_err(|_| "Spotify не вернул треки. Проверьте вход.".to_string()),
                    ),
                    None => Reply::Login(spotify::login().await.ok()),
                }
            };
            let _ = tx.send(reply);
        });
    }
    fn poll(&mut self) {
        let logging_in = self.page == Page::Spotify && self.login.is_some();
        let slot = if logging_in {
            &mut self.login
        } else {
            &mut self.pending
        };
        let Some(rx) = slot else { return };
        let reply = match rx.try_recv() {
            Ok(reply) => reply,
            Err(mpsc::TryRecvError::Empty) => return,
            Err(_) => {
                *slot = None;
                self.status = "Подключение прервано".into();
                return;
            }
        };
        *slot = None;
        self.status.clear();
        match reply {
            Reply::Login(Some(sp)) => {
                self.player.spotify = Some(sp);
                self.request()
            }
            Reply::Login(None) => {
                self.status = "Не удалось войти. Проверьте подключение и подписку Premium.".into()
            }
            Reply::Results(Ok(items)) => {
                self.results = items;
                if self.results.is_empty() {
                    self.status = "Нет треков".into()
                }
            }
            Reply::Results(Err(error)) => {
                self.results.clear();
                self.status = error;
            }
        }
    }
}
impl eframe::App for Mora {
    fn on_exit(&mut self, _: Option<&eframe::glow::Context>) {
        self.player.stop();
        self.flush_history()
    }
    fn update(&mut self, ctx: &Context, _: &mut eframe::Frame) {
        self.poll();
        self.refill_wave();
        self.player.tick(&self.store, &mut self.tracks);
        self.flush_history();
        let files = ctx.input(|i| i.raw.dropped_files.clone());
        for f in files {
            if let Some(track) = f.path.and_then(library::file) {
                if self.tracks.iter().any(|t| t.source == track.source) {
                    continue;
                }
                if let Err(e) = self.store.remember(&track) {
                    self.player.error = e.to_string()
                }
                self.tracks.insert(0, track);
                self.navigate(Page::Home)
            }
        }
        if !ctx.wants_keyboard_input() && ctx.input(|i| i.key_pressed(Key::Space)) {
            self.player.toggle()
        }
        self.draw(ctx);
        if self.pending.is_some()
            || (self.page == Page::Spotify && self.login.is_some())
            || self.player.loading()
            || !self.player.paused
        {
            ctx.request_repaint_after(Duration::from_millis(100))
        }
    }
}
fn main() -> eframe::Result {
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let _guard = runtime.enter();
    let viewport = ViewportBuilder::default()
        .with_inner_size([1240., 780.])
        .with_min_inner_size([900., 600.])
        .with_icon(
            eframe::icon_data::from_png_bytes(include_bytes!("../../web/public/logo-mark.png"))
                .unwrap(),
        );
    let result = eframe::run_native(
        "MORA",
        eframe::NativeOptions {
            viewport,
            ..Default::default()
        },
        Box::new(|cc| {
            let mut fonts = FontDefinitions::default();
            egui_phosphor::add_to_fonts(&mut fonts, egui_phosphor::Variant::Regular);
            cc.egui_ctx.set_fonts(fonts);
            egui_extras::install_image_loaders(&cc.egui_ctx);
            Ok(Box::new(Mora::new()))
        }),
    );
    drop(_guard);
    runtime.shutdown_background();
    result
}
