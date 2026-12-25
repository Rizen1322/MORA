#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]
mod audio;
mod catalog;
use catalog::Catalog;
mod library;
#[rustfmt::skip]
#[path = "../../desktop-tauri/src-tauri/src/profile.rs"]
mod profile;
mod player;
mod radio;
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
    choice: radio::Choice,
    yandex_login: Option<mpsc::Receiver<catalog::yandex::Login>>,
    yandex_code: Option<(String, String)>,
    soundcloud_token: String,
    station_play: Option<(i64, Track)>,
    yandex_session: Option<String>,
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
            choice: radio::Choice {
                channel: serde_json::from_value(settings["waveSource"].clone()).unwrap_or_default(),
                ..Default::default()
            },
            yandex_login: None,
            yandex_code: None,
            station_play: None,
            yandex_session: None,
            soundcloud_token: String::new(),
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
    fn flush_history(&mut self) {
        for (play, reason) in self.player.take_history() {
            if let Some((_, track)) = self.station_play.take() {
                self.notify_station(
                    &track,
                    if matches!(reason, "transition" | "finished") {
                        "trackFinished"
                    } else {
                        "skip"
                    },
                    Some(play.played_ms as f64 / 1000.),
                );
            }
            if let Err(e) = self.store.played(&play, reason) {
                self.player.error = e.to_string()
            }
            if let Some(t) = self.tracks.iter_mut().find(|t| t.id == play.id) {
                t.last_played = play.at;
                if !play.skipped
                    && (play.played_ms > 30000 || matches!(reason, "finished" | "transition"))
                {
                    t.plays += 1
                }
            }
            self.history.insert(0, play);
            self.history.truncate(800);
        }
        let started = self.player.started;
        if started > 0
            && self
                .station_play
                .as_ref()
                .is_none_or(|(at, _)| *at != started)
        {
            if let Some(t) = self.player.current().filter(|t| t.station.is_some()) {
                let id = t.station.as_ref().map(|s| s.session.clone());
                if self.yandex_session != id {
                    self.notify_station(t, "radioStarted", None);
                    self.yandex_session = id;
                }
                self.notify_station(t, "trackStarted", None);
                self.station_play = Some((started, t.clone()));
            }
        }
    }

    fn react(&mut self, mut t: Track, value: i8) {
        if let Err(e) = self.store.react(&t.id, value) {
            self.player.error = e.to_string();
            return;
        }
        if value != 0 {
            self.notify_station(&t, if value > 0 { "like" } else { "dislike" }, None)
        }
        let now = store::now();
        if !self.tracks.iter().any(|e| e.id == t.id) {
            t.station = None;
            if let Err(e) = self.store.remember(&t) {
                self.player.error = e.to_string();
                return;
            }
            self.tracks.insert(0, t.clone());
        }
        for item in self
            .tracks
            .iter_mut()
            .chain(&mut self.results)
            .chain(&mut self.player.queue)
            .filter(|e| e.id == t.id)
        {
            item.reaction = value;
            item.liked_at = now;
        }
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
            self.preview();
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
                let tracks = if kind == Catalog::Yandex && query.trim().is_empty() {
                    catalog::yandex::favorites(&accounts).await
                } else {
                    catalog::search(kind, &query, &accounts).await
                };
                Reply::Results(tracks.map_err(|e| e.to_string()))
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
            Reply::Results(Ok(mut items)) => {
                for t in &mut items {
                    if let Some(l) = self
                        .tracks
                        .iter()
                        .find(|l| l.id == t.id || l.source == t.source)
                    {
                        t.id.clone_from(&l.id);
                        t.reaction = l.reaction;
                        t.features.clone_from(&l.features);
                    }
                }
                self.results = items;
                if self.results.is_empty() {
                    self.status = if self.page == Page::Online(Catalog::Wave) {
                        "Добавьте треки или измените настройки волны"
                    } else {
                        "Нет треков"
                    }
                    .into()
                }
            }
            Reply::Results(Err(error)) => {
                self.results.clear();
                self.status = error;
                if self.page == Page::Online(Catalog::Wave)
                    && self.choice.channel != radio::Channel::Own
                {
                    self.results = self.local_wave(&[], true);
                    if !self.results.is_empty() {
                        self.status.push_str(" · показана локальная волна")
                    }
                }
            }
        }
    }
}
impl eframe::App for Mora {
    fn on_exit(&mut self, _: Option<&eframe::glow::Context>) {
        self.save_settings();
        self.player.stop();
        self.flush_history()
    }
    fn update(&mut self, ctx: &Context, _: &mut eframe::Frame) {
        self.poll_yandex();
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
            || self.yandex_login.is_some()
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
            cc.egui_ctx.set_visuals(Visuals::dark());
            egui_extras::install_image_loaders(&cc.egui_ctx);
            Ok(Box::new(Mora::new()))
        }),
    );
    drop(_guard);
    runtime.shutdown_background();
    result
}
