use super::*;
use std::collections::HashSet;

fn api(client: &Client, token: &str, path: &str) -> RequestBuilder {
    client
        .get(format!("https://api.soundcloud.com/{path}"))
        .header("Authorization", format!("OAuth {token}"))
}
fn track(v: &Value) -> Option<Track> {
    let id = id_string(&v["id"]).or_else(|| id_string(&v["urn"]))?;
    let id = id.trim_start_matches("soundcloud:tracks:");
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
    let mut t = Catalog::SoundCloud.track(id, v["title"].as_str()?)?;
    t.year = v["release_year"].as_u64().and_then(|n| n.try_into().ok());
    t.duration = (v["duration"].as_f64()? / 1000.) as f32;
    if !(30.0..=10800.).contains(&t.duration) {
        return None;
    }
    t.artist = v["publisher_metadata"]["artist"]
        .as_str()
        .filter(|s| !s.is_empty())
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
    let items = if Url::parse(q)
        .ok()
        .is_some_and(|u| allowed(&u, &["soundcloud.com"]))
    {
        resolve(c, token, q).await?
    } else {
        fetch(api(c, token, "tracks").query(&[("q", q), ("limit", "30"), ("access", "playable")]))
            .await?
    };
    Ok(parse(&items))
}
pub async fn related(c: &Client, accounts: &Accounts, id: &str) -> Result<Vec<Track>> {
    let token = accounts
        .soundcloud
        .as_deref()
        .context("Для рекомендаций нужен вход SoundCloud")?;
    Ok(parse(
        &fetch(api(c, token, &format!("tracks/{id}/related"))).await?,
    ))
}
fn stream_url(v: &Value) -> Option<(Url, bool)> {
    [
        "http_mp3_128_url",
        "progressive_mp3_128_url",
        "http_aac_160_url",
        "hls_mp3_128_url",
        "hls_aac_160_url",
        "hls_aac_96_url",
    ]
    .into_iter()
    .find_map(|key| {
        let url = Url::parse(v[key].as_str()?).ok()?;
        allowed(&url, Catalog::SoundCloud.hosts()).then_some((url, key.starts_with("hls_")))
    })
}
pub async fn audio(
    c: Client,
    accounts: &Accounts,
    id: &str,
    stop: Arc<AtomicBool>,
) -> Result<Media> {
    let (url, playlist) = if let Some(token) = &accounts.soundcloud {
        let streams = fetch(api(&c, token, &format!("tracks/{id}/streams"))).await?;
        if let Some(item) = stream_url(&streams) {
            item
        } else {
            let res = send(api(&c, token, &format!("tracks/{id}/stream"))).await?;
            let url = res
                .headers()
                .get(reqwest::header::LOCATION)
                .context("SoundCloud не вернул открытый поток")?;
            (Url::parse(url.to_str()?)?, false)
        }
    } else {
        (public::stream(Catalog::SoundCloud, id).await?, false)
    };
    let res = media(&c, Catalog::SoundCloud, url).await?;
    let content_type = res
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    if playlist
        || res.url().path().ends_with(".m3u8")
        || content_type.to_ascii_lowercase().contains("mpegurl")
    {
        hls::open(c, res, stop).await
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
        assert!(stream_url(&v).unwrap().1);
        v["http_mp3_128_url"] = json!("https://a.sndcdn.com/full");
        assert!(!stream_url(&v).unwrap().1);
        assert!(
            stream_url(&json!({"preview_mp3_128_url":"https://a.sndcdn.com/preview"})).is_none()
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
