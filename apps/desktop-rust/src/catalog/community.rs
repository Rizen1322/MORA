//! Public catalogs from the original provider registry.
use super::*;

fn jamendo(client: &Client, accounts: &Accounts) -> Result<RequestBuilder> {
    let key = accounts
        .jamendo
        .as_deref()
        .context("Укажите Client ID Jamendo")?;
    Ok(client.get("https://api.jamendo.com/v3.0/tracks/").query(&[
        ("client_id", key),
        ("format", "json"),
        ("audioformat", "mp32"),
    ]))
}

fn audius(client: &Client, accounts: &Accounts, route: &str) -> RequestBuilder {
    let request = client
        .get(format!("https://api.audius.co/v1/tracks/{route}"))
        .query(&[("app_name", "MORA")]);
    if let Some(key) = &accounts.audius {
        request.header("x-api-key", key)
    } else {
        request
    }
}

fn tracks(kind: Catalog, body: &Value) -> Result<&[Value]> {
    if kind == Catalog::Jamendo {
        ensure!(
            body["headers"]["status"] == "success",
            "Jamendo отклонил запрос. Проверьте Client ID"
        );
        Ok(rows(&body["results"]))
    } else {
        Ok(rows(&body["data"]))
    }
}

fn track(kind: Catalog, v: &Value) -> Option<Track> {
    let id = id_string(&v["id"])?;
    let mut t = if kind == Catalog::Jamendo {
        cover(v["audio"].as_str()?, kind.hosts())?;
        let mut t = kind.track(&id, v["name"].as_str()?)?;
        t.artist = v["artist_name"].as_str().unwrap_or_default().into();
        t.album = v["album_name"].as_str().unwrap_or_default().into();
        t.cover = v["image"].as_str().and_then(|s| cover(s, kind.hosts()));
        t
    } else {
        if v["is_streamable"] == false || v["is_stream_gated"] == true || v["is_delete"] == true {
            return None;
        }
        let mut t = kind.track(&id, v["title"].as_str()?)?;
        t.artist = v["user"]["name"]
            .as_str()
            .or_else(|| v["user"]["handle"].as_str())
            .unwrap_or_default()
            .into();
        t.cover = v["artwork"]["480x480"]
            .as_str()
            .and_then(|s| cover(s, kind.hosts()));
        t
    };
    t.genre = v["genre"].as_str().unwrap_or_default().into();
    t.duration = v["duration"].as_f64().unwrap_or_default() as f32;
    Some(t)
}

pub(super) async fn search(
    client: &Client,
    kind: Catalog,
    accounts: &Accounts,
    q: &str,
) -> Result<Vec<Track>> {
    let request = if kind == Catalog::Jamendo {
        let request = jamendo(client, accounts)?;
        if q.is_empty() {
            request.query(&[("order", "popularity_week")])
        } else {
            request.query(&[("search", q)])
        }
    } else if q.is_empty() {
        audius(client, accounts, "trending")
    } else {
        audius(client, accounts, "search").query(&[("query", q)])
    };
    let body = fetch(request.query(&[("limit", "30")])).await?;
    Ok(tracks(kind, &body)?
        .iter()
        .filter_map(|v| track(kind, v))
        .collect())
}

pub(super) async fn audio(
    client: &Client,
    kind: Catalog,
    accounts: &Accounts,
    id: &str,
    stop: Arc<AtomicBool>,
) -> Result<Media> {
    let url = if kind == Catalog::Jamendo {
        let body = fetch(jamendo(client, accounts)?.query(&[("id", id)])).await?;
        let track = tracks(kind, &body)?
            .iter()
            .find(|t| id_string(&t["id"]).as_deref() == Some(id))
            .context("Трек недоступен в Jamendo")?;
        Url::parse(
            track["audio"]
                .as_str()
                .context("Нет адреса трека Jamendo")?,
        )?
    } else {
        let response = send(
            audius(client, accounts, &format!("{id}/stream")).timeout(Duration::from_secs(120)),
        )
        .await?;
        if response.status().is_success() {
            return Media::new(response, stop);
        }
        let location = response
            .headers()
            .get(reqwest::header::LOCATION)
            .context("Нет адреса трека Audius")?;
        response.url().join(location.to_str()?)?
    };
    // Do not forward catalog API keys to media hosts.
    Media::new(media(client, kind, url).await?, stop)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn audius_is_sequential_in_both_directions_even_when_automix_is_off() {
        let track =
            |kind: Catalog| crate::audio::planner_track(&kind.track("12", "Test").unwrap(), 120.);
        let restricted = track(Catalog::Audius);
        let plain = track(Catalog::Jamendo);
        for (from, to) in [(&restricted, &plain), (&plain, &restricted)] {
            for enabled in [false, true] {
                for mode in ["normal", "skip", "requested"] {
                    let plan=mora_audio::plan::plan(&json!({"from":from,"to":to,"mode":mode,"position":4.0,
                        "settings":{"enabled":enabled,"mixOnNext":true,"maxBlendSeconds":12,"fallbackSeconds":5}})).unwrap();
                    assert_eq!(plan["method"], "gapless");
                    assert_eq!(plan["duration"].as_f64(), Some(0.));
                    assert_eq!(
                        plan["aExit"].as_f64(),
                        Some(if mode == "normal" { 120. } else { 4. })
                    );
                }
            }
        }
    }
    #[test]
    fn public_catalogs_exclude_gated_items_and_never_save_audio_urls() {
        let j = json!({"id":"1234","name":"One","artist_name":"A","album_name":"B","audio":"https://prod.storage.jamendo.com/1?ticket=private"});
        let jamendo = track(Catalog::Jamendo, &j).unwrap();
        assert_eq!(
            jamendo.source,
            Source::Remote(Catalog::Jamendo, "1234".into())
        );
        assert!(jamendo.source.mixable());
        assert!(!serde_json::to_string(&jamendo).unwrap().contains("ticket"));
        assert!(tracks(Catalog::Jamendo, &json!({"headers":{"status":"failed"}})).is_err());
        let mut a = json!({"id":"aX-2","title":"Two","user":{"name":"A"},"artwork":{"480x480":"https://not-audius.co/private"}});
        let audius = track(Catalog::Audius, &a).unwrap();
        assert!(audius.cover.is_none());
        assert!(!audius.source.mixable());
        a["is_stream_gated"] = json!(true);
        assert!(track(Catalog::Audius, &a).is_none());
        a["is_stream_gated"] = json!(false);
        a["is_streamable"] = json!(false);
        assert!(track(Catalog::Audius, &a).is_none());
    }
}
