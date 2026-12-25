//! Scrobbling is opt-in. Only an authenticated service sees new plays, never
//! previous history, paths, preview mixes or another account's pending listens.
mod api;
mod ui;
use crate::{
    Playback, Track,
    credentials::Login,
    store::{self, Store},
};
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use tokio::sync::oneshot;

#[derive(Clone, Serialize, Deserialize)]
enum Account {
    Lastfm {
        key: String,
        secret: String,
        session: String,
    },
    ListenBrainz {
        token: String,
    },
}

impl Account {
    fn storage_key(&self) -> String {
        match self {
            Self::Lastfm { session, .. } => format!("lastfm:{:x}", Sha256::digest(session)),
            Self::ListenBrainz { token } => format!("listenbrainz:{:x}", Sha256::digest(token)),
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct Listen {
    title: String,
    artist: String,
    album: String,
    at: i64,
    duration_ms: i64,
}
impl Listen {
    fn new(t: &Track, at: i64) -> Option<Self> {
        if at <= 0
            || t.title.trim().is_empty()
            || t.artist.trim().is_empty()
            || t.artist == "Локальный файл"
        {
            return None;
        }
        Some(Self {
            title: t.title.clone(),
            artist: t.artist.clone(),
            album: t.album.clone(),
            at,
            duration_ms: (t.duration * 1000.).round() as i64,
        })
    }
    fn eligible(&self, ms: i64, finished: bool) -> bool {
        ms >= 30000 && (finished || ms >= (self.duration_ms + 1) / 2)
    }
}

#[derive(Serialize, Deserialize)]
struct Pending {
    listen: Listen,
    attempts: u8,
    next_at: i64,
}

enum Response {
    Confirm(String, reqwest::Url),
    Connected(Account),
    Sent,
}
struct Request {
    submission: Option<i64>,
    answer: oneshot::Receiver<Result<Response>>,
}

struct Service {
    lastfm: bool,
    login: Login,
    account: Option<Account>,
    key: String,
    secret: String,
    confirm: Option<(String, reqwest::Url)>,
    request: Option<Request>,
    queue: VecDeque<Pending>,
    observed: i64,
    last_submitted: i64,
    error: String,
}

impl Service {
    fn new(lastfm: bool, saved: bool) -> Self {
        Self {
            lastfm,
            login: Login::new(if lastfm { "lastfm" } else { "listenbrainz" }, saved, &None),
            account: None,
            key: String::new(),
            secret: String::new(),
            confirm: None,
            request: None,
            queue: VecDeque::new(),
            observed: 0,
            last_submitted: 0,
            error: String::new(),
        }
    }
    fn run(
        &mut self,
        submission: Option<i64>,
        task: impl Future<Output = Result<Response>> + Send + 'static,
    ) {
        let (mut tx, answer) = oneshot::channel();
        self.request = Some(Request { submission, answer });
        tokio::spawn(async move {
            tokio::select! {
                _=tx.closed()=>{},
                result=task=>{let _=tx.send(result);}
            }
        });
    }

    fn persist(&self, store: &Store) -> Result<()> {
        if let Some(account) = self.account.as_ref().filter(|_| self.login.saved) {
            let data = (!self.queue.is_empty())
                .then(|| serde_json::to_string(&self.queue))
                .transpose()?;
            store.save_outbox(&account.storage_key(), data)?;
        }
        Ok(())
    }

    fn disconnect(&mut self, store: &Store) {
        if let Some(account) = self.account.take()
            && let Err(e) = store.save_outbox(&account.storage_key(), None)
        {
            self.error = e.to_string();
        }
        self.request = None;
        self.login.forget();
        self.observed = 0;
        self.queue.clear();
    }

    fn enqueue(
        &mut self,
        store: &Store,
        track: &Track,
        at: i64,
        ms: i64,
        finished: bool,
    ) -> Result<()> {
        if self.account.is_none() || self.observed != at || self.last_submitted == at || ms < 30000
        {
            return Ok(());
        }
        if let Some(listen) = Listen::new(track, at)
            && listen.eligible(ms, finished)
        {
            self.last_submitted = at;
            if self.queue.len() == 200 {
                self.queue.pop_front();
            }
            self.queue.push_back(Pending {
                listen,
                attempts: 0,
                next_at: 0,
            });
            self.persist(store)?;
        }
        Ok(())
    }

    fn complete(&mut self, store: &Store, at: Option<i64>, result: Result<Response>) -> Result<()> {
        if let Some(at) = at
            && let Some(i) = self.queue.iter().position(|p| p.listen.at == at)
        {
            if result.is_ok() {
                self.queue.remove(i);
            } else {
                let pending = &mut self.queue[i];
                pending.next_at = store::now() + (20000_i64 << pending.attempts.min(4)).min(300000);
                pending.attempts = pending.attempts.saturating_add(1);
            }
            self.persist(store)?;
        }
        match result? {
            Response::Connected(account) => {
                self.account = Some(account);
                self.confirm = None;
                self.secret.clear();
                self.key.clear();
            }
            Response::Confirm(token, link) => self.confirm = Some((token, link)),
            Response::Sent => {}
        }
        self.error.clear();
        Ok(())
    }

    fn poll(&mut self, store: &Store, player: &Playback) -> Result<()> {
        let mut stored = None;
        if self.login.poll(&mut stored)? {
            if let Some(value) = stored {
                let account: Account = serde_json::from_str(&value)?;
                ensure!(
                    matches!(account, Account::Lastfm { .. }) == self.lastfm,
                    "Неверная запись в хранилище"
                );
                if let Some(data) = store.outbox(&account.storage_key())? {
                    self.queue = serde_json::from_str(&data)?;
                }
                self.account = Some(account);
            } else {
                self.persist(store)?;
            }
        }
        if let Some(req) = &mut self.request {
            let result = match req.answer.try_recv() {
                Err(oneshot::error::TryRecvError::Empty) => None,
                Err(_) => Some(Err(anyhow::anyhow!("Запрос прерван"))),
                Ok(result) => Some(result),
            };
            if let Some(result) = result {
                let at = req.submission;
                self.request = None;
                self.complete(store, at, result)?;
            }
        }
        if self.account.is_none() {
            return Ok(());
        }
        if let Some(t) = player.current().filter(|_| {
            !player.dormant && !player.paused && player.audition.is_none() && player.started != 0
        }) {
            if self.observed != player.started && self.request.is_none() {
                self.observed = player.started;
                if let Some(listen) = Listen::new(t, self.observed) {
                    self.run(
                        None,
                        api::submit(self.account.clone().unwrap(), listen, true),
                    );
                }
            }
            self.enqueue(store, t, player.started, player.played_ms(), false)?;
        }
        let now = store::now();
        if self.request.is_none()
            && let Some(p) = self.queue.iter().find(|p| p.next_at <= now)
        {
            self.run(
                Some(p.listen.at),
                api::submit(self.account.clone().unwrap(), p.listen.clone(), false),
            );
        }
        Ok(())
    }
}

pub struct Scrobbler {
    services: [Service; 2],
    pub open: bool,
}
impl Scrobbler {
    pub fn new(v: &Value) -> Self {
        Self {
            services: [
                Service::new(true, v["lastfm"] == true),
                Service::new(false, v["listenbrainz"] == true),
            ],
            open: false,
        }
    }
    pub fn settings(&self) -> Value {
        json!({"lastfm":self.services[0].login.saved,"listenbrainz":self.services[1].login.saved})
    }
    pub fn poll(&mut self, store: &Store, player: &Playback) -> bool {
        let mut changed = false;
        for s in &mut self.services {
            let before = s.login.saved;
            if let Err(e) = s.poll(store, player) {
                s.error = e.to_string();
            }
            changed |= before != s.login.saved;
        }
        changed
    }
    pub fn next_poll(&self) -> Option<std::time::Duration> {
        if self
            .services
            .iter()
            .any(|s| s.request.is_some() || s.login.busy())
        {
            return Some(std::time::Duration::from_millis(100));
        }
        let next = self
            .services
            .iter()
            .flat_map(|s| &s.queue)
            .map(|p| p.next_at)
            .min()?;
        Some(std::time::Duration::from_millis(
            next.saturating_sub(store::now()).max(1) as u64,
        ))
    }
    pub fn finish(&mut self, store: &Store, t: &Track, play: &crate::wave::Play, reason: &str) {
        for s in &mut self.services {
            if let Err(e) = s.enqueue(
                store,
                t,
                play.at,
                play.played_ms,
                matches!(reason, "finished" | "transition"),
            ) {
                s.error = e.to_string();
            }
        }
    }
}

#[test]
fn scrobbles_use_listened_time_and_retry_without_credentials_in_the_database() {
    let store = Store::open(None).unwrap();
    let mut t = Track::new(
        "x".into(),
        crate::library::Source::File("private.wav".into()),
        "Test".into(),
    );
    t.duration = 210.;
    t.artist = "Test artist".into();
    let at = 1_744_000_123_450;
    let mut s = Service::new(false, false);
    s.enqueue(&store, &t, at, 200000, true).unwrap();
    assert!(s.queue.is_empty());
    s.account = Some(Account::ListenBrainz {
        token: "private-token".into(),
    });
    s.login.saved = true;
    s.observed = at;
    for (ms, finished) in [(0, true), (29999, true), (104999, false)] {
        s.enqueue(&store, &t, at, ms, finished).unwrap();
        assert!(s.queue.is_empty());
    }
    s.enqueue(&store, &t, at, 105000, false).unwrap();
    s.enqueue(&store, &t, at, 210000, true).unwrap();
    assert_eq!(s.queue.len(), 1);
    let key = s.account.as_ref().unwrap().storage_key();
    let before = store::now();
    assert!(
        s.complete(&store, Some(at), Err(anyhow::anyhow!("offline")))
            .is_err()
    );
    let raw = store.outbox(&key).unwrap().unwrap();
    assert!(!raw.contains("private"));
    let restored: VecDeque<Pending> = serde_json::from_str(&raw).unwrap();
    assert_eq!(restored[0].attempts, 1);
    assert!(restored[0].next_at >= before + 20000);
    s.complete(&store, Some(at), Ok(Response::Sent)).unwrap();
    assert!(store.outbox(&key).unwrap().is_none());
    s.observed = at + 1;
    s.enqueue(&store, &t, at + 1, 30000, true).unwrap();
    assert_eq!(s.queue.len(), 1);
    s.login.saved = false;
    s.disconnect(&store);
    assert!(s.queue.is_empty());
    assert!(store.outbox(&key).unwrap().is_none());
}
