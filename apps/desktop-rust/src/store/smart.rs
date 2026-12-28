//! Rule evaluation from apps/server/src/smart-playlists.ts. Store the rules,
//! not the result: reactions, analysis and listening history keep changing.
use super::*;
use serde::{Deserialize, Serialize};

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
struct Rules {
    genre: String,
    year_from: Option<u32>,
    year_to: Option<u32>,
    liked: Option<bool>,
    min_plays: Option<u32>,
    not_played_days: Option<u32>,
    bpm_min: Option<f64>,
    bpm_max: Option<f64>,
    energy_min: Option<f64>,
    energy_max: Option<f64>,
    camelot: Vec<String>,
    min_rhythm: Option<f64>,
    lufs_min: Option<f64>,
    lufs_max: Option<f64>,
}
fn within<T: PartialOrd>(value: Option<T>, min: Option<T>, max: Option<T>) -> bool {
    match value {
        Some(x) => min.is_none_or(|a| x >= a) && max.is_none_or(|b| x <= b),
        None => min.is_none() && max.is_none(),
    }
}
impl Rules {
    fn parse(raw: &str) -> Option<Self> {
        let r: Self = serde_json::from_str(raw).ok()?;
        let valid = |a: Option<f64>, b: Option<f64>, min: f64, max: f64| {
            a.unwrap_or(min) >= min
                && b.unwrap_or(max) <= max
                && a.unwrap_or(min) <= b.unwrap_or(max)
        };
        (r.genre.encode_utf16().count() <= 100
            && r.year_from.unwrap_or_default() <= r.year_to.unwrap_or(1_000_000)
            && [r.year_to, r.min_plays, r.not_played_days]
                .into_iter()
                .flatten()
                .all(|n| n <= 1_000_000)
            && valid(r.bpm_min, r.bpm_max, 20., 400.)
            && valid(r.energy_min, r.energy_max, 0., 1.)
            && valid(r.min_rhythm, None, 0., 1.)
            && valid(r.lufs_min, r.lufs_max, -60., 0.)
            && r.camelot.len() <= 24
            && r.camelot.iter().all(|k| {
                k.strip_suffix(['A', 'B', 'a', 'b']).is_some_and(|s| {
                    matches!(
                        s,
                        "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "10" | "11" | "12"
                    )
                })
            }))
        .then_some(r)
    }
    fn matches(&self, t: &Track, now: i64) -> bool {
        let f = t.features.as_ref();
        (self.genre.is_empty() || t.genre.to_lowercase().contains(&self.genre.to_lowercase()))
            && within(t.year, self.year_from, self.year_to)
            && self.liked.is_none_or(|like| like == (t.reaction > 0))
            && t.plays >= self.min_plays.unwrap_or_default()
            && self.not_played_days.is_none_or(|days| {
                t.last_played == 0
                    || now.saturating_sub(t.last_played) >= i64::from(days) * 86_400_000
            })
            && within(f.and_then(|f| f.bpm), self.bpm_min, self.bpm_max)
            && within(f.map(Features::energy), self.energy_min, self.energy_max)
            && within(f.map(|f| f.rhythm), self.min_rhythm, None)
            && within(f.and_then(|f| f.lufs), self.lufs_min, self.lufs_max)
            && (self.camelot.is_empty()
                || f.and_then(|f| f.camelot.as_deref())
                    .is_some_and(|key| self.camelot.iter().any(|k| k.eq_ignore_ascii_case(key))))
    }
}

#[derive(Clone)]
pub struct Smart {
    pub list: Playlist,
    rules: Rules,
}
impl Smart {
    pub fn select(&self, tracks: &[Track]) -> Vec<Track> {
        let now = now();
        tracks
            .iter()
            .filter(|t| self.rules.matches(t, now))
            .cloned()
            .collect()
    }
    pub fn presets() -> [Self; 4] {
        [
            (
                "workout",
                crate::i18n::tr("Зал / Бег 135–175 BPM", "Workout / Running 135–175 BPM"),
                Rules {
                    bpm_min: Some(135.),
                    bpm_max: Some(175.),
                    energy_min: Some(0.5),
                    ..Default::default()
                },
            ),
            (
                "night-chill",
                crate::i18n::tr("Ночной чилл < 100 BPM", "Night chill < 100 BPM"),
                Rules {
                    bpm_max: Some(100.),
                    energy_max: Some(0.55),
                    ..Default::default()
                },
            ),
            (
                "forgotten-likes",
                crate::i18n::tr("Забытые лайки 60+ дней", "Forgotten likes · 60+ days"),
                Rules {
                    liked: Some(true),
                    not_played_days: Some(60),
                    ..Default::default()
                },
            ),
            (
                "dj-ready",
                crate::i18n::tr("Готово к идеальному сведению", "Ready for a perfect mix"),
                Rules {
                    min_rhythm: Some(0.45),
                    bpm_min: Some(80.),
                    bpm_max: Some(165.),
                    ..Default::default()
                },
            ),
        ]
        .map(|(id, name, rules)| Smart {
            list: Playlist {
                id: format!("preset-{id}"),
                name: name.into(),
                native: true,
                ..Default::default()
            },
            rules,
        })
    }
}
impl Store {
    pub fn smart_lists(&self) -> Result<Vec<Smart>> {
        let mut lists = vec![];
        for (db, native) in
            std::iter::once((&self.db, true)).chain(self.legacy.iter().map(|db| (db, false)))
        {
            if !playlists::has_table(db, "smart_playlists")? {
                continue;
            }
            let mut query =
                db.prepare("SELECT id,name,rules FROM smart_playlists ORDER BY created_at")?;
            for row in query.query_map([], |r| {
                Ok((
                    Playlist {
                        id: r.get(0)?,
                        name: r.get(1)?,
                        native,
                        ..Default::default()
                    },
                    r.get::<_, String>(2)?,
                ))
            })? {
                let (list, data) = row?;
                if let Some(rules) = Rules::parse(&data) {
                    lists.push(Smart { list, rules })
                }
            }
        }
        Ok(lists)
    }
    pub fn save_smart(&self, smart: &Smart) -> Result<()> {
        self.db.execute(
            "INSERT OR IGNORE INTO smart_playlists VALUES(?,?,?,?)",
            params![
                smart.list.id,
                smart.list.name,
                serde_json::to_string(&smart.rules)?,
                now()
            ],
        )?;
        Ok(())
    }
    pub fn remove_smart(&self, smart: &Smart) -> Result<()> {
        anyhow::ensure!(
            smart.list.native,
            "{}", crate::i18n::tr("Исходный плейлист доступен только для чтения", "Original playlist is read-only")
        );
        self.db
            .execute("DELETE FROM smart_playlists WHERE id=?", [&smart.list.id])?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn original_rules_include_never_played_and_require_explicit_metadata() {
        let mut t = Track::new("x".into(), Source::File("x".into()), "X".into());
        t.genre = "Джаз".into();
        t.reaction = 1;
        t.plays = 4;
        let r=Rules::parse(r#"{"genre":"джаз","yearFrom":1999,"yearTo":2001,"liked":true,"minPlays":4,"notPlayedDays":30}"#).unwrap();
        assert!(!r.matches(&t, 1000));
        t.year = Some(2000);
        assert!(r.matches(&t, 1000));
        t.last_played = 900;
        assert!(!r.matches(&t, 1000));
        assert!(r.matches(&t, 900 + 30 * 86_400_000));
        t.reaction = -1;
        assert!(
            Rules::parse(r#"{"liked":false}"#)
                .unwrap()
                .matches(&t, 1000)
        );
        for raw in [
            r#"{"unknown":true}"#,
            r#"{"camelot":["13B"]}"#,
            r#"{"yearFrom":2005,"yearTo":2004}"#,
            r#"{"lufsMax":1}"#,
            r#"{"energyMin":1.1}"#,
        ] {
            assert!(Rules::parse(raw).is_none());
        }
    }
    #[test]
    fn presets_round_trip_and_follow_reanalysis() {
        let store = Store::open(None).unwrap();
        let mut t = Track::new("x".into(), Source::File("x".into()), "X".into());
        let dj = &Smart::presets()[3];
        store.save_smart(dj).unwrap();
        store.save_smart(dj).unwrap();
        let mut lists = store.smart_lists().unwrap();
        assert_eq!(lists.len(), 1);
        let list = lists.pop().unwrap();
        assert!(list.select(std::slice::from_ref(&t)).is_empty());
        t.features = Features::from_analysis(
            &json!({"bpm":165,"camelot":"1A","lufs":-14,"rhythm":0.45,"features":{
               "energy":0.4999,"brightness":0.5,"rhythmStrength":0.3,"onsetRate":0.3,"bassWeight":0.2,"midDensity":0.5,"dynamics":0.1,"acousticness":0.2
            }}),
        );
        assert_eq!(list.select(std::slice::from_ref(&t)).len(), 1);
        assert!(
            Rules::parse(r#"{"camelot":["1a"],"energyMin":0.5,"lufsMin":-14,"lufsMax":-14}"#)
                .unwrap()
                .matches(&t, 0)
        );
        assert_eq!(Smart::presets()[0].select(&[t]).len(), 1);
        store.remove_smart(&list).unwrap();
        assert!(store.smart_lists().unwrap().is_empty());
    }
}
