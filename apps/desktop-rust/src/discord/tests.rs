use super::*;
use crate::{Track, library::Source};

fn playing() -> Playback {
    let mut p = Playback::new(&Value::Null);
    let mut t = Track::new(
        "one".into(),
        Source::File("/private/file".into()),
        "Название".into(),
    );
    t.artist = "Автор".into();
    t.duration = 120.;
    p.queue.push(t);
    p.paused = false;
    p.started = 1;
    p.pos = 12.;
    p
}

#[test]
fn spotify_provides_canonical_links_and_keeps_native_speed() {
    let cfg = Presence::new(&Value::Null).settings;
    let mut p = playing();
    p.sound.playback.speed = 1.2;
    for kind in ["track", "episode"] {
        p.queue[0].source = Source::Spotify(format!("spotify:{kind}:0123456789012345678901"));
        let v = activity(&p, cfg, 120000);
        assert_eq!(
            v["details_url"],
            format!("https://open.spotify.com/{kind}/0123456789012345678901")
        );
        assert_eq!(v["assets"]["large_url"], v["details_url"]);
        assert_eq!(v["timestamps"], json!({"start":108,"end":228}));
    }
    p.queue[0].source = Source::Spotify("spotify:local:private".into());
    assert!(activity(&p, cfg, 120000)["details_url"].is_null());
}

#[test]
fn large_logo_and_spotify_handoff_are_independent() {
    let mut p = playing();
    p.queue[0].cover = Some("https://i.scdn.co/image/abc".into());
    let cfg = Presence::new(&json!({"discordLogoOnly":true,"discordUseSpotify":true})).settings;
    let v = activity(&p, cfg, 120000);
    assert_eq!(v["assets"]["large_image"], LOGO);
    assert!(v["assets"]["small_image"].is_null());
    assert!(!v.to_string().contains("scdn.co"));
    p.queue[0].source = Source::Spotify("spotify:track:0123456789012345678901".into());
    assert!(activity(&p, cfg, 120000).is_null());
    let cfg = Presence::new(&json!({"discordLogoOnly":true})).settings;
    let v = activity(&p, cfg, 120000);
    assert_eq!(v["assets"]["large_image"], LOGO);
    assert!(v["details_url"].is_string());
    assert!(!same(
        &v,
        &json!({"details_url":"https://open.spotify.com/track/1123456789012345678901", "assets":v["assets"],"details":v["details"],"timestamps":v["timestamps"],"buttons":v["buttons"],"state":v["state"]})
    ));
}

#[test]
fn uses_real_logo_and_only_public_provider_art() {
    let cfg = Presence::new(&Value::Null).settings;
    assert!(!cfg.discord_rpc);
    let mut p = playing();
    for cover in [
        "file:///tmp/album.jpg",
        "https://i.scdn.co/x?token=secret",
        "https://maliciousscdn.co/x",
        "https://user:pass@i.scdn.co/image",
        "http://127.0.0.1/y",
    ] {
        p.queue[0].cover = Some(cover.into());
        let v = activity(&p, cfg, 120000);
        assert_eq!(v["type"], 2);
        assert_eq!(v["assets"]["large_image"], LOGO);
        assert!(!v.to_string().contains(cover));
        assert!(!v.to_string().contains("/private/"));
    }
    let cover = "https://i.scdn.co/image/abc";
    p.queue[0].cover = Some(cover.into());
    let v = activity(&p, cfg, 120000);
    assert_eq!(v["assets"]["large_image"], cover);
    assert_eq!(v["assets"]["small_image"], LOGO);
    assert_eq!(
        style(&json!({"debug":{"djLab":{"name":"Разгон"}}})),
        "Разгон"
    );
}

#[test]
fn timestamps_respect_speed_and_seeking_pause_and_preview_privacy() {
    let mut p = playing();
    p.sound.playback.speed = 1.2;
    let mut cfg = Presence::new(&json!({"discordRpc":true,"discordShowGithub":false})).settings;
    assert!(cfg.discord_rpc);
    assert_eq!(
        serde_json::to_value(cfg).unwrap()["discordShowGithub"],
        false
    );
    let v = activity(&p, cfg, 120000);
    assert!(v["buttons"].is_null());
    assert_eq!(v["timestamps"], json!({"start":110,"end":210}));
    p.pos += 6.;
    assert!(same(&v, &activity(&p, cfg, 125000)));
    p.pos += 14.;
    assert!(!same(&v, &activity(&p, cfg, 125000)));
    p.paused = true;
    let paused = activity(&p, cfg, 125000);
    assert_eq!(paused["state"], "Автор · На паузе");
    assert!(paused["timestamps"].is_null());
    cfg.discord_show_paused = false;
    assert!(activity(&p, cfg, 125000).is_null());
    p.paused = false;
    p.dormant = true;
    assert!(activity(&p, cfg, 125000).is_null());
    p.dormant = false;
    p.audition = Some(json!({}));
    assert!(activity(&p, cfg, 125000).is_null());
    assert_eq!(display("а", ""), "а ");
    assert!(display(&"🟢".repeat(75), "").len() <= 128);
}

#[test]
fn fallback_cover_accepts_itunes_and_deezer_cdn_and_shows_small_logo() {
    let cfg = Presence::new(&json!({"discordRpc":true})).settings;
    let mut p = playing();
    p.queue[0].cover = Some("file:///C:/music/cover.jpg".into());
    let itunes = "https://is1-ssl.mzstatic.com/image/thumb/Music116/v4/ab/cd/ef/600x600bb.jpg";
    let deezer = "https://e-cdns-images.dzcdn.net/images/cover/abc123/500x500-000000-80-0-0.jpg";
    for url in [itunes, deezer] {
        let v = activity_with_cover(&p, cfg, 120000, Some(url));
        assert_eq!(v["assets"]["large_image"], url);
        assert_eq!(v["assets"]["small_image"], LOGO);
    }
}
