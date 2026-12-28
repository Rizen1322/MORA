use super::pipe::{self, Tap};
use serde_json::Value;
use songbird::{ConnectionInfo, CoreEvent, Driver, Event, EventContext, EventHandler, TrackEvent};
use std::num::NonZeroU64;
use std::sync::Arc;
use std::time::Duration;
use tokio::{
    sync::{Notify, mpsc},
    task::JoinHandle,
    time::timeout,
};

pub(crate) type Id = NonZeroU64;
pub(super) fn id(value: &Value) -> Option<Id> {
    value.as_str()?.parse().ok()
}

// Discord can send either half of the handshake first. A move, a kick, or
// a missing endpoint must stop the local stream instead of following a move.
pub(super) struct Request {
    pub guild: Id,
    pub channel: Id,
    bot: Id,
    session: Option<String>,
    server: Option<(String, String)>,
}

impl Request {
    pub fn new(guild: Id, channel: Id, bot: Id) -> Self {
        Self {
            guild,
            channel,
            bot,
            session: None,
            server: None,
        }
    }

    pub fn update(
        &mut self,
        event: &str,
        data: &Value,
    ) -> Result<Option<ConnectionInfo>, &'static str> {
        if id(&data["guild_id"]) != Some(self.guild) {
            return Ok(None);
        }
        match event {
            "VOICE_STATE_UPDATE" if id(&data["user_id"]) == Some(self.bot) => {
                if id(&data["channel_id"]) != Some(self.channel) || data["mute"] == true {
                    return Err(crate::i18n::tr("Discord отключил или переместил бота. Выберите канал заново.", "Discord disconnected or moved the bot. Choose a channel again."));
                }
                let session = data["session_id"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .ok_or(crate::i18n::tr("Discord не вернул голосовую сессию", "Discord returned no voice session"))?;
                if self.session.as_deref().is_some_and(|s| s != session) {
                    return Err(crate::i18n::tr("Голосовая сессия изменилась. Войдите в канал заново.", "Voice session changed. Rejoin the channel."));
                }
                self.session = Some(session.into());
            }
            "VOICE_SERVER_UPDATE" => {
                if self.server.is_some() {
                    return Err(crate::i18n::tr("Сервер голосового канала изменился. Войдите в канал заново.", "Voice server changed. Rejoin the channel."));
                }
                let host = data["endpoint"].as_str().unwrap_or_default();
                let host = host.strip_suffix(":443").unwrap_or(host);
                if !(host.ends_with(".discord.media") || host.ends_with(".discord.gg"))
                    || host.split('.').any(|p| {
                        p.is_empty() || !p.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                    })
                {
                    return Err(crate::i18n::tr("Нет доступного голосового сервера Discord", "No Discord voice server available"));
                }
                let token = data["token"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .ok_or(crate::i18n::tr("Discord не вернул ключ голосового соединения", "Discord returned no voice key"))?;
                self.server = Some((host.into(), token.into()));
            }
            _ => return Ok(None),
        }
        let (Some((endpoint, token)), Some(session_id)) = (&self.server, &self.session) else {
            return Ok(None);
        };
        Ok(Some(ConnectionInfo {
            guild_id: self.guild.into(),
            channel_id: self.channel.into(),
            user_id: self.bot.into(),
            endpoint: endpoint.clone(),
            token: token.clone(),
            session_id: session_id.clone(),
        }))
    }
}

struct Lost(Arc<Notify>);
#[async_trait::async_trait]
impl EventHandler for Lost {
    async fn act(&self, _: &EventContext<'_>) -> Option<Event> {
        self.0.notify_one();
        None
    }
}

struct Output {
    driver: Driver,
    tap: Arc<Tap>,
}
impl Drop for Output {
    fn drop(&mut self) {
        self.tap.stop();
        self.driver.stop();
        self.driver.leave();
    }
}

pub(super) struct Link {
    task: JoinHandle<()>,
    pub ready: mpsc::Receiver<Arc<Tap>>,
}

impl Link {
    pub fn connect(info: ConnectionInfo) -> Self {
        let (tx, ready) = mpsc::channel(1);
        let task = tokio::spawn(async move {
            let (tap, input) = pipe::input();
            let mut output = Output {
                driver: Driver::new(Default::default()),
                tap,
            };
            let lost = Arc::new(Notify::new());
            for event in [
                Event::Core(CoreEvent::DriverDisconnect),
                Event::Track(TrackEvent::Error),
                Event::Track(TrackEvent::End),
            ] {
                output.driver.add_global_event(event, Lost(lost.clone()));
            }
            if !matches!(
                timeout(Duration::from_secs(20), output.driver.connect(info)).await,
                Ok(Ok(()))
            ) {
                return;
            }
            output.driver.play_only_input(input);
            if tx.send(output.tap.clone()).await.is_ok() {
                tokio::select! {
                    _=lost.notified()=>{},
                    _=tx.closed()=>{},
                }
            }
        });
        Self { task, ready }
    }
}

impl Drop for Link {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn request() -> Request {
        Request::new(
            1.try_into().unwrap(),
            2.try_into().unwrap(),
            3.try_into().unwrap(),
        )
    }

    #[test]
    fn only_a_matching_explicit_join_produces_a_voice_configuration() {
        let state = json!({"user_id":"3","guild_id":"1","channel_id":"2","session_id":"fixture"});
        let server = json!({"guild_id":"1","endpoint":"fixture.discord.media:443","token":"dummy"});
        let a = ("VOICE_STATE_UPDATE", &state);
        let b = ("VOICE_SERVER_UPDATE", &server);
        for (first, second) in [(a, b), (b, a)] {
            let mut req = request();
            assert!(
                req.update("VOICE_STATE_UPDATE", &json!({"guild_id":"1","user_id":"4"}))
                    .unwrap()
                    .is_none()
            );
            assert!(
                req.update("VOICE_SERVER_UPDATE", &json!({"guild_id":"9"}))
                    .unwrap()
                    .is_none()
            );
            assert!(req.update(first.0, first.1).unwrap().is_none());
            let info = req.update(second.0, second.1).unwrap().unwrap();
            assert_eq!(info.endpoint, "fixture.discord.media");
            assert_eq!(info.session_id, "fixture");
            assert!(
                req.update(
                    "VOICE_STATE_UPDATE",
                    &json!({"guild_id":"1","user_id":"3","channel_id":"8"})
                )
                .is_err()
            );
        }
        for bad in [
            "127.0.0.1",
            "bad.org",
            "127.0.0.1/x.discord.media",
            "x.discord.media:80",
            "evil.com@x.discord.media",
        ] {
            assert!(
                request()
                    .update(
                        "VOICE_SERVER_UPDATE",
                        &json!({"guild_id":"1","endpoint":bad,"token":"dummy"})
                    )
                    .is_err()
            );
        }
    }
}
