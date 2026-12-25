use crate::{
    library::{Source, Track},
    spotify::Spotify,
};
use librespot_core::SpotifyUri;
use librespot_playback::{mixer::Mixer, player::PlayerEvent};
use rodio::{Decoder, OutputStream, OutputStreamBuilder, Sink, Source as _};
use std::{fs::File, time::Duration};

#[derive(Default)]
pub struct Playback {
    pub queue: Vec<Track>,
    pub index: usize,
    pub paused: bool,
    pub pos: f32,
    pub volume: f32,
    pub spotify: Option<Spotify>,
    pub(crate) local: Option<(Sink, OutputStream)>,
    pub error: String,
    pub loading: Option<tokio::task::JoinHandle<Option<Vec<u8>>>>,
}

impl Playback {
    pub fn current(&self) -> Option<&Track> {
        self.queue.get(self.index)
    }
    pub fn streaming(&self) -> bool {
        matches!(self.current().map(|t| &t.source), Some(Source::Spotify(_)))
    }
    fn halt(&mut self) {
        if let Some(task) = self.loading.take() {
            task.abort()
        }
        self.local = None;
        if self.streaming() {
            if let Some(sp) = &self.spotify {
                sp.player.stop();
            }
        }

        self.pos = 0.;
        self.paused = true;
    }
    pub fn stop(&mut self) {
        self.halt();
        self.queue.clear();
    }
    pub fn start(&mut self, queue: Vec<Track>, index: usize) {
        self.halt();
        self.queue = queue;
        self.select(index);
    }
    fn select(&mut self, index: usize) {
        self.index = index;
        self.error.clear();
        if let Err(e) = self.load() {
            self.error = format!("Не удалось воспроизвести трек · {e}");
            self.stop()
        }
    }
    fn load(&mut self) -> Result<(), Box<dyn std::error::Error>> {
        let track = &mut self.queue[self.index];
        match &track.source {
            Source::File(path) => {
                let audio = Decoder::try_from(File::open(path)?)?;
                if let Some(len) = audio.total_duration() {
                    track.duration = len.as_secs_f32()
                }
                let stream = OutputStreamBuilder::open_default_stream()?;
                let sink = Sink::connect_new(stream.mixer());
                sink.set_volume(self.volume);
                sink.append(audio);
                self.local = Some((sink, stream));
            }
            Source::Remote(kind, data) => {
                let kind = *kind;
                let data = data.clone();
                self.loading = Some(tokio::spawn(async move {
                    crate::catalog::audio(kind, data).await.ok()
                }));
            }
            Source::Spotify(uri) => {
                let sp = self.spotify.as_mut().ok_or("Войдите в Spotify")?;
                while sp.events.try_recv().is_ok() {}
                sp.mixer.set_volume((self.volume * 65535.) as u16);
                sp.player.load(SpotifyUri::from_uri(uri)?, true, 0);
            }
        }
        self.paused = false;
        Ok(())
    }
    pub fn step(&mut self, delta: isize) {
        if self.queue.is_empty() {
            return;
        }
        let i = (self.index as isize + delta).rem_euclid(self.queue.len() as isize) as usize;
        self.halt();
        self.select(i);
    }
    pub fn toggle(&mut self) {
        if self.current().is_none() {
            return;
        }
        self.paused = !self.paused;
        if let Some((sink, _)) = &self.local {
            if self.paused {
                sink.pause()
            } else {
                sink.play()
            }
        } else if self.streaming() {
            let sp = self.spotify.as_ref().unwrap();
            if self.paused {
                sp.player.pause()
            } else {
                sp.player.play()
            }
        }
    }
    pub fn seek(&mut self, pos: f32) {
        if let Some((sink, _)) = &self.local {
            if sink.try_seek(Duration::from_secs_f32(pos)).is_err() {
                self.error = "Перемотка недоступна".into();
                return;
            }
        } else if self.streaming() {
            self.spotify
                .as_ref()
                .unwrap()
                .player
                .seek((pos * 1000.) as u32)
        }
        self.pos = pos;
    }
    pub fn set_volume(&mut self) {
        if let Some((sink, _)) = &self.local {
            sink.set_volume(self.volume)
        }
        if let Some(sp) = &self.spotify {
            sp.mixer.set_volume((self.volume * 65535.) as u16)
        }
    }
    pub fn tick(&mut self) {
        if self.loading.as_ref().is_some_and(|task| task.is_finished()) {
            let task = self.loading.take().unwrap();
            let data = tokio::runtime::Handle::current()
                .block_on(task)
                .ok()
                .flatten();
            if let Some(audio) =
                data.and_then(|data| Decoder::try_from(std::io::Cursor::new(data)).ok())
            {
                if let Ok(stream) = OutputStreamBuilder::open_default_stream() {
                    let sink = Sink::connect_new(stream.mixer());
                    if self.paused {
                        sink.pause()
                    }
                    sink.set_volume(self.volume);
                    sink.append(audio);
                    self.local = Some((sink, stream));
                    return;
                }
            }
            self.stop();
            self.error = "Не удалось загрузить трек или формат не поддерживается".into();
            return;
        }
        let mut ended = false;
        if let Some((sink, _)) = &self.local {
            self.pos = sink.get_pos().as_secs_f32();
            ended = sink.empty()
        } else if self.streaming() {
            let Source::Spotify(uri) = &self.queue[self.index].source else {
                return;
            };
            let Ok(id) = SpotifyUri::from_uri(uri) else {
                return;
            };
            let sp = self.spotify.as_mut().unwrap();
            while let Ok(event) = sp.events.try_recv() {
                match event {
                    PlayerEvent::PositionChanged {
                        track_id,
                        position_ms,
                        ..
                    }
                    | PlayerEvent::Playing {
                        track_id,
                        position_ms,
                        ..
                    } if track_id == id => self.pos = position_ms as f32 / 1000.,
                    PlayerEvent::EndOfTrack { track_id, .. } if track_id == id => ended = true,
                    PlayerEvent::Unavailable { track_id, .. } if track_id == id => {
                        self.error = "Трек недоступен в Spotify".into();
                        self.stop();
                        return;
                    }
                    _ => {}
                }
            }
        }
        if ended {
            if self.index + 1 < self.queue.len() {
                self.step(1)
            } else {
                self.stop()
            }
        }
    }
}
