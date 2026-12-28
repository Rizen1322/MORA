//! The same WEB_REMIX song/video shelves and radio queue used by MORA web.
use super::*;
use serde_json::json;
use std::collections::HashSet;
mod playlist;

async fn request(c: &Client, endpoint: &str, mut body: Value) -> Result<Value> {
    let origin = "https://music.youtube.com";
    body["context"] = json!({"client":{"clientName":"WEB_REMIX","clientVersion":"1.20260101.01.00","hl":crate::i18n::tr("ru", "en"),"gl":"RU"}});
    fetch(
        c.post(format!("{origin}/youtubei/v1/{endpoint}?prettyPrint=false"))
            .header("origin", origin)
            .header("referer", format!("{origin}/"))
            .header("cookie", "SOCS=CAI")
            .json(&body),
    )
    .await
}
fn duration(text: &str) -> f32 {
    let mut parts = text.trim().split(':');
    if !(2..=3).contains(&parts.clone().count()) {
        return 0.;
    }
    parts
        .try_fold(0u32, |n, v| {
            n.checked_mul(60)?.checked_add(v.parse::<u32>().ok()?)
        })
        .unwrap_or_default() as f32
}
fn text(v: &Value) -> String {
    v["simpleText"]
        .as_str()
        .map(String::from)
        .unwrap_or_else(|| {
            rows(&v["runs"])
                .iter()
                .filter_map(|s| s["text"].as_str())
                .collect()
        })
}
fn thumbnail(v: &Value) -> Option<String> {
    rows(&v["thumbnails"]).iter().rev().find_map(|r| {
        cover(
            r["url"].as_str()?,
            &["ytimg.com", "googleusercontent.com", "ggpht.com"],
        )
    })
}
fn row(v: &Value, kind: Catalog) -> Option<Track> {
    if v["isPlayable"] == false
        || v["musicItemRendererDisplayPolicy"] == "MUSIC_ITEM_RENDERER_DISPLAY_POLICY_GREY_OUT"
    {
        return None;
    }
    let flex = &v["flexColumns"];
    let col = |i: usize| &flex[i]["musicResponsiveListItemFlexColumnRenderer"]["text"];
    let id=v["videoId"].as_str().or_else(||v["playlistItemData"]["videoId"].as_str()).or_else(||v.pointer("/overlay/musicItemThumbnailOverlayRenderer/content/musicPlayButtonRenderer/playNavigationEndpoint/watchEndpoint/videoId")?.as_str())?;
    let (title, meta) = if flex.is_array() {
        (col(0), col(1))
    } else {
        (
            &v["title"],
            if v["longBylineText"].is_object() {
                &v["longBylineText"]
            } else {
                &v["ownerText"]
            },
        )
    };
    let mut t = kind.track(id, &text(title))?;
    let mut artists = vec![];
    for run in rows(&meta["runs"]) {
        let Some(name) = run["text"].as_str() else {
            continue;
        };
        match run.pointer("/navigationEndpoint/browseEndpoint/browseEndpointContextSupportedConfigs/browseEndpointContextMusicConfig/pageType").and_then(Value::as_str){
            Some("MUSIC_PAGE_TYPE_ARTIST"|"MUSIC_PAGE_TYPE_USER_CHANNEL")=>artists.push(name),
            Some("MUSIC_PAGE_TYPE_ALBUM")=>t.album=name.into(),
            _=>{}
        }
    }
    let line = text(meta);
    let mut fields = line.split(" • ");
    t.artist = if artists.is_empty() {
        fields
            .next()
            .unwrap_or_default()
            .trim_end_matches(" - Topic")
            .into()
    } else {
        artists.join(", ")
    };
    t.duration = duration(&text(&v["lengthText"]))
        .max(duration(&text(
            &v["fixedColumns"][0]["musicResponsiveListItemFixedColumnRenderer"]["text"],
        )))
        .max(duration(fields.last().unwrap_or_default()));
    if t.album.is_empty() {
        t.album = text(col(2));
    }
    t.cover = thumbnail(&v["thumbnail"])
        .or_else(|| thumbnail(&v["thumbnail"]["musicThumbnailRenderer"]["thumbnail"]));
    Some(t)
}
fn parse(v: &Value, kind: Catalog, exclude: &str) -> Vec<Track> {
    let mut tracks = Vec::new();
    let mut seen = HashSet::new();
    let mut stack = vec![&v["contents"]];
    while let Some(node) = stack.pop() {
        match node {
            Value::Array(a) => stack.extend(a.iter().rev()),
            Value::Object(o) => {
                if let Some(item) = o
                    .get("musicResponsiveListItemRenderer")
                    .or_else(|| o.get("playlistPanelVideoRenderer"))
                    .or_else(|| o.get("videoRenderer"))
                {
                    if let Some(t) =
                        row(item, kind).filter(|t| t.duration == 0. || t.duration >= 30.)
                        && t.id != format!("youtube:{exclude}")
                        && seen.insert(t.id.clone())
                    {
                        tracks.push(t)
                    }
                } else {
                    stack.extend(o.values().rev())
                }
            }
            _ => {}
        }
        if tracks.len() >= 40 {
            break;
        }
    }
    tracks
}
fn link(q: &str) -> Option<String> {
    let u = Url::parse(q).ok()?;
    if !allowed(&u, &["youtube.com", "youtu.be"]) {
        return None;
    }
    let id = if u.path() == "/watch" {
        u.query_pairs().find(|(k, _)| k == "v")?.1.into_owned()
    } else {
        u.path_segments()?.next_back()?.into()
    };
    Catalog::Music.valid_id(&id).then_some(id)
}
async fn web_search(c: &Client, kind: Catalog, q: &str) -> Result<Vec<Track>> {
    let origin = "https://www.youtube.com";
    let v = fetch(
        c.post(format!("{origin}/youtubei/v1/search?prettyPrint=false"))
            .header("origin", origin)
            .header("referer", format!("{origin}/"))
            .header("cookie", "SOCS=CAI")
            .json(&json!({
                "query": q,
                "context": {
                    "client": {
                        "clientName": "WEB",
                        "clientVersion": "2.20260101.01.00",
                        "hl": crate::i18n::tr("ru", "en"),
                        "gl": "RU"
                    }
                }
            })),
    )
    .await?;
    Ok(parse(&v, kind, ""))
}

pub async fn search(c: &Client, kind: Catalog, q: &str) -> Result<Vec<Track>> {
    if let Some(id) = playlist::id(q) {
        return playlist::open(c, kind, &id).await;
    }
    if let Some(id) = link(q) {
        let v = request(c, "player", json!({"videoId":id})).await?;
        let d = &v["videoDetails"];
        let mut t = kind
            .track(&id, d["title"].as_str().unwrap_or_default())
            .context(crate::i18n::tr("Запись недоступна", "Track unavailable"))?;
        t.artist = d["author"].as_str().unwrap_or_default().into();
        t.duration = d["lengthSeconds"]
            .as_str()
            .and_then(|s| s.parse().ok())
            .unwrap_or_default();
        t.cover = thumbnail(&d["thumbnail"]);
        return Ok(vec![t]);
    }
    ensure!(
        Url::parse(q).is_err(),
        "{}",
        crate::i18n::tr(
            "Нужна ссылка на запись или плейлист YouTube",
            "Enter a YouTube video or playlist link"
        )
    );
    let params = if kind == Catalog::Music {
        "EgWKAQIIAWoMEA4QChADEAQQCRAF"
    } else {
        "EgWKAQIQAWoMEA4QChADEAQQCRAF"
    };
    let remix = async {
        let v = request(c, "search", json!({"query":q,"params":params})).await?;
        Ok(parse(&v, kind, ""))
    };
    async fn nonempty(query: impl Future<Output = Result<Vec<Track>>>) -> Result<Vec<Track>, ()> {
        tokio::time::timeout(Duration::from_secs(5), query)
            .await
            .ok()
            .and_then(Result::ok)
            .filter(|tracks| !tracks.is_empty())
            .ok_or(())
    }
    if let Ok(tracks) = fallback(nonempty(remix), nonempty(web_search(c, kind, q))).await {
        return Ok(tracks);
    }
    public::search(kind, q).await
}
pub async fn related(c: &Client, kind: Catalog, id: &str) -> Result<Vec<Track>> {
    let v = request(
        c,
        "next",
        json!({"videoId":id,"playlistId":format!("RDAMVM{id}"),"isAudioOnly":true}),
    )
    .await?;
    Ok(parse(&v, kind, id))
}
fn audio_url(v: &Value, kind: Catalog, quality: Quality) -> Option<Url> {
    if v["playabilityStatus"]["status"] != "OK" {
        return None;
    }
    rows(&v["streamingData"]["adaptiveFormats"])
        .iter()
        .filter(|f| {
            f["mimeType"]
                .as_str()
                .is_some_and(|s| s.starts_with("audio/"))
                && f["drmFamilies"].is_null()
        })
        .filter_map(|f| {
            let mime = f["mimeType"].as_str()?;
            Some((
                f["bitrate"].as_u64()?,
                mime.starts_with("audio/webm"),
                Url::parse(f["url"].as_str()?).ok()?,
            ))
        })
        .filter(|(_, _, u)| allowed(u, kind.hosts()))
        .max_by_key(|(rate, webm, _)| (quality.rank(*rate), *webm))
        .map(|(_, _, u)| u)
}

const ANDROID_VR_UA: &str = "com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip";
const IOS_UA: &str = "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)";

async fn player_direct(c: &Client, id: &str, client_info: Value, ua: &str) -> Result<Value> {
    let origin = "https://www.youtube.com";
    fetch(
        c.post(format!("{origin}/youtubei/v1/player?prettyPrint=false"))
            .header("origin", origin)
            .header("referer", format!("{origin}/"))
            .header("cookie", "SOCS=CAI")
            .header(reqwest::header::USER_AGENT, ua)
            .json(&json!({
                "videoId": id,
                "context": { "client": client_info }
            })),
    )
    .await
}

pub async fn audio(
    c: Client,
    kind: Catalog,
    id: &str,
    quality: Quality,
    stop: Arc<AtomicBool>,
) -> Result<Media> {
    use std::time::Instant;
    let open = async |url, ua| {
        let response = super::media_with_ua(&c, kind, url, ua).await?;
        Media::new(response, stop.clone())?.prime().await
    };
    if let Some(entry) = public::cached(kind, id, quality)
        && let Ok(Ok(stream)) =
            tokio::time::timeout(Duration::from_secs(4), open(entry.0.clone(), entry.1)).await
    {
        public::remember(kind, id, quality, entry);
        return Ok(stream);
    }

    let [android, ios] = [
        (
            json!({
                "clientName": "ANDROID_VR",
                "clientVersion": "1.60.19",
                "deviceMake": "Oculus",
                "deviceModel": "Quest 3",
                "osName": "Android",
                "osVersion": "12L",
                "androidSdkVersion": 32,
                "hl": crate::i18n::tr("ru", "en"),
                "gl": "RU"
            }),
            ANDROID_VR_UA,
        ),
        (
            json!({
                "clientName": "IOS",
                "clientVersion": "20.10.4",
                "deviceMake": "Apple",
                "deviceModel": "iPhone16,2",
                "osName": "iPhone",
                "osVersion": "18.3.0.22D60",
                "hl": crate::i18n::tr("ru", "en"),
                "gl": "RU"
            }),
            IOS_UA,
        ),
    ];
    // Bound the entire attempt (metadata, redirects and first bytes) so a
    // stalled CDN cannot exhaust the time available to the other clients.
    let try_client = async |client: Option<(Value, &'static str)>| {
        let attempt = async {
            let (v, ua) = match client {
                Some((info, ua)) => (player_direct(&c, id, info, ua).await.ok()?, Some(ua)),
                None => (
                    request(&c, "player", json!({"videoId": id})).await.ok()?,
                    None,
                ),
            };
            let url = audio_url(&v, kind, quality)?;
            let stream = open(url.clone(), ua).await.ok()?;
            public::remember(kind, id, quality, (url, ua, Instant::now()));
            Some(stream)
        };
        tokio::time::timeout(Duration::from_secs(6), attempt)
            .await
            .ok()
            .flatten()
            .ok_or(())
    };
    let other = fallback(try_client(Some(ios)), try_client(None));
    if let Ok(stream) = fallback(try_client(Some(android)), other).await {
        return Ok(stream);
    }

    let url = public::stream(kind, id, quality).await?;
    let stream = open(url.clone(), None).await?;
    public::remember(kind, id, quality, (url, None, Instant::now()));
    Ok(stream)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn shelves_queue_and_links() {
        let row = json!({"playlistItemData":{"videoId":"abcdefghijk"},"flexColumns":[{"musicResponsiveListItemFlexColumnRenderer":{"text":{"runs":[{"text":"Song"}]}}},{"musicResponsiveListItemFlexColumnRenderer":{"text":{"runs":[{"text":"Band • Album • 3:21"}]}}}]});
        let v = json!({"contents":[{"musicResponsiveListItemRenderer":row},{"musicResponsiveListItemRenderer":row},{"playlistPanelVideoRenderer":{"videoId":"12345678901","title":{"runs":[{"text":"Next"}]},"lengthText":{"simpleText":"1:05:03"}}}]});
        let result = parse(&v, Catalog::Music, "");
        assert_eq!(result.len(), 2);
        assert_eq!(result[0].artist, "Band");
        assert_eq!(result[0].duration, 201.);
        assert_eq!(result[1].duration, 3903.);
        assert_eq!(parse(&v, Catalog::Music, "abcdefghijk").len(), 1);
        assert_eq!(
            link("https://youtu.be/abcdefghijk?t=42").unwrap(),
            "abcdefghijk"
        );
        assert!(link("https://notyoutube.com/watch?v=abcdefghijk").is_none());
    }
    #[test]
    fn quality_is_applied_after_direct_audio_and_host_checks() {
        let v = json!({"playabilityStatus":{"status":"OK"}, "streamingData":{"adaptiveFormats":[
            {"url":"https://a.googlevideo.com/low","mimeType":"audio/mp4","bitrate":48000},
            {"url":"https://a.googlevideo.com/budget","mimeType":"audio/mp4","bitrate":92000},
            {"url":"https://a.googlevideo.com/full","mimeType":"audio/mp4","bitrate":156000},
            {"url":"https://fake.invalid/x","mimeType":"audio/mp4","bitrate":96000},
            {"url":"https://a.googlevideo.com/private","mimeType":"audio/mp4","bitrate":320000,"drmFamilies":["private"]}
        ]}});
        for kind in [Catalog::Music, Catalog::YouTube] {
            assert_eq!(
                audio_url(&v, kind, Quality::Economy).unwrap().path(),
                "/budget"
            );
            assert_eq!(audio_url(&v, kind, Quality::High).unwrap().path(), "/full");
            assert_eq!(
                audio_url(&v, kind, Quality::Lossless).unwrap().path(),
                "/full"
            );
        }
    }

    #[test]
    fn choose_only_direct_audio() {
        let v = json!({"playabilityStatus":{"status":"OK"},"streamingData":{"adaptiveFormats":[{"url":"https://a.googlevideo.com/audio","mimeType":"audio/mp4","bitrate":128000},{"url":"https://a.googlevideo.com/video","mimeType":"video/mp4","bitrate":512000},{"url":"https://a.googlevideo.com/protected","mimeType":"audio/mp4","bitrate":320000,"drmFamilies":["x"]}]}});
        assert_eq!(
            audio_url(&v, Catalog::Music, Quality::High).unwrap().path(),
            "/audio"
        );
    }

    #[test]
    fn parses_web_video_renderer_search_results() {
        let v = json!({"contents":{"twoColumnSearchResultsRenderer":{"primaryContents":{"sectionListRenderer":{"contents":[{"itemSectionRenderer":{"contents":[{"videoRenderer":{"videoId":"IWnFDMZwe4c","title":{"runs":[{"text":"james bandz - swat me maybe"}]},"ownerText":{"runs":[{"text":"james bandz"}]},"lengthText":{"simpleText":"1:05"},"thumbnail":{"thumbnails":[{"url":"https://i.ytimg.com/vi/IWnFDMZwe4c/hq720.jpg"}]}}}]}}]}}}}});
        let tracks = parse(&v, Catalog::YouTube, "");
        assert_eq!(tracks.len(), 1);
        assert_eq!(tracks[0].title, "james bandz - swat me maybe");
        assert_eq!(tracks[0].artist, "james bandz");
        assert_eq!(tracks[0].duration, 65.);
        assert_eq!(
            tracks[0].cover.as_deref(),
            Some("https://i.ytimg.com/vi/IWnFDMZwe4c/hq720.jpg")
        );
    }
}
