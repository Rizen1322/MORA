use super::*;
use catalog::yandex::catalogue::Card;
use library::Source;
use tokio::sync::oneshot;

pub(super) struct Lookup {
    target: Track,
    artist: Option<String>,
    result: oneshot::Receiver<Option<Track>>,
}

fn artist_id<'a>(track: &'a Track, name: &str) -> Option<&'a str> {
    let name = normalize(name);
    if name.is_empty() {
        return None;
    }
    if !track.artist_links.is_empty() {
        let mut found = track
            .artist_links
            .iter()
            .filter(|(s, _)| normalize(s) == name);
        let id = &found.next()?.1;
        return found.all(|(_, other)| other == id).then_some(id);
    }
    let primary = motion::artist_names(&track.artist)
        .first()
        .is_some_and(|s| normalize(s) == name);
    if !primary && normalize(&track.artist) != name {
        return None;
    }
    match &track.source {
        Source::Spotify(_) => track.spotify_links.as_ref()?.artist.as_deref(),
        Source::Remote(Catalog::Yandex, _) => track.yandex_artist.as_deref(),
        Source::Remote(Catalog::SoundCloud, _) => track.soundcloud_artist.as_deref(),
        _ => None,
    }
}

fn yandex_card(track: &Track, name: Option<&str>) -> Option<Card> {
    if let Some(name) = name {
        let id = artist_id(track, name)?;
        if id.is_empty() || !id.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        return Some(Card {
            kind: Kind::Artist,
            url: format!("https://music.yandex.ru/artist/{id}"),
            title: name.into(),
            caption: crate::i18n::tr("Исполнитель", "Artist").into(),
            image: None,
        });
    }
    yandex::relation(track, Kind::Album)
}

impl Mora {
    pub(in crate::ui) fn open_track_page(&mut self, track: &Track) {
        self.track_route(track, None, false);
    }
    pub(in crate::ui) fn open_track_artist(&mut self, track: &Track, artist_name: &str) {
        let name = artist_name.trim();
        if name.is_empty() {
            return;
        }
        self.track_route(track, Some(name), false);
    }

    fn track_route(&mut self, track: &Track, artist: Option<&str>, resolved: bool) {
        self.shell.full = false;
        let page = match &track.source {
            Source::File(_) => {
                if let Some(name) = artist {
                    self.open_tab(collection::Tab::Artists);
                    self.shell.collection.group = Some((name.into(), String::new()));
                } else if !track.album.is_empty() {
                    self.open_album(track.album.clone(), home::album_artist(track).into());
                } else {
                    self.open_tab(collection::Tab::Tracks);
                    self.filter = track.title.clone();
                }
                return;
            }
            Source::Remote(k, _) => Page::Online(*k),
            Source::Spotify(_) => Page::Spotify,
        };
        if !available(page, &self.store.accounts, self.player.spotify.is_some()) {
            if page == Page::Online(Catalog::Yandex) {
                self.connect_yandex();
            } else if page == Page::Spotify {
                self.connect_spotify();
            } else {
                self.open_sources();
            }
            return;
        }
        let same = self.page == page;
        if !same {
            self.switch_page(page);
        }
        self.shell.search.route = None;
        self.pending = None;
        self.status.clear();
        let mut missing = None;
        match &track.source {
            Source::Remote(Catalog::Yandex, id) => {
                if let Some(card) = yandex_card(track, artist) {
                    self.open_catalog_card(card);
                    return;
                }
                if !resolved {
                    missing = Some(id.clone());
                } else if let Some(name) = artist {
                    self.query = name.into();
                    self.shell.search.scope = Scope::Yandex(Kind::Artist);
                    self.request_yandex();
                } else {
                    self.query = id.clone();
                    self.shell.search.scope = Scope::All;
                    self.request_yandex();
                }
            }
            Source::Spotify(uri) => {
                let link = match artist {
                    Some(name) => artist_id(track, name),
                    None => track
                        .spotify_links
                        .as_ref()
                        .and_then(|l| l.parent.as_deref()),
                };
                if let Some(uri) = link {
                    if let Some(name) = artist {
                        self.sp.artist = Some(spotify::Collection {
                            uri: uri.into(),
                            name: name.into(),
                            description:crate::i18n::tr("Исполнитель", "Artist").into(),
                            cover:None,
                        });
                    }
                    self.browse_spotify(spotify::View::Open(uri.into()), false, same);
                } else if !resolved {
                    missing = Some(uri.clone());
                } else if let Some(name) = artist {
                    self.query = name.to_string();
                    self.browse_spotify(
                        spotify::View::query(spotify::Kind::Artist, name),
                        false,
                        same,
                    );
                } else {
                    self.browse_spotify(spotify::View::Open(uri.clone()), false, same);
                }
            }
            Source::Remote(Catalog::Music, _) if artist.is_some() => {
                let name = artist.unwrap();
                self.open_catalog_card(catalog::music_artist::card(name, artist_id(track, name)));
            }
            Source::Remote(kind, id) => {
                self.shell.search.cancel();
                self.results.clear();
                self.query = match (artist, kind) {
                    (Some(name), Catalog::SoundCloud)
                        if self.store.accounts.soundcloud.is_some() =>
                    {
                        artist_id(track, name)
                            .map_or_else(|| name.into(), |id| format!("soundcloud:users:{id}"))
                    }
                    (Some(name), _) => name.into(),
                    (None, Catalog::Music) => format!("https://music.youtube.com/watch?v={id}"),
                    (None, Catalog::YouTube) => format!("https://www.youtube.com/watch?v={id}"),
                    _ => format!("{} {}", track.title, track.artist),
                };
                self.request();
            }
            Source::File(_) => unreachable!(),
        }
        if let Some(id) = missing {
            let accounts = self.store.accounts.clone();
            let api = self.player.spotify.as_ref().map(|sp| sp.api.clone());
            let (mut tx, result) = oneshot::channel();
            self.shell.search.route = Some(Lookup {
                target: track.clone(),
                artist: artist.map(str::to_owned),
                result,
            });
            tokio::spawn(async move {
                let lookup = async {
                    if page == Page::Spotify {
                        let items = api?.browse(&spotify::View::Open(id), None).await.ok()?;
                        items.tracks.into_iter().next()
                    } else {
                        catalog::search(Catalog::Yandex, &id, &accounts)
                            .await
                            .ok()?
                            .into_iter()
                            .next()
                    }
                };
                tokio::select! {_=tx.closed()=>{},t=lookup=>{let _=tx.send(t);}}
            });
        }
    }

    pub(in crate::ui) fn pending_track_route(&mut self, ui: &mut Ui) -> bool {
        let Some(mut lookup) = self.shell.search.route.take() else {
            return false;
        };
        match lookup.result.try_recv() {
            Err(oneshot::error::TryRecvError::Empty) => {
                ui.spinner();
                ui.ctx().request_repaint_after(Duration::from_millis(100));
                self.shell.search.route = Some(lookup);
                true
            }
            reply => {
                let t = reply.ok().flatten().unwrap_or(lookup.target);
                self.track_route(&t, lookup.artist.as_deref(), true);
                false
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn recording() -> Track {
        let mut t = Catalog::Yandex.track("15:27", "Test").unwrap();
        t.artist = "Foo, Bar, Guest".into();
        t.album = "EP".into();
        t.artist_links = vec![
            ("Foo, Bar".into(), "21".into()),
            ("Guest".into(), "22".into()),
        ];
        t.yandex_artist = Some("21".into());
        t
    }

    #[test]
    fn structured_artist_ids_are_resolved_by_name_including_embedded_commas() {
        let mut t = recording();
        assert_eq!(
            yandex_card(&t, None).unwrap().url,
            "https://music.yandex.ru/album/27"
        );
        assert_eq!(artist_id(&t, "Foo, Bar"), Some("21"));
        assert_eq!(artist_id(&t, "guest"), Some("22"));
        assert!(artist_id(&t, "Bar").is_none());
        t.artist_links.push(("Guest".into(), "23".into()));
        assert!(artist_id(&t, "Guest").is_none());
        t.source = Source::Spotify("spotify:track:aaaaaaaaaaaaaaaaaaaaaa".into());
        t.artist_links = vec![(
            "Guest".into(),
            "spotify:artist:bbbbbbbbbbbbbbbbbbbbbb".into(),
        )];
        assert_eq!(
            artist_id(&t, "Guest"),
            Some("spotify:artist:bbbbbbbbbbbbbbbbbbbbbb")
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn stale_wave_metadata_loads_the_requested_provider_artist_before_navigation() {
        use catalog::yandex::catalogue::View;
        let mut app = Mora::from_store(store::Store::open(None).unwrap(), String::new(), []);
        app.store.accounts.yandex = Some("fixture".into());
        let mut old = recording();
        old.artist_links.clear();
        app.open_track_artist(&old, "Guest");
        assert!(app.page == Page::Online(Catalog::Yandex));
        // Replace the suspended task before yielding. Only synthetic metadata enters the UI.
        let (tx, rx) = oneshot::channel();
        app.shell.search.route.as_mut().unwrap().result = rx;
        assert!(tx.send(Some(recording())).is_ok());
        let ctx = Context::default();
        let _ = ctx.run(Default::default(), |ctx| {
            CentralPanel::default().show(ctx, |ui| {
                app.pending_track_route(ui);
            });
        });
        assert!(
            matches!(&app.shell.search.yandex.view,Some(View::Detail(card)) if card.url.ends_with("/artist/22"))
        );
        app.open_track_page(&old);
        assert!(
            matches!(&app.shell.search.yandex.view,Some(View::Detail(card)) if card.url.ends_with("/album/27"))
        );
        app.shell.search.leave();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn music_artist_navigation_is_independent_of_yandex() {
        use catalog::yandex::catalogue::View;
        let mut app = Mora::from_store(store::Store::open(None).unwrap(), String::new(), []);
        let mut t = Catalog::Music.track("abcdefghijk", "Song").unwrap();
        t.artist_links = vec![("Artist".into(), "UCfirst".into()), ("Guest".into(), "UCsecond".into())];
        app.open_track_artist(&t, "Guest");
        assert_eq!(app.page, Page::Online(Catalog::Music));
        assert!(matches!(&app.shell.search.yandex.view, Some(View::Detail(c)) if c.url=="https://music.youtube.com/channel/UCsecond"));
        assert!(app.shell.search.yandex.pending.is_some());
        app.search_music();
        assert!(!app.catalog_detail_open());
        assert!(app.pending.is_none());
        assert_eq!(app.page, Page::Online(Catalog::Music));
    }
}
