//! A streaming output for librespot. The player supplies packets at 44.1 kHz.
//! Keep Connect's original clock. Only transient device levels reach the UI.
use super::{engine::Device, output as device_output, pcm::RATE, sound::Sound, spectrum};
use librespot_playback::{
    audio_backend::{Sink, SinkError, SinkResult},
    convert::Converter,
    decoder::AudioPacket,
};
use mora_audio::dsp::{Limiter, Reverb, Tone};
use serde_json::Value;
use std::{
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};
use tokio::sync::watch;

const _: () =
    assert!(librespot_playback::SAMPLE_RATE == RATE && librespot_playback::NUM_CHANNELS == 2);
const BLOCK: usize = 512;

pub struct Output {
    selector: device_output::Selector,
    settings: watch::Sender<Value>,
    errors: mpsc::Receiver<()>,
    pub(crate) meter: spectrum::Meter,
}
impl Output {
    pub fn sound(&self, sound: &Sound) {
        self.selector.select(&sound.output_device);
        let _ = self.settings.send(sound.effective_tone());
    }
    pub fn output_fallback(&self) -> bool {
        self.selector.fallback()
    }
    pub fn sample_rate(&self) -> Option<u32> {
        self.selector.sample_rate()
    }
    pub fn failed(&self) -> bool {
        self.errors.try_recv().is_ok()
    }
}

pub fn output(
    mixer: std::sync::Arc<librespot_playback::mixer::softmixer::SoftMixer>,
) -> (Output, impl FnOnce() -> Box<dyn Sink> + Send) {
    let (settings, values) = watch::channel(Value::Null);
    let (selector, route) = device_output::channel("");
    let (error, errors) = mpsc::sync_channel(1);
    let (meter, tap) = spectrum::channel();
    (
        Output {
            selector,
            settings,
            errors,
            meter,
        },
        move || {
            Box::new(Streaming {
                volume: super::engine::Volume::Spotify(mixer),
                route,
                device: None,
                effects: Effects::new(values),
                tap,
                error,
            })
        },
    )
}
struct Effects {
    settings: watch::Receiver<Value>,
    tone: Tone,
    room: Reverb,
    limiter: Limiter,
}
impl Effects {
    fn new(settings: watch::Receiver<Value>) -> Self {
        Self {
            settings,
            tone: Tone::new(RATE as f64),
            room: Reverb::new(RATE as f64),
            limiter: Limiter::new(RATE as f64),
        }
    }
    fn process(&mut self, l: &mut [f32], r: &mut [f32]) {
        if self.settings.has_changed().unwrap_or(false) {
            let v = self.settings.borrow_and_update();
            self.tone.set(&v, None);
            self.room.target = if v["enabled"] == true {
                v["reverbMix"].as_f64().unwrap_or_default().clamp(0., 0.35)
            } else {
                0.
            };
        }
        self.room.process(l, r);
        self.tone.process(l, r);
        self.limiter.process(l, r);
    }
    fn reset(&mut self) {
        self.tone.reset();
        self.room.reset();
        self.limiter.reset();
    }
}

struct Streaming {
    volume: super::engine::Volume,
    route: device_output::Route,
    device: Option<Device>,
    effects: Effects,
    tap: spectrum::Tap,
    error: mpsc::SyncSender<()>,
}
impl Streaming {
    fn push(&mut self, l: &mut [f32], r: &mut [f32]) -> SinkResult<()> {
        self.effects.process(l, r);
        let Some(device) = self.device.as_mut() else {
            return Err(SinkError::NotConnected("audio output closed".into()));
        };
        loop {
            device.refresh(&mut self.route).map_err(|e| {
                let _ = self.error.try_send(());
                SinkError::OnWrite(e)
            })?;
            if device.ready_for(l.len()) {
                break;
            }
            thread::sleep(Duration::from_millis(3));
        }
        self.tap.push(l, r, device.queued_delay());
        let queue = &mut device.output;
        for (&left, &right) in l.iter().zip(r.iter()) {
            queue
                .push([left, right])
                .map_err(|_| SinkError::OnWrite("audio output full".into()))?;
        }
        device.activate(false);
        Ok(())
    }
}
impl Sink for Streaming {
    fn start(&mut self) -> SinkResult<()> {
        self.device = Some(Device::open(&mut self.route, &self.volume).map_err(|e| {
            let _ = self.error.try_send(());
            SinkError::NotConnected(e)
        })?);
        Ok(())
    }
    fn write(&mut self, packet: AudioPacket, _: &mut Converter) -> SinkResult<()> {
        let samples = packet
            .samples()
            .map_err(|_| SinkError::InvalidParams("expected PCM".into()))?;
        if samples.len() % 2 != 0 {
            return Err(SinkError::InvalidParams("expected stereo".into()));
        }
        let (mut l, mut r) = ([0.; BLOCK], [0.; BLOCK]);
        for chunk in samples.chunks(BLOCK * 2) {
            for (i, pair) in chunk.as_chunks::<2>().0.iter().enumerate() {
                l[i] = pair[0] as f32;
                r[i] = pair[1] as f32;
            }
            self.push(&mut l[..chunk.len() / 2], &mut r[..chunk.len() / 2])?;
        }
        Ok(())
    }
    fn stop(&mut self) -> SinkResult<()> {
        if self.device.is_some() {
            // Flush the short limiter delay before closing a working device.
            let n = self.effects.limiter.lookahead;
            if self.push(&mut vec![0.; n], &mut vec![0.; n]).is_ok()
                && let Some(mut device) = self.device.take()
            {
                device.activate(true);
                let start = Instant::now();
                while device.output.slots() < device.output.buffer().capacity()
                    && start.elapsed() < Duration::from_millis(400)
                {
                    thread::sleep(Duration::from_millis(5));
                }
                thread::sleep(device.callback_delay());
            }
            self.device = None;
            self.route.reset_rate();
            self.effects.reset();
            self.tap.reset();
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn live_eq_applies_and_bypasses_mono_and_limits_peaks() {
        let (updates, rx) = watch::channel(Value::Null);
        let mut fx = Effects::new(rx);
        let apply = |fx: &mut Effects, peak: f32| {
            let (mut l, mut r) = (vec![peak; 16000], vec![0.; 16000]);
            fx.process(&mut l, &mut r);
            (*l.last().unwrap(), *r.last().unwrap())
        };
        let original = apply(&mut fx, 0.2);
        assert!(original.0 > 0.19 && original.1 == 0.);
        updates.send(json!({"enabled":true,"mono":true})).unwrap();
        let mono = apply(&mut fx, 0.2);
        assert!((mono.0 - mono.1).abs() < 0.0001 && mono.0 > 0.08);
        updates.send(json!({"enabled":false})).unwrap();
        let restored = apply(&mut fx, 0.2);
        assert!((restored.0 - original.0).abs() < 0.0001 && restored.1 < 0.0001);
        let loud = apply(&mut fx, 1.8);
        assert!(loud.0 <= 1.);
    }
}
