use super::{Account, Listen, Response};
use anyhow::{Context, Result, ensure};
use md5::{Digest, Md5};
use reqwest::{Client, RequestBuilder, Url};
use serde_json::{Value, json};
use std::collections::BTreeMap;

const LASTFM: &str = "https://ws.audioscrobbler.com/2.0/";
const LISTENBRAINZ: &str = "https://api.listenbrainz.org/1";

fn lastfm(
    c: &Client,
    key: &str,
    secret: &str,
    method: &str,
    mut fields: BTreeMap<&str, String>,
) -> RequestBuilder {
    fields.insert("api_key", key.into());
    fields.insert("method", method.into());
    // Last.fm signs the sorted, unescaped parameter values before adding format.
    let mut digest = Md5::new();
    for (name, value) in &fields {
        digest.update(name);
        digest.update(value);
    }
    digest.update(secret);
    fields.insert("api_sig", format!("{:x}", digest.finalize()));
    fields.insert("format", "json".into());
    c.post(LASTFM).form(&fields)
}

#[derive(Debug)]
pub(super) struct PermanentHttpError(pub(super) u16);

impl std::fmt::Display for PermanentHttpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", crate::i18n::format_tr!("Ошибка сервиса · HTTP {}", "Service error · HTTP {}", self.0))
    }
}

impl std::error::Error for PermanentHttpError {}

async fn send(request: RequestBuilder) -> Result<Value> {
    let response = request
        .send()
        .await
        .map_err(|_| anyhow::anyhow!("{}", crate::i18n::tr("Нет связи с сервисом", "Cannot reach service")))?;
    let status = response.status();
    if matches!(status.as_u16(), 400 | 404 | 422) {
        return Err(PermanentHttpError(status.as_u16()).into());
    }
    ensure!(
        status.is_success(),
        "{}", crate::i18n::format_tr!("Ошибка сервиса · HTTP {}", "Service error · HTTP {}",
        status.as_u16()
    ));
    let data = crate::catalog::read_json(response).await?;
    ensure!(
        data["error"].is_null() && data["status"] != "error",
        "{}", crate::i18n::tr("Сервис отклонил запрос. Проверьте авторизацию.", "Service rejected the request. Check authorization.")
    );
    Ok(data)
}

pub(super) async fn validate(account: Account, save: bool) -> Result<Response> {
    let c = crate::catalog::client()?;
    let user = match &account {
        Account::ListenBrainz { token } => {
            let v = send(
                c.get(format!("{LISTENBRAINZ}/validate-token"))
                    .header("Authorization", format!("Token {token}")),
            )
            .await?;
            ensure!(v["valid"] == true, "{}", crate::i18n::tr("ListenBrainz отклонил токен", "ListenBrainz rejected the token"));
            v["user_name"].as_str().unwrap_or_default().to_owned()
        }
        Account::Lastfm {
            key,
            secret,
            session,
        } => {
            let data = send(lastfm(
                &c,
                key,
                secret,
                "user.getInfo",
                BTreeMap::from([("sk", session.clone())]),
            ))
            .await?;
            data["user"]["name"]
                .as_str()
                .context(crate::i18n::tr("Проверьте ключ сессии Last.fm", "Check your Last.fm session key"))?
                .to_owned()
        }
    };
    Ok(if save {
        Response::Connected(account, user)
    } else {
        Response::Verified(user)
    })
}

pub(super) async fn authorize(
    key: String,
    secret: String,
    pending: Option<String>,
) -> Result<Response> {
    let c = crate::catalog::client()?;
    if let Some(token) = pending {
        let data = send(lastfm(
            &c,
            &key,
            &secret,
            "auth.getSession",
            BTreeMap::from([("token", token)]),
        ))
        .await?;
        let session = data["session"]["key"]
            .as_str()
            .filter(|v| !v.is_empty())
            .context(crate::i18n::tr("Подтвердите доступ на Last.fm", "Confirm access on Last.fm"))?;
        Ok(Response::Connected(
            Account::Lastfm {
                key,
                secret,
                session: session.into(),
            },
            data["session"]["name"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
        ))
    } else {
        let data = send(lastfm(&c, &key, &secret, "auth.getToken", BTreeMap::new())).await?;
        let token = data["token"]
            .as_str()
            .context(crate::i18n::tr("Нет кода авторизации Last.fm", "Missing Last.fm authorization code"))?;
        let mut link = Url::parse("https://www.last.fm/api/auth/")?;
        link.query_pairs_mut()
            .append_pair("api_key", &key)
            .append_pair("token", token);
        let _ = webbrowser::open(link.as_str());
        Ok(Response::Confirm(token.into(), link))
    }
}

fn request(c: &Client, account: &Account, play: &Listen, now: bool) -> RequestBuilder {
    let timestamp = (play.at / 1000).max(1);
    match account {
        Account::Lastfm {
            key,
            secret,
            session,
        } => {
            let mut fields = BTreeMap::from([
                ("artist", play.artist.clone()),
                ("track", play.title.clone()),
                ("sk", session.clone()),
            ]);
            if !play.album.is_empty() {
                fields.insert("album", play.album.clone());
            }
            let duration = (play.duration_ms + 500) / 1000;
            if duration > 0 {
                fields.insert("duration", duration.to_string());
            }
            if !now {
                fields.insert("timestamp", timestamp.to_string());
            }
            lastfm(
                c,
                key,
                secret,
                if now {
                    "track.updateNowPlaying"
                } else {
                    "track.scrobble"
                },
                fields,
            )
        }
        Account::ListenBrainz { token } => {
            let mut meta = json!({"artist_name":play.artist,"track_name":play.title});
            if !play.album.is_empty() {
                meta["release_name"] = json!(play.album);
            }
            let mut listen = json!({"track_metadata":meta});
            if !now {
                listen["listened_at"] = json!(timestamp);
                let mut info = json!({"media_player":"MORA","submission_client":"MORA"});
                if play.duration_ms > 0 {
                    info["duration_ms"] = json!(play.duration_ms);
                }
                listen["track_metadata"]["additional_info"] = info;
            }
            c.post(format!("{LISTENBRAINZ}/submit-listens"))
                .header("Authorization",format!("Token {token}"))
                .json(&json!({"listen_type":if now {"playing_now"} else {"single"},"payload":[listen]}))
        }
    }
}

pub async fn submit(account: Account, play: Listen, now: bool) -> Result<Response> {
    send(request(&crate::catalog::client()?, &account, &play, now)).await?;
    Ok(Response::Sent)
}

#[test]
fn wire_formats_match_the_existing_clients() {
    let c = crate::catalog::client().unwrap();
    let form = |req: RequestBuilder| {
        let req = req.build().unwrap();
        reqwest::Url::parse(&format!(
            "https://example.test/?{}",
            std::str::from_utf8(req.body().unwrap().as_bytes().unwrap()).unwrap()
        ))
        .unwrap()
        .query_pairs()
        .into_owned()
        .collect::<BTreeMap<_, _>>()
    };
    let token = lastfm(
        &c,
        "0123456789abcdef0123456789abcdef",
        "s3cr3t",
        "auth.getToken",
        BTreeMap::new(),
    );
    assert_eq!(form(token)["api_sig"], "7b65e4a403bbe1b4ea5c84d9a79e9ae5");
    let last = Account::Lastfm {
        key: "key".into(),
        secret: "secret".into(),
        session: "session".into(),
    };
    let lb = Account::ListenBrainz {
        token: "token".into(),
    };
    let play = Listen {
        at: 1_744_000_123_450,
        title: "Тест & проверка".into(),
        artist: "Артист".into(),
        album: "".into(),
        duration_ms: 179_800,
    };
    for now in [true, false] {
        let f = form(request(&c, &last, &play, now));
        assert_eq!(f["duration"], "180");
        assert_eq!(f["track"], play.title);
        assert_eq!(f.contains_key("timestamp"), !now);
        assert!(!f.contains_key("album"));
        let req = request(&c, &lb, &play, now).build().unwrap();
        assert_eq!(req.url().host_str(), Some("api.listenbrainz.org"));
        assert_eq!(req.headers()["authorization"], "Token token");
        let body: Value = serde_json::from_slice(req.body().unwrap().as_bytes().unwrap()).unwrap();
        assert_eq!(body["payload"][0]["listened_at"].is_null(), now);
        assert_eq!(
            body["payload"][0]["track_metadata"]["track_name"],
            play.title
        );
        if !now {
            assert_eq!(body["payload"][0]["listened_at"], 1_744_000_123);
        }
    }
}
