//! Public lists supply metadata, never a playable URL. Keep every request on a
//! known endpoint, even if a page advertises a different pagination URL.
use super::{Item, LIMIT, Report, Row};
use crate::{catalog, i18n::tr};
use anyhow::{Context, Result, bail, ensure};
use regex::Regex;
use reqwest::Url;
use serde_json::Value;
use std::time::Duration;

#[derive(Debug)]
pub(super) enum Public {
    AppleAlbum(String, String),
    ApplePlaylist(String),
    Deezer(String, String),
    Vk(String),
    TikTok(String),
}

pub(super) fn parse(url: &Url, path: &[&str]) -> Option<Public> {
    let host = url.host_str()?;
    let digits = |s: &str| (1..=20).contains(&s.len()) && s.bytes().all(|c| c.is_ascii_digit());
    let country = |s: &str| s.len() == 2 && s.bytes().all(|c| c.is_ascii_alphabetic());
    let mut clean = url.clone();
    clean.set_query(None);
    clean.set_fragment(None);
    match (host, path) {
        ("music.apple.com", [region, "album", _, id] | [region, "album", id])
            if country(region) && digits(id) && !url.query_pairs().any(|(key, _)| key == "i") =>
        {
            Some(Public::AppleAlbum(id.to_string(), region.to_string()))
        }
        ("music.apple.com", [region, "playlist", _, id] | [region, "playlist", id])
            if country(region) && id.starts_with("pl.") && id.len() > 3 =>
        {
            Some(Public::ApplePlaylist(clean.into()))
        }
        ("www.deezer.com" | "deezer.com", [kind, id] | [_, kind, id])
            if matches!(*kind, "album" | "playlist" | "track") && digits(id) =>
        {
            Some(Public::Deezer(kind.to_string(), id.to_string()))
        }
        ("vk.com" | "vk.ru" | "m.vk.com" | "m.vk.ru", _) => {
            let key = match path {
                ["music", "playlist", key] | ["music", "album", key] => key.to_string(),
                ["audio"] | ["music"] => url
                    .query_pairs()
                    .find(|(k, _)| k == "z")?
                    .1
                    .strip_prefix("audio_playlist")?
                    .to_owned(),
                [key] => key.strip_prefix("audio_playlist")?.to_string(),
                _ => return None,
            };
            Regex::new(r"^-?[0-9]{1,20}_[0-9]{1,20}(?:_[a-zA-Z0-9-]{1,64})?$")
                .unwrap()
                .is_match(&key)
                .then(|| Public::Vk(format!("https://vk.com/music/playlist/{key}")))
        }
        ("www.tiktok.com" | "tiktok.com", [user, "video", id])
            if user.starts_with('@') && digits(id) =>
        {
            Some(Public::TikTok(clean.into()))
        }
        _ => None,
    }
}

fn report(
    source: &'static str,
    name: &str,
    items: Vec<Item>,
    total: Option<u64>,
) -> Result<Report> {
    let n = items.len();
    let rows: Vec<_> = items
        .into_iter()
        .filter(|item| !item.title.trim().is_empty())
        .take(LIMIT)
        .map(|item| Row { item, choice: None })
        .collect();
    ensure!(
        !rows.is_empty(),
        "{}",
        tr(
            "Список пуст или закрыт. Вставьте список треков вручную.",
            "Empty or private list. Paste track names manually."
        )
    );
    Ok(Report {
        name: if name.trim().is_empty() {
            source.into()
        } else {
            name.trim().chars().take(200).collect()
        },
        source,
        partial: n != rows.len() || total != Some(rows.len() as u64),
        rows,
        ..Default::default()
    })
}

async fn get(url: &str) -> Result<String> {
    let mut res = catalog::client()?
        .get(url)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| e.without_url())?;
    ensure!(
        res.status().is_success(),
        "{}",
        crate::i18n::format_tr!(
            "Список недоступен (HTTP {}). Вставьте названия треков вручную.",
            "List unavailable (HTTP {}). Paste track names manually.",
            res.status().as_u16()
        )
    );
    let mut body = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|e| e.without_url())? {
        ensure!(
            body.len() + chunk.len() <= 8 << 20,
            "{}",
            tr("Ответ слишком большой", "Response too large")
        );
        body.extend_from_slice(&chunk);
    }
    Ok(String::from_utf8(body)?)
}

fn script(body: &str, id: &str) -> Result<Value> {
    let re = Regex::new(&format!(
        r#"(?is)<script\b[^>]*\bid=["']{id}["'][^>]*>(.*?)</script>"#
    ))?;
    let json = re.captures(body).context(tr(
        "Страница недоступна. Попробуйте вставить список треков.",
        "Page unavailable. Try pasting the track list.",
    ))?;
    Ok(serde_json::from_str(&json[1])?)
}

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default().trim()
}

fn seconds(ms: &Value) -> f32 {
    ms.as_f64().unwrap_or_default() as f32 / 1000.
}

pub(super) async fn spotify(uri: &str) -> Result<Report> {
    // The Spotify client has already validated type and base62 ID.
    let path = uri.trim_start_matches("spotify:").replace(':', "/");
    spotify_page(&get(&format!("https://open.spotify.com/embed/{path}")).await?)
}

fn spotify_page(body: &str) -> Result<Report> {
    let data = script(body, "__NEXT_DATA__")?;
    let entity = &data["props"]["pageProps"]["state"]["data"]["entity"];
    let rows = entity["trackList"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|t| Item {
            title: text(&t["title"]).into(),
            artist: text(&t["subtitle"]).replace('\u{a0}', " "),
            duration: seconds(&t["duration"]),
            key: text(&t["uri"]).into(),
            ..Default::default()
        })
        .collect();
    let total = entity["trackCount"]
        .as_u64()
        .or_else(|| entity["totalTracks"].as_u64());
    let name = entity["name"]
        .as_str()
        .unwrap_or_else(|| text(&entity["title"]));
    report("Spotify", name, rows, total)
}

fn apple_album(data: &Value) -> Result<Report> {
    let results = data["results"]
        .as_array()
        .context(tr("Альбом не найден", "Album not found"))?;
    let album = results
        .iter()
        .find(|x| x["wrapperType"] == "collection")
        .context(tr("Альбом не найден", "Album not found"))?;
    let name = text(&album["collectionName"]);
    let mut tracks: Vec<_> = results
        .iter()
        .filter(|x| x["wrapperType"] == "track")
        .collect();
    tracks.sort_by_key(|t| (t["discNumber"].as_u64(), t["trackNumber"].as_u64()));
    let items = tracks
        .into_iter()
        .map(|t| Item {
            title: text(&t["trackName"]).into(),
            artist: t["artistName"]
                .as_str()
                .unwrap_or_else(|| text(&album["artistName"]))
                .to_owned(),
            album: name.into(),
            duration: seconds(&t["trackTimeMillis"]),
            ..Default::default()
        })
        .collect();
    report("Apple Music", name, items, album["trackCount"].as_u64())
}

fn apple_playlist(body: &str) -> Result<Report> {
    fn walk(v: &Value, name: &mut String, total: &mut Option<u64>, items: &mut Vec<Item>) {
        if items.len() > LIMIT {
            return;
        }
        match v {
            Value::Array(values) => {
                for x in values {
                    walk(x, name, total, items);
                }
            }
            Value::Object(map) => {
                match text(&v["contentDescriptor"]["kind"]) {
                    "playlist" if name.is_empty() => {
                        *name = text(&v["title"]).into();
                        *total = v["trackCount"].as_u64().or(*total);
                    }
                    "song" | "music-video" => {
                        items.push(Item {
                            title: text(&v["title"]).into(),
                            artist: v["artistName"]
                                .as_str()
                                .unwrap_or_else(|| text(&v["subtitleLinks"][0]["title"]))
                                .to_owned(),
                            duration: seconds(&v["duration"]),
                            ..Default::default()
                        });
                        return;
                    }
                    _ => {}
                }
                for x in map.values() {
                    walk(x, name, total, items);
                }
            }
            _ => {}
        }
    }
    let mut name = String::new();
    let mut total = None;
    let mut items = vec![];
    walk(
        &script(body, "serialized-server-data")?,
        &mut name,
        &mut total,
        &mut items,
    );
    report("Apple Music", &name, items, total)
}

fn deezer_item(t: &Value) -> Item {
    Item {
        title: text(&t["title"]).into(),
        artist: text(&t["artist"]["name"]).into(),
        album: text(&t["album"]["title"]).into(),
        duration: t["duration"].as_f64().unwrap_or_default() as f32,
        ..Default::default()
    }
}

async fn deezer(kind: &str, id: &str) -> Result<Report> {
    let base = format!("https://api.deezer.com/{kind}/{id}");
    let data: Value = serde_json::from_str(&get(&base).await?)?;
    let name = text(&data["title"]);
    if kind == "track" {
        return report("Deezer", name, vec![deezer_item(&data)], Some(1));
    }
    let mut page = &data["tracks"];
    let mut total = data["nb_tracks"]
        .as_u64()
        .or_else(|| page["total"].as_u64());
    let mut items = vec![];
    let mut next;
    for _ in 0..100 {
        let start = items.len();
        items.extend(
            page["data"]
                .as_array()
                .into_iter()
                .flatten()
                .take(LIMIT + 1)
                .map(deezer_item),
        );
        if items.len() >= LIMIT
            || (start > 0 && items.len() == start)
            || (page["next"].is_null() && total.is_none_or(|n| n <= items.len() as u64))
        {
            break;
        }
        let url = format!("{base}/tracks?index={}&limit=100", items.len());
        let Ok(value) = get(&url)
            .await
            .and_then(|s| Ok(serde_json::from_str::<Value>(&s)?))
        else {
            total = None;
            break;
        };
        next = value;
        page = &next;
        total = page["total"].as_u64().or(total);
    }
    report("Deezer", name, items, total)
}

fn unescape(s: &str) -> String {
    s.replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

fn vk(body: &str) -> Result<Report> {
    let mut items = vec![];
    for m in Regex::new(r#"\bdata-audio="([^"]+)""#)?
        .captures_iter(body)
        .take(LIMIT + 1)
    {
        let Ok(data) = serde_json::from_str::<Value>(&unescape(&m[1])) else {
            continue;
        };
        items.push(Item {
            title: unescape(text(&data[3])),
            artist: unescape(text(&data[4])),
            duration: data[5].as_f64().unwrap_or_default() as f32,
            ..Default::default()
        });
    }
    // A public page may show only the first few entries.
    report("VK", tr("Плейлист VK", "VK playlist"), items, None)
}

fn tiktok(data: &Value) -> Result<Report> {
    let html = text(&data["html"]);
    let label = Regex::new(r#"(?is)<a\b[^>]*href=["'][^"']*/music/[^"']*["'][^>]*>([^<]+)</a>"#)?
        .captures(html)
        .context(tr(
            "У ролика нет подписи с названием песни",
            "No song credit in this video",
        ))?;
    let credit = unescape(label[1].trim().trim_start_matches('♬').trim());
    let Some((title, artist)) = credit.rsplit_once(" - ") else {
        bail!(
            "{}",
            tr(
                "Не удалось определить исполнителя",
                "Could not identify the artist"
            )
        );
    };
    report(
        "TikTok",
        title,
        vec![Item {
            title: title.into(),
            artist: artist.into(),
            ..Default::default()
        }],
        Some(1),
    )
}

pub(super) async fn read(link: Public) -> Result<Report> {
    match link {
        Public::AppleAlbum(id, region) => {
            let page = get(&format!(
                "https://itunes.apple.com/lookup?id={id}&country={region}&entity=song&limit=200"
            ))
            .await?;
            apple_album(&serde_json::from_str(&page)?)
        }
        Public::ApplePlaylist(url) => apple_playlist(&get(&url).await?),
        Public::Deezer(kind, id) => deezer(&kind, &id).await,
        Public::Vk(url) => vk(&get(&url).await?),
        Public::TikTok(url) => {
            let mut endpoint = Url::parse("https://www.tiktok.com/oembed")?;
            endpoint.query_pairs_mut().append_pair("url", &url);
            tiktok(&serde_json::from_str(&get(endpoint.as_str()).await?)?)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn playlists_keep_repeats_and_do_not_claim_unknown_totals_are_complete() {
        let spotify = r#"<script id="__NEXT_DATA__" type="application/json">
        {"props":{"pageProps":{"state":{"data":{"entity":{"name":"Mix","trackCount":3,
          "trackList":[{"title":"One","subtitle":"A","duration":123000},
                       {"title":"One","subtitle":"A","duration":123000}]}}}}}}</script>"#;
        let r = spotify_page(spotify).unwrap();
        assert_eq!(r.rows.len(), 2);
        assert!(r.partial);
        assert_eq!(r.rows[0].item.duration, 123.);
        assert!(r.rows[0].choice.is_none());

        let apple = r#"<script type="application/json" id="serialized-server-data">
          [{"title":"Mix","contentDescriptor":{"kind":"playlist"},"trackCount":2,"songs":[
             {"title":"A","contentDescriptor":{"kind":"song"},"artistName":"B","duration":130000},
             {"title":"A","contentDescriptor":{"kind":"song"},"subtitleLinks":[{"title":"B"}]}
          ]}]</script>"#;
        let r = apple_playlist(apple).unwrap();
        assert_eq!(r.rows.len(), 2);
        assert_eq!(r.rows[0].item.duration, 130.);
        assert_eq!(r.rows[1].item.artist, "B");
        assert!(!r.partial);
    }

    #[test]
    fn albums_use_source_order_and_duration_units() {
        let r = apple_album(&json!({"results":[
            {"wrapperType":"collection", "collectionName":"Sampler", "trackCount":2},
            {"wrapperType":"track","discNumber":2,"trackNumber":1,"trackName":"Two"},
            {"wrapperType":"track","discNumber":1,"trackNumber":2,"trackName":"One","trackTimeMillis":32100}
        ]})).unwrap();
        assert_eq!(r.rows[0].item.title, "One");
        assert_eq!(r.rows[0].item.duration, 32.1);
        assert_eq!(r.rows[1].item.album, "Sampler");
        assert!(!r.partial);
        let t = deezer_item(&json!({"title":"Song","artist":{"name":"A"},"duration":188}));
        assert_eq!(t.artist, "A");
        assert_eq!(t.duration, 188.);
    }

    #[test]
    fn vk_and_tiktok_read_only_public_track_credits() {
        let r = vk(r#"<div data-audio="[1,2,null,&quot;Demo&quot;,&quot;A &amp; B&quot;,222]">"#)
            .unwrap();
        assert_eq!(r.rows[0].item.artist, "A & B");
        assert!(r.partial);
        assert!(vk("<body>Sign in</body>").is_err());
        let r = tiktok(&json!({"html":r#"<a href="https://www.tiktok.com/music/demo-123">♬ Song - Artist</a>"#})).unwrap();
        assert_eq!(r.rows[0].item.artist, "Artist");
        assert_eq!(r.rows[0].item.title, "Song");
        assert!(tiktok(&json!({"html":"<a>Video caption</a>"})).is_err());
    }
}
