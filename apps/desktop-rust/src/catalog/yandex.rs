use super::*;
pub mod catalogue;
mod feedback;
mod likes;
pub(crate) use likes::Destination;
pub use likes::{Likes, LikesPage};
mod links;
pub(crate) mod lyrics;
pub(crate) use links::artist_card;
mod reactions;
pub use reactions::Reactions;
pub mod tuning;
pub(crate) mod uncensored;
pub use feedback::Feedback;
use serde_json::json;
use std::{collections::HashSet, sync::mpsc};
use yamuse::models::track::DownloadInfo;

#[derive(Clone, Debug)]
pub struct Station {
    pub session: String,
    pub batch: Option<String>,
}
pub mod account;
fn api(
    c: &Client,
    accounts: &Accounts,
    method: reqwest::Method,
    path: &str,
) -> Result<RequestBuilder> {
    let token = accounts
        .yandex
        .as_deref()
        .context(crate::i18n::tr("Войдите в Яндекс Музыку", "Sign in to Yandex Music"))?;
    Ok(
        c.request(method, format!("https://api.music.yandex.net/{path}"))
            .header("Authorization", format!("OAuth {token}"))
            .header("X-Yandex-Music-Client", "YandexMusicAndroid/24023621"),
    )
}
async fn result(r: RequestBuilder) -> Result<Value> {
    let mut v = fetch(r).await?;
    ensure!(!v["result"].is_null(), "{}", crate::i18n::tr("Яндекс Музыка не вернула результат", "Yandex Music returned no results"));
    Ok(v["result"].take())
}
fn track(v: &Value) -> Option<Track> {
    edition(v, None)
}
fn edition(v: &Value, requested: Option<&str>) -> Option<Track> {
    if v["available"] == false && v["availableForPremiumUsers"] != true {
        return None;
    }
    let raw = id_string(&v["id"])?;
    let (base, embedded) = raw
        .split_once(':')
        .map_or((raw.as_str(), None), |(base, a)| (base, Some(a)));
    let album = match requested.or(embedded) {
        Some(wanted) => rows(&v["albums"])
            .iter()
            .find(|a| id_string(&a["id"]).as_deref() == Some(wanted))?,
        None => &v["albums"][0],
    };
    let id = id_string(&album["id"]).map_or_else(|| base.to_owned(), |a| format!("{base}:{a}"));
    let mut t = Catalog::Yandex.track(&id, v["title"].as_str()?)?;
    if let Some(version) = v["version"].as_str().filter(|s| !s.trim().is_empty()) {
        t.title = format!("{} ({version})", t.title);
    }
    t.yandex_artist = id_string(&v["artists"][0]["id"]).filter(|id| links::number(id));
    t.artist_links = rows(&v["artists"])
        .iter()
        .filter_map(|a| {
            let id = id_string(&a["id"]).filter(|id| links::number(id))?;
            Some((a["name"].as_str()?.to_owned(), id))
        })
        .collect();
    t.artist = rows(&v["artists"])
        .iter()
        .filter_map(|a| a["name"].as_str())
        .collect::<Vec<_>>()
        .join(", ");
    t.album = album["title"].as_str().unwrap_or_default().into();
    if let Some(artist) = rows(&album["artists"])
        .first()
        .or_else(|| rows(&v["artists"]).first())
        .and_then(|a| a["name"].as_str())
    {
        t.album_artist = artist.into();
    }
    t.genre = album["genre"].as_str().unwrap_or_default().into();
    t.year = album["year"].as_u64().and_then(|n| n.try_into().ok());
    t.track_no = album["trackPosition"]["index"].as_u64().map(|n| n as u32);
    t.disc_no = album["trackPosition"]["volume"].as_u64().map(|n| n as u32);
    t.duration = v["durationMs"].as_f64().unwrap_or_default() as f32 / 1000.;
    t.cover = catalogue::image(v).or_else(|| catalogue::image(album));
    Some(t)
}
async fn details(c: &Client, accounts: &Accounts, ids: &[String]) -> Result<Vec<Track>> {
    if ids.is_empty() {
        return Ok(vec![]);
    }
    ensure!(
        ids.iter().all(|id| Catalog::Yandex.valid_id(id)),
        "{}", crate::i18n::tr("Неверный ID Яндекс Музыки", "Invalid Yandex Music ID")
    );
    let v = result(
        api(c, accounts, reqwest::Method::POST, "tracks")?.form(&[("track-ids", ids.join(","))]),
    )
    .await?;
    Ok(links::ordered(ids, rows(&v)))
}
pub async fn track_cover(accounts: &Accounts, id: &str) -> Option<String> {
    if accounts.yandex.is_none() || !Catalog::Yandex.valid_id(id) {
        return None;
    }
    let c = client().ok()?;
    let tracks = details(&c, accounts, &[id.to_owned()]).await.ok()?;
    tracks.into_iter().next().and_then(|t| t.cover)
}

async fn user_id(c: &Client, accounts: &Accounts) -> Result<String> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<Option<(String, String)>>> =
        std::sync::OnceLock::new();
    let token = accounts
        .yandex
        .as_deref()
        .context(crate::i18n::tr("Войдите в Яндекс Музыку", "Sign in to Yandex Music"))?;
    let cache = CACHE.get_or_init(|| std::sync::Mutex::new(None));
    if let Some((cached_token, uid)) = cache.lock().unwrap().as_ref()
        && cached_token == token
    {
        return Ok(uid.clone());
    }
    let uid = account::Profile::get(c, accounts).await?.uid;
    *cache.lock().unwrap() = Some((token.to_owned(), uid.clone()));
    Ok(uid)
}

fn playlists_from(uid: &str, data: &Value) -> Result<Vec<Playlist>> {
    let items = data
        .as_array()
        .filter(|v| v.len() <= 1000)
        .context(crate::i18n::tr("Не удалось получить плейлисты Яндекса", "Could not get Yandex playlists"))?;
    Ok(items
        .iter()
        .filter_map(|row| {
            let id = id_string(&row["kind"])?;
            let title = row["title"].as_str()?.trim();
            (links::number(&id) && !title.is_empty()).then(|| Playlist {
                url: format!("https://music.yandex.ru/users/{uid}/playlists/{id}"),
                name: title.chars().take(120).collect(),
                count: row["trackCount"].as_u64().unwrap_or_default(),
            })
        })
        .collect())
}

pub async fn playlists(accounts: &Accounts) -> Result<Vec<Playlist>> {
    let c = client()?;
    let uid = user_id(&c, accounts).await?;
    let data = result(api(
        &c,
        accounts,
        reqwest::Method::GET,
        &format!("users/{uid}/playlists/list"),
    )?)
    .await?;
    playlists_from(&uid, &data)
}

#[test]
fn own_playlist_links_are_numeric_and_keep_service_order() {
    let data = json!([{"kind":7,"title":"Первый","trackCount":8},{"kind":"1/..","title":"Invalid"},{"kind":"3","title":"Второй","trackCount":4}]);
    let lists = playlists_from("82", &data).unwrap();
    assert_eq!(lists.len(), 2);
    assert_eq!(lists[0].name, "Первый");
    assert_eq!(lists[0].count, 8);
    assert_eq!(lists[1].url, "https://music.yandex.ru/users/82/playlists/3");
    assert!(playlists_from("82", &Value::Null).is_err());
}

pub async fn search(c: &Client, accounts: &Accounts, q: &str) -> Result<Vec<Track>> {
    if let Ok(url) = Url::parse(q) {
        return links::open(c, accounts, &url).await;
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
fn sequence(
    v: &Value,
    previous: Option<&Station>,
    queue: &[String],
) -> (Option<Station>, Vec<Track>) {
    let sid = v["radioSessionId"]
        .as_str()
        .or_else(|| previous.map(|s| s.session.as_str()));
    let batch = v["batchId"].as_str().or_else(|| previous?.batch.as_deref());
    let mut seen: HashSet<String> = queue
        .iter()
        .map(|id| format!("yandex:{}", id.split(':').next().unwrap_or_default()))
        .collect();
    let station = sid.map(|id| Station {
        session: id.into(),
        batch: batch.map(String::from),
    });
    let items = rows(&v["sequence"])
        .iter()
        .take(100)
        .filter_map(|s| {
            let mut t = track(&s["track"])?;
            if !seen.insert(t.id.clone()) {
                return None;
            }
            t.station.clone_from(&station);
            Some(t)
        })
        .collect();
    (station, items)
}
fn session_path(id: &str, event: &str) -> Result<String> {
    ensure!(
        !id.is_empty() && id.len() <= 256 && !matches!(id, "." | ".."),
        "{}", crate::i18n::tr("Некорректный сеанс", "Invalid session")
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
    library: &[Track],
) -> Result<Vec<Track>> {
    let c = client()?;
    let excluded: HashSet<_> = library
        .iter()
        .filter(|t| t.reaction < 0)
        .filter_map(|t| {
            let Source::Remote(Catalog::Yandex, id) = &t.source else {
                return None;
            };
            Some(format!("yandex:{}", id.split(':').next()?))
        })
        .collect();
    collect(previous, queue, filters, &excluded, |path, body| {
        let request = api(&c, accounts, reqwest::Method::POST, &path);
        async move { result(request?.json(&body)).await }
    })
    .await
}

async fn collect<F: Future<Output = Result<Value>> + Send>(
    previous: Option<&Station>,
    queue: &[String],
    filters: &[String],
    excluded: &HashSet<String>,
    mut post: impl FnMut(String, Value) -> F,
) -> Result<Vec<Track>> {
    let primary = filters.iter().find(|s| {
        s.strip_prefix("artist:").is_some_and(links::number)
            || s.strip_prefix("track:")
                .is_some_and(|id| Catalog::Yandex.valid_id(id))
    });
    let mut seeds = vec![primary.map_or("user:onyourwave", String::as_str)];
    for s in filters {
        if tuning::valid(s) && !seeds.contains(&s.as_str()) {
            seeds.push(s);
        }
    }
    let mut queue = queue.to_vec();
    let mut station = previous.cloned();
    let mut out = vec![];
    let mut restarted = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(11);
    for _ in 0..4 {
        let (path, mut body) = match &station {
            Some(st) => {
                let mut body = json!({});
                if let Some(batch) = &st.batch {
                    body["batchId"] = json!(batch)
                }
                (session_path(&st.session, "tracks")?, body)
            }
            None => (
                "rotor/session/new".into(),
                json!({"seeds":seeds,"includeTracksInResponse":true,"interactive":true}),
            ),
        };
        if !queue.is_empty() || station.is_some() {
            body["queue"] = json!(&queue[queue.len().saturating_sub(100)..]);
        }
        let until = if out.is_empty() {
            deadline
        } else {
            deadline.min(tokio::time::Instant::now() + Duration::from_secs(3))
        };
        let v = match tokio::time::timeout_at(until, post(path, body)).await {
            Ok(Ok(v)) => v,
            _ if !out.is_empty() => break,
            Ok(Err(e)) => return Err(e),
            Err(_) => bail!("{}", crate::i18n::tr("Яндекс Музыка не ответила вовремя", "Yandex Music timed out")),
        };
        if v["unknownSession"] == true {
            if restarted || station.is_none() || !out.is_empty() {
                break;
            }
            restarted = true;
            station = None;
            continue;
        }
        let (next, items) = sequence(&v, station.as_ref(), &queue);
        station = next;
        for t in items {
            if let Source::Remote(_, id) = &t.source {
                queue.push(id.clone())
            }
            if !excluded.contains(&t.id) {
                out.push(t)
            }
        }
        if out.len() >= 4 || station.is_none() || rows(&v["sequence"]).is_empty() {
            break;
        }
    }
    Ok(out)
}
fn select_stream(variants: Vec<DownloadInfo>, quality: Quality) -> Option<(DownloadInfo, Url)> {
    variants
        .into_iter()
        .filter(|s| s.preview == Some(false))
        .filter(|s| match s.codec.as_deref() {
            Some("mp3") => true,
            Some("aac") => s.direct == Some(true),
            Some("flac") => quality == Quality::Lossless && s.direct == Some(true),
            _ => false,
        })
        .filter_map(|s| {
            let url = Url::parse(s.download_info_url.as_deref()?).ok()?;
            allowed(&url, Catalog::Yandex.hosts()).then_some((s, url))
        })
        .max_by_key(|(s, _)| {
            let rate = s.bitrate_in_kbps.unwrap_or(0).max(0) as u64;
            (
                s.codec.as_deref() == Some("flac"),
                quality.rank(rate.saturating_mul(1000)),
            )
        })
}

pub async fn stream(accounts: &Accounts, id: &str, quality: Quality) -> Result<Url> {
    let token = accounts
        .yandex
        .as_deref()
        .context(crate::i18n::tr("Войдите в Яндекс Музыку", "Sign in to Yandex Music"))?;
    let client = yamuse::Client::builder().token(token).build()?;
    let variants = client
        .track_download_info(id)
        .await
        .map_err(|_| anyhow::anyhow!("{}", crate::i18n::tr("Нет доступа к треку Яндекс Музыки", "No access to this Yandex Music track")))?;
    let (variant, info) = select_stream(variants, quality)
        .context(crate::i18n::tr("Для этой записи нет доступной полной версии. Проверьте подписку", "Full track unavailable. Check your subscription"))?;
    if variant.direct == Some(true) {
        return Ok(info);
    }
    let link = variant
        .direct_link(client.transport())
        .await
        .map_err(|_| anyhow::anyhow!("{}", crate::i18n::tr("Не удалось получить ссылку Яндекс Музыки", "Could not get Yandex Music link")))?;
    Ok(Url::parse(&link)?)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn quality_never_selects_previews_or_untrusted_urls() {
        let v = |codec: &str, rate: i64| DownloadInfo {
            preview: Some(false),
            codec: Some(codec.to_owned()),
            direct: Some(true),
            bitrate_in_kbps: Some(rate),
            download_info_url: Some(format!("https://test.yandex.net/{rate}")),
            ..Default::default()
        };
        let mut variants = vec![
            v("mp3", 128),
            v("mp3", 320),
            v("mp3", 0),
            DownloadInfo {
                preview: Some(true),
                ..v("mp3", 96)
            },
            DownloadInfo {
                download_info_url: Some("https://fake.invalid/x".into()),
                ..v("mp3", 400)
            },
            DownloadInfo {
                direct: Some(false),
                ..v("flac", 1024)
            },
        ];
        for (quality, rate) in [
            (Quality::Economy, 128),
            (Quality::High, 320),
            (Quality::Lossless, 320),
        ] {
            let (variant, _) = select_stream(variants.clone(), quality).unwrap();
            assert_eq!(variant.bitrate_in_kbps, Some(rate));
        }
        variants.push(v("flac", 860));
        assert_eq!(
            select_stream(variants, Quality::Lossless).unwrap().1.path(),
            "/860"
        );
    }

    #[tokio::test]
    async fn station_recovers_expiry_and_extends_short_batches_excluding_other_editions() {
        let old = Station {
            session: "expired".into(),
            batch: Some("old".into()),
        };
        let mut calls = Vec::new();
        let replies = [
            json!({"unknownSession":true}),
            json!({"radioSessionId":"fresh","batchId":"one","sequence":[
                {"track":{"id":1,"title":"Queued another edition"}},
                {"track":{"id":2,"title":"Disliked"}},
                {"track":{"id":3,"title":"First"}}
            ]}),
            json!({"batchId":"two","sequence":[
                {"track":{"id":3,"title":"Duplicate"}},
                {"track":{"id":4,"title":"Second"}},
                {"track":{"id":5,"title":"Third"}},
                {"track":{"id":6,"title":"Fourth"}}
            ]}),
        ];
        let tracks = collect(
            Some(&old),
            &["1:8".into()],
            &[
                "artist:123".into(),
                "settingMood:active".into(),
                "track:42".into(),
            ],
            &HashSet::from(["yandex:2".into()]),
            |path, body| {
                calls.push((path, body));
                std::future::ready(Ok(replies[calls.len() - 1].clone()))
            },
        )
        .await
        .unwrap();
        assert_eq!(calls[0].0, "rotor/session/expired/tracks");
        assert_eq!(calls[0].1["batchId"], "old");
        assert_eq!(calls[1].0, "rotor/session/new");
        assert_eq!(
            calls[1].1["seeds"],
            json!(["artist:123", "settingMood:active"])
        );
        assert_eq!(calls[2].0, "rotor/session/fresh/tracks");
        assert_eq!(calls[2].1, json!({"batchId":"one","queue":["1:8","2","3"]}));
        assert_eq!(
            tracks.iter().map(|t| t.title.as_str()).collect::<Vec<_>>(),
            ["First", "Second", "Third", "Fourth"]
        );
        assert_eq!(
            tracks[0].station.as_ref().unwrap().batch.as_deref(),
            Some("one")
        );
        assert_eq!(
            tracks[1].station.as_ref().unwrap().batch.as_deref(),
            Some("two")
        );
    }

    #[tokio::test]
    async fn station_keeps_usable_items_if_fetching_more_fails() {
        let tracks = collect(None, &[], &[], &HashSet::new(), |path, body| async move {
            if path == "rotor/session/new" {
                assert_eq!(body["seeds"], json!(["user:onyourwave"]));
                Ok(json!({"radioSessionId":"id","sequence":[{"track":{"id":1,"title":"First"}}]}))
            } else {
                bail!("unavailable")
            }
        })
        .await
        .unwrap();
        assert_eq!(tracks.len(), 1);
    }
    #[test]
    fn wave_preserves_batch_and_excludes_already_played_recordings() {
        let v = json!({"radioSessionId":"session","batchId":"b","sequence":[{"track":{"id":1,"title":"Previous"}},{"track":{"id":"2","title":"Title","durationMs":151000,"artists":[{"name":"X"}],"albums":[{"id":99,"title":"Album","coverUri":"avatars.yandex.net/abc/%%"}]}},{"track":{"id":2,"title":"Duplicate"}},{"track":{"id":3,"title":"Unavailable","available":false}}]});
        let (_, t) = sequence(&v, None, &["1:8".into()]);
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
