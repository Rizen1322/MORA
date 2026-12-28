use super::*;
use std::io::{self, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

const RATE: u32 = 44100;
const FRAME: usize = 8; // two little-endian f32 channels
const LIMIT: usize = RATE as usize * FRAME * CLIP as usize;

struct Clip<'a> {
    skip: usize,
    data: Vec<u8>,
    cancel: &'a AtomicBool,
}
impl Write for Clip<'_> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if self.cancel.load(Ordering::Relaxed) || self.data.len() == LIMIT {
            return Err(io::Error::other(crate::i18n::tr("Фрагмент завершён", "Preview ended")));
        }
        let drop = self.skip.min(bytes.len());
        self.skip -= drop;
        let take = (LIMIT - self.data.len()).min(bytes.len() - drop);
        self.data.extend_from_slice(&bytes[drop..drop + take]);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn play(path: &Path, start: f32, volume: f32, cancel: &AtomicBool) -> Result<(), String> {
    let source = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut clip = Clip {
        skip: (start * RATE as f32).round() as usize * FRAME,
        data: Vec::new(),
        cancel,
    };
    let result = mora_decode::decode(Box::new(source), path, RATE, 2, "f32le", &mut clip);
    if cancel.load(Ordering::Relaxed) {
        return Ok(());
    }
    if clip.data.is_empty() || result.is_err() && clip.data.len() < LIMIT {
        return Err(crate::i18n::tr("Не удалось прочитать фрагмент.", "Could not read the clip.").into());
    }
    let samples = clip
        .data
        .chunks_exact(4)
        .map(|p| f32::from_le_bytes(p.try_into().unwrap()))
        .collect::<Vec<_>>();
    #[cfg(windows)]
    crate::audio::output::prepare_wasapi();
    let mut output =
        rodio::OutputStreamBuilder::open_default_stream().map_err(|e| e.to_string())?;
    output.log_on_drop(false);
    let sink = rodio::Sink::connect_new(output.mixer());
    sink.set_volume(volume);
    sink.append(rodio::buffer::SamplesBuffer::new(2, RATE, samples));
    while !sink.empty() && !cancel.load(Ordering::Relaxed) {
        std::thread::sleep(Duration::from_millis(16));
    }
    Ok(())
}

pub(super) struct Preview {
    cancel: Arc<AtomicBool>,
    done: mpsc::Receiver<Result<(), String>>,
    resume: Option<(usize, i64)>,
}

impl Drop for Preview {
    fn drop(&mut self) {
        self.cancel.store(true, Ordering::Relaxed);
    }
}

impl Postcard {
    pub(super) fn listen(&mut self, ctx: &Context, player: &mut Playback) {
        if self.preview.is_some() {
            self.stop(player);
            return;
        }
        let Source::File(path) = &self.card.track.source else {
            return;
        };
        let path = path.clone();
        let start = self.card.start;
        let volume = player.volume;
        let resume = if !player.paused && player.local.is_some() {
            player.toggle();
            Some((player.index, player.started))
        } else {
            None
        };
        let (tx, done) = mpsc::channel();
        let cancel = Arc::new(AtomicBool::new(false));
        self.preview = Some(Preview {
            cancel: cancel.clone(),
            done,
            resume,
        });
        let ctx = ctx.clone();
        tokio::task::spawn_blocking(move || {
            let _ = tx.send(play(&path, start, volume, &cancel));
            ctx.request_repaint();
        });
    }

    pub(super) fn poll_preview(&mut self, player: &mut Playback) {
        let Some(preview) = &self.preview else {
            return;
        };
        match preview.done.try_recv() {
            Err(mpsc::TryRecvError::Empty) if player.paused => return,
            Ok(Err(message)) => self.notice = message,
            _ => {}
        }
        self.stop(player);
    }

    pub(super) fn stop(&mut self, player: &mut Playback) {
        if let Some(preview) = self.preview.take()
            && preview.resume == Some((player.index, player.started))
            && player.paused
            && player.local.is_some()
        {
            player.toggle();
        }
    }
}

#[test]
fn clip_keeps_only_the_selected_range_and_honors_cancel() {
    let flag = AtomicBool::new(false);
    let mut clip = Clip {
        skip: 4,
        data: vec![],
        cancel: &flag,
    };
    clip.write_all(&[0, 1, 2]).unwrap();
    clip.write_all(&[3, 4, 5]).unwrap();
    assert_eq!(clip.data, [4, 5]);
    flag.store(true, Ordering::Relaxed);
    assert!(clip.write_all(&[6]).is_err());
    flag.store(false, Ordering::Relaxed);
    clip.data.resize(LIMIT - 1, 0);
    clip.write_all(&[7, 8]).unwrap();
    assert_eq!(clip.data.len(), LIMIT);
    assert_eq!(clip.data.last(), Some(&7));
}
