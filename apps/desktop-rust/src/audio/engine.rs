//! The device callback only reads a bounded stereo ring. The mixer owns its
//! non-Send DSP state on one thread. File reads run on a separate worker.
pub(crate) mod mix_export;
use super::output;
use super::pcm::{Pcm, RATE};
use super::spectrum;
use mora_audio::{
    mixer::{Mixer, PreparedCommand},
    source::CHUNK,
};
use serde_json::{Value, json};
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering},
        mpsc::{self, Receiver, Sender},
    },
    thread,
    time::Duration,
};

#[derive(Clone)]
pub(super) enum Volume {
    Local(Arc<AtomicU32>),
    Spotify(Arc<librespot_playback::mixer::softmixer::SoftMixer>),
}

// Apply volume while consuming audio, including frames already in the ring.
// The short ramp removes clicks without waiting for a DSP block or a seek.
struct Fader {
    read: Box<dyn Fn() -> f32 + Send>,
    gain: f32,
    target: f32,
    step: f32,
    left: u8,
}

impl Fader {
    fn new(source: Volume) -> Self {
        let read: Box<dyn Fn() -> f32 + Send> = match source {
            Volume::Local(value) => Box::new(move || f32::from_bits(value.load(Ordering::Relaxed))),
            Volume::Spotify(mixer) => {
                use librespot_playback::mixer::Mixer;
                let volume = mixer.get_soft_volume();
                Box::new(move || volume.attenuation_factor() as f32)
            }
        };
        let gain = read();
        Self {
            read,
            gain,
            target: gain,
            step: 0.,
            left: 0,
        }
    }

    fn next(&mut self) -> f32 {
        let target = (self.read)();
        if target != self.target {
            self.left = 128;
            self.target = target;
            self.step = (target - self.gain) / self.left as f32;
        }
        if self.left > 0 {
            self.left -= 1;
            self.gain = if self.left == 0 {
                self.target
            } else {
                self.gain + self.step
            };
        }
        self.gain
    }
}

struct Output {
    fader: Fader,
    frames: rtrb::Consumer<[f32; 2]>,
    right: Option<f32>,
    empty: usize,
    missed: Arc<AtomicUsize>,
}
impl Iterator for Output {
    type Item = f32;
    fn next(&mut self) -> Option<f32> {
        if let Some(r) = self.right.take() {
            return Some(r);
        }
        let [l, r] = match self.frames.pop() {
            Ok(frame) => {
                if self.empty > 0 {
                    self.missed
                        .fetch_add(std::mem::take(&mut self.empty), Ordering::Relaxed);
                }
                frame
            }
            Err(_) => {
                self.empty += 1;
                [0.; 2]
            }
        };
        let gain = self.fader.next();
        self.right = Some(r * gain);
        Some(l * gain)
    }
}
impl rodio::Source for Output {
    fn channels(&self) -> u16 {
        2
    }
    fn sample_rate(&self) -> u32 {
        RATE
    }
    fn current_span_len(&self) -> Option<usize> {
        None
    }
    fn total_duration(&self) -> Option<Duration> {
        None
    }
}

enum Command {
    #[cfg(feature = "discord-voice")]
    Voice(Option<Arc<crate::discord::bot::Tap>>),
    Load {
        slot: usize,
        token: String,
        pcm: Pcm,
        gain: f64,
        cue: usize,
    },
    Complete(usize, Pcm),
    Batch(Vec<Value>),
}

pub struct Engine {
    volume: Arc<AtomicU32>,
    pub output: output::Selector,
    tx: Sender<Command>,
    pub events: Receiver<Value>,
    pub meter: spectrum::Meter,
}
impl Engine {
    pub fn new(volume: f32, sound: &super::sound::Sound) -> Self {
        let (tx, rx) = mpsc::channel();
        let (send, events) = mpsc::channel();
        let (meter, tap) = spectrum::channel();
        let (output, route) = output::channel(&sound.output_device);
        let volume = Arc::new(AtomicU32::new(volume.clamp(0., 1.).to_bits()));
        let level = Volume::Local(volume.clone());
        thread::spawn(move || {
            if let Err(message) = run(rx, &send, tap, route, level) {
                let _ = send.send(json!({"type":"error","message":message}));
            }
        });
        let engine = Self {
            volume,
            tx,
            events,
            meter,
            output,
        };
        engine.batch(sound.commands());
        engine
    }
    pub fn volume(&self, value: f32) {
        self.volume
            .store(value.clamp(0., 1.).to_bits(), Ordering::Relaxed);
    }
    #[cfg(feature = "discord-voice")]
    pub fn voice(&self, tap: Option<Arc<crate::discord::bot::Tap>>) {
        let _ = self.tx.send(Command::Voice(tap));
    }
    pub fn complete(&self, slot: usize, pcm: Pcm) {
        let _ = self.tx.send(Command::Complete(slot, pcm));
    }
    pub fn batch(&self, commands: Vec<Value>) {
        let _ = self.tx.send(Command::Batch(commands));
    }
    pub fn command(&self, command: Value) {
        self.batch(vec![command])
    }
    pub fn load(&self, slot: usize, token: &str, pcm: Pcm, gain: f64, cue: usize) {
        let _ = self.tx.send(Command::Load {
            slot,
            token: token.to_owned(),
            pcm,
            gain,
            cue,
        });
    }
}
struct Request {
    pcm: Pcm,
    slot: usize,
    token: String,
    chunks: Vec<usize>,
}
struct Renderer {
    mixer: Mixer,
    #[cfg(feature = "discord-voice")]
    voice: Option<Arc<crate::discord::bot::Tap>>,
    decks: [Option<(String, Pcm)>; 2],
}
impl Renderer {
    fn new() -> Result<Self, String> {
        Ok(Self {
            mixer: Mixer::new(RATE)?,
            #[cfg(feature = "discord-voice")]
            voice: None,
            decks: [None, None],
        })
    }
    fn apply(&mut self, cmd: Command) -> Result<(), String> {
        match cmd {
            #[cfg(feature = "discord-voice")]
            Command::Voice(tap) => self.voice = tap,
            Command::Load {
                slot,
                token,
                pcm,
                gain,
                cue,
            } => {
                self.mixer.command(&json!({"cmd":"load","deck":slot,"token":token,"totalFrames":pcm.frames,"gainDb":gain,"cueFrame":cue}))?;
                self.decks[slot] = Some((token, pcm));
            }
            Command::Complete(slot, pcm) => {
                if let Some((token, source)) = &mut self.decks[slot] {
                    self.mixer.command(
                        &json!({"cmd":"length","deck":slot,"token":token,"totalFrames":pcm.frames}),
                    )?;
                    *source = pcm;
                }
            }
            Command::Batch(commands) => {
                for cmd in commands {
                    if cmd["cmd"] == "unload" {
                        self.decks[cmd["deck"].as_u64().unwrap() as usize] = None;
                    }
                    self.mixer.command(&cmd)?;
                }
            }
        }
        Ok(())
    }
    fn pending(&mut self, events: &Sender<Value>, reader: &Sender<Request>) -> Result<(), String> {
        for event in self.mixer.take_events() {
            if event["type"] != "need" {
                events.send(event).map_err(|_| "player closed")?;
                continue;
            }
            let slot = event["deck"].as_u64().ok_or("Missing deck")? as usize;
            let Some((token, pcm)) = &self.decks[slot] else {
                continue;
            };
            if event["token"] != *token || event["part"] == "vocals" {
                continue;
            }
            let chunks = event["chunks"]
                .as_array()
                .ok_or("Missing PCM request")?
                .iter()
                .filter_map(|v| v.as_u64().map(|n| n as usize))
                .filter(|&n| n < pcm.frames.div_ceil(CHUNK))
                .collect();
            reader
                .send(Request {
                    pcm: pcm.clone(),
                    slot,
                    token: token.clone(),
                    chunks,
                })
                .map_err(|_| "PCM reader stopped")?;
        }
        Ok(())
    }
}

const CAPACITY: usize = 6144;

pub(crate) struct Device {
    volume: Volume,
    stream: rodio::OutputStream,
    disconnected: Arc<AtomicBool>,
    blocked: Option<std::time::Instant>,
    pub output: rtrb::Producer<[f32; 2]>,
    pending: Option<Output>,
    missed: Arc<AtomicUsize>,
    diagnostic: bool,
}
impl Device {
    pub(super) fn open(route: &mut output::Route, volume: &Volume) -> Result<Self, String> {
        let (output, frames) = rtrb::RingBuffer::new(CAPACITY);
        let (mut stream, disconnected) = route.open()?;
        let diagnostic = std::env::var_os("MORA_AUDIO_TRACE").is_some();
        if diagnostic {
            eprintln!(
                "audio device {:?}, queue {CAPACITY} frames",
                stream.config()
            );
        }
        stream.log_on_drop(false);
        let missed = Arc::new(AtomicUsize::new(0));
        let pending = Some(Output {
            fader: Fader::new(volume.clone()),
            frames,
            right: None,
            empty: 0,
            missed: missed.clone(),
        });

        Ok(Self {
            volume: volume.clone(),
            stream,
            disconnected,
            blocked: None,
            output,
            pending,
            missed,
            diagnostic,
        })
    }
    // A callback smaller than our 512-frame DSP block can free just enough
    // slots during recv_timeout. The ring may be full again at every refresh.
    pub(super) fn ready_for(&mut self, frames: usize) -> bool {
        let ready = self.output.slots() >= frames;
        if ready {
            self.blocked = None;
        }
        ready
    }

    // A replacement is fully opened before releasing the old stream. Keep the
    // renderer, active transition, and both decks live across a device change.
    pub fn refresh(&mut self, route: &mut output::Route) -> Result<(), String> {
        let stalled = !self.ready_for(512)
            && self
                .blocked
                .get_or_insert_with(std::time::Instant::now)
                .elapsed()
                > Duration::from_secs(3);
        let lost =
            stalled || self.output.is_abandoned() || self.disconnected.load(Ordering::Relaxed);
        if lost || route.changed() {
            match Self::open(route, &self.volume) {
                Ok(next) => *self = next,
                Err(message) if lost => return Err(message),
                Err(_) => (), // A bad selection must not stop the current device.
            }
        }
        Ok(())
    }

    fn wait_for_output(
        route: &mut output::Route,
        events: &Sender<Value>,
        volume: &Volume,
    ) -> Result<Self, String> {
        let mut warned = false;
        loop {
            match Self::open(route, volume) {
                Ok(device) => return Ok(device),
                Err(error) if !warned => {
                    let message = crate::i18n::format_tr!("{error}. Выберите другое устройство в панели «Звук».", "{error}. Choose another device in Sound.");
                    events
                        .send(json!({"type":"output_error","message":message}))
                        .map_err(|_| "player closed")?;
                    warned = true;
                }
                Err(_) => (),
            }
            route.wait()?;
        }
    }

    // Prime the device callback with one full block, including short sources
    // that finish before a complete block is available.
    pub fn activate(&mut self, finished: bool) {
        if self.pending.is_some() && (finished || self.output.slots() <= CAPACITY - 4096) {
            self.stream.mixer().add(self.pending.take().unwrap());
        }
    }

    pub fn callback_delay(&self) -> Duration {
        let frames = match self.stream.config().buffer_size() {
            rodio::cpal::BufferSize::Fixed(n) => *n,
            rodio::cpal::BufferSize::Default => 1024,
        };
        Duration::from_secs_f64(frames as f64 / self.stream.config().sample_rate() as f64)
    }
    pub fn queued_delay(&self) -> Duration {
        self.callback_delay()
            + Duration::from_secs_f64((CAPACITY - self.output.slots()) as f64 / RATE as f64)
    }
}

fn run(
    rx: Receiver<Command>,
    events: &Sender<Value>,
    mut tap: spectrum::Tap,
    mut route: output::Route,
    volume: Volume,
) -> Result<(), String> {
    let mut renderer = Renderer::new()?;
    let (reader, requests) = mpsc::channel::<Request>();
    let (ready, buffers) = mpsc::sync_channel::<PreparedCommand>(8);
    thread::spawn(move || {
        for job in requests {
            for chunk in job.chunks {
                if ready
                    .send(job.pcm.chunk(job.slot, &job.token, chunk))
                    .is_err()
                {
                    return;
                }
            }
        }
    });
    let mut device = Device::wait_for_output(&mut route, events, &volume)?;
    let (render_tx, render_rx) = mpsc::channel();
    let mut has_pcm = false;
    let mut ending = None;
    let mut drained = None;
    let (mut l, mut r) = ([0.; 512], [0.; 512]);
    loop {
        if device.refresh(&mut route).is_err() {
            tap.reset();
            device = Device::wait_for_output(&mut route, events, &volume)?;
        }
        let delay = if !has_pcm && renderer.mixer.transport_running() {
            Duration::from_millis(1)
        } else if !renderer.mixer.transport_running() {
            Duration::from_millis(10)
        } else if device.output.slots() < 512 {
            Duration::from_millis(3)
        } else {
            Duration::ZERO
        };
        match rx.recv_timeout(delay) {
            Ok(cmd) => renderer.apply(cmd)?,
            Err(mpsc::RecvTimeoutError::Disconnected) => return Ok(()),
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
        for cmd in rx.try_iter() {
            renderer.apply(cmd)?
        }
        for data in buffers.try_iter() {
            renderer.mixer.prepared_command(data)?;
        }
        has_pcm |= renderer.mixer.transport_primed();
        renderer.pending(&render_tx, &reader)?;
        for event in render_rx.try_iter() {
            if device.diagnostic && event["type"] == "underrun" {
                eprintln!("PCM input underrun");
            }
            if event["type"] == "ended" && !renderer.mixer.transport_running() {
                ending = Some(event);
            } else {
                events.send(event).map_err(|_| "player closed")?;
            }
        }
        if device.diagnostic {
            let count = device.missed.swap(0, Ordering::Relaxed);
            if count > 0 {
                eprintln!("audio queue resumed after {count} empty frames");
            }
        }
        // The UI closes the device at EOF. Keep it alive until both the ring
        // and the device callback have played the last block.
        device.activate(ending.is_some());
        if ending.is_some() && device.output.slots() == CAPACITY {
            let at = drained.get_or_insert_with(std::time::Instant::now);
            if at.elapsed() >= device.callback_delay() {
                events
                    .send(ending.take().unwrap())
                    .map_err(|_| "player closed")?;
                drained = None;
            }
        }
        if !renderer.mixer.transport_running() {
            tap.reset();
        } else if has_pcm && device.ready_for(512) {
            ending = None;
            drained = None;
            renderer.mixer.process(&mut l, &mut r);
            tap.push(&l, &r, device.queued_delay());
            #[cfg(feature = "discord-voice")]
            if renderer
                .voice
                .as_ref()
                .is_some_and(|voice| voice.push(&l, &r))
            {
                l.fill(0.);
                r.fill(0.);
            }
            for (&left, &right) in l.iter().zip(&r) {
                device
                    .output
                    .push([left, right])
                    .map_err(|_| "PCM queue overflow")?;
            }
        }
    }
}

// Verification uses the same deck loading, time conversion, DSP and chunk refill
// as playback. Run synchronously on the planner worker, never on the device.
pub(super) fn measure(
    plan: &Value,
    a: &Pcm,
    b: &Pcm,
    deadline: std::time::Instant,
) -> Result<Value, String> {
    let exit = plan["aExit"].as_f64().ok_or("missing exit")?;
    if exit < 6.
        || !plan["vocalA"].is_null()
        || !plan["vocalB"].is_null()
        || !plan["loopA"].is_null()
    {
        return Ok(Value::Null);
    }
    let start = ((exit - 6.) * RATE as f64).round() as usize;
    let frames = ((12.
        + plan["duration"].as_f64().unwrap_or_default()
        + plan["gap"].as_f64().unwrap_or_default())
        * RATE as f64)
        .round() as usize;
    if frames > RATE as usize * 180 {
        return Ok(Value::Null);
    }
    let armed = mora_audio::arm::plan_to_armed(plan, RATE, "A", "B")?;
    let mut render = Renderer::new()?;
    for (slot, (pcm, token)) in [(a, "A"), (b, "B")].into_iter().enumerate() {
        render.apply(Command::Load {
            slot,
            token: token.into(),
            pcm: pcm.clone(),
            cue: if slot == 0 {
                start
            } else {
                armed["entryFrame"].as_u64().unwrap_or_default() as usize
            },
            gain: plan[if slot == 0 { "gainA" } else { "gainB" }]
                .as_f64()
                .unwrap_or_default(),
        })?;
    }
    render.apply(Command::Batch(vec![
        json!({"cmd":"cue","deck":1,"frame":armed["entryFrame"]}),
        json!({"cmd":"start","deck":0,"token":"A","frame":start}),
        json!({"cmd":"arm","transition":armed}),
    ]))?;
    let (events, rx) = mpsc::channel();
    let (reader, requests) = mpsc::channel();
    let (mut l, mut r) = (vec![0.; frames], vec![0.; frames]);
    let (mut trigger, mut reduction, mut underruns) = (-1, 0f64, 0);
    for (left, right) in l.chunks_mut(512).zip(r.chunks_mut(512)) {
        if std::time::Instant::now() >= deadline {
            return Err("render-timeout".into());
        }
        render.pending(&events, &reader)?;
        for req in requests.try_iter() {
            for c in req.chunks {
                if req.slot == 0
                    && (c + 1) * CHUNK + 4 * CHUNK < start
                    && plan["backspinA"].is_null()
                {
                    continue;
                }
                render
                    .mixer
                    .prepared_command(req.pcm.chunk(req.slot, &req.token, c))?;
            }
        }
        for event in rx.try_iter() {
            match event["type"].as_str() {
                Some("transitionStart") => {
                    trigger = event["clock"].as_f64().unwrap_or(-1.).round() as i64
                }
                Some("underrun") => underruns += 1,
                _ => {}
            }
        }
        render.mixer.process(left, right);
        reduction = reduction.max(render.mixer.limiter_reduction_db());
    }
    Ok(mora_audio::render_metrics::metrics(
        plan, RATE, &l, &r, trigger, reduction, underruns,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::{mix_settings, pcm::test_pcm};

    #[test]
    fn volume_affects_already_buffered_audio_on_the_next_stereo_frame() {
        let level = Arc::new(AtomicU32::new(1f32.to_bits()));
        let (mut writer, frames) = rtrb::RingBuffer::new(CAPACITY);
        for _ in 0..CAPACITY {
            writer.push([1., -0.5]).unwrap();
        }
        let mut output = Output {
            fader: Fader::new(Volume::Local(level.clone())),
            frames,
            right: None,
            empty: 0,
            missed: Arc::default(),
        };
        assert_eq!(output.next(), Some(1.));
        level.store(0, Ordering::Relaxed);
        assert_eq!(output.next(), Some(-0.5));
        let mut prev = 1.;
        for _ in 0..128 {
            let l = output.next().unwrap();
            assert!(l < prev && l >= 0.);
            assert_eq!(output.next(), Some(-l * 0.5));
            prev = l;
        }
        assert_eq!(prev, 0.);
        level.store(0.75f32.to_bits(), Ordering::Relaxed);
        assert_eq!(output.nth(254), Some(0.75));
        assert_eq!(output.next(), Some(-0.375));
    }

    #[test]
    fn spotify_soft_volume_is_read_at_output_time() {
        use librespot_playback::mixer::{Mixer, softmixer::SoftMixer};
        let mixer = Arc::new(SoftMixer::open(Default::default()).unwrap());
        mixer.set_volume(u16::MAX);
        let mut fader = Fader::new(Volume::Spotify(mixer.clone()));
        assert_eq!(fader.next(), 1.);
        mixer.set_volume(0);
        assert!(fader.next() < 1.);
        for _ in 1..128 {
            fader.next();
        }
        assert_eq!(fader.next(), 0.);
    }

    #[test]
    fn resume_primes_the_cursor_before_rendering_even_when_an_old_read_finishes_first() {
        let mut r = Renderer::new().unwrap();
        let pcm = test_pcm(12., 0.17);
        let cue = RATE as usize * 8;
        r.apply(Command::Load {
            slot: 0,
            token: "current".into(),
            pcm: pcm.clone(),
            gain: 0.,
            cue,
        })
        .unwrap();
        r.apply(Command::Batch(vec![
            json!({"cmd":"start","deck":0,"token":"current","frame":cue}),
        ]))
        .unwrap();
        let (tx, _rx) = mpsc::channel();
        let (reader, requests) = mpsc::channel();
        r.pending(&tx, &reader).unwrap();
        let job = requests.try_recv().unwrap();
        assert_eq!(job.chunks[0], (cue - 4096) / CHUNK);
        r.mixer
            .prepared_command(pcm.chunk(0, "previous", job.chunks[0]))
            .unwrap();
        r.mixer
            .prepared_command(pcm.chunk(0, "current", 0))
            .unwrap();
        assert!(!r.mixer.transport_primed());
        for &c in job.chunks.iter().take(4) {
            r.mixer
                .prepared_command(pcm.chunk(0, "current", c))
                .unwrap();
        }
        assert!(r.mixer.transport_primed());
        r.mixer.process(&mut [0.; 512], &mut [0.; 512]);
        assert!(
            !r.mixer
                .take_events()
                .iter()
                .any(|e| e["type"] == "underrun")
        );
    }
    #[test]
    fn native_planner_drives_both_decks_without_underruns() {
        let a = test_pcm(9., 0.17);
        let b = test_pcm(10., 0.1);
        let settings = mix_settings(&Value::Null);
        let plan = mora_audio::plan::plan(
            &json!({"from":{"id":"a","duration":a.seconds(),"mixingAllowed":true},
         "to":{"id":"b","duration":b.seconds(),"mixingAllowed":true},"settings":settings}),
        )
        .unwrap();
        assert_eq!(plan["method"], "fallback_crossfade");
        let m = measure(
            &plan,
            &a,
            &b,
            std::time::Instant::now() + Duration::from_secs(60),
        )
        .unwrap();
        assert_eq!(m["underruns"], 0, "{m}");
        assert!(m["cost"].is_number());
        assert!(m["limiterDb"].as_f64().unwrap() < 1.);
    }
}
