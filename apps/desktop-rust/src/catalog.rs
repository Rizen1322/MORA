// Temporary adapter for the existing MORA server while providers move to Rust.
use crate::library::{Source, Track};
use reqwest::{Client, RequestBuilder};
use serde_json::{Value, json};
use std::time::Duration;
type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Catalog {
    Yandex,
    YouTube,
    Music,
    SoundCloud,
    Wave,
}
impl Catalog {
    pub fn name(self) -> &'static str {
        match self {
            Self::Yandex => "Яндекс Музыка",
            Self::YouTube => "YouTube",
            Self::Music => "YouTube Music",
            Self::SoundCloud => "SoundCloud",
            Self::Wave => "Моя волна",
        }
    }
}
fn client() -> Result<Client> {
    let mut headers = reqwest::header::HeaderMap::new();
    if let Ok(token) = std::env::var("MORA_ACCESS_TOKEN") {
        let mut value = reqwest::header::HeaderValue::from_str(&token)?;
        value.set_sensitive(true);
        headers.insert("x-access-token", value);
    }
    Ok(Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .default_headers(headers)
        .timeout(Duration::from_secs(60))
        .build()?)
}
fn base() -> Result<String> {
    let port = std::env::var("MORA_PORT")
        .unwrap_or_else(|_| "4730".into())
        .parse::<u16>()?;
    Ok(format!("http://127.0.0.1:{port}/api"))
}
async fn fetch(r: RequestBuilder) -> Result<Value> {
    Ok(r.send().await?.error_for_status()?.json().await?)
}

fn item(kind: Catalog, v: &Value) -> Option<Track> {
    let id = if kind == Catalog::Wave {
        "id"
    } else {
        "externalId"
    };
    v[id].as_str()?;
    if v["playable"] == false {
        return None;
    }
    Some(Track {
        reaction: 0,

        title: v["title"].as_str()?.into(),
        artist: v["artist"].as_str().unwrap_or_default().into(),
        duration: v["duration"].as_f64().unwrap_or_default() as f32,
        cover: v["coverUrl"]
            .as_str()
            .filter(|s| s.starts_with("https://"))
            .map(String::from),
        ..Track::new(
            format!("{:?}:{}", kind, v[id].as_str()?),
            Source::Remote(kind, v.clone()),
            String::new(),
        )
    })
}
pub async fn search(kind: Catalog, query: String) -> Result<Vec<Track>> {
    let client = client()?;
    let api = base()?;
    let route = match kind {
        Catalog::Wave => {
            let picks = fetch(
                client
                    .post(format!("{api}/wave/next"))
                    .json(&json!({"count":6,"preview":true})),
            )
            .await?;
            let mut tracks = vec![];
            for pick in picks["picks"].as_array().ok_or("missing picks")? {
                let id = pick["id"].as_str().ok_or("missing id")?;
                let v = fetch(client.get(format!("{api}/tracks/{id}"))).await?;
                if let Some(t) = item(kind, &v) {
                    tracks.push(t)
                }
            }
            return Ok(tracks);
        }
        Catalog::Yandex => "catalog/yandex/search",
        Catalog::YouTube => "search/youtube",
        Catalog::Music => "search/ytmusic",
        Catalog::SoundCloud => "search/soundcloud",
    };
    let mut request = client
        .get(format!("{api}/{route}"))
        .query(&[("q", query.trim())]);
    if kind == Catalog::Yandex {
        request = request.query(&[("type", "track")])
    }
    let result = fetch(request).await?;
    let key = if kind == Catalog::Yandex {
        "tracks"
    } else {
        "items"
    };
    Ok(result[key]
        .as_array()
        .ok_or("missing items")?
        .iter()
        .filter_map(|v| item(kind, v))
        .collect())
}
pub async fn audio(kind: Catalog, track: Value) -> Result<Vec<u8>> {
    let client = client()?;
    let api = base()?;
    let result=match kind{
 Catalog::Wave=>json!({"trackId":track["id"]}),
 Catalog::Yandex=>fetch(client.post(format!("{api}/providers/yandex/import")).json(&json!({"track":track,"playback":true}))).await?,
 _=>fetch(client.post(format!("{api}/public/prepare")).json(&json!({"provider":if kind==Catalog::SoundCloud{"soundcloud"}else{"youtube"},"externalId":track["externalId"]}))).await?,
 };
    let id = result["trackId"].as_str().ok_or("missing track id")?;
    let mut response = client
        .get(format!("{api}/tracks/{id}/audio"))
        .send()
        .await?
        .error_for_status()?;
    let mut data = vec![];
    while let Some(chunk) = response.chunk().await? {
        if data.len() + chunk.len() > 128 * 1024 * 1024 {
            return Err("track too large".into());
        }
        data.extend_from_slice(&chunk);
    }
    Ok(data)
}
#[test]
fn provider_metadata() {
    let row = json!({"title":"Test","artist":"Artist","externalId":"42","duration":12.5});
    assert!(item(Catalog::Wave, &row).is_none());
    for kind in [
        Catalog::YouTube,
        Catalog::SoundCloud,
        Catalog::Music,
        Catalog::Yandex,
    ] {
        let t = item(kind, &row).unwrap();
        assert_eq!(t.source, Source::Remote(kind, row.clone()));
    }
}
