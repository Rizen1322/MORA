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
    pub token: OAuthToken,
}

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

pub async fn login() -> Result<Spotify> {
    let config = SessionConfig::default();
    let id = config.client_id.clone();
    let token = tokio::task::spawn_blocking(move || {
        OAuthClientBuilder::new(
            &id,
            "http://127.0.0.1:5588/login",
            vec!["streaming", "user-library-read", "user-read-private"],
        )
        .open_in_browser()
        .build()?
        .get_access_token()
    })
    .await??;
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
        token,
    })
}

pub async fn search(token: String, query: String) -> Result<Vec<Track>> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()?;
    let saved = query.trim().is_empty();
    let request = if saved {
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
    let items = if saved {
        &json["items"]
    } else {
        &json["tracks"]["items"]
    };
    Ok(items
        .as_array()
        .ok_or("Missing tracks")?
        .iter()
        .filter_map(|item| track(if saved { &item["track"] } else { item }))
        .collect())
}

fn track(value: &Value) -> Option<Track> {
    let uri = value["uri"].as_str()?;
    if !matches!(SpotifyUri::from_uri(uri), Ok(SpotifyUri::Track { .. })) {
        return None;
    }
    Some(Track {
        source: Source::Spotify(uri.into()),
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
