use crate::{
    audio::{self, Event},
    library::{Source, Track},
    spotify::Spotify,
    store::{self, Store},
    wave::Play,
};
use librespot_core::SpotifyUri;
use librespot_playback::{mixer::Mixer, player::PlayerEvent};
use serde_json::Value;
use std::time::{Duration, Instant};

pub struct Playback {
    pub queue: Vec<Track>,
    pub index: usize,
    pub paused: bool,
    pub pos: f32,
    pub volume: f32,
    pub spotify: Option<Spotify>,
    pub error: String,
    pub radio: Option<crate::radio::Session>,
    pub mix: Value,
    pub sound: Value,
    pub last_transition: Option<Value>,
    local: Option<audio::Session>,
    pub started: i64,
    elapsed: Duration,
    clock: Instant,
    pending: Vec<(Play, &'static str)>,
}
impl Playback {
    pub fn new(settings: &Value) -> Self {
        Self {
            queue: vec![],
            index: 0,
            paused: true,
            pos: 0.,
            volume: settings["volume"].as_f64().unwrap_or(0.7).clamp(0., 1.) as f32,
            spotify: None,
            error: String::new(),
            radio: None,
            mix: audio::mix_settings(&settings["automix"]),
            sound: settings["sound"].clone(),
            last_transition: None,
            local: None,
            started: 0,
            elapsed: Duration::ZERO,
            clock: Instant::now(),
            pending: vec![],
        }
    }
    pub fn trim_history(&mut self) {
        if self.index > 220 {
            let cut = self.index - 200;
            self.queue.drain(..cut);
            self.index -= cut;
            if let Some(local) = &mut self.local {
                local.rebase(cut)
            }
        }
    }
    pub fn current(&self) -> Option<&Track> {
        self.queue.get(self.index)
    }
    pub fn streaming(&self) -> bool {
        matches!(self.current().map(|t| &t.source), Some(Source::Spotify(_)))
    }
    pub fn loading(&self) -> bool {
        self.current().is_some()
            && !self.streaming()
            && self.local.as_ref().is_none_or(audio::Session::loading)
    }
    fn record(&mut self, reason: &'static str) {
        if let Some(t) = self.current() {
            if self.started != 0 && !self.elapsed.is_zero() {
                let play = Play {
                    id: t.id.clone(),
                    at: self.started,
                    played_ms: self.elapsed.as_millis() as i64,
                    duration_ms: (t.duration * 1000.).round() as i64,
                    skipped: reason == "skip",
                };
                self.pending.push((play, reason));
            }
        }
        self.started = 0;
        self.elapsed = Duration::ZERO;
        self.clock = Instant::now();
    }
    pub fn take_history(&mut self) -> Vec<(Play, &'static str)> {
        std::mem::take(&mut self.pending)
    }
    fn halt(&mut self, reason: &'static str) {
        self.record(reason);
        self.local = None;
        if self.streaming() {
            if let Some(sp) = &self.spotify {
                sp.player.stop();
            }
        }
        self.pos = 0.;
        self.paused = true;
    }
    pub fn stop(&mut self) {
        self.halt("stop");
        self.queue.clear();
        self.radio = None;
    }
    pub fn start(&mut self, queue: Vec<Track>, index: usize) {
        self.halt("skip");
        self.radio = None;
        self.queue = queue;
        self.select(index)
    }
    fn select(&mut self, index: usize) {
        self.index = index;
        self.error.clear();
        self.pos = 0.;
        self.paused = false;
        if let Some(Source::Spotify(uri)) = self.queue.get(index).map(|t| &t.source) {
            let Some(sp) = self.spotify.as_mut() else {
                self.error = "Войдите в Spotify".into();
                self.stop();
                return;
            };
            let Ok(id) = SpotifyUri::from_uri(uri) else {
                self.error = "Некорректный трек Spotify".into();
                self.stop();
                return;
            };
            while sp.events.try_recv().is_ok() {}
            sp.mixer.set_volume((self.volume * 65535.) as u16);
            sp.player.load(id, true, 0);
        }
    }
    pub fn step(&mut self, delta: isize) {
        if self.queue.is_empty() {
            return;
        }
        if delta == 1 && !self.paused && self.local.as_mut().is_some_and(audio::Session::next) {
            return;
        }
        let i = (self.index as isize + delta).rem_euclid(self.queue.len() as isize) as usize;
        self.halt("skip");
        self.select(i)
    }
    pub fn toggle(&mut self) {
        if self.current().is_none() {
            return;
        }
        self.paused = !self.paused;
        self.clock = Instant::now();
        if let Some(session) = &self.local {
            session.pause(self.paused)
        } else if self.streaming() {
            let sp = self.spotify.as_ref().unwrap();
            if self.paused {
                sp.player.pause()
            } else {
                sp.player.play()
            }
        }
    }
    pub fn seek(&mut self, pos: f32) {
        if self.loading() {
            return;
        }
        if let Some(session) = &mut self.local {
            session.seek(pos)
        } else if self.streaming() {
            self.spotify
                .as_ref()
                .unwrap()
                .player
                .seek((pos * 1000.) as u32)
        }
        self.pos = pos;
    }
    pub fn update_mix(&mut self) {
        if let Some(session) = &mut self.local {
            session.configure(&self.mix);
        }
    }
    pub fn set_volume(&mut self) {
        if let Some(session) = &self.local {
            session.volume(self.volume)
        }
        if let Some(sp) = &self.spotify {
            sp.mixer.set_volume((self.volume * 65535.) as u16)
        }
    }
    fn spotify_tick(&mut self) -> bool {
        let Source::Spotify(uri) = &self.queue[self.index].source else {
            return false;
        };
        let Ok(id) = SpotifyUri::from_uri(uri) else {
            return false;
        };
        let sp = self.spotify.as_mut().unwrap();
        while let Ok(event) = sp.events.try_recv() {
            match event {
                PlayerEvent::PositionChanged {
                    track_id,
                    position_ms,
                    ..
                }
                | PlayerEvent::Playing {
                    track_id,
                    position_ms,
                    ..
                } if track_id == id => {
                    self.pos = position_ms as f32 / 1000.;
                    if self.started == 0 {
                        self.started = store::now()
                    }
                }
                PlayerEvent::EndOfTrack { track_id, .. } if track_id == id => return true,
                PlayerEvent::Unavailable { track_id, .. } if track_id == id => {
                    self.error = "Трек недоступен в Spotify".into();
                    self.stop();
                    break;
                }
                _ => {}
            }
        }
        false
    }
    pub fn tick(&mut self, store: &Store, library: &mut [Track]) {
        if self.current().is_none() {
            return;
        }
        let now = Instant::now();
        if !self.paused && self.started != 0 {
            self.elapsed += now - self.clock
        }
        self.clock = now;
        let mut ended = false;
        if self.streaming() {
            ended = self.spotify_tick()
        } else {
            let session = self.local.get_or_insert_with(|| {
                audio::Session::new(
                    self.index,
                    &self.queue,
                    store,
                    self.volume,
                    &self.mix,
                    &self.sound,
                )
            });
            let events = match session.tick(&mut self.queue, store, self.paused, self.pos) {
                Ok(events) => events,
                Err(e) => {
                    self.error = format!("Не удалось воспроизвести трек · {e}");
                    self.stop();
                    return;
                }
            };
            for event in events {
                match event {
                    Event::Position(pos) => {
                        self.pos = pos;
                        if self.started == 0 && pos > 0. {
                            self.started = store::now()
                        }
                    }
                    Event::Swapped(i) => {
                        self.record("transition");
                        self.index = i;
                        self.pos = 0.;
                        self.started = store::now();
                    }
                    Event::Analyzed(i) => {
                        let t = &self.queue[i];
                        if let Some(entry) = library.iter_mut().find(|x| x.id == t.id) {
                            entry.features = t.features.clone();
                            entry.duration = t.duration;
                        }
                    }
                    Event::Transition(plan, outcome) => {
                        if let Err(e) = store.transition(&plan, &outcome) {
                            self.error = e.to_string()
                        }
                        self.last_transition = Some(plan);
                    }
                    Event::Ended => ended = true,
                    Event::Error(e) => self.error = e,
                }
            }
        }
        if ended {
            self.halt("finished");
            if self.index + 1 < self.queue.len() {
                self.select(self.index + 1)
            } else {
                self.stop()
            }
        }
    }
}
