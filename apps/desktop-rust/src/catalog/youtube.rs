//! The same WEB_REMIX song/video shelves and radio queue used by MORA web.
use super::*;
use serde_json::json;
use std::collections::HashSet;
mod playlist;
pub(crate) mod artist;
pub(crate) mod discovery;
mod ranges;
pub(super) use ranges::Ranges;
use ranges::Transport;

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
                if kind == Catalog::Music
                    && let Some(id) = run["navigationEndpoint"]["browseEndpoint"]["browseId"].as_str()
                    && artist::channel(id)
                {
                    t.artist_links.push((name.into(), id.into()));
                }
            },
            Some("MUSIC_PAGE_TYPE_ALBUM")=>t.album=name.into(),
            _=>{}
        }
    }
    if t.artist_links.len() != artists.len() {
        t.artist_links.clear();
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
    // Use the same hybrid TLS 1.3 provider as mora-network, scoped to this
    // connection. Keep normal certificate and hostname verification.
    let roots = rustls::RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    #[cfg(windows)]
    let roots = {
        let mut roots = roots;
        roots.add_parsable_certificates(rustls_native_certs::load_native_certs().certs);
        roots
    };
    let mut tls = rustls::ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()?
    .with_root_certificates(roots)
    .with_no_client_auth();
    tls.alpn_protocols = vec![b"http/1.1".to_vec()];
    let client = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .https_only(true)
        .http1_only()
        .use_preconfigured_tls(tls)
        .connect_timeout(Duration::from_secs(4))
        .read_timeout(Duration::from_secs(30))
        .user_agent(concat!("MORA/", env!("CARGO_PKG_VERSION")))
        .build()?;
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
    let host = url.host_str()?.strip_suffix(".googlevideo.com")?;
    let (prefix, current) = host.split_once("---")?;
    if !mn.split(',').any(|node| node == current) {
        return None;
    }
    // A cached URL can already be on the secondary node.
    let other = mn.split(',').find(|node| {
        *node != current
            && node.starts_with("sn-")
            && node.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    })?;
    let mut alt = url.clone();
    alt.set_host(Some(&format!("{prefix}---{other}.googlevideo.com")))
        .ok()?;
    allowed(&alt, kind.hosts()).then_some(alt)
}

fn trace(message: std::fmt::Arguments<'_>) {
    if std::env::var_os("MORA_AUDIO_TRACE").is_some() {
        eprintln!("YouTube audio {message}");
    }
}

// Never log the full error. Signed URLs may include the client's IP and tokens.
fn failure(err: &anyhow::Error) -> String {
    if err.is::<tokio::time::error::Elapsed>() {
        return "timeout".into();
    }
    if let Some(io) = err.chain().find_map(|e| e.downcast_ref::<std::io::Error>()) {
        return match io.raw_os_error() {
            Some(code) => format!("{:?} os={code}", io.kind()),
            None => format!("{:?}", io.kind()),
        };
    }
    if let Some(e) = err.downcast_ref::<reqwest::Error>() {
        if let Some(status) = e.status() {
            return status.to_string();
        }
        if e.is_timeout() {
            return "timeout".into();
        }
        if e.is_connect() {
            return "connect error".into();
        }
        return "request error".into();
    }
    "unavailable".into()
}

// Do not launch a second request for a fast response or a definitive HTTP
// denial. Once both are running, a failed connection cannot cancel a good one.
async fn race<T>(
    delay: Duration,
    primary: impl Future<Output = Result<T>>,
    backup: impl Future<Output = Result<T>>,
) -> Result<T> {
    tokio::pin!(primary);
    match tokio::time::timeout(delay, &mut primary).await {
        Ok(Err(err)) if retry_transport(&err) => return backup.await.or(Err(err)),
        Ok(result) => return result,
        Err(_) => {}
    }
    tokio::pin!(backup);
    tokio::select! {
        result = &mut primary => match result {
            Ok(value) => Ok(value),
            Err(err) => backup.await.or(Err(err)),
        },
        result = &mut backup => match result {
            Ok(value) => Ok(value),
            Err(_) => primary.await,
        },
    }
}

async fn open(
    client: &Client,
    kind: Catalog,
    url: &Url,
    ua: Option<&str>,
    stop: &Arc<AtomicBool>,
) -> Result<(Url, Media)> {
    let attempt = async |target: &Url, transport: Transport| {
        let start = std::time::Instant::now();
        let route = match transport {
            Transport::Tcp(_) => "tcp",
            Transport::Http1 => "http1-hybrid",
            Transport::Http3 => "quic",
        };
        // A resolver can race several requests per host. Keep their HTTP
        // state off the playback worker's stack.
        let result = tokio::time::timeout(
            Duration::from_secs(3),
            Box::pin(Ranges::open(transport, kind, target, ua, stop.clone())),
        )
        .await
        .unwrap_or_else(|e| Err(e.into()));
        let status = result.as_ref().map_or_else(failure, |_| "ready".into());
        trace(format_args!(
            "{route} alternate={} {}ms {status}",
            target != url,
            start.elapsed().as_millis()
        ));
        result
    };
    let connect = async |target: &Url| -> Result<(Url, Media)> {
        let tcp = race(
            Duration::from_millis(350),
            attempt(target, Transport::Tcp(client.clone())),
            attempt(target, Transport::Http1),
        );
        let h3 = attempt(target, Transport::Http3);
        let stream = race(Duration::from_millis(100), tcp, h3).await?;
        Ok((target.clone(), stream))
    };
    let result = if let Some(alt) = alternate_cdn_url(url, kind) {
        race(Duration::from_millis(650), connect(url), connect(&alt)).await
    } else {
        connect(url).await
    };
    result.map_err(|err| {
        if err.is::<tokio::time::error::Elapsed>() {
            return err.context(crate::i18n::tr(
                "YouTube · сервер аудио не ответил вовремя (googlevideo.com)",
                "YouTube · audio server timed out (googlevideo.com)",
            ));
        }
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
    err.is::<tokio::time::error::Elapsed>()
        || err
            .downcast_ref::<std::io::Error>()
            .is_some_and(|e| e.kind() == std::io::ErrorKind::UnexpectedEof)
        || err.downcast_ref::<reqwest::Error>().is_some_and(|e| {
            e.status()
                .map_or(!e.is_builder(), |status| status.is_server_error())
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
    let start = Instant::now();
    let play = async |source: &str, url: Url, ua: Option<String>, at: Instant| -> Result<Media> {
        trace(format_args!(
            "source={source} resolved in {}ms",
            start.elapsed().as_millis()
        ));
        let (working, stream) = Box::pin(open(&c, kind, &url, ua.as_deref(), &stop)).await?;
        trace(format_args!(
            "source={source} primed in {}ms",
            start.elapsed().as_millis()
        ));
        public::remember(
            kind,
            id,
            quality,
            public::StreamEntry {
                url: working,
                ua,
                at,
                hls: false,
            },
        );
        Ok(stream)
    };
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
    let try_ios = async {
        let v = player_direct(&c, id, ios.0, ios.1).await?;
        let url = audio_url(&v, kind, quality).context(crate::i18n::tr(
            "YouTube не вернул прямой аудиопоток",
            "YouTube did not return a direct audio stream",
        ))?;
        play("ios", url, Some(ios.1.to_owned()), Instant::now()).await
    };
    let ytdlp_direct = async {
        let (url, ua) = public::youtube_stream(kind, id, quality).await?;
        play("yt-dlp", url, ua, Instant::now()).await
    };
    // A cached CDN may have gone away after a network change. Give it a head
    // start, but don't add its entire timeout to that of a fresh resolution.
    let fresh = fallback(try_ios, ytdlp_direct);
    let resolve = async {
        if let Some(entry) = public::cached(kind, id, quality) {
            fallback(play("cache", entry.url, entry.ua, entry.at), fresh).await
        } else {
            fresh.await
        }
    };
    tokio::time::timeout(Duration::from_secs(9), resolve)
        .await
        .context(crate::i18n::tr(
            "YouTube · не удалось вовремя получить аудио",
            "YouTube · timed out waiting for audio",
        ))?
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
        assert_eq!(alternate_cdn_url(&alt, Catalog::Music), Some(u));
        let single = Url::parse("https://rr1---sn-a.googlevideo.com/videoplayback?mn=sn-a").unwrap();
        assert!(alternate_cdn_url(&single, Catalog::Music).is_none());
    }
}

#[cfg(test)]
mod stream_tests;
