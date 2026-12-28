//! Control an explicitly selected Connect device using the account's Web API.
//! The actor serializes commands so fast pause/seek/play changes keep order.
use super::{Api, api::Access, catalog::track};
use crate::library::Track;
use anyhow::{Context, Result, bail};
use reqwest::Method;
use serde_json::json;
use std::{
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
        mpsc,
    },
    time::Duration,
};
use tokio::{
    sync::mpsc as channel,
    task::JoinHandle,
    time::{MissedTickBehavior, interval},
};

#[derive(Clone)]
pub struct Device {
    pub id: String,
    pub name: String,
    pub active: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Repeat {
    #[default]
    Off,
    All,
    One,
}

pub enum Control {
    Load {
        uris: Vec<String>,
        index: usize,
        position_ms: u32,
    },
    Pause(bool),
    Step(bool),
    Seek(u32),
    Volume(u8),
    Shuffle(bool),
    Repeat(Repeat),
}

pub struct State {
    pub item: Track,
    pub playing: bool,
    pub pos: f32,
    pub volume: Option<f32>,
    pub shuffle: bool,
    pub repeat: Repeat,
}

impl Api {
    pub async fn enqueue(&self, device: &str, uri: &str) -> Result<()> {
        anyhow::ensure!(
            !device.is_empty() && super::valid_playback_uri(uri),
            "{}", crate::i18n::tr("Нужен трек или выпуск Spotify", "Choose a Spotify track or episode")
        );
        let mut url = self.url("me/player/queue")?;
        url.query_pairs_mut()
            .append_pair("device_id", device)
            .append_pair("uri", uri);
        self.request(Method::POST, url, None).await?;
        Ok(())
    }

    pub async fn upcoming(&self, current: &str) -> Result<Vec<Track>> {
        let value = self.get("me/player/queue", &[]).await?;
        // The API queue belongs to the active device and may already have changed.
        anyhow::ensure!(
            value["currently_playing"]["uri"] == current,
            "{}", crate::i18n::tr("Очередь Spotify изменилась", "Spotify queue changed")
        );
        Ok(value["queue"]
            .as_array()
            .context(crate::i18n::tr("Нет очереди Spotify", "No Spotify queue"))?
            .iter()
            .filter_map(|v| track(v, None))
            .collect())
    }
    pub async fn devices(&self) -> Result<Vec<Device>> {
        let data = self.get("me/player/devices", &[]).await?;
        Ok(data["devices"]
            .as_array()
            .context(crate::i18n::tr("Нет устройств Spotify", "No Spotify devices"))?
            .iter()
            .filter(|v| v["is_restricted"] != true)
            .filter_map(|v| {
                let id = v["id"].as_str()?.trim();
                (!id.is_empty()).then(|| Device {
                    id: id.into(),
                    name: v["name"].as_str().unwrap_or("Spotify").into(),
                    active: v["is_active"] == true,
                })
            })
            .collect())
    }

    async fn transfer(&self, device: &Device, play: bool) -> Result<()> {
        self.request(
            Method::PUT,
            self.url("me/player")?,
            Some(json!({"device_ids":[device.id],"play":play})),
        )
        .await?;
        Ok(())
    }

    async fn send(&self, id: &str, cmd: Control) -> Result<()> {
        let (endpoint, param, body) = match cmd {
            Control::Load {
                uris,
                index,
                position_ms,
            } => {
                // Web API supports offset only for album/playlist context_uri.
                let songs = uris
                    .get(index..)
                    .filter(|s| !s.is_empty())
                    .context(crate::i18n::tr("Не выбран трек Spotify", "No Spotify track selected"))?;
                anyhow::ensure!(
                    songs.iter().all(|u| super::valid_playback_uri(u)),
                    "{}", crate::i18n::tr("Неверная ссылка Spotify", "Invalid Spotify link")
                );
                (
                    "play",
                    None,
                    Some(json!({"uris":songs, "position_ms":position_ms})),
                )
            }
            Control::Pause(p) => (if p { "pause" } else { "play" }, None, None),
            Control::Step(next) => (if next { "next" } else { "previous" }, None, None),
            Control::Seek(ms) => ("seek", Some(("position_ms", ms.to_string())), None),
            Control::Volume(value) => (
                "volume",
                Some(("volume_percent", value.min(100).to_string())),
                None,
            ),
            Control::Shuffle(enabled) => ("shuffle", Some(("state", enabled.to_string())), None),
            Control::Repeat(mode) => (
                "repeat",
                Some((
                    "state",
                    match mode {
                        Repeat::Off => "off",
                        Repeat::All => "context",
                        Repeat::One => "track",
                    }
                    .into(),
                )),
                None,
            ),
        };
        let method = if matches!(endpoint, "next" | "previous") {
            Method::POST
        } else {
            Method::PUT
        };
        let mut url = self.url(&format!("me/player/{endpoint}"))?;
        url.query_pairs_mut().append_pair("device_id", id);
        if let Some((key, value)) = param {
            url.query_pairs_mut().append_pair(key, &value);
        }
        self.request(method, url, body).await?;
        Ok(())
    }
    async fn state(&self, id: &str) -> Result<Option<State>> {
        let data = self
            .get("me/player", &[("additional_types", "track,episode")])
            .await?;
        if data.is_null() || data["device"]["id"] != id {
            return Ok(None);
        }
        let Some(item) = track(&data["item"], None) else {
            return Ok(None);
        };
        Ok(Some(State {
            item,
            playing: data["is_playing"] == true,
            pos: data["progress_ms"].as_u64().unwrap_or_default() as f32 / 1000.,
            volume: data["device"]["volume_percent"]
                .as_u64()
                .map(|n| n.min(100) as f32 / 100.),
            shuffle: data["shuffle_state"] == true,
            repeat: match data["repeat_state"].as_str() {
                Some("track") => Repeat::One,
                Some("context") => Repeat::All,
                _ => Repeat::Off,
            },
        }))
    }
}

#[derive(Debug)]
pub(crate) enum Failure {
    Command(String),
    Start(String),
    Disconnected(String),
}

struct Request {
    generation: u64,
    // None detaches the UI from this device without transferring the session.
    control: Option<Control>,
}

type Event = (u64, Result<State, Failure>);

pub struct Remote {
    pub device: Device,
    events: mpsc::Receiver<Event>,
    generation: Arc<AtomicU64>,
    tx: channel::UnboundedSender<Request>,
    task: JoinHandle<()>,
}
impl Drop for Remote {
    fn drop(&mut self) {
        self.task.abort();
    }
}
impl Remote {
    pub fn select(api: Api, device: Device, play: bool) -> Self {
        Self::spawn(api, device, Some(play))
    }

    /// The first Load targets the device directly. Transferring beforehand
    /// would briefly resume its old session and race the selected song.
    pub fn for_playback(api: Api, device: Device) -> Self {
        Self::spawn(api, device, None)
    }

    fn spawn(api: Api, device: Device, transfer: Option<bool>) -> Self {
        let (tx, rx) = channel::unbounded_channel();
        let (out, events) = mpsc::channel();
        let target = device.clone();
        let generation = Arc::new(AtomicU64::new(0));
        let latest = generation.clone();
        let task = tokio::spawn(async move {
            if let Err(e) = monitor(&api, target, transfer, rx, &out, &latest).await {
                let _ = out.send((
                    latest.load(Ordering::Acquire),
                    Err(Failure::Disconnected(e.to_string())),
                ));
            }
        });
        Self {
            device,
            events,
            generation,
            tx,
            task,
        }
    }

    pub(crate) fn next_event(&self) -> Option<Result<State, Failure>> {
        while let Ok((generation, event)) = self.events.try_recv() {
            if generation == self.generation.load(Ordering::Acquire)
                || matches!(event, Err(Failure::Disconnected(_)))
            {
                return Some(event);
            }
        }
        None
    }

    pub fn command(&self, cmd: Control) {
        let generation = if matches!(cmd, Control::Load { .. }) {
            self.generation.fetch_add(1, Ordering::AcqRel) + 1
        } else {
            self.generation.load(Ordering::Acquire)
        };
        let _ = self.tx.send(Request {
            generation,
            control: Some(cmd),
        });
    }

    pub(crate) fn leave(&self, pause: bool) {
        let generation = self.generation.fetch_add(1, Ordering::AcqRel) + 1;
        if pause {
            self.command(Control::Pause(true));
        }
        let _ = self.tx.send(Request {
            generation,
            control: None,
        });
    }
}

async fn monitor(
    api: &Api,
    device: Device,
    transfer: Option<bool>,
    mut rx: channel::UnboundedReceiver<Request>,
    out: &mpsc::Sender<Event>,
    latest: &AtomicU64,
) -> Result<()> {
    if let Some(play) = transfer
        && !device.active
    {
        api.transfer(&device, play).await?;
    }
    let mut timer = interval(Duration::from_secs(4));
    timer.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut missed = 0;
    let mut delayed = None;
    let mut generation = 0;
    let mut expected: Option<String> = None;
    let mut polling = transfer.is_some();
    loop {
        // A slow read must never hold up a user's action. Writes remain serial
        // and are never automatically replayed after an uncertain result.
        let request = if let Some(req) = delayed.take() {
            req
        } else {
            tokio::select! {
                biased;
                cmd = rx.recv() => match cmd { Some(cmd) => cmd, None => break },
                result = async {
                    timer.tick().await;
                    if api.quota_exhausted() {
                        return None;
                    }
                    Some(api.state(&device.id).await)
                }, if polling => {
                    let Some(result) = result else {
                        polling = false;
                        continue;
                    };
                    match result {
                        Ok(Some(state)) if expected.as_ref().is_none_or(|uri| uri == &state.item.id) => {
                            missed = 0;
                            expected = None;
                            if out.send((generation, Ok(state))).is_err() { break; }
                        }
                        Ok(_) => {
                            missed += 1;
                            if expected.is_some() {
                                // Connect may still report the previous song after a successful PUT.
                                if missed >= 3 {
                                    polling = false;
                                    let _ = out.send((generation, Err(Failure::Start(
                                        crate::i18n::tr("Spotify Connect не подтвердил запуск выбранного трека. Проверьте устройство и повторите запуск.", "Spotify Connect did not confirm playback. Check the device and try again.").into()
                                    ))));
                                } else {
                                    timer.reset_after(Duration::from_secs(1));
                                }
                            } else if missed >= 3 {
                                bail!(crate::i18n::tr("Воспроизведение на выбранном устройстве завершено", "Playback ended on the selected device"));
                            }
                        }
                        Err(e) => match e.downcast_ref::<Access>() {
                            Some(Access::Limited(delay)) => timer.reset_after(Duration::from_secs((*delay).into())),
                            Some(Access::Quota(_)) => {
                                polling = false;
                                let _ = out.send((generation, Err(Failure::Command(e.to_string()))));
                            }
                            Some(Access::Unavailable | Access::TimedOut | Access::InvalidResponse(_)) if missed < 2 => {
                                // A single malformed status update must not tear down audible playback.
                                missed += 1;
                            }
                            _ => return Err(e),
                        }
                    }
                    continue;
                }
            }
        };
        let Some(mut cmd) = request.control else {
            polling = false;
            expected = None;
            continue;
        };
        if request.generation != latest.load(Ordering::Acquire)
            && matches!(cmd, Control::Load { .. })
        {
            continue;
        }
        generation = request.generation;
        while matches!(cmd, Control::Seek(_) | Control::Volume(_)) {
            let Ok(new) = rx.try_recv() else { break };
            if new.generation != generation
                || !new
                    .control
                    .as_ref()
                    .is_some_and(|c| std::mem::discriminant(&cmd) == std::mem::discriminant(c))
            {
                delayed = Some(new);
                break;
            }
            cmd = new.control.unwrap();
        }
        let load = matches!(cmd, Control::Load { .. });
        let step = matches!(cmd, Control::Step(_));
        let resume = matches!(cmd, Control::Pause(false));
        if let Control::Load { uris, index, .. } = &cmd {
            expected = uris.get(*index).cloned();
        } else if step {
            expected = None;
        }
        match api.send(&device.id, cmd).await {
            Ok(()) => {
                if load || step || resume {
                    polling = true;
                    missed = 0;
                }
                timer.reset_after(Duration::from_millis(500));
            }
            Err(e) => {
                match e.downcast_ref::<Access>() {
                    Some(Access::Missing) if load => bail!(
                        "{}", crate::i18n::tr("Spotify Connect не нашёл устройство (404). Откройте Spotify и повторите запуск.", "Spotify Connect could not find the device (404). Open Spotify and try again.")
                    ),
                    Some(Access::Unauthorized | Access::NotRegistered(_)) => return Err(e),
                    Some(Access::Quota(_)) => polling = false,
                    Some(Access::Limited(delay)) => {
                        timer.reset_after(Duration::from_secs((*delay).into()))
                    }
                    _ => {}
                }
                let failure = if load {
                    polling = false;
                    expected = None;
                    Failure::Start(e.to_string())
                } else {
                    Failure::Command(e.to_string())
                };
                if out.send((generation, Err(failure))).is_err() {
                    break;
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    #[tokio::test]
    async fn queue_is_scoped_to_the_active_context_and_validated_playable_items() {
        let uri = "spotify:track:0123456789012345678901";
        let t = json!({"name":"Example","uri":uri,"duration_ms":90000});
        let (api, server) = super::super::tests::fixture(vec![
            (204, Value::Null),
            (
                200,
                json!({"currently_playing":t,"queue":[t,{"uri":"invalid"},t]}),
            ),
            (
                200,
                json!({"currently_playing":{"uri":"other"},"queue":[t]}),
            ),
        ])
        .await;
        assert!(
            api.enqueue("d+1", "spotify:album:0123456789012345678901")
                .await
                .is_err()
        );
        api.enqueue("d+1", uri).await.unwrap();
        assert_eq!(api.upcoming(uri).await.unwrap().len(), 2);
        assert!(api.upcoming(uri).await.is_err());
        let requests = server.await.unwrap();
        assert!(
            requests[0]
                .starts_with("POST /v1/me/player/queue?device_id=d%2B1&uri=spotify%3Atrack%3A")
        );
    }
    #[tokio::test]
    async fn commands_target_only_the_selected_device() {
        let (api,server)=super::super::tests::fixture(vec![
            (200,json!({"devices":[{"id":"d+1","name":"Phone"},{"id":"x","is_restricted":true},{"id":null}]})),
            (204,Value::Null),(204,Value::Null),(204,Value::Null),
            (200,json!({"device":{"id":"different"},"is_playing":true})),
        ]).await;
        let devices = api.devices().await.unwrap();
        assert_eq!(devices.len(), 1);
        api.transfer(&devices[0], true).await.unwrap();
        api.send(&devices[0].id, Control::Seek(14000))
            .await
            .unwrap();
        api.send(&devices[0].id, Control::Step(true)).await.unwrap();
        assert!(api.state(&devices[0].id).await.unwrap().is_none());
        let requests = server.await.unwrap();
        assert!(requests[1].starts_with("PUT /v1/me/player "));
        assert!(requests[2].contains("seek?device_id=d%2B1&position_ms=14000"));
        assert!(requests[3].starts_with("POST /v1/me/player/next?device_id=d%2B1"));
    }
}
