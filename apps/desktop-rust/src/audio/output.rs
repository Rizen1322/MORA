//! Output selection shared by the mixer and the Spotify sink.
//! Device enumeration and stream setup never run in the UI or CPAL callback.
use rodio::{
    OutputStream, OutputStreamBuilder, cpal,
    cpal::traits::{DeviceTrait, HostTrait},
};
use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU32, Ordering},
        mpsc::{self, Receiver, Sender},
    },
    time::Duration,
};

// CPAL 0.16 caches a single WASAPI enumerator. If its creating thread exits,
// COM tears down the apartment and the next output can crash in MMDeviceAPI.
#[cfg(windows)]
pub(crate) fn prepare_wasapi() {
    static INIT: std::sync::Once = std::sync::Once::new();
    INIT.call_once(|| {
        let (ready, wait) = mpsc::sync_channel(0);
        std::thread::spawn(move || {
            let _ = cpal::default_host().devices();
            if ready.send(()).is_ok() {
                loop {
                    std::thread::park();
                }
            }
        });
        wait.recv().expect("WASAPI enumerator initialization failed");
    });
}

// CPAL 0.16 exposes names but not portable device IDs. Keep repeated names
// selectable and use the exact same enumeration when resolving saved outputs.
fn endpoints() -> Vec<(String, cpal::Device)> {
    #[cfg(windows)]
    prepare_wasapi();
    let mut counts = HashMap::<String, usize>::new();
    cpal::default_host()
        .output_devices()
        .into_iter()
        .flatten()
        .filter_map(|d| {
            let mut name = d.name().ok()?;
            if name.trim().is_empty() {
                return None;
            }
            let count = counts.entry(name.clone()).or_default();
            *count += 1;
            if *count > 1 {
                name = format!("{name} ({count})");
            }
            Some((name, d))
        })
        .collect()
}

pub(crate) fn devices() -> Vec<String> {
    endpoints().into_iter().map(|(name, _)| name).collect()
}

pub(super) struct Selector {
    tx: Sender<String>,
    rate: Arc<AtomicU32>,
    fallback: Arc<AtomicBool>,
}

pub(super) struct Route {
    rx: Receiver<String>,
    rate: Arc<AtomicU32>,
    target: String,
    fallback: Arc<AtomicBool>,
}

pub(super) fn channel(target: &str) -> (Selector, Route) {
    let (tx, rx) = mpsc::channel();
    let fallback = Arc::new(AtomicBool::new(false));
    let rate = Arc::new(AtomicU32::new(0));
    (
        Selector {
            tx,
            rate: rate.clone(),
            fallback: fallback.clone(),
        },
        Route {
            rx,
            rate,
            target: target.into(),
            fallback,
        },
    )
}

impl Selector {
    pub fn select(&self, name: &str) {
        let _ = self.tx.send(name.to_owned());
    }

    pub fn fallback(&self) -> bool {
        self.fallback.load(Ordering::Relaxed)
    }
    pub fn sample_rate(&self) -> Option<u32> {
        Some(self.rate.load(Ordering::Relaxed)).filter(|rate| *rate != 0)
    }
}

impl Route {
    pub fn changed(&mut self) -> bool {
        if let Some(target) = self.rx.try_iter().last()
            && self.target != target
        {
            self.target = target;
            return true;
        }
        false
    }

    // With no available device, stop advancing the timeline until a selection,
    // a hot-plug retry, or closure of the session wakes the rendering worker.
    pub fn wait(&mut self) -> Result<(), String> {
        match self.rx.recv_timeout(Duration::from_secs(2)) {
            Ok(target) => self.target = target,
            Err(mpsc::RecvTimeoutError::Disconnected) => return Err("player closed".into()),
            Err(mpsc::RecvTimeoutError::Timeout) => (),
        }
        Ok(())
    }

    fn connect<T>(&mut self, open: impl Fn(&str) -> Result<T, String>) -> Result<T, String> {
        self.changed();
        let result = open(&self.target);
        self.fallback.store(result.is_err(), Ordering::Relaxed);
        if result.is_err() && !self.target.is_empty() {
            return open("");
        }
        result
    }

    pub fn open(&mut self) -> Result<(OutputStream, Arc<AtomicBool>), String> {
        #[cfg(windows)]
        prepare_wasapi();
        self.reset_rate();
        let result = self.connect(|name| {
            let disconnected = Arc::new(AtomicBool::new(false));
            let start = |device: cpal::Device| {
                let lost = disconnected.clone();
                OutputStreamBuilder::from_device(device)
                    .and_then(|b| {
                        b.with_buffer_size(cpal::BufferSize::Fixed(1024))
                            .with_error_callback(move |e| {
                                if matches!(
                                    e,
                                    cpal::StreamError::DeviceNotAvailable
                                        | cpal::StreamError::BackendSpecific { .. }
                                ) {
                                    lost.store(true, Ordering::Relaxed);
                                }
                            })
                            .open_stream_or_fallback()
                    })
                    .ok()
            };
            let stream = if name.is_empty() {
                cpal::default_host()
                    .default_output_device()
                    .and_then(start)
                    .or_else(|| endpoints().into_iter().find_map(|(_, d)| start(d)))
            } else {
                endpoints()
                    .into_iter()
                    .find(|(label, _)| label == name)
                    .and_then(|(_, d)| start(d))
            };
            stream
                .map(|stream| (stream, disconnected))
                .ok_or_else(|| crate::i18n::tr("Нет доступного устройства вывода", "No output device available").into())
        })?;
        self.rate
            .store(result.0.config().sample_rate(), Ordering::Relaxed);
        Ok(result)
    }
    pub fn reset_rate(&self) {
        self.rate.store(0, Ordering::Relaxed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn wasapi_enumerator_outlives_the_first_output_worker() {
        for _ in 0..3 {
            std::thread::spawn(devices).join().unwrap();
        }
    }

    #[test]
    fn unavailable_request_falls_back_and_new_selection_wakes_the_worker() {
        let (control, mut route) = channel("Disconnected");
        assert!(control.sample_rate().is_none());
        route.rate.store(48_000, Ordering::Relaxed);
        assert_eq!(control.sample_rate(), Some(48_000));
        route.reset_rate();
        assert!(control.sample_rate().is_none());
        let open = |s: &str| {
            if s == "Disconnected" {
                Err("missing".to_owned())
            } else {
                Ok(s.to_owned())
            }
        };
        assert_eq!(route.connect(open).unwrap(), "");
        assert!(control.fallback());
        control.select("USB");
        route.wait().unwrap();
        assert_eq!(route.connect(open).unwrap(), "USB");
        assert!(!control.fallback());
        control.select("USB");
        assert!(!route.changed());
        control.select("");
        control.select("Headphones");
        assert!(route.changed());
        assert_eq!(route.connect(open).unwrap(), "Headphones");
        drop(control);
        assert!(route.wait().is_err());
    }
}
