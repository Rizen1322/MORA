//! Explicit, one-shot upgrade of accounts previously configured in this MORA
//! profile. Never authenticate against an external service during migration.
use super::Mora;
use crate::store::secrets::{Offer, Provider, Record};
use std::sync::mpsc;

#[cfg(test)]
mod tests;
mod vault;

const MARKER: &str = "native:provider-upgrade:0.5.24";
type Selected = (Provider, Option<Record>);
type Outcome = (Provider, Result<String, Failure>);

enum Failure {
    Unavailable,
    Existing,
    Invalid,
}
impl Failure {
    fn message(self) -> &'static str {
        match self {
            Self::Unavailable => crate::i18n::tr("хранилище Windows недоступно для этого профиля", "Windows credential storage unavailable for this profile"),
            Self::Existing => crate::i18n::tr("уже есть подключение в текущем профиле", "already connected in this profile"),
            Self::Invalid => crate::i18n::tr("нужно войти вручную", "manual sign-in required"),
        }
    }
}

#[derive(Default)]
pub(crate) struct Migration {
    pub offers: Vec<Offer>,
    pub open: bool,
    pub message: String,
    done: Vec<String>,
    pending: Option<mpsc::Receiver<Vec<Outcome>>>,
    #[cfg(test)]
    pub(crate) test_key: Option<String>,
}

impl Migration {
    pub fn new(app: &Mora) -> Self {
        #[cfg(not(test))]
        if app.store.dir.as_deref().and_then(vault::profile).is_none() {
            return Self::default();
        }
        let Ok(marker) = app.store.outbox(MARKER) else {
            return Self::default();
        };
        let done: Vec<String> = marker
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_default();
        let mut offers = app.store.previous_logins().unwrap_or_default();
        offers.retain(|offer| {
            !done.iter().any(|id| id == offer.provider.id()) && app.can_transfer(offer.provider)
        });
        Self {
            open: marker.is_none() && !offers.is_empty(),
            offers,
            done,
            ..Default::default()
        }
    }

    pub fn busy(&self) -> bool {
        self.pending.is_some()
    }
}

fn convert(
    records: Vec<Selected>,
    key: Option<&str>,
    mut save: impl FnMut(Provider, &str) -> Result<(), Failure>,
) -> Vec<Outcome> {
    records
        .into_iter()
        .map(|(provider, record)| {
            let result = record
                .ok_or(Failure::Invalid)
                .and_then(|row| vault::convert(row, key))
                .and_then(|value| save(provider, &value).map(|_| value));
            (provider, result)
        })
        .collect()
}

impl Mora {
    pub(crate) fn can_transfer(&self, provider: Provider) -> bool {
        match provider {
            Provider::Yandex => {
                self.store.accounts.yandex.is_none()
                    && !self.ya_login.saved
                    && !self.ya_login.busy()
                    && !self.ya_account.busy()
                    && !self.ya_account.expanded
            }
            Provider::Subsonic => {
                self.store.accounts.subsonic.is_none()
                    && !self.subsonic_login.saved
                    && !self.subsonic_login.busy()
                    && self.server.password.is_empty()
            }
            Provider::Lastfm | Provider::ListenBrainz => {
                let s = &self.scrobbler.services[usize::from(provider == Provider::ListenBrainz)];
                !s.busy()
                    && !s.configured()
                    && !s.saved()
                    && s.key.is_empty()
                    && s.secret.is_empty()
                    && s.session.is_empty()
            }
            #[cfg(feature = "discord-voice")]
            Provider::Discord => {
                !self.discord_voice.saved_token
                    && !self.discord_bot.running()
                    && !self.discord_bot.configured()
                    && !self.discord_bot.busy()
                    && self.discord_bot.input.is_empty()
            }
        }
    }

    fn mark_decision(&self) -> bool {
        self.store
            .save_outbox(
                MARKER,
                Some(serde_json::json!(self.migration.done).to_string()),
            )
            .is_ok()
    }

    pub(crate) fn postpone_transfer(&mut self) {
        if self.migration.busy() {
            return;
        }
        self.migration.open = false;
        self.migration.message.clear();
        if !self.mark_decision() {
            self.player.error = crate::i18n::tr("Не удалось запомнить выбор переноса подключений.", "Could not remember your migration choice.").into();
        }
    }

    pub(crate) fn start_transfer(&mut self) {
        if self.migration.busy() || !self.migration.open {
            return;
        }
        if !self.mark_decision() {
            self.migration.message = crate::i18n::tr("Не удалось сохранить выбор в текущем профиле MORA.", "Could not save your choice in the current MORA profile.").into();
            return;
        }
        let records = self
            .migration
            .offers
            .iter()
            .filter(|o| o.selected && self.can_transfer(o.provider))
            .map(|o| (o.provider, self.store.read_selected_login(o).ok()))
            .collect::<Vec<_>>();
        if records.is_empty() {
            self.migration.message = crate::i18n::tr("Выберите доступное подключение.", "Choose an available connection.").into();
            return;
        }
        let (tx, rx) = mpsc::channel();
        self.migration.pending = Some(rx);
        #[cfg(not(test))]
        if let Some(data) = self.store.dir.clone() {
            tokio::task::spawn_blocking(move || {
                let _ = tx.send(vault::transfer(&data, records));
            });
        }
        #[cfg(test)]
        {
            // Unit tests never touch OS credentials or an installed profile.
            let _ = tx.send(convert(
                records,
                self.migration.test_key.as_deref(),
                |_, _| Ok(()),
            ));
        }
    }

    fn install_login(&mut self, kind: Provider, value: String) -> Result<(), Failure> {
        if !self.can_transfer(kind) {
            return Err(Failure::Existing);
        }
        match kind {
            Provider::Yandex => {
                let token = self
                    .ya_account
                    .restore(value)
                    .map_err(|_| Failure::Invalid)?;
                self.store.accounts.yandex = Some(token);
                self.ya_login.saved = true;
            }
            Provider::Subsonic => {
                self.store.accounts.subsonic = Some(value);
                self.subsonic_login.saved = true;
            }
            Provider::Lastfm | Provider::ListenBrainz => {
                let service =
                    &mut self.scrobbler.services[usize::from(kind == Provider::ListenBrainz)];
                if !service.install_migrated(&value) {
                    return Err(Failure::Invalid);
                }
            }
            #[cfg(feature = "discord-voice")]
            Provider::Discord => {
                self.discord_bot.install_migrated(value);
                self.discord_voice.saved_token = true;
            }
        }
        Ok(())
    }

    pub(super) fn poll_migration(&mut self) {
        let Some(rx) = &self.migration.pending else {
            return;
        };
        let result = match rx.try_recv() {
            Err(mpsc::TryRecvError::Empty) => return,
            result => result,
        };
        self.migration.pending = None;
        let Ok(results) = result else {
            self.migration.message =
                crate::i18n::tr("Не удалось открыть хранилище. Старый профиль не изменён.", "Could not open credential storage. The old profile is unchanged.").into();
            return;
        };
        let mut report = vec![];
        for (provider, result) in results {
            let status = match result.and_then(|value| self.install_login(provider, value)) {
                Ok(()) => {
                    self.migration.done.push(provider.id().to_owned());
                    self.migration
                        .offers
                        .retain(|offer| offer.provider != provider);
                    match provider {
                        Provider::Lastfm | Provider::ListenBrainz => {
                            crate::i18n::tr("перенесено, отправка выключена", "transferred, sharing off")
                        }
                        #[cfg(feature = "discord-voice")]
                        Provider::Discord => crate::i18n::tr("перенесено, бот выключен", "transferred, bot off"),
                        _ => crate::i18n::tr("перенесено", "transferred"),
                    }
                }
                Err(failure) => failure.message(),
            };
            report.push(format!("{} · {status}", provider.label()));
        }
        if !self.migration.done.is_empty() {
            self.save_settings();
            if !self.mark_decision() {
                report.push(crate::i18n::tr("Не удалось сохранить отметку о переносе.", "Could not save migration status.").into());
            }
        }
        self.migration.message = report.join("\n");
    }
}
