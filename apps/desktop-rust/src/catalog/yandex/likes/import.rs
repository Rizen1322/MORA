//! The Sources card owns a separate, account-bound job. A search or a
//! different page never replaces the list being imported.
use super::*;
use tokio::sync::oneshot;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub(crate) enum Destination {
    #[default]
    Favorites,
    New(String),
    Existing(String, String),
    Automatic,
}

impl Destination {
    pub fn label(&self) -> &str {
        match self {
            Self::Favorites | Self::Automatic => "Любимое",
            Self::New(name) | Self::Existing(_, name) => name,
        }
    }
}

#[derive(Default, Serialize, Deserialize)]
pub(crate) struct Imports {
    #[serde(skip)]
    key: String,
    pub disabled: bool,
    pub automatic: bool,
    known: Option<Vec<String>>,
    pub target: Option<Destination>,
    #[serde(skip)]
    checked: bool,
    #[serde(skip)]
    next_snapshot: Option<Vec<String>>,
    #[serde(skip)]
    cursor: Option<Likes>,
    #[serde(skip)]
    items: Vec<Track>,
    #[serde(skip)]
    loading: Option<oneshot::Receiver<Result<LikesPage>>>,
    #[serde(skip)]
    pub paused: bool,
    #[serde(skip)]
    pub error: String,
    #[serde(skip)]
    pub message: String,
    #[serde(skip)]
    pub saved: Option<String>,
}

impl Imports {
    pub(in crate::catalog::yandex) fn restore(store: &store::Store, account: &str) -> Result<Self> {
        let key = format!("{account}:likes");
        let mut job: Self = store
            .outbox(&key)?
            .map(|s| serde_json::from_str(&s))
            .transpose()?
            .unwrap_or_default();
        job.key = key;
        if job.target == Some(Destination::Automatic) {
            job.target = None;
        } else if job.target.is_some() {
            job.paused = true;
            job.message = "Импорт приостановлен. Можно продолжить с новой проверкой списка.".into();
        }
        Ok(job)
    }

    pub(in crate::catalog::yandex) fn rotate(
        &mut self,
        store: &store::Store,
        account: &str,
    ) -> Result<()> {
        let previous = std::mem::replace(&mut self.key, format!("{account}:likes"));
        self.save(store)?;
        store.save_outbox(&previous, None)
    }

    pub(in crate::catalog::yandex) fn disconnect(&self, store: &store::Store) -> Result<()> {
        store.save_outbox(&self.key, None)
    }

    fn save(&self, store: &store::Store) -> Result<()> {
        ensure!(!self.key.is_empty(), "Войдите в Яндекс Музыку");
        let value = (self.disabled || self.automatic || self.target.is_some())
            .then(|| serde_json::to_string(self))
            .transpose()?;
        store.save_outbox(&self.key, value)
    }

    pub fn configure(
        &mut self,
        store: &store::Store,
        enabled: bool,
        automatic: bool,
    ) -> Result<()> {
        if self.automatic != automatic {
            self.checked = false;
            self.known = None;
        }
        self.automatic = automatic;
        self.disabled = !enabled;
        if let Some(target) = &self.target
            && if *target == Destination::Automatic {
                !automatic
            } else {
                !enabled
            }
        {
            return self.cancel(store);
        }
        self.save(store)
    }

    pub fn start(&mut self, store: &store::Store, target: Destination) -> Result<()> {
        ensure!(self.target.is_none(), "Сначала завершите текущий импорт");
        ensure!(
            self.automatic && target == Destination::Automatic
                || !self.disabled && target != Destination::Automatic,
            "Импорт лайков выключен"
        );
        if let Destination::New(name) = &target {
            ensure!(
                !name.trim().is_empty() && name.chars().count() <= 120,
                "Введите название до 120 символов"
            );
        }
        self.target = Some(target);
        self.message.clear();
        self.saved = None;
        self.save(store).inspect_err(|_| self.target = None)
    }

    pub fn progress(&self) -> (usize, usize) {
        self.cursor
            .as_ref()
            .map_or((0, 0), |c| (c.offset, c.ids.len()))
    }

    pub fn pause(&mut self, paused: bool) {
        self.paused = paused;
        self.loading = None;
        self.error.clear();
    }

    pub fn cancel(&mut self, store: &store::Store) -> Result<()> {
        self.pause(false);
        self.items = vec![];
        self.next_snapshot = None;
        self.target = None;
        self.cursor = None;
        self.message = "Импорт остановлен".into();
        self.save(store)
    }

    fn receive(&mut self, app: &mut Mora, mut page: LikesPage) -> Result<()> {
        if self.target == Some(Destination::Automatic) && self.cursor.is_none() {
            // The first successful scan only establishes a baseline. Album
            // changes don't turn a previous like into a newly liked track.
            let (ids, snapshot) = fresh(&page.cursor.ids, self.known.as_deref());
            self.next_snapshot = Some(snapshot);
            page.cursor.ids = ids;
        }
        self.cursor = Some(page.cursor);
        self.items.append(&mut page.tracks);
        if !self.cursor.as_ref().unwrap().more() {
            self.finish(app)?;
        }
        Ok(())
    }

    fn finish(&mut self, app: &mut Mora) -> Result<()> {
        let target = self.target.as_ref().unwrap();
        let cursor = self.cursor.as_ref().unwrap();
        app.apply_local_state(&mut self.items);
        let done = match target {
            Destination::Favorites | Destination::Automatic => {
                let added = app.import_yandex_likes(cursor.started, Some(&self.items))?;
                if *target == Destination::Automatic {
                    let mut next = self.next_snapshot.take().unwrap();
                    let found: HashSet<_> = self
                        .items
                        .iter()
                        .filter_map(|t| t.id.strip_prefix("yandex:"))
                        .collect();
                    let missing: HashSet<_> = cursor
                        .ids
                        .iter()
                        .map(|id| base(id))
                        .filter(|id| !found.contains(id))
                        .collect();
                    next.retain(|id| !missing.contains(id.as_str()));
                    self.known = Some(next);
                }
                if added > 0 {
                    self.saved = Some(String::new());
                }
                added
            }
            Destination::New(_) | Destination::Existing(_, _) => {
                let list = if let Destination::Existing(id, _) = target {
                    let list = app
                        .store
                        .playlists()?
                        .into_iter()
                        .find(|p| &p.id == id && p.native)
                        .context("Плейлист удалён. Завершите импорт и выберите другой.")?;
                    let current = app.store.playlist_tracks(&list, &app.tracks)?;
                    let known: HashSet<_> = current.iter().map(|t| t.source.recording()).collect();
                    self.items
                        .retain(|t| !known.contains(&t.source.recording()));
                    Some(list)
                } else {
                    None
                };
                if !self.items.is_empty() {
                    let id =
                        app.store
                            .append_playlist(list.as_ref(), target.label(), &self.items)?;
                    self.saved = Some(id);
                }
                self.items.len()
            }
        };
        let skipped = cursor.ids.len().saturating_sub(done);
        let msg = if *target == Destination::Automatic {
            "Новых лайков"
        } else {
            "Сохранено"
        };
        self.cancel(&app.store)?;
        self.message = format!("{msg} · {done}");
        if skipped > 0 {
            self.message.push_str(&format!(" · Пропущено {skipped}"));
        }
        Ok(())
    }

    fn poll(&mut self, app: &mut Mora) -> Result<()> {
        if self.target.is_none() && self.automatic && !self.checked {
            self.checked = true;
            self.start(&app.store, Destination::Automatic)?;
        }
        if self.target.is_none() || self.paused {
            return Ok(());
        }
        if let Some(loading) = &mut self.loading {
            let page = match loading.try_recv() {
                Err(oneshot::error::TryRecvError::Empty) => return Ok(()),
                Err(_) => bail!("Загрузка прервана"),
                Ok(page) => page?,
            };
            self.loading = None;
            self.receive(app, page)?;
            if self.target.is_none() {
                return Ok(());
            }
        }
        if self.cursor.as_ref().is_some_and(|c| !c.more()) {
            return self.finish(app);
        }
        let accounts = Accounts {
            yandex: app.store.accounts.yandex.clone(),
            ..Default::default()
        };
        let cursor = self.cursor.clone();
        let (mut tx, rx) = oneshot::channel();
        self.loading = Some(rx);
        tokio::spawn(async move {
            tokio::select! {
                _=tx.closed()=>{},
                result=async {
                    if cursor.is_none() {
                        return Ok(LikesPage { cursor: Likes::list(&client()?,&accounts).await?, tracks: vec![] });
                    }
                    Likes::page(&accounts, cursor).await
                }=> { let _=tx.send(result); }
            }
        });
        Ok(())
    }
}

fn base(id: &str) -> &str {
    id.split_once(':').map_or(id, |(base, _)| base)
}

fn fresh(ids: &[String], previous: Option<&[String]>) -> (Arc<[String]>, Vec<String>) {
    let known = previous.map(|items| items.iter().map(String::as_str).collect::<HashSet<_>>());
    let fresh = ids
        .iter()
        .filter(|id| known.as_ref().is_some_and(|s| !s.contains(base(id))))
        .cloned()
        .collect();
    (fresh, ids.iter().map(|id| base(id).to_owned()).collect())
}

impl Mora {
    pub fn poll_yandex_sources(&mut self, ctx: &eframe::egui::Context) {
        if self.store.accounts.yandex.is_none() {
            return;
        }
        let mut imports = std::mem::take(&mut self.yandex_sync.imports);
        if let Err(e) = imports.poll(self) {
            imports.pause(true);
            imports.error = e.to_string();
        }
        if imports.loading.is_some() {
            ctx.request_repaint_after(Duration::from_millis(100));
        }
        self.yandex_sync.imports = imports;
    }
}
