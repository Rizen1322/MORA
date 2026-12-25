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
    rows(v.get("collection").unwrap_or(v))
        .iter()
        .filter_map(track)
        .filter(|t| seen.insert(t.id.clone()))
        .collect()
}
pub async fn search(c: &Client, accounts: &Accounts, q: &str) -> Result<Vec<Track>> {
    let Some(token) = &accounts.soundcloud else {
        return public::search(Catalog::SoundCloud, q).await;
    };
    let request = if Url::parse(q)
        .ok()
        .is_some_and(|u| allowed(&u, &["soundcloud.com"]))
    {
        api(c, token, "resolve").query(&[("url", q)])
    } else {
        api(c, token, "tracks").query(&[("q", q), ("limit", "30"), ("access", "playable")])
    };
    Ok(parse(&fetch(request).await?))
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
pub async fn stream(c: &Client, accounts: &Accounts, id: &str) -> Result<Url> {
    if let Some(token) = &accounts.soundcloud {
        let v = fetch(api(c, token, &format!("tracks/{id}/streams"))).await?;
        for key in [
            "http_mp3_128_url",
            "progressive_mp3_128_url",
            "http_aac_160_url",
        ] {
            if let Some(url) = v[key].as_str() {
                return Ok(Url::parse(url)?);
            }
        }
        let res = send(api(c, token, &format!("tracks/{id}/stream"))).await?;
        if let Some(url) = res.headers().get(reqwest::header::LOCATION) {
            return Ok(Url::parse(url.to_str()?)?);
        }
        bail!("SoundCloud не вернул прямой поток");
    }
    public::stream(Catalog::SoundCloud, id).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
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
