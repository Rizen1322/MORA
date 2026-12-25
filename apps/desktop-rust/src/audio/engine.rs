//! The device callback only reads a bounded stereo ring. The mixer owns its
//! non-Send DSP state on one thread. File reads run on a separate worker.
use super::pcm::{Pcm, RATE};
use mora_audio::{
    mixer::{Mixer, PreparedCommand},
    source::CHUNK,
};
use rodio::OutputStreamBuilder;
use serde_json::{Value, json};
use std::{
    sync::mpsc::{self, Receiver, Sender},
    thread,
    time::Duration,
};

struct Output {
    frames: rtrb::Consumer<[f32; 2]>,
    right: Option<f32>,
}
impl Iterator for Output {
    type Item = f32;
    fn next(&mut self) -> Option<f32> {
        if let Some(r) = self.right.take() {
            return Some(r);
        }
        let [l, r] = self.frames.pop().unwrap_or_default();
        self.right = Some(r);
        Some(l)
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
    Load {
        slot: usize,
        token: String,
        pcm: Pcm,
        gain: f64,
    },
    Batch(Vec<Value>),
}

pub struct Engine {
    tx: Sender<Command>,
    pub events: Receiver<Value>,
}
impl Engine {
    pub fn new(volume: f32, sound: Value) -> Self {
        let (tx, rx) = mpsc::channel();
        let (send, events) = mpsc::channel();
        thread::spawn(move || {
            if let Err(message) = run(rx, &send) {
                let _ = send.send(json!({"type":"error","message":message}));
            }
        });
        let engine = Self { tx, events };
        engine.batch(vec![
            json!({"cmd":"volume","value":volume}),
            json!({"cmd":"tone","settings":sound["tone"]}),
            json!({"cmd":"playback","settings":sound["playback"]}),
        ]);
        engine
    }
    pub fn batch(&self, commands: Vec<Value>) {
        let _ = self.tx.send(Command::Batch(commands));
    }
    pub fn command(&self, command: Value) {
        self.batch(vec![command])
    }
    pub fn load(&self, slot: usize, token: &str, pcm: Pcm, gain: f64) {
        let _ = self.tx.send(Command::Load {
            slot,
            token: token.to_owned(),
            pcm,
            gain,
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
    decks: [Option<(String, Pcm)>; 2],
}
impl Renderer {
    fn new() -> Result<Self, String> {
        Ok(Self {
            mixer: Mixer::new(RATE)?,
            decks: [None, None],
        })
    }
    fn apply(&mut self, cmd: Command) -> Result<(), String> {
        match cmd {
            Command::Load {
                slot,
                token,
                pcm,
                gain,
            } => {
                self.mixer.command(&json!({"cmd":"load","deck":slot,"token":token,"totalFrames":pcm.frames,"gainDb":gain}))?;
                self.decks[slot] = Some((token, pcm));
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

fn run(rx: Receiver<Command>, events: &Sender<Value>) -> Result<(), String> {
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
    let (mut output, frames) = rtrb::RingBuffer::new(4096);
    let mut stream = OutputStreamBuilder::open_default_stream().map_err(|e| e.to_string())?;
    stream.log_on_drop(false);
    stream.mixer().add(Output {
        frames,
        right: None,
    });
    let (mut l, mut r) = ([0.; 512], [0.; 512]);
    loop {
        let delay = if !renderer.mixer.transport_running() {
            Duration::from_millis(10)
        } else if output.slots() < 512 {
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
            renderer.mixer.prepared_command(data)?
        }
        renderer.pending(events, &reader)?;
        if renderer.mixer.transport_running() && output.slots() >= 512 {
            renderer.mixer.process(&mut l, &mut r);
            for (&left, &right) in l.iter().zip(&r) {
                output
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
