//! A short non-blocking bridge between the local mixer and Songbird.
//! Discord is a consumer, never the playback clock.
use songbird::input::{Input, RawAdapter, core::io::MediaSource};
use std::io::{self, Read, Seek, SeekFrom};
use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicU8, Ordering},
};
use tokio::sync::mpsc;

const RATE: u32 = crate::audio::VOICE_RATE;
const BLOCK: usize = 512;
type Stereo = [[f32; 2]; BLOCK];

pub(crate) struct Tap {
    tx: mpsc::Sender<Stereo>,
    live: AtomicBool,
    sync: AtomicBool,
    mute: AtomicBool,
    volume: AtomicU8,
    test: AtomicBool,
    heard: AtomicBool,
}

impl Tap {
    pub fn configure(&self, sync: bool, mute: bool, volume: u8) {
        self.volume.store(volume.min(150), Ordering::Relaxed);
        self.mute.store(mute, Ordering::Relaxed);
        self.sync.store(sync, Ordering::Release);
    }

    pub fn stop(&self) {
        self.live.store(false, Ordering::Release);
    }

    pub fn test_sound(&self) {
        self.test.store(true, Ordering::Release);
    }

    pub fn heard(&self) -> bool {
        self.heard.swap(false, Ordering::Relaxed)
    }

    // Only silence local output if the connected driver is accepting PCM.
    pub fn push(&self, left: &[f32; BLOCK], right: &[f32; BLOCK]) -> bool {
        if !self.live.load(Ordering::Acquire) || !self.sync.load(Ordering::Acquire) {
            return false;
        }
        let Ok(slot) = self.tx.try_reserve() else {
            return false;
        };
        slot.send(std::array::from_fn(|i| [left[i], right[i]]));
        self.mute.load(Ordering::Relaxed)
    }
}

struct Stream {
    tap: Arc<Tap>,
    rx: mpsc::Receiver<Stereo>,
    data: [u8; BLOCK * 8],
    cursor: usize,
    tone_remaining: u32,
}

impl Stream {
    fn new() -> Self {
        let (tx, rx) = mpsc::channel(10);
        let tap = Arc::new(Tap {
            tx,
            live: AtomicBool::new(true),
            sync: AtomicBool::new(false),
            mute: AtomicBool::new(false),
            volume: AtomicU8::new(100),
            test: AtomicBool::new(false),
            heard: AtomicBool::new(false),
        });
        Self {
            tap,
            rx,
            data: [0; BLOCK * 8],
            cursor: BLOCK * 8,
            tone_remaining: 0,
        }
    }

    fn fill(&mut self) {
        self.cursor = 0;
        if self.tap.test.swap(false, Ordering::AcqRel) {
            self.tone_remaining = RATE;
        }
        let frames = if self.tap.sync.load(Ordering::Acquire) {
            self.rx.try_recv().ok()
        } else {
            while self.rx.try_recv().is_ok() {}
            None
        };
        if frames.is_none() && self.tone_remaining == 0 {
            self.data.fill(0);
            return;
        }
        self.tap.heard.store(true, Ordering::Relaxed);
        let gain = self.tap.volume.load(Ordering::Relaxed) as f32 * 0.01;
        for (i, out) in self.data.chunks_exact_mut(8).enumerate() {
            let frame = if self.tone_remaining > 0 {
                let elapsed = RATE - self.tone_remaining;
                let angle = elapsed as f32 * (std::f32::consts::TAU * 440. / RATE as f32);
                let fade = self.tone_remaining.min(elapsed).min(256) as f32 / 256.;
                self.tone_remaining -= 1;
                [angle.sin() * 0.1 * fade; 2]
            } else {
                frames.as_ref().map_or([0.; 2], |v| v[i])
            };
            for (dest, sample) in out.chunks_exact_mut(4).zip(frame) {
                dest.copy_from_slice(&(sample * gain).clamp(-1., 1.).to_le_bytes());
            }
        }
    }
}

impl Read for Stream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() || !self.tap.live.load(Ordering::Acquire) {
            return Ok(0);
        }
        if self.cursor == self.data.len() {
            self.fill();
        }
        let n = buf.len().min(self.data.len() - self.cursor);
        buf[..n].copy_from_slice(&self.data[self.cursor..self.cursor + n]);
        self.cursor += n;
        Ok(n)
    }
}

impl Seek for Stream {
    fn seek(&mut self, _: SeekFrom) -> io::Result<u64> {
        Err(io::ErrorKind::Unsupported.into())
    }
}
impl MediaSource for Stream {
    fn is_seekable(&self) -> bool {
        false
    }
    fn byte_len(&self) -> Option<u64> {
        None
    }
}

pub(super) fn input() -> (Arc<Tap>, Input) {
    let source = Stream::new();
    (source.tap.clone(), RawAdapter::new(source, RATE, 2).into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn songbird_decodes_twenty_ms_of_stereo_at_the_actual_mixer_clock() {
        use songbird::input::{
            codecs::{get_codec_registry, get_probe},
            core::audio::{AudioBufferRef, Signal},
        };
        let (tap, source) = input();
        tap.configure(true, false, 100);
        for _ in 0..4 {
            tap.push(&[0.125; BLOCK], &[-0.25; BLOCK]);
        }
        let mut playable = source
            .make_playable_async(get_codec_registry(), get_probe())
            .await
            .unwrap();
        let parsed = playable.parsed_mut().unwrap();
        let packet = parsed.format.next_packet().unwrap();
        let AudioBufferRef::F32(decoded) = parsed.decoder.decode(&packet).unwrap() else {
            panic!()
        };
        assert_eq!(decoded.spec().rate, 44_100);
        assert_eq!(decoded.frames(), 882);
        assert!(decoded.chan(0).iter().all(|v| *v == 0.125));
        assert!(decoded.chan(1).iter().all(|v| *v == -0.25));
    }

    #[test]
    fn disabled_full_and_closed_pipes_do_not_mute_or_block_the_local_device() {
        let mut stream = Stream::new();
        let tap = stream.tap.clone();
        let left = [0.25; BLOCK];
        let right = [-0.5; BLOCK];
        let mut bytes = [0; BLOCK * 8];
        assert!(!tap.push(&left, &right));
        stream.read_exact(&mut bytes).unwrap();
        assert_eq!(bytes, [0; BLOCK * 8]);
        tap.configure(true, true, 150);
        for _ in 0..10 {
            assert!(tap.push(&left, &right));
        }
        assert!(!tap.push(&left, &right));
        stream.read_exact(&mut bytes[..3]).unwrap();
        stream.read_exact(&mut bytes[3..]).unwrap();
        for pair in bytes.chunks_exact(8) {
            assert_eq!(pair[..4], 0.375_f32.to_le_bytes());
            assert_eq!(pair[4..], (-0.75_f32).to_le_bytes());
        }
        assert!(tap.heard());
        tap.configure(false, true, 100);
        stream.read_exact(&mut bytes).unwrap();
        assert!(bytes.iter().all(|n| *n == 0));
        assert!(!tap.heard());
        tap.test_sound();
        stream.read_exact(&mut bytes).unwrap();
        assert!(bytes.iter().any(|n| *n != 0));
        tap.stop();
        assert_eq!(stream.read(&mut bytes).unwrap(), 0);
        assert!(!tap.push(&left, &right));
    }
}
