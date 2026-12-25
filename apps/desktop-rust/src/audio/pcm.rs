use crate::{
    catalog,
    library::{Source, Track},
};
use anyhow::{Result, bail};
use mora_audio::{analysis::AnalysisAccumulator, mixer::PreparedCommand, source::CHUNK};
use serde_json::{Value, json};
use std::{
    fs::File,
    io::{BufWriter, Read, Write},
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
};
use tempfile::NamedTempFile;

pub const RATE: u32 = 44100;

#[derive(Clone)]
pub struct Pcm {
    file: Arc<NamedTempFile>,
    pub frames: usize,
}
impl Pcm {
    pub fn chunk(&self, deck: usize, token: &str, chunk: usize) -> PreparedCommand {
        PreparedCommand::new(
            json!({"cmd":"feedFile","deck":deck,"token":token,"path":self.file.path(),
            "format":"f32le","chunk":chunk,"frames":self.frames.saturating_sub(chunk*CHUNK).min(CHUNK)}),
        )
    }
    pub fn seconds(&self) -> f64 {
        self.frames as f64 / RATE as f64
    }

    fn analyze(&self, cancelled: &AtomicBool) -> Result<Value> {
        let mut reader = self.file.reopen()?;
        let mut analyzer = Analyzer::new(self.seconds(), cancelled);
        let mut buf = vec![0u8; CHUNK * 8];
        for offset in (0..self.frames).step_by(CHUNK) {
            let len = CHUNK.min(self.frames - offset) * 8;
            reader.read_exact(&mut buf[..len])?;
            analyzer.write_all(&buf[..len])?;
        }
        analyzer.finish()
    }
}

pub(super) struct Analyzer<'a> {
    acc: AnalysisAccumulator,
    cancelled: &'a AtomicBool,
    l: Vec<f32>,
    r: Vec<f32>,
}
impl<'a> Analyzer<'a> {
    pub fn new(duration: f64, cancelled: &'a AtomicBool) -> Self {
        Self {
            acc: AnalysisAccumulator::new(duration),
            cancelled,
            l: vec![],
            r: vec![],
        }
    }
    pub fn finish(self) -> Result<Value> {
        self.acc
            .finish_cancellable(&|| self.cancelled.load(Ordering::Relaxed))
            .map_err(anyhow::Error::msg)
    }
}
impl Write for Analyzer<'_> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if self.cancelled.load(Ordering::Relaxed) {
            return Err(std::io::Error::other("cancelled"));
        }
        self.l.clear();
        self.r.clear();
        for pair in buf.as_chunks::<8>().0 {
            self.l
                .push(f32::from_le_bytes(pair[..4].try_into().unwrap()));
            self.r
                .push(f32::from_le_bytes(pair[4..].try_into().unwrap()));
        }
        self.acc
            .push(&self.l, &self.r)
            .map_err(std::io::Error::other)?;
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

struct Writer<'a> {
    sink: BufWriter<&'a File>,
    cancelled: &'a AtomicBool,
}
impl Write for Writer<'_> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if self.cancelled.load(Ordering::Relaxed) {
            return Err(std::io::Error::other("cancelled"));
        }
        self.sink.write(buf)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.sink.flush()
    }
}

fn decode(
    input: Box<dyn mora_decode::MediaSource>,
    path: &Path,
    cancelled: &AtomicBool,
) -> Result<Pcm> {
    let file = NamedTempFile::new()?;
    let writer = Writer {
        sink: BufWriter::with_capacity(CHUNK * 8, file.as_file()),
        cancelled,
    };
    mora_decode::decode(input, path, RATE, 2, "f32le", writer)
        .map_err(|e| anyhow::anyhow!("{e}"))?;
    let len = file.as_file().metadata()?.len() as usize;
    if len == 0 || len % 8 != 0 {
        bail!("Пустой или неполный аудиофайл")
    }
    Ok(Pcm {
        file: Arc::new(file),
        frames: len / 8,
    })
}

pub enum Update {
    Decoded(Pcm),
    Analyzed(Value),
    Failed(String),
}
pub struct Preparation {
    pub rx: mpsc::Receiver<Update>,
    cancelled: Arc<AtomicBool>,
    task: tokio::task::JoinHandle<()>,
}
impl Drop for Preparation {
    fn drop(&mut self) {
        self.cancelled.store(true, Ordering::Relaxed);
        self.task.abort();
    }
}

impl Preparation {
    pub fn start(track: &Track, analyze: bool, accounts: &catalog::Accounts) -> Self {
        let (tx, rx) = mpsc::channel();
        let cancelled = Arc::new(AtomicBool::new(false));
        let flag = cancelled.clone();
        let source = track.source.clone();
        let accounts = accounts.clone();
        let task = tokio::spawn(async move {
            let result = async {
                let (input, path): (Box<dyn mora_decode::MediaSource>, _) = match source {
                    Source::File(path) => (Box::new(File::open(&path)?), path),
                    Source::Remote(kind, item) => {
                        let data = catalog::audio(kind, &item, &accounts).await?;
                        (Box::new(data), Default::default())
                    }
                    Source::Spotify(_) => bail!("Spotify использует отдельный плеер"),
                };
                let stop = flag.clone();
                let pcm =
                    tokio::task::spawn_blocking(move || decode(input, &path, &stop)).await??;
                if tx.send(Update::Decoded(pcm.clone())).is_ok() && analyze {
                    // Analysis must never hold up playback or starve an active decoder.
                    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
                    let permit = SLOTS.acquire().await?;
                    let analysis = tokio::task::spawn_blocking(move || {
                        let _permit = permit;
                        pcm.analyze(&flag)
                    })
                    .await;
                    if let Ok(Ok(value)) = analysis {
                        let _ = tx.send(Update::Analyzed(value));
                    }
                }
                Ok::<_, anyhow::Error>(())
            }
            .await;
            if let Err(e) = result {
                let _ = tx.send(Update::Failed(e.to_string()));
            }
        });
        Self {
            rx,
            cancelled,
            task,
        }
    }
}

#[cfg(test)]
pub fn test_pcm(seconds: f64, volume: f32) -> Pcm {
    let frames = (seconds * RATE as f64) as usize;
    let mut file = NamedTempFile::new().unwrap();
    let mut data = Vec::with_capacity(frames * 8);
    for i in 0..frames {
        let sample = (i as f32 * std::f32::consts::TAU * 330. / RATE as f32).sin() * volume;
        data.extend_from_slice(&sample.to_le_bytes());
        data.extend_from_slice(&sample.to_le_bytes());
    }
    file.write_all(&data).unwrap();
    Pcm {
        file: Arc::new(file),
        frames,
    }
}
