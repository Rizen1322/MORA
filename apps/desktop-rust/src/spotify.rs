//! Spotify audio stays in the authenticated player. No Spotify audio files
//! are passed to MORA's decoder, analyser, cache or transition renderer.
mod api;
mod browser;
pub use browser::Browser;
mod auth;
mod catalog;
use crate::library::{Source, Track};
use anyhow::{Context, Result, bail};
pub use api::Api;
pub use catalog::{Collection, Cursor, KINDS, Kind, Page, View};
use librespot_connect::{ConnectConfig, LoadRequest, LoadRequestOptions, PlayingTrack, Spirc};
use librespot_core::{
    SpotifyUri,
    authentication::Credentials,
    config::{DeviceType, SessionConfig},
    session::Session,
};
use librespot_metadata::audio::{AudioItem, UniqueFields};
use librespot_playback::{
    audio_backend,
    config::{Bitrate, PlayerConfig},
    mixer::{Mixer, softmixer::SoftMixer},
    player::{Player, PlayerEventChannel},
};
use std::{sync::Arc, time::Duration};
use tokio::time::timeout;

pub struct Spotify {
    pub api: Api,
    pub native: Option<Native>,
    pub remembered: bool,
    pub notice: String,
}

pub struct Native {
    player: Arc<Player>,
    mixer: Arc<SoftMixer>,
    pub events: PlayerEventChannel,
    connect: Option<Spirc>,
    pub device_id: String,
    // None means the phone, rather than a MORA queue, owns this context.
    pub queue_end: Option<usize>,
    pub active: bool,
}

pub async fn login(restore: bool, remember: bool, volume: f32) -> Result<Spotify> {
    let (api, remembered) = Api::login(restore, remember).await?;
    let token = api.access().await?;
    let native = Native::new(&token, volume).await.ok();
    let mut notices = Vec::new();
    if remember && !remembered {
        notices.push("Вход только на этот сеанс. Хранилище паролей недоступно.");
    }
    match &native {
        None => notices
            .push("Каталог подключён. Для звука на этом компьютере проверьте сеть и Premium."),
        Some(n) if !n.connected() => {
            notices.push("Spotify Connect недоступен. Работает локальный плеер.")
        }
        _ => {}
    }
    Ok(Spotify {
        api,
        native,
        remembered,
        notice: notices.join(" "),
    })
}

fn components(volume: f32) -> Result<(Native, Session)> {
    let config = SessionConfig {
        autoplay: Some(false),
        ..Default::default()
    };
    let device_id = config.device_id.clone();
    let session = Session::new(config, None);
    let mixer = Arc::new(SoftMixer::open(Default::default())?);
    mixer.set_volume((volume * 65535.) as u16);
    let backend = audio_backend::find(Some("rodio".into())).context("Нужен аудиовыход")?;
    let player = Player::new(
        PlayerConfig {
            position_update_interval: Some(Duration::from_millis(500)),
            bitrate: Bitrate::Bitrate320,
            normalisation: true,
            ..Default::default()
        },
        session.clone(),
        mixer.get_soft_volume(),
        move || backend(None, Default::default()),
    );
    let events = player.get_player_event_channel();
    Ok((
        Native {
            player,
            mixer,
            events,
            connect: None,
            device_id,
            queue_end: None,
            active: false,
        },
        session,
    ))
}

fn context(queue: &[Track], index: usize) -> (usize, Vec<String>) {
    // Limit the remote context, and never leak a path or another provider's ID.
    let start = queue[..index]
        .iter()
        .rposition(|t| !matches!(t.source, Source::Spotify(_)))
        .map_or(0, |i| i + 1)
        .max(index.saturating_sub(10));
    let uris = queue[start..]
        .iter()
        .take(index - start + 81)
        .map_while(|t| {
            if let Source::Spotify(uri) = &t.source {
                Some(uri.clone())
            } else {
                None
            }
        })
        .collect();
    (start, uris)
}

impl Native {
    async fn new(token: &str, volume: f32) -> Result<Self> {
        let config = ConnectConfig {
            name: "MORA".into(),
            device_type: DeviceType::Computer,
            initial_volume: (volume * 65535.) as u16,
            ..Default::default()
        };
        {
            let (mut output, session) = components(volume)?;
            let device = Spirc::new(
                config,
                session,
                Credentials::with_access_token(token),
                output.player.clone(),
                output.mixer.clone(),
            );
            if let Ok(Ok((connect, task))) = timeout(Duration::from_secs(12), device).await {
                tokio::spawn(task);
                output.connect = Some(connect);
                return Ok(output);
            }
        }
        let (output, session) = components(volume)?;
        timeout(
            Duration::from_secs(12),
            session.connect(Credentials::with_access_token(token), false),
        )
        .await??;
        Ok(output)
    }
    pub fn connected(&self) -> bool {
        self.connect.is_some()
    }

    pub fn load(&mut self, queue: &[Track], index: usize, volume: f32) -> Result<()> {
        let Source::Spotify(uri) = &queue[index].source else {
            bail!("Неверный источник")
        };
        let id = SpotifyUri::from_uri(uri).context("Неверная ссылка Spotify")?;
        while self.events.try_recv().is_ok() {}
        self.active = true;
        if let Some(sp) = &self.connect {
            let (start, uris) = context(queue, index);
            let end = start + uris.len();
            let request = LoadRequest::from_tracks(
                uris,
                LoadRequestOptions {
                    start_playing: true,
                    playing_track: Some(PlayingTrack::Index((index - start) as u32)),
                    ..Default::default()
                },
            );
            if sp.activate().and_then(|_| sp.load(request)).is_ok() {
                self.volume(volume);
                self.queue_end = Some(end);
                return Ok(());
            }
            self.connect = None;
        }
        self.volume(volume);
        self.queue_end = Some(index + 1);
        self.player.load(id, true, 0);
        Ok(())
    }
    pub fn stop(&mut self) {
        if let Some(c) = &self.connect {
            let _ = c.disconnect(true);
        }
        self.player.stop();
        self.active = false;
        self.queue_end = None;
    }
    pub fn pause(&self, paused: bool) {
        if let Some(c) = &self.connect {
            let _ = if paused { c.pause() } else { c.play() };
        } else if paused {
            self.player.pause()
        } else {
            self.player.play()
        }
    }
    pub fn seek(&self, pos: f32) {
        let position = (pos * 1000.) as u32;
        if let Some(c) = &self.connect {
            let _ = c.set_position_ms(position);
        } else {
            self.player.seek(position)
        }
    }
    pub fn volume(&self, volume: f32) {
        let value = (volume * 65535.) as u16;
        self.mixer.set_volume(value);
        if let Some(c) = self.connect.as_ref().filter(|_| self.active) {
            let _ = c.set_volume(value);
        }
    }
    pub fn step_remote(&self, forward: bool) -> bool {
        self.connect
            .as_ref()
            .filter(|_| self.active && self.queue_end.is_none())
            .is_some_and(|c| if forward { c.next() } else { c.prev() }.is_ok())
    }
    pub fn take_over(&self) -> Result<()> {
        self.connect
            .as_ref()
            .context("Connect недоступен")?
            .transfer(None)?;
        Ok(())
    }
}

impl Drop for Native {
    fn drop(&mut self) {
        if let Some(connect) = &self.connect {
            let _ = connect.shutdown();
        }
        self.player.stop();
    }
}

pub fn now_playing(item: &AudioItem) -> Track {
    let mut t = Track::new(
        item.uri.clone(),
        Source::Spotify(item.uri.clone()),
        item.name.clone(),
    );
    t.duration = item.duration_ms as f32 / 1000.;
    t.cover = item
        .covers
        .first()
        .filter(|c| c.url.starts_with("https://"))
        .map(|c| c.url.clone());
    match &item.unique_fields {
        UniqueFields::Track {
            artists,
            album,
            album_artists,
            number,
            disc_number,
            ..
        } => {
            t.artist = artists
                .iter()
                .map(|a| a.name.as_str())
                .collect::<Vec<_>>()
                .join(", ");
            t.album = album.clone();
            t.album_artist = album_artists.join(", ");
            t.track_no = Some(*number);
            t.disc_no = Some(*disc_number);
        }
        UniqueFields::Episode { show_name, .. } => t.artist = show_name.clone(),
        UniqueFields::Local { artists, .. } => t.artist = artists.clone().unwrap_or_default(),
    }
    t
}

#[cfg(test)]
mod tests;
