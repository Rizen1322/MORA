//! Short-lived output levels for the full player. The render thread taps the
//! final stereo mix before it enters the device ring. No work is added to the
//! audio callback. The UI only receives timestamped levels, never PCM.
use super::pcm::RATE;
use rustfft::{Fft, FftPlanner, num_complex::Complex32};
use std::{
    cell::{Cell, RefCell},
    sync::{
        Arc, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

const N: usize = 2048;
const STEP: usize = RATE as usize / 30;
const PERIOD: Duration = Duration::from_nanos(1_000_000_000 / 30);

#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct Levels {
    pub bands: [f32; 16],
    pub bass: f32,
    pub mid: f32,
    pub low_db: f32,
    pub energy: f32,
}

type Frame = (Instant, Levels);
pub(crate) struct Meter {
    rx: RefCell<rtrb::Consumer<Frame>>,
    last: Cell<Option<Frame>>,
    wanted: Arc<AtomicBool>,
}

pub(super) struct Tap {
    tx: rtrb::Producer<Frame>,
    wanted: Arc<AtomicBool>,
    // Drop the rolling window and suspend the transform when the full
    // player is no longer visible.
    remaining: usize,
    window: Vec<f32>,
    pcm: Vec<f32>,
    bins: Vec<Complex32>,
    scratch: Vec<Complex32>,
    fft: Arc<dyn Fft<f32>>,
    at: Option<Instant>,
}

pub(super) fn channel() -> (Meter, Tap) {
    static FFT: OnceLock<Arc<dyn Fft<f32>>> = OnceLock::new();
    let fft = FFT
        .get_or_init(|| FftPlanner::new().plan_fft_forward(N))
        .clone();
    let (tx, rx) = rtrb::RingBuffer::new(16);
    let wanted = Arc::new(AtomicBool::new(false));
    let meter = Meter {
        rx: RefCell::new(rx),
        last: Cell::new(None),
        wanted: wanted.clone(),
    };
    let window = (0..N)
        .map(|i| {
            let angle = std::f32::consts::TAU * i as f32 / N as f32;
            0.42 - 0.5 * angle.cos() + 0.08 * (2. * angle).cos()
        })
        .collect();
    let tap = Tap {
        tx,
        wanted,
        remaining: 0,
        window,
        pcm: Vec::with_capacity(N),
        bins: vec![Complex32::ZERO; N],
        scratch: vec![Complex32::ZERO; fft.get_inplace_scratch_len()],
        fft,
        at: None,
    };
    (meter, tap)
}

impl Meter {
    pub(crate) fn read(&self) -> Option<Levels> {
        self.read_at(Instant::now())
    }
    fn read_at(&self, now: Instant) -> Option<Levels> {
        self.wanted.store(true, Ordering::Relaxed);
        let mut rx = self.rx.borrow_mut();
        while rx.peek().is_ok_and(|(at, _)| *at <= now) {
            self.last.set(rx.pop().ok());
        }
        self.last
            .get()
            .filter(|(at, _)| now.duration_since(*at) < Duration::from_millis(180))
            .map(|(_, levels)| levels)
    }
}

impl Tap {
    pub(super) fn reset(&mut self) {
        self.remaining = 0;
        if !self.pcm.is_empty() {
            self.pcm.fill(0.);
            self.pcm.resize(N, 0.);
            self.pcm.clear();
            self.bins.fill(Complex32::ZERO);
            self.scratch.fill(Complex32::ZERO);
        }
        self.at = None;
    }

    pub(super) fn push(&mut self, l: &[f32], r: &[f32], delay: Duration) {
        if self.wanted.swap(false, Ordering::Relaxed) {
            self.remaining = RATE as usize / 4;
        }
        if self.remaining == 0 {
            return;
        }
        self.remaining = self.remaining.saturating_sub(l.len());
        let mut offset = 0;
        while offset < l.len() {
            let end = (offset + N - self.pcm.len()).min(l.len());
            self.pcm.extend(
                l[offset..end]
                    .iter()
                    .zip(&r[offset..end])
                    .map(|(a, b)| (a + b) * 0.5),
            );
            offset = end;
            if self.pcm.len() == N {
                // A device callback takes a whole block at once. Interpolate
                // within the block instead of pulsing the UI at callback rate.
                let now = Instant::now();
                let estimate = now + delay + Duration::from_secs_f32(offset as f32 / RATE as f32);
                let due = self
                    .at
                    .map(|prev| prev + PERIOD)
                    .filter(|&at| {
                        at >= now
                            && at.max(estimate).duration_since(at.min(estimate))
                                < Duration::from_millis(110)
                    })
                    .unwrap_or(estimate);
                self.at = Some(due);
                let frame = self.analyse();
                let _ = self.tx.push((due, frame));
                self.pcm.copy_within(STEP.., 0);
                self.pcm.truncate(N - STEP);
            }
        }
        if self.remaining == 0 {
            self.reset();
        }
    }

    fn analyse(&mut self) -> Levels {
        let mut power = 0.;
        for ((bin, &sample), &weight) in self.bins.iter_mut().zip(&self.pcm).zip(&self.window) {
            *bin = Complex32::new(sample * weight, 0.);
            power += sample * sample;
        }
        self.fft
            .process_with_scratch(&mut self.bins, &mut self.scratch);
        let db: [f32; N / 2] =
            std::array::from_fn(|i| 20. * (self.bins[i].norm() / N as f32).max(1e-12).log10());
        let bin = |hz: f32| hz * N as f32 / RATE as f32;
        let range = |low: f32, high: f32| {
            (bin(low).ceil() as usize).max(1)..(bin(high).floor() as usize + 1).min(db.len())
        };
        let band = |low, high| {
            let indices = range(low, high);
            let count = indices.len().max(1) as f32;
            indices
                .map(|i| ((db[i] + 78.) / 52.).clamp(0., 1.))
                .sum::<f32>()
                / count
        };
        let low = range(35., 180.);
        let low_db = low.clone().map(|i| db[i].max(-100.)).sum::<f32>() / low.len() as f32;
        let energy = ((power / N as f32).sqrt() * 4.5).clamp(0., 1.);
        Levels {
            energy,
            low_db,
            bass: band(35., 180.) * energy,
            mid: band(180., 2400.) * energy.sqrt(),
            bands: std::array::from_fn(|i| {
                let low = 40. * 2_f32.powf(i as f32 / 2.);
                band(low, low * std::f32::consts::SQRT_2) * energy.sqrt()
            }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn tone(hz: f32) -> [f32; N] {
        std::array::from_fn(|i| 0.2 * (std::f32::consts::TAU * hz * i as f32 / RATE as f32).sin())
    }
    #[test]
    fn tap_matches_the_desktop_band_limits_without_sending_pcm() {
        for (hz, expected) in [(86., 2usize), (438., 6), (6800., 14)] {
            let signal = tone(hz);
            let (meter, mut tap) = channel();
            assert!(meter.read().is_none());
            for chunk in signal.chunks(137) {
                tap.push(chunk, chunk, Duration::ZERO);
            }
            let frame = meter.read_at(tap.at.unwrap()).unwrap();
            let peak = frame
                .bands
                .iter()
                .enumerate()
                .max_by(|(_, a), (_, b)| a.total_cmp(b))
                .unwrap()
                .0;
            assert_eq!(peak, expected, "{hz} Hz, {frame:?}");
            assert!((frame.energy - 0.636).abs() < 0.015);
            if hz == 86. {
                assert!(frame.bass > frame.mid && frame.bass > 0.3);
            }
            if hz == 438. {
                assert!(frame.mid > frame.bass);
            }
        }
    }
    #[test]
    fn a_restart_cannot_mix_previous_samples_into_the_first_window() {
        let (meter, mut tap) = channel();
        let signal = tone(100.);
        let _ = meter.read();
        tap.push(&signal[..N - 1], &signal[..N - 1], Duration::ZERO);
        tap.reset();
        let _ = meter.read();
        tap.push(&[0.], &[0.], Duration::ZERO);
        assert!(tap.at.is_none());
        tap.push(&[0.; N - 1], &[0.; N - 1], Duration::ZERO);
        assert_eq!(meter.read_at(tap.at.unwrap()).unwrap().energy, 0.);
    }

    #[test]
    fn silence_and_inactive_views_do_not_fabricate_levels() {
        let (meter, mut tap) = channel();
        let zero = [0.; N];
        tap.push(&zero, &zero, Duration::ZERO);
        assert!(tap.at.is_none());
        let _ = meter.read();
        tap.push(&zero, &zero, Duration::from_millis(200));
        let at = tap.at.unwrap();
        assert!(meter.read_at(at - PERIOD).is_none());
        let level = meter.read_at(at).unwrap();
        assert_eq!(level.energy, 0.);
        assert_eq!(level.bands, [0.; 16]);
        assert_eq!(level.low_db, -100.);
        assert!(meter.read_at(at + Duration::from_secs(1)).is_none());
        for _ in 0..8 {
            tap.push(&zero, &zero, Duration::ZERO);
        }
        assert!(tap.at.is_none() && tap.pcm.is_empty());
    }
}
