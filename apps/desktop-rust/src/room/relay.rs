use super::*;
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};

pub const DEFAULT_RELAY: &str = "https://mora-listen-relay.morarelay.workers.dev";
pub const DEFAULT_LOCAL: &str = "http://127.0.0.1:38765";

pub fn valid_code(code: &str) -> bool {
    (4..=10).contains(&code.len()) && code.bytes().all(|c| c.is_ascii_alphanumeric())
}

pub(super) fn is_lan_or_vpn(ip: std::net::Ipv4Addr) -> bool {
    let o = ip.octets();
    ip.is_loopback()
        || ip.is_private()
        || o[0] == 26 // Radmin VPN (26.0.0.0/8)
        || o[0] == 25 // Hamachi (25.0.0.0/8)
        || (o[0] == 100 && (64..=127).contains(&o[1])) // Tailscale / CGNAT (100.64.0.0/10)
}

#[derive(Clone)]
pub(super) struct Relay {
    base: String,
    client: Client,
    pub member_token: Option<String>,
}

impl Relay {
    pub(super) fn new(input: &str, local: bool) -> Result<Self, String> {
        let input = input.trim().trim_end_matches('/');
        let raw = if input.contains("://") {
            input.to_string()
        } else if local {
            format!("http://{input}")
        } else {
            format!("https://{input}")
        };
        let bad = crate::i18n::tr("Проверьте адрес сервера комнаты.", "Check the room server URL.");
        let url = Url::parse(&raw).map_err(|_| bad)?;
        let host = url.host_str().ok_or(bad)?;
        let private = host == "localhost"
            || host == "[::1]"
            || host
                .parse::<std::net::Ipv4Addr>()
                .is_ok_and(is_lan_or_vpn);
        if (!local && url.scheme() != "https")
            || (local && (!private || !matches!(url.scheme(), "http" | "https")))
            || !url.username().is_empty()
            || url.password().is_some()
            || url.fragment().is_some()
            || url.query().is_some()
        {
            return Err(bad.into());
        }
        static RELAY_CLIENT: std::sync::OnceLock<Client> = std::sync::OnceLock::new();
        static LAN_CLIENT: std::sync::OnceLock<Client> = std::sync::OnceLock::new();
        let slot = if local { &LAN_CLIENT } else { &RELAY_CLIENT };
        let client = if let Some(c) = slot.get() {
            c.clone()
        } else {
            let builder = Client::builder();
            let builder = if local {
                builder.no_proxy().connect_timeout(Duration::from_secs(3))
            } else {
                builder.connect_timeout(Duration::from_secs(5))
            };
            let built = builder
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(12))
                .build()
                .map_err(|_| bad)?;
            let _ = slot.set(built.clone());
            built
        };
        Ok(Self {
            base: url.as_str().trim_end_matches('/').to_owned(),
            client,
            member_token: None,
        })
    }

    pub(super) async fn request(&self, call: Call) -> Result<Reply, Failure> {
        let url = format!("{}/room/{}", self.base, call.path);
        let req = if let Some(body) = call.body {
            self.client.post(url).json(&body)
        } else {
            self.client.get(url).query(&[("memberId", call.member_id)])
        };
        let req = if let Some(token) = &self.member_token {
            req.header("X-Mora-Member", token)
        } else {
            req
        };
        let start = now();
        let mut res = req.send().await.map_err(|_| Failure::Network)?;
        if !res.status().is_success() {
            return Err(Failure::Status(res.status().as_u16()));
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = res.chunk().await.map_err(|_| Failure::Network)? {
            if bytes.len() + chunk.len() > 1024 * 1024 {
                return Err(Failure::Invalid);
            }
            bytes.extend_from_slice(&chunk);
        }
        let mut reply: Reply = serde_json::from_slice(&bytes).map_err(|_| Failure::Invalid)?;
        reply.rtt_ms = (now() - start).clamp(0, 12000);
        if let Some(server) = reply.server_now {
            reply.offset = server
                .checked_sub(start + reply.rtt_ms / 2)
                .filter(|x| x.unsigned_abs() <= 86400000);
        }
        Ok(reply)
    }
}

pub(super) struct Call {
    pub path: String,
    pub member_id: String,
    pub body: Option<Value>,
}

#[derive(Debug)]
pub(super) enum Failure {
    Network,
    Status(u16),
    Invalid,
}

impl Failure {
    pub fn message(&self) -> &'static str {
        match self {
            Self::Network => crate::i18n::tr("Не удалось подключиться к серверу комнаты.", "Could not connect to room server."),
            Self::Status(403) => crate::i18n::tr("Комната закрыта или недостаточно прав.", "Room closed or insufficient permissions."),
            Self::Status(404) => crate::i18n::tr("Комната не найдена или уже закрыта.", "Room not found or already closed."),
            Self::Status(429) => crate::i18n::tr("Слишком много запросов. Попробуйте позже.", "Too many requests. Try again later."),
            Self::Status(_) => crate::i18n::tr("Не удалось выполнить действие в комнате.", "Room action failed."),
            Self::Invalid => crate::i18n::tr("Сервер комнаты вернул неполные данные.", "Room server returned incomplete data."),
        }
    }
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Reply {
    pub room: Option<View>,
    pub member_id: Option<String>,
    pub member_token: Option<String>,
    pub host_token: Option<String>,
    pub claimed_host_token: Option<String>,
    pub server_now: Option<i64>,
    pub fast_path: bool,
    #[serde(skip)]
    pub rtt_ms: i64,
    #[serde(skip)]
    pub offset: Option<i64>,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct View {
    pub code: String,
    pub open: Option<bool>,
    pub dj_mode: String,
    pub members: Vec<Member>,
    pub queue: Vec<Item>,
    pub reactions: Vec<Reaction>,
    pub messages: Vec<Message>,
    pub skip_votes: Votes,
    pub pending_command: Option<Command>,
    pub next_track: Option<Song>,
    pub upcoming: Vec<Song>,
    pub playback: Playing,
    pub shared_wave: bool,
}
#[derive(Deserialize, Serialize)]
pub struct Member {
    pub id: String,
    pub name: String,
}
#[derive(Deserialize, Serialize)]
pub struct Reaction {
    pub emoji: String,
    pub from: String,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub from: String,
    pub text: String,
    pub at: i64,
    pub member_id: Option<String>,
}
#[derive(Default, Deserialize, Serialize)]
pub struct Votes {
    pub voters: Vec<String>,
}
#[derive(Deserialize, Serialize)]
pub struct Command {
    pub seq: u64,
    #[serde(rename = "type")]
    pub kind: String,
    pub index: Option<usize>,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub id: String,
    pub added_by: String,
    pub added_by_id: Option<String>,
    #[serde(flatten)]
    pub song: Song,
}
#[derive(Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Playing {
    pub playing: bool,
    pub position_sec: f32,
    pub speed: Option<f32>,
    pub updated_at: i64,
    #[serde(flatten)]
    pub song: Song,
}
#[derive(Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Song {
    pub title: String,
    pub artist: String,
    pub source: Option<String>,
    pub external_id: Option<String>,
    pub album: String,
    pub duration: Option<f32>,
    #[serde(alias = "coverUrl", alias = "cover")]
    pub cover_url: Option<String>,
}
