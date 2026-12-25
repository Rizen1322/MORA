#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]
mod catalog;
use catalog::Catalog;
mod library;
#[rustfmt::skip]
#[path = "../../desktop-tauri/src-tauri/src/profile.rs"]
mod profile;
mod player;
mod spotify;
mod ui;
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
    Results(Page, Option<Vec<Track>>),
}
struct Mora {
    page: Page,
    tracks: Vec<Track>,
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
        let mut player = Playback {
            volume: 0.7,
            paused: true,
            ..Default::default()
        };
        let mut tracks = vec![];
        if let Err(e) = &dir {
            player.error = e.clone()
        }
        if let Some(dir) = dir
            .ok()
            .flatten()
            .filter(|d| d.join("automix.sqlite").exists())
        {
            match library::library(&dir) {
                Ok(t) => tracks = t,
                Err(e) => player.error = format!("Ошибка чтения медиатеки · {e}"),
            }
        }
        tracks.extend(
            std::env::args_os()
                .skip(1)
                .filter_map(|s| library::file(s.into())),
        );
        Self {
            page: Page::Home,
            tracks,
            player,
            results: vec![],
            query: String::new(),
            filter: String::new(),
            pending: None,
            login: None,
            status: String::new(),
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
        let token = self.player.spotify.as_ref().map(|s| s.token.clone());
        self.status = if token.is_some() || page != Page::Spotify {
            "Загрузка…"
        } else {
            "Завершите вход в браузере"
        }
        .into();
        let query = self.query.clone();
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
                Reply::Results(page, catalog::search(kind, query).await.ok())
            } else {
                match token {
                    Some(t) => Reply::Results(page, spotify::search(t, query).await.ok()),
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
            Reply::Results(_, Some(items)) => {
                self.results = items;
                if self.results.is_empty() {
                    self.status = "Нет треков".into()
                }
            }
            Reply::Results(page, None) => {
                self.results.clear();
                if page == Page::Online(Catalog::Wave) && !self.tracks.is_empty() {
                    self.results = library::wave(&self.tracks, self.player.current());
                    self.status = "Локальная подборка · сервер MORA недоступен".into();
                    return;
                }
                self.status = if page == Page::Spotify {
                    "Spotify не вернул треки. Попробуйте войти снова."
                } else {
                    "Проверьте локальный сервер MORA и подключение источника."
                }
                .into()
            }
        }
    }
}
impl eframe::App for Mora {
    fn update(&mut self, ctx: &Context, _: &mut eframe::Frame) {
        self.poll();
        self.player.tick();
        let files = ctx.input(|i| i.raw.dropped_files.clone());
        for f in files {
            if let Some(track) = f.path.and_then(library::file) {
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
            || self.player.loading.is_some()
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
