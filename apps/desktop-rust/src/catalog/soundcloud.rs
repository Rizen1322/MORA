use super::*;
use std::collections::HashSet;
mod browse;
pub use browse::{Cursor, Page, View, browse};

fn api(client: &Client, token: &str, path: &str) -> RequestBuilder {
    client
        .get(format!("https://api.soundcloud.com/{path}"))
        .header("Authorization", format!("OAuth {token}"))
}
fn id(v: &Value, kind: &str) -> Option<String> {
    let raw = id_string(&v["urn"]).or_else(|| id_string(&v["id"]))?;
    let id = raw
        .strip_prefix(&format!("soundcloud:{kind}:"))
        .unwrap_or(&raw);
    ((1..=20).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit())).then(|| id.to_owned())
}
fn track(v: &Value) -> Option<Track> {
    let id = id(v, "tracks")?;
    let streams = &v["media"]["transcodings"];
    if v["streamable"] == false
        || v["sharing"] == "private"
        || v["access"] == "blocked"
        || v["access"] == "preview"
        || matches!(v["policy"].as_str(), Some("BLOCK" | "SNIP"))
        || (streams.is_array()
            && !rows(streams).iter().any(|f| {
                f["format"]["protocol"]
                    .as_str()
                    .is_some_and(|p| !p.contains("encrypted"))
            }))
    {
        return None;
    }
    let mut t = Catalog::SoundCloud.track(&id, v["title"].as_str()?)?;
    t.soundcloud_artist = self::id(&v["user"], "users");
    t.year = v["release_year"].as_u64().and_then(|n| n.try_into().ok());
    t.duration = (v["duration"].as_f64()? / 1000.) as f32;
    if t.duration <= 0. || t.duration > 10800. {
        return None;
    }
    t.artist = v["publisher_metadata"]["artist"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| v["metadata_artist"].as_str().filter(|s| !s.is_empty()))
        .or_else(|| v["user"]["username"].as_str())
        .unwrap_or_default()
        .into();
    t.genre = v["genre"].as_str().unwrap_or_default().into();
    t.cover = v["artwork_url"]
        .as_str()
        .or_else(|| v["user"]["avatar_url"].as_str())
        .and_then(|u| cover(&u.replace("-large.", "-t500x500."), &["sndcdn.com"]));
    Some(t)
}
fn parse(v: &Value) -> Vec<Track> {
    let mut seen = HashSet::new();
    if v["kind"] == "track" {
        return track(v).into_iter().collect();
    }
    rows(v.get("collection").or_else(|| v.get("tracks")).unwrap_or(v))
        .iter()
        .filter_map(track)
        .filter(|t| seen.insert(t.id.clone()))
        .collect()
}
fn api_redirect(base: &Url, location: &str) -> Result<Url> {
    let url = base.join(location)?;
    ensure!(
        allowed(&url, &["api.soundcloud.com"]) && url.host_str() == Some("api.soundcloud.com"),
        "{}",
        crate::i18n::tr("Неизвестный адрес SoundCloud", "Unknown SoundCloud URL")
    );
    Ok(url)
}
async fn resolve(c: &Client, token: &str, q: &str) -> Result<Value> {
    let mut res = send(api(c, token, "resolve").query(&[("url", q)])).await?;
    for _ in 0..3 {
        if !res.status().is_redirection() {
            return read_json(res).await;
        }
        let location = res
            .headers()
            .get(reqwest::header::LOCATION)
            .context(crate::i18n::tr(
                "Нет адреса SoundCloud",
                "Missing SoundCloud URL",
            ))?
            .to_str()?;
        let url = api_redirect(res.url(), location)?;
        res = send(c.get(url).header("Authorization", format!("OAuth {token}"))).await?;
    }
    bail!(
        "{}",
        crate::i18n::tr(
            "Слишком много перенаправлений SoundCloud",
            "Too many SoundCloud redirects"
        )
    )
}
pub async fn search(c: &Client, accounts: &Accounts, q: &str) -> Result<Vec<Track>> {
    let Some(token) = &accounts.soundcloud else {
        return public::search(Catalog::SoundCloud, q).await;
    };
    Ok(browse::fetch_page(c, token, View::Query(q.into()))
        .await?
        .tracks)
}
pub async fn related(c: &Client, accounts: &Accounts, id: &str) -> Result<Vec<Track>> {
    let token = accounts.soundcloud.as_deref().context(crate::i18n::tr(
        "Для рекомендаций нужен вход SoundCloud",
        "Sign in to SoundCloud for recommendations",
    ))?;
    Ok(parse(
        &fetch(
            api(c, token, &format!("tracks/soundcloud:tracks:{id}/related"))
                .query(&[("access", "playable")]),
        )
        .await?,
    )
    .into_iter()
    .filter(|t| t.duration >= 30.)
    .collect())
}
fn stream_urls(v: &Value, quality: Quality) -> Vec<(Url, bool)> {
    let streams = [
        ("hls_aac_96_url", 96),
        ("hls_mp3_128_url", 128),
        ("progressive_mp3_128_url", 128),
        ("http_mp3_128_url", 128),
        ("hls_aac_160_url", 160),
        ("http_aac_160_url", 160),
    ]
    .into_iter()
    .filter_map(|(key, rate)| {
        let url = Url::parse(v[key].as_str()?).ok()?;
        allowed(&url, Catalog::SoundCloud.hosts()).then_some((url, key.starts_with("hls_"), rate))
    })
    .collect::<Vec<_>>();
    ranked(streams, quality)
}

fn ranked(mut streams: Vec<(Url, bool, u64)>, quality: Quality) -> Vec<(Url, bool)> {
    streams.sort_by_key(|(_, hls, rate)| std::cmp::Reverse((quality.rank(rate * 1000), !hls)));
    let mut seen = HashSet::new();
    streams
        .into_iter()
        .filter(|(url, _, _)| seen.insert(url.clone()))
        .map(|(url, hls, _)| (url, hls))
        .collect()
}

fn public_stream_urls(formats: &Value, quality: Quality) -> Vec<(Url, bool)> {
    let streams = rows(formats)
        .iter()
        .filter_map(|f| {
            let id = f["format_id"].as_str()?;
            if id.contains("preview") || f["has_drm"] == true {
                return None;
            }
            let hls = match f["protocol"].as_str()? {
                "m3u8_native" if id.starts_with("hls_") => true,
                "http" | "https" if id.starts_with("http_") => false,
                _ => return None,
            };
            let url = Url::parse(f["url"].as_str()?).ok()?;
            if !allowed(&url, Catalog::SoundCloud.hosts()) || url.path().contains("/preview/") {
                return None;
            }
            let rate = f["abr"].as_f64().unwrap_or(0.) as u64;
            Some((url, hls, rate))
        })
        .collect::<Vec<_>>();
    ranked(streams, quality)
}

pub async fn audio(
    c: Client,
    accounts: &Accounts,
    id: &str,
    quality: Quality,
    stop: Arc<AtomicBool>,
) -> Result<Media> {
    let kind = Catalog::SoundCloud;
    let open = |url, playlist| open_stream(&c, accounts, url, playlist, quality, stop.clone());
    if accounts.soundcloud.is_none()
        && let Some(entry) = public::cached(kind, id, quality)
        && let Ok(Ok(stream)) =
            tokio::time::timeout(Duration::from_secs(4), open(entry.url.clone(), entry.hls)).await
    {
        public::remember(kind, id, quality, entry);
        return Ok(stream);
    }
    let urls = if let Some(token) = &accounts.soundcloud {
        let streams = tokio::time::timeout(
            Duration::from_secs(10),
            fetch(api(
                &c,
                token,
                &format!("tracks/soundcloud:tracks:{id}/streams"),
            )),
        )
        .await
        .context(crate::i18n::tr(
            "SoundCloud не ответил вовремя",
            "SoundCloud timed out",
        ))??;
        stream_urls(&streams, quality)
    } else {
        public_stream_urls(&public::soundcloud_formats(id).await?, quality)
    };
    let attempt = async |(url, playlist): (Url, bool)| {
        let stream = tokio::time::timeout(Duration::from_secs(8), open(url.clone(), playlist))
            .await
            .context(crate::i18n::tr("SoundCloud не ответил вовремя", "SoundCloud timed out"))??;
        if accounts.soundcloud.is_none() {
            public::remember(
                kind,
                id,
                quality,
                public::StreamEntry {
                    url,
                    ua: None,
                    at: std::time::Instant::now(),
                    hls: playlist,
                },
            );
        }
        Ok(stream)
    };
    let mut urls = urls.into_iter();
    let first = urls.next().context(crate::i18n::tr(
        "SoundCloud не вернул доступный полный поток",
        "SoundCloud returned no accessible full stream",
    ))?;
    let Some(second) = urls.next() else {
        return attempt(first).await;
    };
    let mut result = fallback(attempt(first), attempt(second)).await;
    for next in urls {
        if result.is_ok() {
            break;
        }
        result = attempt(next).await;
    }
    result
}

async fn open_stream(
    c: &Client,
    accounts: &Accounts,
    url: Url,
    playlist: bool,
    quality: Quality,
    stop: Arc<AtomicBool>,
) -> Result<Media> {
    let res = if url.host_str() == Some("api.soundcloud.com")
        && let Some(token) = &accounts.soundcloud
    {
        let res = send(
            c.get(url.clone())
                .header("Authorization", format!("OAuth {token}")),
        )
        .await?;
        if res.status().is_redirection() {
            let location =
                res.headers()
                    .get(reqwest::header::LOCATION)
                    .context(crate::i18n::tr(
                        "Нет адреса потока SoundCloud",
                        "Missing SoundCloud stream URL",
                    ))?;
            media(c, Catalog::SoundCloud, url.join(location.to_str()?)?).await?
        } else {
            res
        }
    } else {
        media(c, Catalog::SoundCloud, url).await?
    };
    let content_type = res
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let stream = if playlist
        || res.url().path().ends_with(".m3u8")
        || content_type.to_ascii_lowercase().contains("mpegurl")
    {
        hls::open(c.clone(), res, quality, stop).await?
    } else {
        Media::new(res, stop)?
    };
    stream.prime().await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn public_and_account_streams_accept_both_aac_rates_without_previews() {
        let base = "https://playback.media-streaming.soundcloud.cloud/track";
        let low = format!("{base}/aac_96k/playlist.m3u8");
        let high = format!("{base}/aac_160k/playlist.m3u8");
        let api = json!({"hls_aac_96_url":low,"hls_aac_160_url":high});
        let formats = json!([
            {"format_id":"hls_aac_96k","protocol":"m3u8_native","abr":96,"url":low},
            {"format_id":"hls_aac_160k","protocol":"m3u8_native","abr":160,"url":high},
            {"format_id":"hls_aac_preview","protocol":"m3u8_native","abr":320,"url":high},
            {"format_id":"hls-aes_aac","protocol":"m3u8_native","url":high},
            {"format_id":"hls_aac","protocol":"m3u8_native","has_drm":true,"url":high},
            {"format_id":"http_mp3","protocol":"http","url":"https://other.invalid/file"}
        ]);
        for (quality, first) in [(Quality::Economy, low), (Quality::High, high)] {
            let urls = public_stream_urls(&formats, quality);
            assert_eq!(urls.len(), 2);
            assert_eq!(urls, stream_urls(&api, quality));
            assert_eq!(urls[0], (Url::parse(&first).unwrap(), true));
        }
    }

    #[test]
    fn resolves_only_api_redirects_and_prefers_full_progressive_streams() {
        let api = Url::parse("https://api.soundcloud.com/resolve").unwrap();
        assert!(api_redirect(&api, "/tracks/12").is_ok());
        for path in [
            "https://cdn.soundcloud.com/a",
            "//x.api.soundcloud.com/",
            "http://api.soundcloud.com/x",
        ] {
            assert!(api_redirect(&api, path).is_err());
        }
        let mut v = json!({"preview_mp3_128_url":"https://a.sndcdn.com/preview","hls_mp3_128_url":"https://a.sndcdn.com/main"});
        assert!(stream_urls(&v, Quality::High)[0].1);
        v["http_mp3_128_url"] = json!("https://a.sndcdn.com/full");
        v["progressive_mp3_128_url"] = v["http_mp3_128_url"].clone();
        let streams = stream_urls(&v, Quality::High);
        assert_eq!(streams.len(), 2);
        assert!(!streams[0].1);
        assert!(streams[1].1);
        v["http_aac_160_url"] = json!("https://a.sndcdn.com/best");
        v["hls_aac_96_url"] = json!("https://a.sndcdn.com/budget");
        assert_eq!(stream_urls(&v, Quality::High)[0].0.path(), "/best");
        assert_eq!(stream_urls(&v, Quality::Lossless)[0].0.path(), "/best");
        assert_eq!(stream_urls(&v, Quality::Economy)[0].0.path(), "/budget");
        assert!(
            stream_urls(
                &json!({"preview_mp3_128_url":"https://a.sndcdn.com/preview"}),
                Quality::High
            )
            .is_empty()
        );
    }
    #[test]
    fn filter_blocked_previews_and_duplicates() {
        let one = json!({"id":"soundcloud:tracks:99","duration":120000,"title":"Title","user":{"username":"User"},"artwork_url":"https://i1.sndcdn.com/test-large.jpg"});
        let mut v = json!({"collection":[one,one,one,one,one]});
        v["collection"][2]["id"] = json!(100);
        v["collection"][2]["policy"] = json!("SNIP");
        v["collection"][3]["id"] = json!(101);
        v["collection"][3]["access"] = json!("blocked");
        v["collection"][4]["id"] = json!(102);
        v["collection"][4]["media"] =
            json!({"transcodings":[{"format":{"protocol":"encrypted-hls"}}]});
        let tracks = parse(&v);
        assert_eq!(tracks.len(), 1);
        assert_eq!(tracks[0].artist, "User");
        assert_eq!(
            tracks[0].cover.as_deref(),
            Some("https://i1.sndcdn.com/test-t500x500.jpg")
        );
    }
}
