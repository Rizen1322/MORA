use super::*;
use crate::spotify::{self, Native, Remote, RemoteFailure, Repeat};
use librespot_core::SpotifyUri;
use librespot_playback::player::PlayerEvent;

impl Playback {
    pub fn native(&self) -> Option<&Native> {
        self.spotify.as_ref()?.native.as_ref()
    }
    pub(super) fn native_mut(&mut self) -> Option<&mut Native> {
        self.spotify.as_mut()?.native.as_mut()
    }

    pub fn remote(&self) -> Option<&Remote> {
        self.spotify.as_ref()?.remote.as_ref()
    }
    pub(crate) fn suspend_spotify(&mut self) {
        if self.streaming() {
            self.record("stop");
            self.paused = true;
            self.dormant = true;
        }
    }
    pub(super) fn remote_tick(&mut self) {
        if self.remote().is_some() && self.streaming() && !self.paused && self.started != 0 {
            self.pos = (self.pos + self.clock.elapsed().as_secs_f32())
                .min(self.queue[self.index].duration);
        }
        while let Some(state) = self.remote().and_then(Remote::next_event) {
            // A device can keep reporting playback after we switch sources.
            let other_source = self.current().is_some() && !self.streaming();
            let state = match state {
                Err(RemoteFailure::Disconnected(message)) => {
                    self.spotify.as_mut().unwrap().remote = None;
                    if other_source {
                        break;
                    }
                    self.error = message;
                    if !self.native().is_some_and(|s| s.active) {
                        self.suspend_spotify();
                    }
                    break;
                }
                _ if other_source => continue,
                Err(RemoteFailure::Command(message)) => {
                    self.error = message;
                    continue;
                }
                Err(RemoteFailure::Start(message)) => {
                    self.error = message;
                    self.suspend_spotify();
                    continue;
                }
                Ok(state) => state,
            };
            let restarted = state.playing
                && state.pos < 5.
                && self.pos > 5.
                && self.pos + 4. >= state.item.duration;
            self.change_spotify_item(state.item, restarted);
            self.pos = state.pos;
            self.paused = !state.playing;
            if state.playing && self.started == 0 {
                self.started = store::now();
                self.clock = Instant::now();
            }
            if let Some(v) = state.volume {
                self.volume = v;
            }
            let sp = self.spotify.as_mut().unwrap();
            sp.shuffle = state.shuffle;
            sp.repeat = state.repeat;
        }
    }
    fn matches_spotify(&self, id: &SpotifyUri) -> bool {
        matches!(self.current().map(|t|&t.source), Some(Source::Spotify(uri)) if id.to_uri().as_ref().ok()==Some(uri))
    }

    fn change_spotify_item(&mut self, track: Track, new_playback: bool) {
        self.dormant = false;
        let same = self.current().is_some_and(|t| t.source == track.source);
        if same && (!new_playback || self.started == 0) {
            self.queue[self.index].fill_spotify_metadata(&track);
            return;
        }
        self.undo = None;
        if same
            && self
                .spotify
                .as_ref()
                .is_some_and(|s| s.repeat == Repeat::One)
        {
            self.record("finished");
            self.pos = 0.;
            return;
        }
        let next = self
            .queue
            .get(self.index + 1)
            .is_some_and(|t| t.source == track.source);
        self.record(if next || same { "finished" } else { "skip" });
        self.local = None;
        self.pos = 0.;
        let destination = if next {
            Some(self.index + 1)
        } else {
            self.queue
                .iter()
                .enumerate()
                .skip(self.index + 1)
                .find(|(_, t)| t.source == track.source)
                .map(|(i, _)| i)
                .or_else(|| self.queue.iter().position(|t| t.source == track.source))
        };
        if let Some(index) = destination {
            self.index = index;
            self.queue[index].fill_spotify_metadata(&track);
        } else {
            // A transfer from another client owns the queue from this point.
            self.tail = None;
            self.radio = None;
            self.queue = vec![track];
            self.index = 0;
            if let Some(sp) = self.native_mut() {
                sp.queue_end = None;
            }
        }
    }

    fn fail_spotify_playback(&mut self) {
        // Stop Connect's own automatic advance before processing queued events.
        // Leave the selection intact for explicit retry or manual Next.
        self.native_mut().unwrap().stop();
        self.end_deferred = false;
        self.suspend_spotify();
        self.error = crate::i18n::tr("Spotify не смог воспроизвести трек в MORA. Откройте приложение Spotify и выберите устройство Connect.", "Spotify could not play this track in MORA. Open Spotify and choose a Connect device.").into();
    }

    pub(super) fn spotify_tick(&mut self) -> bool {
        if self.native().is_some_and(|sp| sp.output.failed()) {
            self.error =
                crate::i18n::tr("Нет звука Spotify. Проверьте устройство вывода и возобновите воспроизведение", "No Spotify audio. Check your output device and resume playback")
                    .into();
        }
        let mut ended = false;
        while let Some(event) = self.native_mut().and_then(|sp| sp.events.try_recv().ok()) {
            match event {
                // Selecting this computer explicitly clears the remote in the
                // device menu. A late local handshake cannot undo a new target.
                PlayerEvent::SessionConnected { .. } if self.remote().is_none() => {
                    self.native_mut().unwrap().active = true;
                }
                PlayerEvent::ShuffleChanged { shuffle } => {
                    self.spotify.as_mut().unwrap().shuffle = shuffle
                }
                PlayerEvent::RepeatChanged { context, track } => {
                    self.spotify.as_mut().unwrap().repeat = if track {
                        Repeat::One
                    } else if context {
                        Repeat::All
                    } else {
                        Repeat::Off
                    }
                }
                PlayerEvent::SessionDisconnected { .. } => {
                    let sp = self.native_mut().unwrap();
                    sp.active = false;
                    sp.queue_end = None;
                    if self.remote().is_none() {
                        self.suspend_spotify();
                    }
                }
                _ if self.remote().is_some() || !self.native().is_some_and(|s| s.active) => {
                    continue;
                }
                PlayerEvent::PlayRequestIdChanged { play_request_id } => {
                    let sp = self.native_mut().unwrap();
                    sp.request_id = Some(play_request_id);
                    sp.loading_track = None;
                }
                _ if event
                    .get_play_request_id()
                    .zip(self.native().and_then(|sp| sp.request_id))
                    .is_some_and(|(event_id, current)| event_id != current) =>
                {
                    continue;
                }
                PlayerEvent::Loading { track_id, .. } => {
                    self.native_mut().unwrap().loading_track = Some(track_id);
                }
                PlayerEvent::VolumeChanged { volume }
                    if self.native().is_some_and(|s| s.active) =>
                {
                    self.volume = volume as f32 / 65535.;
                }
                PlayerEvent::TrackChanged { audio_item }
                    if self.native().is_some_and(|s| s.active) =>
                {
                    let native = self.native_mut().unwrap();
                    native.loading_track = None;
                    let refresh = std::mem::take(&mut native.refreshing);
                    self.change_spotify_item(spotify::now_playing(&audio_item), !refresh);
                    ended = false;
                }
                PlayerEvent::TimeToPreloadNextTrack { track_id, .. }
                    if self.matches_spotify(&track_id) =>
                {
                    if let Some(native) = self.native().filter(|n| !n.connected())
                        && let Some(i) =
                            super::next_index(&self.queue, self.index, self.repeat, false)
                    {
                        native.preload(&self.queue[i]);
                    }
                }
                PlayerEvent::PositionChanged {
                    track_id,
                    position_ms,
                    ..
                }
                | PlayerEvent::Seeked {
                    track_id,
                    position_ms,
                    ..
                }
                | PlayerEvent::PositionCorrection {
                    track_id,
                    position_ms,
                    ..
                } if self.matches_spotify(&track_id) => {
                    self.pos = position_ms as f32 / 1000.;
                }
                PlayerEvent::Playing {
                    track_id,
                    position_ms,
                    ..
                } if self.matches_spotify(&track_id) => {
                    self.pos = position_ms as f32 / 1000.;
                    self.paused = false;
                    if self.started == 0 {
                        self.started = store::now();
                        self.clock = Instant::now();
                    }
                }
                PlayerEvent::Paused {
                    track_id,
                    position_ms,
                    ..
                } if self.matches_spotify(&track_id) => {
                    self.pos = position_ms as f32 / 1000.;
                    self.paused = true;
                }
                // Connect also sends Unavailable for speculative preloads. A failed
                // foreground load can precede TrackChanged when Connect advances.
                PlayerEvent::Unavailable { ref track_id, .. }
                    if self.streaming()
                        && (self.matches_spotify(track_id)
                            || self
                                .native()
                                .is_some_and(|n| n.loading_track.as_ref() == Some(track_id))) =>
                {
                    self.fail_spotify_playback();
                    ended = false;
                }
                PlayerEvent::EndOfTrack { ref track_id, .. } if self.matches_spotify(track_id) => {
                    if self.started == 0
                        || (self.pos < 1.
                            && self.elapsed < Duration::from_secs(1)
                            && self.current().is_some_and(|t| t.duration > 2.))
                    {
                        self.fail_spotify_playback();
                        ended = false;
                        continue;
                    }
                    // Connect advances within the supplied context. MORA only
                    // takes over at its boundary, e.g. before a local file.
                    ended = self
                        .spotify
                        .as_ref()
                        .is_some_and(|s| s.repeat == Repeat::Off && !s.shuffle)
                        && self
                            .native()
                            .and_then(|s| s.queue_end)
                            .is_some_and(|end| self.index + 1 >= end);
                }
                PlayerEvent::Stopped { track_id, .. }
                    if self.matches_spotify(&track_id) && self.started != 0 =>
                {
                    self.paused = true;
                }
                _ => {}
            }
        }
        ended
    }
}

#[test]
fn losing_the_device_keeps_the_queue_position_for_explicit_resume() {
    let mut p = Playback::new(&Value::Null);
    let t = Track::new(
        "one".into(),
        Source::Spotify("spotify:track:0123456789012345678901".into()),
        "Sample".into(),
    );
    p.queue = vec![t.clone(), t];
    p.index = 1;
    p.started = 1;
    p.elapsed = Duration::from_secs(8);
    p.pos = 42.;
    p.suspend_spotify();
    assert!(p.dormant && p.paused);
    assert_eq!((p.index, p.queue.len(), p.pos), (1, 2, 42.));
    assert_eq!(p.take_history()[0].1, "stop");
}

#[test]
fn fresh_spotify_playback_advances_duplicates_but_polling_does_not() {
    let mut p = Playback::new(&Value::Null);
    let item = Track::new(
        "x".into(),
        Source::Spotify("spotify:track:0123456789012345678901".into()),
        "Test".into(),
    );
    p.queue = vec![item.clone(), item.clone(), item.clone()];
    p.started = 1;
    p.elapsed = Duration::from_secs(8);
    p.change_spotify_item(item.clone(), false);
    assert_eq!(p.index, 0);
    p.change_spotify_item(item.clone(), true);
    assert_eq!(p.index, 1);
    assert_eq!(p.take_history()[0].1, "finished");
    p.change_spotify_item(item, true);
    assert_eq!(p.index, 1);
}
