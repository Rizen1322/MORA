mod engine;
pub(crate) use engine::mix_export;
pub(crate) mod output;
mod pcm;
pub mod phrase;
mod power;
mod scan;
mod selection;
pub mod sound;
pub(crate) mod spectrum;
pub mod spotify;
use crate::{
    library::{Occurrence, Source, Track},
    store::Store,
};
use engine::Engine;
use mora_audio::{arm::plan_to_armed, plan::normalization_gain};
use pcm::{Pcm, Preparation, RATE, Update};
#[cfg(feature = "discord-voice")]
pub(crate) const VOICE_RATE: u32 = RATE;
pub use scan::Scan;
use serde_json::{Value, json};
use std::sync::{Arc, mpsc};

pub fn mix_settings(saved: &Value) -> Value {
    let mut defaults = json!({
        "enabled":true,"maxStretchPercent":12,"maxBlendSeconds":32,"eqHandoff":true,
        "respectAlbums":true,"loudnessTarget":-16,"style":"auto","fallbackSeconds":6,
        "crossfadeEnabled":true,"entryMode":"smart","maxEntrySkipSeconds":45,
        "mixOnNext":true,"stemMixing":true,"loopBridges":true,"masterTempo":true,
        "djPhrasing":true,"djProfile":"balanced","disabledDjStyles":[]
    });
    if let Some(fields) = saved.as_object() {
        for (k, v) in fields {
            defaults[k] = v.clone()
        }
    }
    defaults
}

struct Deck {
    index: usize,
    track_id: String,
    entry: Option<Occurrence>,
    exact_source: bool,
    version_hash: Option<String>,
    alternative: Option<Box<Track>>,
    token: String,
    pcm: Option<Pcm>,
    resume_pcm: Option<Pcm>,
    analysis: Arc<Value>,
    job: Preparation,
    #[cfg(feature = "discord-voice")]
    local_file: bool,
}
impl Deck {
    fn new(
        index: usize,
        t: &Track,
        mut version: Option<Track>,
        store: &Store,
        quality: sound::Quality,
        uncensored: bool,
        analyze: bool,
    ) -> Self {
        if t.exact_source {
            version = None;
        }
        if let Some(selected) = &mut version {
            selected.exact_source = true;
        }
        let media = version.as_ref().unwrap_or(t);
        let cached = if media.source.mixable() {
            store.analysis(&media.hash).ok().flatten()
        } else {
            None
        };
        Self {
            index,
            track_id: t.id.clone(),
            entry: t.entry.clone(),
            exact_source: t.exact_source,
            #[cfg(feature = "discord-voice")]
            local_file: file_only(t, media),
            // Stale PCM reads for a removed queue entry must never feed its replacement.
            token: format!("deck-{}", uuid::Uuid::new_v4()),
            pcm: None,
            resume_pcm: None,
            job: Preparation::start(
                media,
                analyze && media.source.mixable() && cached.is_none(),
                &store.accounts,
                quality,
                uncensored,
                store.dir.clone(),
            ),
            version_hash: version.map(|v| v.hash),
            alternative: None,
            analysis: Arc::new(cached.unwrap_or_default()),
        }
    }
    fn matches(&self, t: &Track) -> bool {
        self.track_id == t.id && self.entry == t.entry && self.exact_source == t.exact_source
    }
    fn gain(&self, settings: &Value) -> f64 {
        normalization_gain(&self.analysis, settings["loudnessTarget"].as_f64())
    }
}
pub fn planner_track(t: &Track, duration: f64) -> Value {
    json!({"id":t.id,"duration":duration,"genre":t.genre,
            "album":t.album,"albumArtist":if t.album_artist.is_empty(){&t.artist}else{&t.album_artist},
            "trackNo":t.track_no,"discNo":t.disc_no,"mixingAllowed":t.source.mixable()})
}

pub enum Event {
    Position(f32),
    Swapped { index: usize, skipped: bool },
    Analyzed(usize),
    Alternative(usize, Box<Track>),
    Transition(Value, Value),
    Ended,
    Error(String),
    RepeatFailed(String),
    Unavailable(usize, String),
}

#[cfg(feature = "discord-voice")]
fn file_only(track: &Track, media: &Track) -> bool {
    matches!(track.source, Source::File(_)) && matches!(media.source, Source::File(_))
}

#[cfg(feature = "discord-voice")]
fn can_preload(source: Option<bool>, track: &Track, version: Option<&Track>) -> bool {
    source.is_none_or(|local| local == file_only(track, version.unwrap_or(track)))
}

// The mixer has two decks. For the track after those, only prime the
// public URL cache. No third decoder or PCM file is needed.
struct Warmup {
    id: String,
    task: tokio::task::JoinHandle<()>,
}
impl Drop for Warmup {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub struct Session {
    engine: Engine,
    #[cfg(feature = "discord-voice")]
    voice_source: Option<bool>,
    quality: sound::Quality,
    uncensored: bool,
    decks: [Option<Deck>; 2],
    warmup: Option<Warmup>,
    front: usize,
    // Both decks can point at the same queue entry during repeat-one.
    main: usize,
    index: usize,
    pub settings: Value,
    plan: Option<Value>,
    pending: Option<mpsc::Receiver<Result<Value, String>>>,
    pub transitioning: bool,
    progress: f32,
    buffering: bool,
    requested: bool,
    catch_up: bool,
    pub preferred_style: Option<&'static str>,
    pub audition: Option<Value>,
    dirty: bool,
    zero_stall: Option<std::time::Instant>,
}
impl Session {
    pub fn new(
        index: usize,
        queue: &[Track],
        store: &Store,
        volume: f32,
        settings: &Value,
        sound: &sound::Sound,
        uncensored: bool,
    ) -> Self {
        let version = store.version(&queue[index]).ok().flatten();
        let deck = Deck::new(
            index,
            &queue[index],
            version,
            store,
            sound.quality,
            uncensored,
            settings["enabled"] == true,
        );
        Self {
            engine: Engine::new(volume, sound),
            #[cfg(feature = "discord-voice")]
            voice_source: None,
            quality: sound.quality,
            uncensored,
            decks: [Some(deck), None],
            warmup: None,
            front: 0,
            main: 0,
            index,
            settings: settings.clone(),
            plan: None,
            pending: None,
            transitioning: false,
            progress: 0.,
            buffering: false,
            requested: false,
            catch_up: false,
            preferred_style: None,
            audition: None,
            dirty: true,
            zero_stall: None,
        }
    }
    #[cfg(feature = "discord-voice")]
    pub fn attach_voice(&mut self, tap: Option<Arc<crate::discord::bot::Tap>>) {
        let local = self.decks[self.main]
            .as_ref()
            .is_some_and(|deck| deck.local_file);
        self.voice_source = tap.as_ref().map(|_| local);
        self.engine.voice(tap.filter(|_| local));
    }

    pub fn set_uncensored(&mut self, enabled: bool) {
        if self.uncensored != enabled {
            self.uncensored = enabled;
            if !self.transitioning {
                self.discard_preload();
            }
        }
    }

    pub fn active_plan(&self) -> Option<&Value> {
        self.plan.as_ref().filter(|_| self.transitioning)
    }
    pub fn blend(&self) -> Option<(usize, usize, f32)> {
        self.active_plan()?;
        let a = self.decks[self.front].as_ref()?;
        let b = self.decks[1 - self.front].as_ref()?;
        (a.track_id != b.track_id).then_some((a.index, b.index, self.progress))
    }
    pub(crate) fn levels(&self) -> Option<spectrum::Levels> {
        self.engine.meter.read()
    }
    pub fn seekbar_plan(&self) -> Option<&Value> {
        // After the deck swap aExit still belongs to the previous track.
        self.plan.as_ref().filter(|_| {
            self.main == self.front && (!self.requested || self.settings["mixOnNext"] == true)
        })
    }

    pub fn next_plan(&self) -> Option<&Value> {
        self.plan.as_ref()
    }

    pub(crate) fn peaks(&self, index: usize) -> Option<&[Value]> {
        let deck = self.decks.iter().flatten().find(|d| d.index == index)?;
        deck.analysis["peaks"].as_array().map(Vec::as_slice)
    }
    pub fn loading(&self) -> bool {
        self.buffering
            || self.decks[self.front]
                .as_ref()
                .is_some_and(|d| d.pcm.is_none())
    }
    pub fn volume(&self, v: f32) {
        self.engine.volume(v);
    }
    pub fn sound(&self, settings: &sound::Sound) {
        self.engine.output.select(&settings.output_device);
        self.engine.batch(settings.commands());
    }
    pub fn output_fallback(&self) -> bool {
        self.engine.output.fallback()
    }
    pub fn sample_rate(&self) -> Option<u32> {
        self.engine.output.sample_rate()
    }
    pub fn quality(&mut self, quality: sound::Quality, queue: &[Track]) {
        self.warmup = None;
        self.quality = quality;
        if !self.transitioning
            && self.decks[1 - self.front]
                .as_ref()
                .and_then(|deck| queue.get(deck.index))
                .is_some_and(|t| matches!(t.source, Source::Remote(..)) && t.cached.is_none())
        {
            self.discard_preload();
        }
    }
    pub fn pause(&self, paused: bool) {
        self.engine.command(json!({"cmd":"pause","paused":paused}));
    }
    pub fn seek(&mut self, position: f32) {
        self.zero_stall = None;
        let slot = self.main;
        if self.loading() {
            return;
        }
        let pos = position.max(0.);
        let frame = (pos * RATE as f32).round();
        self.engine.command(json!({"cmd":"seek","token":self.decks[slot].as_ref().unwrap().token,"frame":frame}));
        if slot != self.front {
            self.engine.command(json!({"cmd":"disarm"}));
            self.release_front();
            self.reset_plan();
            return;
        }
        let keep_plan = !self.transitioning
            && !self.requested
            && !self.catch_up
            && self.plan.as_ref().is_some_and(|p| {
                let trigger = (p["aExit"].as_f64().unwrap_or_default() * RATE as f64).round();
                (frame as f64) <= trigger
            });
        let keep_pending = !self.transitioning
            && !self.requested
            && !self.catch_up
            && self.plan.is_none()
            && self.pending.is_some();
        if !keep_plan && !keep_pending {
            self.engine.command(json!({"cmd":"disarm"}));
            self.reset_plan();
        }
    }
    fn release_front(&mut self) {
        self.engine
            .command(json!({"cmd":"unload","deck":self.front}));
        self.decks[self.front] = None;
        self.front = 1 - self.front;
    }
    pub fn configure(&mut self, settings: &Value) {
        self.settings.clone_from(settings);
        if !self.transitioning {
            self.engine.command(json!({"cmd":"disarm"}));
            self.reset_plan();
            for (slot, deck) in self.decks.iter().enumerate() {
                if let Some(d) = deck.as_ref().filter(|d| d.pcm.is_some()) {
                    self.engine
                        .command(json!({"cmd":"gain","deck":slot,"gainDb":d.gain(settings)}));
                }
            }
        }
    }
    pub fn rebase(&mut self, count: usize) {
        if self.decks[1 - self.front]
            .as_ref()
            .is_some_and(|deck| deck.index < count)
        {
            self.discard_preload();
        }
        self.index -= count;
        for deck in self.decks.iter_mut().flatten() {
            deck.index -= count
        }
    }
    pub fn relocate(&mut self, index: usize) {
        self.discard_preload();
        self.index = index;
        if let Some(deck) = &mut self.decks[self.front] {
            deck.index = index;
        }
    }
    pub(crate) fn version_changed(&mut self, id: &str) {
        if !self.transitioning
            && self.decks[1 - self.front]
                .as_ref()
                .is_some_and(|deck| deck.track_id == id)
        {
            self.discard_preload();
        }
    }
    pub fn discard_preload(&mut self) {
        self.warmup = None;
        let slot = 1 - self.front;
        self.engine.command(json!({"cmd":"unload","deck":slot}));
        self.decks[slot] = None;
        self.preferred_style = None;
        self.reset_plan();
    }
    pub fn reset_plan(&mut self) {
        self.pending = None;
        self.transitioning = false;
        self.requested = false;
        self.catch_up = false;
        self.plan = None;
        self.dirty = true;
        self.zero_stall = None;
    }
    fn matches_next(&self, index: usize, track: &Track) -> bool {
        self.main == self.front && self.decks[1 - self.front]
            .as_ref()
            .is_some_and(|deck| deck.index == index && deck.matches(track))
    }

    // A hard skip or natural end can arrive before the first PCM update.
    // Promote the same job instead of tearing it down and resolving it again.
    pub fn use_preload(&mut self, index: usize, track: &Track) -> bool {
        if self.transitioning || !self.matches_next(index, track) {
            return false;
        }
        self.engine.command(json!({"cmd":"disarm"}));
        self.release_front();
        self.main = self.front;
        self.index = index;
        self.buffering = false;
        self.preferred_style = None;
        self.reset_plan();
        let deck = self.decks[self.main].as_ref().unwrap();
        if deck.pcm.is_some() {
            self.engine.command(json!({"cmd":"start","deck":self.main,"token":deck.token,"paused":false,"frame":0}));
        }
        true
    }

    pub fn pending_skip(&self, index: usize, track: &Track) -> bool {
        self.requested && !self.catch_up && self.matches_next(index, track)
    }

    pub fn next(&mut self, index: usize, track: &Track) -> bool {
        if !self.matches_next(index, track) {
            return false;
        }
        if self.transitioning {
            self.requested = true;
            self.catch_up = false;
            self.engine.command(json!({"cmd":"finish","fade":0.4}));
            return true;
        }
        if self
            .decks
            .iter()
            .any(|d| d.as_ref().and_then(|d| d.pcm.as_ref()).is_none())
            || self.requested
        {
            return false;
        }
        self.pending = None;
        self.requested = true;
        self.dirty = true;
        true
    }

    fn schedule(&mut self, queue: &[Track], pos: f32, store: &Store) -> Result<(), String> {
        let (Some(a), Some(b)) = (&self.decks[self.front], &self.decks[1 - self.front]) else {
            return Ok(());
        };
        if self.transitioning || !self.dirty || self.requested && self.pending.is_some() {
            return Ok(());
        }
        let (Some(pcm_a), Some(pcm_b)) = (&a.pcm, &b.pcm) else {
            return Ok(());
        };
        // Duration-only plans omit analysis. Their default 0 dB would undo
        // normalization on the playing deck as soon as the next track loads.
        let with_deck_gains = |mut plan: Value| {
            plan["gainA"] = json!(a.gain(&self.settings));
            plan["gainB"] = json!(b.gain(&self.settings));
            plan
        };
        if pcm_a.growing() || pcm_b.growing() {
            let Some(plan) = selection::buffered(
                [&queue[a.index], &queue[b.index]],
                [pcm_a, pcm_b],
                &self.settings,
                pos,
                self.requested,
            ) else {
                return Ok(());
            };
            self.dirty = false;
            self.pending = None;
            return self.arm(with_deck_gains(plan?), pos);
        }
        let mut from = planner_track(&queue[a.index], pcm_a.seconds());
        let mut to = planner_track(&queue[b.index], pcm_b.seconds());
        let aa = a.analysis.clone();
        let pcm_a = pcm_a.clone();
        let pcm_b = pcm_b.clone();
        let bb = b.analysis.clone();
        let mut settings = self.settings.clone();
        if self.catch_up {
            settings["mixOnNext"] = json!(true);
        }
        let audition = !self.requested && self.audition.is_some() && self.index == 0 && b.index == 1;
        if settings["enabled"] != true && !audition {
            let mode = if !self.requested {
                "normal"
            } else if settings["mixOnNext"] == false {
                "skip"
            } else {
                "requested"
            };
            self.pending = None;
            self.dirty = false;
            let input = json!({"from":from,"to":to,"settings":settings,"mode":mode,"position":pos});
            let plan = mora_audio::plan::plan(&input)?;
            return self.arm(with_deck_gains(plan), pos);
        }
        let history = store.dj_history();
        let feedback = store.feedback();
        let preferred = self.preferred_style;
        let allowed = queue[a.index].source.mixable() && queue[b.index].source.mixable();
        // Saved timings only apply to the pair of recordings they were authored for.
        let originals = a.version_hash.is_none() && b.version_hash.is_none();
        let recipe = if !allowed {
            None
        } else if !self.requested && self.audition.is_some() && self.index == 0 && b.index == 1 {
            settings["enabled"] = json!(true);
            self.audition.clone()
        } else if originals && !self.requested && preferred.is_none() && settings["enabled"] == true
        {
            store
                .recipe(&queue[a.index], &queue[b.index])
                .ok()
                .flatten()
        } else {
            None
        };
        let mode = if !self.requested {
            "normal"
        } else if settings["mixOnNext"] == false {
            "skip"
        } else {
            "requested"
        };
        self.pending = None;
        self.dirty = false;
        if mode == "normal"
            && allowed
            && originals
            && preferred.is_none()
            && recipe.is_none()
            && let Some(reviewed) =
                store.reviewed(&queue[a.index], &queue[b.index], &aa, &bb, &settings)
        {
            return self.arm(reviewed, pos);
        }
        let (tx, rx) = mpsc::channel();
        self.pending = Some(rx);
        tokio::task::spawn_blocking(move || {
            from["analysis"] = (*aa).clone();
            to["analysis"] = (*bb).clone();
            let input = json!({"from":from,"to":to,"settings":settings,"mode":mode,"position":pos,
                "feedback":*feedback, "history":history, "preferredStyle":preferred});
            let result = selection::choose(input, &pcm_a, &pcm_b).map(|base| {
                recipe
                    .as_ref()
                    .and_then(|r| {
                        phrase::compile(&base, r, &aa, &bb, pcm_a.seconds(), pcm_b.seconds()).ok()
                    })
                    .unwrap_or(base)
            });
            let _ = tx.send(result);
        });
        Ok(())
    }

    fn arm(&mut self, mut p: Value, pos: f32) -> Result<(), String> {
        let (Some(a), Some(b)) = (&self.decks[self.front], &self.decks[1 - self.front]) else {
            return Ok(());
        };
        if self.transitioning {
            return Ok(());
        }
        // If the listener scrubbed past the planned exit, let the outro play out instead of force-mixing.
        if !self.requested && p["aExit"].as_f64().unwrap_or_default() + 0.05 < pos as f64 {
            self.plan = None;
            return Ok(());
        }
        // Exact album joins use the decoded frame count, avoiding millisecond
        // rounding. A planned fade before a short gap must retain its exit.
        if p["method"] == "gapless" && p["duration"].as_f64() == Some(0.) && !self.requested {
            p["aExit"] = json!(a.pcm.as_ref().unwrap().seconds());
        }
        let armed = plan_to_armed(&p, RATE, &a.token, &b.token)?;
        self.engine.batch(vec![
            json!({"cmd":"gain","deck":self.front,"gainDb":p["gainA"]}),
            json!({"cmd":"gain","deck":1-self.front,"gainDb":p["gainB"]}),
            json!({"cmd":"cue","deck":1-self.front,"frame":armed["entryFrame"]}),
            json!({"cmd":"arm","transition":armed}),
        ]);
        self.plan = Some(p);
        Ok(())
    }

    pub fn tick(
        &mut self,
        queue: &mut [Track],
        store: &Store,
        paused: bool,
        mut position: f32,
        repeat: crate::spotify::Repeat,
        allow_preload: bool,
    ) -> Result<Vec<Event>, String> {
        let mut out = vec![];
        // A queue edit can arrive between the last paint and a queued swap.
        // Invalidate the old token before consuming events for its former index.
        if !self.transitioning
            && self.decks[1 - self.front].as_ref().is_some_and(|deck| {
                crate::player::next_index(queue, self.index, repeat, false) != Some(deck.index)
                    || !deck.matches(&queue[deck.index])
            })
        {
            self.discard_preload();
        }
        while let Ok(mut event) = self.engine.events.try_recv() {
            match event["type"].as_str().unwrap_or_default() {
                "error" => {
                    return Err(event["message"]
                        .as_str()
                        .unwrap_or(crate::i18n::tr("Ошибка вывода звука", "Audio output error"))
                        .into());
                }
                "output_error" => {
                    if let Some(message) = event["message"].as_str() {
                        out.push(Event::Error(message.to_owned()));
                    }
                }
                "tick" => {
                    let tr = &event["transition"];
                    if let Some(plan) = self.active_plan()
                        && tr["active"] == true
                        && tr["planId"] == plan["id"]
                    {
                        let duration = plan["duration"].as_f64().unwrap_or_default()
                            + plan["gap"].as_f64().unwrap_or_default();
                        let elapsed = tr["t"].as_f64().unwrap_or_default();
                        self.progress =
                            (elapsed / (duration * RATE as f64).max(1.)).clamp(0., 1.) as f32;
                    }
                    let slot = event["main"].as_u64().unwrap_or_default() as usize;
                    let info = &event["decks"][slot];
                    if self.decks[slot]
                        .as_ref()
                        .is_some_and(|d| info["token"] == d.token && d.index == self.index)
                    {
                        self.buffering = info["starved"] == true;
                        position =
                            info["position"].as_f64().unwrap_or_default() as f32 / RATE as f32;
                        if position > 0.05 {
                            self.zero_stall = None;
                        }
                        out.push(Event::Position(position));
                    }
                }
                "transitionStart"
                    if self
                        .plan
                        .as_ref()
                        .is_some_and(|p| p["id"] == event["planId"]) =>
                {
                    self.transitioning = true;
                    self.progress = 0.;
                    self.pending = None;
                }
                "swap" => {
                    if let Some(b) = &self.decks[1 - self.front]
                        && event["token"] == b.token
                    {
                        self.index = b.index;
                        self.main = 1 - self.front;
                        out.push(Event::Swapped {
                            index: b.index,
                            skipped: self.requested && !self.catch_up,
                        });
                        position = 0.;
                    }
                }
                "transitionEnd" => {
                    if self.decks[1 - self.front]
                        .as_ref()
                        .is_some_and(|b| event["token"] == b.token)
                    {
                        if let Some(p) = self.plan.take() {
                            let a = self.decks[self.front].as_ref().unwrap();
                            let b = self.decks[1 - self.front].as_ref().unwrap();
                            event["listenerFeatures"] = json!({"version":4,"features":
                                mora_audio::plan::rating_features(&p,&a.analysis,&b.analysis)});
                            out.push(Event::Transition(p, event));
                        }
                        self.preferred_style = None;
                        self.release_front();
                        self.reset_plan();
                    }
                }
                "disarmed"
                    if event["reason"] == "seek"
                        && self
                            .plan
                            .as_ref()
                            .is_some_and(|p| p["id"] == event["planId"]) =>
                {
                    self.reset_plan();
                }
                "transitionAborted"
                    if self.transitioning
                        && self
                            .plan
                            .as_ref()
                            .is_some_and(|p| p["id"] == event["planId"]) =>
                {
                    if self.main != self.front {
                        self.release_front();
                        self.reset_plan();
                        if let Some(d) = self.decks[self.front].as_ref()
                            && d.pcm.is_some()
                        {
                            self.engine.command(json!({"cmd":"start","deck":self.front,"token":d.token,"paused":paused,"frame":0}));
                        }
                    } else {
                        self.reset_plan();
                    }
                }
                "ended"
                    if self.decks[self.main]
                        .as_ref()
                        .is_some_and(|d| event["token"] == d.token) =>
                {
                    out.push(Event::Ended);
                    return Ok(out);
                }
                _ => {}
            }
        }
        let next = crate::player::next_index(queue, self.index, repeat, false);
        for (slot, deck) in self.decks.iter_mut().enumerate() {
            let Some(d) = deck else { continue };
            let t = &mut queue[d.index];
            // The decoder sends Primed only once. Its committed frame count
            // keeps growing while we wait for a saved cursor or a seek.
            let mut resume = d.resume_pcm.take().map(Update::Primed);
            while let Some(update) = resume.take().or_else(|| d.job.poll()) {
                match update {
                    Update::Alternative(replacement) => d.alternative = Some(replacement),
                    Update::Primed(pcm) | Update::Decoded(pcm) => {
                        if pcm.growing()
                            && slot == self.front
                            && position > 0.
                            && pcm.buffered_seconds() < f64::from(position) + 2.
                        {
                            d.resume_pcm = Some(pcm);
                            continue;
                        }
                        d.resume_pcm = None;
                        // Wait for playable PCM before offering to remember an alternate.
                        // Never write its analysis under the original recording hash.
                        if let Some(replacement) = d.alternative.take() {
                            d.version_hash = Some(replacement.hash.clone());
                            d.analysis = Arc::new(
                                store
                                    .analysis(&replacement.hash)
                                    .ok()
                                    .flatten()
                                    .unwrap_or_default(),
                            );
                            out.push(Event::Alternative(d.index, replacement));
                        }
                        if !pcm.growing() {
                            t.duration = pcm.seconds() as f32;
                        }
                        if d.pcm.is_some() {
                            self.engine.complete(slot, pcm.clone());
                        } else {
                            let cursor = (position * RATE as f32).round().max(0.) as usize;
                            let frame = if slot == self.front && cursor < pcm.frames {
                                cursor
                            } else {
                                0
                            };
                            self.engine.load(
                                slot,
                                &d.token,
                                pcm.clone(),
                                d.gain(&self.settings),
                                frame,
                            );
                            if slot == self.main && !self.transitioning {
                                self.engine.command(json!({"cmd":"start","deck":slot,"token":d.token,"paused":paused,
                                    "frame":frame}));
                            }
                        }
                        d.pcm = Some(pcm);
                        if !self.requested {
                            self.dirty = true;
                        }
                    }
                    Update::Analyzed(data) => {
                        let hash = d.version_hash.as_deref().unwrap_or(&t.hash);
                        if let Err(e) = store.remember_analysis(hash, &data) {
                            out.push(Event::Error(e.to_string()))
                        }
                        if d.version_hash.is_none() {
                            t.features = crate::wave::Features::from_analysis(&data);
                            out.push(Event::Analyzed(d.index));
                        }
                        d.analysis = Arc::new(data);
                        if !self.transitioning && !self.requested {
                            self.engine.command(
                                json!({"cmd":"gain","deck":slot,"gainDb":d.gain(&self.settings)}),
                            );
                            self.dirty = true;
                        }
                    }
                    Update::Failed(e) => {
                        let message = format!("«{}» · {e}", t.title);
                        if slot != self.main && slot == self.front {
                            // A downloaded tail failed after the handoff. Keep B playing.
                            self.release_front();
                            self.reset_plan();
                            out.push(Event::Error(message));
                        } else if slot != self.main && d.index == self.index {
                            self.discard_preload();
                            out.push(Event::RepeatFailed(message));
                        } else {
                            out.push(Event::Unavailable(d.index, message));
                        }
                        return Ok(out);
                    }
                }
            }
        }
        let automix = self.settings["enabled"] == true;
        let preload_ready = self.decks[self.front]
            .as_ref()
            .and_then(|d| d.pcm.as_ref())
            .is_some_and(|pcm| !pcm.growing() || pcm.buffered_seconds() - f64::from(position) >= 2.);
        if allow_preload
            && !paused
            && preload_ready
            && !self.loading()
            && self.decks[1 - self.front].is_none()
            && let Some(i) = next.filter(|&i| !matches!(queue[i].source, Source::Spotify(_)))
        {
            let t = &queue[i];
            // During voice sync a source change needs a fresh mixer, including
            // its reverb and transition tails. Check the actual version loaded.
            #[cfg(feature = "discord-voice")]
            if !can_preload(self.voice_source, t, None) {
                return Ok(out);
            }
            let version = store.version(t).ok().flatten();
            #[cfg(feature = "discord-voice")]
            if !can_preload(self.voice_source, t, version.as_ref()) {
                return Ok(out);
            }
            self.decks[1 - self.front] = Some(Deck::new(
                i,
                t,
                version,
                store,
                self.quality,
                self.uncensored,
                automix,
            ));
        }
        let ahead = next
            .filter(|_| allow_preload && !paused && !self.loading() && !self.transitioning)
            .filter(|_| self.decks.iter().all(|d| {
                d.as_ref().and_then(|d| d.pcm.as_ref()).is_some_and(|pcm| !pcm.growing())
            }))
            .and_then(|i| crate::player::next_index(queue, i, repeat, false))
            .filter(|&i| i != self.index && Some(i) != next)
            .map(|i| &queue[i]);
        if self.warmup.as_ref().map(|w| &w.id) != ahead.map(|t| &t.id) {
            self.warmup = None;
            if let Some(track) = ahead
                && let Some(task) = crate::catalog::warm_stream(track, &store.accounts, self.quality)
            {
                self.warmup = Some(Warmup { id: track.id.clone(), task });
            }
        }
        if let Err(e) = self.schedule(queue, position, store) {
            self.reset_plan();
            self.dirty = false;
            out.push(Event::Error(e));
        }
        if let Some(job) = &self.pending {
            match job.try_recv() {
                Ok(Ok(p)) => {
                    self.pending = None;
                    if let Err(e) = self.arm(p, position) {
                        self.reset_plan();
                        self.dirty = false;
                        out.push(Event::Error(e));
                    }
                }
                Ok(Err(e)) => {
                    self.pending = None;
                    self.reset_plan();
                    self.dirty = false;
                    out.push(Event::Error(e));
                }
                Err(mpsc::TryRecvError::Disconnected) => {
                    self.pending = None;
                    out.push(Event::Error(crate::i18n::tr("Ошибка расчёта перехода", "Transition calculation failed").into()));
                }
                _ => {}
            }
        }
        if paused || self.transitioning || self.buffering || position > 0.05 {
            self.zero_stall = None;
        } else if let Some(d) = self.decks[self.main].as_ref()
            && d.pcm.is_some()
        {
            let now = std::time::Instant::now();
            let started = *self.zero_stall.get_or_insert(now);
            if now.duration_since(started) >= std::time::Duration::from_millis(1500) {
                self.zero_stall = Some(now + std::time::Duration::from_millis(2500));
                self.engine.command(json!({"cmd":"start","deck":self.main,"token":d.token,"paused":false,"frame":0}));
            }
        }
        Ok(out)
    }
}

#[tokio::test]
async fn early_preload_survives_a_hard_skip_and_rejects_replaced_entries() {
    let store = Store::open(None).unwrap();
    let mut queue = ["a", "b", "c"].map(|id| {
        Track::new(id.into(), Source::File("fixture.wav".into()), id.into())
    });
    let mut player = crate::player::Playback::new(&json!({"automix":{"enabled":false}}));
    player.start(queue.to_vec(), 0);
    let mut session = Session::new(0, &queue, &store, 0., &player.mix, &player.sound, false);
    session.decks[0].as_mut().unwrap().pcm = Some(Pcm::empty(RATE as usize * 180));
    // No yield on this single-thread runtime: the real decoder hasn't run yet.
    session.tick(&mut queue, &store, false, 1., Default::default(), true).unwrap();
    let token = session.decks[1].as_ref().unwrap().token.clone();
    assert!(!session.use_preload(1, &queue[2]));
    player.local = Some(session);
    player.step_with_transition(1, false);
    assert_eq!(player.index, 1);
    let session = player.local.as_ref().unwrap();
    assert_eq!(session.decks[session.main].as_ref().unwrap().token, token);
    assert!(session.loading());
}

#[tokio::test]
async fn preload_is_specific_to_the_playlist_occurrence_and_version_choice() {
    let store = Store::open(None).unwrap();
    let mut queue =
        ["a", "b"].map(|id| Track::new(id.into(), Source::File("fixture.wav".into()), id.into()));
    queue[1].entry = Some(crate::library::Occurrence {
        playlist: "p".into(),
        id: 2,
    });
    let player = crate::player::Playback::new(&Value::Null);
    let mut session = Session::new(0, &queue, &store, 0., &player.mix, &player.sound, false);
    session.decks[1] = Some(Deck::new(
        1,
        &queue[1],
        None,
        &store,
        player.sound.quality,
        false,
        false,
    ));
    assert!(session.matches_next(1, &queue[1]));
    queue[1].exact_source = true;
    assert!(!session.matches_next(1, &queue[1]));
    queue[1].exact_source = false;
    queue[1].entry.as_mut().unwrap().id = 3;
    assert!(!session.use_preload(1, &queue[1]));
    session
        .tick(&mut queue, &store, true, 0., Default::default(), false)
        .unwrap();
    assert!(session.decks[1].is_none());
}

#[tokio::test]
async fn trimming_history_drops_a_preload_that_wrapped_to_the_start() {
    let store = Store::open(None).unwrap();
    let t = Track::new(
        "x".into(),
        Source::File("fixture.wav".into()),
        "test".into(),
    );
    let player = crate::player::Playback::new(&Value::Null);
    let mut session = Session::new(
        2,
        &vec![t.clone(); 3],
        &store,
        0.,
        &player.mix,
        &player.sound,
        false,
    );
    session.decks[1] = Some(Deck::new(
        0,
        &t,
        None,
        &store,
        player.sound.quality,
        false,
        false,
    ));
    session.rebase(1);
    assert_eq!(session.index, 1);
    assert!(session.decks[1].is_none());
}

#[tokio::test]
async fn two_next_presses_before_the_mixer_swap_advance_twice() {
    let store = Store::open(None).unwrap();
    let queue = ["a", "b", "c"].map(|id| {
        Track::new(id.into(), Source::File("fixture.wav".into()), id.into())
    });
    let mut player = crate::player::Playback::new(&Value::Null);
    player.start(queue.to_vec(), 0);
    let mut session = Session::new(0, &queue, &store, 0., &player.mix, &player.sound, false);
    session.decks[1] = Some(Deck::new(1, &queue[1], None, &store, player.sound.quality, false, false));
    for d in session.decks.iter_mut().flatten() {
        d.pcm = Some(Pcm::empty(RATE as usize * 60));
    }
    player.local = Some(session);
    player.step(1);
    assert!(player.local.as_ref().unwrap().requested);
    player.step(1);
    assert_eq!(player.index, 2);
}

#[tokio::test]
async fn skip_highlight_never_projects_the_previous_deck_onto_a_new_track() {
    let store = Store::open(None).unwrap();
    let t = Track::new(
        "x".into(),
        crate::library::Source::File("fixture.wav".into()),
        "test".into(),
    );
    let mut session = Session::new(
        0,
        &[t],
        &store,
        0.,
        &json!({"mixOnNext":false}),
        &sound::Sound::read(&Value::Null),
        false,
    );
    session.plan = Some(json!({"aExit":10.}));
    assert!(session.seekbar_plan().is_some());
    session.requested = true;
    assert!(session.seekbar_plan().is_none());
    session.settings["mixOnNext"] = json!(true);
    assert!(session.seekbar_plan().is_some());
    session.main = 1;
    assert!(session.seekbar_plan().is_none());
}

#[tokio::test]
async fn seek_before_a_exit_preserves_prepared_plan_and_seek_past_resets_it() {
    let store = Store::open(None).unwrap();
    let t = Track::new(
        "x".into(),
        crate::library::Source::File("fixture.wav".into()),
        "test".into(),
    );
    let mut session = Session::new(
        0,
        &[t],
        &store,
        0.,
        &json!({"mixOnNext":true}),
        &sound::Sound::read(&Value::Null),
        false,
    );
    if let Some(deck) = session.decks[0].as_mut() {
        deck.pcm = Some(Pcm::empty(RATE as usize * 60));
    }
    session.plan = Some(json!({"id":"p1","aExit":20.}));
    session.dirty = false;

    session.seek(10.);
    assert!(session.seekbar_plan().is_some());
    assert!(!session.dirty);

    session.seek(25.);
    assert!(session.seekbar_plan().is_none());
    assert!(session.dirty);
}

#[cfg(feature = "discord-voice")]
#[test]
fn discord_boundaries_exclude_cached_streams_and_substituted_versions() {
    let file = Track::new(
        "f".into(),
        Source::File("fixture.wav".into()),
        "File".into(),
    );
    let mut remote = Track::new(
        "r".into(),
        Source::Remote(crate::Catalog::Yandex, "1".into()),
        "Remote".into(),
    );
    remote.cached = Some("cache.wav".into());
    let spotify = Track::new(
        "s".into(),
        Source::Spotify("fixture".into()),
        "Connect".into(),
    );
    assert!(can_preload(Some(true), &file, Some(&file)));
    assert!(can_preload(Some(false), &remote, None));
    assert!(!can_preload(Some(false), &file, None));
    for network in [&remote, &spotify] {
        assert!(!can_preload(Some(true), network, None));
        assert!(!can_preload(Some(true), &file, Some(network)));
        assert!(!can_preload(Some(true), network, Some(&file)));
    }
    assert!(can_preload(None, &remote, None));
    assert!(can_preload(None, &file, Some(&remote)));
}
