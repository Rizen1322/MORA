//! Profile-scoped, opt-in system credential storage for the native application.
//! Only the opt-in flag is stored in MORA settings.
use crate::{Catalog, Mora};
use anyhow::{Context, Result};
use sha2::{Digest, Sha256};
use std::sync::mpsc::{self, TryRecvError};
#[cfg(any(windows, test))]
mod migration;
#[cfg(any(windows, test))]
pub(crate) use migration::Migration;

fn vault_entry(service: &str, path: &std::path::Path) -> keyring::Result<keyring::Entry> {
    let user = format!(
        "{service}-{:x}",
        Sha256::digest(path.as_os_str().as_encoded_bytes())
    );
    keyring::Entry::new("MORA Desktop", &user)
}
pub async fn keychain<T: Send + 'static>(
    service: &'static str,
    action: impl FnOnce(keyring::Entry) -> keyring::Result<T> + Send + 'static,
) -> Result<T> {
    tokio::task::spawn_blocking(move || -> Result<T> {
        let path = crate::library::data_dir()
            .map_err(anyhow::Error::msg)?
            .context(crate::i18n::tr("Профиль MORA недоступен", "MORA profile unavailable"))?;
        Ok(action(vault_entry(service, &path)?)?)
    })
    .await?
    .context(crate::i18n::tr("Системное хранилище паролей недоступно", "System password manager unavailable"))
}

enum Change {
    Read(String),
    Saved,
    Removed,
}
pub struct Login {
    service: &'static str,
    pub saved: bool,
    pending: Option<mpsc::Receiver<Result<Change>>>,
}
impl Login {
    pub fn new(service: &'static str, saved: bool, existing: &Option<String>) -> Self {
        let mut login = Self {
            service,
            saved,
            pending: None,
        };
        if saved && existing.is_none() {
            login.submit(|entry| entry.get_password().map(Change::Read));
        }
        login
    }
    fn submit(
        &mut self,
        action: impl FnOnce(keyring::Entry) -> keyring::Result<Change> + Send + 'static,
    ) {
        let (tx, rx) = mpsc::channel();
        self.pending = Some(rx);
        let service = self.service;
        tokio::spawn(async move {
            let _ = tx.send(keychain(service, action).await);
        });
    }
    pub fn busy(&self) -> bool {
        self.pending.is_some()
    }
    pub fn remember(&mut self, token: &str) {
        let secret = token.to_owned();
        self.submit(move |entry| entry.set_password(&secret).map(|_| Change::Saved));
    }
    pub fn forget(&mut self) {
        if self.saved {
            self.saved = false;
            self.submit(|entry| match entry.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => Ok(Change::Removed),
                Err(e) => Err(e),
            });
        }
    }
    pub fn poll(&mut self, token: &mut Option<String>) -> Result<bool> {
        let Some(rx) = &self.pending else {
            return Ok(false);
        };
        let result = match rx.try_recv() {
            Err(TryRecvError::Empty) => return Ok(false),
            Err(_) => Err(anyhow::anyhow!("{}", crate::i18n::tr("Системное хранилище недоступно", "System storage unavailable"))),
            Ok(result) => result,
        };
        self.pending = None;
        if result.is_err() {
            self.saved = false
        }
        match result? {
            Change::Read(value) => {
                if token.is_none() {
                    *token = Some(value)
                }
            }
            Change::Saved => self.saved = true,
            Change::Removed => self.saved = false,
        }
        Ok(true)
    }
}
impl Mora {
    pub fn poll_accounts(&mut self) {
        #[cfg(any(windows, test))]
        self.poll_migration();
        let accounts = &mut self.store.accounts;
        let mut stored = None;
        let yandex = self.ya_login.poll(&mut stored).and_then(|done| {
            if accounts.yandex.is_none()
                && let Some(secret) = stored
            {
                match self.ya_account.restore(secret) {
                    Ok(token) => accounts.yandex = Some(token),
                    Err(error) => {
                        self.ya_login.saved = false;
                        return Err(error);
                    }
                }
            }
            Ok(done)
        });
        let soundcloud = self.sc_login.poll(&mut accounts.soundcloud);
        let mut changed = false;
        for (kind, status) in [
            (Catalog::Yandex, yandex),
            (Catalog::SoundCloud, soundcloud),
            (
                Catalog::Subsonic,
                self.subsonic_login.poll(&mut accounts.subsonic),
            ),
        ] {
            match status {
                Ok(done) => changed |= done,
                Err(_) => {
                    self.player.error =
                        crate::i18n::format_tr!("{} · проверьте системное хранилище паролей", "{} · check the system password manager", kind.name());
                    changed = true;
                }
            }
        }
        if changed {
            self.save_settings()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn stored_yandex_sessions_cannot_override_environment_or_leak_into_settings() {
        let mut m = Mora::from_store(crate::store::Store::open(None).unwrap(), String::new(), []);
        let secret = r#"mora-yandex-v1:{"token":"vault-access","profile":{"uid":"42","name":"Name","login":"login"},"renewal":{"refresh":"vault-refresh","due":1234}}"#;
        for previous in [Some("environment"), None] {
            m.store.accounts.yandex = previous.map(str::to_owned);
            let (tx, rx) = mpsc::channel();
            m.ya_login.pending = Some(rx);
            m.ya_login.saved = true;
            tx.send(Ok(Change::Read(secret.into()))).unwrap();
            m.poll_accounts();
            assert_eq!(
                m.store.accounts.yandex.as_deref(),
                previous.or(Some("vault-access"))
            );
            assert_eq!(m.ya_account.current.is_some(), previous.is_none());
            assert_eq!(m.ya_account.refresh_delay().is_some(), previous.is_none());
            assert!(!m.store.settings().unwrap().to_string().contains("vault-"));
        }
    }

    #[test]
    fn credential_contents_never_enter_settings_or_replace_an_explicit_login() {
        let mut m = Mora::from_store(crate::store::Store::open(None).unwrap(), String::new(), []);
        let (tx, rx) = mpsc::channel();
        m.ya_login.pending = Some(rx);
        m.ya_login.saved = true;
        m.store.accounts.yandex = None;
        tx.send(Ok(Change::Read("mock-secret-from-vault".into())))
            .unwrap();
        m.poll_accounts();
        assert_eq!(
            m.store.accounts.yandex.as_deref(),
            Some("mock-secret-from-vault")
        );
        let settings = m.store.settings().unwrap();
        assert_eq!(settings["yandexAutoLogin"], true);
        assert!(!settings.to_string().contains("mock-secret"));
        let (tx, rx) = mpsc::channel();
        m.sc_login.pending = Some(rx);
        m.store.accounts.soundcloud = Some("explicit-token".into());
        tx.send(Ok(Change::Read("old-token".into()))).unwrap();
        m.poll_accounts();
        assert_eq!(
            m.store.accounts.soundcloud.as_deref(),
            Some("explicit-token")
        );
        assert!(!m.store.settings().unwrap().to_string().contains("token"));
    }
}
