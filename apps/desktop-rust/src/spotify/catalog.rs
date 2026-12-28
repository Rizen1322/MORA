use super::{Api, api::Access};
use crate::library::{Source, Track};
use anyhow::{Context, Result, bail, ensure};
use librespot_core::SpotifyUri;
use reqwest::Method;
use serde_json::{Value, json};

#[derive(Clone, Copy, Debug, PartialEq, Default)]
pub enum Kind {
    #[default]
    Track,
    Album,
    Artist,
    Playlist,
    Show,
    Episode,
}
pub const KINDS: [(Kind, &str); 6] = [
    (Kind::Track, "Треки"),
    (Kind::Artist, "Артисты"),
    (Kind::Album, "Альбомы"),
    (Kind::Playlist, "Плейлисты"),
    (Kind::Show, "Подкасты"),
    (Kind::Episode, "Выпуски"),
];
impl Kind {
    fn path(self) -> &'static str {
        match self {
            Self::Track => "track",
            Self::Playlist => "playlist",
            Self::Album => "album",
            Self::Artist => "artist",
            Self::Show => "show",
            Self::Episode => "episode",
        }
    }
    fn playable(self) -> bool {
        matches!(self, Self::Track | Self::Episode)
    }
}

// Only validated IDs are ever used to construct an API path.
fn link(query: &str) -> Option<(Kind, &str)> {
    let path = query.trim().split(['?', '#']).next()?.trim_end_matches('/');
    let (kind, id) = if let Some(rest) = path.strip_prefix("spotify:") {
        rest.split_once(':')?
    } else {
        let path = path.strip_prefix("https://open.spotify.com/")?;
        let path = if path.starts_with("intl-") || path.starts_with("embed/") {
            path.split_once('/')?.1
        } else {
            path
        };
        path.split_once('/')?
    };
    if id.len() != 22 || !id.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return None;
    }
    KINDS
        .iter()
        .find(|(k, _)| k.path() == kind)
        .map(|(k, _)| (*k, id))
}

pub fn public_link(track: &Track) -> Option<String> {
    let Source::Spotify(uri) = &track.source else {
        return None;
    };
    let (kind, id) = link(uri)?;
    kind.playable()
        .then(|| format!("https://open.spotify.com/{}/{id}", kind.path()))
}

// Older MORA playlists stored only base62 track IDs, in a separate table.
pub fn reference(id: &str) -> Option<Track> {
    let uri = format!("spotify:track:{id}");
    if link(&uri) != Some((Kind::Track, id)) || !SpotifyUri::from_uri(&uri).ok()?.is_playable() {
        return None;
    }
    let mut t = Track::new(
        uri.clone(),
        Source::Spotify(uri),
        crate::i18n::format_tr!("Трек Spotify · {id}", "Spotify track · {id}"),
    );
    t.artist = "Spotify".into();
    Some(t)
}

#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
pub struct Links {
    pub artist: Option<String>,
    pub parent: Option<String>,
    // A relinked recording can have a different URI in its source playlist.
    #[serde(skip)]
    pub original: Option<String>,
}

impl Track {
    pub fn fill_spotify_metadata(&mut self, data: &Track) {
        if self.duration != 0.
            || self.source != data.source
            || !matches!(self.source, Source::Spotify(_))
        {
            return;
        }
        self.duration = data.duration;
        self.title.clone_from(&data.title);
        self.artist.clone_from(&data.artist);
        self.artist_links.clone_from(&data.artist_links);
        self.album.clone_from(&data.album);
        self.album_artist.clone_from(&data.album_artist);
        self.cover.clone_from(&data.cover);
        self.spotify_links.clone_from(&data.spotify_links);
        self.track_no = data.track_no;
        self.disc_no = data.disc_no;
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub enum View {
    #[default]
    Home,
    Music,
    Podcasts,
    Saved,
    Episodes,
    TopArtists,
    Playlists,
    Albums,
    Artists,
    Shows,
    Recent,
    Top,
    Find,
    SearchAll(String),
    Search(Kind, String),
    Open(String),
}
impl View {
    pub fn artist_uri(&self) -> Option<&str> {
        match self {
            Self::Open(uri) if matches!(link(uri), Some((Kind::Artist, _))) => Some(uri),
            _ => None,
        }
    }

    pub fn home(&self) -> bool {
        matches!(self, Self::Home | Self::Music | Self::Podcasts)
    }
    pub fn search(kind: Option<Kind>, text: &str) -> Self {
        match Self::query(kind.unwrap_or_default(), text) {
            Self::Search(_, q) if kind.is_none() => Self::SearchAll(q),
            view => view,
        }
    }

    pub fn query(kind: Kind, text: &str) -> Self {
        let text = text.trim();
        if text.is_empty() {
            Self::Home
        } else if let Some((kind, id)) = link(text) {
            Self::Open(format!("spotify:{}:{id}", kind.path()))
        } else {
            Self::Search(kind, text.into())
        }
    }
}
#[derive(Clone, Debug)]
pub struct Collection {
    pub uri: String,
    pub name: String,
    pub description: String,
    pub cover: Option<String>,
}
#[derive(Clone, Debug)]
pub struct Cursor {
    pub(super) path: String,
    kind: Kind,
    parent: Option<Collection>,
}
#[derive(Clone, Default)]
pub struct Page {
    pub(super) artist: Option<Collection>,
    pub(super) partial: Option<String>,
    pub tracks: Vec<Track>,
    pub collections: Vec<Collection>,
    pub next: Option<Cursor>,
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or_default()
}
fn artists(value: &Value) -> String {
    value["artists"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|a| a["name"].as_str())
        .collect::<Vec<_>>()
        .join(", ")
}
fn cover(value: &Value) -> Option<String> {
    let images = value["images"].as_array()?;
    images
        .iter()
        .filter_map(|im| {
            let url = im["url"].as_str()?.strip_prefix("https://")?;
            let host = url.split('/').next()?;
            (host.ends_with(".scdn.co")
                || host.ends_with(".spotifycdn.com")
                || host.ends_with(".spotify.com"))
            .then(|| {
                (
                    im["width"].as_u64().unwrap_or(300).abs_diff(300),
                    format!("https://{url}"),
                )
            })
        })
        .min_by_key(|(size, _)| *size)
        .map(|(_, url)| url)
}

pub(super) fn track(value: &Value, parent: Option<&Collection>) -> Option<Track> {
    let uri = value["uri"].as_str()?;
    let (kind, _) = link(uri)?;
    if !kind.playable()
        || !SpotifyUri::from_uri(uri).ok()?.is_playable()
        || value["is_local"] == true
        || value["is_playable"] == false
    {
        return None;
    }
    let album = if kind == Kind::Episode {
        &value["show"]
    } else {
        &value["album"]
    };
    let mut t = Track::new(
        uri.into(),
        Source::Spotify(uri.into()),
        value["name"].as_str()?.into(),
    );
    t.duration = value["duration_ms"].as_u64()? as f32 / 1000.;
    t.album = album["name"]
        .as_str()
        .or_else(|| parent.map(|p| p.name.as_str()))
        .unwrap_or_default()
        .into();
    t.artist = if kind == Kind::Episode {
        t.album.clone()
    } else {
        artists(value)
    };
    t.album_artist = artists(album);
    t.year = album["release_date"]
        .as_str()
        .or_else(|| value["release_date"].as_str())
        .and_then(|s| s.get(..4)?.parse().ok());
    t.track_no = value["track_number"]
        .as_u64()
        .and_then(|n| n.try_into().ok());
    t.disc_no = value["disc_number"]
        .as_u64()
        .and_then(|n| n.try_into().ok());
    t.cover = cover(album)
        .or_else(|| cover(value))
        .or_else(|| parent.and_then(|p| p.cover.clone()));
    let related = |uri: &str, expected: Kind| {
        let (kind, id) = link(uri)?;
        (kind == expected).then(|| format!("spotify:{}:{id}", kind.path()))
    };
    t.artist_links = value["artists"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|artist| {
            let uri = related(artist["uri"].as_str()?, Kind::Artist)?;
            Some((artist["name"].as_str()?.to_string(), uri))
        })
        .collect();
    t.spotify_links = Some(Box::new(Links {
        artist: value["artists"][0]["uri"]
            .as_str()
            .and_then(|u| related(u, Kind::Artist)),
        parent: album["uri"]
            .as_str()
            .or_else(|| parent.map(|c| c.uri.as_str()))
            .and_then(|u| {
                related(
                    u,
                    if kind == Kind::Track {
                        Kind::Album
                    } else {
                        Kind::Show
                    },
                )
            }),
        original: value["linked_from"]["uri"]
            .as_str()
            .and_then(|u| related(u, kind)),
    }));
    Some(t)
}

fn collection(value: &Value) -> Option<Collection> {
    let uri = value["uri"].as_str()?;
    let (kind, _) = link(uri)?;
    let description = match kind {
        Kind::Album => artists(value),
        Kind::Artist => crate::i18n::tr("Артист", "Artist").into(),
        Kind::Playlist => value["owner"]["display_name"]
            .as_str()
            .unwrap_or(crate::i18n::tr("Плейлист", "Playlist"))
            .into(),
        Kind::Show => text(value, "publisher").into(),
        _ => return None,
    };
    Some(Collection {
        uri: uri.into(),
        name: value["name"].as_str()?.into(),
        description,
        cover: cover(value),
    })
}

fn page(data: &Value, kind: Kind, parent: Option<Collection>) -> Result<Page> {
    let mut page = Page::default();
    let items = data
        .as_array()
        .or_else(|| data["items"].as_array())
        .context(crate::i18n::tr("В ответе Spotify нет списка", "Missing list in Spotify response"))?;
    for item in items {
        let value = item
            .get("item")
            .or_else(|| item.get(kind.path()))
            .or_else(|| item.get("track"))
            .unwrap_or(item);
        if kind.playable() {
            if let Some(t) = track(value, parent.as_ref()) {
                page.tracks.push(t);
            }
        } else if let Some(c) = collection(value) {
            page.collections.push(c);
        }
    }
    page.next = data["next"].as_str().map(|path| Cursor {
        path: path.into(),
        kind,
        parent,
    });
    Ok(page)
}
// Per-account, in-memory only. A search never waits on the Home feed or an
// unrelated query. Sharing the slot coalesces identical in-flight reads.
type SearchSlot = std::sync::Arc<tokio::sync::Mutex<Option<(std::time::Instant, Page)>>>;
#[derive(Clone, Copy)]
enum Probe {
    Denied(&'static str),
    ProfileOk,
    Blocked(Access),
}

#[derive(Default)]
pub(super) struct Sections {
    probe: std::sync::Mutex<Option<(std::time::Instant, Probe)>>,
    searches: std::sync::Mutex<std::collections::VecDeque<(View, SearchSlot)>>,
    pages: tokio::sync::Mutex<
        std::collections::HashMap<(&'static str, &'static str), (std::time::Instant, Page)>,
    >,
}

impl Sections {
    fn probe(&self) -> Option<Probe> {
        self.probe
            .lock()
            .unwrap()
            .filter(|(at, _)| at.elapsed().as_secs() < 120)
            .map(|(_, probe)| probe)
    }

    fn remember(&self, probe: Probe) {
        *self.probe.lock().unwrap() = Some((std::time::Instant::now(), probe));
    }

    fn search_slot(&self, view: &View) -> SearchSlot {
        let mut recent = self.searches.lock().unwrap();
        let slot = recent
            .iter()
            .position(|(key, _)| key == view)
            .and_then(|i| recent.remove(i))
            .map(|(_, slot)| slot)
            .unwrap_or_default();
        recent.push_front((view.clone(), slot.clone()));
        recent.truncate(12);
        slot
    }

    pub(super) async fn clear(&self) {
        self.searches.lock().unwrap().clear();
        self.pages.lock().await.clear();
        *self.probe.lock().unwrap() = None;
    }
}

#[derive(Default)]
pub(crate) struct Personal {
    pub recent: Vec<Track>,
    pub saved: Vec<Track>,
    pub top: Vec<Track>,
    pub error: Option<String>,
}

impl Api {
    #[cfg(test)]
    pub(super) async fn expire_sections(&self) {
        for (at, _) in self.sections.pages.lock().await.values_mut() {
            *at -= std::time::Duration::from_secs(121);
        }
    }

    pub(crate) fn profile_blocked(&self) -> bool {
        matches!(self.sections.probe(), Some(Probe::Blocked(_)))
    }

    pub(crate) fn retry_sections(&self) {
        *self.sections.probe.lock().unwrap() = None;
    }

    pub(super) async fn check_profile(&self) -> Result<()> {
        // Discard profile data. The diagnostic only needs the result.
        match self.get("me", &[]).await {
            Ok(_) => {
                self.sections.remember(Probe::ProfileOk);
                Ok(())
            }
            Err(error) => {
                if let Some(reason @ (Access::ProfileDenied | Access::NotRegistered(_))) =
                    error.downcast_ref::<Access>()
                {
                    self.sections.remember(Probe::Blocked(*reason));
                }
                Err(error)
            }
        }
    }

    pub(crate) async fn personal(&self) -> Personal {
        let mut feed = Personal::default();
        for (path, limit, shelf) in [
            ("me/player/recently-played", "15", &mut feed.recent),
            ("me/tracks", "10", &mut feed.saved),
            ("me/top/tracks", "30", &mut feed.top),
        ] {
            match self.section(path, Kind::Track, limit).await {
                Ok(page) => *shelf = page.tracks,
                Err(error) => {
                    if error.downcast_ref::<Access>().is_some_and(|e| {
                        matches!(
                            e,
                            Access::Limited(_)
                                | Access::Quota(_)
                                | Access::TimedOut
                                | Access::Unavailable
                        )
                    }) {
                        let pages = self.sections.pages.lock().await;
                        if let Some((_, cached)) = pages.get(&(path, limit)) {
                            shelf.clone_from(&cached.tracks);
                        }
                    }
                    if self.profile_blocked() || self.cooldown().is_some() || feed.error.is_none() {
                        feed.error = Some(error.to_string());
                    }
                    if !matches!(
                        error.downcast_ref::<Access>(),
                        Some(
                            Access::Forbidden { .. }
                                | Access::Missing
                                | Access::Limited(_)
                                | Access::Quota(_)
                        )
                    ) {
                        break;
                    }
                }
            }
        }
        feed
    }

    pub(super) async fn reference_page(
        &self,
        ids: &[String],
        bulk: &mut bool,
    ) -> Result<Vec<Track>> {
        ensure!(
            ids.len() <= 50 && ids.iter().all(|id| reference(id).is_some()),
            "{}", crate::i18n::tr("Неверные ссылки Spotify", "Invalid Spotify links")
        );
        if *bulk {
            match self.get("tracks", &[("ids", &ids.join(","))]).await {
                Ok(data) => {
                    let items = data["tracks"]
                        .as_array()
                        .context(crate::i18n::tr("В ответе Spotify нет списка", "Missing list in Spotify response"))?;
                    return Ok(items.iter().filter_map(|v| track(v, None)).collect());
                }
                Err(e) if matches!(e.downcast_ref::<Access>(), Some(Access::Missing)) => {
                    // A missing bulk endpoint may support individual items. Never fan out a 403.
                    *bulk = false;
                }
                Err(e) => return Err(e),
            }
        }
        let mut items = vec![];
        for id in ids {
            match self.get(&format!("tracks/{id}"), &[]).await {
                Ok(v) => items.extend(track(&v, None)),
                Err(e) if matches!(e.downcast_ref::<Access>(), Some(Access::Missing)) => {}
                Err(e) => return Err(e),
            }
        }
        Ok(items)
    }

    pub(super) async fn next_playable(&self, mut cursor: Cursor) -> Result<Page> {
        // Regional restrictions and unavailable local entries can leave a whole page empty.
        let mut visited = std::collections::HashSet::new();
        loop {
            ensure!(
                visited.len() < 10 && visited.insert(cursor.path.clone()),
                "{}", crate::i18n::tr("Некорректная страница Spotify", "Invalid Spotify page")
            );
            let mut page = self.browse(&View::Saved, Some(cursor)).await?;
            if page
                .next
                .as_ref()
                .is_some_and(|c| visited.contains(&c.path))
            {
                page.next = None;
            }
            if !page.tracks.is_empty() || page.next.is_none() {
                return Ok(page);
            }
            cursor = page.next.unwrap();
        }
    }
    async fn section(&self, path: &'static str, kind: Kind, limit: &'static str) -> Result<Page> {
        // Serialize shelf reads and recheck the cache and cooldown *after*
        // admission. Concurrent catalog, Home and wave requests share the result.
        let mut pages = self.sections.pages.lock().await;
        let key = (path, limit);
        if let Some((at, items)) = pages.get(&key)
            && at.elapsed().as_secs() < 120
        {
            return Ok(items.clone());
        }
        // The Wave requests 50 records. An already complete shorter response
        // is identical. Never splice pages or manufacture a pagination cursor.
        if limit == "50"
            && let Some((_, (_, items))) = pages.iter().find(|((p, _), (at, items))| {
                *p == path && items.next.is_none() && at.elapsed().as_secs() < 120
            })
        {
            return Ok(items.clone());
        }
        if let Some(Probe::Blocked(reason)) = self.sections.probe() {
            bail!(reason);
        }
        let body = match self.get(path, &[("limit", limit)]).await {
            Ok(body) => body,
            Err(error) => {
                match error.downcast_ref::<Access>() {
                    Some(reason @ Access::NotRegistered(_)) => {
                        self.sections.remember(Probe::Blocked(*reason))
                    }
                    Some(Access::Forbidden { .. }) => match self.sections.probe() {
                        // Only probe after denials on two distinct shelves. The
                        // existing shelf lock coalesces Home, catalog and Wave.
                        Some(Probe::Denied(other)) if other != path => self.check_profile().await?,
                        None => self.sections.remember(Probe::Denied(path)),
                        _ => {}
                    },
                    _ => {}
                }
                return Err(error);
            }
        };
        let items = page(&body, kind, None)?;
        pages.insert(key, (std::time::Instant::now(), items.clone()));
        Ok(items)
    }

    // Keep the home feed separate from album and playlist pagination.
    async fn home(&self, view: &View) -> Result<Page> {
        use Kind::*;
        let parts: &[_] = match view {
            View::Music => &[
                ("me/albums", Album, "6"),
                ("me/top/artists", Artist, "5"),
                ("me/top/tracks", Track, "30"),
            ],
            View::Podcasts => &[("me/shows", Show, "8"), ("me/episodes", Episode, "20")],
            _ => &[
                ("me/playlists", Playlist, "4"),
                ("me/shows", Show, "2"),
                ("me/player/recently-played", Track, "15"),
                ("me/tracks", Track, "10"),
            ],
        };
        let mut feed = Page::default();
        let mut seen = std::collections::HashSet::new();
        let mut error = None;
        for &(path, kind, limit) in parts {
            match self.section(path, kind, limit).await {
                Ok(items) => {
                    feed.collections.extend(
                        items
                            .collections
                            .into_iter()
                            .filter(|c| seen.insert(c.uri.clone())),
                    );
                    feed.tracks.extend(
                        items
                            .tracks
                            .into_iter()
                            .filter(|t| seen.insert(t.id.clone())),
                    );
                }
                Err(e) => {
                    if !matches!(
                        e.downcast_ref::<Access>(),
                        Some(Access::Forbidden { .. } | Access::Missing)
                    ) {
                        // A partial refresh must not overwrite a complete cached feed.
                        return Err(e);
                    }
                    if error.is_none() {
                        error = Some(e)
                    }
                }
            }
        }
        if seen.is_empty()
            && let Some(e) = error
        {
            return Err(e);
        }
        Ok(feed)
    }

    pub async fn browse(&self, view: &View, cursor: Option<Cursor>) -> Result<Page> {
        if cursor.is_none() && matches!(view, View::Search(..) | View::SearchAll(_)) {
            let slot = self.sections.search_slot(view);
            let mut cached = slot.lock().await;
            if let Some((at, page)) = cached.as_ref()
                && at.elapsed().as_secs() < 45
            {
                return Ok(page.clone());
            }
            let items = self.read_page(view, None).await?;
            *cached = Some((std::time::Instant::now(), items.clone()));
            return Ok(items);
        }
        self.read_page(view, cursor).await
    }

    // The Personal API no longer exposes artist top tracks. A name search
    // returns namesakes too, so require this exact Spotify artist in the credits.
    pub(super) async fn artist_detail(
        &self,
        view: &View,
        hint: Option<Collection>,
    ) -> Result<Page> {
        let uri = view
            .artist_uri()
            .context(crate::i18n::tr("Неверная ссылка исполнителя Spotify", "Invalid Spotify artist link"))?;
        let mut releases = match self.browse(view, None).await {
            Ok(items) => items,
            Err(e) if hint.is_some() && e.downcast_ref::<Access>().is_none() => Page {
                partial: Some(crate::i18n::format_tr!("Дискография · {e}", "Discography · {e}")),
                ..Default::default()
            },
            Err(e) => return Err(e),
        };
        if let Some(known) = hint.filter(|artist| artist.uri == uri) {
            releases.artist = Some(known);
        }
        // An artist link can have no releases or only compilations with
        // incomplete credits. Only then do we need a separate artist lookup.
        if releases.artist.is_none() {
            let (_, id) = link(uri).context(crate::i18n::tr("Неверная ссылка исполнителя Spotify", "Invalid Spotify artist link"))?;
            match self.get(&format!("artists/{id}"), &[]).await {
                Ok(data) => releases.artist = collection(&data).filter(|a| a.uri == uri),
                Err(e) if releases.collections.is_empty() => return Err(e),
                Err(e) => releases.partial = Some(crate::i18n::format_tr!("Исполнитель · {e}", "Artist · {e}")),
            }
        }
        if let Some(artist) = releases
            .artist
            .as_ref()
            .filter(|a| !a.name.trim().is_empty())
        {
            let q = format!("artist:\"{}\"", artist.name.replace('"', " "));
            match self.browse(&View::Search(Kind::Track, q), None).await {
                Ok(mut found) => {
                    found
                        .tracks
                        .retain(|t| t.artist_links.iter().any(|(_, id)| id == uri));
                    releases.tracks = found.tracks;
                }
                Err(e) if releases.collections.is_empty() => return Err(e),
                Err(e) => releases.partial = Some(crate::i18n::format_tr!("Треки · {e}", "Tracks · {e}")),
            }
        }
        Ok(releases)
    }

    async fn read_page(&self, view: &View, cursor: Option<Cursor>) -> Result<Page> {
        if let Some(c) = cursor {
            let data = self.get(&c.path, &[]).await?;
            let items = data.get(format!("{}s", c.kind.path())).unwrap_or(&data);
            return page(items, c.kind, c.parent);
        }
        let limited = &[("limit", "50")];
        let (kind, path) = match view {
            View::Home | View::Music | View::Podcasts => return self.home(view).await,
            View::Episodes => (Kind::Episode, "me/episodes"),
            View::TopArtists => (Kind::Artist, "me/top/artists"),
            View::Saved => (Kind::Track, "me/tracks"),
            View::Playlists => (Kind::Playlist, "me/playlists"),
            View::Albums => (Kind::Album, "me/albums"),
            View::Shows => (Kind::Show, "me/shows"),
            View::Top => (Kind::Track, "me/top/tracks"),
            View::Recent => (Kind::Track, "me/player/recently-played"),
            View::Artists => {
                let data = self
                    .get("me/following", &[("type", "artist"), ("limit", "50")])
                    .await?;
                return page(&data["artists"], Kind::Artist, None);
            }
            View::Find => return Ok(Page::default()),
            View::SearchAll(q) => {
                // One request for the overview. Each section has its own cursor,
                // so only the corresponding single-type view may paginate.
                let data = self
                    .get(
                        "search",
                        &[
                            ("type", "track,artist,album,playlist,show"),
                            ("q", q),
                            ("limit", "5"),
                        ],
                    )
                    .await?;
                let mut summary = Page::default();
                let mut found = false;
                for kind in [
                    Kind::Track,
                    Kind::Artist,
                    Kind::Album,
                    Kind::Playlist,
                    Kind::Show,
                ] {
                    let Some(section) = data
                        .get(format!("{}s", kind.path()))
                        .filter(|v| !v.is_null())
                    else {
                        continue;
                    };
                    let items = page(section, kind, None)?;
                    found = true;
                    summary.tracks.extend(items.tracks);
                    summary.collections.extend(items.collections);
                }
                ensure!(found, "{}", crate::i18n::tr("В ответе Spotify нет разделов поиска", "Missing search sections in Spotify response"));
                return Ok(summary);
            }
            View::Search(kind, q) => {
                let data = self
                    .get(
                        "search",
                        &[("type", kind.path()), ("q", q), ("limit", "10")],
                    )
                    .await?;
                return page(&data[format!("{}s", kind.path())], *kind, None);
            }
            View::Open(uri) => {
                let (kind, id) = link(uri).context(crate::i18n::tr("Неверная ссылка Spotify", "Invalid Spotify link"))?;
                let path = format!("{}s/{id}", kind.path());
                match kind {
                    Kind::Playlist => {
                        let response = self.get(&format!("{path}/items"), limited).await;
                        let data = match response {
                            Err(e)
                                if matches!(e.downcast_ref::<Access>(), Some(Access::Missing)) =>
                            {
                                self.get(&format!("{path}/tracks"), limited).await?
                            }
                            other => other?,
                        };
                        return page(&data, Kind::Track, None);
                    }
                    Kind::Artist => {
                        // Personal API caps this endpoint at 10, unlike library pages.
                        let data = self
                            .get(&format!("{path}/albums"), &[("limit", "10")])
                            .await?;
                        let mut releases = page(&data, Kind::Album, None)?;
                        releases.artist = data["items"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(|album| album["artists"].as_array())
                            .flatten()
                            .find(|a| a["uri"] == uri.as_str())
                            .and_then(collection);
                        return Ok(releases);
                    }
                    _ => {}
                }
                let data = self.get(&path, &[]).await?;
                if kind.playable() {
                    let t = track(&data, None).context(crate::i18n::tr("Этот трек недоступен в Spotify", "Track unavailable on Spotify"))?;
                    return Ok(Page {
                        tracks: vec![t],
                        ..Default::default()
                    });
                }
                let sub = if kind == Kind::Album {
                    Kind::Track
                } else {
                    Kind::Episode
                };
                return page(&data[format!("{}s", sub.path())], sub, collection(&data));
            }
        };
        if matches!(view, View::Saved | View::Top | View::Recent) {
            return self.section(path, kind, "50").await;
        }
        page(&self.get(path, limited).await?, kind, None)
    }

    pub async fn set_saved(&self, uri: &str, save: bool) -> Result<()> {
        let (kind, id) = link(uri).context(crate::i18n::tr("Неверный объект Spotify", "Invalid Spotify item"))?;
        let uri = format!("spotify:{}:{id}", kind.path());
        let method = if save { Method::PUT } else { Method::DELETE };
        let mut url = self.url("me/library")?;
        url.query_pairs_mut().append_pair("uris", &uri);
        match self.request(method.clone(), url, None).await {
            Err(e) if matches!(e.downcast_ref::<Access>(), Some(Access::Missing)) => {
                let mut url = match kind {
                    Kind::Artist => self.url("me/following?type=artist")?,
                    Kind::Playlist => self.url(&format!("playlists/{id}/followers"))?,
                    _ => self.url(&format!("me/{}s", kind.path()))?,
                };
                if kind != Kind::Playlist {
                    url.query_pairs_mut().append_pair("ids", id);
                }
                self.request(method, url, None).await?;
            }
            result => {
                result?;
            }
        }
        Ok(())
    }

    pub async fn create_playlist(&self, name: &str) -> Result<String> {
        let name = name.trim();
        ensure!(
            (1..=100).contains(&name.chars().count()),
            "{}", crate::i18n::tr("Введите название плейлиста", "Enter a playlist name")
        );
        let info = self
            .request(
                Method::POST,
                self.url("me/playlists")?,
                Some(json!({"name":name,"public":false})),
            )
            .await?;
        let uri = info["uri"]
            .as_str()
            .context(crate::i18n::tr("Spotify не вернул созданный плейлист", "Spotify did not return the new playlist"))?;
        ensure!(
            matches!(link(uri), Some((Kind::Playlist, _))),
            "{}", crate::i18n::tr("Неверная ссылка на плейлист", "Invalid playlist link")
        );
        Ok(uri.into())
    }

    pub async fn add_to_playlist(&self, list: &str, track: &str) -> Result<()> {
        let Some((Kind::Playlist, id)) = link(list) else {
            bail!("{}", crate::i18n::tr("Неверная ссылка на плейлист", "Invalid playlist link"))
        };
        let (kind, track_id) = link(track)
            .filter(|(k, _)| k.playable())
            .context(crate::i18n::tr("Нужен трек или выпуск Spotify", "Choose a Spotify track or episode"))?;
        let body = json!({"uris":[format!("spotify:{}:{track_id}",kind.path())]});
        let url = self.url(&format!("playlists/{id}/items"))?;
        match self.request(Method::POST, url, Some(body.clone())).await {
            Err(e) if matches!(e.downcast_ref::<Access>(), Some(Access::Missing)) => {
                self.request(
                    Method::POST,
                    self.url(&format!("playlists/{id}/tracks"))?,
                    Some(body),
                )
                .await?;
            }
            other => {
                other?;
            }
        }
        Ok(())
    }

    pub async fn remove_from_playlist(&self, list: &str, item: &str) -> Result<()> {
        let Some((Kind::Playlist, id)) = link(list) else {
            bail!("{}", crate::i18n::tr("Неверная ссылка на плейлист", "Invalid playlist link"))
        };
        let (kind, key) = link(item)
            .filter(|(k, _)| k.playable())
            .context(crate::i18n::tr("Нужен трек или выпуск Spotify", "Choose a Spotify track or episode"))?;
        let uri = format!("spotify:{}:{key}", kind.path());
        let metadata = self
            .get(&format!("playlists/{id}"), &[("fields", "snapshot_id")])
            .await?;
        let snapshot = metadata["snapshot_id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .context(crate::i18n::tr("Spotify не вернул версию плейлиста", "Spotify returned no playlist version"))?;
        let url = self.url(&format!("playlists/{id}/items"))?;
        let body = json!({"snapshot_id":snapshot,"items":[{"uri":uri}]});
        match self.request(Method::DELETE, url, Some(body)).await {
            Err(e) if matches!(e.downcast_ref::<Access>(), Some(Access::Missing)) => {
                let old = json!({"snapshot_id":snapshot,"tracks":[{"uri":uri}]});
                self.request(
                    Method::DELETE,
                    self.url(&format!("playlists/{id}/tracks"))?,
                    Some(old),
                )
                .await?;
            }
            other => {
                other?;
            }
        }
        Ok(())
    }

    pub async fn radio(&self, seed: Option<&Track>, offset: usize) -> Result<Vec<Track>> {
        let mut pool = vec![];
        let mut contributors = vec![View::Saved, View::Top, View::Recent];
        if let Some(artist) = seed
            .map(|t| t.artist.split(',').next().unwrap_or("").trim())
            .filter(|a| !a.is_empty())
        {
            contributors.insert(0, View::Search(Kind::Track, format!("artist:\"{artist}\"")));
        }
        let mut last_error = None;
        for view in contributors {
            let response = if view == View::Saved && offset >= 50 {
                let start = (offset / 50 * 50).to_string();
                self.get("me/tracks", &[("offset", &start), ("limit", "50")])
                    .await
                    .and_then(|v| page(&v, Kind::Track, None))
            } else {
                self.browse(&view, None).await
            };
            match response {
                Ok(items) => pool.extend(items.tracks),
                Err(e)
                    if matches!(
                        e.downcast_ref::<Access>(),
                        Some(Access::Forbidden { .. } | Access::Missing)
                    ) =>
                {
                    last_error = Some(e)
                }
                Err(e) if pool.is_empty() => return Err(e),
                Err(_) => break,
            }
        }
        if pool.is_empty() {
            if let Some(e) = last_error {
                return Err(e);
            }
            bail!("{}", crate::i18n::tr("Spotify не вернул треки для волны", "Spotify returned no tracks for My Wave"));
        }
        Ok(pool)
    }
}
