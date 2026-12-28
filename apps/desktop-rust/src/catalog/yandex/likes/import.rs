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
            Self::Favorites | Self::Automatic => crate::i18n::tr("Любимое", "Favorites"),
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
            job.message = crate::i18n::tr("Импорт приостановлен. Можно продолжить с новой проверкой списка.", "Import paused. Resume to check the list again.").into();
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
        if !self.key.is_empty() {
            store.save_outbox(&self.key, None)?;
        }
        Ok(())
    }

    fn allowed(&self, target: &Destination) -> bool {
        if *target == Destination::Automatic {
            self.automatic
        } else {
            !self.disabled
        }
    }

    fn save(&self, store: &store::Store) -> Result<()> {
        ensure!(!self.key.is_empty(), "{}", crate::i18n::tr("Войдите в Яндекс Музыку", "Sign in to Yandex Music"));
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
        if self
            .target
            .as_ref()
            .is_some_and(|target| !self.allowed(target))
        {
            return self.cancel(store);
        }
        self.save(store)
    }

    pub fn start(&mut self, store: &store::Store, target: Destination) -> Result<()> {
        ensure!(self.target.is_none(), "{}", crate::i18n::tr("Сначала завершите текущий импорт", "Finish the current import first"));
        ensure!(self.allowed(&target), "{}", crate::i18n::tr("Импорт лайков выключен", "Like import is off"));
        if let Destination::Existing(id, _) = &target {
            ensure!(
                store.playlists()?.iter().any(|p| p.native && &p.id == id),
                "{}", crate::i18n::tr("Выберите существующий плейлист MORA", "Choose an existing MORA playlist")
            );
        }
        if let Destination::New(name) = &target {
            ensure!(
                !name.trim().is_empty() && name.chars().count() <= 120,
                "{}", crate::i18n::tr("Введите название до 120 символов", "Enter a name up to 120 characters")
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
        self.message = crate::i18n::tr("Импорт остановлен", "Import stopped").into();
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
                        .filter_map(|t| match &t.source {
                            Source::Remote(Catalog::Yandex, id) => Some(base(id)),
                            _ => None,
                        })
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
                        .context(crate::i18n::tr("Плейлист удалён. Завершите импорт и выберите другой.", "Playlist deleted. End the import and choose another playlist."))?;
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
            crate::i18n::tr("Новых лайков", "New likes")
        } else {
            crate::i18n::tr("Сохранено", "Saved")
        };
        self.cancel(&app.store)?;
        self.message = format!("{msg} · {done}");
        if skipped > 0 {
            self.message.push_str(&crate::i18n::format_tr!(" · Пропущено {skipped}", " · Skipped {skipped}"));
        }
        Ok(())
    }

    pub(crate) fn active(&self) -> bool {
        if self.target.is_some() {
            !self.paused
        } else {
            self.automatic && !self.checked
        }
    }

    pub(crate) fn poll(&mut self, app: &mut Mora) -> Result<()> {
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
                Err(_) => bail!("{}", crate::i18n::tr("Загрузка прервана", "Loading interrupted")),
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

#[cfg(test)]
mod tests {
    use super::*;
    fn app() -> Mora {
        let mut store = store::Store::open(None).unwrap();
        store.accounts = Default::default();
        let mut m = Mora::from_store(store, String::new(), []);
        m.store.accounts.yandex = Some("test-profile-1".into());
        m.yandex_sync.poll(&m.store).unwrap();
        m
    }
    fn listing(ids: &[&str]) -> LikesPage {
        LikesPage {
            cursor: Likes {
                ids: ids.iter().map(|id| id.to_string()).collect(),
                offset: 0,
                started: 500,
            },
            tracks: vec![],
        }
    }

    fn send(app: &mut Mora, page: LikesPage) {
        let mut imports = std::mem::take(&mut app.yandex_sync.imports);
        imports.receive(app, page).unwrap();
        app.yandex_sync.imports = imports;
    }
    fn complete(m: &mut Mora) {
        let mut cursor = m.yandex_sync.imports.cursor.clone().unwrap();
        let tracks = cursor
            .ids
            .iter()
            .map(|id| Catalog::Yandex.track(id, id).unwrap())
            .collect();
        cursor.offset = cursor.ids.len();
        send(m, LikesPage { cursor, tracks });
    }
    fn start(m: &mut Mora, dest: Destination, ids: &[&str]) {
        m.yandex_sync.imports.start(&m.store, dest).unwrap();
        send(m, listing(ids));
    }

    #[test]
    fn first_scan_establishes_a_baseline_and_later_starts_only_add_new_likes() {
        let mut m = app();
        m.yandex_sync
            .imports
            .configure(&m.store, false, true)
            .unwrap();
        let ids = ["10:2", "11:2"];
        start(&mut m, Destination::Automatic, &ids);
        assert!(m.tracks.is_empty() && m.yandex_sync.imports.target.is_none());
        m.yandex_sync = Default::default();
        m.yandex_sync.poll(&m.store).unwrap();
        assert!(m.yandex_sync.imports.automatic && m.yandex_sync.imports.disabled);
        assert!(
            m.yandex_sync
                .imports
                .start(&m.store, Destination::Favorites)
                .is_err()
        );
        let present = Catalog::Yandex.track("12", "Результат поиска").unwrap();
        m.results.push(present);
        m.status = "Статус поиска".into();
        start(&mut m, Destination::Automatic, &["13:8", "10:4", "11:2"]);
        assert_eq!(m.yandex_sync.imports.progress(), (0, 1));
        complete(&mut m);
        assert_eq!(m.tracks.len(), 1);
        assert_eq!(m.tracks[0].id, "yandex:13");
        assert_eq!(m.tracks[0].reaction, 1);
        assert_eq!(m.results[0].id, "yandex:12");
        assert_eq!(m.status, "Статус поиска");
        assert!(!m.yandex_sync.busy());
        start(&mut m, Destination::Automatic, &["13:8", "10:4", "11:2"]);
        assert!(m.yandex_sync.imports.target.is_none());
    }

    #[test]
    fn playlist_import_is_local_ordered_and_deduplicated() {
        let mut m = app();
        start(
            &mut m,
            Destination::New("Из Яндекса".into()),
            &["1:1", "2:1"],
        );
        m.yandex_sync.imports.pause(true);
        assert!(m.store.playlists().unwrap().is_empty());
        m.yandex_sync.imports.pause(false);
        complete(&mut m);
        let list = m.store.playlists().unwrap().pop().unwrap();
        assert_eq!(list.name, "Из Яндекса");
        start(
            &mut m,
            Destination::Existing(list.id.clone(), list.name.clone()),
            &["1:2", "2:1", "3:1"],
        );
        complete(&mut m);
        let items = m.store.playlist_tracks(&list, &m.tracks).unwrap();
        assert_eq!(
            items.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(),
            ["yandex:1", "yandex:2", "yandex:3"]
        );
        assert!(m.store.tracks().unwrap().is_empty() && !m.yandex_sync.busy());
    }

    #[test]
    fn background_completion_updates_the_sidebar_without_redirecting_or_losing_search_results() {
        let mut m = app();
        m.navigate(crate::Page::Search);
        m.query = "Другая музыка".into();
        m.results
            .push(Catalog::Yandex.track("802", "Результат").unwrap());
        start(&mut m, Destination::New("Из Яндекса".into()), &["99:1"]);
        let (tx, rx) = oneshot::channel();
        let mut cursor = m.yandex_sync.imports.cursor.clone().unwrap();
        cursor.offset = 1;
        let tracks = vec![Catalog::Yandex.track("99:1", "Трек").unwrap()];
        assert!(tx.send(Ok(LikesPage { cursor, tracks })).is_ok());
        m.yandex_sync.imports.loading = Some(rx);
        m.poll_yandex_sources(&eframe::egui::Context::default());
        let list = m.store.playlists().unwrap().pop().unwrap();
        assert_eq!(m.shell.pinned_playlists, [list.id]);
        assert_eq!(m.page, crate::Page::Search);
        assert_eq!(m.results[0].id, "yandex:802");
        assert_eq!(m.query, "Другая музыка");
    }

    #[test]
    fn account_switch_and_cancellation_drop_the_previous_worker() {
        let mut m = app();
        start(&mut m, Destination::Favorites, &["2", "3"]);
        let (tx, rx) = oneshot::channel();
        m.yandex_sync.imports.loading = Some(rx);
        m.yandex_sync
            .rotate(&m.store, "test-profile-1-renewed")
            .unwrap();
        m.store.accounts.yandex = Some("test-profile-1-renewed".into());
        m.yandex_sync.poll(&m.store).unwrap();
        assert!(m.yandex_sync.imports.target.is_some() && !tx.is_closed());
        m.yandex_sync.disconnect(&m.store).unwrap();
        assert!(tx.is_closed());
        m.store.accounts.yandex = Some("test-profile-2".into());
        m.yandex_sync.poll(&m.store).unwrap();
        assert!(m.yandex_sync.imports.target.is_none());
        start(
            &mut m,
            Destination::New("Остановленный".into()),
            &["4", "5"],
        );
        m.yandex_sync = Default::default();
        m.yandex_sync.poll(&m.store).unwrap();
        assert!(m.yandex_sync.imports.paused && m.yandex_sync.imports.target.is_some());
        m.yandex_sync.imports.cancel(&m.store).unwrap();
        m.yandex_sync = Default::default();
        m.yandex_sync.poll(&m.store).unwrap();
        assert!(m.yandex_sync.imports.target.is_none());
        assert!(m.store.playlists().unwrap().is_empty() && m.store.tracks().unwrap().is_empty());
    }
}
