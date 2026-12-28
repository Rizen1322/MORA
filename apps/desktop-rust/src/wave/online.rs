//! Equivalent of apps/web/src/lib/radio-taste.ts and native-station.ts.
//! Rank recording identities, not individual URLs or provider-specific copies.
use super::{Diversity, Mode, Mood, Settings};
use crate::{
    catalog::{self, Accounts, Catalog},
    library::{Source, Track},
};
use anyhow::{Result, bail};
use std::collections::{HashMap, HashSet};
use tokio::{
    task::JoinSet,
    time::{Duration, Instant, timeout_at},
};

fn normalize(s: &str) -> String {
    s.to_lowercase()
        .replace('ё', "е")
        .split(|c: char| !c.is_alphanumeric())
        .filter(|s| !matches!(*s, "" | "feat" | "ft"))
        .collect::<Vec<_>>()
        .join(" ")
}
fn artists(s: &str) -> Vec<String> {
    let mut list = s.to_lowercase();
    for token in [" feat. ", " ft. ", " feat ", " ft ", " featuring ", "&"] {
        list = list.replace(token, ",")
    }
    list.split(',')
        .map(normalize)
        .filter(|s| !s.is_empty())
        .collect()
}
pub fn identity(t: &Track) -> String {
    format!("{}|{}", normalize(&t.artist), normalize(&t.title))
}

fn searchable(t: &Track) -> bool {
    let Source::File(path) = &t.source else {
        return true;
    };
    !t.artist.trim().is_empty()
        && !matches!(t.artist.as_str(), "Локальный файл" | "Local file")
        && !t.title.trim().is_empty()
        && path.file_stem().and_then(|s| s.to_str()) != Some(t.title.as_str())
}

// Keep the order among equal reactions. A skipped occurrence of a repeated
// recording must not count as a second completed listen.
pub fn continuation_seeds(queue: &[Track]) -> Vec<Track> {
    let mut seen = HashSet::new();
    let mut recent: Vec<_> = queue
        .iter()
        .rev()
        .enumerate()
        .filter(|(i, t)| {
            (*i == 0 || t.heard)
                && t.available
                && t.reaction >= 0
                && searchable(t)
                && seen.insert(identity(t))
        })
        .take(6)
        .map(|(_, t)| t)
        .collect();
    recent.sort_by_key(|t| std::cmp::Reverse(t.reaction.signum()));
    recent.into_iter().take(3).cloned().collect()
}

pub fn artist_seeds(name: &str, library: &[Track], seed: &Track) -> Vec<Track> {
    let name = normalize(name);
    let mut own: Vec<_> = library
        .iter()
        .filter(|t| {
            t.available && t.reaction >= 0 && searchable(t) && artists(&t.artist).contains(&name)
        })
        .collect();
    own.sort_by_key(|t| std::cmp::Reverse((t.reaction.signum(), t.plays)));
    let mut seen = HashSet::new();
    own.into_iter()
        .chain([seed])
        .filter(|t| seen.insert(identity(t)))
        .take(3)
        .cloned()
        .collect()
}

pub fn filter_artists(items: &mut Vec<Track>, library: &[Track]) {
    let mut votes = HashMap::new();
    for t in library.iter().filter(|t| t.reaction != 0) {
        for artist in artists(&t.artist) {
            let (down, liked) = votes.entry(artist).or_insert((0, false));
            *down += usize::from(t.reaction < 0);
            *liked |= t.reaction > 0;
        }
    }
    items.retain(|t| {
        !artists(&t.artist).iter().any(|a| {
            votes
                .get(a)
                .is_some_and(|&(down, liked)| down >= 2 && !liked)
        })
    });
}

pub fn seeds(tracks: &[Track], cursor: usize) -> Vec<Track> {
    let mut pool: Vec<_> = tracks
        .iter()
        .filter(|t| t.available && t.reaction > 0)
        .collect();
    if pool.is_empty() {
        pool.extend(
            tracks
                .iter()
                .filter(|t| t.available && t.reaction >= 0 && t.plays > 0),
        );
        pool.sort_by_key(|t| std::cmp::Reverse(t.last_played));
    } else {
        pool.sort_by_key(|t| std::cmp::Reverse(t.liked_at));
    }
    let mut seen = HashSet::new();
    pool.iter()
        .cycle()
        .skip(cursor % pool.len().max(1))
        .take(pool.len())
        .filter(|t| {
            seen.insert(
                artists(&t.artist)
                    .into_iter()
                    .next()
                    .unwrap_or_else(|| t.id.clone()),
            )
        })
        .take(8)
        .map(|&t| t.clone())
        .collect()
}

struct Entry<'a> {
    track: Track,
    names: Vec<String>,
    known: Option<&'a Track>,
    affinity: f64,
}
impl Entry<'_> {
    fn familiar(&self) -> bool {
        self.known.is_some_and(|t| t.plays > 0 || t.reaction > 0)
    }
}
pub struct Taste<'a> {
    pub library: &'a [Track],
    pub settings: &'a Settings,
    pub recent: &'a [Track],
    pub anchor: Option<&'a Track>,
    pub focus: Option<&'a str>,
    pub now: i64,
}
impl Taste<'_> {
    pub fn rank(&self, items: Vec<Track>, seen: &HashSet<String>) -> Vec<Track> {
        let mut by_title: HashMap<String, Vec<(&Track, Vec<String>)>> = HashMap::new();
        let mut by_id = HashMap::new();
        let mut by_key: HashMap<String, &Track> = HashMap::new();
        let mut affinity = HashMap::new();
        for t in self.library {
            let names = artists(&t.artist);
            by_id.insert(t.id.as_str(), t);
            let key = identity(t);
            let has_bpm = |t: &Track| t.features.as_ref().and_then(|f| f.bpm).is_some();
            if by_key.get(&key).is_none_or(|old| {
                t.reaction > old.reaction
                    || (t.reaction == old.reaction && !has_bpm(old) && has_bpm(t))
            }) {
                by_key.insert(key, t);
            }
            if t.reaction >= 0 {
                let weight = if t.reaction > 0 {
                    3.
                } else {
                    ((t.plays as f64).ln_1p() / 4.).min(1.)
                };
                for a in &names {
                    *affinity.entry(a.clone()).or_insert(0.) += weight;
                }
            }
            by_title
                .entry(normalize(&t.title))
                .or_default()
                .push((t, names));
        }
        let known = |t: &Track| -> Option<&Track> {
            let names = artists(&t.artist);
            by_key
                .get(&identity(t))
                .or_else(|| by_id.get(t.id.as_str()))
                .copied()
                .or_else(|| {
                    by_title
                        .get(&normalize(&t.title))?
                        .iter()
                        .find(|(_, a)| a.iter().any(|n| names.contains(n)))
                        .map(|(x, _)| *x)
                })
        };
        let mut previous = self.anchor.and_then(known);
        let mut recent: Vec<_> = self.recent.iter().map(|t| artists(&t.artist)).collect();
        let mut unique = HashSet::new();
        let n = items.len().max(1) as f64;
        let mut pool: Vec<_> = items
            .into_iter()
            .filter_map(|t| {
                let key = identity(&t);
                if !t.available
                    || seen.contains(&key)
                    || seen.contains(&t.id)
                    || unique.contains(&key)
                    || by_id.get(t.id.as_str()).is_some_and(|x| x.reaction < 0)
                {
                    return None;
                }
                let names = artists(&t.artist);
                if by_title.get(&normalize(&t.title)).is_some_and(|matches| {
                    matches.iter().any(|(x, a)| {
                        (x.reaction < 0
                            || (x.last_played > 0
                                && self.now.saturating_sub(x.last_played) < 7_200_000))
                            && a.iter().any(|n| names.contains(n))
                    })
                }) {
                    return None;
                }
                unique.insert(key);
                let affinity = names
                    .iter()
                    .filter_map(|a| affinity.get(a))
                    .map(|n| n / 8.)
                    .fold(0., f64::max)
                    .min(1.);
                Some(Entry {
                    known: known(&t),
                    names,
                    track: t,
                    affinity,
                })
            })
            .collect();
        let mut out = vec![];
        let mut familiar = 0;
        let focus = self.focus.map(normalize);
        let settings = self.settings;
        let discover = settings.diversity == Diversity::Discover;
        while !pool.is_empty() && out.len() < 18 {
            let preferred = |e: &Entry<'_>| {
                focus.as_ref().is_some_and(|a| {
                    let want =
                        recent.len() < 2 || !recent.iter().rev().take(2).all(|p| p.contains(a));
                    e.names.contains(a) == want
                })
            };
            let has_preferred = pool.iter().any(preferred);
            let mut best = None;
            let mut top = (0, f64::NEG_INFINITY);
            for (i, e) in pool.iter().enumerate() {
                if has_preferred && !preferred(e) {
                    continue;
                }
                if focus.is_none()
                    && recent.len() >= 2
                    && e.names
                        .iter()
                        .any(|a| recent.iter().rev().take(2).all(|p| p.contains(a)))
                {
                    continue;
                }
                let overlap = |p: &Vec<String>| e.names.iter().any(|a| p.contains(a));
                let spacing = recent.iter().rev().take(4).position(overlap).unwrap_or(4);
                let mut score = 1. - i as f64 / n * 0.25;
                score += e.affinity * if discover { 0.35 } else { 1.5 };
                if e.known.is_some_and(|t| t.reaction > 0) {
                    score += match settings.diversity {
                        Diversity::Familiar => 2.,
                        Diversity::Discover => -0.5,
                        Diversity::Balanced => 0.8,
                    };
                }
                if e.known.is_none_or(|t| t.plays == 0) {
                    score += if discover { 1. } else { 0.15 }
                }
                if settings.diversity == Diversity::Balanced
                    && out.len() < 5
                    && (out.is_empty() || familiar >= 2)
                    && e.familiar()
                {
                    score -= 4.
                }
                score -= recent.iter().rev().take(5).filter(|p| overlap(p)).count() as f64 * 0.7;
                if let Some(b) = e.known.and_then(|t| t.features.as_ref()) {
                    let energy = b.vector[0];
                    score += match settings.mood {
                        Mood::Calm => (1. - energy) * 1.2,
                        Mood::Energetic => energy * 1.2,
                        Mood::Normal => 0.,
                    };
                    if settings.mode == Mode::Mix
                        && let Some(a) = previous.and_then(|t| t.features.as_ref())
                        && let (Some(x), Some(y)) = (a.bpm, b.bpm)
                    {
                        let distance = [0.5, 1., 2.]
                            .into_iter()
                            .map(|r| (y * r / x).log2().abs())
                            .fold(f64::INFINITY, f64::min);
                        score += (1.5 - distance * 8.).max(-1.);
                        if a.camelot.is_some() && a.camelot == b.camelot {
                            score += 0.3
                        }
                    }
                }
                if (spacing, score) > top {
                    top = (spacing, score);
                    best = Some(i)
                }
            }
            let Some(i) = best else { break };
            let mut e = pool.remove(i);
            familiar += usize::from(e.familiar());
            recent.push(e.names);
            previous = e.known.or(previous);
            if let Some(t) = e.known {
                e.track.features.clone_from(&t.features);
                e.track.reaction = t.reaction;
            }
            out.push(e.track)
        }
        out
    }
}

// One provider failing must not discard another provider's radio.
async fn station(kind: Catalog, seed: &Track, accounts: &Accounts) -> Result<(Track, Vec<Track>)> {
    let first = match &seed.source {
        Source::Remote(k, _)
            if *k == kind || (*k == Catalog::YouTube && kind == Catalog::Music) =>
        {
            seed.clone()
        }
        _ => {
            let query = format!("{} {}", seed.artist, seed.title);
            let mut hits = catalog::search(kind, &query, accounts).await?;
            if hits.is_empty() {
                bail!("{}", crate::i18n::tr("Не найдена основа радио", "No starting track found for radio"))
            }
            let pos = hits
                .iter()
                .position(|t| identity(t) == identity(seed))
                .unwrap_or_default();
            hits.swap_remove(pos)
        }
    };
    let Source::Remote(_, id) = &first.source else {
        bail!("{}", crate::i18n::tr("Неизвестный источник", "Unknown source"))
    };
    let mut related = catalog::related(kind, id, accounts).await?;
    if kind == Catalog::SoundCloud {
        related.retain(|t| t.duration <= 900.)
    }
    Ok((first, related))
}
pub async fn candidates(accounts: &Accounts, seeds: &[Track]) -> Result<(Vec<Track>, Vec<Track>)> {
    let mut jobs = JoinSet::new();
    for (i, t) in seeds.iter().take(3).enumerate() {
        for kind in [Catalog::Music, Catalog::SoundCloud] {
            if kind == Catalog::SoundCloud && (i == 2 || accounts.soundcloud.is_none()) {
                continue;
            }
            let seed = t.clone();
            let accounts = accounts.clone();
            jobs.spawn(async move { (i, kind, station(kind, &seed, &accounts).await) });
        }
    }
    merge_stations(jobs, Duration::from_secs(10)).await
}

type StationResult = (usize, Catalog, Result<(Track, Vec<Track>)>);

async fn merge_stations(
    mut jobs: JoinSet<StationResult>,
    budget: Duration,
) -> Result<(Vec<Track>, Vec<Track>)> {
    // Keep what already arrived if one provider stalls. Leave time to rank
    // the pool before the outer radio request falls back to local playback.
    let mut deadline = Instant::now() + budget;
    let mut batches = vec![];
    while let Ok(Some(outcome)) = timeout_at(deadline, jobs.join_next()).await {
        if let Ok((i, kind, Ok((first, items)))) = outcome
            && !items.is_empty()
        {
            if batches.is_empty() {
                deadline = deadline.min(Instant::now() + Duration::from_millis(1500));
            }
            batches.push((i, kind, first, items))
        }
    }
    if batches.is_empty() {
        bail!("{}", crate::i18n::tr("Не удалось получить рекомендации YouTube Music и SoundCloud", "Could not get recommendations from YouTube Music and SoundCloud"))
    }
    batches.sort_by_key(|(i, k, _, _)| (*i, *k == Catalog::SoundCloud));
    let (mut yt, mut sc, mut resolved) = (vec![], vec![], vec![]);
    for (_, k, t, items) in batches {
        resolved.push(t);
        if k == Catalog::Music {
            yt.extend(items)
        } else {
            sc.extend(items)
        }
    }
    let mut combined = Vec::with_capacity(yt.len() + sc.len());
    let mut a = yt.into_iter();
    let mut b = sc.into_iter();
    while a.len() > 0 || b.len() > 0 {
        combined.extend(a.next());
        combined.extend(b.next())
    }
    Ok((resolved, combined))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wave::Features;

    fn song(id: &str, artist: &str, reaction: i8) -> Track {
        let mut t = Track::new(
            id.into(),
            Source::File(format!("{id}.wav").into()),
            format!("Song {id}"),
        );
        t.artist = artist.into();
        t.reaction = reaction;
        t
    }

    #[test]
    fn continuation_matches_the_web_seed_order_and_artist_exclusions() {
        let mut q = [
            song("a", "A", 1),
            song("b", "B", 0),
            song("c", "C", -1),
            song("d", "D", 0),
            song("e", "E", 0),
        ];
        for i in [0, 2, 3] {
            q[i].heard = true;
        }
        let ids = |list: &[Track]| list.iter().map(|t| t.id.clone()).collect::<Vec<_>>();
        assert_eq!(ids(&continuation_seeds(&q)), ["a", "e", "d"]);
        q[4].title = "e".into();
        assert_eq!(ids(&continuation_seeds(&q)), ["a", "d"]);
        let library = [
            song("x", "Nope", -1),
            song("y", "Nope", -1),
            song("z", "Once", -1),
            song("m", "Mixed", -1),
            song("n", "Mixed", -1),
            song("l", "Mixed", 1),
        ];
        let mut items = vec![
            song("1", "Nope feat. Someone", 0),
            song("2", "Once", 0),
            song("3", "Mixed", 0),
        ];
        filter_artists(&mut items, &library);
        assert_eq!(ids(&items), ["2", "3"]);
        let mut own = [
            song("p", "Zeta", 0),
            song("l", "Zeta", 1),
            song("d", "Zeta", -1),
            song("o", "Other", 1),
        ];
        own[0].plays = 5;
        assert_eq!(
            ids(&artist_seeds("Zeta", &own, &song("hit", "Zeta", 0))),
            ["l", "p", "hit"]
        );
    }
    #[tokio::test]
    async fn stalled_station_cannot_discard_the_other_services_results() {
        let mut jobs = JoinSet::new();
        jobs.spawn(std::future::pending());
        jobs.spawn(async { (1, Catalog::SoundCloud, Err(anyhow::anyhow!("offline"))) });
        jobs.spawn(async {
            let t = Track::new(
                "one".into(),
                Source::Remote(Catalog::Music, "abcdefghijk".into()),
                "Sample".into(),
            );
            (0, Catalog::Music, Ok((t.clone(), vec![t])))
        });
        let (seeds, tracks) = tokio::time::timeout(
            Duration::from_secs(1),
            merge_stations(jobs, Duration::from_millis(50)),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(seeds[0].id, "one");
        assert_eq!(tracks[0].id, "one");
    }
    #[test]
    fn native_radio_matches_three_reference_orders() {
        let all: Vec<_> = (0..36)
            .map(|i| {
                let mut t = Track::new(
                    format!("id{i}"),
                    Source::File("test.wav".into()),
                    format!("title {i}"),
                );
                t.artist = format!("artist {}", i % 7);
                t.reaction = if i % 9 == 8 { -1 } else { i8::from(i % 4 == 0) };
                t.plays = i % 5;
                t.liked_at = 1000 - i as i64;
                t.last_played = if i == 11 { 1_700_000_000_000 } else { 0 };
                let mut vector = [0.; 9];
                vector[0] = i as f64 / 30.;
                t.features = Some(Features {
                    vector,
                    rhythm: 0.,
                    lufs: None,
                    bpm: Some(80. + i as f64 * 2.),
                    camelot: Some(format!("{}A", i % 4)),
                });
                t
            })
            .collect();
        let library = &all[..28];
        assert_eq!(
            seeds(library, 3)
                .iter()
                .map(|t| t.id.as_str())
                .collect::<Vec<_>>(),
            ["id16", "id20", "id24", "id0", "id4", "id12"]
        );
        for (mood, diversity, mode, focus, expected) in [
            (
                Mood::Normal,
                Diversity::Balanced,
                Mode::Normal,
                None,
                [
                    30, 4, 24, 28, 5, 20, 16, 25, 10, 35, 12, 34, 2, 32, 31, 7, 33, 6,
                ],
            ),
            (
                Mood::Energetic,
                Diversity::Discover,
                Mode::Mix,
                None,
                [
                    1, 2, 3, 5, 7, 6, 25, 23, 22, 19, 21, 20, 18, 15, 10, 9, 28, 13,
                ],
            ),
            (
                Mood::Calm,
                Diversity::Familiar,
                Mode::Mix,
                Some("artist 1"),
                [
                    1, 29, 4, 15, 22, 20, 16, 12, 10, 7, 6, 2, 5, 3, 32, 28, 9, 13,
                ],
            ),
        ] {
            let settings = Settings {
                mood,
                diversity,
                mode,
                ..Default::default()
            };
            let taste = Taste {
                library,
                settings: &settings,
                recent: &all[5..7],
                anchor: Some(&all[1]),
                focus,
                now: 1_700_000_001_000,
            };
            let result = taste.rank(all.clone(), &HashSet::from(["artist 0|title 0".into()]));
            assert_eq!(
                result
                    .iter()
                    .map(|t| t.id[2..].parse::<i32>().unwrap())
                    .collect::<Vec<_>>(),
                expected
            );
        }
    }
}
