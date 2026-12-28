use super::{Collection, Cursor, Device, Kind, Page as Items, Spotify, View};
use crate::{
    Mora, Page, Reply,
    library::{Source, Track},
};
use std::sync::mpsc::{self, Receiver, TryRecvError};
use tokio::task::JoinHandle;

struct Login {
    restore: bool,
    task: JoinHandle<()>,
    link: tokio::sync::watch::Receiver<Option<reqwest::Url>>,
    answer: Receiver<Result<Spotify, String>>,
}
impl Drop for Login {
    fn drop(&mut self) {
        self.task.abort();
    }
}
// Playback owns its own cursor. Changing screens or searching must not replace the current queue.
pub struct Tail {
    cursor: Option<Cursor>,
    pending: Option<Receiver<Result<Items, String>>>,
    visited: std::collections::HashSet<String>,
}
impl Tail {
    pub fn new(cursor: Cursor) -> Self {
        Self {
            cursor: Some(cursor),
            pending: None,
            visited: Default::default(),
        }
    }
}

#[derive(Default)]
pub struct Browser {
    catalog_task: Option<JoinHandle<()>>,
    check: Option<Receiver<Result<String, String>>>,
    home: Vec<(View, std::time::Instant, Items)>,
    pub playlist: Option<PlaylistPicker>,
    pub kind: Option<Kind>,
    pub search_due: Option<f64>,
    pub current: View,
    pub previous: Vec<View>,
    pub collections: Vec<Collection>,
    pub artist: Option<Collection>,
    pub cursor: Option<Cursor>,
    pub importing: Option<std::collections::HashSet<String>>,
    pub remember: bool,
    pub restore: bool,
    pub client_input: String,
    pub saved_client: String,
    pub env_client: Option<String>,
    pub source_expanded: bool,
    pub source_scroll: bool,
    pub login_status: String,
    pub devices: Vec<Device>,
    pub fetching: Option<Receiver<Result<Vec<Device>, String>>>,
    pub references: Option<tokio::sync::mpsc::Receiver<Result<Vec<Track>, String>>>,
    login: Option<Login>,
    mutation: Option<Receiver<Result<String, String>>>,
    edited_list: Option<View>,
    device_queue: Option<Receiver<Result<Vec<Track>, String>>>,
    queue_key: Option<(String, String)>,
}
impl Browser {
    pub fn new(restore: bool, saved_client: &str) -> Self {
        let env_client = std::env::var("MORA_SPOTIFY_CLIENT_ID")
            .ok()
            .filter(|v| !v.trim().is_empty());
        Self {
            env_client,
            saved_client: saved_client.into(),
            client_input: saved_client.into(),
            remember: restore,
            restore,
            ..Default::default()
        }
    }
    pub fn logging_in(&self) -> bool {
        self.login.is_some()
    }
    pub fn sign_in_link(&self) -> Option<reqwest::Url> {
        self.login.as_ref()?.link.borrow().clone()
    }
    pub fn cancel_catalog(&mut self) {
        self.search_due = None;
        if let Some(task) = self.catalog_task.take() {
            task.abort();
        }
    }
    pub fn busy(&self) -> bool {
        self.logging_in()
            || self.check.is_some()
            || self.references.is_some()
            || self.device_queue.is_some()
            || self.mutation.is_some()
            || self.fetching.is_some()
            || self.playlist.as_ref().is_some_and(|p| p.pending.is_some())
    }
}
#[derive(Default)]
pub struct PlaylistPicker {
    pub track: Option<String>,
    pub name: String,
    pub lists: Vec<Collection>,
    pub cursor: Option<Cursor>,
    pub error: String,
    pub pending: Option<Receiver<Result<Items, String>>>,
}
impl PlaylistPicker {
    pub fn fetch(&mut self, api: super::Api) {
        let (tx, rx) = mpsc::channel();
        self.pending = Some(rx);
        let cursor = self.cursor.clone();
        self.error.clear();
        tokio::spawn(async move {
            let _ = tx.send(
                api.browse(&View::Playlists, cursor)
                    .await
                    .map_err(|e| e.to_string()),
            );
        });
    }
    pub fn poll(&mut self) {
        let Some(rx) = &self.pending else {
            return;
        };
        match rx.try_recv() {
            Err(TryRecvError::Empty) => return,
            Ok(Ok(page)) => {
                self.cursor = page.next;
                self.lists.extend(page.collections);
            }
            Ok(Err(message)) => self.error = message,
            _ => self.error = crate::i18n::tr("Не удалось загрузить плейлисты", "Could not load playlists").into(),
        }
        self.pending = None;
    }
}
impl Mora {
    pub fn choose_spotify_playlist(&mut self, track: Option<String>) {
        let Some(sp) = &self.player.spotify else {
            self.player.error = crate::i18n::tr("Войдите в Spotify", "Sign in to Spotify").into();
            return;
        };
        if self.sp.mutation.is_some() {
            return;
        }
        let mut picker = PlaylistPicker {
            track,
            ..Default::default()
        };
        if picker.track.is_some() {
            picker.fetch(sp.api.clone());
        }
        self.sp.playlist = Some(picker);
    }
    pub fn update_spotify_playlist(&mut self, list: Option<String>) {
        let (Some(sp), Some(picker)) = (&self.player.spotify, self.sp.playlist.take()) else {
            return;
        };
        let api = sp.api.clone();
        self.sp.edited_list = list.clone().map(View::Open);
        let (tx, rx) = mpsc::channel();
        self.sp.mutation = Some(rx);
        tokio::spawn(async move {
            let update = async {
                let new_list = list.is_none();
                let uri = match list {
                    Some(uri) => uri,
                    None => api.create_playlist(&picker.name).await?,
                };
                if let Some(track) = picker.track {
                    if let Err(e) = api.add_to_playlist(&uri, &track).await {
                        if new_list {
                            anyhow::bail!("{}", crate::i18n::format_tr!("Плейлист создан, но трек не добавлен · {e}", "Playlist created but track not added · {e}"));
                        }
                        return Err(e);
                    }
                    Ok(crate::i18n::tr("Добавлено в плейлист Spotify", "Added to Spotify playlist").into())
                } else {
                    Ok(crate::i18n::tr("Приватный плейлист создан", "Private playlist created").into())
                }
            }
            .await;
            let _ = tx.send(update.map_err(|e| e.to_string()));
        });
    }
    pub fn remove_spotify_item(&mut self, track: &Track) {
        let (View::Open(list), Source::Spotify(uri), Some(sp)) =
            (&self.sp.current, &track.source, &self.player.spotify)
        else {
            return;
        };
        if self.sp.mutation.is_some() || !list.starts_with("spotify:playlist:") {
            return;
        }
        let item = track
            .spotify_links
            .as_ref()
            .and_then(|links| links.original.as_ref())
            .unwrap_or(uri)
            .clone();
        let list = list.clone();
        let api = sp.api.clone();
        let (tx, rx) = mpsc::channel();
        self.sp.mutation = Some(rx);
        self.sp.edited_list = Some(self.sp.current.clone());
        tokio::spawn(async move {
            let result = api
                .remove_from_playlist(&list, &item)
                .await
                .map(|_| crate::i18n::tr("Убрано из плейлиста Spotify", "Removed from Spotify playlist").into())
                .map_err(|e| e.to_string());
            let _ = tx.send(result);
        });
    }

    pub fn check_spotify_access(&mut self) {
        let Some(sp) = &self.player.spotify else {
            return;
        };
        if self.sp.busy() {
            return;
        }
        let api = sp.api.clone();
        let (tx, rx) = mpsc::channel();
        self.sp.check = Some(rx);
        self.sp.login_status = crate::i18n::tr("Проверяем доступ к Web API…", "Checking Web API access…").into();
        tokio::spawn(async move {
            let _ = tx.send(api.check_access().await.map_err(|e| e.to_string()));
        });
    }

    pub fn spotify_login(&mut self, restore: bool) {
        if self.sp.busy() {
            return;
        }
        let id = self
            .sp
            .env_client
            .as_deref()
            .unwrap_or(&self.sp.client_input);
        if !restore && id.trim().is_empty() {
            self.sp.login_status = crate::i18n::tr("Вставьте Client ID из своего приложения Spotify.", "Paste the Client ID from your Spotify app.").into();
            return;
        }
        let client_id = match super::auth::client_id(id) {
            Ok(id) => id,
            Err(error) => {
                self.sp.login_status = error.to_string();
                return;
            }
        };
        self.sp.login_status = if restore {
            crate::i18n::tr("Вход в Spotify…", "Signing in to Spotify…")
        } else {
            crate::i18n::tr("Завершите вход в браузере", "Complete sign-in in your browser")
        }
        .into();
        let remember = self.sp.remember;
        let device_id = self
            .store
            .spotify_device_id()
            .unwrap_or_else(|_| uuid::Uuid::new_v4().to_string());
        let (tx, answer) = mpsc::channel();
        let (url, link) = tokio::sync::watch::channel(None);
        let task = tokio::spawn(async move {
            let result = super::login(restore, remember, client_id, device_id, url)
                .await
                .map_err(|e| e.to_string());
            let _ = tx.send(result);
        });
        self.sp.login = Some(Login {
            task,
            answer,
            link,
            restore,
        });
    }
    pub fn cancel_spotify_login(&mut self) {
        self.sp.login = None;
        self.sp.login_status.clear();
    }

    pub fn spotify_logout(&mut self) {
        self.reset_home_source();
        if self.player.streaming() {
            self.player.stop();
        }
        if self.page == Page::Spotify {
            self.pending = None;
            self.query.clear();
            self.results.clear();
            self.status.clear();
        }
        if self.choice.channel == crate::radio::Channel::Spotify {
            if self.page == Page::Online(crate::Catalog::Wave) {
                self.cancel_preview();
                self.pending = None;
                self.results.clear();
                self.status.clear();
            }
            self.choice.seed = None;
            self.choice.focus = None;
        }
        self.sp.cancel_catalog();
        self.sp = Browser::new(false, &self.sp.saved_client);
        self.save_settings();
        if let Some(sp) = self.player.spotify.take() {
            let (tx, rx) = mpsc::channel();
            self.sp.mutation = Some(rx);
            tokio::spawn(async move {
                let _ = tx.send(
                    sp.api
                        .logout()
                        .await
                        .map(|_| String::new())
                        .map_err(|_| crate::i18n::tr("Не удалось удалить токен из системного хранилища", "Could not remove token from system storage").into()),
                );
            });
        }
    }

    pub fn spotify_save(&mut self, source: &Source, add: bool) {
        let Source::Spotify(uri) = source else { return };
        let Some(sp) = &self.player.spotify else {
            self.player.error = crate::i18n::tr("Войдите в Spotify", "Sign in to Spotify").into();
            return;
        };
        if self.sp.mutation.is_some() {
            return;
        }
        let (tx, rx) = mpsc::channel();
        let api = sp.api.clone();
        let uri = uri.clone();
        self.sp.mutation = Some(rx);
        tokio::spawn(async move {
            let _ = tx.send(
                api.set_saved(&uri, add)
                    .await
                    .map(|_| {
                        if add {
                            crate::i18n::tr("Сохранено в Spotify", "Saved to Spotify")
                        } else {
                            crate::i18n::tr("Убрано из Spotify", "Removed from Spotify")
                        }
                        .into()
                    })
                    .map_err(|e| e.to_string()),
            );
        });
    }

    pub fn enqueue_on_device(&mut self, device: String, uri: String) {
        let Some(sp) = &self.player.spotify else {
            return;
        };
        if self.sp.mutation.is_some() {
            self.player.error = crate::i18n::tr("Подождите завершения предыдущей команды Spotify", "Wait for the previous Spotify command to finish").into();
            return;
        }
        let (tx, rx) = mpsc::channel();
        self.sp.mutation = Some(rx);
        let api = sp.api.clone();
        tokio::spawn(async move {
            let _ = tx.send(
                api.enqueue(&device, &uri)
                    .await
                    .map(|_| crate::i18n::tr("Добавлено в очередь Spotify", "Added to Spotify queue").into())
                    .map_err(|e| e.to_string()),
            );
        });
    }

    pub fn spotify_devices(&mut self) {
        let Some(sp) = &self.player.spotify else {
            return;
        };
        if self.sp.fetching.is_some() {
            return;
        }
        let (tx, rx) = mpsc::channel();
        self.sp.fetching = Some(rx);
        let api = sp.api.clone();
        let own = sp.device_id.clone();
        tokio::spawn(async move {
            let result = api.devices().await.map(|mut devices| {
                devices.retain(|d| d.id != own);
                devices
            });
            let _ = tx.send(result.map_err(|e| e.to_string()));
        });
    }
    pub(crate) fn play_on_device(&mut self, device: Device) {
        let p = &mut self.player;
        if !p.streaming() {
            return;
        }
        let Some(sp) = p.spotify.as_mut() else { return };
        sp.pending_device = false;
        sp.connecting = None;
        sp.native = None;
        sp.notice.clear();
        sp.remote = Some(super::Remote::for_playback(sp.api.clone(), device));
        p.error.clear();
        p.play_at_cursor();
    }

    fn poll_devices(&mut self) {
        let pending = self
            .player
            .spotify
            .as_ref()
            .is_some_and(|s| s.pending_device);
        let start = pending
            && self.player.streaming()
            && !self.player.dormant
            && !self.player.paused
            && self.player.remote().is_none();
        if pending && !start {
            self.player.spotify.as_mut().unwrap().pending_device = false;
            if self.player.streaming() && self.player.paused {
                self.player.dormant = true;
            }
            // Discard a pending discovery on pause, source change or manual selection.
            self.sp.fetching = None;
            return;
        }
        if start && self.sp.fetching.is_none() {
            self.spotify_devices();
        }
        let Some(rx) = &self.sp.fetching else { return };
        let result = match rx.try_recv() {
            Err(TryRecvError::Empty) => return,
            Err(_) => Err(crate::i18n::tr("Подключение прервано", "Connection interrupted").into()),
            Ok(result) => result,
        };
        self.sp.fetching = None;
        if let Some(sp) = self.player.spotify.as_mut() {
            sp.pending_device = false;
        }
        let error = match result {
            Ok(devices) => {
                self.sp.devices = devices;
                if start
                    && let Some(target) = self.sp.devices.iter().find(|d| d.active).or_else(|| {
                        if self.sp.devices.len() == 1 {
                            self.sp.devices.first()
                        } else {
                            None
                        }
                    })
                {
                    self.play_on_device(target.clone());
                    return;
                }
                if self.sp.devices.is_empty() {
                    crate::i18n::tr("Откройте Spotify на устройстве и обновите список Connect.", "Open Spotify on a device and refresh the Connect list.").to_owned()
                } else if start {
                    crate::i18n::tr("Выберите устройство Spotify Connect для воспроизведения.", "Choose a Spotify Connect device for playback.").into()
                } else {
                    return;
                }
            }
            Err(message) => {
                self.sp.devices.clear();
                message
            }
        };
        if start {
            self.player.suspend_spotify();
        }
        if start || (self.player.streaming() && self.player.dormant) {
            self.player.error = error;
        } else {
            self.status = error;
        }
    }

    fn poll_connection(&mut self) {
        let p = &mut self.player;
        if p.native()
            .is_some_and(|n| n.session.is_invalid() || n.events.is_closed())
        {
            if p.remote().is_none() {
                p.suspend_spotify()
            }
            if let Some(sp) = p.spotify.as_mut() {
                sp.native = None;
                sp.notice = crate::i18n::tr("Соединение с плеером Spotify потеряно", "Lost connection to Spotify player").into();
            }
        }
        let selected = p.streaming() && !p.dormant && p.remote().is_none();
        let Some(sp) = p.spotify.as_mut() else { return };
        let Some(rx) = &mut sp.connecting else { return };
        let answer = match rx.try_recv() {
            Ok(answer) => answer,
            Err(tokio::sync::oneshot::error::TryRecvError::Empty) => return,
            Err(_) => Err(crate::i18n::tr("Подключение плеера прервано", "Player connection interrupted").into()),
        };
        sp.connecting = None;
        match answer {
            Ok(native) => {
                native.output.sound(&p.sound);
                sp.notice = if native.connected() {
                    String::new()
                } else {
                    crate::i18n::tr("Выбран встроенный плеер MORA.", "MORA’s built-in player selected.").into()
                };
                sp.native = Some(native);
                if selected {
                    if p.paused {
                        p.dormant = true;
                    } else {
                        p.play_at_cursor();
                    }
                }
            }
            Err(message) => {
                sp.notice = message.clone();
                if selected {
                    p.suspend_spotify();
                    p.error = message;
                }
            }
        }
    }

    pub fn hydrate_playlist(&mut self) {
        self.sp.references = None;
        let Some(sp) = &self.player.spotify else {
            return;
        };
        let mut seen = std::collections::HashSet::new();
        let ids: Vec<_> = self
            .results
            .iter()
            .filter_map(|t| {
                let Source::Spotify(uri) = &t.source else {
                    return None;
                };
                let id = uri.strip_prefix("spotify:track:")?;
                (t.duration == 0. && t.entry.is_some() && seen.insert(id)).then(|| id.to_owned())
            })
            .collect();
        if ids.is_empty() {
            return;
        }
        let api = sp.api.clone();
        let (tx, rx) = tokio::sync::mpsc::channel(1);
        self.sp.references = Some(rx);
        tokio::spawn(async move {
            let mut bulk = true;
            for page in ids.chunks(50) {
                let result = tokio::select! {
                    _ = tx.closed() => return,
                    result = api.reference_page(page, &mut bulk) => result.map_err(|e| e.to_string()),
                };
                let stop = result.is_err();
                if tx.send(result).await.is_err() || stop {
                    break;
                }
            }
        });
    }

    fn poll_references(&mut self) {
        let Some(rx) = &mut self.sp.references else {
            return;
        };
        match rx.try_recv() {
            Ok(Ok(items)) => {
                let data: std::collections::HashMap<_, _> =
                    items.iter().map(|t| (t.id.as_str(), t)).collect();
                for t in self.results.iter_mut().chain(&mut self.player.queue) {
                    if let Source::Spotify(uri) = &t.source
                        && let Some(meta) = data.get(uri.as_str())
                    {
                        t.fill_spotify_metadata(meta);
                    }
                }
            }
            Ok(Err(message)) => self.player.error = message,
            Err(tokio::sync::mpsc::error::TryRecvError::Disconnected) => self.sp.references = None,
            Err(_) => {}
        }
    }

    pub fn poll_spotify(&mut self) {
        if let Some(rx) = &self.sp.check {
            match rx.try_recv() {
                Err(TryRecvError::Empty) => {}
                reply => {
                    self.sp.check = None;
                    self.sp.login_status = match reply {
                        Ok(Ok(summary)) => {
                            self.refresh_spotify_home();
                            summary
                        }
                        Ok(Err(e)) => e,
                        Err(_) => crate::i18n::tr("Проверка прервана", "Check interrupted").into(),
                    };
                }
            }
        }
        self.poll_references();
        self.poll_connection();
        self.poll_spotify_queue();
        self.poll_device_queue();
        self.poll_devices();
        if let Some(rx) = &self.sp.mutation {
            match rx.try_recv() {
                Err(TryRecvError::Empty) => {}
                result => {
                    self.sp.mutation = None;
                    let edited = self.sp.edited_list.take();
                    match result {
                        Ok(Ok(message)) => {
                            self.sp.home.clear();
                            if let Some(sp) = self.player.spotify.as_mut() {
                                sp.api.sections = Default::default();
                            }
                            if self.choice.channel == crate::radio::Channel::Spotify {
                                self.reset_home_source();
                            }
                            self.sp.queue_key = None;
                            if self.page == Page::Spotify {
                                if (edited.as_ref() == Some(&self.sp.current)
                                    || matches!(
                                        self.sp.current,
                                        View::Saved
                                            | View::Episodes
                                            | View::Albums
                                            | View::Playlists
                                            | View::Shows
                                            | View::Artists
                                    ))
                                    && self.player.spotify.is_some()
                                {
                                    self.browse_spotify(self.sp.current.clone(), false, false);
                                } else {
                                    self.status = message;
                                }
                            } else if !message.is_empty() {
                                self.status = message;
                            }
                        }
                        Ok(Err(message)) => self.player.error = message,
                        _ => self.player.error = crate::i18n::tr("Соединение с Spotify прервано", "Spotify connection interrupted").into(),
                    }
                }
            }
        }
        let Some(login) = &self.sp.login else { return };
        let reply = match login.answer.try_recv() {
            Err(TryRecvError::Empty) => return,
            Err(_) => Err(crate::i18n::tr("Вход в Spotify прерван", "Spotify sign-in interrupted").into()),
            Ok(reply) => reply,
        };
        let restore = login.restore;
        self.sp.login = None;
        match reply {
            Ok(sp) => {
                self.reset_home_source();
                self.sp.home.clear();
                self.sp.source_expanded = false;
                self.sp.login_status.clear();
                self.sp.restore = sp.remembered;
                if self.sp.env_client.is_none() {
                    self.sp.saved_client = self.sp.client_input.trim().into();
                }
                if self.sp.remember && !sp.remembered {
                    self.player.error =
                        crate::i18n::tr("Вход только на этот сеанс. Хранилище паролей недоступно.", "Signed in for this session only. Password manager unavailable.").into();
                }
                // Discover Connect devices lazily on the first Play.
                self.player.spotify = Some(sp);
                if !restore && self.page == Page::Settings {
                    self.select_source(crate::radio::Channel::Spotify);
                }
                if self.page == Page::Library {
                    self.hydrate_playlist();
                }
                self.save_settings();
                if self.page == Page::Spotify {
                    self.request();
                }
            }
            Err(error) => {
                self.sp.login_status = error;
                if self.page != Page::Settings {
                    self.player.error.clone_from(&self.sp.login_status);
                }
            }
        }
    }
    fn poll_device_queue(&mut self) {
        let p = &self.player;
        let active = p.external_queue().filter(|_| self.shell.queue);
        let (Some(device), Some(Source::Spotify(uri)), Some(sp)) =
            (active, p.current().map(|t| &t.source), &p.spotify)
        else {
            self.sp.queue_key = None;
            self.sp.device_queue = None;
            return;
        };
        if !self
            .sp
            .queue_key
            .as_ref()
            .is_some_and(|(d, u)| d == device && u == uri)
        {
            let (tx, rx) = mpsc::channel();
            self.sp.device_queue = Some(rx);
            self.sp.queue_key = Some((device.to_owned(), uri.clone()));
            let api = sp.api.clone();
            let current = uri.clone();
            tokio::spawn(async move {
                let _ = tx.send(api.upcoming(&current).await.map_err(|e| e.to_string()));
            });
        }
        let Some(rx) = &self.sp.device_queue else {
            return;
        };
        match rx.try_recv() {
            Err(TryRecvError::Empty) => return,
            Ok(Ok(mut tracks)) => {
                self.apply_local_state(&mut tracks);
                self.player.queue.truncate(self.player.index + 1);
                self.player.queue.extend(tracks);
                self.player.tail = None;
            }
            Ok(Err(message)) => self.player.error = message,
            Err(_) => self.player.error = crate::i18n::tr("Spotify не вернул очередь", "Spotify returned no queue").into(),
        }
        self.sp.device_queue = None;
    }

    fn poll_spotify_queue(&mut self) {
        let p = &mut self.player;
        let (Some(tail), Some(sp)) = (&mut p.tail, &p.spotify) else {
            return;
        };
        if p.queue.is_empty() {
            p.tail = None;
            return;
        }
        if let Some(rx) = &tail.pending {
            match rx.try_recv() {
                Err(TryRecvError::Empty) => return,
                Ok(Ok(mut page)) => {
                    tail.pending = None;
                    tail.cursor = page.next;
                    if tail.cursor.is_none() {
                        p.tail = None;
                    }
                    self.apply_local_state(&mut page.tracks);
                    self.player.queue.extend(page.tracks);
                }
                result => {
                    p.error = match result {
                        Ok(Err(e)) => e,
                        _ => crate::i18n::tr("Не удалось продолжить очередь Spotify", "Could not continue Spotify queue").into(),
                    };
                    p.tail = None;
                }
            }
            return;
        }
        if p.dormant || p.paused || p.queue.len().saturating_sub(p.index) > 12 {
            return;
        }
        if let Some(cursor) = tail.cursor.take() {
            if !tail.visited.insert(cursor.path.clone()) {
                p.tail = None;
                return;
            }
            let (tx, rx) = mpsc::channel();
            tail.pending = Some(rx);
            let api = sp.api.clone();
            tokio::spawn(async move {
                let _ = tx.send(api.next_playable(cursor).await.map_err(|e| e.to_string()));
            });
        }
    }
    pub fn browse_spotify(&mut self, view: View, more: bool, push: bool) {
        let Some(sp) = &self.player.spotify else {
            return;
        };
        let api = sp.api.clone();
        if self.pending.is_some() && self.sp.current == view && self.sp.catalog_task.is_some() {
            return;
        }
        self.sp.cancel_catalog();
        if !more {
            self.sp.artist = view.artist_uri().and_then(|uri| {
                self.sp
                    .collections
                    .iter()
                    .chain(self.sp.artist.iter())
                    .find(|c| c.uri == uri)
                    .cloned()
            });
            self.sp.importing = None;
            let changed = self.sp.current != view;
            if push && changed {
                self.sp.previous.push(self.sp.current.clone());
            }
            match &view {
                View::SearchAll(q) => {
                    self.query.clone_from(q);
                    self.sp.kind = None;
                }
                View::Search(kind, q) if q != "tag:new" => {
                    self.query.clone_from(q);
                    self.sp.kind = Some(*kind);
                }
                _ => {}
            }
            self.sp.current = view.clone();
            if changed {
                self.sp.collections.clear();
                self.results.clear();
                self.sp.cursor = None;
            }
            if view == View::Find {
                self.pending = None;
                self.query.clear();
                self.status.clear();
                return;
            }
            if let Some((_, at, items)) = self.sp.home.iter().find(|(v, _, _)| *v == view) {
                let fresh = at.elapsed().as_secs() < 120;
                let mut items = items.clone();
                self.apply_local_state(&mut items.tracks);
                self.results = items.tracks;
                self.sp.collections = items.collections;
                self.sp.cursor = items.next;
                if fresh {
                    self.pending = None;
                    self.status.clear();
                    return;
                }
            }
        }
        let cursor = if more { self.sp.cursor.clone() } else { None };
        let (tx, rx) = mpsc::channel();
        self.pending = Some(rx);
        self.status = crate::i18n::tr("Загрузка…", "Loading…").into();
        let artist = self.sp.artist.clone();
        self.sp.catalog_task = Some(tokio::spawn(async move {
            let result = if !more && view.artist_uri().is_some() {
                api.artist_detail(&view, artist).await
            } else {
                api.browse(&view, cursor).await
            }
            .map_err(|e| e.to_string());
            let _ = tx.send(Reply::Spotify(result, more));
        }));
    }
    pub fn show_spotify(&mut self, mut items: Items, more: bool) {
        if !more && self.sp.current.home() && items.next.is_none() {
            self.sp.home.retain(|(v, _, _)| *v != self.sp.current);
            self.sp.home.push((
                self.sp.current.clone(),
                std::time::Instant::now(),
                items.clone(),
            ));
        }
        self.apply_local_state(&mut items.tracks);
        if !more {
            self.sp.artist = items.artist;
            self.results.clear();
            self.sp.collections.clear();
        }
        self.sp.cursor = items.next;
        self.results.extend(items.tracks);
        self.sp.collections.extend(items.collections);
        if self.sp.importing.is_some() {
            self.import_spotify();
            return;
        }
        if let Some(message) = items.partial {
            self.status = message;
        } else if self.results.is_empty() && self.sp.collections.is_empty() {
            self.status = crate::i18n::tr("Ничего не найдено", "Nothing found").into();
        }
    }

    pub fn import_spotify(&mut self) {
        if let Some(cursor) = &self.sp.cursor {
            let visited = self.sp.importing.get_or_insert_with(Default::default);
            if !visited.insert(cursor.path.clone()) {
                self.status = crate::i18n::tr("Spotify повторил страницу. Импорт остановлен.", "Spotify repeated a page. Import stopped.").into();
                self.sp.importing = None;
                return;
            }
            self.browse_spotify(self.sp.current.clone(), true, false);
            self.status = crate::i18n::format_tr!("Загружено треков · {}", "Tracks loaded · {}", self.results.len());
        } else {
            self.sp.importing = None;
            if self.results.is_empty() {
                self.status = crate::i18n::tr("Нет доступных треков для импорта", "No tracks available for import").into();
            } else {
                self.lists.import_spotify(self.results.clone());
            }
        }
    }
}

#[tokio::test]
async fn expired_spotify_catalog_survives_quota_and_does_not_leak_to_next_account() {
    let mut m =
        crate::Mora::from_store(crate::store::Store::open(None).unwrap(), String::new(), []);
    let (account, server) = Spotify::mock(vec![(429, serde_json::Value::Null)]).await;
    m.player.spotify = Some(account);
    m.switch_page(Page::Spotify);
    let mut data = Items::default();
    let uri = "spotify:track:0123456789012345678901";
    data.tracks.push(Track::new(
        uri.into(),
        Source::Spotify(uri.into()),
        "Saved".into(),
    ));
    m.show_spotify(data, false);
    m.sp.home[0].1 -= std::time::Duration::from_secs(121);
    m.switch_page(Page::Home);
    m.navigate(Page::Spotify);
    assert_eq!(m.results[0].title, "Saved");
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        while m.pending.is_some() {
            m.poll();
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(m.status.contains("429"));
    assert_eq!(m.results[0].title, "Saved");
    assert_eq!(server.await.unwrap().len(), 1);
    m.spotify_logout();
    assert!(m.sp.home.is_empty() && m.results.is_empty());
}

#[tokio::test]
async fn spotify_catalog_latest_view_wins_after_rapid_navigation() {
    let mut m =
        crate::Mora::from_store(crate::store::Store::open(None).unwrap(), String::new(), []);
    let rows = serde_json::json!({"items":[]});
    let (account, server) = Spotify::mock(vec![(200, rows)]).await;
    m.player.spotify = Some(account);
    m.navigate(Page::Spotify);
    m.browse_spotify(View::Music, false, true);
    m.browse_spotify(View::Saved, false, true);
    m.browse_spotify(View::Saved, false, true);
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        while m.pending.is_some() {
            m.poll();
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert_eq!(m.sp.current, View::Saved);
    assert_eq!(m.status, "Ничего не найдено");
    assert!(server.await.unwrap()[0].starts_with("GET /v1/me/tracks?limit=50 "));
}

#[tokio::test]
async fn interactive_spotify_login_selects_source_restore_preserves_preference() {
    for restore in [true, false] {
        let mut m =
            crate::Mora::from_store(crate::store::Store::open(None).unwrap(), String::new(), []);
        m.switch_page(Page::Settings);
        m.choice.channel = crate::radio::Channel::Yandex;
        m.sp.env_client = None;
        m.sp.client_input = "a".repeat(32);
        let (mut account, server) = Spotify::mock(vec![(429, serde_json::Value::Null)]).await;
        // Supply a pending player connection so no audio service is contacted.
        let (_hold, connecting) = tokio::sync::oneshot::channel();
        account.connecting = Some(connecting);
        let (tx, answer) = mpsc::channel();
        let (_, link) = tokio::sync::watch::channel(None);
        m.sp.login = Some(Login {
            task: tokio::spawn(async {}),
            restore,
            answer,
            link,
        });
        assert!(tx.send(Ok(account)).is_ok());
        m.poll_spotify();
        assert_eq!(
            m.choice.channel,
            if restore {
                crate::radio::Channel::Yandex
            } else {
                crate::radio::Channel::Spotify
            }
        );
        assert_eq!(m.sp.saved_client, "a".repeat(32));
        assert!(m.pending.is_none());
        m.navigate(Page::Spotify);
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            while m.pending.is_some() {
                m.poll();
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let log = server.await.unwrap();
        assert_eq!(log.len(), 1);
        assert!(log[0].starts_with("GET /v1/me/playlists?limit=4 "));
        assert!(m.status.contains("429"));
    }
}
