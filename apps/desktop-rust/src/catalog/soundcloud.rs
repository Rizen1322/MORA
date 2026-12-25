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
        "Неизвестный адрес SoundCloud"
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
            .context("Нет адреса SoundCloud")?
            .to_str()?;
        let url = api_redirect(res.url(), location)?;
        res = send(c.get(url).header("Authorization", format!("OAuth {token}"))).await?;
    }
    bail!("Слишком много перенаправлений SoundCloud")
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
    let token = accounts
        .soundcloud
        .as_deref()
        .context("Для рекомендаций нужен вход SoundCloud")?;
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
fn stream_url(v: &Value, quality: Quality) -> Option<(Url, bool)> {
    [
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
    .max_by_key(|(_, hls, rate)| (quality.rank(rate * 1000), !hls))
    .map(|(url, hls, _)| (url, hls))
}
pub async fn audio(
    c: Client,
    accounts: &Accounts,
    id: &str,
    quality: Quality,
    stop: Arc<AtomicBool>,
) -> Result<Media> {
    let (url, playlist) = if let Some(token) = &accounts.soundcloud {
        let streams = fetch(api(
            &c,
            token,
            &format!("tracks/soundcloud:tracks:{id}/streams"),
        ))
        .await?;
        stream_url(&streams, quality).context("SoundCloud не вернул доступный полный поток")?
    } else {
        (
            public::stream(Catalog::SoundCloud, id, quality).await?,
            false,
        )
    };
    let res = if url.host_str() == Some("api.soundcloud.com")
        && let Some(token) = &accounts.soundcloud
    {
        let res = send(
            c.get(url.clone())
                .header("Authorization", format!("OAuth {token}"))
                .timeout(Duration::from_secs(120)),
        )
        .await?;
        if res.status().is_redirection() {
            let location = res
                .headers()
                .get(reqwest::header::LOCATION)
                .context("Нет адреса потока SoundCloud")?;
            media(&c, Catalog::SoundCloud, url.join(location.to_str()?)?).await?
        } else {
            res
        }
    } else {
        media(&c, Catalog::SoundCloud, url).await?
    };
    let content_type = res
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    if playlist
        || res.url().path().ends_with(".m3u8")
        || content_type.to_ascii_lowercase().contains("mpegurl")
    {
        hls::open(c, res, quality, stop).await
    } else {
        Media::new(res, stop)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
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
        assert!(stream_url(&v, Quality::High).unwrap().1);
        v["http_mp3_128_url"] = json!("https://a.sndcdn.com/full");
        assert!(!stream_url(&v, Quality::High).unwrap().1);
        v["http_aac_160_url"] = json!("https://a.sndcdn.com/best");
        v["hls_aac_96_url"] = json!("https://a.sndcdn.com/budget");
        assert_eq!(stream_url(&v, Quality::High).unwrap().0.path(), "/best");
        assert_eq!(stream_url(&v, Quality::Lossless).unwrap().0.path(), "/best");
        assert_eq!(
            stream_url(&v, Quality::Economy).unwrap().0.path(),
            "/budget"
        );
        assert!(
            stream_url(
                &json!({"preview_mp3_128_url":"https://a.sndcdn.com/preview"}),
                Quality::High
            )
            .is_none()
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
