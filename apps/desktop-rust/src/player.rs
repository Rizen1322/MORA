use crate::{
    audio::{self, Event},
    library::{Source, Track},
    spotify::{Control, Spotify},
    store::{self, Store},
    wave::Play,
};
mod connect;
mod queue;
pub(crate) mod versions;
pub use queue::{Edit, next_index};
use serde_json::Value;
use std::time::{Duration, Instant};

pub struct Playback {
    pub queue: Vec<Track>,
    pub(crate) downloads: Vec<crate::downloads::Job>,
    pub index: usize,
    pub paused: bool,
    pub dormant: bool,
    pub pos: f32,
    pub volume: f32,
    pub spotify: Option<Spotify>,
    pub tail: Option<crate::spotify::Tail>,
    pub audition: Option<Value>,
    pub error: String,
    pub radio: Option<crate::radio::Session>,
    pub auto_radio_checked: bool,
    end_deferred: bool,
    failed_preload: Option<Source>,
    pub(crate) unavailable_ids: std::collections::HashSet<String>,
    pub(crate) alternatives: std::collections::HashMap<String, Box<Track>>,
    pub repeat: crate::spotify::Repeat,
    pub shuffled: bool,
    undo: Option<queue::Undo>,
    pub(crate) queue_dirty: bool,
    pub mix: Value,
    pub sound: audio::sound::Sound,
    pub uncensored: bool,
    pub last_transition: Option<(i64, Value)>,
    pub local: Option<audio::Session>,
    #[cfg(feature = "discord-voice")]
    voice: Option<std::sync::Arc<crate::discord::bot::Tap>>,
    pub started: i64,
    elapsed: Duration,
    clock: Instant,
    pending: Vec<(Play, &'static str, Track)>,
}
impl Playback {
    pub fn new(settings: &Value) -> Self {
        Self {
            queue: vec![],
            downloads: vec![],
            index: 0,
            paused: true,
            dormant: false,
            pos: 0.,
            volume: settings["volume"].as_f64().unwrap_or(0.7).clamp(0., 1.) as f32,
            spotify: None,
            tail: None,
            audition: None,
            error: String::new(),
            radio: None,
            auto_radio_checked: false,
            end_deferred: false,
            failed_preload: None,
            unavailable_ids: Default::default(),
            alternatives: Default::default(),
            repeat: Default::default(),
            shuffled: false,
            undo: None,
            queue_dirty: false,
            mix: audio::mix_settings(&settings["automix"]),
            sound: audio::sound::Sound::read(settings.get("sound").unwrap_or(&settings["audio"])),
            uncensored: settings["yandex"]["uncensored"] == true,
            last_transition: None,
            local: None,
            #[cfg(feature = "discord-voice")]
            voice: None,
            started: 0,
            elapsed: Duration::ZERO,
            clock: Instant::now(),
            pending: vec![],
        }
    }
    pub fn trim_history(&mut self) {
        if self.index > 220
            && self.repeat == crate::spotify::Repeat::Off
            && self
                .local
                .as_ref()
                .is_none_or(|session| !session.transitioning)
        {
            let cut = self.index - 200;
            self.queue.drain(..cut);
            self.index -= cut;
            if let Some(sp) = self.native_mut() {
                sp.queue_end = sp.queue_end.map(|end| end.saturating_sub(cut));
            }
            if let Some(local) = &mut self.local {
                local.rebase(cut)
            }
        }
    }
    pub(crate) fn downloading(&self, t: &Track) -> bool {
        self.downloads.iter().any(|job| job.track.source.same_recording(&t.source))
    }
    pub fn current(&self) -> Option<&Track> {
        self.queue.get(self.index)
    }
    pub fn played_ms(&self) -> i64 {
        self.elapsed.as_millis() as i64
    }
    pub fn streaming(&self) -> bool {
        matches!(self.current().map(|t| &t.source), Some(Source::Spotify(_)))
    }
    #[cfg(feature = "discord-voice")]
    pub fn set_voice(&mut self, tap: Option<std::sync::Arc<crate::discord::bot::Tap>>) {
        if tap.is_some() {
            // Re-open at the current cursor with no previous crossfade or reverb history.
            self.local = None;
        } else if let Some(session) = &mut self.local {
            session.attach_voice(None);
        }
        self.voice = tap;
    }
    pub fn set_uncensored(&mut self, enabled: bool) {
        self.uncensored = enabled;
        if let Some(session) = &mut self.local {
            session.set_uncensored(enabled);
        }
    }

    pub fn set_quality(&mut self, quality: audio::sound::Quality) {
        if self.sound.quality != quality {
            self.sound.quality = quality;
            if let Some(session) = &mut self.local {
                session.quality(quality, &self.queue);
            }
        }
    }
    pub fn sample_rate(&self) -> Option<u32> {
        if self.dormant || self.current().is_none() {
            return None;
        }
        if self.streaming() {
            return self
                .native()
                .filter(|n| n.active && self.remote().is_none())?
                .output
                .sample_rate();
        }
        self.local.as_ref()?.sample_rate()
    }
    pub fn loading(&self) -> bool {
        if self.dormant || self.current().is_none() {
            return false;
        }
        if self.end_deferred {
            return true;
        }
        if self.streaming() {
            return self
                .spotify
                .as_ref()
                .is_some_and(|s| s.remote.is_none() && s.connecting());
        }
        self.local.as_ref().is_none_or(audio::Session::loading)
    }
    fn record(&mut self, reason: &'static str) {
        if matches!(reason, "finished" | "transition")
            && let Some(t) = self.queue.get_mut(self.index)
        {
            t.heard = true;
        }
        if let Some(t) = self.current()
            && self.started != 0
            && !self.elapsed.is_zero()
        {
            let play = Play {
                id: t.id.clone(),
                at: self.started,
                played_ms: if t.duration > 0. {
                    (self.elapsed.as_millis() as i64).min((t.duration * 1000.).round() as i64)
                } else {
                    self.elapsed.as_millis() as i64
                },
                duration_ms: (t.duration * 1000.).round() as i64,
                skipped: reason == "skip",
            };
            self.pending.push((play, reason, t.clone()));
        }
        self.started = 0;
        self.elapsed = Duration::ZERO;
        self.clock = Instant::now();
    }
    pub fn take_history(&mut self) -> Vec<(Play, &'static str, Track)> {
        std::mem::take(&mut self.pending)
    }
    fn halt(&mut self, reason: &'static str) {
        self.end_deferred = false;
        self.record(reason);
        let dormant = std::mem::take(&mut self.dormant);
        self.local = None;
        if self.streaming() && !dormant {
            if let Some(remote) = self.remote() {
                remote.leave(reason == "skip");
            } else if let Some(sp) = self.native_mut() {
                sp.stop();
            }
        }
        self.pos = 0.;
        self.paused = true;
    }
    pub fn stop(&mut self) {
        self.audition = None;
        self.tail = None;
        self.halt("stop");
        self.queue.clear();
        self.radio = None;
        self.undo = None;
    }
    fn leave_current(&mut self, next: &Source, reason: &'static str) {
        if self.streaming() && matches!(next, Source::Spotify(_)) {
            self.record(reason);
        } else {
            self.halt(reason);
        }
    }
    pub fn start(&mut self, queue: Vec<Track>, index: usize) {
        self.start_at(queue, index, 0.);
    }
    pub fn start_at(&mut self, queue: Vec<Track>, index: usize, position: f32) {
        let Some(next) = queue.get(index) else { return };
        self.leave_current(&next.source, "skip");
        self.radio = None;
        self.tail = None;
        self.audition = None;
        self.shuffled = false;
        self.repeat = Default::default();
        self.queue = queue;
        self.queue_dirty = true;
        self.select_at(index, position)
    }
    fn select(&mut self, index: usize) {
        self.select_at(index, 0.);
    }
    fn select_at(&mut self, index: usize, position: f32) {
        self.end_deferred = false;
        self.undo = None;
        self.index = index;
        self.auto_radio_checked = false;
        self.error.clear();
        self.pos = position.max(0.);
        self.play_at_cursor();
    }
    pub(crate) fn play_at_cursor(&mut self) {
        self.failed_preload = None;
        self.dormant = false;
        self.paused = false;
        if self.streaming() {
            let result = match &mut self.spotify {
                None => Err(crate::i18n::tr("Войдите в Spotify", "Sign in to Spotify").to_string()),
                Some(s) => s
                    .load(
                        &self.queue,
                        self.index,
                        self.volume,
                        (self.pos * 1000.).round() as u32,
                        self.sound.quality,
                    )
                    .map_err(|e| e.to_string()),
            };
            if let Err(message) = result {
                self.error = message;
                self.dormant = true;
                self.paused = true;
            }
        }
    }
    pub fn step(&mut self, delta: isize) {
        self.step_with_transition(delta, true);
    }

    pub fn step_with_transition(&mut self, delta: isize, transition: bool) {
        if self.queue.is_empty() {
            return;
        }
        // After a rejected load the device may still hold a different queue.
        // Manual Next must start our next selection, not advance that old queue.
        if self.streaming() && !self.dormant && self.remote().is_some() {
            self.spotify
                .as_ref()
                .unwrap()
                .control(Control::Step(delta > 0));
            return;
        }
        if self.streaming() && self.native().is_some_and(|sp| sp.step_remote(delta > 0)) {
            return;
        }
        if delta == 1 {
            let mut next = next_index(&self.queue, self.index, self.repeat, true);
            // A second press may arrive before the first crossfade swaps decks.
            if let Some(i) = next
                && self.local.as_ref().is_some_and(|s| s.pending_skip(i, &self.queue[i]))
            {
                next = next_index(&self.queue, i, self.repeat, true);
            }
            if let Some(i) = next {
                if transition
                    && !self.paused
                    && self.repeat != crate::spotify::Repeat::One
                    && self.local.as_mut().is_some_and(|session| session.next(i, &self.queue[i]))
                {
                    return;
                }
                self.jump(i)
            } else {
                self.halt("skip");
                self.queue.clear();
                self.radio = None;
            }
        } else if self.pos > 3. {
            self.seek(0.);
        } else {
            self.jump(self.index.saturating_sub(1));
        }
    }
    pub fn toggle(&mut self) {
        if self.current().is_none() {
            return;
        }
        if self.dormant {
            self.error.clear();
            self.play_at_cursor();
            return;
        }
        self.paused = !self.paused;
        self.clock = Instant::now();
        if let Some(session) = &self.local {
            session.pause(self.paused)
        } else if self.streaming()
            && let Some(sp) = &self.spotify
        {
            sp.control(Control::Pause(self.paused));
        }
    }
    pub fn seek(&mut self, pos: f32) {
        let pos = pos.max(0.);
        self.end_deferred = false;
        if self.loading() {
            return;
        }
        if self.dormant {
            self.pos = pos;
            return;
        }
        if let Some(session) = &mut self.local {
            session.seek(pos)
        } else if self.streaming()
            && let Some(sp) = &self.spotify
        {
            sp.control(Control::Seek((pos * 1000.) as u32));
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
        if let Some(sp) = self.spotify.as_ref().filter(|_| self.streaming()) {
            sp.control(Control::Volume((self.volume * 100.).round() as u8));
        }
    }
    fn can_preload(&self) -> bool {
        self.failed_preload.as_ref().is_none_or(|failed| {
            next_index(&self.queue, self.index, self.repeat, false)
                .is_none_or(|i| !failed.same_recording(&self.queue[i].source))
        })
    }

    pub fn unavailable(&mut self, index: usize, fallback: Vec<Track>) {
        let current = index == self.index;
        let track = &self.queue[index];
        if matches!(track.source, Source::Remote(..)) && fallback.is_empty() {
            self.alternatives.remove(&track.id);
            self.unavailable_ids.insert(track.id.clone());
            if current {
                let position = self.pos;
                self.halt("unavailable");
                self.pos = position;
                self.dormant = true;
                self.error.push_str(crate::i18n::tr(
                    " · Нажмите «Воспроизвести», чтобы повторить.",
                    " · Press Play to retry.",
                ));
            } else {
                // Don't retry every frame. A manual or natural advance gets a fresh attempt.
                self.failed_preload = Some(track.source.clone());
                if let Some(session) = &mut self.local {
                    session.discard_preload();
                }
            }
            return;
        }
        self.undo = None;
        self.queue_dirty = true;
        if current {
            self.halt("unavailable");
        } else if let Some(session) = &mut self.local {
            session.discard_preload();
        }
        if !fallback.is_empty() {
            self.error.clear();
        }
        if index < self.index {
            // Repeat-all wrapped around. Removing the failed preload moves the
            // playing entry back by one, without changing its audio or cursor.
            self.queue.remove(index);
            self.index -= 1;
            if let Some(session) = &mut self.local {
                session.rebase(1);
            }
            self.queue.extend(fallback);
        } else if fallback.is_empty() {
            self.queue.remove(index);
        } else {
            self.queue.truncate(index);
            self.queue.extend(fallback);
        }
        if current {
            if index < self.queue.len() {
                let message = std::mem::take(&mut self.error);
                self.select(index);
                if self.error.is_empty() {
                    self.error = message;
                }
            } else {
                self.stop();
            }
        }
    }
    pub fn tick(&mut self, store: &Store, library: &mut impl AsMut<[Track]>) -> Option<usize> {
        let mut ended = self.spotify_tick();
        self.remote_tick();
        if self.current().is_none() || self.dormant {
            return None;
        }
        let now = Instant::now();
        if !self.paused && self.started != 0 && !self.loading() {
            self.elapsed += now - self.clock
        }
        self.clock = now;
        if self.end_deferred {
            if self.paused
                || self.index + 1 == self.queue.len()
                    && self.radio.as_ref().is_some_and(|r| r.pending())
            {
                return None;
            }
            self.end_deferred = false;
            ended = true;
        }
        if !self.streaming() && !ended {
            let allow_preload = self.can_preload();
            let session = self.local.get_or_insert_with(|| {
                let mut session = audio::Session::new(
                    self.index,
                    &self.queue,
                    store,
                    self.volume,
                    &self.mix,
                    &self.sound,
                    self.uncensored,
                );
                #[cfg(feature = "discord-voice")]
                if self.voice.is_some() {
                    session.attach_voice(self.voice.clone());
                }
                session.audition = self.audition.clone();
                session
            });
            let events = match session.tick(
                &mut self.queue,
                store,
                self.paused,
                self.pos,
                self.repeat,
                allow_preload,
            ) {
                Ok(events) => events,
                Err(e) => {
                    self.error = crate::i18n::format_tr!("Не удалось воспроизвести трек · {e}", "Could not play track · {e}");
                    self.stop();
                    return None;
                }
            };
            for event in events {
                match event {
                    Event::Position(pos) => {
                        self.pos = pos;
                        if self.started == 0 && pos > 0. {
                            self.unavailable_ids.remove(&self.queue[self.index].id);
                            self.started = store::now()
                        }
                    }
                    Event::Swapped { index, skipped } => {
                        self.failed_preload = None;
                        self.auto_radio_checked = false;
                        self.undo = None;
                        self.record(if skipped { "skip" } else { "transition" });
                        self.index = index;
                        self.pos = 0.;
                        self.started = store::now();
                    }
                    Event::Analyzed(i) => {
                        let t = &self.queue[i];
                        if let Some(entry) = library.as_mut().iter_mut().find(|x| x.id == t.id) {
                            entry.features = t.features.clone();
                            entry.duration = t.duration;
                        }
                    }
                    Event::Transition(plan, outcome) => match store.transition(&plan, &outcome) {
                        Ok(id) => self.last_transition = Some((id, plan)),
                        Err(e) => self.error = e.to_string(),
                    },
                    Event::Ended => ended = true,
                    Event::RepeatFailed(message) => {
                        self.repeat = crate::spotify::Repeat::Off;
                        self.error = message;
                    }
                    Event::Alternative(index, track) => {
                        let id = self.queue[index].id.clone();
                        self.unavailable_ids.remove(&id);
                        self.alternatives.insert(id, track);
                    }
                    Event::Unavailable(index, message) => {
                        if index == self.index || !matches!(self.queue[index].source, Source::Remote(..)) {
                            self.error = message;
                        }
                        return Some(index);
                    }
                    Event::Error(e) => self.error = e,
                }
            }
        }
        if ended {
            self.finish_track();
        }
        None
    }

    pub(crate) fn finish_track(&mut self) {
        if let Some(i) = next_index(&self.queue, self.index, self.repeat, false) {
            self.switch_to(i, "finished")
        } else if self.radio.as_ref().is_some_and(|r| r.pending()) {
            self.end_deferred = true;
            self.pos = self.queue[self.index].duration;
        } else {
            self.halt("finished");
            self.queue.clear();
            self.radio = None;
        }
    }
}

#[test]
fn start_at_sets_initial_position_for_one_selection_only() {
    let mut player = Playback::new(&Value::Null);
    let song = Track::new("1".into(), Source::File("test".into()), "test".into());
    player.start_at(vec![song.clone(), song.clone()], 1, 21.5);
    assert_eq!((player.index, player.pos), (1, 21.5));
    player.jump(0);
    assert_eq!(player.pos, 0.);
    player.start_at(vec![song.clone()], 0, -0.5);
    assert_eq!(player.pos, 0.);
    player.start(vec![song], 0);
    assert_eq!(player.pos, 0.);
}

#[test]
fn unavailable_preloads_leave_the_playing_track_alone_until_next() {
    let mut player = Playback::new(&Value::Null);
    let song = Track::new("1".into(), Source::File("test".into()), "test".into());
    let remote = crate::catalog::Catalog::SoundCloud
        .track("12345", "Unavailable")
        .unwrap();
    player.start(
        vec![song.clone(), remote.clone(), remote.clone(), remote, song],
        0,
    );
    player.pos = 10.;
    player.unavailable(1, vec![]);
    assert_eq!(player.queue.len(), 5);
    assert!(!player.can_preload());
    assert_eq!((player.index, player.pos), (0, 10.));
    assert!(!player.paused && !player.dormant);
    player.step(1);
    assert_eq!(player.index, 1);
    assert!(player.can_preload());
}
