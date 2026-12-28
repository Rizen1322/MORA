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
use std::{
    collections::{HashMap, HashSet},
    sync::mpsc,
    time::Duration,
};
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
    cover_cache: HashMap<String, Option<String>>,
    cover_pending: HashSet<String>,
    cover_tx: mpsc::Sender<(String, Option<String>)>,
    cover_rx: mpsc::Receiver<(String, Option<String>)>,
}

impl Presence {
    pub fn new(v: &Value) -> Self {
        let (cover_tx, cover_rx) = mpsc::channel();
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
            status: watch::channel(crate::i18n::tr("Discord отключён", "Discord disconnected")).1,
            worker: None,
            cover_cache: HashMap::new(),
            cover_pending: HashSet::new(),
            cover_tx,
            cover_rx,
        }
    }

    pub fn status(&self) -> &'static str {
        *self.status.borrow()
    }

    pub fn publish(&mut self, player: &Playback) {
        while let Ok((key, url)) = self.cover_rx.try_recv() {
            self.cover_pending.remove(&key);
            if self.cover_cache.len() >= 256 {
                self.cover_cache.clear();
            }
            self.cover_cache.insert(key, url);
        }
        if !self.settings.discord_rpc {
            self.sender.take();
            return;
        }
        let mut fallback_cover = None;
        if !self.settings.discord_logo_only
            && let Some(t) = player.current()
        {
            let existing = t.cover.as_deref().and_then(public_cover);
            let needs_fallback = existing.is_none()
                || existing.is_some_and(|u| u.contains("yandex."));
            if needs_fallback && let Some(key) = cover_key(&t.artist, &t.title) {
                if let Some(cached) = self.cover_cache.get(&key) {
                    fallback_cover = cached.as_deref();
                } else if !self.cover_pending.contains(&key) {
                    self.cover_pending.insert(key.clone());
                    let tx = self.cover_tx.clone();
                    let artist = t.artist.clone();
                    let title = t.title.clone();
                    tokio::spawn(async move {
                        let resolved = resolve_public_cover(&artist, &title).await;
                        let _ = tx.send((key, resolved));
                    });
                }
            }
        }
        let next = activity_with_cover(player, self.settings, store::now(), fallback_cover);
        if let Some(tx) = &self.sender {
            if !same(&tx.borrow(), &next) {
                tx.send_replace(next);
            }
        } else {
            let (tx, rx) = watch::channel(next);
            self.sender = Some(tx);
            let (status, updates) = watch::channel(crate::i18n::tr("Подключение к Discord…", "Connecting to Discord…"));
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

pub(crate) fn public_cover(raw: &str) -> Option<&str> {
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
        "mzstatic.com",
        "dzcdn.net",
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

fn cover_key(artist: &str, title: &str) -> Option<String> {
    let a = artist
        .split([',', '&'])
        .next()
        .unwrap_or(artist)
        .trim()
        .to_lowercase();
    let t = title.trim().to_lowercase();
    (!a.is_empty() && !t.is_empty()).then(|| format!("{a}|{t}"))
}

fn loose_match(candidate: &str, expected: &str) -> bool {
    let c = candidate.trim().to_lowercase();
    let e = expected.trim().to_lowercase();
    !c.is_empty() && !e.is_empty() && (c.contains(&e) || e.contains(&c))
}

pub(crate) async fn resolve_public_cover(artist: &str, title: &str) -> Option<String> {
    let client = crate::catalog::client().ok()?;
    let primary_artist = artist
        .split([',', '&'])
        .next()
        .unwrap_or(artist)
        .trim();
    let clean_title = title.trim();
    if primary_artist.is_empty() || clean_title.is_empty() {
        return None;
    }
    let query: String = format!("{primary_artist} {clean_title}")
        .chars()
        .take(120)
        .collect();

    async fn read_bounded_json(mut resp: reqwest::Response) -> Option<Value> {
        let mut buf = Vec::new();
        while let Ok(Some(chunk)) = resp.chunk().await {
            if buf.len() + chunk.len() > 1024 * 1024 {
                return None;
            }
            buf.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&buf).ok()
    }

    let itunes = async {
        let mut url = reqwest::Url::parse("https://itunes.apple.com/search").ok()?;
        url.query_pairs_mut()
            .append_pair("term", &query)
            .append_pair("entity", "song")
            .append_pair("limit", "5");
        let resp = client
            .get(url)
            .timeout(Duration::from_secs(5))
            .send()
            .await
            .ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let json = read_bounded_json(resp).await?;
        for item in json["results"].as_array()? {
            let a = item["artistName"].as_str().unwrap_or_default();
            let t = item["trackName"].as_str().unwrap_or_default();
            if loose_match(a, primary_artist)
                && loose_match(t, clean_title)
                && let Some(art) = item["artworkUrl100"].as_str()
            {
                let hi = art.replace("/100x100bb.", "/600x600bb.");
                if let Some(valid) = public_cover(&hi) {
                    return Some(valid.to_owned());
                }
            }
        }
        None
    };

    let deezer = async {
        let mut url = reqwest::Url::parse("https://api.deezer.com/search").ok()?;
        url.query_pairs_mut()
            .append_pair("q", &query)
            .append_pair("limit", "5");
        let resp = client
            .get(url)
            .timeout(Duration::from_secs(5))
            .send()
            .await
            .ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let json = read_bounded_json(resp).await?;
        for item in json["data"].as_array()? {
            let a = item["artist"]["name"].as_str().unwrap_or_default();
            let t = item["title"].as_str().unwrap_or_default();
            if loose_match(a, primary_artist)
                && loose_match(t, clean_title)
                && let Some(art) = item["album"]["cover_big"]
                    .as_str()
                    .or_else(|| item["album"]["cover_medium"].as_str())
                && let Some(valid) = public_cover(art)
            {
                return Some(valid.to_owned());
            }
        }
        None
    };

    let (itunes_res, deezer_res) = tokio::join!(itunes, deezer);
    itunes_res.or(deezer_res)
}

pub(crate) fn style(plan: &Value) -> &str {
    plan["debug"]["djLab"]["name"]
        .as_str()
        .map(crate::i18n::automix::label)
        .unwrap_or_else(|| match plan["method"].as_str() {
            Some("beatmatch_blend") => crate::i18n::tr("Сведение по битам", "Beat matching"),
            Some("tempo_bridge") => crate::i18n::tr("Мост темпа", "Tempo bridge"),
            Some("gapless") => crate::i18n::tr("Бесшовный переход", "Seamless transition"),
            Some("echo_out") => crate::i18n::tr("Эхо-выход", "Echo out"),
            Some("skip_fade") => crate::i18n::tr("Быстрый переход", "Quick transition"),
            _ => crate::i18n::tr("Кроссфейд", "Crossfade"),
        })
}

fn activity(p: &Playback, cfg: Settings, now: i64) -> Value {
    activity_with_cover(p, cfg, now, None)
}

fn activity_with_cover(
    p: &Playback,
    cfg: Settings,
    now: i64,
    fallback_cover: Option<&str>,
) -> Value {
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
    let artist = display(&t.artist, crate::i18n::tr("Неизвестный исполнитель", "Unknown artist"));
    let state = if p.paused {
        display(&crate::i18n::format_tr!("{artist} · На паузе", "{artist} · Paused"), "")
    } else {
        artist
    };
    let label = if p.paused {
        crate::i18n::tr("MORA · На паузе", "MORA · Paused").to_owned()
    } else if cfg.discord_show_style
        && let Some(plan) = p.local.as_ref().and_then(|s| s.active_plan())
    {
        display(&format!("MORA AutoMix · {}", style(plan)), "")
    } else {
        "MORA".to_owned()
    };
    let resolved_cover = fallback_cover
        .and_then(public_cover)
        .or_else(|| t.cover.as_deref().and_then(public_cover));
    let assets = match resolved_cover {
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
            json!([{"label":crate::i18n::tr("MORA на GitHub", "MORA on GitHub"),"url":"https://github.com/Rizen1322/MORA"}]);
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
