use super::*;
pub mod tuning;
use serde_json::json;
use std::{collections::HashSet, sync::mpsc};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

#[derive(Clone, Debug)]
pub struct Station {
    pub session: String,
    pub batch: Option<String>,
}
pub enum Login {
    Code(String, String),
    Done(Result<String>),
}
pub async fn login(tx: mpsc::Sender<Login>) {
    let result = async {
        let anonymous = yamuse::Client::anonymous()?;
        let token = anonymous
            .device_auth(Default::default(), |code| {
                let link = code
                    .verification_url
                    .as_deref()
                    .and_then(|u| cover(u, &["yandex.ru", "yandex.com", "ya.ru"]))
                    .unwrap_or_else(|| "https://ya.ru/device".into());
                if let Some(code) = code.user_code.as_ref() {
                    let _ = tx.send(Login::Code(link, code.clone()));
                }
            })
            .await
            .map_err(|_| anyhow::anyhow!("Не удалось подтвердить вход в Яндекс Музыку"))?;
        token.access_token.context("Яндекс не вернул токен")
    }
    .await;
    let _ = tx.send(Login::Done(result));
}
fn api(
    c: &Client,
    accounts: &Accounts,
    method: reqwest::Method,
    path: &str,
) -> Result<RequestBuilder> {
    let token = accounts
        .yandex
        .as_deref()
        .context("Войдите в Яндекс Музыку")?;
    Ok(
        c.request(method, format!("https://api.music.yandex.net/{path}"))
            .header("Authorization", format!("OAuth {token}"))
            .header("X-Yandex-Music-Client", "YandexMusicAndroid/24023621"),
    )
}
async fn result(r: RequestBuilder) -> Result<Value> {
    let mut v = fetch(r).await?;
    ensure!(!v["result"].is_null(), "Яндекс Музыка не вернула результат");
    Ok(v["result"].take())
}
fn track(v: &Value) -> Option<Track> {
    if v["available"] == false && v["availableForPremiumUsers"] != true {
        return None;
    }
    let mut id = id_string(&v["id"])?;
    let album = &v["albums"][0];
    if let Some(a) = id_string(&album["id"]) {
        if !id.contains(':') {
            id = format!("{id}:{a}")
        }
    }
    let mut t = Catalog::Yandex.track(&id, v["title"].as_str()?)?;
    t.artist = rows(&v["artists"])
        .iter()
        .filter_map(|a| a["name"].as_str())
        .collect::<Vec<_>>()
        .join(", ");
    t.album = album["title"].as_str().unwrap_or_default().into();
    t.genre = album["genre"].as_str().unwrap_or_default().into();
    t.track_no = album["trackPosition"]["index"].as_u64().map(|n| n as u32);
    t.disc_no = album["trackPosition"]["volume"].as_u64().map(|n| n as u32);
    t.duration = v["durationMs"].as_f64().unwrap_or_default() as f32 / 1000.;
    let image = v["coverUri"]
        .as_str()
        .or_else(|| album["coverUri"].as_str());
    t.cover = image.and_then(|uri| {
        cover(
            &format!(
                "https://{}",
                uri.trim_start_matches("https://").replace("%%", "400x400")
            ),
            &["yandex.net", "yandex.ru", "yastatic.net"],
        )
    });
    Some(t)
}
async fn details(c: &Client, accounts: &Accounts, ids: &[String]) -> Result<Vec<Track>> {
    if ids.is_empty() {
        return Ok(vec![]);
    }
    ensure!(
        ids.iter().all(|id| Catalog::Yandex.valid_id(id)),
        "Неверный ID Яндекс Музыки"
    );
    let v = result(
        api(c, accounts, reqwest::Method::POST, "tracks")?.form(&[("track-ids", ids.join(","))]),
    )
    .await?;
    let mut tracks: Vec<_> = rows(&v).iter().filter_map(track).collect();
    tracks.sort_by_key(|t| {
        ids.iter()
            .position(|id| id.split(':').next() == t.id.split(':').nth(1))
    });
    Ok(tracks)
}
pub async fn favorites(accounts: &Accounts) -> Result<Vec<Track>> {
    let c = client()?;
    let status = result(api(&c, accounts, reqwest::Method::GET, "account/status")?).await?;
    let uid = id_string(&status["account"]["uid"]).context("Нет профиля Яндекс Музыки")?;
    ensure!(uid.bytes().all(|b| b.is_ascii_digit()), "Неверный профиль");
    let likes = result(api(
        &c,
        accounts,
        reqwest::Method::GET,
        &format!("users/{uid}/likes/tracks"),
    )?)
    .await?;
    let ids: Vec<String> = rows(&likes["library"]["tracks"])
        .iter()
        .filter_map(|s| {
            let id = id_string(&s["id"])?;
            Some(match id_string(&s["albumId"]) {
                Some(album) => format!("{id}:{album}"),
                None => id,
            })
        })
        .filter(|id| Catalog::Yandex.valid_id(id))
        .take(300)
        .collect();
    let mut tracks = vec![];
    for chunk in ids.chunks(100) {
        tracks.extend(details(&c, accounts, chunk).await?);
    }
    Ok(tracks)
}
pub async fn search(c: &Client, accounts: &Accounts, q: &str) -> Result<Vec<Track>> {
    if let Ok(url) = Url::parse(q) {
        ensure!(
            allowed(
                &url,
                &[
                    "music.yandex.ru",
                    "music.yandex.com",
                    "music.yandex.kz",
                    "music.yandex.by",
                    "music.yandex.uz"
                ]
            ),
            "Нужна ссылка на трек Яндекс Музыки"
        );
        let id = url
            .path()
            .split_once("/track/")
            .context("Вставьте ссылку на отдельную запись")?
            .1
            .trim_end_matches('/');
        return details(c, accounts, &[id.into()]).await;
    }
    if Catalog::Yandex.valid_id(q) {
        return details(c, accounts, &[q.into()]).await;
    }
    let v = result(api(c, accounts, reqwest::Method::GET, "search")?.query(&[
        ("text", q),
        ("type", "track"),
        ("page", "0"),
        ("no-correct", "true"),
    ]))
    .await?;
    Ok(rows(&v["tracks"]["results"])
        .iter()
        .filter_map(track)
        .collect())
}
pub async fn related(c: &Client, accounts: &Accounts, id: &str) -> Result<Vec<Track>> {
    let v = result(api(
        c,
        accounts,
        reqwest::Method::GET,
        &format!("tracks/{id}/similar"),
    )?)
    .await?;
    Ok(rows(&v["similarTracks"]).iter().filter_map(track).collect())
}
fn sequence(v: &Value, previous: Option<&Station>, queue: &[String]) -> Vec<Track> {
    let sid = v["radioSessionId"]
        .as_str()
        .or_else(|| previous.map(|s| s.session.as_str()));
    let batch = v["batchId"].as_str().or_else(|| previous?.batch.as_deref());
    let mut seen: HashSet<String> = queue
        .iter()
        .map(|id| format!("yandex:{}", id.split(':').next().unwrap_or_default()))
        .collect();
    rows(&v["sequence"])
        .iter()
        .filter_map(|s| {
            let mut t = track(&s["track"])?;
            if !seen.insert(t.id.clone()) {
                return None;
            }
            t.station = sid.map(|id| Station {
                session: id.into(),
                batch: batch.map(String::from),
            });
            Some(t)
        })
        .collect()
}
fn session_path(id: &str, event: &str) -> Result<String> {
    ensure!(
        !id.is_empty() && id.len() <= 256 && !matches!(id, "." | ".."),
        "Некорректный сеанс"
    );
    let mut u = Url::parse("https://api.music.yandex.net/rotor/session")?;
    u.path_segments_mut().unwrap().push(id).push(event);
    Ok(u.path()[1..].into())
}
pub async fn wave(
    accounts: &Accounts,
    previous: Option<&Station>,
    queue: &[String],
    filters: &[String],
) -> Result<Vec<Track>> {
    let c = client()?;
    if let Some(st) = previous {
        let mut payload = json!({"queue":queue});
        if let Some(batch) = &st.batch {
            payload["batchId"] = json!(batch)
        }
        let v = result(
            api(
                &c,
                accounts,
                reqwest::Method::POST,
                &session_path(&st.session, "tracks")?,
            )?
            .json(&payload),
        )
        .await?;
        if v["unknownSession"] != true {
            let tracks = sequence(&v, Some(st), queue);
            if !tracks.is_empty() {
                return Ok(tracks);
            }
        }
    }
    let mut seeds = vec!["user:onyourwave"];
    for s in filters {
        if (tuning::valid(s)
            || s.strip_prefix("track:")
                .is_some_and(|id| Catalog::Yandex.valid_id(id)))
            && !seeds.contains(&s.as_str())
        {
            seeds.push(s);
        }
    }
    let v = result(
        api(&c, accounts, reqwest::Method::POST, "rotor/session/new")?.json(
            &json!({"seeds":seeds,"queue":queue,"includeTracksInResponse":true,"interactive":true}),
        ),
    )
    .await?;
    Ok(sequence(&v, None, queue))
}
pub async fn feedback(
    accounts: &Accounts,
    station: &Station,
    id: &str,
    event: &str,
    played: Option<f64>,
) -> Result<()> {
    let c = client()?;
    let mut e = json!({"type":event,"from":"mobile-radio-user-onyourwave","timestamp":OffsetDateTime::now_utc().format(&Rfc3339)?});
    let mut body = json!({});
    if event != "radioStarted" {
        e["trackId"] = json!(id);
        if let Some(seconds) = played {
            e["totalPlayedSeconds"] = json!(seconds)
        }
        if let Some(batch) = &station.batch {
            body["batchId"] = json!(batch)
        }
    }
    body["event"] = e;
    let _ = send(
        api(
            &c,
            accounts,
            reqwest::Method::POST,
            &session_path(&station.session, "feedback")?,
        )?
        .json(&body),
    )
    .await?;
    Ok(())
}
pub async fn stream(accounts: &Accounts, id: &str) -> Result<Url> {
    let token = accounts
        .yandex
        .as_deref()
        .context("Войдите в Яндекс Музыку")?;
    let client = yamuse::Client::builder().token(token).build()?;
    let variant = client
        .track_download_info(id)
        .await
        .map_err(|_| anyhow::anyhow!("Нет доступа к треку Яндекс Музыки"))?
        .into_iter()
        .filter(|s| {
            s.codec.as_deref() == Some("mp3")
                && s.preview == Some(false)
                && s.download_info_url.is_some()
        })
        .max_by_key(|s| s.bitrate_in_kbps)
        .context("Для этой записи нет полной версии MP3. Проверьте подписку")?;
    let info = Url::parse(variant.download_info_url.as_deref().unwrap())?;
    ensure!(
        allowed(&info, Catalog::Yandex.hosts()),
        "Неверный адрес Яндекс Музыки"
    );
    if variant.direct == Some(true) {
        return Ok(info);
    }
    let link = variant
        .direct_link(client.transport())
        .await
        .map_err(|_| anyhow::anyhow!("Не удалось получить ссылку Яндекс Музыки"))?;
    Ok(Url::parse(&link)?)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn wave_preserves_batch_and_excludes_already_played_recordings() {
        let v = json!({"radioSessionId":"session","batchId":"b","sequence":[{"track":{"id":1,"title":"Previous"}},{"track":{"id":"2","title":"Title","durationMs":151000,"artists":[{"name":"X"}],"albums":[{"id":99,"title":"Album","coverUri":"avatars.yandex.net/abc/%%"}]}},{"track":{"id":2,"title":"Duplicate"}},{"track":{"id":3,"title":"Unavailable","available":false}}]});
        let t = sequence(&v, None, &["1:8".into()]);
        assert_eq!(t.len(), 1);
        assert_eq!(t[0].station.as_ref().unwrap().batch.as_deref(), Some("b"));
        assert_eq!(t[0].source, Source::Remote(Catalog::Yandex, "2:99".into()));
        assert_eq!(t[0].duration, 151.);
        assert_eq!(t[0].artist, "X");
        assert_eq!(
            t[0].cover.as_deref(),
            Some("https://avatars.yandex.net/abc/400x400")
        );
        assert!(session_path("..", "feedback").is_err());
    }
}
