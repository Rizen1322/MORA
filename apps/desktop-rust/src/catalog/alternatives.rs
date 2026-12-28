//! Automatic recovery is restricted to public tracks with a known duration.
//! Keep the queue entry untouched, including when a second source wins a race.
use super::*;
use tokio::time::timeout;

fn normalize(s: &str) -> String {
    s.to_lowercase()
        .replace('ё', "е")
        .split(|c: char| !c.is_alphanumeric())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

fn metadata(t: &Track) -> Option<(String, String)> {
    if !t.duration.is_finite() || t.duration < 30. {
        return None;
    }
    let artist = normalize(t.artist.trim_end_matches(" - Topic"));
    let mut title = normalize(&t.title);
    for suffix in [
        " official audio",
        " official music video",
        " official video",
    ] {
        if let Some(short) = title.strip_suffix(suffix) {
            title = short.to_owned();
            break;
        }
    }
    // A channel often repeats its artist in the video title. Do not remove
    // other qualifiers (live, remix, instrumental, slowed, clean, etc.).
    if let Some(rest) = title.strip_prefix(&format!("{artist} ")) {
        title = rest.to_owned();
    }
    (!artist.is_empty() && !title.is_empty()).then_some((artist, title))
}

fn best(original: &Track, key: &(String, String), candidates: Vec<Track>) -> Option<Track> {
    let delta = |t: &Track| (t.duration - original.duration).abs();
    candidates
        .into_iter()
        .filter(|t| {
            t.available
                && !t.source.same_recording(&original.source)
                && delta(t) <= 3.
                && metadata(t).as_ref() == Some(key)
        })
        .min_by(|a, b| delta(a).total_cmp(&delta(b)))
}

async fn lookup<T, F: Future<Output = Option<T>>>(
    original: &Track,
    accounts: &Accounts,
    accept: impl Fn(Track) -> F,
) -> Option<T> {
    let key = metadata(original)?;
    let query = format!("{} {}", key.0, key.1);
    let search_one = async |kind| {
        let tracks = timeout(
            Duration::from_secs(8),
            Box::pin(search(kind, &query, accounts)),
        )
        .await
        .ok()?
        .ok()?;
        best(original, &key, tracks)
    };
    let youtube = async {
        let first = search_one(Catalog::Music).await;
        let item = match first {
            Some(track) => track,
            None => search_one(Catalog::YouTube).await.ok_or(())?,
        };
        accept(item).await.ok_or(())
    };
    let soundcloud = async {
        if matches!(original.source, Source::Remote(Catalog::SoundCloud, _)) {
            return Err(());
        }
        accept(search_one(Catalog::SoundCloud).await.ok_or(())?)
            .await
            .ok_or(())
    };
    let yandex = async {
        if accounts.yandex.is_none()
            || matches!(original.source, Source::Remote(Catalog::Yandex, _))
        {
            return Err(());
        }
        accept(search_one(Catalog::Yandex).await.ok_or(())?)
            .await
            .ok_or(())
    };
    // Prefer a different network when both YouTube clients share a failing CDN.
    // Do not inline several full provider clients into every playback job.
    let other = Box::pin(fallback(Box::pin(yandex), Box::pin(soundcloud)));
    let youtube = Box::pin(youtube);
    if matches!(
        original.source,
        Source::Remote(Catalog::Music | Catalog::YouTube, _)
    ) {
        fallback(other, youtube).await.ok()
    } else {
        fallback(youtube, other).await.ok()
    }
}

/// Explicit library repair only. A preview must precede saving these matches.
pub(crate) async fn find(track: &Track, accounts: &Accounts) -> Option<Track> {
    lookup(track, accounts, |t| std::future::ready(Some(t))).await
}

fn automatic(t: &Track) -> bool {
    !t.exact_source
        && matches!(
            t.source,
            Source::Remote(Catalog::Music | Catalog::YouTube | Catalog::SoundCloud, _)
        )
        && metadata(t).is_some()
}

pub(crate) async fn open(
    track: &Track,
    accounts: &Accounts,
    quality: Quality,
    stop: Arc<AtomicBool>,
    original: impl Future<Output = Result<Media>>,
) -> Result<(Media, Option<Track>)> {
    let primary = async { original.await.map(|media| (media, None)) };
    if !automatic(track) {
        return primary.await;
    }
    let backup = async {
        let request = lookup(track, accounts, |candidate| {
            let stop = stop.clone();
            async move {
                let Source::Remote(kind, ref id) = candidate.source else {
                    return None;
                };
                let stream = Box::pin(audio(
                    kind,
                    id,
                    accounts,
                    quality,
                    false,
                    candidate.duration,
                    None,
                    stop,
                ))
                .await
                .ok()?;
                let stream = if kind == Catalog::Yandex {
                    stream.prime().await.ok()?
                } else {
                    stream
                };
                Some((stream, Some(candidate)))
            }
        });
        timeout(Duration::from_secs(17), Box::pin(request))
            .await
            .ok()
            .flatten()
    };
    fallback_after(primary, Box::pin(backup), Duration::from_secs(4)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn track(kind: Catalog, id: &str, artist: &str, title: &str, duration: f32) -> Track {
        let mut t = kind.track(id, title).unwrap();
        t.artist = artist.into();
        t.duration = duration;
        t
    }

    #[test]
    fn only_a_different_id_with_matching_artist_edition_and_runtime_is_eligible() {
        let original = track(Catalog::Music, "abcdefghijk", "Орёл", "Ночь", 180.);
        let key = metadata(&original).unwrap();
        let candidate = |artist: &str, title: &str, duration| {
            track(Catalog::SoundCloud, "123", artist, title, duration)
        };
        let mut choices = vec![
            track(Catalog::YouTube, "abcdefghijk", "Орел", "Ночь", 180.),
            candidate("Чужой", "Ночь", 180.),
            candidate("Орел", "Ночь", 193.),
            candidate("Орел", "Ночь", 0.),
        ];
        for suffix in ["live", "remix", "instrumental", "slowed", "clean", "demo"] {
            choices.push(candidate("Орел", &format!("Ночь ({suffix})"), 180.));
        }
        assert!(best(&original, &key, choices).is_none());
        let exact = candidate("ОРЕЛ", "Орел – Ночь (Official Audio)", 181.);
        assert_eq!(
            best(&original, &key, vec![exact]).unwrap().id,
            "soundcloud:123"
        );
        assert_eq!(original.id, "youtube:abcdefghijk");
    }

    #[test]
    fn explicit_choices_and_private_or_incomplete_sources_never_trigger_online_lookups() {
        let mut t = track(Catalog::SoundCloud, "2", "Artist", "Title", 130.);
        assert!(automatic(&t));
        t.exact_source = true;
        assert!(!automatic(&t));
        t.exact_source = false;
        t.duration = 0.;
        assert!(!automatic(&t));
        t.duration = 130.;
        t.source = Source::File("private.wav".into());
        assert!(!automatic(&t));
        t.source = Source::Remote(Catalog::Subsonic, "2".into());
        assert!(!automatic(&t));
    }

    #[tokio::test]
    async fn failures_and_stalls_recover_but_fast_sources_issue_no_extra_requests() {
        let grace = Duration::from_millis(5);
        assert_eq!(
            fallback_after(
                async { Ok::<_, anyhow::Error>(1) },
                async { panic!() },
                grace
            )
            .await
            .unwrap(),
            1
        );
        assert_eq!(
            fallback_after(async { bail!("broken") }, async { Some(2) }, grace)
                .await
                .unwrap(),
            2
        );
        let stalled = fallback_after(
            std::future::pending::<Result<u8>>(),
            async { Some(3) },
            grace,
        );
        assert_eq!(
            timeout(Duration::from_secs(1), stalled)
                .await
                .unwrap()
                .unwrap(),
            3
        );
        let slow = async {
            tokio::time::sleep(grace * 3).await;
            Ok::<_, anyhow::Error>(4)
        };
        assert_eq!(
            fallback_after(slow, async { None }, grace).await.unwrap(),
            4
        );
        let failed = fallback_after(
            async { bail!("original error") },
            async { None::<u8> },
            grace,
        );
        assert_eq!(failed.await.unwrap_err().to_string(), "original error");
    }
}
