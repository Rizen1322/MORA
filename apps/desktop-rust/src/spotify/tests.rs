use super::*;
use serde_json::{Value, json};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

#[test]
fn local_player_bitrate_follows_quality_with_no_fake_lossless_mode() {
    assert_eq!(bitrate(Quality::Economy), Bitrate::Bitrate96);
    assert_eq!(bitrate(Quality::High), Bitrate::Bitrate320);
    assert_eq!(bitrate(Quality::Lossless), Bitrate::Bitrate320);
}

const FIRST: &str = "spotify:track:0123456789012345678901";
const SECOND: &str = "spotify:track:1123456789012345678901";
fn test_item(uri: &str) -> Track {
    Track::new(uri.into(), Source::Spotify(uri.into()), "Test".into())
}
fn item(uri: &str) -> Value {
    json!({"uri":uri,"name":"Test","artists":[{"name":"A"},{"name":"B"}],"duration_ms":90000})
}
#[tokio::test]
async fn home_filters_survive_one_blocked_section_and_only_dedupe_the_feed() {
    let rows = json!({"items":[{"track":item(FIRST)},{"track":item(FIRST)},{"track":item(SECOND)}],"next":"me/tracks?offset=3"});
    let (api, task) = fixture(vec![
        (403, json!({})),
        (200, rows.clone()),
        (200, rows.clone()),
        (200, rows.clone()),
        (200, rows),
    ])
    .await;
    let home = api
        .browse(&View::query(Kind::Track, ""), None)
        .await
        .unwrap();
    assert_eq!(home.tracks.len(), 2);
    assert_eq!(home.tracks[0].id, FIRST);
    assert_eq!(home.tracks[1].id, SECOND);
    assert!(home.next.is_none());
    let saved = api.browse(&View::Saved, None).await.unwrap();
    assert_eq!(saved.tracks.len(), 3);
    assert!(saved.next.is_some());
    let log = task.await.unwrap();
    for path in [
        "me/tracks?limit=10",
        "me/player/recently-played?limit=15",
        "me/playlists?limit=4",
        "me/shows?limit=2",
    ] {
        assert!(log.iter().any(|url| url.contains(path)), "{log:?}");
    }

    let episode = json!({"episode":item("spotify:episode:2123456789012345678901")});
    let show = json!({"show":{"uri":"spotify:show:3123456789012345678901","name":"Проверка"}});
    let (api, task) = fixture(vec![(200, json!({"items":[episode,show]})); 2]).await;
    let podcasts = api.browse(&View::Podcasts, None).await.unwrap();
    assert_eq!(podcasts.collections.len(), 1);
    assert_eq!(podcasts.tracks.len(), 1);
    let log = task.await.unwrap();
    assert!(log.iter().any(|q| q.contains("/me/episodes?")));
    assert!(log.iter().any(|q| q.contains("/me/shows?")));

    let (api, task) = fixture(vec![(403, json!({})); 3]).await;
    assert!(api.browse(&View::Music, None).await.is_err());
    assert_eq!(task.await.unwrap().len(), 3);
}
#[tokio::test]
async fn playlist_references_survive_partial_metadata_and_single_item_only_access() {
    let ids = [FIRST, SECOND].map(|uri| uri.strip_prefix("spotify:track:").unwrap().to_owned());
    let (api, server) = fixture(vec![
        (200, json!({"tracks":[null,item(SECOND)]})),
        (404, Value::Null),
        (200, item(FIRST)),
        (404, Value::Null),
        (200, item(SECOND)),
    ])
    .await;
    let mut bulk = true;
    assert!(
        api.reference_page(&["bad?id".into()], &mut bulk)
            .await
            .is_err()
    );
    let result = api.reference_page(&ids, &mut bulk).await.unwrap();
    assert_eq!(result.len(), 1);
    let mut missing = reference(&ids[0]).unwrap();
    missing.reaction = 1;
    missing.fill_spotify_metadata(&result[0]);
    assert_eq!(missing.duration, 0.);
    let single = api.reference_page(&ids, &mut bulk).await.unwrap();
    assert!(!bulk);
    assert_eq!(single.len(), 1);
    missing.fill_spotify_metadata(&single[0]);
    assert_eq!(missing.duration, 90.);
    assert_eq!(missing.reaction, 1);
    assert_eq!(missing.title, "Test");
    api.reference_page(&ids[1..], &mut bulk).await.unwrap();
    let calls = server.await.unwrap();
    assert!(
        calls[0].starts_with("GET /v1/tracks?ids=0123456789012345678901%2C1123456789012345678901 ")
    );
    assert!(calls[4].starts_with("GET /v1/tracks/1123456789012345678901 "));
}

impl Spotify {
    pub(crate) async fn mock(
        pages: Vec<(u16, Value)>,
    ) -> (Self, tokio::task::JoinHandle<Vec<String>>) {
        let (api, server) = fixture(pages).await;
        (account(api), server)
    }
    pub(crate) fn fixture() -> Self {
        account(Api::fixture("http://127.0.0.1:1/v1/".into()))
    }
}

fn account(api: Api) -> Spotify {
    Spotify {
        api,
        native: None,
        remote: None,
        pending_device: false,
        shuffle: false,
        repeat: Repeat::Off,
        remembered: false,
        notice: String::new(),
        client_id: SessionConfig::default().client_id,
        device_id: "local".into(),
        connecting: None,
    }
}

#[tokio::test]
async fn player_connection_failure_preserves_a_selection_and_never_takes_over_local_audio() {
    let mut m =
        crate::Mora::from_store(crate::store::Store::open(None).unwrap(), String::new(), []);
    let (api, _server) = fixture(vec![]).await;
    let (tx, rx) = tokio::sync::oneshot::channel();
    m.player.spotify = Some(account(api));
    m.player.spotify.as_mut().unwrap().connecting = Some(rx);
    m.player.start(vec![test_item(FIRST), test_item(SECOND)], 1);
    assert!(m.player.loading());
    assert!(tx.send(Err("offline".to_string())).is_ok());
    m.poll_spotify();
    assert!(m.player.paused && m.player.dormant && !m.player.loading());
    assert_eq!(m.player.index, 1);
    assert_eq!(m.player.error, "offline");
    let (tx, rx) = tokio::sync::oneshot::channel();
    m.player.spotify.as_mut().unwrap().connecting = Some(rx);
    m.player.start(
        vec![Track::new(
            "x".into(),
            Source::File("x.wav".into()),
            "Local".into(),
        )],
        0,
    );
    drop(tx);
    m.poll_spotify();
    assert!(!m.player.paused && !m.player.dormant);
    assert_eq!(m.player.current().unwrap().id, "x");
}

#[tokio::test]
async fn connect_poll_recovers_from_a_transient_outage_without_replaying_commands() {
    let status = json!({"device":{"id":"desk","volume_percent":70},"item":item(FIRST),
        "progress_ms":3200,"is_playing":true,"shuffle_state":false,"repeat_state":"track"});
    let (api, server) = fixture(vec![(503, Value::Null), (200, status)]).await;
    let remote = Remote::select(
        api,
        Device {
            id: "desk".into(),
            name: "Test".into(),
            active: true,
        },
        false,
    );
    let state = tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            if let Some(result) = remote.next_event() {
                break result.unwrap();
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert!(state.playing && !state.shuffle);
    assert_eq!(state.pos, 3.2);
    assert_eq!(state.repeat, Repeat::One);
    assert_eq!(state.volume, Some(0.7));
    let requests = server.await.unwrap();
    assert_eq!(requests.len(), 2);
    assert!(requests.iter().all(|l| l.starts_with("GET /v1/me/player?")));
}

#[test]
fn connect_context_preserves_order_and_stops_at_other_sources() {
    let local = Track::new(
        "x".into(),
        Source::File("private.wav".into()),
        "Local".into(),
    );
    let queue = [
        local.clone(),
        test_item(FIRST),
        test_item(SECOND),
        local,
        test_item(FIRST),
    ];
    let (start, uris) = context(&queue, 2);
    assert_eq!(start, 1);
    assert_eq!(uris, [FIRST, SECOND]);
    assert_eq!(context(&queue, 4).1, [FIRST]);
    let mut tracks = [test_item(FIRST), test_item(SECOND), test_item(FIRST)];
    tracks[1].reaction = -1;
    assert_eq!(context(&tracks, 0).1, [FIRST]);
    assert_eq!(context(&tracks, 2), (2, vec![FIRST.into()]));
    assert_eq!(context(&tracks, 1).1, [FIRST, SECOND, FIRST]);
}
#[test]
fn accepts_only_spotify_resources() {
    assert_eq!(
        View::query(
            Kind::Track,
            "https://open.spotify.com/intl-ru/track/0123456789012345678901?si=x"
        ),
        View::Open(FIRST.into())
    );
    assert_eq!(
        View::query(Kind::Track, "spotify:album:0123456789012345678901"),
        View::Open("spotify:album:0123456789012345678901".into())
    );
    assert!(!matches!(
        View::query(
            Kind::Track,
            "https://other.invalid/track/0123456789012345678901"
        ),
        View::Open(_)
    ));
    assert!(!matches!(
        View::query(Kind::Track, "spotify:track:../bad"),
        View::Open(_)
    ));
    let api = Api::fixture("https://api.spotify.com/v1/".into());
    for path in [
        "https://example.org/v1/search",
        "//user@api.spotify.com/v1/",
        "../v2/tracks",
        "http://api.spotify.com/v1/search",
        "https://api.spotify.com.other/v1/search",
    ] {
        assert!(api.url(path).is_err());
    }
}

pub(super) async fn fixture(
    pages: Vec<(u16, Value)>,
) -> (Api, tokio::task::JoinHandle<Vec<String>>) {
    mock_server(pages, None).await
}

async fn mock_server(
    pages: Vec<(u16, Value)>,
    counter: Option<std::sync::Arc<std::sync::atomic::AtomicUsize>>,
) -> (Api, tokio::task::JoinHandle<Vec<String>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/v1/", listener.local_addr().unwrap());
    let task = tokio::spawn(async move {
        let mut lines = vec![];
        let mut bearer = "test".to_string();
        for (status, data) in pages {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = vec![0; 8192];
            let mut n = 0;
            while !buf[..n].windows(4).any(|w| w == b"\r\n\r\n") {
                let read = socket.read(&mut buf[n..]).await.unwrap();
                assert!(read > 0);
                n += read;
            }
            let end = buf[..n].windows(4).position(|w| w == b"\r\n\r\n").unwrap() + 4;
            let length = std::str::from_utf8(&buf[..end])
                .unwrap()
                .lines()
                .find_map(|s| s.strip_prefix("content-length: ")?.parse::<usize>().ok())
                .unwrap_or_default();
            if n < end + length {
                socket.read_exact(&mut buf[n..end + length]).await.unwrap();
            }
            let request = std::str::from_utf8(&buf[..end + length]).unwrap();
            if request.starts_with("POST /v1/token ") {
                assert!(!request.contains("authorization: Bearer"));
                if let Some(token) = data["access_token"].as_str() {
                    bearer = token.to_string();
                }
            } else {
                assert!(request.contains(&format!("authorization: Bearer {bearer}\r\n")));
            }
            let mut line = request.lines().next().unwrap().to_string();
            if length > 0 {
                line.push_str(&request[end..]);
            }
            lines.push(line);
            if let Some(calls) = &counter {
                calls.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
            let body = if data == "test-malformed-body" {
                "<invalid>".into()
            } else {
                data.to_string()
            };
            socket.write_all(format!("HTTP/1.1 {status} Test\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",body.len()).as_bytes()).await.unwrap();
        }
        lines
    });
    (Api::fixture(base), task)
}

#[tokio::test]
async fn a_401_rotates_credentials_once_and_logout_invalidates_cloned_clients() {
    let response = |access: &str, refresh: &str| json!({"access_token":access,"token_type":"Bearer","refresh_token":refresh,"expires_in":3600});
    let (api, server) = fixture(vec![
        (401, Value::Null),
        (200, response("second", "rotated")),
        (200, json!({"ok":true})),
        (401, Value::Null),
        (200, response("third", "next")),
        (200, json!({"ok":true})),
    ])
    .await;
    let other = api.clone();
    for token in ["second", "third"] {
        assert_eq!(api.get("me", &[]).await.unwrap()["ok"], true);
        assert_eq!(other.access().await.unwrap(), token);
    }
    let requests = server.await.unwrap();
    assert!(requests[1].contains("refresh_token=test-refresh"));
    assert!(requests[4].contains("refresh_token=rotated"));
    api.logout().await.unwrap();
    assert!(other.access().await.is_err());
}

#[tokio::test]
async fn playlist_writes_are_explicit_private_and_limited_to_validated_objects() {
    let list = "spotify:playlist:0123456789012345678901";
    let (api, server) = fixture(vec![
        (201, json!({"uri":list})),
        (404, Value::Null),
        (201, json!({"snapshot_id":"s"})),
        (204, Value::Null),
    ])
    .await;
    assert!(api.create_playlist("   ").await.is_err());
    assert!(
        api.add_to_playlist("https://example.com/x", FIRST)
            .await
            .is_err()
    );
    assert!(api.add_to_playlist(list, list).await.is_err());
    let uri = api.create_playlist("  Тест  ").await.unwrap();
    api.add_to_playlist(&uri, FIRST).await.unwrap();
    api.set_saved(list, true).await.unwrap();
    let calls = server.await.unwrap();
    assert!(calls[0].starts_with("POST /v1/me/playlists "));
    assert!(calls[0].contains("\"public\":false") && calls[0].contains("\"name\":\"Тест\""));
    assert!(calls[1].contains("/items ") && calls[1].contains(FIRST));
    assert!(calls[2].contains("/tracks ") && calls[2].contains(FIRST));
    assert!(calls[3].starts_with("PUT /v1/me/library?uris=spotify%3Aplaylist%3A"));
}
#[tokio::test]
async fn importing_uses_all_pages_and_does_not_duplicate_a_second_import() {
    let (api, server) = fixture(vec![
        (
            200,
            json!({"items":[item(FIRST)],"next":"/v1/me/tracks?offset=50"}),
        ),
        (
            200,
            json!({"items":[null],"next":"/v1/me/tracks?offset=100"}),
        ),
        (200, json!({"items":[item(SECOND),item(SECOND)]})),
    ])
    .await;
    let mut m =
        crate::Mora::from_store(crate::store::Store::open(None).unwrap(), String::new(), []);
    m.page = crate::Page::Spotify;
    let first = api.browse(&View::Saved, None).await.unwrap();
    m.player.spotify = Some(account(api));
    m.show_spotify(first, false);
    m.import_spotify();
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        while m.pending.is_some() {
            tokio::task::yield_now().await;
            m.poll();
        }
    })
    .await
    .unwrap();
    assert!(m.sp.importing.is_none());
    assert!(m.status.is_empty());
    assert_eq!(
        m.results.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(),
        [FIRST, SECOND, SECOND]
    );
    assert_eq!(server.await.unwrap().len(), 3);
    assert!(m.store.playlists().unwrap().is_empty());
    m.store
        .import_spotify(None, "Копия", m.results.clone())
        .unwrap();
    let copy = m.store.playlists().unwrap().remove(0);
    m.store
        .import_spotify(Some(&copy), "", m.results.clone())
        .unwrap();
    assert_eq!(m.store.playlist_tracks(&copy, &[]).unwrap().len(), 3);
}

#[tokio::test]
async fn long_queue_continues_across_empty_pages_without_looping_or_losing_duplicates() {
    let (api, server) = fixture(vec![
        (
            200,
            json!({"items":[item(FIRST)],"next":"/v1/me/tracks?offset=50"}),
        ),
        (
            200,
            json!({"items":[{"track":null}],"next":"/v1/me/tracks?offset=100"}),
        ),
        (
            200,
            json!({"items":[item(SECOND),item(SECOND)],"next":"/v1/me/tracks?offset=100"}),
        ),
    ])
    .await;
    let first = api.browse(&View::Saved, None).await.unwrap();
    let page = api.next_playable(first.next.unwrap()).await.unwrap();
    assert_eq!(page.tracks.len(), 2);
    assert!(page.next.is_none());
    assert_eq!(server.await.unwrap().len(), 3);
}
#[tokio::test]
async fn service_search_and_both_playlist_formats() {
    let (api,server)=fixture(vec![
        (200,json!({"tracks":{"items":[item(FIRST)],"next":"/v1/search?offset=10"}})),
        (200,json!({"tracks":{"items":[item(SECOND)]}})),
        (404,Value::Null),
        (200,json!({"items":[{"track":item(FIRST)},{"track":null},{"item":item(SECOND)},{"item":{"is_local":true}}]})),
    ]).await;
    let view = View::query(Kind::Track, "a & b");
    let page = api.browse(&view, None).await.unwrap();
    let t = &page.tracks[0];
    assert_eq!(t.artist, "A, B");
    assert_eq!(t.duration, 90.);
    let second = api.browse(&view, page.next).await.unwrap();
    assert_eq!(second.tracks[0].id, SECOND);
    let list = View::Open("spotify:playlist:0123456789012345678901".into());
    let items = api.browse(&list, None).await.unwrap();
    assert_eq!(items.tracks.len(), 2);
    let calls = server.await.unwrap();
    assert!(calls[0].contains("q=a+%26+b"));
    assert!(calls[1].contains("/v1/search?offset=10"));
    assert!(calls[2].contains("/items?"));
    assert!(calls[3].contains("/tracks?"));
}
#[tokio::test]
async fn playlist_removal_uses_the_original_uri_and_rejects_missing_versions() {
    let list = "spotify:playlist:0123456789012345678901";
    let mut entry = item(SECOND);
    entry["linked_from"] = json!({"uri":FIRST});
    entry["artists"][0]["uri"] = "spotify:artist:2123456789012345678901".into();
    let (api, server) = fixture(vec![
        (200, json!({"items":[{"item":entry}]})),
        (200, json!({})),
        (200, json!({"snapshot_id":"v4"})),
        (200, json!({"snapshot_id":"v5"})),
    ])
    .await;
    let view = View::Open(list.into());
    let items = api.browse(&view, None).await.unwrap();
    let links = items.tracks[0].spotify_links.as_ref().unwrap();
    assert_eq!(
        links.artist.as_deref(),
        Some("spotify:artist:2123456789012345678901")
    );
    assert_eq!(links.original.as_deref(), Some(FIRST));
    assert!(api.remove_from_playlist(FIRST, SECOND).await.is_err());
    assert!(api.remove_from_playlist(list, "../bad").await.is_err());
    assert!(api.remove_from_playlist(list, SECOND).await.is_err());
    api.remove_from_playlist(list, links.original.as_ref().unwrap())
        .await
        .unwrap();
    let calls = server.await.unwrap();
    assert!(calls[3].starts_with("DELETE /v1/playlists/0123456789012345678901/items "));
    let body: Value = serde_json::from_str(&calls[3][calls[3].find('{').unwrap()..]).unwrap();
    assert_eq!(body, json!({"items":[{"uri":FIRST}],"snapshot_id":"v4"}));
}

#[tokio::test]
async fn album_tracks_inherit_metadata_and_library_writes_use_validated_uris() {
    let (api,server)=fixture(vec![
        (200,json!({"uri":"spotify:album:0123456789012345678901","name":"One","images":[{"url":"https://i.scdn.co/image/test"}],"tracks":{"items":[item(FIRST)]}})),
        (200,Value::Null),(200,Value::Null),
    ]).await;
    let page = api
        .browse(
            &View::Open("spotify:album:0123456789012345678901".into()),
            None,
        )
        .await
        .unwrap();
    assert_eq!(page.tracks[0].album, "One");
    assert_eq!(
        page.tracks[0]
            .spotify_links
            .as_ref()
            .unwrap()
            .parent
            .as_deref(),
        Some("spotify:album:0123456789012345678901")
    );
    assert_eq!(
        page.tracks[0].cover.as_deref(),
        Some("https://i.scdn.co/image/test")
    );
    assert!(api.set_saved("wrong", true).await.is_err());
    api.set_saved(FIRST, true).await.unwrap();
    api.set_saved(SECOND, false).await.unwrap();
    let calls = server.await.unwrap();
    assert!(calls[1].starts_with("PUT /v1/me/library?uris=spotify%3Atrack%3A"));
    assert!(calls[2].starts_with("DELETE /v1/me/library?uris=spotify%3Atrack%3A"));
}

#[tokio::test]
async fn catalog_entry_stops_on_quota_and_reopening_is_local() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api = Api::fixture(format!("http://{}/v1/", listener.local_addr().unwrap()));
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let count = calls.clone();
    let server = tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = [0; 4096];
            let n = socket.read(&mut buf).await.unwrap();
            assert!(buf[..n].starts_with(b"GET /v1/me/"));
            count.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let body = r#"{"error":{"status":429,"reason":"QUOTA_EXCEEDED"}}"#;
            socket.write_all(format!("HTTP/1.1 429 Test\r\nConnection: close\r\nRetry-After: 7200\r\nContent-Length: {}\r\n\r\n{body}",body.len()).as_bytes()).await.unwrap();
        }
    });
    let mut m =
        crate::Mora::from_store(crate::store::Store::open(None).unwrap(), String::new(), []);
    m.player.spotify = Some(account(api));
    for _ in 0..3 {
        m.navigate(crate::Page::Home);
        m.navigate(crate::Page::Spotify);
        tokio::time::timeout(Duration::from_secs(3), async {
            while m.pending.is_some() {
                m.poll();
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        eprintln!(
            "calls={} status={}",
            calls.load(std::sync::atomic::Ordering::Relaxed),
            m.status
        );
    }
    server.abort();
    assert_eq!(calls.load(std::sync::atomic::Ordering::Relaxed), 1);
    assert!(m.status.contains("429") && m.status.contains("квот") && m.status.contains("7200"));
}

#[tokio::test]
async fn unauthorized_refreshes_once_for_the_whole_feed_and_forbidden_is_not_quota() {
    let (api, task) = fixture(vec![
        (401, Value::Null),
        (
            200,
            json!({"access_token":"next","token_type":"Bearer","expires_in":3600}),
        ),
        (401, Value::Null),
        (403, json!({"error":{"reason":"QUOTA_EXCEEDED"}})),
    ])
    .await;
    let error = api.browse(&View::Home, None).await.err().unwrap();
    assert!(error.to_string().contains("401"));
    let error = api.get("me", &[]).await.unwrap_err();
    assert!(error.to_string().contains("403"));
    assert!(api.wait_message().is_none());
    let log = task.await.unwrap();
    assert_eq!(
        log.iter().filter(|line| line.starts_with("POST")).count(),
        1
    );
}

#[tokio::test]
async fn concurrent_personal_views_share_reads_and_a_new_account_has_no_old_cache() {
    let data = json!({"items":[{"track":item(FIRST)}]});
    let (api, task) = fixture(vec![(200, data); 3]).await;
    let (a, b) = tokio::join!(api.personal(), api.personal());
    assert!(a.error.is_none() && b.error.is_none());
    assert_eq!(a.recent[0].id, b.recent[0].id);
    assert_eq!(task.await.unwrap().len(), 3);
    let (other, task) = fixture(vec![(429, Value::Null)]).await;
    let empty = other.personal().await;
    assert!(empty.saved.is_empty() && empty.recent.is_empty());
    assert!(empty.error.unwrap().contains("Лимит"));
    assert_eq!(task.await.unwrap().len(), 1);
}

#[tokio::test]
async fn personal_quota_refresh_preserves_last_good_shelves() {
    let data = json!({"items":[{"track":item(FIRST)}]});
    let mut rows = vec![(200, data); 3];
    rows.push((429, json!({"error":{"reason":"QUOTA_EXCEEDED"}})));
    let (api, task) = fixture(rows).await;
    assert!(api.personal().await.error.is_none());
    api.expire_sections().await;
    let stale = api.personal().await;
    assert!(stale.error.unwrap().contains("квот"));
    assert_eq!(stale.recent[0].id, FIRST);
    assert_eq!(stale.top[0].id, FIRST);
    assert_eq!(stale.saved[0].id, FIRST);
    assert_eq!(task.await.unwrap().len(), 4);
}

// Only feed synthetic events into the desktop tick. No account or media request.
#[tokio::test]
async fn spotify_failure_keeps_cursor_even_before_yandex_and_ignores_late_events() {
    use librespot_playback::player::PlayerEvent;
    let (mut m, tx) = synthetic_player();
    let p = &mut m.player;
    let id = || SpotifyUri::from_uri(SECOND).unwrap();
    let first = || SpotifyUri::from_uri(FIRST).unwrap();
    tx.send(PlayerEvent::Unavailable {
        track_id: first(),
        play_request_id: 1,
    })
    .unwrap();
    p.tick(&m.store, &mut m.tracks);
    assert!(!p.paused && p.error.is_empty());
    for _ in 0..50 {
        tx.send(PlayerEvent::Unavailable {
            track_id: id(),
            play_request_id: 2,
        })
        .unwrap();
        tx.send(PlayerEvent::Playing {
            track_id: id(),
            play_request_id: 2,
            position_ms: 0,
        })
        .unwrap();
        tx.send(PlayerEvent::EndOfTrack {
            track_id: id(),
            play_request_id: 2,
        })
        .unwrap();
    }
    for _ in 0..3 {
        p.tick(&m.store, &mut m.tracks);
        assert_eq!((p.index, p.queue.len()), (1, 3));
        assert!(p.paused && p.dormant && p.error.contains("Spotify"));
        assert!(!p.current().unwrap().heard && p.take_history().is_empty());
    }
    p.step(1);
    assert_eq!(p.index, 2);
}

fn synthetic_player() -> (
    crate::Mora,
    tokio::sync::mpsc::UnboundedSender<librespot_playback::player::PlayerEvent>,
) {
    let mut m =
        crate::Mora::from_store(crate::store::Store::open(None).unwrap(), String::new(), []);
    let (mut native, _) = components(0.5, "fixture", "fixture", Quality::High).unwrap();
    let (tx, events) = tokio::sync::mpsc::unbounded_channel();
    native.events = events;
    native.active = true;
    native.queue_end = Some(2);
    let mut sp = Spotify::fixture();
    sp.native = Some(native);
    let p = &mut m.player;
    p.spotify = Some(sp);
    p.queue = vec![
        test_item(FIRST),
        test_item(SECOND),
        crate::catalog::Catalog::Yandex
            .track("4:2", "Cached")
            .unwrap(),
    ];
    p.index = 1;
    p.paused = false;
    (m, tx)
}

#[tokio::test]
async fn spotify_real_end_advances_but_stale_failure_and_instant_end_do_not() {
    use librespot_playback::player::PlayerEvent;
    for (pos, expected) in [(0, 1), (89_950, 2)] {
        let (mut m, tx) = synthetic_player();
        let p = &mut m.player;
        p.queue[1].duration = 90.;
        let id = || SpotifyUri::from_uri(SECOND).unwrap();
        tx.send(PlayerEvent::PlayRequestIdChanged { play_request_id: 7 })
            .unwrap();
        tx.send(PlayerEvent::Unavailable {
            play_request_id: 6,
            track_id: id(),
        })
        .unwrap();
        tx.send(PlayerEvent::Playing {
            play_request_id: 7,
            track_id: id(),
            position_ms: pos,
        })
        .unwrap();
        p.tick(&m.store, &mut m.tracks);
        assert!(p.error.is_empty() && !p.paused);
        tx.send(PlayerEvent::EndOfTrack {
            play_request_id: 7,
            track_id: id(),
        })
        .unwrap();
        p.tick(&m.store, &mut m.tracks);
        assert_eq!(p.index, expected);
        assert_eq!(p.queue[1].heard, pos > 0);
        assert_eq!(p.dormant, pos == 0);
    }
}

#[tokio::test]
async fn spotify_403_names_the_request_without_leaking_server_text_or_retrying() {
    let (api, server) = fixture(vec![
        (
            403,
            json!({"error":{"reason":"PREMIUM_REQUIRED","message":"private-user"}}),
        ),
        (
            403,
            json!({"error":{"message":"Insufficient client scope"}}),
        ),
        (403, json!({"error":{"reason":"RESTRICTION_VIOLATED"}})),
        (403, json!({"error":{"message":"private-user"}})),
        (403, Value::Null),
    ])
    .await;
    for (path, expected, hint) in [
        ("me/player/play", "/v1/me/player/play", "Premium"),
        ("me/tracks", "/v1/me/tracks", "Недостаточно прав"),
        ("me/player/queue", "/v1/me/player/queue", "устройстве"),
        ("playlists/private-list", "/v1/…", "доступ к профилю"),
        (
            "me/player/recently-played",
            "/v1/me/player/recently-played",
            "разделу",
        ),
    ] {
        let error = api
            .get(path, &[("device_id", "private-device")])
            .await
            .unwrap_err();
        let text = error.to_string();
        assert!(text.contains("403") && text.contains(expected) && text.contains(hint));
        assert!(!text.contains("private") && !text.contains("429"));
        assert!(api.wait_message().is_none());
    }
    assert_eq!(server.await.unwrap().len(), 5);
}

#[tokio::test]
async fn spotify_wave_stops_after_an_account_wide_403() {
    let (api, server) = fixture(vec![(
        403,
        json!({"error":{"message":"the user may not be registered."}}),
    )])
    .await;
    let message = api.radio(None, 0).await.unwrap_err().to_string();
    assert!(message.contains("User Management") && message.contains("403"));
    assert_eq!(server.await.unwrap().len(), 1);
}

#[tokio::test]
async fn warm_spotify_wave_and_repeat_search_share_reads() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let calls = Arc::new(AtomicUsize::new(0));
    let songs: Vec<_> = (0..8)
        .map(|i| {
            let mut track = item(&format!("spotify:track:{i:022}"));
            track["name"] = json!(format!("Song {i}"));
            track
        })
        .collect();
    let data = json!({"items":songs,"tracks":{"items":songs}});
    let (api, server) = mock_server(vec![(200, data); 12], Some(calls.clone())).await;
    let home = api.personal().await;
    assert_eq!(home.saved.len(), 8);
    let at = std::time::Instant::now();
    let wave = api.radio(None, 0).await.unwrap();
    let wave_time = at.elapsed();
    let wave_calls = calls.load(Ordering::Relaxed) - 3;
    assert_eq!(wave[0].id, home.saved[0].id);
    let view = View::Search(Kind::Track, "fixture".into());
    let at = std::time::Instant::now();
    let (one, two) = tokio::join!(api.browse(&view, None), api.browse(&view, None));
    let three = api.browse(&view, None).await.unwrap();
    assert_eq!(one.unwrap().tracks[0].id, two.unwrap().tracks[0].id);
    assert_eq!(three.tracks.len(), 8);
    let search_calls = calls.load(Ordering::Relaxed) - 3 - wave_calls;
    eprintln!(
        "warm wave {wave_calls} calls {wave_time:?}, search {search_calls} calls {:?}",
        at.elapsed()
    );
    server.abort();
    assert_eq!((wave_calls, search_calls), (0, 1));
}

#[tokio::test]
async fn spotify_search_cache_is_per_account_and_never_caches_errors_or_truncated_shelves() {
    let tracks = |id| json!({"tracks":{"items":[item(id)]}});
    let view = View::Search(Kind::Track, "same".into());
    let (a, log) = fixture(vec![
        (403, Value::Null),
        (200, tracks(FIRST)),
        (
            200,
            json!({"items":[],"next":"me/player/recently-played?after=1"}),
        ),
        (200, json!({"items":[]})),
        (200, json!({"items":[]})),
        (200, json!({"items":[item(SECOND)]})),
    ])
    .await;
    assert!(a.browse(&view, None).await.is_err());
    assert_eq!(a.browse(&view, None).await.unwrap().tracks[0].id, FIRST);
    let (b, other) = fixture(vec![(200, tracks(SECOND))]).await;
    assert_eq!(b.browse(&view, None).await.unwrap().tracks[0].id, SECOND);
    assert_eq!(other.await.unwrap().len(), 1);
    assert!(a.personal().await.error.is_none());
    assert_eq!(
        a.browse(&View::Recent, None).await.unwrap().tracks[0].id,
        SECOND
    );
    assert_eq!(log.await.unwrap().len(), 6);
    a.logout().await.unwrap();
    assert!(a.browse(&view, None).await.is_err());
}

#[tokio::test]
async fn spotify_artist_opens_releases_directly_and_bulk_denial_never_fans_out() {
    let (api, server) = fixture(vec![
        (
            200,
            json!({"items":[{"name":"Release","uri":"spotify:album:0123456789012345678901"}]}),
        ),
        (403, Value::Null),
    ])
    .await;
    let artist = View::Open("spotify:artist:0123456789012345678901".into());
    let page = api.browse(&artist, None).await.unwrap();
    assert_eq!(page.collections[0].name, "Release");
    let mut bulk = true;
    let ids = [FIRST, SECOND].map(|uri| uri.strip_prefix("spotify:track:").unwrap().to_owned());
    let error = api.reference_page(&ids, &mut bulk).await.unwrap_err();
    assert!(error.to_string().contains("403") && bulk);
    let calls = server.await.unwrap();
    assert_eq!(calls.len(), 2);
    assert!(calls[0].starts_with("GET /v1/artists/0123456789012345678901/albums?"));
    assert!(calls[1].starts_with("GET /v1/tracks?ids="));
}

fn test_remote(api: Api) -> Remote {
    Remote::select(
        api,
        Device {
            id: "desk".into(),
            name: "Test".into(),
            active: true,
        },
        false,
    )
}

fn remote_state(uri: &str) -> Value {
    json!({"device":{"id":"desk","volume_percent":70},"item":item(uri),
        "progress_ms":3200,"is_playing":true,"shuffle_state":false,"repeat_state":"off"})
}

async fn remote_app(
    pages: Vec<(u16, Value)>,
) -> (crate::Mora, tokio::task::JoinHandle<Vec<String>>) {
    let mut m =
        crate::Mora::from_store(crate::store::Store::open(None).unwrap(), String::new(), []);
    let (api, server) = fixture(pages).await;
    let mut sp = account(api.clone());
    sp.remote = Some(test_remote(api));
    m.player.spotify = Some(sp);
    (m, server)
}

async fn tick_until(m: &mut crate::Mora, ready: impl Fn(&crate::Mora) -> bool) {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            m.player.tick(&m.store, &mut m.tracks);
            if ready(m) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn connect_rapid_load_starts_at_selected_uri_and_rejects_stale_device_state() {
    let (mut m, server) = remote_app(vec![
        (204, Value::Null),
        (200, remote_state(FIRST)),
        (200, remote_state(SECOND)),
    ])
    .await;
    let other = crate::catalog::Catalog::Yandex
        .track("4:2", "Other")
        .unwrap();
    m.player.start(
        vec![test_item(FIRST), test_item(SECOND), test_item(FIRST), other],
        0,
    );
    m.player.jump(1);
    tick_until(&mut m, |m| {
        assert_eq!(m.player.index, 1);
        assert!(m.player.error.is_empty());
        m.player.pos >= 3. && m.player.volume == 0.7
    })
    .await;
    let log = server.await.unwrap();
    assert_eq!(log.len(), 3);
    assert!(log[0].starts_with("PUT /v1/me/player/play?device_id=desk "));
    let (_, body) = log[0].split_once("HTTP/1.1").unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(body).unwrap(),
        json!({"uris":[SECOND,FIRST],"position_ms":0})
    );
    assert!(log[1..].iter().all(|l| l.starts_with("GET /v1/me/player?")));
}

#[tokio::test]
async fn connect_403_start_preserves_cursor_and_manual_retry_uses_the_same_device() {
    let (mut m, server) = remote_app(vec![
        (403, json!({"error":{"reason":"PREMIUM_REQUIRED"}})),
        (204, Value::Null),
        (200, remote_state(SECOND)),
    ])
    .await;
    let other = crate::catalog::Catalog::Yandex
        .track("4:2", "Other")
        .unwrap();
    m.player
        .start_at(vec![test_item(FIRST), test_item(SECOND), other], 1, 7.);
    tick_until(&mut m, |m| m.player.dormant).await;
    assert_eq!(m.player.index, 1);
    assert!(m.player.paused && m.player.remote().is_some());
    assert!(m.player.error.contains("403") && m.player.error.contains("Premium"));
    assert!(m.player.take_history().is_empty());
    m.player.toggle();
    tick_until(&mut m, |m| m.player.volume == 0.7).await;
    assert!(!m.player.paused && m.player.error.is_empty());
    let log = server.await.unwrap();
    for line in &log[..2] {
        assert!(line.starts_with("PUT /v1/me/player/play?device_id=desk "));
        assert!(line.contains(SECOND) && !line.contains(FIRST));
    }
    assert!(log[0].contains("\"position_ms\":7000"));
}

#[tokio::test]
async fn connect_volume_denial_keeps_monitor_and_playback_alive() {
    let (mut m, server) = remote_app(vec![
        (204, Value::Null),
        (403, json!({"error":{"reason":"RESTRICTION_VIOLATED"}})),
        (200, remote_state(FIRST)),
    ])
    .await;
    m.player.start(vec![test_item(FIRST)], 0);
    m.player
        .spotify
        .as_ref()
        .unwrap()
        .control(Control::Volume(25));
    tick_until(&mut m, |m| m.player.error.contains("403")).await;
    assert!(!m.player.paused && m.player.remote().is_some());
    tick_until(&mut m, |m| m.player.volume == 0.7).await;
    let log = server.await.unwrap();
    assert!(log[1].contains("/volume?device_id=desk&volume_percent=25"));
    assert!(log[2].starts_with("GET /v1/me/player?"));
}

#[tokio::test]
async fn connect_late_device_state_never_replaces_selected_yandex() {
    let (mut m, server) = remote_app(vec![(200, remote_state(FIRST))]).await;
    let log = server.await.unwrap();
    assert!(log[0].starts_with("GET /v1/me/player?"));
    tokio::time::sleep(Duration::from_millis(25)).await;
    let other = crate::catalog::Catalog::Yandex
        .track("4:2", "Other")
        .unwrap();
    m.player.start(vec![other.clone()], 0);
    // Keep the synthetic Yandex selection dormant, without requesting any audio.
    m.player.dormant = true;
    m.player.tick(&m.store, &mut m.tracks);
    assert_eq!(m.player.current().unwrap().id, other.id);
    assert!(m.player.dormant && !m.player.streaming());
}

#[tokio::test]
async fn connect_quota_pauses_polling_without_replaying_load() {
    let (mut m, server) = remote_app(vec![
        (204, Value::Null),
        (429, json!({"error":{"reason":"QUOTA_EXCEEDED"}})),
    ])
    .await;
    m.player.start(vec![test_item(FIRST)], 0);
    tick_until(&mut m, |m| m.player.error.contains("429")).await;
    assert!(m.player.remote().is_some());
    assert!(m.player.error.contains("квот"));
    assert_eq!(server.await.unwrap().len(), 2);
}

#[tokio::test]
async fn connect_command_preempts_a_stalled_state_read() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let remote = test_remote(Api::fixture(format!(
        "http://{}/v1/",
        listener.local_addr().unwrap()
    )));
    tokio::time::timeout(Duration::from_secs(2), async {
        let (mut stalled, _) = listener.accept().await.unwrap();
        let mut buf = [0; 4096];
        let n = stalled.read(&mut buf).await.unwrap();
        assert!(buf[..n].starts_with(b"GET /v1/me/player?"));
        remote.command(Control::Load {
            uris: vec![SECOND.into()],
            index: 0,
            position_ms: 0,
        });
        let (mut write, _) = listener.accept().await.unwrap();
        let n = write.read(&mut buf).await.unwrap();
        assert!(buf[..n].starts_with(b"PUT /v1/me/player/play?device_id=desk "));
        write
            .write_all(b"HTTP/1.1 204 OK\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
        drop(stalled);
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn connect_failed_confirmation_never_adopts_an_unrelated_track() {
    let (mut m, server) = remote_app(vec![
        (204, Value::Null),
        (200, remote_state(FIRST)),
        (200, remote_state(FIRST)),
        (200, remote_state(FIRST)),
    ])
    .await;
    m.player.start(vec![test_item(FIRST), test_item(SECOND)], 1);
    tick_until(&mut m, |m| m.player.dormant).await;
    assert_eq!(m.player.index, 1);
    assert!(m.player.paused && m.player.error.contains("не подтвердил"));
    assert_eq!(server.await.unwrap().len(), 4);
}

#[tokio::test]
async fn connect_manual_next_after_denial_does_not_skip_on_a_foreign_queue() {
    let (mut m, server) = remote_app(vec![
        (403, Value::Null),
        (204, Value::Null),
        (200, remote_state(SECOND)),
    ])
    .await;
    m.player.start(vec![test_item(FIRST), test_item(SECOND)], 0);
    tick_until(&mut m, |m| m.player.dormant).await;
    m.player.step(1);
    tick_until(&mut m, |m| m.player.volume == 0.7).await;
    assert_eq!(m.player.index, 1);
    let log = server.await.unwrap();
    assert!(log[1].starts_with("PUT /v1/me/player/play?device_id=desk "));
    assert!(log[1].contains(SECOND) && !log[1].contains(FIRST));
}

async fn auto_app(pages: Vec<(u16, Value)>) -> (crate::Mora, tokio::task::JoinHandle<Vec<String>>) {
    let (sp, server) = Spotify::mock(pages).await;
    let mut m =
        crate::Mora::from_store(crate::store::Store::open(None).unwrap(), String::new(), []);
    m.player.spotify = Some(sp);
    m.poll_spotify();
    assert!(m.sp.fetching.is_none());
    m.player.start(vec![test_item(FIRST), test_item(SECOND)], 0);
    assert!(m.player.loading());
    m.poll_spotify();
    (m, server)
}

async fn finish_discovery(m: &mut crate::Mora) {
    tokio::time::timeout(Duration::from_secs(3), async {
        while m.sp.fetching.is_some() {
            tokio::task::yield_now().await;
            m.poll_spotify();
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn spotify_connect_default_discovers_once_and_plays_latest_selection() {
    let (mut m,server)=auto_app(vec![
        (200,json!({"devices":[{"id":"local","is_active":true},{"id":"a"},{"id":"desk","is_active":true}]})),
        (204,Value::Null),(200,remote_state(SECOND)),
        (204,Value::Null),(200,remote_state(FIRST)),
    ]).await;
    m.player.jump(1);
    finish_discovery(&mut m).await;
    assert!(m.player.native().is_none());
    assert_eq!(m.player.remote().unwrap().device.id, "desk");
    tick_until(&mut m, |m| {
        m.player.pos >= 3. && m.player.volume == 0.7 && m.player.index == 1
    })
    .await;
    m.player.jump(0);
    tick_until(&mut m, |m| m.player.pos >= 3. && m.player.index == 0).await;
    let calls = server.await.unwrap();
    assert_eq!(calls.len(), 5);
    assert!(calls[0].starts_with("GET /v1/me/player/devices "));
    for (i, uri) in [(1, SECOND), (3, FIRST)] {
        assert!(calls[i].starts_with("PUT /v1/me/player/play?device_id=desk "));
        let payload: Value =
            serde_json::from_str(calls[i].split_once("HTTP/1.1").unwrap().1).unwrap();
        assert_eq!(payload["uris"][0], uri);
    }
}

#[tokio::test]
async fn spotify_connect_single_idle_device_plays_without_transfer() {
    let (mut m, server) = auto_app(vec![
        (
            200,
            json!({"devices":[{"id":"x","is_restricted":true},{"id":"desk"}]}),
        ),
        (204, Value::Null),
        (200, remote_state(FIRST)),
    ])
    .await;
    finish_discovery(&mut m).await;
    tick_until(&mut m, |m| m.player.pos >= 3. && m.player.volume == 0.7).await;
    assert!(server.await.unwrap()[1].starts_with("PUT /v1/me/player/play?device_id=desk "));
}

#[tokio::test]
async fn spotify_connect_ambiguous_devices_wait_for_choice_and_retry_exact_track() {
    let (mut m, server) = auto_app(vec![
        (
            200,
            json!({"devices":[{"id":"a"},{"id":"desk","name":"Desktop"}]}),
        ),
        (204, Value::Null),
        (200, remote_state(SECOND)),
    ])
    .await;
    m.player.jump(1);
    finish_discovery(&mut m).await;
    assert!(m.player.paused && m.player.dormant && m.player.remote().is_none());
    assert!(m.player.error.contains("Выберите устройство"));
    m.play_on_device(m.sp.devices[1].clone());
    tick_until(&mut m, |m| m.player.pos >= 3. && m.player.volume == 0.7).await;
    assert!(m.player.error.is_empty());
    assert_eq!(m.player.index, 1);
    let log = server.await.unwrap();
    assert!(log[1].starts_with("PUT /v1/me/player/play?device_id=desk "));
    assert!(log[1].contains(SECOND) && !log[1].contains(FIRST));
}

#[tokio::test]
async fn spotify_connect_discovery_never_starts_after_pause_or_yandex_selection() {
    for pause in [true, false] {
        let (mut m, server) = auto_app(vec![(200, json!({"devices":[{"id":"desk"}]}))]).await;
        server.await.unwrap();
        if pause {
            m.player.toggle();
        } else {
            let other = crate::catalog::Catalog::Yandex
                .track("4:2", "Other")
                .unwrap();
            m.player.start(vec![other], 0);
        }
        m.poll_spotify();
        assert!(m.player.remote().is_none() && m.player.error.is_empty());
        assert_eq!(m.player.streaming(), pause);
        assert_eq!(m.player.dormant, pause);
    }
}

#[tokio::test]
async fn spotify_connect_no_device_or_forbidden_keeps_queue_stopped() {
    for (status, body, expected) in [
        (200, json!({"devices":[]}), "Откройте Spotify"),
        (403, json!({}), "403"),
        (429, json!({"error":{"reason":"QUOTA_EXCEEDED"}}), "квот"),
    ] {
        let (mut m, server) = auto_app(vec![(status, body)]).await;
        finish_discovery(&mut m).await;
        for _ in 0..15 {
            m.poll_spotify();
        }
        assert!(m.player.error.contains(expected), "{}", m.player.error);
        assert!(m.player.dormant && m.player.paused && m.player.remote().is_none());
        assert_eq!(m.player.index, 0);
        assert_eq!(server.await.unwrap().len(), 1);
    }
}

#[tokio::test]
async fn spotify_connect_malformed_poll_recovers_without_resending_play() {
    let (mut m, server) = auto_app(vec![
        (200, json!({"devices":[{"id":"desk"}]})),
        (204, Value::Null),
        (200, json!("test-malformed-body")),
        (200, remote_state(FIRST)),
    ])
    .await;
    finish_discovery(&mut m).await;
    tick_until(&mut m, |m| m.player.pos >= 3.0).await;
    assert!(m.player.error.is_empty() && m.player.remote().is_some());
    let calls = server.await.unwrap();
    assert_eq!(calls.iter().filter(|l| l.starts_with("PUT")).count(), 1);
}

#[tokio::test]
async fn spotify_connect_stale_device_refreshes_only_on_manual_retry() {
    let (mut m, server) = auto_app(vec![
        (200, json!({"devices":[{"id":"old"}]})),
        (404, json!({})),
        (200, json!({"devices":[{"id":"desk"}]})),
        (204, Value::Null),
        (200, remote_state(FIRST)),
    ])
    .await;
    finish_discovery(&mut m).await;
    tick_until(&mut m, |m| m.player.dormant).await;
    assert!(m.player.error.contains("404") && m.player.remote().is_none());
    m.player.toggle();
    m.poll_spotify();
    finish_discovery(&mut m).await;
    tick_until(&mut m, |m| m.player.pos >= 3.).await;
    let calls = server.await.unwrap();
    for (i, d) in [(1, "old"), (3, "desk")] {
        assert!(calls[i].starts_with(&format!("PUT /v1/me/player/play?device_id={d} ")));
        assert!(calls[i].contains(FIRST));
    }
}
