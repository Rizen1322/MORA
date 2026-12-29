use crate::{
    catalog,
    library::{Source, Track},
};
use anyhow::{Context, Result, bail};
use mora_audio::{analysis::AnalysisAccumulator, mixer::PreparedCommand, source::CHUNK};
use serde_json::{Value, json};
use std::{
    fs::File,
    io::{BufWriter, Read, Write},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc,
    },
};
use tempfile::NamedTempFile;

pub const RATE: u32 = 44100;

#[derive(Clone)]
pub struct Pcm {
    file: Arc<NamedTempFile>,
    pub frames: usize,
    committed: Option<Arc<AtomicUsize>>,
}
impl Pcm {
    #[cfg(test)]
    pub(crate) fn empty(frames: usize) -> Self {
        Self {
            file: Arc::new(NamedTempFile::new().unwrap()),
            frames,
            committed: None,
        }
    }

    pub fn growing(&self) -> bool {
        self.committed.is_some()
    }

    pub fn buffered_seconds(&self) -> f64 {
        self.committed.as_ref().map_or_else(
            || self.seconds(),
            |n| (n.load(Ordering::Acquire) * CHUNK) as f64 / RATE as f64,
        )
    }

    pub fn chunk(&self, deck: usize, token: &str, chunk: usize) -> PreparedCommand {
        if self
            .committed
            .as_ref()
            .is_some_and(|count| chunk >= count.load(Ordering::Acquire))
        {
            return PreparedCommand::new(
                json!({"cmd":"nack","deck":deck,"token":token,"chunk":chunk}),
            );
        }
        PreparedCommand::new(
            json!({"cmd":"feedFile","deck":deck,"token":token,"path":self.file.path(),
            "format":"f32le","chunk":chunk,"frames":self.frames.saturating_sub(chunk*CHUNK).min(CHUNK)}),
        )
    }
    pub fn seconds(&self) -> f64 {
        self.frames as f64 / RATE as f64
    }

    pub(super) fn analyze(&self, cancelled: &AtomicBool) -> Result<Value> {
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

const PRIME: usize = 4;
struct Writer<'a> {
    sink: BufWriter<&'a File>,
    cancelled: &'a AtomicBool,
    file: Arc<NamedTempFile>,
    tx: &'a mpsc::Sender<Update>,
    bytes: usize,
    committed: Arc<AtomicUsize>,
}
impl Write for Writer<'_> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if self.cancelled.load(Ordering::Relaxed) {
            return Err(std::io::Error::other("cancelled"));
        }
        self.sink.write_all(buf)?;
        self.bytes += buf.len();
        let chunks = self.bytes / (8 * CHUNK);
        let old = self.committed.load(Ordering::Relaxed);
        if chunks > old {
            self.sink.flush()?;
            self.committed.store(chunks, Ordering::Release);
            if old < PRIME && chunks >= PRIME {
                // Use a provisional end until the decoder supplies the sample-exact length.
                let pcm = Pcm {
                    file: self.file.clone(),
                    frames: u32::MAX as usize,
                    committed: Some(self.committed.clone()),
                };
                self.tx
                    .send(Update::Primed(pcm))
                    .map_err(|_| std::io::Error::other("cancelled"))?;
            }
        }
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.sink.flush()
    }
}

pub(super) fn decode(
    input: Box<dyn mora_decode::MediaSource>,
    path: &Path,
    cancelled: &AtomicBool,
    tx: &mpsc::Sender<Update>,
) -> Result<Pcm> {
    let file = Arc::new(NamedTempFile::new()?);
    let writer = Writer {
        sink: BufWriter::with_capacity(CHUNK * 8, file.as_file()),
        cancelled,
        tx,
        bytes: 0,
        committed: Arc::new(AtomicUsize::new(0)),
        file: file.clone(),
    };
    mora_decode::decode(input, path, RATE, 2, "f32le", writer)
        .map_err(|e| anyhow::anyhow!("{e}"))?;
    let len = file.as_file().metadata()?.len() as usize;
    if len == 0 || len % 8 != 0 {
        bail!(
            "{}",
            crate::i18n::tr(
                "Пустой или неполный аудиофайл",
                "Empty or incomplete audio file"
            )
        )
    }
    Ok(Pcm {
        file,
        frames: len / 8,
        committed: None,
    })
}

pub enum Update {
    Alternative(Box<Track>),
    Primed(Pcm),
    Decoded(Pcm),
    Analyzed(Value),
    Failed(String),
}
pub struct Preparation {
    rx: mpsc::Receiver<Update>,
    startup: Option<(catalog::Catalog, std::time::Instant)>,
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
    // Limit time to the first playable PCM, not the duration of a download.
    // Individual HTTP read deadlines do not catch a server trickling bytes.
    pub fn poll(&mut self) -> Option<Update> {
        if self.cancelled.load(Ordering::Relaxed) {
            return None;
        }
        let status = self.rx.try_recv();
        if let Ok(update) = status {
            if !matches!(update, Update::Alternative(_)) {
                self.startup = None;
            }
            return Some(update);
        }
        let (kind, deadline) = self.startup?;
        if matches!(status, Err(mpsc::TryRecvError::Empty)) && std::time::Instant::now() < deadline
        {
            return None;
        }
        self.cancelled.store(true, Ordering::Relaxed);
        self.task.abort();
        Some(Update::Failed(format!(
            "{} · {}",
            kind.name(),
            crate::i18n::tr(
                "Не удалось начать воспроизведение. Проверьте сеть и повторите попытку.",
                "Playback could not start. Check your connection and try again."
            )
        )))
    }

    pub fn start(
        track: &Track,
        analyze: bool,
        accounts: &catalog::Accounts,
        quality: super::sound::Quality,
        uncensored: bool,
        data_dir: Option<PathBuf>,
    ) -> Self {
        let (tx, rx) = mpsc::channel();
        let cancelled = Arc::new(AtomicBool::new(false));
        let flag = cancelled.clone();
        let track = track.clone();
        let source = track.source.clone();
        let cached = track.cached.clone();
        let duration = track.duration;
        let startup = match source {
            Source::Remote(
                kind @ (catalog::Catalog::Music
                | catalog::Catalog::YouTube
                | catalog::Catalog::SoundCloud),
                _,
            ) => Some((
                kind,
                std::time::Instant::now() + std::time::Duration::from_secs(40),
            )),
            _ => None,
        };
        let accounts = accounts.clone();
        let task = tokio::spawn(async move {
            let result = async {
                let (input, path): (Box<dyn mora_decode::MediaSource>, _) = match source {
                    Source::File(path) => (
                        Box::new(File::open(&path).context(crate::i18n::tr(
                            "Не удалось открыть аудиофайл",
                            "Could not open audio file",
                        ))?),
                        path,
                    ),
                    Source::Remote(kind, item) => {
                        if let Some(path) = cached
                            && let Ok(file) = File::open(&path)
                        {
                            (Box::new(file), path)
                        } else {
                            let original = catalog::audio(
                                kind,
                                &item,
                                &accounts,
                                quality,
                                uncensored,
                                duration,
                                data_dir.as_deref(),
                                flag.clone(),
                            );
                            let (data, alternative) = catalog::alternatives::open(
                                &track,
                                &accounts,
                                quality,
                                flag.clone(),
                                Box::pin(original),
                            )
                            .await?;
                            if let Some(replacement) = alternative {
                                let _ = tx.send(Update::Alternative(Box::new(replacement)));
                            }
                            (Box::new(data), Default::default())
                        }
                    }
                    Source::Spotify(_) => bail!(
                        "{}",
                        crate::i18n::tr(
                            "Spotify использует отдельный плеер",
                            "Spotify uses a separate player"
                        )
                    ),
                };
                let stop = flag.clone();
                let output = tx.clone();
                let pcm = tokio::task::spawn_blocking(move || decode(input, &path, &stop, &output))
                    .await??;
                if tx.send(Update::Decoded(pcm.clone())).is_ok() && analyze {
                    // Analysis must never hold up playback or starve an active decoder.
                    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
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
            startup,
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
        committed: None,
    }
}

#[cfg(test)]
pub fn silence(seconds: u32) -> Vec<u8> {
    let mut wav = b"RIFF".to_vec();
    let bytes = RATE * seconds * 2;
    wav.extend((36 + bytes).to_le_bytes());
    wav.extend(b"WAVEfmt \x10\0\0\0\x01\0\x01\0");
    wav.extend(RATE.to_le_bytes());
    wav.extend((RATE * 2).to_le_bytes());
    wav.extend(b"\x02\0\x10\0data");
    wav.extend(bytes.to_le_bytes());
    wav.resize(44 + bytes as usize, 0);

    wav
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cached_provider_track_decodes_without_an_account() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("offline.wav");
    std::fs::write(&path, silence(2)).unwrap();
    let mut t = Track::new(
        "cached".into(),
        Source::Remote(catalog::Catalog::Yandex, "55".into()),
        "Cached".into(),
    );
    t.cached = Some(path);
    let job = Preparation::start(
        &t,
        false,
        &Default::default(),
        Default::default(),
        false,
        None,
    );
    loop {
        match job
            .rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .unwrap()
        {
            Update::Decoded(pcm) => {
                assert_eq!(pcm.frames, RATE as usize * 2);
                break;
            }
            Update::Primed(_) => {}
            Update::Failed(e) => panic!("{e}"),
            Update::Analyzed(_) => panic!("unexpected analysis"),
            Update::Alternative(_) => panic!("cached track must play directly"),
        }
    }
}

#[tokio::test]
async fn resumed_stream_starts_when_the_saved_position_is_buffered() {
    use super::{Session, sound::Sound};
    let store = crate::store::Store::open(None).unwrap();
    let mut queue = [Track::new(
        "x".into(),
        Source::File("fixture.wav".into()),
        "test".into(),
    )];
    let sound = Sound::read(&Value::Null);
    let mut session = Session::new(0, &queue, &store, 0., &Value::Null, &sound, false);
    let (tx, rx) = mpsc::channel();
    session.decks[0].as_mut().unwrap().job.rx = rx;
    let committed = Arc::new(AtomicUsize::new(PRIME));
    let mut pcm = Pcm::empty(u32::MAX as usize);
    pcm.committed = Some(committed.clone());
    tx.send(Update::Primed(pcm)).ok().unwrap();
    session
        .tick(&mut queue, &store, false, 8., Default::default(), false)
        .unwrap();
    assert!(session.loading(), "resume point is not decoded yet");
    committed.store(16, Ordering::Release);
    session
        .tick(&mut queue, &store, false, 8., Default::default(), false)
        .unwrap();
    assert!(!session.loading(), "don't wait for the full file");
    assert!(
        session.decks[0]
            .as_ref()
            .unwrap()
            .pcm
            .as_ref()
            .unwrap()
            .growing()
    );
}

#[tokio::test]
async fn duration_only_transitions_keep_the_normalization_of_both_decks() {
    use super::{Deck, Session, mix_settings, sound::Sound};
    let store = crate::store::Store::open(None).unwrap();
    let queue =
        ["a", "b"].map(|id| Track::new(id.into(), Source::File("fixture.wav".into()), id.into()));
    let sound = Sound::read(&Value::Null);
    for (streaming, crossfade, method) in [
        (false, false, "gapless"),
        (false, true, "crossfade"),
        (true, true, "fallback_crossfade"),
    ] {
        let settings = mix_settings(&json!({
            "enabled": streaming, "crossfadeEnabled": crossfade, "loudnessTarget": -16
        }));
        let mut session = Session::new(0, &queue, &store, 0., &settings, &sound, false);
        session.decks[1] = Some(Deck::new(
            1,
            &queue[1],
            None,
            &store,
            sound.quality,
            false,
            false,
        ));
        for (slot, lufs) in [-8, -12].into_iter().enumerate() {
            let deck = session.decks[slot].as_mut().unwrap();
            deck.analysis = Arc::new(json!({"loudness":{"integratedLufs":lufs,"truePeakDb":-1}}));
            let mut pcm = Pcm::empty(60 * RATE as usize);
            if streaming && slot == 1 {
                pcm.committed = Some(Arc::new(AtomicUsize::new(12 * RATE as usize / CHUNK)));
            }
            deck.pcm = Some(pcm);
        }
        session.schedule(&queue, 52., &store).unwrap();
        let plan = session.next_plan().unwrap();
        assert_eq!(plan["method"], method);
        assert_eq!(plan["gainA"].as_f64(), Some(-8.), "{method}");
        assert_eq!(plan["gainB"].as_f64(), Some(-4.), "{method}");
        let mut disabled = settings;
        disabled["loudnessTarget"] = Value::Null;
        session.configure(&disabled);
        session.schedule(&queue, 52., &store).unwrap();
        let plan = session.next_plan().unwrap();
        assert_eq!(plan["gainA"].as_f64(), Some(0.), "{method}");
        assert_eq!(plan["gainB"].as_f64(), Some(0.), "{method}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn decoder_publishes_audio_while_server_holds_back_the_tail() {
    use std::time::Duration;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (release, gate) = tokio::sync::oneshot::channel();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let _ = socket.read(&mut [0u8; 1024]).await.unwrap();
        let bytes = silence(32);
        let half = bytes.len() / 2;
        socket.write_all(format!("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: audio/wav\r\nContent-Length: {}\r\n\r\n",bytes.len()).as_bytes()).await.unwrap();
        socket.write_all(&bytes[..half]).await.unwrap();
        if gate.await.is_ok() {
            socket.write_all(&bytes[half..]).await.unwrap();
        }
    });
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let response = client
        .get(format!("http://{addr}/test.wav"))
        .send()
        .await
        .unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let input = catalog::Media::new(response, stop.clone())
        .unwrap()
        .prime()
        .await
        .unwrap();
    let (tx, rx) = mpsc::channel();
    let job = tokio::task::spawn_blocking(move || {
        decode(Box::new(input), Path::new("test.wav"), &stop, &tx)
    });
    let Ok(Update::Primed(source)) = rx.recv_timeout(Duration::from_secs(5)) else {
        panic!("no playable frames until complete download");
    };
    assert!(source.growing());
    assert!(source.file.as_file().metadata().unwrap().len() >= (PRIME * CHUNK * 8) as u64);
    assert!(!job.is_finished());
    // Keep the response incomplete while exercising the same two-deck path
    // used for a slow preload. No request for the withheld frames can succeed.
    tokio::time::timeout(Duration::from_secs(5), async {
        while source.buffered_seconds() < 10. {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    use crate::library::{Source, Track};
    let a = test_pcm(9., 0.17);
    let from = Track::new("one".into(), Source::File("test.wav".into()), "A".into());
    let to = Track::new(
        "two".into(),
        Source::Remote(catalog::Catalog::Music, "abcdefghijk".into()),
        "B".into(),
    );
    let settings = super::mix_settings(&Value::Null);
    let select = |pos, requested| {
        super::selection::buffered([&from, &to], [&a, &source], &settings, pos, requested)
    };
    assert!(select(0., false).is_none());
    let plan = select(4., false).unwrap().unwrap();
    assert_eq!(plan["method"], "fallback_crossfade");
    let skip = select(4., true).unwrap().unwrap();
    assert_eq!(skip["method"], "skip_fade");
    assert_eq!(skip["bEntry"].as_f64(), Some(0.));
    let metrics = super::engine::measure(
        &plan,
        &a,
        &source,
        std::time::Instant::now() + Duration::from_secs(30),
    )
    .unwrap();
    assert_eq!(metrics["underruns"], 0, "{metrics}");
    assert!(!job.is_finished());
    release.send(()).unwrap();
    let complete = job.await.unwrap().unwrap();
    assert!(!complete.growing());
    assert_eq!(complete.frames, RATE as usize * 32);
    assert!(Arc::ptr_eq(&complete.file, &source.file));
    server.await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn segmented_source_preserves_frame_count_across_unaligned_boundaries() {
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let wav = silence(3);
        for bytes in [&wav[..17], &wav[17..95125], &wav[95125..]] {
            let (mut socket, _) = listener.accept().await.unwrap();
            assert!(socket.read(&mut [0u8; 1024]).await.unwrap() > 0);
            socket
                .write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n",
                        bytes.len()
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
            socket.write_all(bytes).await.unwrap();
        }
    });
    let c = reqwest::Client::builder().no_proxy().build().unwrap();
    let part = || c.get(format!("http://{addr}/part")).send();
    let first = part().await.unwrap();
    let (send, remaining) = tokio::sync::mpsc::channel(2);
    for _ in 0..2 {
        send.send(Ok(part().await.unwrap())).await.unwrap();
    }
    drop(send);
    let flag = Arc::new(AtomicBool::new(false));
    let source = catalog::Media::segmented(Vec::new(), first, remaining, flag.clone())
        .unwrap()
        .prime()
        .await
        .unwrap();
    let (tx, _rx) = mpsc::channel();
    let pcm =
        tokio::task::spawn_blocking(move || decode(Box::new(source), Path::new(""), &flag, &tx))
            .await
            .unwrap()
            .unwrap();
    assert_eq!(pcm.frames, 3 * RATE as usize);
    server.await.unwrap();
}

#[tokio::test]
async fn stalled_public_streams_fail_once_and_cancel_the_worker() {
    for kind in [
        catalog::Catalog::Music,
        catalog::Catalog::YouTube,
        catalog::Catalog::SoundCloud,
    ] {
        let (tx, rx) = mpsc::channel();
        let mut job = Preparation {
            task: tokio::spawn(std::future::pending()),
            rx,
            cancelled: Arc::new(AtomicBool::new(false)),
            startup: Some((kind, std::time::Instant::now())),
        };
        // Resolving a replacement URL alone must not cancel the PCM deadline.
        let replacement = catalog::Catalog::SoundCloud
            .track("123", "Fixture")
            .unwrap();
        tx.send(Update::Alternative(Box::new(replacement)))
            .ok()
            .unwrap();
        assert!(matches!(job.poll(), Some(Update::Alternative(_))));
        let Some(Update::Failed(message)) = job.poll() else {
            panic!("no startup timeout")
        };
        assert!(message.contains(kind.name()));
        assert!(job.cancelled.load(Ordering::Relaxed));
        assert!(job.poll().is_none());
    }
}

#[tokio::test]
async fn already_buffered_pcm_wins_over_the_startup_deadline() {
    let (tx, rx) = mpsc::channel();
    let mut job = Preparation {
        task: tokio::spawn(std::future::pending()),
        rx,
        cancelled: Arc::new(AtomicBool::new(false)),
        startup: Some((catalog::Catalog::Music, std::time::Instant::now())),
    };
    tx.send(Update::Primed(Pcm::empty(10))).ok().unwrap();
    assert!(matches!(job.poll(), Some(Update::Primed(_))));
    assert!(job.poll().is_none());
    assert!(!job.cancelled.load(Ordering::Relaxed));
}

#[tokio::test]
async fn manual_download_survives_restart_without_a_provider_and_ignores_duplicates() {
    use crate::{Mora, store::Store};
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let ctx = eframe::egui::Context::default();
    let mut app = Mora::from_store(Store::open(Some(dir.into())).unwrap(), String::new(), []);
    let mut t = catalog::Catalog::Music.track("abcdefghijk", "Offline").unwrap();
    let cache = dir.join("old-cache.wav");
    std::fs::write(&cache, silence(1)).unwrap();
    t.cached = Some(cache.clone());
    app.player.start(vec![t.clone()], 0);
    app.download_track(t.clone());
    app.download_track(t);
    assert_eq!(app.player.downloads.len(), 1);
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while !app.player.downloads.is_empty() {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            app.poll_downloads(&ctx);
        }
    }).await.unwrap();
    assert!(app.player.error.is_empty(), "{}", app.player.error);
    assert!(app.player.current().unwrap().downloaded);
    drop(app);
    let restored = Store::open(Some(dir.into())).unwrap().tracks().unwrap();
    assert_eq!(restored.len(), 1);
    assert!(restored[0].downloaded);
    let saved = restored[0].local_path().unwrap();
    assert_ne!(saved, cache);
    assert_eq!(std::fs::read(saved).unwrap(), silence(1));
}
