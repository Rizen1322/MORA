use crate::library::{Source, Track};
use librespot_core::{
    SpotifyUri, authentication::Credentials, config::SessionConfig, session::Session,
};
use librespot_oauth::{OAuthClientBuilder, OAuthToken};
use librespot_playback::{
    audio_backend,
    mixer::{Mixer, softmixer::SoftMixer},
    player::{Player, PlayerEventChannel},
};
use serde_json::Value;
use std::{sync::Arc, time::Duration};

pub struct Spotify {
    pub player: Arc<Player>,
    pub mixer: SoftMixer,
    pub events: PlayerEventChannel,
    pub token: Arc<tokio::sync::Mutex<OAuthToken>>,
}

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

fn oauth() -> Result<librespot_oauth::OAuthClient> {
    Ok(OAuthClientBuilder::new(
        &SessionConfig::default().client_id,
        "http://127.0.0.1:5588/login",
        vec![
            "streaming",
            "user-library-read",
            "user-read-private",
            "playlist-read-private",
        ],
    )
    .open_in_browser()
    .build()?)
}
pub async fn login() -> Result<Spotify> {
    let config = SessionConfig::default();
    let client = oauth()?;
    let token = tokio::task::spawn_blocking(move || client.get_access_token()).await??;
    let session = Session::new(config, None);
    session
        .connect(Credentials::with_access_token(&token.access_token), false)
        .await?;
    let mixer = SoftMixer::open(Default::default())?;
    let backend = audio_backend::find(Some("rodio".into())).ok_or("Rodio unavailable")?;
    let player = Player::new(
        librespot_playback::config::PlayerConfig {
            position_update_interval: Some(Duration::from_millis(500)),
            ..Default::default()
        },
        session,
        mixer.get_soft_volume(),
        move || backend(None, Default::default()),
    );
    let events = player.get_player_event_channel();
    Ok(Spotify {
        player,
        mixer,
        events,
        token: Arc::new(tokio::sync::Mutex::new(token)),
    })
}

fn link(query: &str) -> Option<(&str, &str)> {
    let (kind, id) = if let Some(rest) = query.strip_prefix("spotify:") {
        rest.split_once(':')?
    } else {
        query
            .strip_prefix("https://open.spotify.com/")?
            .split('?')
            .next()?
            .split_once('/')?
    };
    (matches!(kind, "track" | "playlist" | "album")
        && id.len() == 22
        && id.bytes().all(|b| b.is_ascii_alphanumeric()))
    .then_some((kind, id))
}
pub async fn search(
    credentials: Arc<tokio::sync::Mutex<OAuthToken>>,
    query: String,
) -> Result<Vec<Track>> {
    let token = {
        let mut token = credentials.lock().await;
        if token.expires_at <= std::time::Instant::now() + Duration::from_secs(30) {
            let mut updated = oauth()?.refresh_token_async(&token.refresh_token).await?;
            if updated.refresh_token.is_empty() {
                updated.refresh_token = token.refresh_token.clone()
            }
            *token = updated;
        }
        token.access_token.clone()
    };
    let resource = link(query.trim());
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()?;
    let saved = query.trim().is_empty();
    let request = if let Some((kind, id)) = resource {
        let suffix = match kind {
            "track" => "",
            "playlist" => "/items",
            _ => "/tracks",
        };
        client.get(format!("https://api.spotify.com/v1/{kind}s/{id}{suffix}"))
    } else if saved {
        client
            .get("https://api.spotify.com/v1/me/tracks")
            .query(&[("limit", "50")])
    } else {
        client.get("https://api.spotify.com/v1/search").query(&[
            ("q", query.trim()),
            ("type", "track"),
            ("limit", "10"),
        ])
    };
    let json: Value = request
        .bearer_auth(token)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    if matches!(resource, Some(("track", _))) {
        return Ok(track(&json).into_iter().collect());
    }
    let items = if saved || resource.is_some() {
        &json["items"]
    } else {
        &json["tracks"]["items"]
    };
    Ok(items
        .as_array()
        .ok_or("Missing tracks")?
        .iter()
        .filter_map(|item| {
            track(
                item.get("track")
                    .or_else(|| item.get("item"))
                    .unwrap_or(item),
            )
        })
        .collect())
}

fn track(value: &Value) -> Option<Track> {
    let uri = value["uri"].as_str()?;
    if !matches!(SpotifyUri::from_uri(uri), Ok(SpotifyUri::Track { .. })) {
        return None;
    }
    Some(Track {
        reaction: 0,

        title: value["name"].as_str()?.into(),
        artist: value["artists"]
            .as_array()?
            .iter()
            .filter_map(|a| a["name"].as_str())
            .collect::<Vec<_>>()
            .join(", "),
        duration: value["duration_ms"].as_u64()? as f32 / 1000.,
        cover: value["album"]["images"][0]["url"]
            .as_str()
            .filter(|s| s.starts_with("https://"))
            .map(String::from),
        ..Track::new(uri.to_owned(), Source::Spotify(uri.into()), String::new())
    })
}

#[test]
fn parses_track() {
    let value = serde_json::json!({"uri":"spotify:track:0123456789012345678901","name":"Test","artists":[{"name":"A"},{"name":"B"}],"duration_ms":90000});
    let song = track(&value).unwrap();
    assert_eq!(song.artist, "A, B");
    assert_eq!(song.duration, 90.);
    assert!(track(&Value::Null).is_none());
}

#[test]
fn accepts_only_spotify_resources() {
    let id = "0123456789012345678901";
    assert_eq!(
        link("https://open.spotify.com/playlist/0123456789012345678901?si=x"),
        Some(("playlist", id))
    );
    assert_eq!(
        link("spotify:album:0123456789012345678901"),
        Some(("album", id))
    );
    assert_eq!(
        link("https://other.invalid/track/0123456789012345678901"),
        None
    );
    assert_eq!(link("spotify:track:../bad"), None);
}
