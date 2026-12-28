//! Library writes are independent of rotor feedback. Only an explicit local
//! reaction enters this queue, and only for the signed-in, opted-in account.
use super::*;
use crate::store::Store;
use sha2::{Digest, Sha256};
use std::{collections::VecDeque, time::Instant};
use tokio::sync::oneshot;

#[derive(Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub struct Options {
    pub likes: bool,
    pub dislikes: bool,
}
impl Options {
    fn any(self) -> bool {
        self.likes || self.dislikes
    }
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
struct Change {
    id: String,
    value: i8,
    allowed: Options,
}

impl Change {
    fn steps(&self, uid: &str) -> Result<Vec<String>> {
        ensure!(
            Catalog::Yandex.valid_id(&self.id) && links::number(uid) && uid.len() <= 20,
            "{}", crate::i18n::tr("Некорректный трек или профиль", "Invalid track or profile")
        );
        let actions = match self.value {
            1 => [("dislikes", "remove"), ("likes", "add-multiple")],
            -1 => [("likes", "remove"), ("dislikes", "add-multiple")],
            0 => [("likes", "remove"), ("dislikes", "remove")],
            _ => bail!("{}", crate::i18n::tr("Некорректная оценка", "Invalid rating")),
        };
        Ok(actions
            .into_iter()
            .filter(|(list, _)| {
                if *list == "likes" {
                    self.allowed.likes
                } else {
                    self.allowed.dislikes
                }
            })
            .map(|(list, action)| format!("users/{uid}/{list}/tracks/{action}"))
            .collect())
    }

    async fn submit(&self, accounts: &Accounts) -> Result<()> {
        let c = client()?;
        let uid = user_id(&c, accounts).await?;
        for path in self.steps(&uid)? {
            let r =
                api(&c, accounts, reqwest::Method::POST, &path)?.form(&[("track-ids", &self.id)]);
            let answer = result(r).await?;
            ensure!(
                answer["revision"].as_u64().is_some(),
                "{}", crate::i18n::tr("Яндекс не подтвердил оценку", "Yandex did not confirm the rating")
            )
        }
        Ok(())
    }
}

#[derive(Default, Serialize, Deserialize)]
struct Queue {
    options: Options,
    pending: VecDeque<Change>,
}
#[derive(Default)]
pub struct Reactions {
    pub(crate) imports: likes::Imports,
    account: Option<String>,
    queue: Queue,
    active: Option<(Change, oneshot::Receiver<Result<()>>)>,
    attempts: u8,
    next: Option<Instant>,
}

impl Reactions {
    fn persist(&self, store: &Store) -> Result<()> {
        if let Some(key) = &self.account {
            let value = self
                .queue
                .options
                .any()
                .then(|| serde_json::to_string(&self.queue))
                .transpose()?;
            store.save_outbox(key, value)?;
        }
        Ok(())
    }

    fn session(&mut self, store: &Store) -> Result<()> {
        let account = store
            .accounts
            .yandex
            .as_ref()
            .map(|token| format!("yandexSync:{:x}", Sha256::digest(token)));
        if self.account != account {
            // Dropping the receiver cancels the previous account's worker.
            *self = Self {
                account,
                ..Default::default()
            };
            if let Some(key) = &self.account {
                self.imports = likes::Imports::restore(store, key)?;
                if let Some(data) = store.outbox(key)? {
                    self.queue = serde_json::from_str(&data)?;
                }
            }
        }
        Ok(())
    }
    // Called only after checking the refreshed account has the same Yandex ID.
    pub(crate) fn rotate(&mut self, store: &Store, token: &str) -> Result<()> {
        self.session(store)?;
        let key = format!("yandexSync:{:x}", Sha256::digest(token));
        if self.account.as_ref() != Some(&key) {
            self.imports.rotate(store, &key)?;
            let old = self.account.replace(key);
            self.persist(store)?;
            if let Some(old) = old {
                store.save_outbox(&old, None)?;
            }
        }
        self.retry();
        Ok(())
    }

    pub fn disconnect(&mut self, store: &Store) -> Result<()> {
        let account = self.account.take();
        let cleanup = self.imports.disconnect(store);
        *self = Self::default();
        cleanup?;
        if let Some(key) = account {
            store.save_outbox(&key, None)?
        }
        Ok(())
    }
    pub fn options(&self) -> Options {
        self.queue.options
    }
    pub fn configure(&mut self, store: &Store, options: Options) -> Result<()> {
        self.session(store)?;
        ensure!(self.account.is_some(), "{}", crate::i18n::tr("Войдите в Яндекс Музыку", "Sign in to Yandex Music"));
        self.active = None;
        self.retry();
        self.queue.options = options;
        self.queue.pending.retain_mut(|event| {
            event.allowed.likes &= options.likes;
            event.allowed.dislikes &= options.dislikes;
            event.allowed.any()
        });
        self.persist(store)
    }

    pub fn enqueue(&mut self, store: &Store, source: &Source, value: i8) -> Result<()> {
        let Source::Remote(Catalog::Yandex, id) = source else {
            return Ok(());
        };
        self.session(store)?;
        let allowed = self.options();
        if !allowed.any() {
            return Ok(());
        }
        ensure!(
            Catalog::Yandex.valid_id(id),
            "{}", crate::i18n::tr("Некорректный ID трека Яндекса", "Invalid Yandex track ID")
        );
        self.queue
            .pending
            .retain(|prev| prev.id.split(':').next() != id.split(':').next());
        self.queue.pending.push_back(Change {
            id: id.clone(),
            value,
            allowed,
        });
        self.retry();
        self.persist(store)
    }

    pub(super) fn pending_removal(&self, source: &Source) -> bool {
        let Source::Remote(Catalog::Yandex, id) = source else {
            return false;
        };
        self.queue
            .pending
            .iter()
            .any(|change| change.value != 1 && change.id.split(':').next() == id.split(':').next())
    }

    pub fn busy(&self) -> bool {
        self.active.is_some() || !self.queue.pending.is_empty() && self.attempts < 5
    }
    pub fn status(&self) -> Option<String> {
        (self.attempts > 0).then(|| {
            crate::i18n::format_tr!("Яндекс не подтвердил оценки · в очереди {}", "Yandex did not confirm ratings · {} queued",
                self.queue.pending.len()
            )
        })
    }
    pub fn retry(&mut self) {
        self.attempts = 0;
        self.next = None;
    }
    pub fn poll(&mut self, store: &Store) -> Result<()> {
        self.session(store)?;
        if let Some((sent, rx)) = &mut self.active {
            let success = match rx.try_recv() {
                Ok(reply) => reply.is_ok(),
                Err(oneshot::error::TryRecvError::Empty) => return Ok(()),
                Err(_) => false,
            };
            let current = self.queue.pending.front() == Some(sent);
            self.active = None;
            if current && success {
                self.queue.pending.pop_front();
                self.retry();
                self.persist(store)?;
            } else if current {
                self.next = Some(Instant::now() + Duration::from_secs(1 << self.attempts));
                self.attempts += 1;
            }
        }
        if self.attempts >= 5 || self.next.is_some_and(|time| time > Instant::now()) {
            return Ok(());
        }
        let Some(event) = self.queue.pending.front().cloned() else {
            return Ok(());
        };
        let accounts = Accounts {
            yandex: store.accounts.yandex.clone(),
            ..Default::default()
        };
        let (mut tx, rx) = oneshot::channel();
        self.active = Some((event.clone(), rx));
        tokio::spawn(async move {
            tokio::select! {
                biased;
                _=tx.closed()=>{},
                result=event.submit(&accounts)=> {let _=tx.send(result);}
            }
        });
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn offline_reactions_coalesce_by_recording_and_cannot_cross_accounts() {
        let mut store = Store::open(None).unwrap();
        store.accounts.yandex = Some("test-a".into());
        let track = |id: &str| Source::Remote(Catalog::Yandex, id.into());
        let mut sync = Reactions::default();
        sync.enqueue(&store, &track("41:8"), 1).unwrap();
        assert!(!sync.busy());
        sync.configure(
            &store,
            Options {
                likes: true,
                dislikes: true,
            },
        )
        .unwrap();
        sync.enqueue(&store, &track("41:8"), 1).unwrap();
        sync.enqueue(&store, &track("41:9"), -1).unwrap();
        let mut sync = Reactions::default();
        sync.session(&store).unwrap();
        assert_eq!(sync.queue.pending.len(), 1);
        let event = sync.queue.pending.front().unwrap();
        assert_eq!(event.id, "41:9");
        assert_eq!(
            event.steps("95").unwrap(),
            [
                "users/95/likes/tracks/remove",
                "users/95/dislikes/tracks/add-multiple"
            ]
        );
        assert!(event.steps("95/..").is_err());
        sync.configure(
            &store,
            Options {
                likes: false,
                dislikes: true,
            },
        )
        .unwrap();
        assert_eq!(
            sync.queue.pending.front().unwrap().steps("95").unwrap(),
            ["users/95/dislikes/tracks/add-multiple"]
        );
        store.accounts.yandex = Some("test-b".into());
        sync.session(&store).unwrap();
        assert!(!sync.options().any() && !sync.busy());
        store.accounts.yandex = Some("test-a".into());
        sync.session(&store).unwrap();
        assert!(sync.busy());
        sync.disconnect(&store).unwrap();
        sync.session(&store).unwrap();
        assert!(!sync.busy() && !sync.options().any());
    }

    #[tokio::test]
    async fn failures_remain_pending_and_only_a_confirmed_current_change_is_removed() {
        let mut store = Store::open(None).unwrap();
        store.accounts.yandex = Some("test".into());
        let mut sync = Reactions::default();
        sync.configure(
            &store,
            Options {
                likes: true,
                dislikes: false,
            },
        )
        .unwrap();
        sync.enqueue(&store, &Source::Remote(Catalog::Yandex, "7".into()), 0)
            .unwrap();
        let event = sync.queue.pending.front().unwrap().clone();
        assert_eq!(event.steps("10").unwrap(), ["users/10/likes/tracks/remove"]);
        for ok in [false, true] {
            let (tx, rx) = oneshot::channel();
            sync.active = Some((event.clone(), rx));
            tx.send(if ok {
                Ok(())
            } else {
                Err(anyhow::anyhow!("offline"))
            })
            .unwrap();
            sync.poll(&store).unwrap();
            assert_eq!(sync.busy(), !ok);
        }
        let mut next = Reactions::default();
        next.session(&store).unwrap();
        assert!(!next.busy());
    }
}
