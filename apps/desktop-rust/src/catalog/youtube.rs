//! The same WEB_REMIX song/video shelves and radio queue used by MORA web.
use super::*;
use serde_json::json;
use std::collections::HashSet;
pub mod browse;
pub mod home;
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
            Some("MUSIC_PAGE_TYPE_ARTIST"|"MUSIC_PAGE_TYPE_USER_CHANNEL")=>{
                artists.push(name);
                if let Some(browse_id) = run.pointer("/navigationEndpoint/browseEndpoint/browseId").and_then(Value::as_str) {
                    t.artist_links.push((name.to_owned(), browse_id.to_owned()));
                }
            }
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

// Keep the proxy and HTTPS validation on the alternate connection. Some
// networks accept the metadata request but reset HTTP/2 on the media host.
fn alternate_client() -> Result<Client> {
    static CLIENT: std::sync::OnceLock<Client> = std::sync::OnceLock::new();
    if let Some(client) = CLIENT.get() {
        return Ok(client.clone());
    }
    let builder = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .https_only(true)
        .http1_only()
        .connect_timeout(Duration::from_secs(4))
        .read_timeout(Duration::from_secs(30))
        .user_agent(concat!("MORA/", env!("CARGO_PKG_VERSION")));
    #[cfg(windows)]
    let builder = rustls_native_certs::load_native_certs().certs.into_iter()
        .filter_map(|cert| reqwest::Certificate::from_der(cert.as_ref()).ok())
        .fold(builder, reqwest::ClientBuilder::add_root_certificate);
    let client = builder.build()?;
    let _ = CLIENT.set(client.clone());
    Ok(client)
}

fn http3_client() -> Result<Client> {
    static CLIENT: std::sync::OnceLock<Client> = std::sync::OnceLock::new();
    if let Some(client) = CLIENT.get() {
        return Ok(client.clone());
    }
    let client = Client::builder()
        .http3_prior_knowledge()
        .redirect(reqwest::redirect::Policy::none())
        .https_only(true)
        .connect_timeout(Duration::from_secs(4))
        .read_timeout(Duration::from_secs(30))
        .user_agent(concat!("MORA/", env!("CARGO_PKG_VERSION")))
        .build()?;
    let _ = CLIENT.set(client.clone());
    Ok(client)
}

fn alternate_cdn_url(url: &Url, kind: Catalog) -> Option<Url> {
    let mn = url.query_pairs().find(|(k, _)| k == "mn")?.1;
    let mut nodes = mn.split(',').filter(|s| !s.is_empty());
    let primary = nodes.next()?;
    let secondary = nodes.next()?;
    let host = url.host_str()?;
    if primary == secondary || !host.contains(primary) {
        return None;
    }
    let alt_host = host.replacen(primary, secondary, 1);
    let mut alt = url.clone();
    alt.set_host(Some(&alt_host)).ok()?;
    allowed(&alt, kind.hosts()).then_some(alt)
}

async fn open(
    client: &Client,
    kind: Catalog,
    url: &Url,
    ua: Option<&str>,
    stop: &Arc<AtomicBool>,
) -> Result<(Url, Media)> {
    static PREFER_HTTP3: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    let attempt = async |c: &Client, target: &Url, http3: bool| {
        let response = super::media_with_options(c, kind, target.clone(), ua, http3).await?;
        Media::new(response, stop.clone())?.prime().await
    };
    let try_tcp = async |target: &Url| {
        match tokio::time::timeout(Duration::from_millis(2500), attempt(client, target, false))
            .await
        {
            Ok(Ok(stream)) => Ok(stream),
            Ok(Err(err)) if !retry_transport(&err) => Err(err),
            _ => tokio::time::timeout(
                Duration::from_secs(4),
                attempt(&alternate_client()?, target, false),
            )
            .await
            .context(crate::i18n::tr(
                "YouTube · сервер аудио не ответил вовремя (googlevideo.com)",
                "YouTube · audio server timed out (googlevideo.com)",
            ))?,
        }
    };
    let try_h3 = async |target: &Url| {
        tokio::time::timeout(
            Duration::from_secs(5),
            attempt(&http3_client()?, target, true),
        )
        .await
        .context(crate::i18n::tr(
            "YouTube · сервер аудио не ответил по HTTP/3 (googlevideo.com)",
            "YouTube · audio server timed out over HTTP/3 (googlevideo.com)",
        ))?
    };
    let race = async |target: &Url| -> Result<Media> {
        let prefer_h3 = PREFER_HTTP3.load(std::sync::atomic::Ordering::Relaxed);
        let h3_fut = try_h3(target);
        let tcp_fut = try_tcp(target);
        tokio::pin!(h3_fut);
        tokio::pin!(tcp_fut);
        let _ = prefer_h3;
        tokio::select! {
            res = &mut h3_fut => {
                match res {
                    Ok(stream) => {
                        PREFER_HTTP3.store(true, std::sync::atomic::Ordering::Relaxed);
                        Ok(stream)
                    }
                    Err(err) if !retry_transport(&err) => Err(err),
                    Err(_) => tcp_fut.await,
                }
            }
            res = &mut tcp_fut => {
                match res {
                    Ok(stream) => {
                        PREFER_HTTP3.store(false, std::sync::atomic::Ordering::Relaxed);
                        Ok(stream)
                    }
                    Err(err) if !retry_transport(&err) => Err(err),
                    Err(_) => {
                        let h3_res = h3_fut.await;
                        if h3_res.is_ok() {
                            PREFER_HTTP3.store(true, std::sync::atomic::Ordering::Relaxed);
                        }
                        h3_res
                    }
                }
            }
        }
    };
    let err = match race(url).await {
        Ok(stream) => return Ok((url.clone(), stream)),
        Err(err) => err,
    };
    if retry_transport(&err)
        && let Some(alt) = alternate_cdn_url(url, kind)
        && let Ok(stream) = race(&alt).await
    {
        return Ok((alt, stream));
    }
    Err(err).map_err(|err| {
        let Some(e) = err.downcast_ref::<reqwest::Error>() else { return err };
        let reason = if let Some(status) = e.status() {
            format!("HTTP {}", status.as_u16())
        } else if e.is_timeout() {
            crate::i18n::tr("Время ожидания истекло", "Request timed out").into()
        } else if e.is_connect() {
            crate::i18n::tr("Не удалось подключиться к серверу аудио", "Could not connect to audio server").into()
        } else {
            crate::i18n::tr("Соединение с сервером аудио прервано", "Audio server connection interrupted").into()
        };
        err.context(format!("{} · {reason} (googlevideo.com)", kind.name()))
    })
}

fn retry_transport(err: &anyhow::Error) -> bool {
    err.downcast_ref::<reqwest::Error>().is_some_and(|e| {
        e.status().map_or(!e.is_builder(), |status| status.is_server_error())
    })
}

pub async fn audio(
    c: Client,
    kind: Catalog,
    id: &str,
    quality: Quality,
    stop: Arc<AtomicBool>,
) -> Result<Media> {
    use std::time::Instant;
    if let Some(entry) = public::cached(kind, id, quality)
        && let Ok(Ok((working, stream))) =
            tokio::time::timeout(Duration::from_secs(4), open(&c, kind, &entry.0, entry.1.as_deref(), &stop)).await
    {
        public::remember(kind, id, quality, (working, entry.1, Instant::now()));
        return Ok(stream);
    }

    let ios = (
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
    );
    // Bound the entire attempt (metadata, redirects and first bytes) so a
    // stalled CDN cannot exhaust the time available to the yt-dlp fallback.
    let try_ios = async {
        let attempt = async {
            let v = player_direct(&c, id, ios.0, ios.1).await.ok()?;
            let url = audio_url(&v, kind, quality)?;
            let (working, stream) = open(&c, kind, &url, Some(ios.1), &stop).await.ok()?;
            public::remember(
                kind,
                id,
                quality,
                (working, Some(ios.1.to_owned()), Instant::now()),
            );
            Some(stream)
        };
        tokio::time::timeout(Duration::from_secs(5), attempt)
            .await
            .ok()
            .flatten()
            .ok_or_else(|| anyhow::anyhow!("IOS stream unavailable"))
    };
    let ytdlp_direct = async {
        let (url, ua) = public::youtube_stream(kind, id, quality).await?;
        let (working, stream) = open(&c, kind, &url, ua.as_deref(), &stop).await?;
        public::remember(kind, id, quality, (working, ua, Instant::now()));
        Ok(stream)
    };
    fallback(try_ios, ytdlp_direct).await
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_temporary_cdn_errors_get_a_second_connection() {
        for (code, retry) in [(401, false), (403, false), (404, false), (429, false), (503, true)] {
            let response: Response = hyper::Response::builder()
                .status(code)
                .body(Vec::new())
                .unwrap()
                .into();
            let error = response.error_for_status().unwrap_err().without_url();
            assert_eq!(retry_transport(&error.into()), retry);
        }
        assert!(!retry_transport(&anyhow::anyhow!("invalid media")));
    }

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

    #[test]
    fn rewrites_secondary_googlevideo_cdn_node_from_mn() {
        let u = Url::parse("https://rr1---sn-a.googlevideo.com/videoplayback?mn=sn-a%2Csn-b&itag=251")
            .unwrap();
        let alt = alternate_cdn_url(&u, Catalog::Music).unwrap();
        assert_eq!(alt.host_str(), Some("rr1---sn-b.googlevideo.com"));
        let single = Url::parse("https://rr1---sn-a.googlevideo.com/videoplayback?mn=sn-a").unwrap();
        assert!(alternate_cdn_url(&single, Catalog::Music).is_none());
    }
}
