//! Native counterpart of packages/core/src/rec/wave.ts. The caller owns the session.
pub mod online;
use crate::library::Track;
use mora_audio::plan::{camelot_compatibility, tempo_relation};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

const DAY: f64 = 86_400_000.;
const LOCK_MAX_PERCENT: f64 = 8.;
type Vector = [f64; 9];

#[derive(Default, Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mood {
    Calm,
    #[default]
    Normal,
    Energetic,
}

#[derive(Default, Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Diversity {
    Familiar,
    #[default]
    Balanced,
    Discover,
}

#[derive(Default, Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    #[default]
    Normal,
    Mix,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub mood: Mood,
    pub diversity: Diversity,
    pub mode: Mode,
    pub continue_radio: bool,
    pub yandex_seeds: Vec<String>,
}
impl Default for Settings {
    fn default() -> Self {
        Self {
            mood: Mood::Normal,
            diversity: Diversity::Balanced,
            mode: Mode::Normal,
            continue_radio: true,
            yandex_seeds: vec![],
        }
    }
}

#[derive(Clone, Debug)]
pub struct Features {
    vector: Vector,
    pub bpm: Option<f64>,
    pub camelot: Option<String>,
    pub lufs: Option<f64>,
    pub rhythm: f64,
}

impl Features {
    pub fn energy(&self) -> f64 {
        (self.vector[0] * 100. + 0.5).floor() / 100.
    }
    // MORA stores compact summaries in SQLite and full analysis in the playback cache.
    pub fn from_analysis(v: &Value) -> Option<Self> {
        let f = &v["features"];
        let bpm = v["bpm"]
            .as_f64()
            .or_else(|| v["beat"]["bpm"].as_f64())
            .filter(|b| *b > 0.);
        let camelot = v["camelot"]
            .as_str()
            .or_else(|| v["key"]["camelot"].as_str())
            .filter(|v| !v.is_empty())
            .map(String::from);
        let tempo = bpm.map_or(0.5, |mut b| {
            while b >= 140. {
                b /= 2.;
            }
            while b < 70. {
                b *= 2.;
            }
            (b / 70.).log2()
        });
        let vector = [
            f["energy"].as_f64()?,
            f["brightness"].as_f64()?,
            f["rhythmStrength"].as_f64()?,
            f["onsetRate"].as_f64()?,
            f["bassWeight"].as_f64()?,
            f["midDensity"].as_f64()?,
            f["dynamics"].as_f64()?,
            f["acousticness"].as_f64()?,
            tempo,
        ];
        Some(Self {
            vector,
            bpm,
            camelot,
            lufs: v["lufs"]
                .as_f64()
                .or_else(|| v["loudness"]["integratedLufs"].as_f64())
                .map(|x| (x * 10. + 0.5).floor() / 10.),
            rhythm: (v["rhythm"]
                .as_f64()
                .or_else(|| v["rhythmStrength"].as_f64())
                .unwrap_or(vector[2])
                * 100.
                + 0.5)
                .floor()
                / 100.,
        })
    }
}

#[derive(Clone, Debug)]
pub struct Play {
    pub id: String,
    pub at: i64,
    pub played_ms: i64,
    pub duration_ms: i64,
    pub skipped: bool,
}

#[derive(Default)]
struct Centroid {
    sum: Vector,
    weight: f64,
}
impl Centroid {
    fn add(&mut self, v: &Vector, weight: f64) {
        for (sum, x) in self.sum.iter_mut().zip(v) {
            *sum += x * weight
        }
        self.weight += weight;
    }
    fn average(&self) -> Option<Vector> {
        (self.weight >= 1.).then(|| self.sum.map(|s| s / self.weight))
    }
}

fn similarity(a: Option<&Vector>, b: Option<&Vector>) -> f64 {
    let (Some(a), Some(b)) = (a, b) else {
        return 0.5;
    };
    let d = a.iter().zip(b).map(|(x, y)| (x - y).powi(2)).sum::<f64>();
    (1. - (d / 9.).sqrt() * 2.2).clamp(0., 1.)
}

pub(crate) fn compatibility(a: Option<&Features>, b: Option<&Features>, mood: Mood, mix: bool) -> f64 {
    let (Some(a), Some(b)) = (a, b) else {
        return 0.5;
    };
    let tempo = if let (Some(from), Some(to)) = (a.bpm, b.bpm) {
        let stretch = tempo_relation(from, to)["stretchPercent"]
            .as_f64()
            .unwrap_or(100.);
        if !mix {
            (-stretch / 4.).exp()
        } else if stretch <= LOCK_MAX_PERCENT {
            1. - stretch / (2. * LOCK_MAX_PERCENT)
        } else {
            0.15 * (-(stretch - LOCK_MAX_PERCENT) / 4.).exp()
        }
    } else if mix {
        0.2
    } else {
        0.5
    };
    let key = match (&a.camelot, &b.camelot) {
        (Some(a), Some(b)) => camelot_compatibility(a, b)["score"].as_f64().unwrap_or(0.5),
        _ => 0.5,
    };
    let want = match mood {
        Mood::Calm => -0.08,
        Mood::Normal => 0.,
        Mood::Energetic => 0.08,
    };
    let flow = (1. - (b.vector[0] - a.vector[0] - want).abs() * 2.5).clamp(0., 1.);
    0.45 * tempo + 0.35 * key + 0.2 * flow
}

#[derive(Default)]
struct Signal {
    weight: f64,
    last: i64,
    skip: i64,
}

#[derive(Clone, Debug)]
pub struct Pick {
    pub index: usize,
    pub score: f64,
    pub reasons: Vec<&'static str>,
}

struct Scores {
    taste: f64,
    artist: f64,
    transition: f64,
    novelty: f64,
    mood: f64,
}
impl Scores {
    fn reasons(&self, t: &Track, cold: bool, settings: &Settings) -> Vec<&'static str> {
        let mut r = vec![];
        if t.reaction > 0 {
            r.push((1., crate::i18n::tr("вы отметили этот трек", "you liked this track")))
        }
        if !cold && self.taste > 0.7 {
            r.push((self.taste, crate::i18n::tr("похож на то, что вам нравится", "similar to music you like")))
        }
        if self.artist > 0.7 {
            r.push((self.artist - 0.1, crate::i18n::tr("исполнитель, которого вы слушаете", "an artist you listen to")))
        }
        if self.transition > 0.72 {
            r.push((
                self.transition - 0.05,
                if settings.mode == Mode::Mix {
                    crate::i18n::tr("сводится по битам с текущим треком", "matches the beat of the current track")
                } else {
                    crate::i18n::tr("плавно продолжает текущий трек", "flows smoothly from the current track")
                },
            ))
        }
        if self.novelty > 0.85 {
            r.push((
                self.novelty - 0.15,
                if t.plays == 0 {
                    crate::i18n::tr("ещё не звучал", "never played before")
                } else {
                    crate::i18n::tr("давно не звучал", "you haven't heard it in a while")
                },
            ))
        }
        if settings.mood != Mood::Normal && self.mood > 0.75 {
            r.push((
                self.mood - 0.1,
                if settings.mood == Mood::Calm {
                    crate::i18n::tr("под спокойное настроение", "for a relaxed mood")
                } else {
                    crate::i18n::tr("под бодрое настроение", "for an upbeat mood")
                },
            ))
        }
        if r.is_empty() {
            r.push((
                0.5,
                if cold {
                    crate::i18n::tr("знакомство с вашей медиатекой", "exploring your library")
                } else {
                    crate::i18n::tr("разнообразие в потоке", "adds variety to the mix")
                },
            ))
        }
        r.sort_by(|a, b| b.0.total_cmp(&a.0));
        r.into_iter().take(2).map(|(_, text)| text).collect()
    }
}

pub struct Context<'a> {
    pub settings: &'a Settings,
    pub history: &'a [Play],
    pub current: Option<&'a str>,
    pub session: &'a [String],
    pub exclude: &'a [String],
    pub now: i64,
}

pub fn recommend(
    tracks: &[Track],
    ctx: Context<'_>,
    count: usize,
    mut random: impl FnMut() -> f64,
) -> Vec<Pick> {
    let ids: HashMap<_, _> = tracks
        .iter()
        .enumerate()
        .map(|(i, t)| (t.id.as_str(), i))
        .collect();
    let mut signals: Vec<_> = tracks
        .iter()
        .map(|t| Signal {
            weight: 3. * t.reaction.signum() as f64,
            ..Signal::default()
        })
        .collect();
    for p in ctx.history.iter().take(800) {
        let Some(&i) = ids.get(p.id.as_str()) else {
            continue;
        };
        let signal = &mut signals[i];
        let ratio = if p.duration_ms > 0 {
            (p.played_ms as f64 / p.duration_ms as f64).min(1.)
        } else {
            0.
        };
        let decay = 0.5f64.powf((ctx.now - p.at) as f64 / (21. * DAY));
        signal.weight += decay
            * if p.skipped && (p.played_ms < 30000 || ratio < 0.25) {
                -1.2
            } else if ratio >= 0.8 {
                1.
            } else if ratio >= 0.5 {
                0.5
            } else {
                0.
            };
        signal.last = signal.last.max(p.at);
        if p.skipped && ratio < 0.25 {
            signal.skip = signal.skip.max(p.at)
        }
    }
    let (mut positive, mut negative) = (Centroid::default(), Centroid::default());
    let mut artists: HashMap<&str, f64> = HashMap::new();
    for (t, s) in tracks.iter().zip(&signals) {
        if !t.artist.is_empty() {
            *artists.entry(&t.artist).or_default() += s.weight
        }
        if let Some(f) = &t.features {
            if s.weight > 0. {
                positive.add(&f.vector, s.weight)
            } else {
                negative.add(&f.vector, -s.weight)
            }
        }
    }
    let max_artist = artists.values().map(|x| x.abs()).fold(1., f64::max);
    let pos = positive.average();
    let neg = negative.average();
    let cold = pos.is_none();
    let settings = ctx.settings;
    let mix = settings.mode == Mode::Mix;
    let [taste_w, artist_w, novelty_w, temp, mmr] = match settings.diversity {
        Diversity::Familiar => [0.42, 0.2, 0.04, 0.06, 0.2],
        Diversity::Balanced => [0.32, 0.1, 0.16, 0.09, 0.35],
        Diversity::Discover => [0.18, 0.04, 0.34, 0.13, 0.5],
    };
    let target = match settings.mood {
        Mood::Calm => 0.3,
        Mood::Energetic => 0.78,
        Mood::Normal if positive.weight > 0. => positive.sum[0] / positive.weight,
        Mood::Normal => 0.55,
    };
    let temperature = temp * if cold { 1.6 } else { 1. };
    let mut current = ctx.current.and_then(|id| ids.get(id).copied());
    let mut session: Vec<_> = ctx
        .session
        .iter()
        .rev()
        .take(200)
        .rev()
        .map(|id| ids.get(id.as_str()).copied())
        .collect();
    let exclude: HashSet<_> = ctx
        .exclude
        .iter()
        .filter_map(|id| ids.get(id.as_str()).copied())
        .collect();
    let mut picks = Vec::new();
    for _ in 0..count {
        let recent = |n| session.iter().rev().take(n).flatten().map(|&i| &tracks[i]);
        let last_artists: Vec<_> = recent(3)
            .map(|t| t.artist.as_str())
            .filter(|s| !s.is_empty())
            .collect();
        let last_albums: Vec<_> = recent(5)
            .map(|t| t.album.as_str())
            .filter(|s| !s.is_empty())
            .collect();
        let mut seen: HashSet<_> = session.iter().flatten().copied().collect();
        let allowed = |i: usize, t: &Track| {
            t.collected()
                && t.available
                && t.reaction >= 0
                && Some(i) != current
                && !exclude.contains(&i)
        };
        if !tracks
            .iter()
            .enumerate()
            .any(|(i, t)| allowed(i, t) && !seen.contains(&i))
        {
            // Recycle older session entries, never a hard exclusion or a dislike.
            let collected = tracks.iter().filter(|t| t.collected()).count();
            seen = session
                .iter()
                .rev()
                .take((collected / 2).max(1))
                .flatten()
                .copied()
                .collect();
        }
        let mut scored = vec![];
        for (i, t) in tracks.iter().enumerate() {
            if !allowed(i, t) || seen.contains(&i) {
                continue;
            }
            let s = &signals[i];
            let f = t.features.as_ref();
            let v = f.map(|f| &f.vector);
            let mut taste = if cold {
                0.5
            } else {
                similarity(v, pos.as_ref()) - 0.5 * (similarity(v, neg.as_ref()) - 0.5).max(0.)
            };
            if t.reaction > 0 {
                taste = (taste + 0.25).min(1.)
            }
            let affinity = artists.get(t.artist.as_str()).copied().unwrap_or(0.);
            let artist = (affinity / max_artist * 2.).tanh() * 0.5 + 0.5;
            let transition = compatibility(
                current.and_then(|i| tracks[i].features.as_ref()),
                f,
                settings.mood,
                mix,
            );
            let days = if s.last > 0 {
                (ctx.now - s.last) as f64 / DAY
            } else {
                365.
            };
            let novelty = if t.plays == 0 {
                1.
            } else {
                (0.3 / (1. + t.plays as f64 * 0.3) + (days / 30.).clamp(0., 1.) * 0.5).clamp(0., 1.)
            };
            let mood = v.map_or(0.5, |v| (1. - (v[0] - target).abs() * 1.6).clamp(0., 1.));
            let mut penalty = 0.;
            if s.last > 0 && ctx.now - s.last < 7_200_000 {
                penalty += 0.6
            }
            if last_artists.first() == Some(&t.artist.as_str()) {
                penalty += 0.7
            } else if last_artists.contains(&t.artist.as_str()) {
                penalty += 0.4
            }
            if last_albums.contains(&t.album.as_str()) {
                penalty += 0.2
            }
            if s.skip > 0 && ctx.now - s.skip < 7 * 86_400_000 {
                penalty += 0.45
            }
            let max_sim = recent(3)
                .map(|p| similarity(p.features.as_ref().map(|f| &f.vector), v))
                .fold(0., f64::max);
            penalty += mmr * (max_sim - 0.75).max(0.) * if mix { 1. } else { 2. };
            if f.is_none() {
                penalty += 0.08
            }
            let score = taste_w * taste
                + artist_w * artist
                + (if mix { 0.6 } else { 0.18 }) * transition
                + novelty_w * novelty
                + 0.12 * mood
                - penalty;
            scored.push((
                i,
                score,
                Scores {
                    taste,
                    artist,
                    transition,
                    novelty,
                    mood,
                },
            ));
        }
        if scored.is_empty() {
            break;
        }
        scored.sort_by(|a, b| b.1.total_cmp(&a.1));
        scored.truncate(15);
        let weights: Vec<_> = scored
            .iter()
            .map(|s| ((s.1 - scored[0].1) / temperature).exp())
            .collect();
        let mut draw = random() * weights.iter().sum::<f64>();
        let index = weights
            .iter()
            .position(|w| {
                draw -= w;
                draw <= 0.
            })
            .unwrap_or(weights.len() - 1);
        let (i, score, components) = &scored[index];
        picks.push(Pick {
            index: *i,
            score: (score * 1000. + 0.5).floor() / 1000.,
            reasons: components.reasons(&tracks[*i], cold, settings),
        });
        current = Some(*i);
        session.push(current);
    }
    picks
}

#[cfg(test)]
mod tests;
