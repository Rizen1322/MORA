use super::*;
use crate::{Mora, store::now};
use tokio::sync::oneshot;

// Only stored in the OS vault, alongside the access token. Older versions
// stored a bare token, with no expiry or refresh grant.
const PREFIX: &str = "mora-yandex-v1:";

#[derive(Serialize, Deserialize)]
pub(crate) struct Renewal {
    refresh: String,
    due: i64,
}

impl Renewal {
    pub(super) fn from_grant(
        grant: yamuse::models::OAuthToken,
        previous: Option<String>,
    ) -> Result<(String, Option<Self>)> {
        let access = grant
            .access_token
            .filter(|s| !s.trim().is_empty())
            .context(crate::i18n::tr("Яндекс не вернул токен", "Yandex did not return a token"))?;
        let refresh = grant
            .refresh_token
            .filter(|s| !s.trim().is_empty())
            .or(previous);
        let renewal = refresh.zip(grant.expires_in).map(|(refresh, seconds)| {
            let delay = seconds.saturating_sub(60).max(seconds / 2).max(5);
            let delay = i64::try_from(delay)
                .unwrap_or(i64::MAX)
                .saturating_mul(1000);
            Self {
                refresh,
                due: now().saturating_add(delay),
            }
        });
        Ok((access, renewal))
    }
}

#[derive(Default)]
pub(super) struct Session {
    renewal: Option<Renewal>,
    request: Option<oneshot::Receiver<Result<Verified>>>,
}

impl Authorization {
    pub fn secret(&self, token: &str) -> String {
        if let Some(profile) = &self.current {
            let data = json!({"profile":profile, "token":token, "renewal":self.session.renewal});
            format!("{PREFIX}{data}")
        } else {
            token.to_owned()
        }
    }

    pub fn restore(&mut self, secret: String) -> Result<String> {
        let Some(data) = secret.strip_prefix(PREFIX) else {
            ensure!(!secret.trim().is_empty() && !secret.chars().any(char::is_whitespace));
            return Ok(secret);
        };
        let auth: Verified = serde_json::from_str(data)?;
        let uid = &auth.profile.uid;
        ensure!(uid.len() <= 20 && links::number(uid) && uid != "0");
        ensure!(!auth.token.is_empty() && !auth.token.chars().any(char::is_whitespace));
        Ok(self.install(auth))
    }

    pub fn disconnect(&mut self) {
        self.current = None;
        self.session = Session::default();
    }

    pub fn install(&mut self, auth: Verified) -> String {
        self.current = Some(auth.profile);
        self.session = Session {
            renewal: auth.renewal,
            request: None,
        };
        auth.token
    }

    pub fn refresh_delay(&self) -> Option<Duration> {
        if self.session.request.is_some() {
            return Some(Duration::from_millis(100));
        }
        if self.expanded || self.busy() {
            return None;
        }
        let due = self.session.renewal.as_ref()?.due;
        Some(Duration::from_millis(
            due.saturating_sub(now()).max(0) as u64
        ))
    }
}

async fn renew(refresh: String) -> Result<Verified> {
    let grant = yamuse::Client::anonymous()?
        .refresh_token(&refresh, &Default::default())
        .await?;
    let (token, renewal) = Renewal::from_grant(grant, Some(refresh))?;
    verify_profile(token, renewal).await
}

impl Mora {
    pub fn refresh_yandex(&mut self) {
        let a = &mut self.ya_account;
        if self.ya_login.busy() || self.store.accounts.yandex.is_none() {
            return;
        }
        if let Some(rx) = &mut a.session.request {
            let result = match rx.try_recv() {
                Err(oneshot::error::TryRecvError::Empty) => return,
                other => other.ok().and_then(Result::ok),
            };
            a.session.request = None;
            let Some(auth) = result.filter(|auth| {
                a.current
                    .as_ref()
                    .is_some_and(|p| p.uid == auth.profile.uid)
            }) else {
                if let Some(renewal) = &mut a.session.renewal {
                    renewal.due = now() + 300_000;
                }
                a.error =
                    crate::i18n::tr("Не удалось обновить вход. Проверьте сеть или повторите вход в Яндекс Музыку.", "Could not refresh the session. Check your network or sign in to Yandex Music again.")
                        .into();
                return;
            };
            if let Err(e) = self.yandex_sync.rotate(&self.store, &auth.token) {
                self.player.error = e.to_string();
            }
            let token = a.install(auth);
            if self.ya_login.saved {
                self.ya_login.remember(&a.secret(&token));
            }
            self.store.accounts.yandex = Some(token);
            if !a.expanded {
                a.error.clear()
            }
            return;
        }
        if a.refresh_delay() == Some(Duration::ZERO)
            && let Some(renewal) = &a.session.renewal
        {
            let refresh = renewal.refresh.clone();
            let (mut tx, rx) = oneshot::channel();
            a.session.request = Some(rx);
            tokio::spawn(async move {
                tokio::select! {
                    _ = tx.closed() => {},
                    result = renew(refresh) => { let _ = tx.send(result); }
                }
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Catalog, store::Store};

    fn verified(uid: u64, token: &str) -> Verified {
        Verified {
            profile: Profile::parse(&json!({"account":{"uid":uid,"login":"fixture"}})).unwrap(),
            token: token.into(),
            renewal: Some(Renewal {
                refresh: format!("refresh-{token}"),
                due: now() + 600_000,
            }),
        }
    }

    fn logged_in() -> Mora {
        let mut store = Store::open(None).unwrap();
        store.accounts = Accounts::default();
        let mut app = Mora::from_store(store, String::new(), []);
        app.store.accounts.yandex = Some(app.ya_account.install(verified(12, "first")));
        app
    }

    fn pending(app: &mut Mora) -> oneshot::Sender<Result<Verified>> {
        let (tx, rx) = oneshot::channel();
        app.ya_account.session.request = Some(rx);
        tx
    }

    #[test]
    fn vault_restores_profile_and_deadline_but_rejects_empty_credentials() {
        let app = logged_in();
        let secret = app.ya_account.secret("first");
        let mut a = Authorization::default();
        assert_eq!(a.restore("legacy".into()).unwrap(), "legacy");
        assert!(a.current.is_none() && a.refresh_delay().is_none());
        for malformed in [
            "".into(),
            " ".into(),
            format!("{PREFIX}{{}}"),
            secret.replace("\"12\"", "\"\""),
        ] {
            assert!(a.restore(malformed).is_err());
        }
        assert_eq!(a.restore(secret).unwrap(), "first");
        assert_eq!(a.current.as_ref().unwrap().uid, "12");
        assert_eq!(a.session.renewal.as_ref().unwrap().refresh, "refresh-first");
        assert!(a.refresh_delay().unwrap() > Duration::from_secs(500));
    }

    #[test]
    fn grant_keeps_refresh_if_not_rotated_and_does_not_invent_a_deadline() {
        let grant = |refresh: Option<&str>, expires: Option<u64>| {
            let raw = json!({"access_token":"access","refresh_token":refresh,"expires_in":expires});
            Renewal::from_grant(serde_json::from_value(raw).unwrap(), Some("old".into()))
                .unwrap()
                .1
        };
        let r = grant(Some("new"), Some(3600)).unwrap();
        assert_eq!(r.refresh, "new");
        assert!((3_530_000..=3_540_000).contains(&(r.due - now())));
        assert_eq!(grant(None, Some(3600)).unwrap().refresh, "old");
        assert!(grant(None, None).is_none());
    }

    #[test]
    fn rotation_preserves_the_same_users_reaction_outbox_and_pending_switch() {
        let mut app = logged_in();
        let mut opts = app.yandex_sync.options();
        opts.likes = true;
        app.yandex_sync.configure(&app.store, opts).unwrap();
        let source = Catalog::Yandex.track("17", "Test").unwrap().source;
        app.yandex_sync.enqueue(&app.store, &source, 1).unwrap();
        let tx = pending(&mut app);
        app.ya_account.open(false);
        app.ya_account.candidate = Some(verified(34, "other"));
        assert!(tx.send(Ok(verified(12, "second"))).is_ok());
        app.refresh_yandex();
        assert_eq!(app.store.accounts.yandex.as_deref(), Some("second"));
        assert_eq!(app.ya_account.candidate.as_ref().unwrap().profile.uid, "34");
        app.ya_account.cancel();
        assert_eq!(app.ya_account.current.as_ref().unwrap().uid, "12");
        assert!(!app.ya_login.saved && !app.ya_login.busy());
        app.yandex_sync = Default::default();
        app.yandex_sync.enqueue(&app.store, &source, 1).unwrap();
        assert!(app.yandex_sync.options().likes && app.yandex_sync.busy());
    }

    #[test]
    fn mismatched_profile_or_late_reply_cannot_replace_the_active_session() {
        let mut app = logged_in();
        assert!(pending(&mut app).send(Ok(verified(99, "wrong"))).is_ok());
        app.refresh_yandex();
        assert_eq!(app.store.accounts.yandex.as_deref(), Some("first"));
        assert!(!app.ya_account.error.is_empty());
        let old = pending(&mut app);
        app.ya_account.disconnect();
        app.store.accounts.yandex = Some(app.ya_account.install(verified(34, "selected")));
        assert!(old.send(Ok(verified(12, "late"))).is_err());
        app.refresh_yandex();
        assert_eq!(app.store.accounts.yandex.as_deref(), Some("selected"));
    }
}
