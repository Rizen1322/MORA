use super::*;

const SHOCKER_STYLES: &[&str] = &[
    "club-vinyl-brake",
    "beat-gate-cut",
    "beat-gate-vocal-first",
    "beat-gate-beat-first",
    "double-drop",
    "fakeout-drop-swap",
    "filter-stutter-drop",
    "riser-tension-hijack",
];
const FX_STYLES: &[&str] = &["fakeout-drop-swap", "space-reverb-wash", "teaser-stabs"];
const FILTER_FAMILY: &[&str] = &[
    "cross-filter-x-swap",
    "submerge-emerge",
    "filter-stutter-drop",
];
const BLEND_FAMILY: &[&str] = &[
    "club-beatmatch-blend",
    "eq-ghost-blend",
    "sidechain-pump-blend",
    "tempo-ladder-ride",
    "phrase-bass-relay",
    "spotify-drop-lock",
    "spotify-bar1-takeover",
    "spotify-diagonal-rise",
    "spotify-4bar-s-drop",
    "spotify-zigzag-weave",
];
const CHILL_BOOST_STYLES: &[&str] = &[
    "eq-ghost-blend",
    "club-beatmatch-blend",
    "space-reverb-wash",
    "submerge-emerge",
    "phrase-bass-relay",
    "spotify-diagonal-rise",
];
const CLUB_BOOST_STYLES: &[&str] = &[
    "double-drop",
    "slam-on-the-one",
    "riser-tension-hijack",
    "sidechain-pump-blend",
    "filter-stutter-drop",
    "beat-gate-cut",
    "beat-gate-vocal-first",
    "beat-gate-beat-first",
    "teaser-stabs",
    "spotify-drop-lock",
    "spotify-4bar-s-drop",
    "spotify-bar1-takeover",
    "spotify-zigzag-weave",
];
const CHAOS_BOOST_STYLES: &[&str] = &[
    "club-vinyl-brake",
    "filter-stutter-drop",
    "riser-tension-hijack",
    "fakeout-drop-swap",
    "beat-gate-cut",
    "beat-gate-vocal-first",
    "beat-gate-beat-first",
];

fn cooldown(id: &str, history: &[Value]) -> f64 {
    let shock = SHOCKER_STYLES.contains(&id);
    let wash = id == "space-reverb-wash";
    let fx = FX_STYLES.contains(&id);
    let filter = FILTER_FAMILY.contains(&id);
    let limit = if shock {
        5
    } else if wash {
        4
    } else if fx || filter {
        3
    } else {
        2
    };
    let mut penalty = 0.;
    for (i, p) in history.iter().rev().take(limit).enumerate() {
        let old = p.as_str().unwrap_or_default();
        if old == id {
            penalty += if shock {
                if i < 2 { 1.8 } else { 1.1 }
            } else if wash {
                [1.35, 0.90, 0.50, 0.25][i]
            } else if fx {
                [0.95, 0.65, 0.25][i]
            } else if i == 0 {
                0.55
            } else {
                0.22
            };
        } else {
            if shock && i < 2 && SHOCKER_STYLES.contains(&old) {
                penalty += [0.55, 0.25][i]
            }
            if filter && i < 3 && FILTER_FAMILY.contains(&old) {
                penalty += [0.52, 0.25, 0.10][i]
            }
            if i < 2 && BLEND_FAMILY.contains(&id) && BLEND_FAMILY.contains(&old) {
                penalty += [0.24, 0.10][i]
            }
        }
    }
    penalty
}
fn genre(track: &Value) -> &'static str {
    let text = s(track, "genre")
        .trim()
        .to_lowercase()
        .replace(['-', '_'], " ");
    let compact: String = text.split_whitespace().collect();
    let has = |words: &[&str]| words.iter().any(|w| text.contains(w));
    if matches!(text.as_str(), "" | "unspecified" | "unknown" | "неизвестно") {
        "unknown"
    } else if has(&[
        "classical",
        "ambient",
        "acoustic",
        "folk",
        "jazz",
        "ballad",
        "piano",
        "классик",
        "джаз",
        "акуст",
        "эмбиент",
    ]) {
        "quiet"
    } else if has(&["rap", "trap", "grime", "drill", "рэп", "трэп"])
        || compact.contains("hiphop")
        || compact.contains("boombap")
        || compact.contains("хипхоп")
    {
        "breaks"
    } else if has(&[
        "house",
        "techno",
        "trance",
        "electronic",
        "edm",
        "garage",
        "dance",
        "dnb",
        "хаус",
        "техно",
        "электрон",
    ]) || compact.contains("drumandbass")
        || compact.contains("drum&bass")
    {
        "club"
    } else {
        "other"
    }
}

impl Pair<'_> {
    fn fit(&self, id: &str, drop: bool) -> (f64, &'static str) {
        let key = n(&self.key, "compatibility");
        let ratio = self.b.bpm / self.a.bpm;
        if self.stretch <= 10. && self.a.stable && self.b.stable {
            if key >= 0.65 {
                match id {
                    "spotify-drop-lock" => (
                        if drop { 0.36 } else { 0.24 },
                        "Spotify Drop-Lock: влёт в припев B",
                    ),
                    "spotify-bar1-takeover" => (
                        if drop { 0.35 } else { 0.25 },
                        "Spotify Bar-1 Bass Takeover",
                    ),
                    "spotify-diagonal-rise" => (0.34, "Spotify Diagonal Rise"),
                    "spotify-4bar-s-drop" => (0.34, "Spotify 4-Bar S-Curve Drop"),
                    "spotify-zigzag-weave" => (0.33, "Spotify Zigzag Mid Weave"),
                    "club-beatmatch-blend" => {
                        (if drop { 0.31 } else { 0.35 }, "гармоничное сведение")
                    }
                    "eq-ghost-blend" => (0.30, "призрачная ротация EQ в тональности"),
                    "phrase-bass-relay" => (
                        0.30,
                        "совместимый темп, чистый вход B и смена баса на сильной доле",
                    ),
                    "cross-filter-x-swap" => (0.30, "встречные фильтры в тональности"),
                    "sidechain-pump-blend" => (0.26, "ритмический сайдчейн-грув"),
                    "submerge-emerge" => (0.26, "подводный фильтр-туннель"),
                    "slam-on-the-one" => (0.21, "чистый слэм в сильную долю"),
                    "double-drop" => (
                        if drop { 0.23 } else { 0.14 },
                        "совместимые BPM и тональность + дроп",
                    ),
                    "teaser-stabs" => (if drop { 0.22 } else { 0.12 }, "тизеры перед дропом"),
                    "beat-gate-vocal-first" => (0.19, ""),
                    "beat-gate-beat-first" => (0.19, ""),
                    _ => (0., ""),
                }
            } else if key < 0.45 {
                match id {
                    "dry-phrase-cut" => (0.36, "смена тональности на границе фразы"),
                    "pickup-answer-cut" => (0.35, "затакт B звучит отдельно"),
                    "cross-filter-x-swap" => (0.25, "конфликт тональностей → встречный фильтр"),
                    "club-beatmatch-blend" => (0.24, "конфликт тональностей → чистый bass swap"),
                    "submerge-emerge" => (0.23, "конфликт тональностей → подводный LPF"),
                    "slam-on-the-one" => (0.21, "конфликт тональностей → чистый слэм"),
                    "beat-gate-vocal-first" => (0.16, ""),
                    "beat-gate-beat-first" => (0.16, ""),
                    "filter-stutter-drop" => (0.14, ""),
                    _ => (0., ""),
                }
            } else {
                match id {
                    "spotify-drop-lock" => (if drop { 0.30 } else { 0.20 }, ""),
                    "spotify-bar1-takeover" => (0.29, ""),
                    "spotify-diagonal-rise" => (0.28, ""),
                    "spotify-4bar-s-drop" => (0.28, ""),
                    "spotify-zigzag-weave" => (0.27, ""),
                    "club-beatmatch-blend" => (0.29, ""),
                    "eq-ghost-blend" => (0.28, ""),
                    "cross-filter-x-swap" => (0.26, ""),
                    "submerge-emerge" => (0.24, ""),
                    "sidechain-pump-blend" => (0.22, ""),
                    "slam-on-the-one" => (0.20, ""),
                    "beat-gate-vocal-first" => (0.21, ""),
                    "beat-gate-beat-first" => (0.21, ""),
                    _ => (0., ""),
                }
            }
        } else {
            let down = (0.5..=0.88).contains(&ratio);
            let up = self.b.bpm > self.a.bpm;
            match id {
                "submerge-emerge" if down => (0.26, "сброс темпа вниз → подводный фильтр"),
                "slam-on-the-one" if down => (0.26, "сброс темпа вниз → слэм в сильную долю"),
                "club-vinyl-brake" if down => (0.24, "сброс темпа вниз → виниловый тормоз"),
                "beat-gate-cut" if down => (0.22, ""),
                "filter-stutter-drop" if down => (0.19, ""),
                "space-reverb-wash" if down => (0.18, "сброс темпа вниз → заморозка реверба"),
                "slam-on-the-one" if up => (0.30, "разгон темпа вверх → чистый слэм"),
                "riser-tension-hijack" if up => (0.29, "разгон темпа вверх → райзер-дроп"),
                "submerge-emerge" if up => (0.27, ""),
                "beat-gate-cut" if up => (0.26, ""),
                "fakeout-drop-swap" if up => (if drop { 0.26 } else { 0.20 }, ""),
                "filter-stutter-drop" if up => (0.24, ""),
                "space-reverb-wash" if up => (0.17, ""),
                "slam-on-the-one" => (0.26, ""),
                "submerge-emerge" => (0.24, ""),
                "beat-gate-cut" => (0.23, ""),
                "filter-stutter-drop" => (0.22, ""),
                "club-vinyl-brake" => (0.21, ""),
                "dry-phrase-cut" | "pickup-answer-cut" => (0.20, ""),
                "space-reverb-wash" => (0.17, ""),
                _ => (0., ""),
            }
        }
    }

    fn energy_change(&self, p: &Value) -> f64 {
        let (a, b) = (&self.a, &self.b);
        let (exit, entry) = (n(p, "aExit"), n(p, "bEntry"));
        let x = a.rms(a.start.max(exit - 8.), a.end.min(exit + n(p, "swapAt"))) + a.gain;
        let y = b.rms(entry, b.end.min(entry + 12.)) + b.gain;
        if x.is_finite() && y.is_finite() {
            y - x
        } else {
            0.
        }
    }
}
fn energy(id: &str, delta: f64) -> (f64, &'static str) {
    if delta >= 1.5 {
        match id {
            "slam-on-the-one" => (0.19, ""),
            "riser-tension-hijack" => (0.18, "подъём энергии через райзер"),
            "teaser-stabs" => (0.15, ""),
            "filter-stutter-drop" => (0.12, ""),
            "fakeout-drop-swap" => (0.11, ""),
            _ => (0., ""),
        }
    } else if delta <= -1.5 {
        match id {
            "submerge-emerge" => (0.22, "спад энергии → подводное погружение"),
            "club-vinyl-brake" => (0.18, ""),
            "space-reverb-wash" => (0.15, "спад энергии → атмосферный шлейф"),
            _ => (0., ""),
        }
    } else {
        (0., "")
    }
}

pub fn choose(input: &Value) -> Option<Value> {
    let pair = Pair::new(input)?;
    let (a, b) = (&pair.a, &pair.b);
    let settings = pair.settings;
    let disabled = |id: &str| arr(&settings["disabledDjStyles"]).iter().any(|s| s == id);
    if let Some(id) = input["preferredStyle"].as_str().filter(|id| !disabled(id)) {
        if let Some(mut p) = pair.style(id, true) {
            p["debug"]["djLab"]["directorReasons"] = json!(["выбрано вручную"]);
            return Some(p);
        }
    }
    if settings["eqHandoff"] == false {
        return None;
    }
    let profile = s(settings, "djProfile");
    let drop = !arr(&b.dj["drops"]).is_empty()
        || (pair.max_skip >= 4. && b.drop_at(pair.max_skip).is_some());
    let (ga, gb) = (genre(a.track), genre(b.track));
    let quiet = ga == "quiet" || gb == "quiet";
    let club = ga == "club" && gb == "club";
    let other = |tag: &str| matches!(tag, "unknown" | "other");
    let brake = !quiet
        && !club
        && (ga == "breaks"
            || gb == "breaks"
            || (other(ga) && other(gb) && drop && pair.stretch >= 12.));
    let mut best = None;
    let mut top = f64::NEG_INFINITY;
    for &(id, _, _, _) in STYLES {
        let shock = SHOCKER_STYLES.contains(&id);
        if disabled(id) || (profile == "chill" && (shock || id == "slam-on-the-one")) {
            continue;
        }
        if let Some(rules) = settings["djGenreRules"][id].as_array() {
            if !rules.iter().any(|tag| tag == gb) {
                continue;
            }
        } else if (id == "club-vinyl-brake" && !brake)
            || (quiet && (shock || id == "slam-on-the-one"))
        {
            continue;
        }
        let Some(mut p) = pair.style(id, false) else {
            continue;
        };
        let mut why = vec![];
        let mut score = 0.5 * n(&p, "confidence");
        if quiet
            && matches!(
                id,
                "dry-phrase-cut" | "pickup-answer-cut" | "eq-ghost-blend"
            )
        {
            score += 0.14;
            why.push("спокойная подача жанра")
        } else if club
            && matches!(
                id,
                "club-beatmatch-blend" | "phrase-bass-relay" | "cross-filter-x-swap"
            )
        {
            score += 0.12;
            why.push("танцевальные жанры: сохранить непрерывный грув")
        }
        if matches!(pair.multiple, 0.5 | 2.) && pair.stretch <= 12. && id == "half-double-gearshift"
        {
            score += 0.34;
            why.push("математический 2:1 / 1:2 сдвиг темпа")
        }
        if pair.stretch > 5.
            && pair.stretch <= 18.
            && pair.multiple == 1.
            && id == "tempo-ladder-ride"
        {
            score += 0.29;
            why.push("плавный pitch-ride мост темпа")
        }
        for (points, reason) in [pair.fit(id, drop), energy(id, pair.energy_change(&p))] {
            score += points;
            if !reason.is_empty() {
                why.push(reason)
            }
        }
        score += match profile {
            "chill" if CHILL_BOOST_STYLES.contains(&id) => 0.18,
            "club" if CLUB_BOOST_STYLES.contains(&id) => 0.15,
            "chaos" if CHAOS_BOOST_STYLES.contains(&id) => 0.18,
            _ => 0.,
        };
        let hash = u32::from_str_radix(&fnv1a(&format!("{}|{}|{id}|dj-var-1", a.id(), b.id())), 36)
            .ok()?;
        score += ((hash % 1000) as f64 / 999. * 2. - 1.) * 0.045;
        score -= cooldown(id, arr(&input["history"]))
            * if profile == "chaos" && shock { 0.5 } else { 1. };
        if score > top {
            p["debug"]["djLab"]["directorScore"] = json!(r3(score));
            p["debug"]["djLab"]["directorReasons"] = json!(why);
            top = score;
            best = Some(p);
        }
    }
    best
}
