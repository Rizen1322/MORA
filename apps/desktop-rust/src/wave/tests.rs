use super::*;
use crate::library::Source;
use serde_json::json;

const NOW: i64 = 1_700_000_000_000;

// Same fixture and LCG as packages/core/test/wave.test.ts. Reference scores and
// ordering below were generated with packages/core/src/rec/wave.ts.
fn fixture() -> Vec<Track> {
    (0..60)
        .map(|i| {
            let calm = i % 3 == 0;
            let mut t = Track::new(
                format!("t{i}"),
                Source::File("test.wav".into()),
                format!("Title {i}"),
            );
            t.artist = format!("Artist {}", i % 6);
            t.album = format!("Album {}", i / 5);
            t.features = Features::from_analysis(&json!({
                "bpm":if calm{80+i}else{120+i%10},
                "camelot":format!("{}{}",i%12+1,if i%2==1{"A"}else{"B"}),
                "features":{
                    "energy": if calm{0.2+(i%5) as f64*0.02}else{0.6+(i%7) as f64*0.04},
                    "brightness":(i%10) as f64/10.,
                    "rhythmStrength":if calm{0.1}else{0.9},
                    "onsetRate":if calm{0.15}else{0.6},
                    "bassWeight":if calm{0.3}else{0.7},
                    "midDensity":0.3,"dynamics":if calm{0.5}else{0.2},
                    "acousticness":if calm{0.7}else{0.1}
                }
            }));
            t
        })
        .collect()
}
fn seeded(mut seed: u32) -> impl FnMut() -> f64 {
    move || {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        seed as f64 / 4294967296.
    }
}
fn context(settings: &Settings) -> Context<'_> {
    Context {
        settings,
        history: &[],
        current: None,
        session: &[],
        exclude: &[],
        now: NOW,
    }
}
#[test]
fn matches_reference_cold_and_personalized() {
    let mut tracks = fixture();
    let settings = Settings::default();
    let cold = recommend(&tracks, context(&settings), 6, seeded(1));
    let scores = |picks: &[Pick]| picks.iter().map(|p| (p.index, p.score)).collect::<Vec<_>>();
    assert_eq!(
        scores(&cold),
        [
            (35, 0.57),
            (28, 0.547),
            (54, 0.505),
            (15, 0.464),
            (14, 0.515),
            (40, 0.53)
        ]
    );
    for i in [3, 6, 9, 12, 19] {
        tracks[i].reaction = 1
    }
    for i in [22, 38] {
        tracks[i].reaction = -1
    }
    let history = [
        Play {
            id: "t8".into(),
            at: NOW - 3_000_000,
            played_ms: 10000,
            duration_ms: 200000,
            skipped: true,
        },
        Play {
            id: "t4".into(),
            at: NOW - 500_000_000,
            played_ms: 180000,
            duration_ms: 198000,
            skipped: false,
        },
    ];
    let session = ["t4".into(), "t12".into(), "t8".into()];
    let personal = |mood, diversity, mode, seed| {
        let settings = Settings {
            mood,
            diversity,
            mode,
            ..Default::default()
        };
        recommend(
            &tracks,
            Context {
                history: &history,
                current: Some("t8"),
                session: &session,
                ..context(&settings)
            },
            6,
            seeded(seed),
        )
    };
    let calm = personal(Mood::Calm, Diversity::Familiar, Mode::Normal, 21);
    assert_eq!(
        scores(&calm),
        [
            (27, 0.661),
            (19, 0.332),
            (24, 0.654),
            (3, 0.374),
            (35, 0.228),
            (9, 0.384)
        ]
    );
    assert_eq!(
        calm[3].reasons,
        ["вы отметили этот трек", "похож на то, что вам нравится"]
    );
    let mix = personal(Mood::Energetic, Diversity::Discover, Mode::Mix, 197);
    assert_eq!(
        scores(&mix),
        [
            (45, 0.844),
            (43, 0.851),
            (35, 0.762),
            (48, 0.637),
            (14, 0.724),
            (51, 0.765)
        ]
    );
}

#[test]
fn hard_exclusions_survive_small_library_recycling() {
    let mut tracks = fixture();
    tracks.truncate(6);
    tracks[0].reaction = -1;
    tracks[1].available = false;
    let settings = Settings::default();
    let session: Vec<_> = tracks.iter().map(|t| t.id.clone()).collect();
    let ctx = Context {
        current: Some("t5"),
        session: &session,
        exclude: &["t2".into()],
        ..context(&settings)
    };
    assert!(recommend(&tracks, ctx, 3, seeded(3)).is_empty());
    let ctx = Context {
        current: Some("t5"),
        session: &session,
        ..context(&settings)
    };
    assert_eq!(recommend(&tracks, ctx, 1, seeded(3))[0].index, 2);
}
#[test]
fn mix_mode_prefers_lockable_tracks() {
    let mut tracks = fixture();
    for (i, t) in tracks.iter_mut().enumerate() {
        t.features.as_mut().unwrap().bpm = Some(if i == 0 {
            124.
        } else {
            (70 + (i * 29) % 111) as f64
        });
    }
    let hits = |mode| {
        let settings = Settings {
            mode,
            ..Default::default()
        };
        (500..650)
            .filter(|seed| {
                let p = recommend(
                    &tracks,
                    Context {
                        current: Some("t0"),
                        ..context(&settings)
                    },
                    1,
                    seeded(*seed),
                );
                let bpm = tracks[p[0].index].features.as_ref().unwrap().bpm.unwrap();
                [1., 2., 0.5]
                    .iter()
                    .any(|k| (124. / (bpm * k) - 1.).abs() <= 0.08)
            })
            .count()
    };
    let mix = hits(Mode::Mix);
    let normal = hits(Mode::Normal);
    assert!(mix > 105 && mix > normal + 37, "{mix} vs {normal}");
}
