//! Offline mix of local files. The same two decks, planner and PCM reader run
//! without opening an output device or changing the listener's queue.
use super::{Command, Pcm, RATE, Renderer};
use crate::{
    audio::{pcm, phrase, planner_track, selection},
    library::{Source, Track},
    store::Store,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    fs::File,
    io::{BufWriter, Seek, Write},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
};
use tempfile::NamedTempFile;

struct Deck<'a> {
    track: &'a Track,
    audio: Pcm,
    analysis: Value,
}

impl<'a> Deck<'a> {
    fn open(track: &'a Track, db: &Store, stop: &AtomicBool) -> Result<Self> {
        let Source::File(path) = &track.source else {
            bail!("{}", crate::i18n::tr("Для экспорта нужны локальные файлы", "Export requires local files"));
        };
        let (updates, _rx) = mpsc::channel();
        let audio = pcm::decode(Box::new(File::open(path)?), path, stop, &updates)?;
        let analysis = match db.analysis(&track.hash)? {
            Some(data) => data,
            None => audio.analyze(stop)?,
        };
        Ok(Self {
            track,
            audio,
            analysis,
        })
    }

    fn planner_input(&self) -> Value {
        let mut data = planner_track(self.track, self.audio.seconds());
        data["analysis"] = self.analysis.clone();
        data
    }

    fn transition(
        &self,
        next: &Self,
        settings: &Value,
        db: &Store,
        history: &[String],
    ) -> Result<Value> {
        let recipe = if settings["enabled"] == true {
            db.recipe(self.track, next.track)?
        } else {
            None
        };
        if recipe.is_none()
            && let Some(reviewed) = db.reviewed(
                self.track,
                next.track,
                &self.analysis,
                &next.analysis,
                settings,
            )
        {
            return Ok(reviewed);
        }
        let params = json!({
            "from": self.planner_input(), "to": next.planner_input(), "settings": settings,
            "mode":"normal", "position":0, "feedback":*db.feedback(), "history":history
        });
        let plan =
            selection::choose(params, &self.audio, &next.audio).map_err(anyhow::Error::msg)?;
        Ok(recipe
            .and_then(|r| {
                phrase::compile(
                    &plan,
                    &r,
                    &self.analysis,
                    &next.analysis,
                    self.audio.seconds(),
                    next.audio.seconds(),
                )
                .ok()
            })
            .unwrap_or(plan))
    }
}

fn wav_header(mut dest: impl Write, frames: u32) -> Result<()> {
    let len = frames
        .checked_mul(4)
        .filter(|n| *n <= u32::MAX - 36)
        .context(crate::i18n::tr("Размер WAV превышает 4 ГБ. Разделите плейлист на части.", "WAV exceeds 4 GB. Split the playlist into parts."))?;
    dest.write_all(b"RIFF")?;
    dest.write_all(&(36 + len).to_le_bytes())?;
    dest.write_all(b"WAVEfmt \x10\0\0\0\x01\0\x02\0")?;
    dest.write_all(&RATE.to_le_bytes())?;
    dest.write_all(&(RATE * 4).to_le_bytes())?;
    dest.write_all(b"\x04\0\x10\0data")?;
    dest.write_all(&len.to_le_bytes())?;
    Ok(())
}

pub(crate) fn render(
    tracks: &[Track],
    db: &Store,
    settings: &Value,
    mut file: NamedTempFile,
    stop: &AtomicBool,
    progress: impl Fn(usize),
) -> Result<NamedTempFile> {
    ensure!(tracks.len() >= 2, "{}", crate::i18n::tr("Для микса нужно минимум два трека", "A mix requires at least two tracks"));
    ensure!(
        tracks.iter().all(|t| matches!(t.source, Source::File(_))),
        "{}", crate::i18n::tr("Для экспорта нужны локальные файлы", "Export requires local files")
    );
    let mut out = BufWriter::with_capacity(64 * 1024, file.as_file_mut());
    wav_header(&mut out, 0)?;
    let mut frames = 0u32;
    let mut mixer = Renderer::new().map_err(anyhow::Error::msg)?;
    let (events, rx) = mpsc::channel();
    let (reader, requests) = mpsc::channel();
    let mut history = db.dj_history();
    let read = |i: usize| {
        let track = &tracks[i];
        ensure!(!stop.load(Ordering::Relaxed), "{}", crate::i18n::tr("Экспорт отменён", "Export canceled"));
        let deck = Deck::open(track, db, stop)
            .with_context(|| crate::i18n::format_tr!("Не удалось прочитать «{}»", "Could not read “{}”", track.title))?;
        Ok::<_, anyhow::Error>(deck)
    };
    let mut current = read(0)?;
    for (i, track) in tracks.iter().enumerate() {
        progress(i);
        let slot = i % 2;
        let token = i.to_string();
        let next = tracks.get(i + 1).map(|_| read(i + 1)).transpose()?;
        let mut cmds = Vec::new();
        if let Some(b) = &next {
            let mut plan = current.transition(b, settings, db, &history)?;
            if plan["method"] == "gapless" && plan["duration"].as_f64() == Some(0.) {
                plan["aExit"] = json!(current.audio.seconds());
            }
            if let Some(style) = plan["debug"]["djLab"]["style"].as_str() {
                history.insert(0, style.to_owned());
                history.truncate(10);
            }
            let target = (i + 1).to_string();
            let armed = mora_audio::arm::plan_to_armed(&plan, RATE, &token, &target)
                .map_err(anyhow::Error::msg)?;
            if i == 0 {
                mixer
                    .apply(Command::Load {
                        slot,
                        token: token.clone(),
                        pcm: current.audio.clone(),
                        gain: plan["gainA"].as_f64().unwrap_or_default(),
                        cue: 0,
                    })
                    .map_err(anyhow::Error::msg)?;
                cmds.push(json!({"cmd":"start","deck":slot,"token":token,"frame":0}));
            }
            mixer
                .apply(Command::Load {
                    slot: 1 - slot,
                    token: target,
                    pcm: b.audio.clone(),
                    gain: plan["gainB"].as_f64().unwrap_or_default(),
                    cue: armed["entryFrame"].as_u64().unwrap_or(0) as usize,
                })
                .map_err(anyhow::Error::msg)?;
            cmds.push(json!({"cmd":"gain","deck":slot,"gainDb":plan["gainA"]}));
            cmds.push(json!({"cmd":"cue","deck":1-slot,"frame":armed["entryFrame"]}));
            cmds.push(json!({"cmd":"arm","transition":armed}));
            mixer
                .apply(Command::Batch(cmds))
                .map_err(anyhow::Error::msg)?;
        }
        let mut left = [0f32; 512];
        let mut right = [0f32; 512];
        let mut buf = [0u8; 2048];
        let mut remaining = current.audio.frames * 2 + RATE as usize * 60;
        'deck: loop {
            ensure!(!stop.load(Ordering::Relaxed), "{}", crate::i18n::tr("Экспорт отменён", "Export canceled"));
            mixer
                .pending(&events, &reader)
                .map_err(anyhow::Error::msg)?;
            for req in requests.try_iter() {
                for n in req.chunks {
                    mixer
                        .mixer
                        .prepared_command(req.pcm.chunk(req.slot, &req.token, n))
                        .map_err(anyhow::Error::msg)?;
                }
            }
            for event in rx.try_iter() {
                match event["type"].as_str() {
                    Some("transitionEnd") if next.is_some() => break 'deck,
                    Some("ended") if event["token"] == token && next.is_none() => break 'deck,
                    Some("ended" | "underrun" | "fallback")
                        if event["type"] != "ended" || event["token"] == token =>
                    {
                        bail!("{}", crate::i18n::format_tr!("Не удалось свести трек «{}» без пропусков", "Could not mix “{}” without gaps", track.title))
                    }
                    _ => {}
                }
            }
            remaining = remaining
                .checked_sub(512)
                .context(crate::i18n::tr("Не удалось завершить переход", "Could not complete the transition"))?;
            mixer.mixer.process(&mut left, &mut right);
            for (dst, sample) in buf
                .chunks_exact_mut(2)
                .zip(left.iter().zip(&right).flat_map(|(l, r)| [l, r]))
            {
                dst.copy_from_slice(
                    &((sample.clamp(-1., 1.) * 32767.).round() as i16).to_le_bytes(),
                );
            }
            out.write_all(&buf)?;
            frames += 512;
            ensure!(
                frames < u32::MAX / 4 - 9,
                "{}", crate::i18n::tr("Размер WAV превышает 4 ГБ. Разделите плейлист на части.", "WAV exceeds 4 GB. Split the playlist into parts.")
            );
        }
        if let Some(b) = next {
            current = b;
        }
    }
    out.rewind()?;
    wav_header(&mut out, frames)?;
    out.flush()?;
    drop(out);
    Ok(file)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::mix_settings;
    use std::{cell::RefCell, fs};

    #[test]
    fn album_export_joins_three_local_files_and_writes_a_playable_stereo_header() {
        let dir = tempfile::tempdir().unwrap();
        let db = Store::open(Some(dir.path().into())).unwrap();
        let tracks = (1..=3)
            .map(|id| {
                let path = dir.path().join(format!("{id}.wav"));
                let mut wav = pcm::silence(4);
                let mut state = id as u32;
                for sample in wav[44..].chunks_exact_mut(2) {
                    state = state.wrapping_mul(1664525).wrapping_add(1013904223);
                    let value = (state as i32 >> 20) as i16;
                    sample.copy_from_slice(&value.to_le_bytes());
                }
                fs::write(&path, wav).unwrap();
                let mut t = Track::new(id.to_string(), Source::File(path), "Signal".into());
                t.album = "Album".into();
                t.artist = "Test".into();
                t.track_no = Some(id);
                t.duration = 4.;
                t
            })
            .collect::<Vec<_>>();
        let progress = RefCell::new(Vec::new());
        let wav = render(
            &tracks,
            &db.mix_reader().unwrap(),
            &mix_settings(&Value::Null),
            NamedTempFile::new().unwrap(),
            &AtomicBool::new(false),
            |i| progress.borrow_mut().push(i),
        )
        .unwrap();
        assert_eq!(*progress.borrow(), [0, 1, 2]);
        let buf = fs::read(wav.path()).unwrap();
        assert_eq!(&buf[0..4], b"RIFF");
        assert_eq!(&buf[22..24], &2u16.to_le_bytes());
        assert_eq!(&buf[24..28], &RATE.to_le_bytes());
        assert_eq!(&buf[40..44], &((buf.len() - 44) as u32).to_le_bytes());
        assert!(
            ((buf.len() - 44) / 4).abs_diff(12 * RATE as usize) <= 1024,
            "unexpected size {}",
            buf.len()
        );
        assert!(
            buf[44..]
                .chunks_exact(8192)
                .all(|part| part.iter().any(|v| *v != 0))
        );
    }

    #[test]
    fn cancellation_and_streaming_rejection_leave_no_output() {
        let db = Store::open(None).unwrap();
        let tracks = [
            Source::File("missing.wav".into()),
            Source::Spotify("track".into()),
        ]
        .map(|s| Track::new("x".into(), s, "Test".into()));
        let tmp = NamedTempFile::new().unwrap();
        let path = tmp.path().to_owned();
        let err = render(
            &tracks,
            &db,
            &Value::Null,
            tmp,
            &AtomicBool::new(false),
            |_| panic!(),
        )
        .unwrap_err();
        assert!(err.to_string().contains("локальные"));
        assert!(!path.exists());
        let tmp = NamedTempFile::new().unwrap();
        let err = render(
            &[tracks[0].clone(), tracks[0].clone()],
            &db,
            &Value::Null,
            tmp,
            &AtomicBool::new(true),
            |_| panic!(),
        )
        .unwrap_err();
        assert!(err.to_string().contains("отменён"));
    }
}
