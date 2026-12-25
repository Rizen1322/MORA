//! Pick a playback asset only. The queue keeps the original song, station,
//! history and feedback ids. Never query a catalogue on behalf of this switch.
use super::*;
use crate::catalog::Catalog;

fn title(value: &str) -> (String, Option<bool>) {
    let lower = value.trim().to_lowercase();
    for (tag, explicit) in [
        ("без цензуры", true),
        ("uncensored", true),
        ("explicit", true),
        ("dirty", true),
        ("clean", false),
        ("censored", false),
        ("с цензурой", false),
    ] {
        for suffix in [format!("({tag})"), format!("[{tag}]"), format!(" - {tag}")] {
            if let Some(base) = lower.strip_suffix(&suffix) {
                return (base.trim_end().into(), Some(explicit));
            }
        }
    }
    (lower, None)
}

pub(super) fn version(t: &Track, store: &Store, library: &[Track]) -> (Option<Track>, bool) {
    let binding = store.version(t).ok().flatten();
    if binding.is_some()
        || library.is_empty()
        || t.queued_by_user
        || t.explicit
        || !matches!(t.source, Source::Remote(Catalog::Yandex, _))
        || t.duration <= 0.
        || t.artist.trim().is_empty()
    {
        return (binding, false);
    }
    let (song, label) = title(&t.title);
    if song.is_empty() || label == Some(true) {
        return (None, false);
    }
    let artist = t.artist.trim().to_lowercase();
    let pick = library
        .iter()
        .filter_map(|v| {
            let delta = (t.duration - v.duration).abs();
            if !v.available
                || !v.collected()
                || v.reaction < 0
                || !delta.is_finite()
                || delta > 2.
                || v.duration <= 0.
                || v.source.same_recording(&t.source)
                || v.artist.trim().to_lowercase() != artist
            {
                return None;
            }
            let (name, label) = title(&v.title);
            if name != song || !label.unwrap_or(v.explicit) {
                return None;
            }
            let rank = match &v.source {
                Source::File(path) if path.is_file() => 0,
                Source::Remote(Catalog::Yandex, _) if store.accounts.yandex.is_some() => 1,
                Source::Remote(Catalog::Subsonic, _) if store.accounts.subsonic.is_some() => 2,
                _ => return None,
            };
            Some(((rank, (delta * 1000.) as u32), v))
        })
        .min_by_key(|(score, _)| *score)
        .map(|(_, v)| v.clone());
    let automatic = pick.is_some();
    (pick, automatic)
}

#[test]
fn uncensored_prefers_available_editions_and_leaves_feedback_identity_untouched() {
    let mut store = Store::open(None).unwrap();
    let mut song = Track::new(
        "orig".into(),
        Source::Remote(Catalog::Yandex, "12".into()),
        "Маяк (Clean)".into(),
    );
    song.duration = 200.;
    song.artist = "Эхо".into();
    let file = tempfile::NamedTempFile::new().unwrap();
    let mut local = song.clone();
    local.id = "file".into();
    local.source = Source::File(file.path().into());
    local.title = "Маяк (без цензуры)".into();
    let mut other = song.clone();
    other.source = Source::Remote(Catalog::Yandex, "15".into());
    other.id = "other".into();
    other.title = "Маяк".into();
    other.explicit = true;
    let library = [other.clone(), local.clone()];
    assert_eq!(version(&song, &store, &library).0.unwrap().id, "file");
    drop(file);
    assert!(version(&song, &store, &library).0.is_none());
    store.accounts.yandex = Some("fixture".into());
    assert_eq!(version(&song, &store, &library).0.unwrap().id, "other");
    assert_eq!(song.id, "orig");
    assert!(version(&song, &store, &[]).0.is_none());
    for (title, artist, duration, explicit) in [
        ("Маяк", "Эхо", 200., false),
        ("Маяк (Clean)", "Эхо", 200., true),
        ("Маяк (Live)", "Эхо", 200., true),
        ("Маяк", "Эхо", 208., true),
        ("Маяк", "Луч", 200., true),
    ] {
        other.title = title.into();
        other.artist = artist.into();
        other.duration = duration;
        other.explicit = explicit;
        assert!(version(&song, &store, &[other.clone()]).0.is_none());
    }
    song.queued_by_user = true;
    assert!(version(&song, &store, &library).0.is_none());
    song.queued_by_user = false;
    store.bind_version(&song, Some(&other)).unwrap();
    assert!(!version(&song, &store, &library).1);
}

#[tokio::test]
async fn uncensored_switch_affects_only_the_next_yandex_wave_selection() {
    use crate::{player::Playback, radio};
    let store = Store::open(None).unwrap();
    // Empty local fixtures on both paths. No account or real recordings.
    let original = tempfile::NamedTempFile::new().unwrap();
    let file = tempfile::NamedTempFile::new().unwrap();
    let songs = (1..=3)
        .map(|i| {
            let mut t = Track::new(
                i.to_string(),
                Source::Remote(Catalog::Yandex, i.to_string()),
                format!("Тест {i}"),
            );
            t.artist = "Эхо".into();
            t.duration = 90.;
            t.cached = Some(original.path().into());
            t
        })
        .collect::<Vec<_>>();
    let mut library = songs.clone();
    for t in &mut library {
        t.id.push_str("-file");
        t.hash = t.id.clone();
        t.source = Source::File(file.path().into());
        t.title.push_str(" [Explicit]");
    }
    let mut player = Playback::new(&Value::Null);
    player.start(songs, 0);
    player.radio = Some(radio::Session::new(radio::Choice {
        channel: radio::Channel::Yandex,
        ..Default::default()
    }));
    let loaded = |p: &Playback| {
        p.local.as_ref().unwrap().decks[0]
            .as_ref()
            .unwrap()
            .version_hash
            .clone()
    };
    player.tick(&store, &mut library);
    player.uncensored = true;
    assert_eq!(loaded(&player), None);
    player.step_with_transition(1, false);
    player.tick(&store, &mut library);
    assert_eq!(loaded(&player).as_deref(), Some("2-file"));
    assert_eq!(player.current().unwrap().id, "2");
    player.uncensored = false;
    assert_eq!(loaded(&player).as_deref(), Some("2-file"));
    player.step_with_transition(1, false);
    player.tick(&store, &mut library);
    assert_eq!(loaded(&player), None);
}
