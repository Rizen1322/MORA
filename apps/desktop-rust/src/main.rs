#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]
mod audio;
mod catalog;
mod credentials;
mod discord;
mod downloads;
pub mod i18n;
mod instance;
use catalog::{Catalog, soundcloud};
mod library;
mod lyrics;
#[rustfmt::skip]
#[path = "../../desktop-tauri/src-tauri/src/profile.rs"]
mod profile;
mod player;
mod radio;
mod room;
mod scrobble;
mod spotify;
mod store;
mod transport;
mod ui;
#[cfg(any(windows, test))]
mod update;
mod wave;
use eframe::egui::*;
use library::Track;
use player::Playback;
use std::{sync::mpsc, time::Duration};

#[derive(PartialEq, Eq, Clone, Copy, Hash, Debug)]
enum Page {
    Home,
    Search,
    Library,
    Favorites,
    Stats,
    Room,
    Settings,
    Import,
    Spotify,
    Online(Catalog),
}
enum Reply {
    SoundCloud(Result<soundcloud::Page, String>),
    YandexPlaylists(Result<Vec<catalog::Playlist>, String>),
    YandexLikes(Result<catalog::yandex::LikesPage, String>, bool),
    Spotify(Result<spotify::Page, String>, bool),
    Results(Result<Vec<Track>, String>),
}
struct QueueSave {
    id: Option<String>,
    index: usize,
    len: usize,
    pos: f32,
    paused: bool,
    repeat: spotify::Repeat,
    at: std::time::Instant,
}

struct Mora {
    close_to_tray: bool,
    auto_update: bool,
    #[cfg(windows)]
    tray: Option<ui::tray::Tray>,
    #[cfg(windows)]
    updates: update::Updates,
    page: Page,
    shell: ui::Shell,
    instance: Option<instance::Instance>,
    tracks: library::TrackList,
    lists: ui::Lists,
    lyrics: ui::Lyrics,
    scan: audio::Scan,
    imports: std::collections::VecDeque<library::Import>,
    picker: Option<mpsc::Receiver<Vec<std::path::PathBuf>>>,
    queue_saved: QueueSave,
    store: store::Store,
    wave_settings: wave::Settings,
    choice: radio::Choice,
    ya_account: catalog::yandex::account::Authorization,
    online_playlists: Vec<catalog::Playlist>,
    sc_next: Option<soundcloud::Cursor>,
    yandex_likes: Option<catalog::yandex::Likes>,
    #[cfg(any(windows, test))]
    migration: credentials::Migration,
    ya_login: credentials::Login,
    sc_login: credentials::Login,
    subsonic_login: credentials::Login,
    server: catalog::subsonic::Server,
    tuning: catalog::yandex::tuning::Tuning,
    soundcloud_token: String,
    feedback: catalog::yandex::Feedback,
    yandex_sync: catalog::yandex::Reactions,
    history: Vec<wave::Play>,
    results: library::TrackList,
    query: String,
    filter: String,
    player: Playback,
    transport: Option<transport::Transport>,
    discord: discord::Presence,
    discord_voice: discord::VoiceSettings,
    #[cfg(feature = "discord-voice")]
    discord_bot: discord::bot::Bot,
    scrobbler: scrobble::Scrobbler,
    sound_open: bool,
    sound_dirty: bool,
    preset_name: Option<String>,
    pending: Option<mpsc::Receiver<Reply>>,
    preview_task: Option<tokio::task::JoinHandle<()>>,
    sp: spotify::Browser,
    status: String,
    last_frame: std::time::Instant,
}
impl Mora {
    fn new() -> Self {
        let dir = library::data_dir();
        let mut error = String::new();
        let store = dir
            .map_err(anyhow::Error::msg)
            .and_then(store::Store::open)
            .unwrap_or_else(|e| {
                error = crate::i18n::format_tr!("Профиль недоступен. Настройки не сохраняются · {e}", "Profile unavailable. Settings will not be saved · {e}");
                store::Store::open(None).expect("in-memory profile")
            });
        Self::from_store(store, error, std::env::args_os().skip(1).map(Into::into))
    }
    fn from_store(
        store: store::Store,
        mut error: String,
        files: impl IntoIterator<Item = std::path::PathBuf>,
    ) -> Self {
        // Apply the saved language before creating startup messages and loading tracks.
        let settings = store.settings().unwrap_or_default();
        let shell = ui::Shell::new(&store, &settings);
        let mut tracks = store.tracks().unwrap_or_else(|e| {
            error = crate::i18n::format_tr!("Ошибка чтения медиатеки · {e}", "Could not read library · {e}");
            vec![]
        });
        let history = store.history().unwrap_or_default();
        let mut player = Playback::new(&settings);
        player.error = error;
        let wave_settings = serde_json::from_value(settings["wave"].clone()).unwrap_or_default();
        let (folders, files): (Vec<_>, Vec<_>) = files.into_iter().partition(|p| p.is_dir());
        for t in files
            .into_iter()
            .filter_map(|path| library::file(path, store.dir.as_deref(), None))
        {
            if !tracks.iter().any(|x| x.id == t.id || x.source == t.source) {
                tracks.push(t);
            }
        }
        if let Err(e) = store.restore_queue(&mut player, &tracks) {
            player.error = crate::i18n::format_tr!("Не удалось открыть очередь · {e}", "Could not open queue · {e}");
        }
        let mut scan = audio::Scan::default();
        scan.power.only_idle = settings["analysis"]["onlyWhenIdle"] != false;
        let mut imports = std::collections::VecDeque::new();
        if !folders.is_empty() {
            imports.push_back(library::Import::start(folders, store.dir.clone(), &tracks));
        }
        for track in &tracks {
            scan.enqueue(track);
        }
        let discord_voice = discord::VoiceSettings::new(&settings["discordBot"]);
        let auto_update = settings["autoUpdate"] != false;
        let mut app = Self {
            close_to_tray: settings["closeToTray"] != false,
            auto_update,
            #[cfg(windows)]
            tray: None,
            #[cfg(windows)]
            updates: update::Updates::new(auto_update),
            page: Page::Home,
            shell,
            instance: None,
            tracks: tracks.into(),
            lists: Default::default(),
            lyrics: Default::default(),
            scan,
            imports,
            picker: None,
            queue_saved: QueueSave {
                id: None,
                index: 0,
                len: 0,
                pos: -1.,
                paused: true,
                repeat: Default::default(),
                at: std::time::Instant::now(),
            },
            wave_settings,
            choice: radio::Choice {
                channel: serde_json::from_value(settings["waveSource"].clone()).unwrap_or_default(),
                ..Default::default()
            },
            ya_account: Default::default(),
            online_playlists: vec![],
            sc_next: None,
            yandex_likes: None,
            #[cfg(any(windows, test))]
            migration: Default::default(),
            ya_login: credentials::Login::new(
                "yandex",
                settings["yandexAutoLogin"] == true,
                &store.accounts.yandex,
            ),
            sc_login: credentials::Login::new(
                "soundcloud",
                settings["soundcloudAutoLogin"] == true,
                &store.accounts.soundcloud,
            ),
            subsonic_login: credentials::Login::new(
                "subsonic",
                settings["subsonicAutoLogin"] == true,
                &store.accounts.subsonic,
            ),
            server: Default::default(),
            tuning: Default::default(),
            feedback: catalog::yandex::Feedback::new(settings["yandex"]["waveFeedback"] != false),
            yandex_sync: Default::default(),
            soundcloud_token: String::new(),
            history,
            store,
            player,
            transport: None,
            discord: discord::Presence::new(&settings["desktop"]),
            #[cfg(feature = "discord-voice")]
            discord_bot: discord::bot::Bot::new(&discord_voice),
            discord_voice,
            scrobbler: scrobble::Scrobbler::new(&settings["scrobble"]),
            sound_open: false,
            sound_dirty: false,
            preset_name: None,
            results: Default::default(),
            query: String::new(),
            filter: String::new(),
            pending: None,
            preview_task: None,
            sp: spotify::Browser::new(
                settings["spotifyAutoLogin"] == true,
                settings["spotifyClientId"].as_str().unwrap_or_default(),
            ),
            status: String::new(),
            last_frame: std::time::Instant::now(),
        };
        #[cfg(any(windows, test))]
        {
            app.migration = credentials::Migration::new(&app);
        }
        if app.sp.restore {
            app.spotify_login(true);
        }
        if app.player.uncensored && app.store.accounts.yandex.is_some() {
            catalog::yandex::uncensored::warm(app.store.dir.clone());
        }
        app
    }
    fn choose_music(&mut self, ctx: &Context, folders: bool) {
        if self.picker.is_some() {
            return;
        }
        let (tx, rx) = mpsc::channel();
        self.picker = Some(rx);
        let ctx = ctx.clone();
        tokio::spawn(async move {
            let dialog = rfd::AsyncFileDialog::new().set_title(crate::i18n::tr("Добавить в медиатеку MORA", "Add to MORA library"));
            let selection = if folders {
                dialog.pick_folders().await
            } else {
                dialog
                    .add_filter(crate::i18n::tr("Музыка", "Music"), library::EXTENSIONS)
                    .pick_files()
                    .await
            };
            let _ = tx.send(
                selection
                    .into_iter()
                    .flatten()
                    .map(|f| f.path().to_owned())
                    .collect(),
            );
            ctx.request_repaint();
        });
    }

    fn flush_history(&mut self) {
        for (play, reason, track) in self.player.take_history() {
            self.scrobbler.finish(&self.store, &track, &play, reason);
            self.feedback
                .finish(&self.store.accounts, play.at, reason, play.played_ms);
            if let Err(e) = self.store.played(&play, reason) {
                self.player.error = e.to_string()
            }
            if !matches!(track.source, library::Source::File(_)) {
                self.remember_track(&track, false);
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
        self.feedback.start(
            &self.store.accounts,
            self.player.started,
            self.player.current(),
        );
    }

    fn remember_track(&mut self, t: &Track, save: bool) -> bool {
        let known = self.tracks.iter().find(|e| e.id == t.id);
        if known.is_some_and(|e| !save || !e.unsaved) {
            return true;
        }
        let mut item = known.unwrap_or(t).clone();
        item.clear_queue_context();
        item.unsaved = !save;
        item.added_at = store::now();
        if let Err(e) = self.store.remember(&item) {
            self.player.error = e.to_string();
            return false;
        }
        self.tracks.retain(|e| e.id != t.id);
        self.tracks.insert(0, item);
        true
    }

    fn react(&mut self, t: Track, value: i8) {
        self.shell.home_stamp = None;
        if !self.remember_track(&t, value > 0) {
            return;
        }
        if let Err(e) = self.store.react(&t.id, value) {
            self.player.error = e.to_string();
            return;
        }
        if value != 0 {
            self.feedback.reaction(&self.store.accounts, &t, value > 0)
        }
        if let Err(e) = self.yandex_sync.enqueue(&self.store, &t.source, value) {
            self.player.error = e.to_string();
        }
        let now = store::now();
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
        if page == Page::Spotify && self.player.spotify.is_none() {
            return self.connect_spotify();
        }
        if page == self.page {
            return;
        }
        self.switch_page(page);
        if page == Page::Spotify && self.player.spotify.is_some()
            || page == Page::Online(Catalog::Wave)
            || page == Page::Online(Catalog::Yandex) && self.store.accounts.yandex.is_some()
        {
            self.request();
        }
    }
    fn select_source(&mut self, channel: radio::Channel) {
        if self.choice.channel != channel {
            self.choice = radio::Choice {
                channel,
                ..Default::default()
            };
            self.reset_home_source();
            self.save_settings();
        }
    }

    fn switch_page(&mut self, page: Page) {
        self.sp.cancel_catalog();
        self.cancel_preview();
        if page == Page::Home {
            self.refresh_spotify_home();
        }
        self.begin_navigation(page);
        self.page = page;
        self.sp.importing = None;
        self.sp.references = None;
        self.lists.view = Default::default();
        self.sc_next = None;
        self.yandex_likes = None;
        self.online_playlists.clear();
        self.results.clear();
        self.query.clear();
        self.filter.clear();
        self.status.clear();
        self.pending = None;
        if page == Page::Spotify {
            self.sp.previous.clear();
            self.sp.collections.clear();
            self.sp.cursor = None;
        }
    }
    fn yandex_library(&mut self) {
        self.yandex_likes = None;
        let accounts = self.store.accounts.clone();
        let (tx, rx) = mpsc::channel();
        self.pending = Some(rx);
        self.query.clear();
        self.results.clear();
        self.online_playlists.clear();
        self.status = crate::i18n::tr("Загрузка плейлистов…", "Loading playlists…").into();
        tokio::spawn(async move {
            let loaded = catalog::yandex::playlists(&accounts)
                .await
                .map_err(|e| e.to_string());
            let _ = tx.send(Reply::YandexPlaylists(loaded));
        });
    }

    fn browse_soundcloud(&mut self, view: soundcloud::View) {
        let Some(token) = self.store.accounts.soundcloud.clone() else {
            self.status = crate::i18n::tr("Войдите в SoundCloud", "Sign in to SoundCloud").into();
            return;
        };
        if !matches!(view, soundcloud::View::More(_)) {
            self.sc_next = None;
            self.results.clear();
            self.online_playlists.clear();
            if !matches!(view, soundcloud::View::Query(_)) {
                self.query.clear()
            }
        }
        let (tx, rx) = mpsc::channel();
        self.pending = Some(rx);
        self.status = crate::i18n::tr("Загрузка…", "Loading…").into();
        tokio::spawn(async move {
            let result = soundcloud::browse(token, view)
                .await
                .map_err(|e| e.to_string());
            let _ = tx.send(Reply::SoundCloud(result));
        });
    }

    fn request(&mut self) {
        if self.pending.is_some() && self.page != Page::Spotify {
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
                    spotify::View::search(self.sp.kind, &self.query),
                    false,
                    false,
                );
            } else {
                self.connect_spotify();
            }
            return;
        }
        let Page::Online(kind) = page else { return };
        self.online_playlists.clear();
        self.yandex_likes = None;
        if kind == Catalog::SoundCloud && self.store.accounts.soundcloud.is_some() {
            let query = self.query.trim().chars().take(500).collect::<String>();
            self.browse_soundcloud(if query.is_empty() {
                soundcloud::View::Likes
            } else {
                soundcloud::View::Query(query)
            });
            return;
        }
        if kind == Catalog::Yandex {
            return self.request_yandex();
        }
        self.status = crate::i18n::tr("Загрузка…", "Loading…").into();
        let query = self.query.clone();
        let accounts = self.store.accounts.clone();
        let (tx, rx) = mpsc::channel();
        self.pending = Some(rx);
        tokio::spawn(async move {
            let tracks = catalog::search(kind, &query, &accounts).await;
            let _ = tx.send(Reply::Results(tracks.map_err(|e| e.to_string())));
        });
    }
    fn apply_local_state(&self, items: &mut [Track]) {
        if items.is_empty() {
            return;
        }
        let mut ids = std::collections::HashMap::with_capacity(self.tracks.len());
        let mut recordings = std::collections::HashMap::with_capacity(self.tracks.len());
        for local in &self.tracks {
            ids.entry(local.id.as_str()).or_insert(local);
            recordings.entry(local.source.recording()).or_insert(local);
        }
        for t in items {
            if let Some(l) = ids
                .get(t.id.as_str())
                .or_else(|| recordings.get(&t.source.recording()))
            {
                t.id.clone_from(&l.id);
                t.reaction = l.reaction;
                t.features.clone_from(&l.features);
                if l.cached.is_some() && l.source.same_recording(&t.source) {
                    t.cached.clone_from(&l.cached);
                    t.downloaded = l.downloaded;
                    t.hash.clone_from(&l.hash);
                }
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
                self.sp.importing = None;
                self.status = crate::i18n::tr("Подключение прервано", "Connection interrupted").into();
                return;
            }
        };
        *slot = None;
        self.status.clear();
        match reply {
            Reply::SoundCloud(Ok(mut page)) => {
                self.apply_local_state(&mut page.tracks);
                self.sc_next = page.next;
                self.results.extend(page.tracks);
                self.online_playlists.extend(page.lists);
                if self.results.is_empty() && self.online_playlists.is_empty() {
                    self.status = crate::i18n::tr("Нет доступных записей", "No tracks available").into();
                }
            }
            Reply::SoundCloud(Err(message)) => self.status = message,
            Reply::YandexLikes(Ok(page), import) => self.show_yandex_likes(page, import),
            Reply::YandexLikes(Err(message), _) => self.status = message,
            Reply::YandexPlaylists(Ok(lists)) => {
                if lists.is_empty() {
                    self.status = crate::i18n::tr("Нет плейлистов", "No playlists").into()
                }
                self.online_playlists = lists;
            }
            Reply::YandexPlaylists(Err(message)) => self.status = message,
            Reply::Spotify(Ok(items), more) => self.show_spotify(items, more),
            Reply::Spotify(Err(message), _) => {
                self.sp.importing = None;
                self.status = message;
            }
            Reply::Results(Ok(mut items)) => {
                self.apply_local_state(&mut items);
                *self.results = items;
                if self.results.is_empty() {
                    self.status = if self.page == Page::Online(Catalog::Wave) {
                        crate::i18n::tr("Добавьте треки или измените настройки волны", "Add tracks or adjust My Wave settings")
                    } else {
                        crate::i18n::tr("Нет треков", "No tracks")
                    }
                    .into()
                }
            }
            Reply::Results(Err(error)) => {
                self.results.clear();
                self.status = error;
                if self.page == Page::Online(Catalog::Wave)
                    && self.choice.channel != radio::Channel::Own
                    && self.choice.channel.allows_offline_fallback(self.shell.offline_fallback)
                {
                    *self.results = self.local_wave(&[], true);
                    if !self.results.is_empty() {
                        self.status.push_str(crate::i18n::tr(" · показана локальная волна", " · showing local Wave"))
                    }
                }
            }
        }
    }
    pub(crate) fn maybe_save_queue(&mut self, force: bool) {
        if self.player.audition.is_some() {
            return;
        }
        let id = self.player.current().map(|t| t.id.as_str());
        let index = self.player.index;
        let len = self.player.queue.len();
        let pos = self.player.pos;
        let paused = self.player.paused;
        let repeat = self.player.repeat;
        let prev = &self.queue_saved;
        let elapsed = prev.at.elapsed();
        let meta_changed = self.player.queue_dirty
            || prev.id.as_deref() != id
            || prev.index != index
            || prev.len != len
            || prev.paused != paused
            || prev.repeat != repeat;
        let should_save = force
            || (meta_changed && elapsed >= Duration::from_millis(400))
            || ((pos - prev.pos).abs() >= 3.0 && elapsed >= Duration::from_secs(5));
        if !should_save {
            return;
        }
        if self.store.save_queue(&self.player, &self.tracks).is_ok() {
            self.queue_saved = QueueSave {
                id: id.map(str::to_owned),
                index,
                len,
                pos,
                paused,
                repeat,
                at: std::time::Instant::now(),
            };
            self.player.queue_dirty = false;
        }
    }
}
impl eframe::App for Mora {
    fn on_exit(&mut self, _: Option<&eframe::glow::Context>) {
        self.shell.room.leave_now(false);
        self.save_settings();
        #[cfg(feature = "discord-voice")]
        self.discord_bot.stop();
        self.discord.close();
        self.maybe_save_queue(true);
        self.player.stop();
        self.flush_history()
    }
    fn update(&mut self, ctx: &Context, _: &mut eframe::Frame) {
        #[cfg(windows)]
        self.tray_events(ctx);
        self.media_keys(ctx);
        self.poll_folder_watch(ctx);
        self.poll_accounts();
        #[cfg(feature = "discord-voice")]
        {
            if self
                .discord_bot
                .poll(&mut self.discord_voice, &mut self.player)
            {
                self.save_settings();
            }
            if self.discord_bot.running() || self.discord_bot.busy() {
                ctx.request_repaint_after(Duration::from_millis(200));
            }
        }
        self.poll_spotify();
        self.poll_yandex();
        if let Err(e) = self.yandex_sync.poll(&self.store) {
            self.player.error = e.to_string();
        } else {
            self.poll_yandex_sources(ctx);
        }
        self.poll();
        self.poll_downloads(ctx);
        self.poll_playlist_sync(ctx);
        self.refill_wave();
        self.maybe_save_queue(false);
        if let Some(index) = self.player.tick(&self.store, &mut self.tracks) {
            self.recover_unavailable(index);
        }
        self.poll_room(ctx);
        self.flush_history();
        if self.scrobbler.poll(&self.store, &self.player) {
            self.save_settings();
        }
        if self.scan.remaining() > 0 {
            let allow_new = self.scan.power.allowed(ctx.input(|i| !i.events.is_empty()));
            let decks = self
                .player
                .queue
                .get(self.player.index..)
                .filter(|_| self.player.local.is_some())
                .unwrap_or_default();
            if let Err(e) = self.scan.tick(
                &mut self.tracks,
                &decks[..decks.len().min(2)],
                &self.store,
                allow_new,
            ) {
                self.player.error = e.to_string();
            }
            ctx.request_repaint_after(if self.scan.busy() {
                Duration::from_millis(200)
            } else {
                Duration::from_secs(5)
            });
        }
        let shortcuts = !self.commands_open() && !self.shell.editing();
        if shortcuts
            && ctx.input_mut(|i| i.consume_key(Modifiers::COMMAND | Modifiers::SHIFT, Key::O))
        {
            self.choose_music(ctx, true);
        } else if shortcuts && ctx.input_mut(|i| i.consume_key(Modifiers::COMMAND, Key::O)) {
            self.choose_music(ctx, false);
        }
        let mut files: Vec<_> = ctx.input(|i| {
            i.raw
                .dropped_files
                .iter()
                .filter_map(|f| f.path.clone())
                .collect()
        });
        if let Some(instance) = &self.instance {
            let mut temporary = vec![];
            for paths in instance.launches.try_iter() {
                #[cfg(windows)]
                if let Some(tray) = &mut self.tray {
                    tray.restore();
                }
                ctx.send_viewport_cmd(ViewportCommand::Visible(true));
                ctx.send_viewport_cmd(ViewportCommand::Minimized(false));
                ctx.send_viewport_cmd(ViewportCommand::Focus);
                for path in paths {
                    if path.is_dir() {
                        files.push(path);
                    } else {
                        temporary.push(path);
                    }
                }
            }
            if !temporary.is_empty() {
                let mut job =
                    library::Import::start(temporary, self.store.dir.clone(), &self.tracks);
                job.temporary = true;
                self.imports.push_back(job);
                self.navigate(Page::Home);
            }
        }
        if let Some(rx) = &self.picker {
            match rx.try_recv() {
                Ok(selected) => {
                    files.extend(selected);
                    self.picker = None
                }
                Err(mpsc::TryRecvError::Disconnected) => self.picker = None,
                _ => {}
            }
        }
        if !files.is_empty() {
            self.imports.push_back(library::Import::start(
                files,
                self.store.dir.clone(),
                &self.tracks,
            ));
            self.navigate(Page::Home);
        }
        if let Some(job) = self.imports.front_mut() {
            let (mut batch, done) = job.poll();
            if !batch.is_empty() {
                let ids: std::collections::HashSet<_> = self.tracks.iter().map(|t| &t.id).collect();
                let recordings: std::collections::HashSet<_> = self
                    .tracks
                    .iter()
                    .filter(|t| t.available && matches!(t.source, library::Source::File(_)))
                    .map(|t| &t.hash)
                    .collect();
                batch.retain(|t| !ids.contains(&t.id) && !recordings.contains(&t.hash));
                if !job.temporary
                    && let Err(e) = self.store.remember_files(&batch, job.at)
                {
                    self.player.error = e.to_string();
                }
                for track in &mut batch {
                    track.added_at = job.at;
                    self.scan.enqueue(track);
                }
                let slot = job.count.min(self.tracks.len());
                job.count += batch.len();
                self.tracks.splice(slot..slot, batch);
            }
            if done {
                self.imports.pop_front();
            }
            ctx.request_repaint_after(Duration::from_millis(32));
        }
        if shortcuts
            && !ctx.memory(|m| m.top_modal_layer().is_some() || m.any_popup_open())
            && ctx.input_mut(|i| i.consume_key(Modifiers::COMMAND, Key::L))
        {
            self.show_lyrics(!self.lyrics.open);
        }
        if let Some(transport) = &mut self.transport {
            transport.publish(&self.player);
        }
        self.discord.publish(&self.player);
        #[cfg(windows)]
        if self.tray.as_ref().is_some_and(|tray| tray.hidden) {
            return;
        }
        if ctx.input(|i| i.viewport().minimized == Some(true)) {
            let interval = if !self.player.paused
                || self.player.loading()
                || self.shell.room.session.is_some()
            {
                250
            } else {
                1000
            };
            ctx.request_repaint_after(Duration::from_millis(interval));
            return;
        }
        if let Some(min_interval) = frame_interval_for_hz(monitor_refresh_hz()) {
            let elapsed = self.last_frame.elapsed();
            if elapsed < min_interval {
                std::thread::sleep(min_interval - elapsed);
            }
        }
        self.last_frame = std::time::Instant::now();
        self.draw(ctx);
        #[cfg(windows)]
        if self.updates.poll(ctx) {
            self.maybe_save_queue(true);
            self.tray = None;
        }
        if !self.shell.queue && !self.sound_open {
            self.lyrics.show(
                ctx,
                &self.store,
                &mut self.player,
                self.shell.show_whisper_bar(),
            );
        }
        if self.sp.playlist.is_some() {
            self.spotify_playlist_panel(ctx);
        }
        self.playlist_dialog(ctx);
        self.mix_export_panel(ctx);
        self.postcard_panel(ctx);
        if !self.commands_open() {
            self.appearance_panel(ctx);
        }
        if !self.shell.editing() {
            self.command_palette(ctx);
        }
        if let Some(delay) = self.scrobbler.next_poll() {
            ctx.request_repaint_after(delay);
        }
        if let Some(delay) = self.ya_account.refresh_delay() {
            ctx.request_repaint_after(delay);
        }
        if self.pending.is_some()
            || self.ya_account.busy()
            || self.ya_login.busy()
            || self.sc_login.busy()
            || self.subsonic_login.busy()
            || self.tuning.loading()
            || self.yandex_sync.busy()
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
    // The alternate YouTube client selects AWS-LC explicitly. With two rustls
    // providers enabled, libraries using the default need an explicit choice.
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let _guard = runtime.enter();
    let mut instance = None;
    if let Ok(Some(dir)) = library::data_dir() {
        let paths: Vec<_> = std::env::args_os()
            .skip(1)
            .filter(|p| !p.to_string_lossy().starts_with('-'))
            .filter_map(|p| std::path::absolute(p).ok())
            .collect();
        match runtime.block_on(instance::acquire(&dir, &paths)) {
            Ok(None) => return Ok(()),
            Ok(owner) => instance = owner,
            Err(e) => eprintln!("{}", crate::i18n::format_tr!("Ошибка регистрации окна MORA · {e}", "Could not register MORA window · {e}")),
        }
    }
    let viewport = ViewportBuilder::default()
        .with_inner_size([1240., 780.])
        .with_min_inner_size([900., 600.])
        .with_active(true)
        .with_decorations(cfg!(target_os = "macos"))
        .with_icon(
            eframe::icon_data::from_png_bytes(include_bytes!("../../desktop/assets/icon.png"))
                .unwrap(),
        );
    let result = eframe::run_native(
        "MORA",
        eframe::NativeOptions {
            viewport,
            ..Default::default()
        },
        Box::new(move |cc| {
            ui::install_theme(&cc.egui_ctx);
            egui_extras::install_image_loaders(&cc.egui_ctx);
            let mut app = Mora::new();
            #[cfg(windows)]
            {
                app.tray = ui::tray::Tray::new(cc);
                update::cleanup_background(app.store.dir.clone());
                if update::Updates::installed() && app.auto_update {
                    app.updates.check();
                }
            }
            if let Some(owner) = &instance {
                let _ = owner.wake.set(cc.egui_ctx.clone());
            }
            app.instance = instance;
            app.transport = transport::Transport::open(cc, app.shell.global_hotkeys());
            Ok(Box::new(app))
        }),
    );
    drop(_guard);
    runtime.shutdown_background();
    result
}

fn monitor_refresh_hz() -> u32 {
    #[cfg(windows)]
    {
        use std::sync::{Mutex, OnceLock};
        static CACHED: OnceLock<Mutex<(std::time::Instant, u32)>> = OnceLock::new();
        let lock = CACHED.get_or_init(|| {
            Mutex::new((
                std::time::Instant::now() - Duration::from_secs(60),
                60,
            ))
        });
        let mut guard = lock.lock().unwrap();
        if guard.0.elapsed() < Duration::from_secs(10) {
            return guard.1;
        }
        let hz = query_windows_refresh_hz().unwrap_or(60).max(30);
        *guard = (std::time::Instant::now(), hz);
        hz
    }
    #[cfg(not(windows))]
    {
        60
    }
}

#[cfg(windows)]
fn query_windows_refresh_hz() -> Option<u32> {
    #[repr(C)]
    struct DevModeW {
        dm_device_name: [u16; 32],
        dm_spec_version: u16,
        dm_driver_version: u16,
        dm_size: u16,
        dm_driver_extra: u16,
        dm_fields: u32,
        _union: [u8; 16],
        dm_color: i16,
        dm_duplex: i16,
        dm_y_resolution: i16,
        dm_tt_option: i16,
        dm_collate: i16,
        dm_form_name: [u16; 32],
        dm_log_pixels: u16,
        dm_bits_per_pel: u32,
        dm_pels_width: u32,
        dm_pels_height: u32,
        dm_display_flags: u32,
        dm_display_frequency: u32,
        dm_icm_method: u32,
        dm_icm_intent: u32,
        dm_media_type: u32,
        dm_dither_type: u32,
        dm_reserved1: u32,
        dm_reserved2: u32,
        dm_panning_width: u32,
        dm_panning_height: u32,
    }
    #[link(name = "user32")]
    unsafe extern "system" {
        fn EnumDisplaySettingsW(device: *const u16, mode: u32, devmode: *mut DevModeW) -> i32;
    }
    const ENUM_CURRENT_SETTINGS: u32 = u32::MAX;
    let mut mode: DevModeW = unsafe { std::mem::zeroed() };
    mode.dm_size = std::mem::size_of::<DevModeW>() as u16;
    let ok = unsafe { EnumDisplaySettingsW(std::ptr::null(), ENUM_CURRENT_SETTINGS, &mut mode) };
    (ok != 0 && mode.dm_display_frequency >= 30).then_some(mode.dm_display_frequency)
}

fn frame_interval_for_hz(hz: u32) -> Option<Duration> {
    if hz <= 120 {
        return None;
    }
    let divisor = hz.div_ceil(120);
    let target = Duration::from_secs_f64(divisor as f64 / hz as f64);
    Some(target.saturating_sub(Duration::from_millis(2)))
}

#[cfg(test)]
mod frame_pacing_tests {
    use super::*;

    #[test]
    fn frame_interval_scales_with_monitor_refresh_rate() {
        assert_eq!(frame_interval_for_hz(60), None);
        assert_eq!(frame_interval_for_hz(120), None);
        let iv_144 = frame_interval_for_hz(144).unwrap();
        assert!(iv_144 >= Duration::from_millis(11) && iv_144 <= Duration::from_millis(13));
        let iv_240 = frame_interval_for_hz(240).unwrap();
        assert!(iv_240 >= Duration::from_millis(6) && iv_240 <= Duration::from_millis(7));
        let iv_360 = frame_interval_for_hz(360).unwrap();
        assert!(iv_360 >= Duration::from_millis(6) && iv_360 <= Duration::from_millis(7));
    }

    #[cfg(windows)]
    #[test]
    fn windows_refresh_rate_is_valid() {
        assert!(monitor_refresh_hz() >= 30);
    }
}
