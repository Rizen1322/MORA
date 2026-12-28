//! An outbound bot connection. Only guilds and voice-state events are requested.
//! No message content, microphone, or incoming voice packets are used.
use super::{
    pipe::Tap,
    voice::{self, Id, id},
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap},
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    sync::{mpsc, watch},
    task::JoinHandle,
    time::{Instant, interval, timeout},
};
use tokio_tungstenite::{WebSocketStream, tungstenite::Message};

type Result<T> = std::result::Result<T, &'static str>;
const LOST: &str = "Соединение с Discord потеряно. Запустите бота заново.";
const VOICE_ERROR: &str =
    "Discord не открыл голосовое соединение. Проверьте права бота и доступ к сети.";

#[derive(Clone)]
pub(crate) struct Guild {
    pub name: String,
    pub channels: BTreeMap<Id, String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct Target {
    pub guild: Id,
    pub channel: Id,
}

#[derive(Clone, Default)]
pub(crate) struct State {
    pub profile: Option<(Id, String)>,
    pub guilds: BTreeMap<Id, Guild>,
    pub target: Option<Target>,
    pub listeners: usize,
    pub tap: Option<Arc<Tap>>,
    pub warning: Option<&'static str>,
    pub failed: Option<&'static str>,
}

impl State {
    pub fn contains(&self, target: Target) -> bool {
        self.guilds
            .get(&target.guild)
            .is_some_and(|g| g.channels.contains_key(&target.channel))
    }
}

pub(super) struct Client {
    pub status: watch::Receiver<State>,
    pub control: mpsc::UnboundedSender<Option<Target>>,
    worker: JoinHandle<()>,
}

impl Client {
    pub fn start(token: String) -> Self {
        let (control, rx) = mpsc::unbounded_channel();
        let (tx, status) = watch::channel(State::default());
        let worker = tokio::spawn(async move {
            let open =
                tokio_tungstenite::connect_async("wss://gateway.discord.gg/?v=10&encoding=json");
            let result = match timeout(Duration::from_secs(12), open).await {
                Ok(Ok((socket, _))) => run(socket, token, rx, &tx).await,
                _ => Err(crate::i18n::tr("Не удалось открыть Discord Gateway. Проверьте сеть.", "Could not open Discord Gateway. Check your network.")),
            };
            if let Err(message) = result {
                tx.send_replace(State {
                    failed: Some(message),
                    ..Default::default()
                });
            }
        });
        Self {
            control,
            status,
            worker,
        }
    }
}
impl Drop for Client {
    fn drop(&mut self) {
        if let Some(tap) = &self.status.borrow().tap {
            tap.stop();
        }
        self.worker.abort();
    }
}

#[derive(Default)]
struct Session {
    state: State,
    members: HashMap<(Id, Id), Id>,
    request: Option<voice::Request>,
    deadline: Option<Instant>,
    link: Option<voice::Link>,
}

impl Session {
    fn leave(&mut self, warning: Option<&'static str>) -> Option<Value> {
        if let Some(tap) = self.state.tap.take() {
            tap.stop();
        }
        self.link = None;
        self.deadline = None;
        self.request = None;
        self.state.listeners = 0;
        self.state.warning = warning;
        self.state.target.take().map(|t| voice_state(t.guild, None))
    }

    fn set_target(&mut self, target: Option<Target>) -> Option<Value> {
        let Some(target) = target else {
            return self.leave(None);
        };
        let &(bot, _) = self.state.profile.as_ref()?;
        if self.request.is_some() || !self.state.contains(target) {
            self.state.warning = Some(crate::i18n::tr("Выберите доступный голосовой канал.", "Choose an available voice channel."));
            return None;
        }
        self.state.warning = None;
        self.state.target = Some(target);
        self.count_listeners();
        self.request = Some(voice::Request::new(target.guild, target.channel, bot));
        self.deadline = Some(Instant::now() + Duration::from_secs(30));
        Some(voice_state(target.guild, Some(target.channel)))
    }

    fn member(&mut self, guild: Id, data: &Value) {
        if let Some(user) = id(&data["user_id"]) {
            if let Some(channel) = id(&data["channel_id"]) {
                self.members.insert((guild, user), channel);
            } else {
                self.members.remove(&(guild, user));
            }
        }
    }

    fn count_listeners(&mut self) {
        if let Some(t) = self.state.target
            && let Some((bot, _)) = &self.state.profile
        {
            self.state.listeners = self
                .members
                .iter()
                .filter(|((guild, user), channel)| {
                    *guild == t.guild && user != bot && **channel == t.channel
                })
                .count();
        }
    }

    fn dispatch(&mut self, event: &str, data: &Value) -> Result<Option<Value>> {
        match event {
            "READY" => {
                let user = &data["user"];
                let Some(bot) = id(&user["id"]).filter(|_| user["bot"] == true) else {
                    return Err(crate::i18n::tr("Нужен токен бота Discord, не токен пользователя.", "Enter a Discord bot token, not a user token."));
                };
                self.state.profile = Some((bot, name(user)));
            }
            "GUILD_CREATE" | "GUILD_UPDATE" | "GUILD_DELETE" => {
                let Some(guild) = id(&data["id"]) else {
                    return Ok(None);
                };
                if event == "GUILD_UPDATE" {
                    if let Some(g) = self.state.guilds.get_mut(&guild) {
                        g.name = name(data);
                    }
                } else {
                    self.members.retain(|(g, _), _| *g != guild);
                    self.state.guilds.remove(&guild);
                    if event == "GUILD_CREATE" && data["unavailable"] != true {
                        let mut channels = BTreeMap::new();
                        for c in data["channels"].as_array().into_iter().flatten() {
                            if c["type"] == 2
                                && let Some(channel) = id(&c["id"])
                            {
                                channels.insert(channel, name(c));
                            }
                        }
                        self.state.guilds.insert(
                            guild,
                            Guild {
                                name: name(data),
                                channels,
                            },
                        );
                        for m in data["voice_states"].as_array().into_iter().flatten() {
                            self.member(guild, m);
                        }
                    }
                }
            }
            "CHANNEL_CREATE" | "CHANNEL_UPDATE" | "CHANNEL_DELETE" => {
                if let Some(guild) =
                    id(&data["guild_id"]).and_then(|g| self.state.guilds.get_mut(&g))
                    && let Some(channel) = id(&data["id"])
                {
                    if event == "CHANNEL_DELETE" || data["type"] != 2 {
                        guild.channels.remove(&channel);
                    } else {
                        guild.channels.insert(channel, name(data));
                    }
                }
            }
            "VOICE_STATE_UPDATE" | "VOICE_SERVER_UPDATE" => {
                if event == "VOICE_STATE_UPDATE"
                    && let Some(guild) = id(&data["guild_id"])
                {
                    self.member(guild, data);
                }
                if let Some(request) = &mut self.request {
                    match request.update(event, data) {
                        Ok(Some(info)) if self.link.is_none() => {
                            self.link = Some(voice::Link::connect(info))
                        }
                        Err(warning) => return Ok(self.leave(Some(warning))),
                        _ => {}
                    }
                }
            }
            _ => {}
        }
        if self.state.target.is_some_and(|t| !self.state.contains(t)) {
            return Ok(self.leave(Some(crate::i18n::tr("Канал стал недоступен.", "Channel no longer available."))));
        }
        self.count_listeners();
        Ok(None)
    }
}

fn name(v: &Value) -> String {
    v["name"]
        .as_str()
        .or_else(|| v["username"].as_str())
        .unwrap_or("Discord")
        .chars()
        .take(100)
        .collect()
}

fn voice_state(guild: Id, channel: Option<Id>) -> Value {
    json!({"op":4,"d":{"guild_id":guild.to_string(), "channel_id":channel.map(|id|id.to_string()),"self_mute":false,"self_deaf":true}})
}

fn decode(
    message: Option<std::result::Result<Message, tokio_tungstenite::tungstenite::Error>>,
) -> Result<Option<Value>> {
    match message {
        Some(Ok(Message::Text(text))) => serde_json::from_str(&text)
            .map(Some)
            .map_err(|_| crate::i18n::tr("Неверный ответ Discord", "Invalid Discord response")),
        Some(Ok(Message::Close(Some(frame)))) if u16::from(frame.code) == 4004 => {
            Err(crate::i18n::tr("Токен бота Discord отклонён.", "Discord rejected the bot token."))
        }
        Some(Ok(Message::Ping(_) | Message::Pong(_))) => Ok(None),
        _ => Err(crate::i18n::label(LOST)),
    }
}

async fn send<S: AsyncRead + AsyncWrite + Unpin>(
    socket: &mut WebSocketStream<S>,
    v: Value,
) -> Result<()> {
    timeout(
        Duration::from_secs(8),
        socket.send(Message::Text(v.to_string().into())),
    )
    .await
    .map_err(|_| crate::i18n::label(LOST))?
    .map_err(|_| crate::i18n::label(LOST))
}

async fn run<S: AsyncRead + AsyncWrite + Unpin>(
    mut socket: WebSocketStream<S>,
    token: String,
    mut commands: mpsc::UnboundedReceiver<Option<Target>>,
    updates: &watch::Sender<State>,
) -> Result<()> {
    let hello = decode(
        timeout(Duration::from_secs(12), socket.next())
            .await
            .map_err(|_| crate::i18n::label(LOST))?,
    )?
    .filter(|s| s["op"] == 10)
    .ok_or(crate::i18n::label(LOST))?;
    let period = hello["d"]["heartbeat_interval"]
        .as_u64()
        .filter(|n| (1000..=120_000).contains(n))
        .ok_or(crate::i18n::label(LOST))?;
    let mut heartbeat = interval(Duration::from_millis(period));
    heartbeat.tick().await;
    send(
        &mut socket,
        json!({"op":2,"d":{"token":token, "intents":129,
        "properties":{"os":std::env::consts::OS,"browser":"MORA","device":"MORA"}}}),
    )
    .await?;
    let mut sequence = None;
    let mut ack = true;
    let mut state = Session::default();
    let mut guard = interval(Duration::from_secs(1));
    let ready_by = Instant::now() + Duration::from_secs(20);
    loop {
        let response = tokio::select! {
            command = commands.recv() => {
                let Some(target) = command else {return Ok(())};
                state.set_target(target)
            }
            tap = async {
                if let Some(link) = &mut state.link {link.ready.recv().await} else {std::future::pending().await}
            } => {
                if let Some(tap) = tap {
                    state.state.tap = Some(tap);
                    state.deadline = None;
                    None
                } else {
                    state.leave(Some(crate::i18n::label(VOICE_ERROR)))
                }
            }
            _ = guard.tick() => {
                if state.state.profile.is_none() && Instant::now() >= ready_by {return Err(crate::i18n::label(LOST));}
                if state.deadline.is_some_and(|t|Instant::now()>=t) {
                    state.leave(Some(crate::i18n::label(VOICE_ERROR)))
                } else {continue}
            }
            _ = heartbeat.tick() => {
                if !ack {return Err(crate::i18n::label(LOST))}
                ack = false;
                send(&mut socket, json!({"op":1,"d":sequence})).await?;
                continue;
            }
            raw = socket.next() => {
                let Some(packet) = decode(raw)? else {continue};
                match packet["op"].as_u64() {
                    Some(0) => {
                        sequence = packet["s"].as_u64().or(sequence);
                        let event = packet["t"].as_str().unwrap_or_default();
                        state.dispatch(event, &packet["d"])?
                    }
                    Some(1) => {
                        send(&mut socket,json!({"op":1,"d":sequence})).await?;
                        continue;
                    }
                    Some(11) => {ack = true; continue;}
                    Some(7 | 9) => return Err(crate::i18n::label(LOST)),
                    _ => continue,
                }
            }
        };
        updates.send_replace(state.state.clone());
        if let Some(v) = response {
            send(&mut socket, v).await?;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio_tungstenite::tungstenite::protocol::Role;

    #[tokio::test]
    async fn gateway_only_requests_voice_after_an_explicit_join_and_leaves_on_move() {
        let (a, b) = tokio::io::duplex(16_384);
        let socket = WebSocketStream::from_raw_socket(a, Role::Client, None).await;
        let mut server = WebSocketStream::from_raw_socket(b, Role::Server, None).await;
        let (tx, mut states) = watch::channel(State::default());
        let (cmd, rx) = mpsc::unbounded_channel();
        let worker = tokio::spawn(async move { run(socket, "fixture".into(), rx, &tx).await });
        timeout(Duration::from_secs(3),async {
            send(&mut server,json!({"op":10,"d":{"heartbeat_interval":40000}})).await.unwrap();
            let identify = decode(server.next().await).unwrap().unwrap();
            assert_eq!(identify["op"],2);
            assert_eq!(identify["d"]["intents"],129);
            send(&mut server,json!({"op":0,"s":1,"t":"READY","d":{"user":{"bot":true,"id":"9","username":"fixture"}}})).await.unwrap();
            send(&mut server,json!({"op":0,"s":2,"t":"GUILD_CREATE","d":{"id":"11","name":"Server",
                "channels":[{"id":"12","type":0,"name":"text"},{"id":"13","type":2,"name":"voice"}],
                "voice_states":[{"user_id":"21","channel_id":"13"},{"user_id":"22","channel_id":"13"}]
            }})).await.unwrap();
            let target = Target{guild:"11".parse().unwrap(),channel:"13".parse().unwrap()};
            {
                let ready = states.wait_for(|s|s.contains(target)).await.unwrap();
                assert!(ready.tap.is_none() && ready.target.is_none());
                assert_eq!(ready.guilds[&target.guild].channels.len(),1);
                assert_eq!(ready.profile.as_ref().unwrap().1,"fixture");
            }
            // The very next outgoing message must be the requested heartbeat, not a join.
            send(&mut server,json!({"op":1})).await.unwrap();
            assert_eq!(decode(server.next().await).unwrap().unwrap(),json!({"op":1,"d":2}));
            cmd.send(Some(target)).unwrap();
            let join = decode(server.next().await).unwrap().unwrap();
            assert_eq!(join["op"],4);
            assert_eq!(join["d"]["channel_id"],"13");
            assert_eq!(join["d"]["self_deaf"],true);
            assert_eq!(states.wait_for(|s|s.target.is_some()).await.unwrap().listeners,2);
            send(&mut server,json!({"op":0,"s":3,"t":"VOICE_STATE_UPDATE","d":{"user_id":"9","guild_id":"11","channel_id":"14"}})).await.unwrap();
            let leave = decode(server.next().await).unwrap().unwrap();
            assert_eq!(leave["op"],4);
            assert_eq!(leave["d"]["channel_id"],Value::Null);
            assert!(states.wait_for(|s|s.target.is_none()).await.unwrap().warning.is_some());
            cmd.send(Some(target)).unwrap();
            assert_eq!(decode(server.next().await).unwrap().unwrap()["d"]["channel_id"],"13");
            cmd.send(None).unwrap();
            assert_eq!(decode(server.next().await).unwrap().unwrap()["d"]["channel_id"], Value::Null);
            drop(cmd);
            worker.await.unwrap().unwrap();
        }).await.unwrap();
    }

    #[test]
    fn rejects_user_accounts_and_missing_voice_channels() {
        let mut session = Session::default();
        assert!(
            session
                .dispatch("READY", &json!({"user":{"id":"1","bot":false}}))
                .is_err()
        );
        let target = Target {
            guild: "4".parse().unwrap(),
            channel: "5".parse().unwrap(),
        };
        assert!(session.set_target(Some(target)).is_none());
        session
            .dispatch("READY", &json!({"user":{"id":"1","bot":true}}))
            .unwrap();
        assert!(session.set_target(Some(target)).is_none());
        assert!(session.request.is_none());
    }
}
