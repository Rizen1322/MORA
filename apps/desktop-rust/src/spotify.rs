//! Librespot delivers audio directly to the system output with MORA's listening
//! effects. The library, analyser and transition renderer only see metadata.
mod api;
mod browser;
pub use browser::Browser;
pub use browser::Tail;
mod auth;
pub use auth::CALLBACK;
pub(crate) use auth::{SCOPES, valid_id};
mod catalog;
mod device;
use crate::audio::sound::Quality;
use crate::library::{Source, Track};
use anyhow::{Context, Result, bail};
pub use api::Api;
pub(crate) use catalog::Personal;
pub use catalog::{Collection, Cursor, KINDS, Kind, Links, Page, View, public_link, reference};
pub(crate) use device::Failure as RemoteFailure;
pub use device::{Control, Device, Remote, Repeat};
use librespot_connect::{ConnectConfig, LoadRequest, LoadRequestOptions, PlayingTrack, Spirc};
use librespot_core::{
    SpotifyUri,
    authentication::Credentials,
    config::{DeviceType, SessionConfig},
    session::Session,
};
use librespot_metadata::audio::{AudioItem, UniqueFields};
use librespot_playback::{
    config::{Bitrate, PlayerConfig},
    mixer::{Mixer, softmixer::SoftMixer},
    player::{Player, PlayerEventChannel},
};
use std::{sync::Arc, time::Duration};
use tokio::time::timeout;

pub struct Spotify {
    pub api: Api,
    pub native: Option<Native>,
    pub remote: Option<Remote>,
    // Set only by a user playback request, never by login or browsing.
    pending_device: bool,
    pub shuffle: bool,
    pub repeat: Repeat,
    pub remembered: bool,
    pub notice: String,
    client_id: String,
    device_id: String,
    connecting: Option<tokio::sync::oneshot::Receiver<Result<Native, String>>>,
}

impl Spotify {
    pub fn connecting(&self) -> bool {
        self.pending_device || self.connecting.is_some()
    }

    pub fn connect_player(&mut self, volume: f32, quality: Quality) {
        if self.connecting() || self.native.is_some() {
            return;
        }
        let (mut tx, rx) = tokio::sync::oneshot::channel();
        self.connecting = Some(rx);
        self.notice = crate::i18n::tr("Подключение плеера Spotify…", "Connecting to Spotify player…").into();
        let api = self.api.clone();
        let device_id = self.device_id.clone();
        let client_id = self.client_id.clone();
        tokio::spawn(async move {
            let connect = async {
                let token = api.access().await.map_err(|e| e.to_string())?;
                Native::new(&token, volume, &device_id, &client_id, quality)
                    .await
                    .map_err(|_| {
                        crate::i18n::tr("Для звука на этом компьютере проверьте сеть и Premium.", "Check your network and Premium subscription for audio on this computer.").to_string()
                    })
            };
            tokio::select! {
                _=tx.closed()=>{},
                result=connect=>{let _=tx.send(result);}
            }
        });
    }

    pub fn load(
        &mut self,
        queue: &[Track],
        index: usize,
        volume: f32,
        position_ms: u32,
        quality: Quality,
    ) -> Result<()> {
        if playable(&queue[index]).is_none() {
            bail!("{}", crate::i18n::tr("Некорректный трек Spotify", "Invalid Spotify track"));
        }
        if let Some(remote) = &self.remote {
            let (start, uris) = context(queue, index);
            remote.command(Control::Load {
                uris,
                index: index - start,
                position_ms,
            });
            return Ok(());
        }
        if self.native.is_none() && self.connecting.is_none() {
            self.pending_device = true;
            return Ok(());
        }
        // Librespot fixes the bitrate when constructing the player. Rebuild
        // only on explicit local playback, never interrupt a Connect device.
        if self
            .native
            .as_ref()
            .is_some_and(|n| n.bitrate != bitrate(quality))
        {
            self.native = None;
            self.connect_player(volume, quality);
        }
        // The user can browse and select a track before Connect is ready.
        // The UI will resume only the current, still-playing selection.
        if self.connecting() {
            return Ok(());
        }
        let native = self.native.as_mut().context(self.notice.clone())?;
        native.load(queue, index, volume, position_ms)
    }
    pub fn control(&self, cmd: Control) {
        if let Some(remote) = &self.remote {
            remote.command(cmd);
            return;
        }
        let Some(n) = &self.native else {
            return;
        };
        match cmd {
            Control::Pause(p) => n.pause(p),
            Control::Seek(ms) => n.seek(ms as f32 / 1000.),
            Control::Volume(value) => n.volume(value as f32 / 100.),
            Control::Step(next) => {
                n.step_remote(next);
            }
            Control::Shuffle(shuffle) => {
                if let Some(c) = &n.connect {
                    let _ = c.shuffle(shuffle);
                }
            }
            Control::Repeat(repeat) => {
                if let Some(c) = &n.connect {
                    let _ = c.repeat_track(repeat == Repeat::One);
                    let _ = c.repeat(repeat == Repeat::All);
                }
            }
            Control::Load { .. } => unreachable!(),
        }
    }
}

pub struct Native {
    bitrate: Bitrate,
    player: Arc<Player>,
    pub output: crate::audio::spotify::Output,
    mixer: Arc<SoftMixer>,
    pub events: PlayerEventChannel,
    connect: Option<Spirc>,
    session: Session,
    pub device_id: String,
    // The phone owns the context when no queue boundary is set.
    pub queue_end: Option<usize>,
    pub(crate) request_id: Option<u64>,
    pub(crate) loading_track: Option<SpotifyUri>,
    pub refreshing: bool,
    pub active: bool,
}

async fn login(
    restore: bool,
    remember: bool,
    client_id: String,
    device_id: String,
    link: auth::SignInLink,
) -> Result<Spotify> {
    let (api, remembered) = Api::login(&client_id, restore, remember, link).await?;
    Ok(Spotify {
        api,
        native: None,
        remote: None,
        pending_device: false,
        shuffle: false,
        repeat: Repeat::Off,
        remembered,
        notice: String::new(),
        client_id,
        device_id,
        connecting: None,
    })
}

fn bitrate(quality: Quality) -> Bitrate {
    match quality {
        Quality::Economy => Bitrate::Bitrate96,
        Quality::High | Quality::Lossless => Bitrate::Bitrate320,
    }
}

fn components(
    volume: f32,
    device_id: &str,
    client_id: &str,
    quality: Quality,
) -> Result<(Native, Session)> {
    let config = SessionConfig {
        client_id: client_id.into(),
        device_id: device_id.into(),
        autoplay: Some(false),
        ..Default::default()
    };
    let device_id = config.device_id.clone();
    let session = Session::new(config, None);
    let mixer = Arc::new(SoftMixer::open(Default::default())?);
    mixer.set_volume((volume * 65535.) as u16);
    let (output, backend) = crate::audio::spotify::output(mixer.clone());
    let player = Player::new(
        PlayerConfig {
            position_update_interval: Some(Duration::from_millis(500)),
            bitrate: bitrate(quality),
            normalisation: true,
            ..Default::default()
        },
        session.clone(),
        Box::new(librespot_playback::mixer::NoOpVolume),
        backend,
    );
    let events = player.get_player_event_channel();
    Ok((
        Native {
            bitrate: bitrate(quality),
            player,
            output,
            mixer,
            events,
            connect: None,
            session: session.clone(),
            device_id,
            queue_end: None,
            request_id: None,
            loading_track: None,
            refreshing: false,
            active: false,
        },
        session,
    ))
}

fn playable(t: &Track) -> Option<&str> {
    let Source::Spotify(uri) = &t.source else {
        return None;
    };
    valid_playback_uri(uri).then_some(uri)
}
fn valid_playback_uri(uri: &str) -> bool {
    matches!(
        SpotifyUri::from_uri(uri),
        Ok(SpotifyUri::Track { .. } | SpotifyUri::Episode { .. })
    )
}
fn context(queue: &[Track], index: usize) -> (usize, Vec<String>) {
    // Limit the remote context, and never leak a path or another provider's ID.
    let start = queue[..index]
        .iter()
        .rposition(|t| t.reaction < 0 || playable(t).is_none())
        .map_or(0, |i| i + 1)
        .max(index.saturating_sub(10));
    let uris = queue[start..]
        .iter()
        .take(index - start + 81)
        .enumerate()
        .take_while(|(i, t)| start + i <= index || t.reaction >= 0)
        .map(|(_, track)| track)
        .map_while(playable)
        .map(str::to_owned)
        .collect();
    (start, uris)
}

impl Native {
    async fn new(
        token: &str,
        volume: f32,
        device_id: &str,
        client_id: &str,
        quality: Quality,
    ) -> Result<Self> {
        let config = ConnectConfig {
            name: "MORA".into(),
            device_type: DeviceType::Computer,
            initial_volume: (volume * 65535.) as u16,
            ..Default::default()
        };
        {
            let (mut output, session) = components(volume, device_id, client_id, quality)?;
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
        let (output, session) = components(volume, device_id, client_id, quality)?;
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

    pub fn preload(&self, track: &Track) {
        if let Some(uri) = playable(track).and_then(|s| SpotifyUri::from_uri(s).ok()) {
            self.player.preload(uri);
        }
    }

    fn load_context(
        &mut self,
        queue: &[Track],
        index: usize,
        position_ms: u32,
        playing: bool,
    ) -> Result<()> {
        let sp = self.connect.as_ref().context(crate::i18n::tr("Connect недоступен", "Connect unavailable"))?;
        let (start, uris) = context(queue, index);
        let end = start + uris.len();
        let request = LoadRequest::from_tracks(
            uris,
            LoadRequestOptions {
                start_playing: playing,
                seek_to: position_ms,
                playing_track: Some(PlayingTrack::Index((index - start) as u32)),
                ..Default::default()
            },
        );
        sp.load(request)?;
        self.queue_end = Some(end);
        Ok(())
    }

    pub fn edit_queue(
        &mut self,
        queue: &[Track],
        index: usize,
        position_ms: u32,
        playing: bool,
    ) -> Result<()> {
        if self.connected() && self.queue_end.is_some() {
            self.load_context(queue, index, position_ms, playing)?;
            // A context reload reports the current track again. It is not a
            // second play, even if the same URI occurs twice in the playlist.
            self.refreshing = true;
        }
        Ok(())
    }

    pub fn load(
        &mut self,
        queue: &[Track],
        index: usize,
        volume: f32,
        position_ms: u32,
    ) -> Result<()> {
        let Source::Spotify(uri) = &queue[index].source else {
            bail!("{}", crate::i18n::tr("Неверный источник", "Invalid source"))
        };
        let id = SpotifyUri::from_uri(uri).context(crate::i18n::tr("Неверная ссылка Spotify", "Invalid Spotify link"))?;
        while self.events.try_recv().is_ok() {}
        self.request_id = None;
        self.loading_track = None;
        self.active = true;
        self.refreshing = false;
        if let Some(sp) = &self.connect {
            if sp.activate().is_ok() && self.load_context(queue, index, position_ms, true).is_ok() {
                self.volume(volume);
                return Ok(());
            }
            self.connect = None;
        }
        self.volume(volume);
        self.queue_end = Some(index + 1);
        self.player.load(id, true, position_ms);
        Ok(())
    }
    pub fn stop(&mut self) {
        if let Some(c) = &self.connect {
            let _ = c.disconnect(true);
        }
        self.player.stop();
        self.active = false;
        self.request_id = None;
        self.loading_track = None;
        self.refreshing = false;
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
            .context(crate::i18n::tr("Connect недоступен", "Connect unavailable"))?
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
        self.session.shutdown();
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
            t.artist_links = artists
                .iter()
                .filter_map(|a| Some((a.name.clone(), a.id.to_uri().ok()?)))
                .collect();
            t.album = album.clone();
            t.album_artist = album_artists.join(", ");
            t.spotify_links = Some(Box::new(Links {
                artist: artists.first().and_then(|a| a.id.to_uri().ok()),
                ..Default::default()
            }));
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
