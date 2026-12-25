use super::*;
use crate::spotify::{self, Native, Remote, Repeat};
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
    pub(super) fn remote_tick(&mut self) {
        if self.remote().is_some() && self.streaming() && !self.paused {
            self.pos = (self.pos + self.clock.elapsed().as_secs_f32())
                .min(self.queue[self.index].duration);
        }
        while let Some(state) = self.remote().and_then(|r| r.events.try_recv().ok()) {
            let state = match state {
                Ok(data) => data,
                Err(message) => {
                    self.error = message;
                    self.spotify.as_mut().unwrap().remote = None;
                    if self.streaming() && !self.native().is_some_and(|s| s.active) {
                        self.record("stop");
                        self.paused = true;
                        self.radio = None;
                        self.queue.clear();
                    }
                    break;
                }
            };
            if !state.playing && self.local.is_some() {
                continue;
            }
            self.change_spotify_item(state.item);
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

    fn change_spotify_item(&mut self, track: Track) {
        self.dormant = false;
        self.undo = None;
        if self.current().is_some_and(|t| t.source == track.source) {
            return;
        }
        let next = self
            .queue
            .get(self.index + 1)
            .is_some_and(|t| t.source == track.source);
        self.record(if next { "finished" } else { "skip" });
        self.local = None;
        self.pos = 0.;
        let destination = if next {
            Some(self.index + 1)
        } else {
            self.queue.iter().position(|t| t.source == track.source)
        };
        if let Some(index) = destination {
            self.index = index;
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

    pub(super) fn spotify_tick(&mut self) -> bool {
        let mut ended = false;
        while let Some(event) = self.native_mut().and_then(|sp| sp.events.try_recv().ok()) {
            match event {
                PlayerEvent::SessionConnected { .. } => {
                    self.native_mut().unwrap().active = true;
                    self.spotify.as_mut().unwrap().remote = None;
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
                    if self.remote().is_none() && self.streaming() && self.started != 0 {
                        self.record("stop");
                        self.paused = true;
                        self.radio = None;
                        self.queue.clear();
                    }
                }
                _ if self.remote().is_some() => continue,
                PlayerEvent::VolumeChanged { volume }
                    if self.native().is_some_and(|s| s.active) =>
                {
                    self.volume = volume as f32 / 65535.;
                }
                PlayerEvent::TrackChanged { audio_item }
                    if self.native().is_some_and(|s| s.active) =>
                {
                    self.change_spotify_item(spotify::now_playing(&audio_item));
                    ended = false;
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
                PlayerEvent::EndOfTrack { ref track_id, .. }
                | PlayerEvent::Unavailable { ref track_id, .. }
                    if self.matches_spotify(track_id) =>
                {
                    if matches!(event, PlayerEvent::Unavailable { .. }) {
                        self.error = "Трек недоступен в Spotify".into();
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
