//! Analyse imported files serially without storing decoded audio. A deck
//! always takes priority if playback reaches the same file first.
use super::pcm::{Analyzer, RATE};
use crate::{library::Track, store::Store, wave::Features};
use anyhow::Result;
use serde_json::Value;
use std::{
    collections::{HashSet, VecDeque},
    fs::File,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
};

struct Job {
    hash: String,
    manual: bool,
    cancelled: Arc<AtomicBool>,
    rx: mpsc::Receiver<Value>,
}
impl Drop for Job {
    fn drop(&mut self) {
        self.cancelled.store(true, Ordering::Relaxed);
    }
}
#[derive(Default)]
pub struct Scan {
    pub power: super::power::Power,
    pending: VecDeque<String>,
    requested: HashSet<String>,
    active: Option<Job>,
}
impl Scan {
    pub fn eligible(t: &Track) -> bool {
        t.available && t.local_path().is_some() && t.source.mixable() && !t.hash.is_empty()
    }

    // An explicit library scan runs now without changing the saved idle policy.
    // The existing analysis stays usable until its replacement is complete.
    pub fn request(&mut self, tracks: &[Track], all: bool) {
        let mut pending: HashSet<_> = self.pending.iter().cloned().collect();
        for t in tracks
            .iter()
            .filter(|t| Self::eligible(t) && (all || t.features.is_none()))
        {
            if self.active.as_ref().is_some_and(|job| job.hash == t.hash) {
                continue;
            }
            if pending.insert(t.hash.clone()) {
                self.pending.push_back(t.hash.clone());
            }
            self.requested.insert(t.hash.clone());
        }
    }

    pub fn enqueue(&mut self, t: &Track) {
        if Self::eligible(t) && t.features.is_none() {
            self.pending.push_back(t.hash.clone());
        }
    }
    pub fn remaining(&self) -> usize {
        self.pending.len() + usize::from(self.active.is_some())
    }

    pub fn waiting(&self, missing: usize) -> usize {
        // Playback may already have analysed some of the idle jobs.
        self.pending.len().min(
            missing
                .saturating_sub(usize::from(self.busy()))
                .max(self.requested.len()),
        )
    }

    pub fn busy(&self) -> bool {
        self.active.is_some()
    }

    pub fn tick(
        &mut self,
        tracks: &mut [Track],
        decks: &[Track],
        store: &Store,
        allow_new: bool,
    ) -> Result<()> {
        let reserved = |hash: &str| decks.iter().any(|t| t.hash == hash);
        if let Some(job) = &self.active {
            if reserved(&job.hash) {
                self.pending.push_back(job.hash.clone());
                if job.manual {
                    self.requested.insert(job.hash.clone());
                }
            } else {
                match job.rx.try_recv() {
                    Ok(value) => {
                        let hash = job.hash.clone();
                        self.active = None;
                        store.remember_analysis(&hash, &value)?;
                        for t in tracks.iter_mut().filter(|t| t.hash == hash) {
                            t.features = Features::from_analysis(&value);
                            if let Some(d) = value["duration"].as_f64() {
                                t.duration = d as f32;
                            }
                        }
                    }
                    Err(mpsc::TryRecvError::Empty) => return Ok(()),
                    Err(mpsc::TryRecvError::Disconnected) => {}
                }
            }
            self.active = None;
        }
        if !allow_new && self.requested.is_empty() {
            return Ok(());
        }
        for _ in 0..self.pending.len() {
            let hash = self.pending.pop_front().unwrap();
            if reserved(&hash) || !allow_new && !self.requested.contains(&hash) {
                self.pending.push_back(hash);
                continue;
            }
            let manual = self.requested.remove(&hash);
            let Some(t) = tracks
                .iter()
                .find(|t| t.hash == hash && (manual || t.features.is_none()))
            else {
                continue;
            };
            let Some(path) = t.local_path().map(ToOwned::to_owned) else {
                continue;
            };
            let (tx, rx) = mpsc::channel();
            let cancelled = Arc::new(AtomicBool::new(false));
            let stop = cancelled.clone();
            let duration = t.duration;
            tokio::task::spawn_blocking(move || {
                let Ok(input) = File::open(&path) else { return };
                let mut analyzer = Analyzer::new(duration as f64, &stop);
                if mora_decode::decode(Box::new(input), &path, RATE, 2, "f32le", &mut analyzer)
                    .is_ok()
                    && let Ok(value) = analyzer.finish()
                {
                    let _ = tx.send(value);
                }
            });
            self.active = Some(Job {
                hash,
                manual,
                cancelled,
                rx,
            });
            break;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn background_scan_yields_to_playback_and_reuses_persisted_analysis() {
        // A two-second mono WAV containing digital silence.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("silence.wav");
        let wav = super::super::pcm::silence(2);
        std::fs::write(&path, wav).unwrap();
        let store = Store::open(Some(dir.path().into())).unwrap();
        let mut tracks = vec![crate::library::file(path, None, None).unwrap()];
        store.remember(&tracks[0]).unwrap();
        let mut scan = Scan::default();
        scan.enqueue(&tracks[0]);
        let playing = tracks.clone();
        scan.tick(&mut tracks, &[], &store, false).unwrap();
        assert_eq!(scan.remaining(), 1);
        assert!(!scan.busy());
        scan.tick(&mut tracks, &playing, &store, true).unwrap();
        assert!(scan.active.is_none());
        scan.tick(&mut tracks, &[], &store, true).unwrap();
        assert!(scan.busy());
        tokio::time::timeout(std::time::Duration::from_secs(8), async {
            while scan.remaining() > 0 {
                // Power changed while running. The active job still finishes.
                scan.tick(&mut tracks, &[], &store, false).unwrap();
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        assert!(store.analysis(&tracks[0].hash).unwrap().is_some());
        let reload = store.tracks().unwrap();
        assert!(reload[0].features.is_some());
        scan.enqueue(&reload[0]);
        assert_eq!(scan.remaining(), 0);
        scan.request(&reload, false);
        assert_eq!(scan.remaining(), 0);
        scan.request(&reload, true);
        scan.request(&reload, true);
        assert_eq!(scan.remaining(), 1);
        scan.tick(&mut tracks, &[], &store, false).unwrap();
        assert!(scan.busy());
        scan.tick(&mut tracks, &playing, &store, false).unwrap();
        assert!(!scan.busy());
        scan.tick(&mut tracks, &[], &store, false).unwrap();
        assert!(scan.busy());
        assert!(tracks[0].features.is_some());
    }
}
