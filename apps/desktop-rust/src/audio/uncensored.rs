//! Pick a playback asset only. The queue keeps the original song, station,
//! history and feedback ids. Search only metadata through the connected Yandex account.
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

pub(super) enum Edition {
    Original,
    Bound(Track),
    Automatic(Track),
    Search,
}

impl Edition {
    pub(super) fn media(&self) -> Option<&Track> {
        match self {
            Self::Bound(t) | Self::Automatic(t) => Some(t),
            _ => None,
        }
    }
}

fn compatible(t: &Track, song: &str, artist: &str, v: &Track) -> Option<u32> {
    let delta = (t.duration - v.duration).abs();
    if !v.available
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
    (name == song && label.unwrap_or(v.explicit)).then_some((delta * 1000.) as u32)
}

pub(super) fn version(t: &Track, store: &Store, library: Option<&[Track]>) -> Edition {
    if let Some(binding) = store.version(t).ok().flatten() {
        return Edition::Bound(binding);
    }
    let crate::library::Recording::Remote(Catalog::Yandex, id) = t.source.recording() else {
        return Edition::Original;
    };
    if let Some(restored) = store.restored_yandex(id) {
        if library.is_some() {
            return Edition::Automatic(restored);
        }
        if t.cached == restored.cached
            && let Some(original) = Catalog::Yandex.track(id, &t.title)
        {
            return Edition::Bound(original);
        }
    }
    let Some(library) = library else {
        return Edition::Original;
    };
    if let Some(file) = library.iter().find(|v| {
        v.available
            && v.reaction >= 0
            && matches!(&v.source,Source::File(path)
            if path.file_stem().is_some_and(|stem| stem == id)
            && path.parent().and_then(|p| p.file_name()).is_some_and(|dir| dir == "uncensored")
            && path.is_file())
    }) {
        return Edition::Automatic(file.clone());
    }
    if t.explicit || !t.duration.is_finite() || t.duration <= 0. || t.artist.trim().is_empty() {
        return Edition::Original;
    }
    let (song, label) = title(&t.title);
    if song.is_empty() || label == Some(true) {
        return Edition::Original;
    }
    let artist = t.artist.trim().to_lowercase();
    let pick = library
        .iter()
        .filter(|v| v.collected())
        .filter_map(|v| {
            let delta = compatible(t, &song, &artist, v)?;
            let rank = match &v.source {
                Source::File(path) if path.is_file() => 0,
                Source::Remote(Catalog::Yandex, _) if store.accounts.yandex.is_some() => 1,
                Source::Remote(Catalog::Subsonic, _) if store.accounts.subsonic.is_some() => 2,
                _ => return None,
            };
            Some(((rank, delta), v))
        })
        .min_by_key(|(score, _)| *score);
    if let Some((_, v)) = pick {
        Edition::Automatic(v.clone())
    } else if store
        .accounts
        .yandex
        .as_deref()
        .is_some_and(|s| !s.is_empty())
    {
        Edition::Search
    } else {
        Edition::Original
    }
}

// One bounded metadata request per deck. Dropping or replacing the deck also
// cancels the HTTP future; a result is never shared between accounts.
pub(super) struct Lookup {
    token: Option<String>,
    task: tokio::task::JoinHandle<()>,
    rx: mpsc::Receiver<Edition>,
}
impl Drop for Lookup {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Lookup {
    pub(super) fn start(t: &Track, accounts: &crate::catalog::Accounts) -> Self {
        let auth = crate::catalog::Accounts {
            yandex: accounts.yandex.clone(),
            ..Default::default()
        };
        let query = format!("{} {}", t.artist.trim(), title(&t.title).0);
        Self::spawn(t.clone(), accounts.yandex.clone(), async move {
            let client = crate::catalog::client()?;
            crate::catalog::yandex::search_tracks(&client, &auth, &query).await
        })
    }

    fn spawn(
        t: Track,
        token: Option<String>,
        request: impl Future<Output = anyhow::Result<Vec<Track>>> + Send + 'static,
    ) -> Self {
        let (tx, rx) = mpsc::channel();
        let task = tokio::spawn(async move {
            let song = title(&t.title).0;
            let artist = t.artist.trim().to_lowercase();
            let picked = tokio::time::timeout(std::time::Duration::from_millis(1500), request)
                .await
                .ok()
                .and_then(Result::ok)
                .into_iter()
                .flatten()
                .filter(|v| matches!(v.source, Source::Remote(Catalog::Yandex, _)))
                .filter_map(|v| Some((compatible(&t, &song, &artist, &v)?, v)))
                .min_by_key(|(delta, _)| *delta)
                .map_or(Edition::Original, |(_, v)| Edition::Automatic(v));
            let _ = tx.send(picked);
        });
        Self { token, task, rx }
    }

    pub(super) fn poll(&self, store: &Store, enabled: bool) -> Option<Edition> {
        if !enabled || self.token != store.accounts.yandex {
            return Some(Edition::Original);
        }
        match self.rx.try_recv() {
            Ok(v) => Some(v),
            Err(mpsc::TryRecvError::Disconnected) => Some(Edition::Original),
            Err(mpsc::TryRecvError::Empty) => None,
        }
    }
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
    assert_eq!(
        version(&song, &store, Some(&library)).media().unwrap().id,
        "file"
    );
    drop(file);
    assert!(version(&song, &store, Some(&library)).media().is_none());
    store.accounts.yandex = Some("fixture".into());
    assert_eq!(
        version(&song, &store, Some(&library)).media().unwrap().id,
        "other"
    );
    assert_eq!(song.id, "orig");
    assert!(version(&song, &store, None).media().is_none());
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
        assert!(
            version(&song, &store, Some(&[other.clone()]))
                .media()
                .is_none()
        );
    }
    song.explicit = true;
    assert!(version(&song, &store, Some(&library)).media().is_none());
    song.explicit = false;
    store.bind_version(&song, Some(&other)).unwrap();
    assert!(matches!(
        version(&song, &store, Some(&library)),
        Edition::Bound(_)
    ));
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
    assert!(player.uncensored);
    player.uncensored = false;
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

#[tokio::test]
async fn uncensored_catalogue_is_account_bound_and_cancels_with_its_deck() {
    let mut store = Store::open(None).unwrap();
    let mut song = Catalog::Yandex.track("12", "Маяк (Clean)").unwrap();
    song.artist = "Эхо".into();
    song.duration = 180.;
    song.queued_by_user = true;
    assert!(matches!(
        version(&song, &store, Some(&[])),
        Edition::Original
    ));
    let token = Some("fixture".to_string());
    store.accounts.yandex = token.clone();
    assert!(matches!(version(&song, &store, Some(&[])), Edition::Search));
    assert!(matches!(version(&song, &store, None), Edition::Original));

    let mut candidate = Catalog::Yandex.track("13", "Маяк").unwrap();
    candidate.artist = song.artist.clone();
    candidate.explicit = true;
    candidate.duration = 181.;
    let mut wrong = candidate.clone();
    wrong.artist = "Луч".into();
    let mut query = Lookup::spawn(song.clone(), token.clone(), async move {
        Ok(vec![wrong, candidate])
    });
    (&mut query.task).await.unwrap();
    let result = query.poll(&store, true).unwrap();
    assert_eq!(result.media().unwrap().id, "yandex:13");

    let mut failure = Lookup::spawn(song.clone(), token.clone(), async {
        anyhow::bail!("mock error")
    });
    (&mut failure.task).await.unwrap();
    assert!(matches!(
        failure.poll(&store, true),
        Some(Edition::Original)
    ));

    let (release, blocked) = tokio::sync::oneshot::channel::<()>();
    let pending = Lookup::spawn(song, token, async move {
        blocked.await?;
        Ok(vec![])
    });
    assert!(pending.poll(&store, true).is_none());
    assert!(matches!(
        pending.poll(&store, false),
        Some(Edition::Original)
    ));
    store.accounts.yandex = Some("new".into());
    assert!(matches!(
        pending.poll(&store, true),
        Some(Edition::Original)
    ));
    drop(pending);
    tokio::task::yield_now().await;
    assert!(release.is_closed());
}

#[test]
fn local_id_map_is_opt_in_and_does_not_depend_on_titles() {
    let store = Store::open(None).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("uncensored/42.flac");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, b"fixture").unwrap();
    let local = [Track::new("local".into(), Source::File(path), "42".into())];
    let track = Catalog::Yandex.track("42:8", "Другая подпись").unwrap();
    assert!(matches!(
        version(&track, &store, Some(&local)),
        Edition::Automatic(_)
    ));
    assert!(matches!(version(&track, &store, None), Edition::Original));
    let other = Catalog::Yandex.track("420:8", "Другая подпись").unwrap();
    assert!(matches!(
        version(&other, &store, Some(&local)),
        Edition::Original
    ));
}
