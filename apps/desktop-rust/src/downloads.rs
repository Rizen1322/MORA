//! Explicit offline copies are separate from playback buffers and the legacy cache.
use crate::{
    Mora, catalog,
    library::{Recording, Source, Track},
};
use anyhow::{Context, Result};
use sha2::{Digest, Sha256};
use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, atomic::AtomicBool},
    time::Duration,
};
use tokio::sync::oneshot;

fn path(dir: &Path, source: &Source) -> Option<PathBuf> {
    let Recording::Remote(kind, id) = source.recording() else {
        return None;
    };
    let hash = Sha256::digest(format!("{kind:?}:{id}"));
    Some(dir.join("downloads").join(format!("{hash:x}.audio")))
}

pub(crate) fn restore(dir: &Path, tracks: &mut [Track]) {
    let Ok(files) = fs::read_dir(dir.join("downloads")) else {
        return;
    };
    let paths: std::collections::HashSet<_> = files
        .flatten()
        .filter(|f| f.metadata().is_ok_and(|m| m.is_file() && m.len() > 0))
        .map(|f| f.path())
        .collect();
    for track in tracks {
        if let Some(file) = path(dir, &track.source).filter(|p| paths.contains(p)) {
            track.cached = Some(file);
            track.downloaded = true;
        }
    }
}

fn save(mut input: impl io::Read, dest: &Path) -> Result<()> {
    let dir = dest.parent().unwrap();
    fs::create_dir_all(dir)?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
    io::copy(&mut input, &mut tmp)?;
    // Reject partial transfers and error pages before publishing the local copy.
    mora_decode::decode(Box::new(tmp.reopen()?), dest, 44100, 2, "f32le", io::sink()).map_err(
        |_| {
            anyhow::anyhow!(crate::i18n::tr(
                "Не удалось прочитать аудио",
                "Could not read audio"
            ))
        },
    )?;
    tmp.persist(dest)?;
    Ok(())
}

pub(crate) struct Job {
    pub track: Track,
    result: oneshot::Receiver<Result<PathBuf>>,
}

impl Mora {
    pub(crate) fn download_track(&mut self, track: Track) {
        let Source::Remote(kind, ref id) = track.source else {
            return;
        };
        if !track.available || track.downloaded || self.player.downloading(&track) {
            return;
        }
        let Some(dest) = self
            .store
            .dir
            .as_deref()
            .and_then(|dir| path(dir, &track.source))
        else {
            self.player.error =
                crate::i18n::tr("Папка загрузок недоступна", "Download folder unavailable").into();
            return;
        };
        let accounts = self.store.accounts.clone();
        let quality = self.player.sound.quality;
        let cached = track.cached.clone();
        let id = id.clone();
        let (tx, result) = oneshot::channel();
        self.player.downloads.push(Job { track, result });
        tokio::spawn(async move {
            static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
            let result = async {
                let _permit = SLOTS.acquire().await?;
                let input: Box<dyn io::Read + Send> = if let Some(file) =
                    cached.and_then(|p| fs::File::open(p).ok())
                {
                    Box::new(file)
                } else {
                    let stop = Arc::new(AtomicBool::new(false));
                    let stream = catalog::audio(kind, &id, &accounts, quality, false, 0., None, stop);
                    Box::new(
                        tokio::time::timeout(Duration::from_secs(45), stream)
                            .await
                            .context(crate::i18n::tr(
                                "Источник не ответил вовремя",
                                "Source timed out",
                            ))??,
                    )
                };
                tokio::task::spawn_blocking(move || {
                    save(input, &dest)?;
                    Ok(dest)
                })
                .await?
            }
            .await;
            let _ = tx.send(result);
        });
    }

    pub(crate) fn poll_downloads(&mut self, ctx: &eframe::egui::Context) {
        use tokio::sync::oneshot::error::TryRecvError;
        for i in (0..self.player.downloads.len()).rev() {
            let result = match self.player.downloads[i].result.try_recv() {
                Ok(result) => result,
                Err(TryRecvError::Empty) => continue,
                Err(TryRecvError::Closed) => Err(anyhow::anyhow!(crate::i18n::tr(
                    "Загрузка прервана",
                    "Download interrupted"
                ))),
            };
            let track = self.player.downloads.swap_remove(i).track;
            let dest = match result {
                Ok(dest) => dest,
                Err(error) => {
                    self.player.error = format!("«{}» · {error}", track.title);
                    continue;
                }
            };
            if !self.remember_track(&track, true) {
                continue;
            }
            for item in self
                .tracks
                .iter_mut()
                .chain(&mut self.results)
                .chain(&mut self.player.queue)
            {
                if item.source.same_recording(&track.source) {
                    item.cached = Some(dest.clone());
                    item.downloaded = true;
                }
            }
            self.refresh_downloads();
        }
        if !self.player.downloads.is_empty() {
            ctx.request_repaint_after(Duration::from_millis(200));
        }
    }
}

#[test]
fn broken_input_never_replaces_a_saved_download() {
    let dir = tempfile::tempdir().unwrap();
    let dest = dir.path().join("saved.audio");
    fs::write(&dest, b"saved").unwrap();
    assert!(save(&b"not an audio stream"[..], &dest).is_err());
    assert_eq!(fs::read(&dest).unwrap(), b"saved");
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
}
