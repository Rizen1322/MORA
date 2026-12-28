//! Operations exposed to the preferences form. Stored credentials are never
//! copied into an input; an empty field keeps the matching credential.
use super::*;

fn entry(value: &str, stored: &str) -> String {
    if value.trim().is_empty() {
        stored.to_owned()
    } else {
        value.trim().into()
    }
}

impl Service {
    pub(crate) fn configured(&self) -> bool {
        self.account.is_some()
    }

    pub(crate) fn busy(&self) -> bool {
        self.login.busy() || self.request.is_some()
    }

    pub(crate) fn connecting(&self) -> bool {
        self.request
            .as_ref()
            .is_some_and(|r| matches!(r.kind, Operation::Setup))
    }

    pub(crate) fn saved(&self) -> bool {
        self.login.saved
    }

    pub(crate) fn pending_count(&self) -> usize {
        self.queue.len()
    }

    pub(crate) fn link(&self) -> Option<&str> {
        self.confirm.as_ref().map(|(_, url)| url.as_str())
    }

    pub(crate) fn reset_form(&mut self) {
        if self.connecting() {
            self.request = None;
        }
        self.confirm = None;
        self.key.clear();
        self.secret.clear();
        self.session.clear();
        self.error.clear();
        self.notice.clear();
    }

    pub(crate) fn remember(&mut self, store: &Store, save: bool) {
        let Some(account) = &self.account else {
            return;
        };
        if save {
            match serde_json::to_string(account) {
                Ok(data) => self.login.remember(&data),
                Err(error) => self.error = error.to_string(),
            }
        } else {
            if let Err(e) = store.save_outbox(&account.storage_key(), None) {
                self.error = e.to_string();
            }
            self.login.forget();
        }
    }

    fn keys(&self) -> (String, String) {
        if let Some(Account::Lastfm { key, secret, .. }) = &self.account {
            (entry(&self.key, key), entry(&self.secret, secret))
        } else {
            (self.key.trim().into(), self.secret.trim().into())
        }
    }

    pub(crate) fn authorize(&mut self) {
        if self.busy() {
            return;
        }
        let (key, secret) = self.keys();
        if key.is_empty() || secret.is_empty() {
            self.error = crate::i18n::tr("Для входа укажите API-ключ и секрет приложения Last.fm.", "Enter your Last.fm API key and app secret to sign in.").into();
            return;
        }
        self.error.clear();
        self.notice.clear();
        let pending = self.confirm.as_ref().map(|(token, _)| token.clone());
        self.run(Operation::Setup, api::authorize(key, secret, pending));
    }

    fn credentials(&self) -> Result<Account> {
        if self.lastfm {
            let (key, secret) = self.keys();
            let session = match &self.account {
                Some(Account::Lastfm { session, .. }) => entry(&self.session, session),
                _ => self.session.trim().into(),
            };
            ensure!(
                !key.is_empty() && !secret.is_empty(),
                "{}", crate::i18n::tr("Укажите API-ключ и секрет Last.fm.", "Enter your Last.fm API key and secret.")
            );
            ensure!(
                !session.is_empty(),
                "{}", crate::i18n::tr("Войдите в Last.fm или вставьте готовый ключ сессии.", "Sign in to Last.fm or paste a session key.")
            );
            Ok(Account::Lastfm {
                key,
                secret,
                session,
            })
        } else {
            let token = match &self.account {
                Some(Account::ListenBrainz { token }) => entry(&self.secret, token),
                _ => self.secret.trim().into(),
            };
            ensure!(!token.is_empty(), "{}", crate::i18n::tr("Вставьте токен ListenBrainz.", "Paste your ListenBrainz token."));
            Ok(Account::ListenBrainz { token })
        }
    }

    pub(crate) fn validate(&mut self, save: bool) {
        if self.busy() {
            return;
        }
        self.error.clear();
        self.notice.clear();
        let edited = [&self.key, &self.secret, &self.session]
            .iter()
            .any(|v| !v.trim().is_empty());
        if !edited && (save || !self.configured()) {
            self.notice = if self.configured() {
                crate::i18n::tr("Настройки сохранены", "Settings saved")
            } else {
                crate::i18n::tr("Нет данных для подключения", "Missing connection details")
            }
            .into();
            return;
        }
        match self.credentials() {
            Ok(account) => self.run(Operation::Setup, api::validate(account, save)),
            Err(error) => self.error = error.to_string(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disabled_scrobbling_preserves_credentials_and_never_submits_pending_listens() {
        let db = Store::open(None).unwrap();
        let player = Playback::new(&Value::Null);
        let mut scrobble = Scrobbler::new(&Value::Null);
        let s = &mut scrobble.services[1];
        s.secret = "private-token".into();
        let account = s.credentials().unwrap();
        let (sender, answer) = oneshot::channel();
        s.request = Some(Request {
            kind: Operation::Setup,
            answer,
        });
        assert!(
            sender
                .send(Ok(Response::Connected(account, "User".into())))
                .is_ok()
        );
        scrobble.poll(&db, &player);
        let s = &mut scrobble.services[1];
        assert!(s.configured() && s.secret.is_empty() && !s.saved());
        assert_eq!(s.user, "User");
        s.queue.push_back(Pending {
            listen: Listen {
                title: "Local".into(),
                artist: "Author".into(),
                album: String::new(),
                at: 23,
                duration_ms: 90_000,
            },
            attempts: 0,
            next_at: 0,
        });
        scrobble.poll(&db, &player);
        assert!(scrobble.next_poll().is_none());
        assert!(!scrobble.services[1].busy());
        scrobble.enabled = true;
        scrobble.services[1].enabled = false;
        scrobble.poll(&db, &player);
        assert!(scrobble.next_poll().is_none());
        assert_eq!(scrobble.services[1].pending_count(), 1);
        let stored = scrobble.settings();
        assert!(!stored.to_string().contains("private"));
        assert!(!Scrobbler::new(&stored).services[1].enabled);
        let s = &mut scrobble.services[1];
        s.disconnect(&db);
        assert!(!s.configured() && s.pending_count() == 0 && s.user.is_empty());
    }

    #[test]
    fn checking_credentials_cannot_sign_in_or_expose_saved_fields() {
        let db = Store::open(None).unwrap();
        let mut s = Service::new(true, false);
        s.authorize();
        assert!(!s.error.is_empty() && !s.connecting());
        s.key = "key".into();
        s.secret = "secret".into();
        assert!(s.credentials().is_err());
        s.session = "session".into();
        let account = s.credentials().unwrap();
        s.complete(&db, None, Ok(Response::Verified("Test".into())))
            .unwrap();
        assert!(!s.configured());
        s.complete(&db, None, Ok(Response::Connected(account, "Test".into())))
            .unwrap();
        assert!(s.configured() && !s.saved());
        assert!(s.key.is_empty() && s.secret.is_empty() && s.session.is_empty());
        s.secret = "replacement".into();
        assert!(
            matches!(s.credentials().unwrap(),Account::Lastfm{key,secret,session} if key=="key"&&secret=="replacement"&&session=="session")
        );
    }
}
