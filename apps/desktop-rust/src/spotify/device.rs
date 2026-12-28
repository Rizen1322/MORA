//! Control an explicitly selected Connect device using the account's Web API.
//! The actor serializes commands so fast pause/seek/play changes keep order.
use super::{Api, api::Access, catalog::track};
use crate::library::Track;
use anyhow::{Context, Result, bail};
use reqwest::Method;
use serde_json::json;
use std::{sync::mpsc, time::Duration};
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
            "Нужен трек или выпуск Spotify"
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
            "Очередь Spotify изменилась"
        );
        Ok(value["queue"]
            .as_array()
            .context("Нет очереди Spotify")?
            .iter()
            .filter_map(|v| track(v, None))
            .collect())
    }
    pub async fn devices(&self) -> Result<Vec<Device>> {
        let data = self.get("me/player/devices", &[]).await?;
        Ok(data["devices"]
            .as_array()
            .context("Нет устройств Spotify")?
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
            } => (
                "play",
                None,
                Some(json!({"uris":uris,"offset":{"position":index},"position_ms":position_ms})),
            ),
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

pub struct Remote {
    pub device: Device,
    pub events: mpsc::Receiver<Result<State, String>>,
    tx: channel::UnboundedSender<Control>,
    task: JoinHandle<()>,
}
impl Drop for Remote {
    fn drop(&mut self) {
        self.task.abort();
    }
}
impl Remote {
    pub fn select(api: Api, device: Device, play: bool) -> Self {
        let (tx, rx) = channel::unbounded_channel();
        let (out, events) = mpsc::channel();
        let target = device.clone();
        let task = tokio::spawn(async move {
            if let Err(e) = monitor(&api, target, play, rx, &out).await {
                let _ = out.send(Err(e.to_string()));
            }
        });
        Self {
            device,
            events,
            tx,
            task,
        }
    }
    pub fn command(&self, cmd: Control) {
        let _ = self.tx.send(cmd);
    }
}
async fn monitor(
    api: &Api,
    device: Device,
    play: bool,
    mut rx: channel::UnboundedReceiver<Control>,
    out: &mpsc::Sender<Result<State, String>>,
) -> Result<()> {
    if !device.active {
        api.transfer(&device, play).await?;
    }
    let mut timer = interval(Duration::from_secs(4));
    timer.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut missed = 0;
    let mut delayed = None;
    loop {
        let mut cmd = if let Some(cmd) = delayed.take() {
            cmd
        } else {
            tokio::select! {
                Some(cmd)=rx.recv()=>cmd,
                _=timer.tick()=>{
                    match api.state(&device.id).await {
                        Ok(Some(state))=>{
                            missed=0;
                            if out.send(Ok(state)).is_err(){break;}
                        }
                        Ok(None)=>{
                            missed+=1;
                            if missed>=3{bail!("Воспроизведение на выбранном устройстве завершено");}
                        }
                        Err(e)=>match e.downcast_ref::<Access>() {
                            Some(Access::Limited(delay) | Access::Quota(delay))=>timer.reset_after(Duration::from_secs((*delay).into())),
                            Some(Access::Unavailable | Access::TimedOut) if missed<2=>{missed+=1;}
                            _=>return Err(e),
                        }
                    }
                    continue;
                }
            }
        };
        while matches!(cmd, Control::Seek(_) | Control::Volume(_)) {
            let Ok(new) = rx.try_recv() else { break };
            if std::mem::discriminant(&cmd) != std::mem::discriminant(&new) {
                delayed = Some(new);
                break;
            }
            cmd = new;
        }
        api.send(&device.id, cmd).await?;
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
