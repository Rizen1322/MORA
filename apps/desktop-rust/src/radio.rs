use crate::{
    Mora, Reply,
    catalog::{Catalog, subsonic, yandex},
    library::{Source, Track},
    store,
    wave::{self, online},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    sync::mpsc,
    time::{Duration, Instant},
};

const WEAK: Duration = Duration::from_secs(12);
const RETRY: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, Copy, PartialEq, Default, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Channel {
    #[default]
    Own,
    Online,
    Yandex,
    Spotify,
}
impl Channel {
    // Offline recommendations may include downloaded tracks from other services.
    pub(crate) fn allows_offline_fallback(self, enabled: bool) -> bool {
        enabled && self != Self::Spotify
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Own => crate::i18n::tr("Медиатека", "Library"),
            Self::Online => crate::i18n::tr("Онлайн-радио", "Online radio"),
            Self::Yandex => crate::i18n::tr("Яндекс", "Yandex"),
            Self::Spotify => "Spotify",
        }
    }
}
#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Choice {
    pub channel: Channel,
    pub seed: Option<Track>,
    pub focus: Option<String>,
}
impl Choice {
    pub fn station_label(&self) -> Option<String> {
        if let Some(artist) = self
            .focus
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(crate::i18n::format_tr!("Волна по артисту «{artist}»", "Wave for “{artist}”"))
        } else if let Some(seed) = &self.seed {
            Some(crate::i18n::format_tr!("Похожее на «{}»", "Similar to “{}”", seed.title))
        } else {
            None
        }
    }

    pub fn display_title(&self) -> String {
        self.station_label()
            .unwrap_or_else(|| crate::i18n::tr("Моя волна", "My Wave").into())
    }
}
pub struct Session {
    pub choice: Choice,
    origin: Option<usize>,
    reserve: std::collections::VecDeque<Track>,
    expires: Instant,
    pending: Option<mpsc::Receiver<Reply>>,
    retry: Instant,
    loading: Option<Instant>,
    restart: bool,
    replace_current: bool,
}
impl Session {
    pub fn starting(&self) -> bool {
        self.origin.is_some()
    }
    pub fn pending(&self) -> bool {
        self.pending.is_some()
    }
    pub fn new(choice: Choice) -> Self {
        Self {
            choice,
            origin: None,
            reserve: Default::default(),
            expires: Instant::now(),
            pending: None,
            retry: Instant::now(),
            loading: None,
            restart: false,
            replace_current: false,
        }
    }
    pub fn keep_reserve(&mut self, items: &mut Vec<Track>, index: usize) {
        if self.choice.channel == Channel::Yandex && items.len() > index + 6 {
            self.reserve = items.split_off(index + 6).into();
            self.expires = Instant::now() + Duration::from_secs(600);
        }
    }

    fn refill_reserve(&mut self, queue: &mut Vec<Track>, library: &[Track]) -> bool {
        if Instant::now() >= self.expires {
            self.reserve.clear();
        }
        let before = queue.len();
        while queue.len() < before + 6
            && let Some(t) = self.reserve.pop_front()
        {
            if !queue
                .iter()
                .any(|q| q.id == t.id || q.source.same_recording(&t.source))
                && !library
                    .iter()
                    .any(|l| l.reaction < 0 && (l.id == t.id || l.source.same_recording(&t.source)))
            {
                queue.push(t);
            }
        }
        queue.len() > before
    }
}

impl Mora {
    pub fn save_settings(&mut self) {
        let settings = serde_json::json!({"version":2,"yandex":{"waveFeedback":self.feedback.enabled,"uncensored":self.player.uncensored},"wave":self.wave_settings,"automix":self.player.mix,"sound":self.player.sound,
            "analysis":{"onlyWhenIdle":self.scan.power.only_idle},
            "desktop":self.discord.settings,
            "discordBot":self.discord_voice,
            "compactOnTop":self.shell.compact_on_top(),
            "closeToTray":self.close_to_tray,
            "autoUpdate":self.auto_update,
            "offlineFallback":self.shell.offline_fallback,
            "sidebarPlaylistIds":self.shell.pinned_playlists,
            "recentSearches":self.shell.search.recent,
            "keybindings":self.shell.shortcut_settings(),
            "watchFolders":self.shell.watched_folders(),
            "globalHotkeys":self.shell.global_hotkeys(),
            "ui":{"theme":self.shell.mode,"language":self.shell.language,"compactTrackRows":self.shell.compact_rows,"showTrackArtwork":self.shell.track_artwork,"showTrackDuration":self.shell.track_duration,"motion":if self.shell.reduced_motion{"reduced"}else{"full"}},"appearance":self.shell.appearance_settings(),"nativePlugins":self.shell.plugin_settings(),
            "scrobble":self.scrobbler.settings(),
            "yandexAutoLogin":self.ya_login.saved,"soundcloudAutoLogin":self.sc_login.saved,
            "subsonicAutoLogin":self.subsonic_login.saved,
            "spotifyClientId":self.sp.saved_client,"sidebarCollapsed":self.shell.collapsed,
            "waveSource":self.choice.channel,"volume":self.player.volume,"spotifyAutoLogin":self.sp.restore});
        if let Err(e) = self.store.save_settings(&settings) {
            self.player.error = e.to_string()
        }
    }

    pub fn local_wave(&self, queue: &[Track], offline: bool) -> Vec<Track> {
        let scope = subsonic::account_scope(&self.store.accounts);
        let session: Vec<_> = queue.iter().map(|t| t.id.clone()).collect();
        let exclude: Vec<_> = self
            .tracks
            .iter()
            .filter(|t| {
                self.shell.hidden.contains(&t.id)
                    || t.cached.is_none()
                        && match t.source {
                            Source::File(_) => false,
                            Source::Spotify(_) => offline || self.player.native().is_none(),
                            Source::Remote(Catalog::Yandex, _) => {
                                offline || self.store.accounts.yandex.is_none()
                            }
                            Source::Remote(Catalog::Subsonic, ref id) => {
                                offline
                                    || scope.as_ref().is_none_or(|s| !subsonic::on_server(s, id))
                            }
                            _ => offline,
                        }
            })
            .map(|t| t.id.clone())
            .collect();
        let ctx = wave::Context {
            settings: &self.wave_settings,
            history: &self.history,
            current: queue
                .last()
                .or_else(|| self.player.current())
                .map(|t| t.id.as_str()),
            session: &session,
            exclude: &exclude,
            now: store::now(),
        };
        wave::recommend(&self.tracks, ctx, if offline { 2 } else { 6 }, rand::random)
            .into_iter()
            .enumerate()
            .map(|(i, p)| {
                let mut t = self.tracks[p.index].clone();
                t.notify_offline = offline && i == 0;
                t.reason = format!("{} · {:.3}", p.reasons.join(", "), p.score);
                t
            })
            .collect()
    }
    pub(crate) fn radio_request(
        &self,
        choice: Choice,
        queue: &[Track],
        restart: bool,
        continuation: Vec<Track>,
    ) -> mpsc::Receiver<Reply> {
        self.radio_job(choice, queue, restart, continuation).0
    }
    pub(crate) fn radio_job(
        &self,
        choice: Choice,
        queue: &[Track],
        restart: bool,
        continuation: Vec<Track>,
    ) -> (mpsc::Receiver<Reply>, Option<tokio::task::JoinHandle<()>>) {
        let (tx, rx) = mpsc::channel();
        if choice.channel == Channel::Own {
            let _ = tx.send(Reply::Results(Ok(self.local_wave(queue, false))));
            return (rx, None);
        }
        let accounts = self.store.accounts.clone();
        let mut settings = self.wave_settings.clone();
        if !continuation.is_empty() || choice.focus.is_some() {
            settings.mode = wave::Mode::Mix;
        }
        let spotify = self.player.spotify.as_ref().map(|s| s.api.clone());
        // Keep Spotify ranking, seeds and duplicate suppression scoped to the
        // selected provider, even after a mixed queue or a restored session.
        let providers = |items: &[Track]| {
            items
                .iter()
                .filter(|t| {
                    choice.channel != Channel::Spotify || matches!(t.source, Source::Spotify(_))
                })
                .cloned()
                .collect::<Vec<_>>()
        };
        let queue = providers(queue);
        let library = providers(&self.tracks);
        let cursor = self.history.first().map_or(0, |p| p.at as usize);
        let task = tokio::spawn(async move {
            let load = async {
                let mut seen: HashSet<_> = queue
                    .iter()
                    .flat_map(|t| [t.id.clone(), online::identity(t)])
                    .collect();
                let anchor = choice
                    .seed
                    .as_ref()
                    .filter(|t| {
                        choice.channel != Channel::Spotify || matches!(t.source, Source::Spotify(_))
                    })
                    .or_else(|| queue.last());
                let taste = online::Taste {
                    library: &library,
                    settings: &settings,
                    recent: &queue,
                    anchor,
                    focus: choice.focus.as_deref(),
                    now: store::now(),
                };
                let tracks = match choice.channel {
                    Channel::Own => unreachable!(),
                    Channel::Yandex => {
                        let previous = if restart {
                            None
                        } else {
                            queue.iter().rev().find_map(|t| t.station.as_ref())
                        };
                        let ids: Vec<_> = queue
                            .iter()
                            .filter_map(|t| match &t.source {
                                Source::Remote(Catalog::Yandex, id) => Some(id.clone()),
                                _ => None,
                            })
                            .collect();
                        let mut seeds = settings.yandex_seeds.clone();
                        if let Some(Track {
                            source: Source::Remote(Catalog::Yandex, id),
                            yandex_artist,
                            ..
                        }) = &choice.seed
                        {
                            let seed = match (choice.focus.as_ref(), yandex_artist) {
                                (Some(_), Some(artist)) => format!("artist:{artist}"),
                                _ => format!("track:{}", id.split(':').next().unwrap_or(id)),
                            };
                            seeds.insert(0, seed);
                        }
                        return yandex::wave(&accounts, previous, &ids, &seeds, &library).await;
                    }
                    Channel::Online => {
                        let station = choice.seed.is_some();
                        let seeds = if !continuation.is_empty() {
                            continuation
                        } else if let (Some(name), Some(seed)) = (&choice.focus, anchor) {
                            online::artist_seeds(name, &library, seed)
                        } else {
                            let mut seeds: Vec<_> = anchor.cloned().into_iter().collect();
                            if !station {
                                seeds.extend(online::seeds(&library, cursor));
                            }
                            seeds
                        };
                        anyhow::ensure!(
                            !seeds.is_empty(),
                            "{}", crate::i18n::tr("Отметьте любимые песни или включите радио по треку", "Like some songs or start track radio")
                        );
                        let (resolved, mut pool) = online::candidates(&accounts, &seeds).await?;
                        if station {
                            seen.extend(seeds.iter().map(online::identity));
                            online::filter_artists(&mut pool, &library);
                        }
                        for t in resolved {
                            seen.insert(t.id.clone());
                            seen.insert(online::identity(&t));
                        }
                        taste.rank(pool, &seen)
                    }
                    Channel::Spotify => {
                        let api = spotify.ok_or_else(|| anyhow::anyhow!("{}", crate::i18n::tr("Войдите в Spotify", "Sign in to Spotify")))?;
                        let mut items = api.radio(anchor, queue.len()).await?;
                        online::filter_artists(&mut items, &library);
                        taste.rank(items, &seen)
                    }
                };
                Ok::<_, anyhow::Error>(tracks.into_iter().take(6).collect())
            };
            let result = match tokio::time::timeout(WEAK, load).await {
                Ok(r) => r.map_err(|e| e.to_string()),
                Err(_) => Err(crate::i18n::tr("Слабое подключение к источнику", "Weak connection to source").into()),
            };
            let _ = tx.send(Reply::Results(result));
        });
        (rx, Some(task))
    }
    pub(crate) fn selected_wave(&self) -> Option<&Session> {
        self.player.radio.as_ref().filter(|r| {
            !r.starting()
                && r.choice.channel == self.choice.channel
                && (r.choice.channel != Channel::Spotify || self.player.streaming())
        })
    }

    pub fn change_wave_filter(&mut self) {
        if self.selected_wave().is_none() {
            self.preview();
            return;
        }
        let Some(radio) = self.player.radio.as_mut() else {
            return;
        };
        // Drop the receiver too, so an older response cannot refill the new station.
        radio.reserve.clear();
        radio.pending = None;
        radio.retry = Instant::now();
        radio.restart = true;
        radio.replace_current = true;
        self.results.clear();
    }
    pub fn cancel_preview(&mut self) {
        if let Some(task) = self.preview_task.take() {
            task.abort();
        }
    }

    pub fn preview(&mut self) {
        self.cancel_preview();
        if self.choice.channel == Channel::Yandex {
            self.tuning.fetch(&self.store.accounts);
        }
        self.results.clear();
        if self.selected_wave().is_some() {
            self.pending = None;
            self.status.clear();
            return;
        }
        self.status = crate::i18n::tr("Подбираем треки…", "Picking tracks…").into();
        let (rx, task) = self.radio_job(self.choice.clone(), &[], true, vec![]);
        self.preview_task = task;
        self.pending = Some(rx);
    }
    pub fn active_station_label(&self) -> Option<String> {
        self.player
            .radio
            .as_ref()
            .filter(|r| !r.starting())
            .and_then(|r| r.choice.station_label())
    }

    pub fn reset_station_to_wave(&mut self) {
        let channel = self
            .player
            .radio
            .as_ref()
            .map(|r| r.choice.channel)
            .unwrap_or(self.choice.channel);
        self.choice = Choice {
            channel,
            seed: None,
            focus: None,
        };
        if let Some(session) = self.player.radio.as_mut() {
            session.choice = self.choice.clone();
            session.restart = true;
            session.replace_current = true;
            session.pending = None;
            session.loading = None;
            session.retry = Instant::now();
            session.reserve.clear();
        } else {
            self.start_wave(0);
        }
    }

    pub fn play_station(&mut self, mut t: Track, artist: bool) {
        t.clear_queue_context();
        let channel = match t.source {
            Source::Spotify(_) => Channel::Spotify,
            Source::Remote(Catalog::Yandex, _) => Channel::Yandex,
            _ => Channel::Online,
        };
        self.choice.channel = channel;
        self.choice.seed = None;
        self.choice.focus = None;
        let choice = Choice {
            channel,
            focus: artist.then(|| t.artist.clone()),
            seed: Some(t.clone()),
        };
        if self.player.current().is_some_and(|c| c.id == t.id)
            && (channel != Channel::Spotify
                || self
                    .player
                    .queue
                    .iter()
                    .all(|t| matches!(t.source, Source::Spotify(_))))
        {
            let mut session = Session::new(choice);
            session.restart = true;
            session.replace_current = true;
            self.player.radio = Some(session);
        } else {
            self.player.start(vec![t], 0);
            self.player.radio = Some(Session::new(choice));
        }
    }
    pub fn recover_unavailable(&mut self, index: usize) {
        let t = &self.player.queue[index];
        let network = matches!(t.source, Source::Remote(..));
        if !network && let Some(local) = self.tracks.iter_mut().find(|x| x.id == t.id) {
            local.available = false;
        }
        let has_more = index + 1 < self.player.queue.len();
        let mut fallback = vec![];
        if network
            && !has_more
            && let Some(session) = self.player.radio.as_mut()
            && session.choice.channel.allows_offline_fallback(self.shell.offline_fallback)
        {
            session.retry = Instant::now() + RETRY;
            session.pending = None;
            session.loading = None;
            fallback = self.local_wave(&self.player.queue[..index], true);
        }
        self.player.unavailable(index, fallback);
    }
    pub fn refill_wave(&mut self) {
        if self.player.current().is_none() || self.player.audition.is_some() {
            return;
        }
        // A failed preload may add a fallback long before the playing track ends.
        if !self.player.paused && std::mem::take(&mut self.player.queue[self.player.index].notify_offline) {
            self.shell.switched_to_local();
        }
        // A restored label cannot turn another provider's queue into Spotify.
        if self
            .player
            .radio
            .as_ref()
            .is_some_and(|r| r.choice.channel == Channel::Spotify)
            && !self.player.streaming()
        {
            self.player.radio = None;
            return;
        }
        let retuning = self.player.radio.as_ref().is_some_and(|r| r.restart);
        if self.player.dormant && !retuning {
            return;
        }
        // Drain pending results even during cooldown, but don't submit a new
        // automatic request when the developer quota has been exhausted.
        if self.player.streaming()
            && !retuning
            && self.player.radio.as_ref().is_none_or(|r| r.pending.is_none())
            && self.player.queue.len().saturating_sub(self.player.index) <= 2
            && self.player.spotify.as_ref().is_some_and(|s| s.api.quota_exhausted())
        {
            return;
        }
        if retuning
            && !self.player.radio.as_ref().is_some_and(|r| r.replace_current)
            && self
                .player
                .radio
                .as_ref()
                .is_some_and(|r| r.pending.is_none() && r.retry <= Instant::now())
        {
            // A live blend has two audible decks. Wait until the swap is complete.
            if !self.player.can_edit() {
                return;
            }
            self.player.clear_recommendations();
        }
        let left = self.player.queue.len().saturating_sub(self.player.index);
        if self.player.radio.is_none()
            && !self.player.paused
            && self.player.pos > 0.
            && self
                .player
                .current()
                .is_some_and(|t| t.duration > 0. && t.duration - self.player.pos <= 90.)
            && self.player.repeat == crate::spotify::Repeat::Off
            && self.wave_settings.continue_radio
            && !self.player.auto_radio_checked
            && left == 1
            && self.player.tail.is_none()
            && (!self.player.streaming()
                || self.player.native().is_some_and(|n| n.queue_end.is_some())
                    && self.player.remote().is_none()
                    && self
                        .player
                        .spotify
                        .as_ref()
                        .is_some_and(|s| s.repeat == crate::spotify::Repeat::Off && !s.shuffle))
        {
            self.player.auto_radio_checked = true;
            let mut choice = Choice::default();
            let mut seeds = online::continuation_seeds(&self.player.queue);
            if self.player.streaming() {
                choice.channel = Channel::Spotify;
                choice.seed = self.player.current().cloned();
            } else if let Some(current) = self
                .player
                .current()
                .filter(|t| matches!(t.source, Source::Remote(Catalog::Yandex, _)))
                && self.store.accounts.yandex.is_some()
            {
                choice.channel = Channel::Yandex;
                choice.seed = Some(current.clone());
            } else if !seeds.is_empty() {
                choice.channel = Channel::Online;
                choice.seed = seeds
                    .iter()
                    .find(|t| t.id == self.player.queue[self.player.index].id)
                    .or_else(|| seeds.first())
                    .cloned();
                seeds.truncate(2);
            }
            let request = self.radio_request(choice.clone(), &self.player.queue, true, seeds);
            let mut station = Session::new(choice);
            station.origin = Some(self.player.index);
            station.pending = Some(request);
            self.player.radio = Some(station);
        }
        let Some(mut radio) = self.player.radio.take() else {
            return;
        };
        if let Some(origin) = radio.origin
            && (self.player.index != origin
                || left != 1
                || !self.wave_settings.continue_radio
                || self.player.repeat != crate::spotify::Repeat::Off)
        {
            return;
        }
        let now = Instant::now();
        let allow_offline = radio.choice.channel.allows_offline_fallback(self.shell.offline_fallback);
        if allow_offline
            && self.player.loading()
            && matches!(
                self.player.current().map(|t| &t.source),
                Some(Source::Remote(..))
            )
        {
            if radio.loading.get_or_insert(now).elapsed() >= WEAK && radio.retry <= now {
                let fallback = self.local_wave(&self.player.queue[..=self.player.index], true);
                if !fallback.is_empty() {
                    self.player.start(fallback, 0);
                    radio.retry = now + RETRY;
                    radio.pending = None;
                }
            }
        } else {
            radio.loading = None
        }
        if !radio.starting() {
            self.player.trim_history();
        }
        // Avoid an immediate second Spotify request while a fresh six-song
        // batch is playing. Leave one full song for prefetch on slow networks.
        let refill_at = if radio.choice.channel == Channel::Spotify { 2 } else { 6 };
        if let Some(rx) = &radio.pending {
            let received = match rx.try_recv() {
                Ok(Reply::Results(r)) => Some(r),
                Err(mpsc::TryRecvError::Disconnected) => Some(Err(crate::i18n::tr("Запрос прерван", "Request interrupted").into())),
                _ => None,
            };
            if let Some(mut result) = received {
                radio.pending = None;
                radio.origin = None;
                if let Ok(items) = &mut result
                    && radio.choice.channel == Channel::Spotify
                {
                    items.retain(|t| matches!(t.source, Source::Spotify(_)));
                    self.apply_local_state(items);
                    items.retain(|t| t.reaction >= 0);
                }
                match result {
                    Ok(mut items) if !items.is_empty() => {
                        if radio.choice.channel != Channel::Spotify {
                            self.apply_local_state(&mut items);
                            items.retain(|t| t.reaction >= 0);
                        }
                        radio.keep_reserve(&mut items, 0);
                        radio.restart = false;
                        if radio.replace_current {
                            radio.replace_current = false;
                            self.player.start(items, 0);
                        } else {
                            self.player.queue.extend(items);
                            if retuning {
                                self.player.sync_order();
                            }
                        }
                        radio.retry = now;
                    }
                    other if radio.choice.channel == Channel::Spotify => {
                        radio.restart = false;
                        radio.replace_current = false;
                        self.player.error = other
                            .err()
                            .map(|error| crate::i18n::format_tr!("Не удалось продолжить волну · {error}", "Could not continue My Wave · {error}"))
                            .unwrap_or_else(|| crate::i18n::tr("В Spotify пока нет новых треков для волны", "No new tracks for My Wave on Spotify yet").into());
                        radio.retry = now + RETRY;
                    }
                    other => {
                        let fallback = if allow_offline {
                            self.local_wave(&self.player.queue, true)
                        } else {
                            vec![]
                        };
                        if fallback.is_empty() && let Err(message) = other {
                            self.player.error = message
                        }
                        self.player.queue.extend(fallback);
                        radio.retry = now + RETRY;
                    }
                }
            }
        } else if left <= refill_at || radio.restart {
            if now >= radio.retry && !radio.refill_reserve(&mut self.player.queue, &self.tracks) {
                let queue_ctx = if radio.replace_current {
                    &[][..]
                } else {
                    &self.player.queue[..]
                };
                radio.pending = Some(self.radio_request(
                    radio.choice.clone(),
                    queue_ctx,
                    radio.restart,
                    vec![],
                ))
            } else if now < radio.retry && left == 1 && self.player.pos > 0. {
                let fallback = if allow_offline {
                    self.local_wave(&self.player.queue, true)
                } else {
                    vec![]
                };
                if fallback.is_empty() {
                    // A tiny library must not retry on every paint.
                    self.player.auto_radio_checked = true;
                    if radio.choice.channel != Channel::Own {
                        self.player.radio = Some(radio);
                    }
                    return;
                }
                self.player.queue.extend(fallback);
            }
        }
        self.player.radio = Some(radio);
    }
    pub fn poll_yandex(&mut self) {
        self.tuning.poll();
        self.ya_account.poll();
        self.refresh_yandex();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn offline_wave_keeps_a_downloaded_edition_and_its_reaction() {
        let mut m = app();
        m.store.accounts.yandex = None;
        m.tracks.clear();
        for id in ["19", "20"] {
            let mut t = Track::new(
                id.into(),
                Source::Remote(Catalog::Yandex, format!("{id}:5")),
                id.into(),
            );
            if id == "19" {
                t.cached = Some("remote/yandex/file.mp3".into());
                t.hash = "asset".into();
                t.reaction = 1;
            }
            m.tracks.push(t)
        }
        let picks = m.local_wave(&[], true);
        assert_eq!(picks.len(), 1);
        assert_eq!(picks[0].id, "19");
        let mut online = [Track::new(
            "web".into(),
            Source::Remote(Catalog::Yandex, "19:7".into()),
            "Title".into(),
        )];
        m.apply_local_state(&mut online);
        assert_eq!(online[0].reaction, 1);
        assert_eq!(online[0].local_path(), picks[0].local_path());
        assert_eq!(online[0].hash, "asset");
    }
    #[test]
    fn station_reserve_preserves_order_and_filters_new_dislikes() {
        let mut radio = Session::new(Choice {
            channel: Channel::Yandex,
            ..Default::default()
        });
        let mut q: Vec<_> = (0..20)
            .map(|id| {
                Track::new(
                    id.to_string(),
                    Source::Remote(Catalog::Yandex, id.to_string()),
                    "Example".into(),
                )
            })
            .collect();
        let mut dislike = q[9].clone();
        dislike.reaction = -1;
        radio.keep_reserve(&mut q, 2);
        assert_eq!(q.len(), 8);
        assert!(radio.refill_reserve(&mut q, &[dislike]));
        assert_eq!(q[8].id, "8");
        assert_eq!(q[9].id, "10");
        assert_eq!(q[13].id, "14");
        radio.expires = Instant::now();
        assert!(!radio.refill_reserve(&mut q, &[]));
    }
    fn app() -> Mora {
        let mut app = Mora::from_store(store::Store::open(None).unwrap(), String::new(), []);
        app.tracks = (0..2)
            .map(|i| {
                Track::new(
                    i.to_string(),
                    Source::File(format!("{i}.wav").into()),
                    format!("Noise {i}"),
                )
            })
            .collect();
        app
    }
    #[test]
    fn opening_the_current_station_keeps_the_prepared_queue() {
        let mut m = app();
        m.player.queue = m.tracks.clone();
        m.player.radio = Some(Session::new(m.choice.clone()));
        m.status = "old".into();
        m.preview();
        assert!(m.pending.is_none());
        assert!(m.status.is_empty());
        assert_eq!(m.player.queue.len(), 2);
        m.player.radio = None;
        m.preview();
        assert!(m.pending.is_some());
        m.poll();
        assert!(!m.results.is_empty());
    }

    #[test]
    fn reactions_follow_provider_ids_across_editions_without_saving_history() {
        let mut m = app();
        for (i, (kind, id, other, edition)) in [
            (Catalog::Yandex, "9:40", Catalog::Yandex, "9:57"),
            (
                Catalog::YouTube,
                "abcdefghijk",
                Catalog::Music,
                "abcdefghijk",
            ),
        ]
        .into_iter()
        .enumerate()
        {
            let t = Track::new(
                format!("known-{i}"),
                Source::Remote(kind, id.into()),
                "Song".into(),
            );
            m.react(t, -1);
            let mut arrived = [Track::new(
                "other".into(),
                Source::Remote(other, edition.into()),
                "Song".into(),
            )];
            m.apply_local_state(&mut arrived);
            assert_eq!(arrived[0].reaction, -1);
            assert_eq!(arrived[0].id, format!("known-{i}"));
            assert_eq!(arrived[0].source, Source::Remote(other, edition.into()));
        }
        let restored = m.store.tracks().unwrap();
        assert_eq!(restored.len(), 2);
        assert!(restored.iter().all(|t| !t.collected() && t.reaction < 0));
        m.react(restored[0].clone(), 1);
        m.react(restored[0].clone(), 0);
        assert_eq!(
            m.store
                .tracks()
                .unwrap()
                .iter()
                .filter(|t| t.collected())
                .count(),
            1
        );
    }

    #[test]
    fn small_wave_recycles_without_repeating_the_current_track() {
        let mut m = app();
        for i in 0..10 {
            let mut t = Track::new(
                format!("seen-{i}"),
                Source::File("test".into()),
                "History".into(),
            );
            t.unsaved = true;
            m.tracks.push(t)
        }
        let picks = m.local_wave(&m.tracks[..2], false);
        assert_eq!(picks.len(), 6);
        for (i, t) in picks.iter().enumerate() {
            assert_eq!(t.id, m.tracks[i % 2].id);
        }
        m.tracks[0].reaction = -1;
        assert!(m.local_wave(&m.tracks[..2], false).is_empty());
    }
    #[test]
    fn missing_first_entry_on_repeat_all_keeps_last_entry_at_its_cursor() {
        let mut m = app();
        m.player.start(m.tracks.clone(), 1);
        m.player.repeat = crate::spotify::Repeat::All;
        m.player.pos = 7.;
        m.recover_unavailable(0);
        assert_eq!(m.player.current().unwrap().id, "1");
        assert_eq!(m.player.index, 0);
        assert_eq!(m.player.pos, 7.);
        assert!(!m.player.paused);
        assert!(!m.tracks[0].available);
    }
    fn spotify_wave() -> Mora {
        let mut m = app();
        let mut yandex = Catalog::Yandex.track("4:2", "Downloaded").unwrap();
        yandex.cached = Some("fixture.mp3".into());
        m.tracks = vec![yandex];
        m.page = crate::Page::Online(Catalog::Wave);
        m.choice.channel = Channel::Spotify;
        assert!(!m.local_wave(&[], true).is_empty());
        m
    }

    #[test]
    fn spotify_empty_queue_and_stale_wave_never_start_yandex() {
        let mut m = spotify_wave();
        m.play_pause();
        assert!(m.player.current().is_none());
        m.results = m.tracks.clone();
        m.start_wave(0);
        assert!(m.player.current().is_none());
        let uri = "spotify:track:0123456789012345678901".to_string();
        m.tracks.push(Track::new(uri.clone(), Source::Spotify(uri), "Selected".into()));
        m.play_pause();
        assert!(m.player.streaming());
        assert_eq!(m.player.queue.len(), 1);
    }

    #[test]
    fn spotify_wave_play_and_refill_ignore_previous_provider_and_repeat() {
        let mut m = spotify_wave();
        m.player.start(m.tracks.clone(), 0);
        m.player.toggle();
        m.player.repeat = crate::spotify::Repeat::All;
        m.player.radio = Some(Session::new(Choice {
            channel: Channel::Yandex,
            ..Default::default()
        }));
        let uri = "spotify:track:0123456789012345678901".to_string();
        let pick = Track::new(uri.clone(), Source::Spotify(uri), "Selected".into());
        m.results = vec![pick];
        m.play_pause();
        assert_eq!(m.player.repeat, crate::spotify::Repeat::Off);
        assert!(m.player.streaming() && m.selected_wave().is_some());
        m.player.dormant = false;
        m.player.paused = false;
        let (tx, rx) = mpsc::channel();
        m.player.radio.as_mut().unwrap().pending = Some(rx);
        tx.send(Reply::Results(Ok(m.tracks.clone()))).unwrap();
        m.refill_wave();
        assert_eq!(m.player.queue.len(), 1);
        assert!(m.player.radio.as_ref().unwrap().retry > Instant::now());
        m.player.finish_track();
        assert!(m.player.current().is_none());
    }

    #[test]
    fn spotify_preview_failure_never_offers_downloaded_yandex() {
        let mut m = spotify_wave();
        let (tx, rx) = mpsc::channel();
        m.pending = Some(rx);
        tx.send(Reply::Results(Err("Spotify 429".into()))).unwrap();
        m.poll();
        assert!(m.results.is_empty());
        assert_eq!(m.status, "Spotify 429");
    }

    #[tokio::test]
    async fn spotify_wave_does_not_immediately_request_a_second_batch() {
        let mut m = spotify_wave();
        m.results = (0..6)
            .map(|i| {
                let uri = format!("spotify:track:{i:022}");
                Track::new(uri.clone(), Source::Spotify(uri), format!("Track {i}"))
            })
            .collect();
        m.start_wave(0);
        m.player.dormant = false;
        m.player.paused = false;
        m.player.pos = 3.;
        m.refill_wave();
        assert!(m.player.radio.as_ref().unwrap().pending.is_none());
        assert_eq!(m.player.queue.len(), 6);
        m.player.index = 4;
        m.refill_wave();
        assert!(m.player.radio.as_ref().unwrap().pending.is_some());
    }

    #[test]
    fn spotify_refill_failure_and_cooldown_never_append_yandex() {
        let mut m = spotify_wave();
        let uri = "spotify:track:0123456789012345678901".to_string();
        m.results = vec![Track::new(
            uri.clone(),
            Source::Spotify(uri),
            "Selected".into(),
        )];
        m.start_wave(0);
        m.player.dormant = false;
        m.player.paused = false;
        m.player.pos = 7.;
        let (tx, rx) = mpsc::channel();
        m.player.radio.as_mut().unwrap().pending = Some(rx);
        tx.send(Reply::Results(Err("Spotify 429".into()))).unwrap();
        for _ in 0..10 {
            m.refill_wave();
            assert_eq!(m.player.queue.len(), 1);
            assert!(m.player.streaming());
            assert_eq!(m.player.pos, 7.);
        }
        m.player.finish_track();
        assert!(m.player.current().is_none());
    }

    #[test]
    fn unavailable_soundcloud_tracks_cannot_drain_a_refilling_queue() {
        use crate::spotify::Repeat;
        for repeat in [Repeat::Off, Repeat::All, Repeat::One] {
            let mut m = app();
            let track = Catalog::SoundCloud.track("12345", "Unavailable").unwrap();
            m.player.start(vec![track.clone()], 0);
            m.player.repeat = repeat;
            m.player.radio = Some(Session::new(Choice::default()));
            // The station may return the same recommendation before each failure.
            for _ in 0..3 {
                m.player.queue.push(track.clone());
                m.player.error = "SoundCloud".into();
                m.recover_unavailable(0);
            }
            assert!(m.player.paused && m.player.dormant && !m.player.loading());
            assert!(m.player.error.contains("SoundCloud"));
            for _ in 0..5 {
                m.refill_wave();
                assert!(m.player.tick(&m.store, &mut m.tracks).is_none());
            }
            assert_eq!(m.player.queue.len(), 2);
            assert!(m.player.take_history().is_empty());
            m.player.toggle();
            assert!(!m.player.paused && !m.player.dormant && m.player.error.is_empty());
            m.recover_unavailable(0);
            assert!(!m.player.paused);
            assert_eq!(m.player.queue.len(), 1);
        }
    }

    #[test]
    fn offline_fallback_is_disabled_for_stalls_errors_and_empty_refills_by_default() {
        let mut m = app();
        let online = Catalog::YouTube.track("abcdefghijk", "Remote").unwrap();
        m.player.start(vec![online], 0);
        let mut radio = Session::new(Choice { channel: Channel::Online, ..Default::default() });
        radio.loading = Some(Instant::now() - WEAK);
        let (tx, rx) = mpsc::channel();
        radio.pending = Some(rx);
        tx.send(Reply::Results(Err("offline".into()))).unwrap();
        m.player.radio = Some(radio);
        m.refill_wave();
        assert_eq!(m.player.queue.len(), 1);
        assert!(matches!(m.player.queue[0].source, Source::Remote(..)));
        m.recover_unavailable(0);
        assert!(m.player.current().is_none());
    }

    #[test]
    fn failed_preload_preserves_playing_track_and_temporarily_switches_offline() {
        let mut m = app();
        m.shell.offline_fallback = true;
        let online = Track::new(
            "remote".into(),
            Source::Remote(Catalog::YouTube, "abcdefghijk".into()),
            "Sample".into(),
        );
        m.player.start(vec![m.tracks[0].clone(), online.clone()], 0);
        m.player.pos = 18.;
        m.player.radio = Some(Session::new(Choice {
            channel: Channel::Online,
            ..Default::default()
        }));
        m.recover_unavailable(1);
        assert_eq!(m.player.pos, 18.);
        assert_eq!(m.player.current().unwrap().id, "0");
        assert_eq!(m.player.queue[1].id, "1");
        assert!(m.player.radio.as_ref().unwrap().retry > Instant::now());
        m.player.start(vec![online], 0);
        m.player.radio = Some(Session::new(Choice::default()));
        m.recover_unavailable(0);
        assert!(matches!(
            m.player.current().unwrap().source,
            Source::File(_)
        ));
        assert!(!m.player.paused);
    }
    #[test]
    fn continuation_waits_for_the_last_ninety_seconds_and_respects_pause_and_repeat() {
        let mut m = app();
        m.tracks[0].duration = 120.;
        m.player.start(vec![m.tracks[0].clone()], 0);
        m.player.pos = 29.;
        m.refill_wave();
        m.player.pos = 30.;
        m.player.paused = true;
        m.refill_wave();
        m.player.paused = false;
        m.player.repeat = crate::spotify::Repeat::One;
        m.refill_wave();
        assert!(!m.player.auto_radio_checked && m.player.radio.is_none());
        m.player.repeat = crate::spotify::Repeat::Off;
        m.refill_wave();
        assert!(m.player.queue.len() > 1);
        assert_eq!(m.player.queue[1].id, "1");
    }

    #[test]
    fn queue_end_waits_for_radio_but_user_edits_invalidate_a_late_result() {
        for edit in ["append", "repeat", "disable", "wait"] {
            let mut m = app();
            m.player.start(vec![m.tracks[0].clone()], 0);
            let mut session = Session::new(Choice::default());
            let (tx, rx) = mpsc::channel();
            session.pending = Some(rx);
            session.origin = Some(0);
            m.player.radio = Some(session);
            match edit {
                "append" => m.player.enqueue(m.tracks[0].clone(), false),
                "repeat" => m.player.repeat = crate::spotify::Repeat::All,
                "disable" => m.wave_settings.continue_radio = false,
                _ => {
                    m.player.finish_track();
                    m.player.tick(&m.store, &mut m.tracks);
                    assert_eq!(m.player.current().unwrap().id, "0");
                    assert!(m.player.loading());
                }
            }
            tx.send(Reply::Results(Ok(vec![m.tracks[1].clone()])))
                .unwrap();
            m.refill_wave();
            if edit == "wait" {
                m.player.tick(&m.store, &mut m.tracks);
                assert_eq!(m.player.current().unwrap().id, "1");
                assert!(m.player.queue[0].heard);
                assert!(!m.player.paused);
            } else {
                assert!(m.player.radio.is_none());
                assert!(m.player.queue.iter().all(|t| t.id == "0"));
            }
        }
    }
    #[test]
    fn a_single_file_does_not_retry_radio_on_every_frame() {
        let mut m = app();
        m.tracks.truncate(1);
        m.tracks[0].duration = 30.;
        m.player.start(m.tracks.clone(), 0);
        m.player.pos = 4.;
        for _ in 0..10 {
            m.refill_wave();
        }
        assert!(m.player.radio.is_none());
        assert!(m.player.auto_radio_checked);
        assert_eq!(m.player.queue.len(), 1);
    }
}

#[tokio::test]
async fn yandex_tuning_replaces_restored_and_preloaded_recommendations_but_keeps_manual_additions()
{
    let mut m = Mora::from_store(store::Store::open(None).unwrap(), String::new(), []);
    let station = |i: usize| {
        let mut t = Track::new(
            i.to_string(),
            Source::Remote(Catalog::Yandex, i.to_string()),
            "Example".into(),
        );
        t.station = Some(yandex::Station {
            session: "test".into(),
            batch: None,
        });
        t
    };
    let mut tracks: Vec<_> = (0..4).map(station).collect();
    tracks[2].station = None; // Restored queue, no live station metadata.
    tracks[3].station = None;
    tracks[3].queued_by_user = true;
    m.player.start(tracks, 0);
    m.player.pos = 22.;
    m.player.radio = Some(Session::new(Choice {
        channel: Channel::Yandex,
        ..Default::default()
    }));
    m.choice.channel = Channel::Yandex;
    let (tx, stale) = mpsc::channel();
    m.player.radio.as_mut().unwrap().pending = Some(stale);
    m.change_wave_filter();
    assert!(tx.send(Reply::Results(Ok(vec![station(7)]))).is_err());
    m.store.accounts = Default::default();
    m.refill_wave();
    assert!(m.player.radio.as_ref().unwrap().pending());
    let (fresh, rx) = mpsc::channel();
    m.player.radio.as_mut().unwrap().pending = Some(rx);
    fresh
        .send(Reply::Results(Ok(vec![station(8), station(9)])))
        .unwrap();
    m.refill_wave();
    assert_eq!(m.player.pos, 0.);
    assert_eq!(
        m.player
            .queue
            .iter()
            .map(|t| t.id.as_str())
            .collect::<Vec<_>>(),
        ["8", "9"]
    );
    assert!(!m.player.radio.unwrap().restart);
}

#[test]
fn station_labels_and_reset_to_wave_work() {
    let seed = Track::new(
        "s1".into(),
        Source::Remote(Catalog::Yandex, "123:45".into()),
        "Artist".into(),
    );
    let mut seed_with_title = seed.clone();
    seed_with_title.title = "Track".into();
    seed_with_title.artist = "Artist".into();

    let wave = Choice {
        channel: Channel::Yandex,
        seed: None,
        focus: None,
    };
    assert_eq!(wave.station_label(), None);
    assert_eq!(wave.display_title(), "Моя волна");

    let by_track = Choice {
        channel: Channel::Yandex,
        seed: Some(seed_with_title.clone()),
        focus: None,
    };
    assert_eq!(
        by_track.station_label().as_deref(),
        Some("Похожее на «Track»")
    );
    assert_eq!(by_track.display_title(), "Похожее на «Track»");

    let by_artist = Choice {
        channel: Channel::Yandex,
        seed: Some(seed_with_title.clone()),
        focus: Some("Artist".into()),
    };
    assert_eq!(
        by_artist.station_label().as_deref(),
        Some("Волна по артисту «Artist»")
    );

    let mut m = Mora::from_store(store::Store::open(None).unwrap(), String::new(), []);
    m.play_station(seed_with_title, true);
    assert_eq!(
        m.active_station_label().as_deref(),
        Some("Волна по артисту «Artist»")
    );
    m.reset_station_to_wave();
    assert_eq!(m.active_station_label(), None);
    let session = m.player.radio.as_ref().unwrap();
    assert_eq!(session.choice.channel, Channel::Yandex);
    assert!(session.choice.seed.is_none());
    assert!(session.choice.focus.is_none());
    assert!(session.restart);
    assert!(session.replace_current);
}

#[test]
fn online_radio_skips_to_next_queued_track_without_dumping_yandex_tracks() {
    let mut m = Mora::from_store(store::Store::open(None).unwrap(), String::new(), []);
    let mut cached_yandex = Catalog::Yandex.track("12345", "Yandex Cached").unwrap();
    cached_yandex.cached = Some("12345.mp3".into());
    m.tracks.push(cached_yandex);

    let yt1 = Catalog::YouTube.track("abcdefghijk", "Online 1").unwrap();
    let yt2 = Catalog::YouTube.track("12345678901", "Online 2").unwrap();
    m.player.start(vec![yt1, yt2], 0);
    m.player.dormant = true;
    m.player.radio = Some(Session::new(Choice {
        channel: Channel::Online,
        ..Default::default()
    }));

    m.recover_unavailable(0);
    assert_eq!(m.player.queue.len(), 1);
    assert_eq!(m.player.queue[0].id, "youtube:12345678901");
    assert!(!m.player.error.contains("продолжаем локально"));
}
