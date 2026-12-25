use super::*;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use tokio::{
    sync::mpsc::{Sender, channel},
    task::JoinHandle,
};

const RADIO: &str = "mobile-radio-user-onyourwave";

pub struct Feedback {
    pub enabled: bool,
    session: Option<String>,
    active: Option<(i64, Track)>,
    worker: Option<(Sender<Report>, JoinHandle<()>)>,
}

impl Feedback {
    pub fn new(enabled: bool) -> Self {
        Self {
            enabled,
            session: None,
            active: None,
            worker: None,
        }
    }
    pub fn reset(&mut self) {
        if let Some((_, task)) = self.worker.take() {
            task.abort();
        }
        self.active = None;
        self.session = None;
    }
    pub fn start(&mut self, accounts: &Accounts, at: i64, track: Option<&Track>) {
        if !self.enabled
            || accounts.yandex.is_none()
            || at == 0
            || self.active.as_ref().is_some_and(|(start, _)| *start == at)
        {
            return;
        }
        let Some(t) = track.filter(|t| matches!(t.source, Source::Remote(Catalog::Yandex, _)))
        else {
            return;
        };
        if let Some(st) = &t.station {
            if self.session.as_ref() != Some(&st.session) {
                self.submit(accounts, t, "radioStarted", None);
                self.session = Some(st.session.clone());
            }
            self.submit(accounts, t, "trackStarted", None);
        }
        self.active = Some((at, t.clone()));
    }
    pub fn finish(&mut self, accounts: &Accounts, at: i64, reason: &str, ms: i64) {
        if !self.active.as_ref().is_some_and(|(s, _)| *s == at) {
            return;
        }
        let Some((_, t)) = self.active.take() else {
            return;
        };
        let complete = matches!(reason, "transition" | "finished");
        if t.station.is_some() || complete || (reason == "skip" && ms >= 3000) {
            self.submit(
                accounts,
                &t,
                if complete { "trackFinished" } else { "skip" },
                Some(ms.max(0) as f64 / 1000.),
            );
        }
    }
    pub fn reaction(&mut self, accounts: &Accounts, t: &Track, liked: bool) {
        if t.station.is_some() {
            self.submit(accounts, t, if liked { "like" } else { "dislike" }, None);
        }
    }
    fn submit(&mut self, accounts: &Accounts, t: &Track, event: &'static str, played: Option<f64>) {
        let (Some(token), Source::Remote(Catalog::Yandex, id)) = (&accounts.yandex, &t.source)
        else {
            return;
        };
        if !self.enabled || !Catalog::Yandex.valid_id(id) {
            return;
        }
        let (tx, _) = self.worker.get_or_insert_with(|| {
            // The provider requires radioStarted before trackStarted and skip before the next start.
            let (tx, mut rx) = channel::<Report>(64);
            let task = tokio::spawn(async move {
                let Ok(c) = client() else { return };
                while let Some(report) = rx.recv().await {
                    let _ = report.send(&c).await;
                }
            });
            (tx, task)
        });
        let _ = tx.try_send(Report {
            token: token.clone(),
            station: t.station.clone(),
            id: id.clone(),
            duration: t.duration,
            event,
            played,
            timestamp: OffsetDateTime::now_utc()
                .format(&Rfc3339)
                .unwrap_or_default(),
        });
    }
}

struct Report {
    token: String,
    station: Option<Station>,
    id: String,
    duration: f32,
    event: &'static str,
    played: Option<f64>,
    timestamp: String,
}
impl Report {
    fn body(&self) -> Value {
        let mut event = json!({"type":self.event,"from":RADIO,"timestamp":self.timestamp});
        let mut body = json!({});
        if self.event != "radioStarted" {
            event["trackId"] = json!(self.id);
            if let Some(seconds) = self.played {
                event["totalPlayedSeconds"] = json!(seconds);
            }
            if let Some(batch) = self.station.as_ref().and_then(|s| s.batch.as_ref()) {
                body["batchId"] = json!(batch);
            }
        }
        body["event"] = event;
        body
    }
    fn play_audio(&self) -> Option<Value> {
        let seconds = self.played?;
        if self.event != "trackFinished" && !(self.event == "skip" && seconds >= 3.) {
            return None;
        }
        let mut parts = self.id.split(':');
        let played = seconds.round().to_string();
        let mut data = json!({"track-id":parts.next()?, "play-id":uuid::Uuid::new_v4().to_string(),
            "from":if self.station.is_some(){RADIO}else{"mora-library"},"from-cache":"false",
            "timestamp":self.timestamp, "total-played-seconds":played,"end-position-seconds":played});
        if let Some(album) = parts.next() {
            data["album-id"] = json!(album);
        }
        if self.duration > 0. {
            data["track-length-seconds"] = json!(self.duration.round().to_string());
        }
        Some(data)
    }
    async fn send(&self, c: &Client) -> Result<()> {
        let auth = Accounts {
            yandex: Some(self.token.clone()),
            ..Default::default()
        };
        if let Some(st) = &self.station {
            send(
                api(
                    c,
                    &auth,
                    reqwest::Method::POST,
                    &session_path(&st.session, "feedback")?,
                )?
                .json(&self.body()),
            )
            .await?;
        }
        if let Some(payload) = self.play_audio() {
            send(api(c, &auth, reqwest::Method::POST, "play-audio")?.form(&payload)).await?;
        }
        Ok(())
    }
}

#[tokio::test]
async fn serial_wave_feedback_and_library_scrobbles_follow_settings_and_skip_threshold() {
    let accounts = Accounts {
        yandex: Some("fixture".into()),
        ..Default::default()
    };
    let mut t = Catalog::Yandex.track("123:456", "Test").unwrap();
    t.duration = 211.68;
    t.station = Some(Station {
        session: "test".into(),
        batch: Some("b".into()),
    });
    let mut queue = Feedback::new(false);
    queue.start(&accounts, 1, Some(&t));
    assert!(queue.worker.is_none());
    queue.enabled = true;
    let (tx, mut rx) = channel(16);
    queue.worker = Some((tx, tokio::spawn(async {})));
    for (at, ms) in [(1, 2999), (2, 3500)] {
        queue.start(&accounts, at, Some(&t));
        queue.start(&accounts, at, Some(&t));
        queue.finish(&accounts, at, "skip", ms);
    }
    let start = rx.try_recv().unwrap().body();
    assert_eq!(start["event"]["type"], "radioStarted");
    assert!(start.get("batchId").is_none());
    assert_eq!(rx.try_recv().unwrap().event, "trackStarted");
    let early = rx.try_recv().unwrap();
    assert!(early.play_audio().is_none());
    assert_eq!(early.body()["event"]["totalPlayedSeconds"], 2.999);
    assert_eq!(rx.try_recv().unwrap().event, "trackStarted");
    let skip = rx.try_recv().unwrap();
    assert_eq!(skip.body()["batchId"], "b");
    let payload = skip.play_audio().unwrap();
    assert_eq!(payload["total-played-seconds"], "4");
    assert_eq!(payload["album-id"], "456");
    assert_eq!(payload["track-length-seconds"], "212");
    t.station = None;
    queue.start(&accounts, 3, Some(&t));
    queue.finish(&accounts, 3, "transition", 35000);
    assert_eq!(
        rx.try_recv().unwrap().play_audio().unwrap()["from"],
        "mora-library"
    );
    assert!(rx.try_recv().is_err());
    queue.reset();
    assert!(queue.worker.is_none());
}
