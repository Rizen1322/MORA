//! System media buttons and now-playing metadata share the in-app transport.
use crate::{Mora, Playback};
use eframe::{
    CreationContext,
    egui::{Context, ViewportCommand},
};
use souvlaki::{
    MediaControlEvent as Event, MediaControls, MediaMetadata, MediaPlayback, MediaPosition,
    PlatformConfig, SeekDirection,
};
use std::{sync::mpsc, time::Duration};

pub struct Transport {
    controls: MediaControls,
    events: Option<mpsc::Receiver<Event>>,
    item: Option<(String, f32)>,
    playback: Option<MediaPlayback>,
    #[cfg(target_os = "linux")]
    volume: Option<f32>,
}
impl Transport {
    pub fn open(cc: &CreationContext<'_>, enabled: bool) -> Option<Self> {
        #[cfg(target_os = "linux")]
        if std::env::var_os("DBUS_SESSION_BUS_ADDRESS").is_none()
            && !std::env::var_os("XDG_RUNTIME_DIR")
                .is_some_and(|p| std::path::Path::new(&p).join("bus").exists())
        {
            return None;
        }
        #[cfg(windows)]
        let hwnd = {
            use raw_window_handle::{HasWindowHandle, RawWindowHandle};
            let RawWindowHandle::Win32(handle) = cc.window_handle().ok()?.as_raw() else {
                return None;
            };
            Some(handle.hwnd.get() as *mut std::ffi::c_void)
        };
        #[cfg(not(windows))]
        let hwnd = None;
        let controls = MediaControls::new(PlatformConfig {
            dbus_name: "MORA",
            display_name: "MORA",
            hwnd,
        })
        .ok()?;
        let mut transport = Self {
            controls,
            events: None,
            item: None,
            playback: None,
            #[cfg(target_os = "linux")]
            volume: None,
        };
        transport.enable(&cc.egui_ctx, enabled).ok()?;
        Some(transport)
    }

    pub(crate) fn enable(&mut self, ctx: &Context, enabled: bool) -> Result<(), String> {
        if enabled == self.events.is_some() {
            return Ok(());
        }
        if enabled {
            // A fresh channel discards any events still queued before detach.
            let (tx, events) = mpsc::channel();
            let ctx = ctx.clone();
            self.controls
                .attach(move |event| {
                    if tx.send(event).is_ok() {
                        ctx.request_repaint();
                    }
                })
                .map_err(|e| e.to_string())?;
            self.events = Some(events);
        } else {
            self.controls.detach().map_err(|e| e.to_string())?;
            self.events = None;
            self.item = None;
            self.playback = None;
            #[cfg(target_os = "linux")]
            {
                self.volume = None;
            }
        }
        Ok(())
    }

    pub fn publish(&mut self, player: &Playback) {
        if self.events.is_none() {
            return;
        }
        let track = player.current();
        if self.item.as_ref().map(|(id, d)| (id, *d)) != track.map(|t| (&t.id, t.duration)) {
            self.item = track.map(|t| (t.id.clone(), t.duration));
            let mut metadata = MediaMetadata {
                title: Some(track.map_or("", |t| &t.title)),
                album: Some(track.map_or("", |t| &t.album)),
                artist: Some(track.map_or("", |t| &t.artist)),
                cover_url: track
                    .and_then(|t| t.cover.as_deref())
                    .filter(|url| !url.starts_with("subsonic:")),
                duration: track.and_then(|t| Duration::try_from_secs_f32(t.duration).ok()),
            };
            if self.controls.set_metadata(metadata.clone()).is_err()
                && metadata.cover_url.take().is_some()
            {
                let _ = self.controls.set_metadata(metadata);
            }
            self.playback = None;
        }
        let seconds = if player.paused {
            player.pos
        } else {
            player.pos.floor()
        };
        let progress = Duration::try_from_secs_f32(seconds).ok().map(MediaPosition);
        let playback = if track.is_none() {
            MediaPlayback::Stopped
        } else if player.paused {
            MediaPlayback::Paused { progress }
        } else {
            MediaPlayback::Playing { progress }
        };
        if self.playback.as_ref() != Some(&playback) {
            let _ = self.controls.set_playback(playback.clone());
            self.playback = Some(playback);
        }
        #[cfg(target_os = "linux")]
        if self.volume != Some(player.volume) {
            let _ = self.controls.set_volume(player.volume as f64);
            self.volume = Some(player.volume);
        }
        #[cfg(target_os = "macos")]
        let _ = self.controls.set_shuffle(Some(player.shuffled));
    }
}

impl Mora {
    pub fn play_pause(&mut self) {
        // On the Spotify station page, Play must not resume a paused
        // Yandex queue. A currently playing song can still be paused.
        if self.page == crate::Page::Online(crate::catalog::Catalog::Wave)
            && self.choice.channel == crate::radio::Channel::Spotify
            && self.player.paused
            && self.player.current().is_some()
            && !self.player.streaming()
        {
            self.play_spotify_preview();
            return;
        }
        if self.player.current().is_some() {
            self.player.toggle()
        } else {
            // With no queue, Play must not start a different provider's library.
            let spotify = self.choice.channel == crate::radio::Channel::Spotify;
            let queue: Vec<_> = self
                .tracks
                .iter()
                .filter(|t| {
                    t.collected()
                        && (!spotify || matches!(t.source, crate::library::Source::Spotify(_)))
                })
                .cloned()
                .collect();
            if spotify && queue.is_empty() {
                self.player.error = crate::i18n::tr("Выберите трек Spotify в поиске или в «Моей волне».", "Choose a Spotify track in Search or My Wave.").into();
                return;
            }
            self.player.start(queue, 0);
        }
    }

    pub fn media_keys(&mut self, ctx: &Context) {
        while let Some(event) = self
            .transport
            .as_ref()
            .and_then(|t| t.events.as_ref()?.try_recv().ok())
        {
            self.media_event(ctx, event)
        }
    }
    fn media_event(&mut self, ctx: &Context, event: Event) {
        let p = &mut self.player;
        match event {
            Event::Toggle => self.play_pause(),
            Event::Play if p.paused => self.play_pause(),
            Event::Pause if !p.paused => p.toggle(),
            Event::Stop => p.stop(),
            Event::Next => p.step(1),
            Event::Previous => p.step(-1),
            Event::SetVolume(value) if value.is_finite() => {
                p.volume = value.clamp(0., 1.) as f32;
                p.set_volume();
                self.save_settings()
            }
            Event::SetShuffle(value) if value != p.shuffled => p.shuffle(),
            Event::SetPosition(_) | Event::Seek(_) | Event::SeekBy(..) => {
                let Some(t) = p.current().filter(|t| t.duration > 0.) else {
                    return;
                };
                let offset = |direction: SeekDirection, seconds: f32| {
                    p.pos
                        + match direction {
                            SeekDirection::Forward => seconds,
                            SeekDirection::Backward => -seconds,
                        }
                };
                let pos = match event {
                    Event::Seek(direction) => offset(direction, 10.),
                    Event::SeekBy(direction, duration) => offset(direction, duration.as_secs_f32()),
                    Event::SetPosition(position) => position.0.as_secs_f32(),
                    _ => unreachable!(),
                };
                p.seek(pos.clamp(0., t.duration));
            }
            Event::Raise => {
                #[cfg(windows)]
                if let Some(tray) = &mut self.tray {
                    tray.restore();
                }
                ctx.send_viewport_cmd(ViewportCommand::Visible(true));
                ctx.send_viewport_cmd(ViewportCommand::Minimized(false));
                ctx.send_viewport_cmd(ViewportCommand::Focus);
            }
            Event::Quit => {
                #[cfg(windows)]
                {
                    self.tray = None;
                }
                ctx.send_viewport_cmd(ViewportCommand::Close)
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        library::{Source, Track},
        store::Store,
    };
    #[test]
    fn media_events_seek_and_resume_without_starting_a_second_session() {
        let mut m = Mora::from_store(Store::open(None).unwrap(), String::new(), []);
        let ctx = Context::default();
        let mut t = Track::new(
            "one".into(),
            Source::File("test.wav".into()),
            "Signal".into(),
        );
        t.duration = 60.;
        m.player.queue.push(t);
        m.player.dormant = true;
        m.media_event(&ctx, Event::Seek(SeekDirection::Forward));
        assert_eq!(m.player.pos, 10.);
        m.media_event(
            &ctx,
            Event::SeekBy(SeekDirection::Backward, Duration::from_secs(30)),
        );
        assert_eq!(m.player.pos, 0.);
        m.media_event(
            &ctx,
            Event::SetPosition(MediaPosition(Duration::from_secs(80))),
        );
        assert_eq!(m.player.pos, 60.);
        m.media_event(&ctx, Event::SetVolume(1.5));
        assert_eq!(m.player.volume, 1.);
        m.media_event(&ctx, Event::Play);
        m.media_event(&ctx, Event::Play);
        assert!(!m.player.paused && !m.player.dormant);
        m.media_event(&ctx, Event::Pause);
        m.media_event(&ctx, Event::Pause);
        assert!(m.player.paused);
        m.media_event(&ctx, Event::Stop);
        assert!(m.player.queue.is_empty());
    }
}
