//! Listen Together exchanges metadata, commands and chat. Sessions live in memory.
mod lan;
mod relay;
mod sync;
use crate::{Playback, Track};
use eframe::egui::Context;
use relay::*;
pub use relay::{DEFAULT_LOCAL, DEFAULT_RELAY, valid_code};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::mpsc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

pub struct Room {
    pub relay_url: String,
    pub local_url: String,
    pub local: bool,
    pub name: String,
    pub code: String,
    pub notice: String,
    pub details: bool,
    pub session: Option<Session>,
    lan: Option<lan::Server>,
    pub confirm_stop: bool,
    pending: Option<Pending>,
}

impl Default for Room {
    fn default() -> Self {
        Self {
            relay_url: DEFAULT_RELAY.into(),
            local_url: DEFAULT_LOCAL.into(),
            local: false,
            name: String::new(),
            code: String::new(),
            notice: String::new(),
            details: false,
            session: None,
            lan: None,
            confirm_stop: false,
            pending: None,
        }
    }
}

struct Pending {
    relay: Relay,
    kind: &'static str,
    reply: mpsc::Receiver<Result<Reply, Failure>>,
    task: Option<tokio::task::JoinHandle<()>>,
}

impl Drop for Pending {
    fn drop(&mut self) {
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

pub struct Session {
    relay: Relay,
    pub view: View,
    pub member_id: String,
    token: Option<String>,
    actions: VecDeque<(&'static str, Value)>,
    pub sync: bool,
    pub auto_queue: bool,
    pub unavailable: bool,
    pub ping: i64,
    pub reconnecting: bool,
    consecutive_errors: u8,
    pub expanded: bool,
    pub give_host: Option<String>,
    pub draft: String,
    pub search: String,
    pub suggestions: Option<Vec<Track>>,
    pub more: bool,
    pub shared_wave: bool,
    offset: i64,
    best_rtt: i64,
    tick: Instant,
    command_seq: u64,
    sent: Option<sync::Sent>,
    was_loading: bool,
    last_seek: Option<Instant>,
    cover_cache: HashMap<String, Option<String>>,
    cover_pending: HashSet<String>,
    cover_tx: mpsc::Sender<(String, Option<String>)>,
    cover_rx: mpsc::Receiver<(String, Option<String>)>,
}

impl View {
    pub fn play_queue(&self, index: usize, player: &mut Playback, tracks: &[Track]) -> bool {
        let rows: Vec<_> = self
            .queue
            .iter()
            .skip(index)
            .filter_map(|row| row.song.resolve(tracks, player.spotify.is_some()))
            .collect();
        if rows.is_empty() {
            return false;
        }
        player.start(rows, 0);
        true
    }
}

impl Session {
    pub fn can_control(&self) -> bool {
        self.host() || self.view.dj_mode == "collaborative"
    }
    pub fn host(&self) -> bool {
        self.token.is_some()
    }
    pub fn clock(&self) -> i64 {
        now() + self.offset
    }
    pub fn resync(&mut self) {
        self.sent = None;
        self.tick = Instant::now();
    }
    pub fn action(&mut self, verb: &'static str, body: Value) {
        if matches!(verb, "leave" | "close") {
            self.actions.clear();
        }
        if self.actions.len() < 32 {
            self.actions.push_back((verb, body))
        }
    }
    pub fn chat(&mut self, text: &str) {
        let text = text.trim();
        if !text.is_empty() {
            self.action(
                "chat",
                json!({"text":text.chars().take(240).collect::<String>()}),
            )
        }
    }
    pub fn enqueue(&mut self, t: &Track, first: bool) -> bool {
        let Some(mut item) = sync::share(t) else {
            return false;
        };
        let name = self
            .view
            .members
            .iter()
            .find(|m| m.id == self.member_id)
            .map(|m| &m.name);
        item["addedBy"] = json!(name);
        item["playNext"] = json!(first);
        self.action("queue", item);
        true
    }

    fn next_call(&mut self, player: &Playback) -> Option<(&'static str, Call)> {
        let (kind, body) = if let Some((kind, body)) = self.actions.pop_front() {
            (kind, Some(body))
        } else {
            let urgent = self.host() && self.has_urgent_sync(player);
            if !urgent && Instant::now() < self.tick {
                return None;
            }
            self.tick = Instant::now() + Duration::from_millis(330);
            if let Some(sync) = self.sync_body(player) {
                ("sync", Some(sync))
            } else if urgent {
                return None;
            } else {
                ("", None)
            }
        };
        let path = if kind.is_empty() {
            self.view.code.clone()
        } else {
            format!("{}/{kind}", self.view.code)
        };
        let body = body.map(|mut b| {
            b["memberId"] = json!(self.member_id);
            b["code"] = json!(self.view.code);
            if let Some(token) = &self.token
                && !matches!(kind, "chat" | "queue" | "react" | "vote-skip" | "leave")
            {
                b["hostToken"] = json!(token);
            }
            b
        });
        Some((
            kind,
            Call {
                path,
                member_id: self.member_id.clone(),
                body,
            },
        ))
    }
}

impl Room {
    pub fn leave_now(&mut self, transfer: bool) {
        self.pending = None;
        self.notice.clear();
        self.confirm_stop = false;
        let Some(s) = self.session.take() else {
            return;
        };
        let host = s.host();
        if host && !transfer && self.uses_local_server() {
            self.lan = None;
        }
        let (kind, mut body) = if host && !transfer {
            ("close", json!({"memberId": s.member_id, "code": s.view.code}))
        } else {
            ("leave", json!({"memberId": s.member_id, "code": s.view.code, "transfer": transfer}))
        };
        if kind == "close"
            && let Some(token) = s.token
        {
            body["hostToken"] = json!(token);
        }
        let call = Call {
            path: format!("{}/{kind}", s.view.code),
            member_id: s.member_id,
            body: Some(body),
        };
        let relay = s.relay;
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let _ = relay.request(call).await;
            });
        }
    }

    pub fn resolve_covers(&mut self, accounts: &crate::catalog::Accounts, player: &mut Playback) {
        let Some(s) = &mut self.session else {
            return;
        };
        while let Ok((key, url)) = s.cover_rx.try_recv() {
            s.cover_pending.remove(&key);
            if s.cover_cache.len() >= 256 {
                s.cover_cache.clear();
            }
            s.cover_cache.insert(key, url);
        }
        let song = &mut s.view.playback.song;
        if song.title.trim().is_empty() {
            return;
        }
        let key = match (song.source.as_deref(), song.external_id.as_deref()) {
            (Some(src), Some(id)) if !id.is_empty() => format!("{src}:{id}"),
            _ => format!("{}|{}", song.artist.trim().to_lowercase(), song.title.trim().to_lowercase()),
        };
        if song.cover_url.is_none() {
            if let Some(cached) = s.cover_cache.get(&key) {
                if let Some(url) = cached.as_ref() {
                    song.cover_url = Some(url.clone());
                }
            } else if !s.cover_pending.contains(&key)
                && let Ok(handle) = tokio::runtime::Handle::try_current()
            {
                s.cover_pending.insert(key.clone());
                let tx = s.cover_tx.clone();
                let accounts = accounts.clone();
                let source = song.source.clone();
                let external_id = song.external_id.clone();
                let artist = song.artist.clone();
                let title = song.title.clone();
                handle.spawn(async move {
                    let mut resolved = None;
                    if source.as_deref() == Some("yandex")
                        && let Some(id) = external_id.as_deref()
                    {
                        resolved = crate::catalog::yandex::track_cover(&accounts, id).await;
                    }
                    if resolved.is_none() && !artist.trim().is_empty() && !title.trim().is_empty() {
                        resolved = crate::discord::resolve_public_cover(&artist, &title).await;
                    }
                    let _ = tx.send((key, resolved));
                });
            }
        }
        if let Some(url) = &song.cover_url
            && let Some(cur) = player.queue.get_mut(player.index)
            && cur.cover.is_none()
            && cur.title == song.title
            && cur.artist == song.artist
        {
            cur.cover = Some(url.clone());
        }
    }

    pub fn active_code(&self) -> Option<&str> {
        self.session.as_ref().map(|s| s.view.code.as_str())
    }
    pub fn react(&mut self, emoji: &str) {
        if let Some(s) = &mut self.session {
            s.action("react", json!({"emoji":emoji}))
        }
    }
    fn uses_local_server(&self) -> bool {
        self.local && self.local_url.trim().trim_end_matches('/') == DEFAULT_LOCAL
    }
    pub fn hosting_in_background(&self) -> bool {
        self.session.is_none()
            && !self.busy()
            && self.lan.as_ref().is_some_and(lan::Server::running)
    }
    pub fn stop_lan(&mut self) {
        if self.confirm_stop && self.hosting_in_background() {
            self.lan = None;
            self.confirm_stop = false;
            self.notice = crate::i18n::tr("Локальный сервер выключен.", "Local server is off.").into();
        }
    }
    pub fn address(&self) -> Option<&str> {
        if !self.uses_local_server() {
            return None;
        }
        self.lan
            .as_ref()
            .map(lan::Server::address)
            .filter(|s| !s.starts_with("http://127."))
    }
    pub fn addresses(&self) -> &[String] {
        if !self.uses_local_server() {
            return &[];
        }
        self.lan.as_ref().map_or(&[], lan::Server::addresses)
    }
    pub fn busy(&self) -> bool {
        self.pending.is_some()
    }
    pub fn enter(&mut self, ctx: &Context, create: bool) {
        if self.busy() || self.session.is_some() {
            return;
        }
        self.code = self.code.trim().to_ascii_uppercase();
        if !create && !valid_code(&self.code) {
            self.notice = crate::i18n::tr("Введите код комнаты.", "Enter a room code.").into();
            return;
        }
        let url = if self.local {
            &self.local_url
        } else {
            &self.relay_url
        };
        let relay = match Relay::new(url, self.local) {
            Ok(r) => r,
            Err(e) => {
                self.notice = e;
                return;
            }
        };
        self.confirm_stop = false;
        if create && self.uses_local_server() {
            if self.lan.as_ref().is_some_and(lan::Server::running) {
                self.notice = crate::i18n::tr("Сервер уже обслуживает локальную комнату.", "Server already hosts a local room.").into();
                return;
            }
            match lan::Server::start() {
                Ok(host) => self.lan = Some(host),
                Err(e) => {
                    self.notice = e;
                    return;
                }
            }
        }
        let name = self.name.trim();
        let (kind, path, body) = if create {
            (
                "create",
                "create".to_owned(),
                json!({"hostName":if name.is_empty(){crate::i18n::tr("Хост", "Host")}else{name}}),
            )
        } else {
            ("join", format!("{}/join", self.code), json!({"name":name}))
        };
        self.notice.clear();
        self.send(
            ctx,
            relay,
            kind,
            Call {
                path,
                member_id: String::new(),
                body: Some(body),
            },
        )
    }
    fn send(&mut self, ctx: &Context, relay: Relay, kind: &'static str, call: Call) {
        let (tx, reply) = mpsc::channel();
        let ctx = ctx.clone();
        let req_relay = relay.clone();
        let task = tokio::spawn(async move {
            let _ = tx.send(req_relay.request(call).await);
            ctx.request_repaint();
        });
        self.pending = Some(Pending {
            relay,
            kind,
            reply,
            task: Some(task),
        });
    }

    pub fn poll(&mut self, ctx: &Context, player: &mut Playback, tracks: &[Track]) {
        if self.lan.as_ref().is_some_and(|s| !s.running()) {
            self.lan = None;
            self.confirm_stop = false;
            if self.uses_local_server() && self.session.is_some() {
                self.session = None;
                self.pending = None;
                self.notice = crate::i18n::tr("Комната закрыта.", "Room closed.").into();
            }
        }
        if let Some(pending) = self.pending.take() {
            let result = match pending.reply.try_recv() {
                Ok(r) => r,
                Err(mpsc::TryRecvError::Disconnected) => Err(Failure::Network),
                Err(mpsc::TryRecvError::Empty) => {
                    self.pending = Some(pending);
                    return;
                }
            };
            let kind = pending.kind;
            if let Err(failure) =
                result.and_then(|reply| self.accept(pending, reply, player, tracks))
            {
                self.notice = failure.message().to_string();
                if let Some(s) = self.session.as_mut() {
                    if matches!(kind, "" | "sync") {
                        s.consecutive_errors = s.consecutive_errors.saturating_add(1);
                        if s.consecutive_errors >= 2 {
                            s.reconnecting = true;
                        }
                        s.sent = None;
                        let base_ms = if matches!(failure, Failure::Status(429)) {
                            2500u64
                        } else {
                            1000u64
                        };
                        let shift = (s.consecutive_errors.saturating_sub(1) as u32).min(3);
                        let delay_ms = (base_ms << shift).min(8000);
                        s.tick = Instant::now() + Duration::from_millis(delay_ms);
                    }
                    if matches!(failure, Failure::Status(404)) || matches!(kind, "close" | "leave")
                    {
                        // A promoted participant may still be using this LAN server.
                        self.session = None;
                    }
                } else if kind == "create" && self.uses_local_server() {
                    self.lan = None
                }
            }
        }
        if let Some(s) = &mut self.session {
            s.follow(player, tracks);
            if let Some((kind, call)) = s.next_call(player) {
                let relay = s.relay.clone();
                self.send(ctx, relay, kind, call);
            } else {
                ctx.request_repaint_after(
                    s.tick
                        .saturating_duration_since(Instant::now())
                        .min(Duration::from_millis(120)),
                );
            }
        }
    }

    fn accept(
        &mut self,
        pending: Pending,
        reply: Reply,
        player: &mut Playback,
        tracks: &[Track],
    ) -> Result<(), Failure> {
        let kind = pending.kind;
        if matches!(kind, "close" | "leave") {
            self.session = None;
            if kind == "close" && self.uses_local_server() {
                self.lan = None
            }
            self.notice.clear();
            return Ok(());
        }
        if reply.fast_path {
            if let Some(s) = &mut self.session {
                s.tick = Instant::now()
            }
            return Ok(());
        }
        let view = reply
            .room
            .filter(|v| valid_code(&v.code))
            .ok_or(Failure::Invalid)?;
        if matches!(kind, "create" | "join") {
            let id = reply
                .member_id
                .filter(|v| !v.is_empty())
                .ok_or(Failure::Invalid)?;
            if (kind == "join" && view.code != self.code)
                || !view.members.iter().any(|m| m.id == id)
            {
                return Err(Failure::Invalid);
            }
            let token = if kind == "create" {
                Some(
                    reply
                        .host_token
                        .filter(|s| !s.is_empty())
                        .ok_or(Failure::Invalid)?,
                )
            } else {
                None
            };
            let command_seq = view.pending_command.as_ref().map_or(0, |c| c.seq);
            let mut relay = pending.relay.clone();
            if self.local {
                relay.member_token = Some(
                    reply
                        .member_token
                        .filter(|s| !s.is_empty())
                        .ok_or(Failure::Invalid)?,
                );
            }
            let (cover_tx, cover_rx) = mpsc::channel();
            let mut session = Session {
                shared_wave: view.shared_wave,
                relay,
                view,
                member_id: id,
                token,
                command_seq,
                sync: true,
                auto_queue: false,
                unavailable: false,
                actions: VecDeque::new(),
                ping: reply.rtt_ms,
                offset: reply.offset.unwrap_or_default(),
                best_rtt: reply.rtt_ms.max(0),
                sent: None,
                was_loading: false,
                last_seek: None,
                cover_cache: HashMap::new(),
                cover_pending: HashSet::new(),
                cover_tx,
                cover_rx,
                expanded: false,
                give_host: None,
                more: false,
                draft: String::new(),
                search: String::new(),
                suggestions: None,
                reconnecting: false,
                consecutive_errors: 0,
                tick: Instant::now(),
            };
            session.follow(player, tracks);
            self.session = Some(session);
            self.notice.clear();
            return Ok(());
        }
        let s = self.session.as_mut().ok_or(Failure::Invalid)?;
        if s.view.code != view.code {
            return Err(Failure::Invalid);
        }
        if !view.members.iter().any(|m| m.id == s.member_id) {
            return Err(Failure::Status(404));
        }
        if s.reconnecting || !kind.is_empty() && kind != "sync" {
            self.notice.clear()
        }
        if view.members.first().is_some_and(|m| m.id == s.member_id) {
            if let Some(token) = reply.claimed_host_token.filter(|t| !t.is_empty())
                && !s.host()
            {
                s.token = Some(token);
                // Promotion by another listener must not start sharing our playback.
                s.sync = false;
                s.expanded = true;
                self.notice = crate::i18n::tr("Вы стали хостом. Включите синхронизацию, чтобы начать эфир.", "You are now the host. Enable sync to go live.").into();
            }
        } else {
            s.token = None
        }
        s.reconnecting = false;
        s.consecutive_errors = 0;
        s.ping = reply.rtt_ms;
        if let Some(x) = reply.offset {
            s.update_offset(x, reply.rtt_ms);
        }
        s.apply(view, player, tracks);
        if kind.is_empty() {
            let interval_ms = if s.view.playback.playing { 800 } else { 1200 };
            s.tick = Instant::now() + Duration::from_millis(interval_ms);
        }
        Ok(())
    }
}

#[cfg(test)]
pub(crate) mod tests;
