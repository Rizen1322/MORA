use super::*;

fn call(path: impl Into<String>, body: Value) -> Call {
    Call {
        path: path.into(),
        member_id: String::new(),
        body: Some(body),
    }
}

#[tokio::test]
async fn separate_member_and_host_keys_survive_handover() {
    let server = Server::listen(0, None).unwrap();
    let mut host = Relay::new(server.address(), true).unwrap();
    let mut guest = host.clone();
    let created = host
        .request(call("create", json!({"hostName":"A"})))
        .await
        .unwrap();
    let code = created.room.unwrap().code;
    let host_id = created.member_id.unwrap();
    let host_key = created.host_token.unwrap();
    host.member_token = created.member_token;
    assert_ne!(host.member_token.as_ref().unwrap(), &host_key);
    let joined = guest
        .request(call(format!("{code}/join"), json!({"name":"B"})))
        .await
        .unwrap();
    assert!(joined.host_token.is_none());
    let guest_id = joined.member_id.unwrap();
    let poll = || Call {
        path: code.clone(),
        member_id: guest_id.clone(),
        body: None,
    };
    assert!(matches!(
        guest.request(poll()).await,
        Err(Failure::Status(403))
    ));
    assert!(matches!(
        host.request(poll()).await,
        Err(Failure::Status(403))
    ));
    guest.member_token = joined.member_token;
    let sync = |id: &str, key: &str| {
        call(
            format!("{code}/sync"),
            json!({"memberId":id,"hostToken":key,"title":"Test","source":"local","playing":true,"externalId":"/hidden"}),
        )
    };
    assert!(matches!(
        guest.request(sync(&guest_id, &host_key)).await,
        Err(Failure::Status(403))
    ));
    assert!(matches!(
        host.request(sync(&host_id, "wrong")).await,
        Err(Failure::Status(403))
    ));
    let reply = host.request(sync(&host_id, &host_key)).await.unwrap();
    let view = reply.room.unwrap();
    assert!(view.playback.playing);
    assert!(view.playback.song.external_id.is_none());
    assert!(!serde_json::to_string(&view).unwrap().contains(&host_key));
    let moved = host
        .request(call(
            format!("{code}/transfer-host"),
            json!({"memberId":host_id,"hostToken":host_key,"targetMemberId":guest_id}),
        ))
        .await
        .unwrap();
    assert!(moved.claimed_host_token.is_none());
    assert!(matches!(
        host.request(sync(&host_id, &host_key)).await,
        Err(Failure::Status(403))
    ));
    let key = guest
        .request(poll())
        .await
        .unwrap()
        .claimed_host_token
        .unwrap();
    assert_ne!(key, host_key);
    guest.request(sync(&guest_id, &key)).await.unwrap();
    assert!(
        guest
            .request(poll())
            .await
            .unwrap()
            .claimed_host_token
            .is_none()
    );
    guest
        .request(call(
            format!("{code}/close"),
            json!({"memberId":guest_id,"hostToken":key}),
        ))
        .await
        .unwrap();
    assert!(matches!(
        guest.request(poll()).await,
        Err(Failure::Status(404) | Failure::Network)
    ));
}

#[tokio::test]
async fn browser_requests_and_oversized_payloads_cannot_mutate_rooms() {
    let server = Server::listen(0, None).unwrap();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let create = || client.post(format!("{}/room/create", server.address()));
    let response = create()
        .header("Origin", "https://example.invalid")
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), Status::FORBIDDEN);
    let response = create()
        .json(&json!({"hostName":"a".repeat(65536)}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), Status::PAYLOAD_TOO_LARGE);
    let reply = create()
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let code = reply["room"]["code"].as_str().unwrap();
    let status = client
        .get(format!("{}/room/{code}/status", server.address()))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(status["open"], true);
    assert!(status.get("room").is_none());
    let page = client
        .get(format!("{}/join/{code}", server.address()))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(page.contains(code));
    assert!(!page.contains(reply["hostToken"].as_str().unwrap()));
}

#[derive(Default)]
struct Fixture {
    state: state::State,
    code: String,
    now: i64,
}
impl Fixture {
    fn enter(&mut self, name: &str) -> Value {
        let create = self.code.is_empty();
        let reply = self
            .state
            .handle(
                &self.code,
                if create { "create" } else { "join" },
                &json!({"hostName":name,"name":name}),
                "",
                self.now,
            )
            .unwrap();
        self.code = reply["room"]["code"].as_str().unwrap().into();
        reply
    }
    fn send(&mut self, who: &Value, verb: &str, mut data: Value) -> Result<Value, Status> {
        data["memberId"] = who["memberId"].clone();
        data["hostToken"] = who["hostToken"].clone();
        self.state.handle(
            &self.code,
            verb,
            &data,
            who["memberToken"].as_str().unwrap(),
            self.now,
        )
    }
}
#[test]
fn expiry_promotes_only_a_live_guest() {
    let mut f = Fixture::default();
    let host = f.enter("A");
    let stale = f.enter("B");
    let guest = f.enter("C");
    f.now = 30000;
    f.send(&guest, "", json!({})).unwrap();
    f.now = 61000;
    let snapshot = f.send(&guest, "", json!({})).unwrap();
    assert_eq!(snapshot["room"]["members"].as_array().unwrap().len(), 1);
    assert!(snapshot["claimedHostToken"].is_string());
    assert_ne!(snapshot["claimedHostToken"], host["hostToken"]);
    for who in [&host, &stale] {
        assert_eq!(f.send(who, "", json!({})), Err(Status::NOT_FOUND));
    }
    assert!(f.state.finished(122000));
}

#[test]
fn queue_permissions_chat_reactions_votes_and_departure() {
    let mut f = Fixture::default();
    let host = f.enter("A");
    let b = f.enter("B");
    let c = f.enter("C");
    for (who, title) in [(&b, "1"), (&b, "2"), (&c, "3")] {
        f.send(who, "queue", json!({"source":"local","title":title}))
            .unwrap();
    }
    let snapshot = f
        .send(&host, "dj-mode", json!({"djMode":"round-robin"}))
        .unwrap();
    let items = &snapshot["room"]["queue"];
    assert_eq!(items[1]["title"], "3");
    let item = json!({"itemId":items[1]["id"]});
    assert_eq!(
        f.send(&b, "queue/remove", item.clone()),
        Err(Status::FORBIDDEN)
    );
    assert_eq!(
        f.send(&b, "queue/promote", item.clone()),
        Err(Status::FORBIDDEN)
    );
    f.send(&host, "dj-mode", json!({"djMode":"collaborative"}))
        .unwrap();
    let moved = f.send(&b, "queue/promote", item).unwrap();
    assert_eq!(moved["room"]["queue"][0]["title"], "3");
    let message = f
        .send(&b, "chat", json!({"from":"fake","text":" Привет! "}))
        .unwrap();
    assert_eq!(message["room"]["messages"][0]["from"], "B");
    f.send(&c, "react", json!({"emoji":"👍"})).unwrap();
    for _ in 0..2 {
        let vote = f.send(&b, "vote-skip", json!({})).unwrap();
        assert!(vote["room"]["pendingCommand"].is_null());
    }
    f.now = 16000;
    let vote = f.send(&c, "vote-skip", json!({})).unwrap();
    assert_eq!(vote["room"]["pendingCommand"]["type"], "next");
    assert_eq!(vote["room"]["reactions"], json!([]));
    f.send(&host, "leave", json!({"transfer":true})).unwrap();
    let view = f.send(&b, "", json!({})).unwrap();
    assert_eq!(view["room"]["members"][0]["id"], b["memberId"]);
    assert!(view["claimedHostToken"].is_string());
    assert!(f.send(&c, "", json!({})).unwrap()["claimedHostToken"].is_null());
}

#[tokio::test]
async fn background_server_requires_explicit_stop_confirmation() {
    let mut room = Room {
        lan: Some(Server::listen(0, None).unwrap()),
        local: true,
        ..Room::default()
    };
    assert!(
        room.address().is_none(),
        "never advertise a loopback address"
    );
    room.stop_lan();
    assert!(room.hosting_in_background());
    room.confirm_stop = true;
    room.stop_lan();
    assert!(room.lan.is_none() && !room.confirm_stop);
}
