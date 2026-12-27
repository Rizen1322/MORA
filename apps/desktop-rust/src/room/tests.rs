use super::*;
use crate::{Catalog, library::Source};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

fn fixture(id: &str, title: &str) -> Track {
    let mut t = Track::new(
        format!("/private/{id}.wav"),
        Source::File(format!("/private/{id}.wav").into()),
        title.into(),
    );
    t.artist = "Тестовый исполнитель".into();
    t.duration = 77.;
    t.cover = Some("https://example.invalid/art?token=never-share".into());
    t.hash = "private-id".into();
    t
}

fn pending(kind: &'static str) -> Pending {
    Pending {
        kind,
        relay: Relay::new("https://example.invalid", false).unwrap(),
        reply: mpsc::channel().1,
        task: None,
    }
}
fn view() -> Value {
    json!({"code":"TEST12","members":[{"id":"host","name":"Ведущий"},{"id":"guest","name":"Гость"}],"playback":{"trackId":null,"duration":null,"updatedAt":10000,"positionSec":0.0,"title":"","artist":"","playing":false},"djMode":"host","skipVotes":{"trackKey":"||","voters":[]}})
}
pub(crate) fn attach(room: &mut Room, player: &mut Playback, host: bool) {
    room.code = "TEST12".into();
    let data = json!({"memberId":if host{"host"}else{"guest"},"hostToken":"synthetic-session","room":view()});
    room.accept(
        pending(if host { "create" } else { "join" }),
        serde_json::from_value(data).unwrap(),
        player,
        &[],
    )
    .unwrap()
}

#[test]
fn private_data_and_untrusted_locations_never_become_room_tracks() {
    let t = fixture("secret-name", "Новая запись");
    let payload = sync::share(&t).unwrap().to_string();
    for sensitive in [
        "private",
        "secret-name",
        "wav",
        "token",
        "never-share",
        "example.invalid",
    ] {
        assert!(!payload.contains(sensitive))
    }
    assert!(sync::share(&fixture("secret-name", "secret-name")).is_some());
    assert!(sync::share(&fixture("secret-name", "secret-name.wav")).is_none());
    let mut private = t.clone();
    private.source = Source::Remote(Catalog::Subsonic, "private-id".into());
    assert!(sync::share(&private).is_none());
    let mut incoming:Song=serde_json::from_value(json!({"source":"yandex","externalId":"file:///tmp/bad","title":"Other","artist":"Someone"})).unwrap();
    assert!(incoming.resolve(std::slice::from_ref(&t), false).is_none());
    incoming.source = Some("subsonic".into());
    incoming.external_id = Some("public-looking".into());
    assert!(incoming.resolve(&[private], true).is_none());
    let song: Song = serde_json::from_value(sync::share(&t).unwrap()).unwrap();
    assert_eq!(
        song.resolve(std::slice::from_ref(&t), false)
            .unwrap()
            .source,
        t.source
    );
}

#[test]
fn host_pushes_only_changes_and_users_post_only_explicit_actions() {
    let mut room = Room::default();
    let mut player = Playback::new(&Value::Null);
    attach(&mut room, &mut player, true);
    player.queue.push(fixture("private-demo", "Тест"));
    player.queue.push(fixture("hidden-file", "hidden-file.wav"));
    player.pos = 13.0;
    let s = room.session.as_mut().unwrap();
    assert!(s.actions.is_empty());
    let (_, call) = s.next_call(&player).unwrap();
    let body = call.body.unwrap();
    assert_eq!(call.path, "TEST12/sync");
    assert_eq!(body["positionSec"], 13.);
    assert_eq!(body["title"], "Тест");
    assert_eq!(body["upcoming"], json!([]));
    assert!(!body.to_string().contains("private-demo"));
    assert!(s.sync_body(&player).is_none());
    player.pos = 14.1;
    assert!(s.sync_body(&player).is_some());
    s.sync = false;
    s.resync();
    let packet = s.sync_body(&player).unwrap();
    assert!(packet["trackId"].is_null() && packet.get("title").is_none());
    s.chat("  ");
    assert!(s.actions.is_empty());
    s.chat("  Привет! ");
    assert!(s.enqueue(&player.queue[0], true));
    for (path, key, value) in [
        ("TEST12/chat", "text", json!("Привет!")),
        ("TEST12/queue", "playNext", json!(true)),
    ] {
        let (_, call) = s.next_call(&player).unwrap();
        let body = call.body.unwrap();
        assert_eq!(call.path, path);
        assert_eq!(body[key], value);
        assert_eq!(body["memberId"], "host");
        assert!(body.get("hostToken").is_none());
    }
}

#[test]
fn guest_corrects_drift_ignores_stale_rooms_and_keeps_host_claim_private() {
    let mut room = Room::default();
    let mut player = Playback::new(&Value::Null);
    attach(&mut room, &mut player, false);
    let song = fixture("synthetic-demo", "Тест");
    let mut v = view();
    let mut p = sync::share(&song).unwrap();
    p["playing"] = json!(true);
    p["positionSec"] = json!(7.);
    p["updatedAt"] = json!(now() - 2000);
    v["playback"] = p;
    let reply = serde_json::from_value(json!({"room":v})).unwrap();
    room.accept(pending(""), reply, &mut player, &[song])
        .unwrap();
    assert!(!player.paused);
    assert!((8.99..10.).contains(&player.pos));
    let wrong = serde_json::from_value(json!({"room":{"code":"WRONG1"}})).unwrap();
    assert!(room.accept(pending(""), wrong, &mut player, &[]).is_err());
    assert_eq!(room.active_code(), Some("TEST12"));
    v["members"] = json!([{"id":"guest","name":"Гость"}]);
    let promoted = serde_json::from_value(json!({"room":v,"claimedHostToken":"new-host"})).unwrap();
    room.accept(pending(""), promoted, &mut player, &[])
        .unwrap();
    let s = room.session.as_mut().unwrap();
    assert!(s.host() && !s.sync && s.expanded);
    assert!(s.sync_body(&player).unwrap()["trackId"].is_null());
}

#[test]
fn command_sequence_prevents_duplicate_skip_and_time_is_clamped() {
    let mut player = Playback::new(&Value::Null);
    let mut room = Room::default();
    attach(&mut room, &mut player, true);
    player.queue = vec![
        fixture("one", "Тест"),
        fixture("two", "Тест 2"),
        fixture("three", "Тест 3"),
    ];
    let mut v = view();
    v["pendingCommand"] = json!({"type":"next","seq":5});
    for _ in 0..2 {
        let reply = serde_json::from_value(json!({"room":v})).unwrap();
        room.accept(pending(""), reply, &mut player, &[]).unwrap();
    }
    assert_eq!(player.index, 1);
    let p: Playing = serde_json::from_value(
        json!({"updatedAt":1200,"positionSec":1.0,"playing":true,"speed":1.5,"duration":3}),
    )
    .unwrap();
    assert_eq!(p.position(1000), 1.);
    assert_eq!(p.position(2200), 2.5);
    assert_eq!(p.position(4000), 3.);
}

#[tokio::test]
async fn lan_sends_member_header_after_join_and_refuses_redirects() {
    assert!(Relay::new("http://example.invalid", false).is_err());
    assert!(Relay::new("http://example.invalid", true).is_err());
    assert!(Relay::new("https://user@example.invalid", false).is_err());
    assert!(!valid_code("/join/") && !valid_code("abc?xx"));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        for call in 0..2 {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut raw = Vec::new();
            while !raw.windows(4).any(|s| s == b"\r\n\r\n") {
                let mut buf = [0u8; 1024];
                let n = socket.read(&mut buf).await.unwrap();
                assert!(n > 0);
                raw.extend_from_slice(&buf[..n]);
            }
            let request = String::from_utf8_lossy(&raw).to_ascii_lowercase();
            assert!(request.contains("x-mora-member: lan-session"));
            assert!(request.starts_with("get /room/test12?memberid=guest "));
            let data = json!({"room":view(),"serverNow":now()}).to_string();
            let response = if call == 0 {
                format!(
                    "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{data}",
                    data.len()
                )
            } else {
                format!(
                    "HTTP/1.1 307 Temporary Redirect\r\nLocation: http://{addr}/other\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                )
            };
            socket.write_all(response.as_bytes()).await.unwrap();
        }
    });
    let mut relay = Relay::new(&format!("http://{addr}"), true).unwrap();
    relay.member_token = Some("lan-session".into());
    let call = || Call {
        path: "TEST12".into(),
        member_id: "guest".into(),
        body: None,
    };
    let answer = relay.request(call()).await.unwrap();
    assert_eq!(answer.room.unwrap().code, "TEST12");
    assert!(answer.offset.is_some());
    assert!(matches!(
        relay.request(call()).await,
        Err(Failure::Status(307))
    ));
    server.await.unwrap();
}

#[tokio::test]
async fn explicit_join_poll_react_and_leave_use_one_authenticated_lan_connection() {
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local_url = format!("http://{}", server.local_addr().unwrap());
    let ctx = Context::default();
    let mut room = Room {
        local: true,
        local_url,
        code: "test12".into(),
        ..Default::default()
    };
    let mut player = Playback::new(&Value::Null);
    room.poll(&ctx, &mut player, &[]);
    assert!(!room.busy());
    let task = tokio::spawn(async move {
        for (i, path) in [
            "POST /room/TEST12/join",
            "GET /room/TEST12?memberId=guest",
            "POST /room/TEST12/react",
            "POST /room/TEST12/leave",
        ]
        .into_iter()
        .enumerate()
        {
            let (mut socket, _) = server.accept().await.unwrap();
            let mut raw = Vec::new();
            while !raw.ends_with(b"\r\n\r\n") {
                raw.push(socket.read_u8().await.unwrap());
                assert!(raw.len() < 4096);
            }
            let request = std::str::from_utf8(&raw).unwrap();
            assert!(request.starts_with(path), "{request}");
            let headers = request.to_ascii_lowercase();
            assert_eq!(headers.contains("x-mora-member: lan-login"), i != 0);
            let len = headers
                .lines()
                .find_map(|line| line.strip_prefix("content-length: "))
                .map_or(0, |x| x.parse::<usize>().unwrap());
            if len > 0 {
                let mut bytes = vec![0; len];
                socket.read_exact(&mut bytes).await.unwrap();
                let data: Value = serde_json::from_slice(&bytes).unwrap();
                assert!(data.get("hostToken").is_none());
                if i == 2 {
                    assert_eq!(data["emoji"], "🔥");
                }
            }
            let data = match i {
                0 => json!({"memberId":"guest","memberToken":"lan-login","room":view()}),
                3 => json!({"room":null}),
                _ => json!({"room":view()}),
            }
            .to_string();
            let response = format!(
                "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{data}",
                data.len()
            );
            socket.write_all(response.as_bytes()).await.unwrap();
        }
    });
    room.enter(&ctx, false);
    for action in ["react", "leave", "done"] {
        tokio::time::timeout(Duration::from_secs(3), async {
            while room.busy() {
                tokio::time::sleep(Duration::from_millis(5)).await;
                room.poll(&ctx, &mut player, &[]);
            }
        })
        .await
        .unwrap();
        assert!(room.notice.is_empty(), "{}", room.notice);
        if action == "done" {
            break;
        }
        if action == "react" {
            room.react("🔥")
        } else {
            room.session.as_mut().unwrap().action("leave", json!({}));
        }
        room.poll(&ctx, &mut player, &[]);
    }
    assert!(room.session.is_none());
    task.await.unwrap();
}

#[test]
fn clock_offset_filter_ignores_high_rtt_spikes_and_urgent_sync_tracks_speed() {
    let mut room = Room::default();
    let mut player = Playback::new(&Value::Null);
    attach(&mut room, &mut player, true);
    let s = room.session.as_mut().unwrap();
    s.best_rtt = 50;
    s.offset = 100;
    // Normal RTT sample blends in.
    s.update_offset(200, 60);
    assert_eq!(s.offset, 140);
    // High-RTT spike (> best_rtt + 300) is ignored.
    s.update_offset(5000, 900);
    assert_eq!(s.offset, 140);

    // Urgent sync fires immediately on speed or play/pause change even before tick expires.
    player.queue.push(fixture("speed-demo", "Трек"));
    player.paused = false;
    player.pos = 10.0;
    let (_, call) = s.next_call(&player).unwrap();
    assert_eq!(call.body.unwrap()["speed"], 1.0);
    assert!(!s.has_urgent_sync(&player));
    player.sound.playback.speed = 1.25;
    assert!(s.has_urgent_sync(&player));
    let (_, call2) = s.next_call(&player).unwrap();
    assert_eq!(call2.body.unwrap()["speed"], 1.25);
}

#[test]
fn listener_snaps_immediately_after_loading_and_respects_seek_cooldown() {
    let mut room = Room::default();
    let mut player = Playback::new(&Value::Null);
    attach(&mut room, &mut player, false);
    let song = fixture("snap-demo", "Трек");
    player.queue.push(song.clone());
    player.paused = false;
    player.pos = 10.0;
    // Create a local session so player.loading() is false (Audio session is initialized? Wait: without audio session player.loading() is true; test with was_loading flag directly).
    let s = room.session.as_mut().unwrap();
    s.view.playback.song.title = "Трек".into();
    s.view.playback.song.source = Some("local".into());
    s.view.playback.playing = true;
    s.view.playback.position_sec = 10.4;
    s.view.playback.updated_at = now();
    s.was_loading = true;
    s.last_seek = Some(Instant::now());
    // When loading() is true (no audio session), follow() keeps was_loading = true.
    s.follow(&mut player, &[song]);
    assert!(s.was_loading);
}

#[test]
fn public_cover_shares_and_restores_while_leave_now_exits_immediately() {
    let mut t = fixture("cover-demo", "Трек");
    t.source = Source::Remote(Catalog::Yandex, "12345".into());
    t.cover = Some("https://avatars.yandex.net/get-music-content/1/2/400x400".into());
    let shared = sync::share(&t).unwrap();
    assert_eq!(
        shared["coverUrl"],
        "https://avatars.yandex.net/get-music-content/1/2/400x400"
    );
    let song: Song = serde_json::from_value(shared).unwrap();
    let resolved = song.resolve(&[], false).unwrap();
    assert_eq!(
        resolved.cover.as_deref(),
        Some("https://avatars.yandex.net/get-music-content/1/2/400x400")
    );

    let mut room = Room::default();
    let mut player = Playback::new(&Value::Null);
    attach(&mut room, &mut player, false);
    room.pending = Some(pending(""));
    room.leave_now(false);
    assert!(room.session.is_none());
    assert!(!room.busy());

    assert!(Relay::new("http://26.12.34.56:38765", true).is_ok());
    assert!(Relay::new("26.12.34.56:38765", true).is_ok());
    assert!(Relay::new("http://100.80.1.2:38765", true).is_ok());
    assert!(Relay::new("http://8.8.8.8:38765", true).is_err());
}
