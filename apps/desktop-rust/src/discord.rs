//! An opt-in local IPC connection. Only public artwork and display metadata
//! leave MORA. File paths and provider credentials never enter the activity.
#[cfg(feature = "discord-voice")]
pub(crate) mod bot;
mod ipc;
#[cfg(test)]
mod tests;

use crate::{Playback, store};
use serde::Serialize;
use serde_json::{Value, json};
use std::time::Duration;
use tokio::{sync::watch, task::JoinHandle};

// The MORA application does not currently have uploaded Rich Presence assets.
// Use the actual public icon instead of an unresolved asset key.
const LOGO: &str =
    "https://raw.githubusercontent.com/Rizen1322/MORA/main/apps/desktop/assets/icon.png";

#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub discord_rpc: bool,
    pub discord_logo_only: bool,
    pub discord_use_spotify: bool,
    pub discord_show_style: bool,
    pub discord_show_paused: bool,
    pub discord_show_timestamps: bool,
    pub discord_show_github: bool,
}

/// Only non-secret preferences survive a restart. Starting a bot and joining
/// a voice channel always require two separate actions in this session.
#[derive(Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VoiceSettings {
    pub guild_id: String,
    pub sync_with_mora: bool,
    pub mute_local_in_discord: bool,
    pub stay247: bool,
    pub volume: u8,
    pub saved_token: bool,
}
impl VoiceSettings {
    pub fn new(v: &Value) -> Self {
        Self {
            guild_id: v["guildId"]
                .as_str()
                .and_then(|id| id.parse::<std::num::NonZeroU64>().ok())
                .map(|id| id.to_string())
                .unwrap_or_default(),
            sync_with_mora: v["syncWithMora"] != false,
            mute_local_in_discord: v["muteLocalInDiscord"] == true,
            stay247: v["stay247"] == true,
            volume: v["volume"].as_u64().unwrap_or(100).min(150) as u8,
            saved_token: v["savedToken"] == true,
        }
    }
}

pub struct Presence {
    pub settings: Settings,
    sender: Option<watch::Sender<Value>>,
    status: watch::Receiver<&'static str>,
    worker: Option<JoinHandle<()>>,
}

impl Presence {
    pub fn new(v: &Value) -> Self {
        Self {
            settings: Settings {
                discord_rpc: v["discordRpc"] == true,
                discord_logo_only: v["discordLogoOnly"] == true,
                discord_use_spotify: v["discordUseSpotify"] == true,
                discord_show_style: v["discordShowStyle"] != false,
                discord_show_paused: v["discordShowPaused"] != false,
                discord_show_timestamps: v["discordShowTimestamps"] != false,
                discord_show_github: v["discordShowGithub"] != false,
            },
            sender: None,
            status: watch::channel("Discord отключён").1,
            worker: None,
        }
    }

    pub fn status(&self) -> &'static str {
        *self.status.borrow()
    }

    pub fn publish(&mut self, player: &Playback) {
        if !self.settings.discord_rpc {
            self.sender.take();
            return;
        }
        let next = activity(player, self.settings, store::now());
        if let Some(tx) = &self.sender {
            if !same(&tx.borrow(), &next) {
                tx.send_replace(next);
            }
        } else {
            let (tx, rx) = watch::channel(next);
            self.sender = Some(tx);
            let (status, updates) = watch::channel("Подключение к Discord…");
            self.status = updates;
            self.worker = Some(tokio::spawn(ipc::run(rx, status)));
        }
    }

    pub fn close(&mut self) {
        self.sender.take();
        if let Some(worker) = self.worker.take() {
            tokio::runtime::Handle::current()
                .block_on(tokio::time::timeout(Duration::from_millis(250), worker))
                .ok();
        }
    }
}

fn display(value: &str, fallback: &str) -> String {
    let v = value.trim();
    let mut s = if v.is_empty() { fallback } else { v }.to_owned();
    s.truncate(s.floor_char_boundary(128));
    if s.chars().count() == 1 {
        s.push(' ');
    }
    s
}

fn public_cover(raw: &str) -> Option<&str> {
    let url = reqwest::Url::parse(raw).ok()?;
    let host = url.host_str()?;
    let public = [
        "scdn.co",
        "spotifycdn.com",
        "ytimg.com",
        "ggpht.com",
        "googleusercontent.com",
        "sndcdn.com",
        "avatars.yandex.net",
        "avatars.mds.yandex.net",
        "avatars.yandex.ru",
    ]
    .iter()
    .any(|h| host == *h || host.ends_with(&format!(".{h}")));
    (public
        && url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && raw.len() <= 256)
        .then_some(raw)
}

pub(crate) fn style(plan: &Value) -> &str {
    plan["debug"]["djLab"]["name"]
        .as_str()
        .unwrap_or_else(|| match plan["method"].as_str() {
            Some("beatmatch_blend") => "Сведение по битам",
            Some("tempo_bridge") => "Мост темпа",
            Some("gapless") => "Бесшовный переход",
            Some("echo_out") => "Эхо-выход",
            Some("skip_fade") => "Быстрый переход",
            _ => "Кроссфейд",
        })
}

fn activity(p: &Playback, cfg: Settings, now: i64) -> Value {
    let Some(t) = p.current() else {
        return Value::Null;
    };
    if p.started == 0
        || p.dormant
        || p.audition.is_some()
        || p.paused && !cfg.discord_show_paused
        || cfg.discord_use_spotify && p.streaming()
    {
        return Value::Null;
    }
    let artist = display(&t.artist, "Неизвестный исполнитель");
    let state = if p.paused {
        display(&format!("{artist} · На паузе"), "")
    } else {
        artist
    };
    let label = if p.paused {
        "MORA · На паузе".to_owned()
    } else if cfg.discord_show_style
        && let Some(plan) = p.local.as_ref().and_then(|s| s.active_plan())
    {
        display(&format!("MORA AutoMix · {}", style(plan)), "")
    } else {
        "MORA".to_owned()
    };
    let assets = match t.cover.as_deref().and_then(public_cover) {
        Some(cover) if !cfg.discord_logo_only => {
            json!({"large_image":cover, "large_text":display(&t.album,"MORA"),
            "small_image":LOGO,"small_text":label})
        }
        _ => json!({"large_image":LOGO, "large_text":label}),
    };
    let mut value = json!({"type":2,"instance":false,"details":display(&t.title,"MORA"),
        "state":state,"assets":assets});
    if let Some(link) = crate::spotify::public_link(t) {
        value["details_url"] = json!(link);
        value["assets"]["large_url"] = json!(link);
    }
    if cfg.discord_show_timestamps && !p.paused && t.duration > 0. && t.duration.is_finite() {
        let s = &p.sound;
        let rate = if p.streaming() {
            1.
        } else {
            s.mode.map(|m| m.playback).unwrap_or(s.playback).speed
        };
        let duration = f64::from(t.duration);
        let pos = f64::from(p.pos).clamp(0., duration);
        let start = (now as f64 / 1000. - pos / rate).floor() as i64;
        let end = start.saturating_add(((duration / rate).round() as i64).max(1));
        value["timestamps"] = json!({"start":start,"end":end});
    }
    if cfg.discord_show_github {
        value["buttons"] =
            json!([{"label":"MORA на GitHub","url":"https://github.com/Rizen1322/MORA"}]);
    }
    value
}

// Discord advances timestamps itself. Only a seek or real drift needs an update.
fn same(a: &Value, b: &Value) -> bool {
    ["details", "state", "assets", "buttons", "details_url"]
        .iter()
        .all(|&key| a[key] == b[key])
        && ["start", "end"].iter().all(|&key| {
            match (a["timestamps"][key].as_i64(), b["timestamps"][key].as_i64()) {
                (Some(t), Some(u)) => t.abs_diff(u) <= 2,
                (x, y) => x == y,
            }
        })
}
