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
    Spotify(Result<spotify::Page, String>, bool),
    Results(Result<Vec<Track>, String>),
}
struct Mora {
    page: Page,
    tracks: Vec<Track>,
    scan: audio::Scan,
    store: store::Store,
    wave_settings: wave::Settings,
    choice: radio::Choice,
    yandex_login: Option<mpsc::Receiver<catalog::yandex::Login>>,
    yandex_code: Option<(String, String)>,
    tuning: catalog::yandex::tuning::Tuning,
    soundcloud_token: String,
    station_play: Option<(i64, Track)>,
    yandex_session: Option<String>,
    history: Vec<wave::Play>,
    results: Vec<Track>,
    query: String,
    filter: String,
    player: Playback,
    sound_open: bool,
    sound_dirty: bool,
    preset_name: String,
    pending: Option<mpsc::Receiver<Reply>>,
    sp: spotify::Browser,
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
        Self::from_store(store, error, std::env::args_os().skip(1).map(Into::into))
    }
    fn from_store(
        store: store::Store,
        mut error: String,
        files: impl IntoIterator<Item = std::path::PathBuf>,
    ) -> Self {
        let mut tracks = store.tracks().unwrap_or_else(|e| {
            error = format!("Ошибка чтения медиатеки · {e}");
            vec![]
        });
        let history = store.history().unwrap_or_default();
        let settings = store.settings().unwrap_or_default();
        let mut player = Playback::new(&settings);
        player.error = error;
        let wave_settings = serde_json::from_value(settings["wave"].clone()).unwrap_or_default();
        for t in files.into_iter().filter_map(library::file) {
            if !tracks.iter().any(|x| x.id == t.id || x.source == t.source) {
                tracks.push(t);
            }
        }
        let mut scan = audio::Scan::default();
        for track in &tracks {
            scan.enqueue(track);
        }
        let mut app = Self {
            page: Page::Home,
            tracks,
            scan,
            wave_settings,
            choice: radio::Choice {
                channel: serde_json::from_value(settings["waveSource"].clone()).unwrap_or_default(),
                ..Default::default()
            },
            yandex_login: None,
            yandex_code: None,
            tuning: Default::default(),
            station_play: None,
            yandex_session: None,
            soundcloud_token: String::new(),
            history,
            store,
            player,
            sound_open: false,
            sound_dirty: false,
            preset_name: String::new(),
            results: vec![],
            query: String::new(),
            filter: String::new(),
            pending: None,
            sp: spotify::Browser::new(settings["spotifyAutoLogin"] == true),
            status: String::new(),
        };
        if app.sp.restore {
            app.spotify_login(true);
        }
        app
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
        if page == Page::Spotify {
            self.sp.previous.clear();
            self.sp.collections.clear();
            self.sp.cursor = None;
            if self.player.spotify.is_some() {
                self.request();
            }
        } else if page == Page::Online(Catalog::Wave) {
            self.request();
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
        if page == Page::Spotify {
            if self.player.spotify.is_some() {
                self.sp.previous.clear();
                self.browse_spotify(
                    spotify::View::query(self.sp.kind, &self.query),
                    false,
                    false,
                );
            } else {
                self.spotify_login(false);
            }
            return;
        }
        let Page::Online(kind) = page else { return };
        self.status = "Загрузка…".into();
        let query = self.query.clone();
        let accounts = self.store.accounts.clone();
        let (tx, rx) = mpsc::channel();
        self.pending = Some(rx);
        tokio::spawn(async move {
            let tracks = if kind == Catalog::Yandex && query.trim().is_empty() {
                catalog::yandex::favorites(&accounts).await
            } else {
                catalog::search(kind, &query, &accounts).await
            };
            let _ = tx.send(Reply::Results(tracks.map_err(|e| e.to_string())));
        });
    }
    fn apply_local_state(&self, items: &mut [Track]) {
        for t in items {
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
    }
    fn poll(&mut self) {
        let slot = &mut self.pending;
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
            Reply::Spotify(Ok(items), more) => self.show_spotify(items, more),
            Reply::Spotify(Err(message), _) => self.status = message,
            Reply::Results(Ok(mut items)) => {
                self.apply_local_state(&mut items);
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
        self.poll_spotify();
        self.poll_yandex();
        self.poll();
        self.refill_wave();
        if let Some(index) = self.player.tick(&self.store, &mut self.tracks) {
            self.recover_unavailable(index);
        }
        self.flush_history();
        if self.scan.remaining() > 0 {
            let decks = self
                .player
                .queue
                .get(self.player.index..)
                .unwrap_or_default();
            if let Err(e) =
                self.scan
                    .tick(&mut self.tracks, &decks[..decks.len().min(2)], &self.store)
            {
                self.player.error = e.to_string();
            }
            ctx.request_repaint_after(Duration::from_millis(200));
        }
        let files = ctx.input(|i| i.raw.dropped_files.clone());
        for f in files {
            if let Some(track) = f.path.and_then(library::file) {
                if self.tracks.iter().any(|t| t.source == track.source) {
                    continue;
                }
                if let Err(e) = self.store.remember(&track) {
                    self.player.error = e.to_string()
                }
                self.scan.enqueue(&track);
                self.tracks.insert(0, track);
                self.navigate(Page::Home)
            }
        }
        if !ctx.wants_keyboard_input() && ctx.input(|i| i.key_pressed(Key::Space)) {
            self.player.toggle()
        }
        self.draw(ctx);
        if self.sound_open {
            self.sound_panel(ctx);
        }
        if self.pending.is_some()
            || self.yandex_login.is_some()
            || self.tuning.loading()
            || self.sp.busy()
            || self.player.loading()
            || !self.player.paused
        {
            ctx.request_repaint_after(Duration::from_millis(100))
        } else if self.player.spotify.is_some() {
            ctx.request_repaint_after(Duration::from_millis(300))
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
            cc.egui_ctx.set_theme(Theme::Dark);
            egui_extras::install_image_loaders(&cc.egui_ctx);
            Ok(Box::new(Mora::new()))
        }),
    );
    drop(_guard);
    runtime.shutdown_background();
    result
}
