use super::*;

// creative-fixtures.ts with a measured intro drop. The reference pairs cover a
// 2:1 relation, a pickup, and a 6.15% glide as well as a 120 -> 124 BPM pair.
fn track(id: &str, bpm: f64) -> Value {
    let beat = 60. / bpm;
    let down: Vec<_> = (0..)
        .map(|i| i as f64 * beat * 4.)
        .take_while(|&t| t < 128.)
        .collect();
    let phrases: Vec<_> = down.iter().copied().step_by(8).collect();
    let mut curves = json!({"rate":20,"midDensity":vec![0.15;2560]});
    for (name, level) in [
        ("rmsDb", -16),
        ("lowDb", -19),
        ("midDb", -22),
        ("highDb", -26),
    ] {
        curves[name] = json!(vec![level; 2560]);
    }
    json!({"id":id,"mixingAllowed":true,"duration":128,"analysis":{
        "duration":128,"audibleStart":0,"audibleEnd":128,"bodyRmsDb":-16,
        "loudness":{"integratedLufs":-16,"truePeakDb":-3},
        "beat":{"bpm":bpm,"period":beat,"stable":true,"confidence":0.95,"downbeatConfidence":0.9,"jitterMs":2,"downbeats":down},
        "key":{"camelot":"6A","confidence":0.95},"phrases":phrases,"phraseConfidence":0.9,
        "sectionBoundaries":[],"outro":{"start":104,"end":128},"curves":curves
    }})
}

fn fixture(case: &str) -> Value {
    let (a, b) = match case {
        "pickup-answer" => (120., 120.),
        "half" => (120., 60.),
        "teaser" => (130., 138.),
        _ => (120., 124.),
    };
    let mut to = track("B", b);
    let at = num(&to["analysis"]["beat"]["downbeats"][8]);
    to["dj"] = json!({"drops":[{"time":at,"impactDb":10,"subRiseDb":10,"confidence":0.9}]});
    if case == "pickup-answer" {
        to["analysis"]["audibleStart"] = json!(1.5)
    } else {
        for key in ["rmsDb", "lowDb", "midDb", "highDb"] {
            for x in to["analysis"]["curves"][key]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .take((at * 20.).ceil() as usize)
            {
                *x = json!(num(x) - 10.)
            }
        }
    }
    json!({"from":track("A",a),"to":to,"settings":{"enabled":true,"maxBlendSeconds":32,"maxStretchPercent":12,"loudnessTarget":-16,"entryMode":"smart"},"forced":true})
}

// Reference IDs and FNV-1a(JSON.stringify([tempoA ?? null, tempoB, automation]))
// from packages/core/src/plan/dj-lab.ts. No JS runtime or audio files required.
#[rustfmt::skip]
const EXPECTED:&[(&str,&str,&str,&str)]=&[
    ("club-beatmatch-blend","drop","djlab_1blxyr5","gydszh"),
    ("club-vinyl-brake","drop","djlab_jiccrn","17cw3bx"),
    ("spotify-drop-lock","drop","djlab_1wa015k","pdr7k6"),
    ("spotify-bar1-takeover","drop","djlab_1kobldx","1u6jw1u"),
    ("spotify-diagonal-rise","drop","djlab_2467zu","10r0j59"),
    ("spotify-4bar-s-drop","drop","djlab_1idspk9","1myasda"),
    ("spotify-zigzag-weave","drop","djlab_5tro18","6isusj"),
    ("fakeout-drop-swap","drop","djlab_bkctq7","6i9ez0"),
    ("space-reverb-wash","drop","djlab_1h79y8p","1v9leec"),
    ("cross-filter-x-swap","drop","djlab_wsguia","13fd1ts"),
    ("beat-gate-cut","drop","djlab_cibv8h","e0vh8j"),
    ("beat-gate-vocal-first","drop","djlab_18ftuwh","tohf63"),
    ("beat-gate-beat-first","drop","djlab_119dzpk","zgup2a"),
    ("sidechain-pump-blend","drop","djlab_1uv4s3j","10jttap"),
    ("double-drop","drop","djlab_1nt4ruf","lacvdp"),
    ("teaser-stabs","drop","djlab_1ywdo7g","awkc0r"),
    ("slam-on-the-one","drop","djlab_q8gaz2","4ymgkt"),
    ("submerge-emerge","drop","djlab_16q0vq3","10bqrhn"),
    ("eq-ghost-blend","drop","djlab_vxk8ne","1dpk8jb"),
    ("half-double-gearshift","half","djlab_1r3nra1","1tgsg6k"),
    ("filter-stutter-drop","drop","djlab_17gby1j","2i40i5"),
    ("tempo-ladder-ride","teaser","djlab_fnm1q3","gwmakz"),
    ("riser-tension-hijack","drop","djlab_186pqhk","1ggxcml"),
    ("phrase-bass-relay","drop","djlab_18o1kla","1iv227c"),
    ("dry-phrase-cut","drop","djlab_14zh1rd","uvrocx"),
    ("pickup-answer-cut","pickup-answer","djlab_1mktbbr","1midb6m"),
];

#[test]
fn all_26_styles_match_reference_timing_and_lanes() {
    assert_eq!(STYLES.len(), EXPECTED.len());
    for &(style, case, id, hash) in EXPECTED {
        let mut input = fixture(case);
        input["style"] = json!(style);
        let p = plan(&input).unwrap_or_else(|| panic!("no plan for {style}"));
        for l in arr(&p["automation"]) {
            let at_start = l["deck"] == "A";
            let pts = points(&l["points"]);
            let end = if at_start {
                pts[0]
            } else {
                *pts.last().unwrap()
            };
            let unity = matches!(s(l, "lane"), "gain" | "low" | "mid" | "high");
            assert_eq!(end[1], if unity { 1. } else { 0. }, "{style} {l}");
        }
        assert_eq!(p["id"], id, "{style}");
        let recipe = json!([p["tempoA"], p["tempoB"], p["automation"]]);
        assert_eq!(fnv1a(&js_stringify(&recipe)), hash, "{style}");
        for rate in [44100, 48000] {
            crate::arm::plan_to_armed(&p, rate, "A", "B").unwrap();
        }
    }
}

#[test]
fn director_obeys_genres_profiles_and_manual_choice() {
    let mut input = fixture("drop");
    let winner = |v: &Value| choose(v).unwrap()["debug"]["djLab"]["style"].clone();
    assert_eq!(winner(&input), "spotify-4bar-s-drop");
    input["settings"]["djProfile"] = json!("chill");
    assert_eq!(winner(&input), "spotify-diagonal-rise");
    input["to"]["genre"] = json!("acoustic jazz");
    input["settings"]["djGenreRules"] = json!({"spotify-diagonal-rise":["club"]});
    assert_ne!(winner(&input), "spotify-diagonal-rise");
    input["preferredStyle"] = json!("club-vinyl-brake");
    assert_eq!(winner(&input), "club-vinyl-brake");
    input["settings"]["disabledDjStyles"] = json!(["club-vinyl-brake"]);
    assert_ne!(winner(&input), "club-vinyl-brake");
}

#[test]
fn reject_invalid_analysis_and_non_mixable_sources() {
    let mut input = fixture("drop");
    input["to"]["mixingAllowed"] = json!(false);
    assert!(choose(&input).is_none());
    input["to"]["mixingAllowed"] = json!(true);
    input["to"]["analysis"]["beat"]["downbeats"][2] = json!(0.);
    assert!(choose(&input).is_none());
    let mut input = fixture("drop");
    input["from"]["analysis"]["curves"]["lowDb"] = json!([]);
    assert!(choose(&input).is_none());
}

#[test]
fn incompatible_and_relaxed_pairs_rotate_styles_without_space_reverb_spam() {
    let mut history: Vec<Value> = vec![];
    let mut chosen = vec![];
    let pairs = [
        (100., 132., false, true),
        (132., 96., true, false),
        (96., 128., false, false),
        (128., 88., false, true),
        (88., 118., true, false),
        (118., 145., false, false),
        (145., 102., false, true),
        (102., 136., true, false),
    ];
    for (idx, &(bpm_a, bpm_b, stable_a, stable_b)) in pairs.iter().enumerate() {
        let mut from = track(&format!("A{idx}"), bpm_a);
        let mut to = track(&format!("B{idx}"), bpm_b);
        from["analysis"]["beat"]["stable"] = json!(stable_a);
        to["analysis"]["beat"]["stable"] = json!(stable_b);
        let input = json!({
            "from": from,
            "to": to,
            "settings": {
                "enabled": true,
                "maxBlendSeconds": 32,
                "maxStretchPercent": 12,
                "loudnessTarget": -16,
                "entryMode": "smart",
                "djProfile": "balanced"
            },
            "history": history
        });
        let plan = choose(&input).expect("director should pick a relaxed/incompatible style");
        let style = plan["debug"]["djLab"]["style"]
            .as_str()
            .unwrap()
            .to_owned();
        chosen.push(style.clone());
        history.push(json!(style));
    }
    let unique: std::collections::BTreeSet<_> = chosen.iter().collect();
    assert!(chosen.iter().all(|s| s != "slam-on-the-one"), "{chosen:?}");
    assert!(chosen.windows(2).all(|p| p[0] != p[1]), "{chosen:?}");
    let wash_count = chosen
        .iter()
        .filter(|s| s.as_str() == "space-reverb-wash")
        .count();
    assert!(unique.len() >= 3, "expected >=3 distinct styles, got {chosen:?}");
    assert!(
        wash_count * 4 <= chosen.len(),
        "space-reverb-wash picked too often ({wash_count}/{}): {chosen:?}",
        chosen.len()
    );
}

#[test]
fn slam_needs_stable_grids_even_with_confident_downbeats() {
    let mut input = fixture("drop");
    input["style"] = json!("slam-on-the-one");
    assert!(plan(&input).is_some());
    for deck in ["from", "to"] {
        let mut unstable = input.clone();
        unstable[deck]["analysis"]["beat"]["stable"] = json!(false);
        assert!(plan(&unstable).is_none());
        let mut weak = input.clone();
        weak[deck]["analysis"]["beat"]["confidence"] = json!(0.48);
        assert!(plan(&weak).is_none());
    }
}

#[test]
fn avoid_back_to_back_filter_styles_on_unstable_grids() {
    let mut input = json!({
        "from": track("u9", 172.),
        "to": track("u10", 102.),
        "settings": fixture("drop")["settings"],
        "history": ["submerge-emerge", "club-vinyl-brake", "beat-gate-cut",
                    "submerge-emerge", "space-reverb-wash", "filter-stutter-drop"]
    });
    for deck in ["from", "to"] {
        let beat = &mut input[deck]["analysis"]["beat"];
        beat["stable"] = json!(false);
        beat["confidence"] = json!(0.72);
        beat["downbeatConfidence"] = json!(0.08);
        beat["jitterMs"] = json!(19);
    }
    let plan = choose(&input).expect("a non-filter alternative is available");
    let style = plan["debug"]["djLab"]["style"].as_str().unwrap();
    assert!(
        !matches!(style, "submerge-emerge" | "filter-stutter-drop"),
        "{style}"
    );
}

fn lane_at(p: &Value, deck: &str, name: &str, time: f64) -> f64 {
    let line = arr(&p["automation"])
        .iter()
        .find(|l| l["deck"] == deck && l["lane"] == name)
        .unwrap_or_else(|| panic!("missing {deck}.{name}"));
    point_value(&points(&line["points"]), time)
}

#[test]
fn classic_beatmatch_keeps_saved_id_and_original_handoff() {
    let mut input = fixture("pickup-answer");
    input["to"] = track("B", 120.);
    input["preferredStyle"] = json!("club-beatmatch-blend");
    let p = choose(&input).unwrap();
    assert_eq!(p["debug"]["djLab"]["style"], input["preferredStyle"]);
    assert_eq!(p["method"], "beatmatch_blend");
    assert!(p["djDsp"].is_null() && p["reverb"].is_null());
    let (d, swap) = (n(&p, "duration"), n(&p, "swapAt"));
    assert_eq!((d, swap), (16., 8.));
    assert_eq!(lane_at(&p, "B", "gain", 4.), 0.707);
    assert_eq!(lane_at(&p, "A", "gain", 12.), 1.);
    assert_eq!(lane_at(&p, "A", "gain", d), 0.);
    assert_eq!(lane_at(&p, "B", "high", 0.), 0.25);
    assert_eq!(lane_at(&p, "B", "mid", 0.), 0.4);
    for j in -5..=5 {
        let t = swap + j as f64 * 0.05;
        let low = lane_at(&p, "B", "low", t);
        assert!((low - (0.5 + j as f64 * 0.1)).abs() < 1e-6);
        assert!((lane_at(&p, "A", "low", t) + low - 1.).abs() < 1e-6);
    }
    input["to"]["analysis"]["key"]["camelot"] = json!("1B");
    let clash = choose(&input).unwrap();
    assert_eq!(lane_at(&clash, "B", "mid", swap - 0.5), 0.18);
    input["settings"]["eqHandoff"] = json!(false);
    let plain = choose(&input).unwrap();
    assert_eq!(arr(&plain["automation"]).len(), 2);
    for i in 0..=48 {
        let t = d * i as f64 / 48.;
        let power =
            lane_at(&plain, "A", "gain", t).powi(2) + lane_at(&plain, "B", "gain", t).powi(2);
        assert!((power - 1.).abs() < 0.006);
    }
}

#[test]
fn classic_blend_ducks_overlapping_mids() {
    let mut input = fixture("pickup-answer");
    input["to"] = track("B", 120.);
    input["preferredStyle"] = json!("club-beatmatch-blend");
    for (a, b, voice, start, end) in [
        (0.3, 0.3, 0., 0.18, 0.2),
        (0.05, 0.45, 0., 0.4, 0.45),
        (0.05, 0.45, 0.7, 0.18, 0.2),
    ] {
        input["from"]["analysis"]["curves"]["midDensity"] = json!(vec![a; 2560]);
        input["to"]["analysis"]["curves"]["midDensity"] = json!(vec![b; 2560]);
        input["from"]["analysis"]["vocalActivity"] = json!({"rate":1,"values":vec![voice; 128]});
        input["to"]["analysis"]["vocalActivity"] = json!({"rate":1,"values":vec![0.7; 128]});
        let p = choose(&input).unwrap();
        assert_eq!(lane_at(&p, "B", "mid", 0.), start);
        assert_eq!(lane_at(&p, "A", "mid", n(&p, "duration")), end);
    }
}

#[test]
fn fast_swaps_keep_the_incoming_kick_and_pump_level() {
    for &(id, case, _, _) in EXPECTED {
        if !matches!(
            id,
            "spotify-drop-lock"
                | "spotify-4bar-s-drop"
                | "spotify-zigzag-weave"
                | "cross-filter-x-swap"
                | "sidechain-pump-blend"
                | "eq-ghost-blend"
                | "half-double-gearshift"
                | "submerge-emerge"
                | "tempo-ladder-ride"
                | "teaser-stabs"
                | "double-drop"
                | "spotify-diagonal-rise"
        ) {
            continue;
        }
        let mut input = fixture(case);
        input["style"] = json!(id);
        let p = plan(&input).unwrap();
        let swap = n(&p, "swapAt");
        let delay = opt(&p, "bDelay", 0.);
        for j in 0..40 {
            let t = swap - j as f64 * 0.001;
            let a = lane_at(&p, "A", "low", t);
            let b = lane_at(&p, "B", "low", t - delay);
            assert!((a + b - 1.).abs() < 1e-6, "{id} at {t}s: {a} + {b}");
        }
        assert_eq!(lane_at(&p, "B", "low", swap - delay), 1., "{id}");
        if id == "sidechain-pump-blend" {
            assert_eq!(lane_at(&p, "A", "gain", swap), 0.82);
        }
    }
}

#[test]
fn preserved_pickups_land_on_the_same_downbeat() {
    for id in [
        "club-beatmatch-blend",
        "eq-ghost-blend",
        "submerge-emerge",
        "beat-gate-beat-first",
        "beat-gate-vocal-first",
        "spotify-bar1-takeover",
        "spotify-4bar-s-drop",
        "spotify-diagonal-rise",
        "spotify-drop-lock",
    ] {
        let mut input = fixture("pickup-answer");
        input["style"] = json!(id);
        input["settings"]["entryMode"] = json!("preserve");
        input["to"]["analysis"]["audibleStart"] = json!(1.783);
        let p = plan(&input).unwrap();
        assert_eq!(n(&p, "bEntry"), 1.783);
        let swap = n(&p, "swapAt");
        let a = n(&p, "aExit") + integrate_tempo(&points(&p["tempoA"]), swap);
        let b = n(&p, "bEntry") + integrate_tempo(&points(&p["tempoB"]), swap);
        for at in [a, b] {
            assert!((at - (at / 2.).round() * 2.).abs() < 0.002, "{id} at {at}s");
        }
    }
}

#[test]
fn cue_and_tempo_limits_apply_to_drop_and_bridge_styles() {
    let mut input = fixture("teaser");
    input["style"] = json!("tempo-ladder-ride");
    input["settings"]["maxStretchPercent"] = json!(4.);
    assert!(plan(&input).is_none());
    let mut input = fixture("drop");
    input["settings"]["maxEntrySkipSeconds"] = json!(4.);
    for &(id, _, _, _) in EXPECTED {
        input["style"] = json!(id);
        if let Some(p) = plan(&input) {
            assert!(n(&p, "bEntry") <= 4.001, "{id}: {}", p["bEntry"]);
        }
    }
}

#[test]
fn warm_entries_keep_the_first_attack_audible_without_a_hard_cut() {
    for id in [
        "slam-on-the-one",
        "space-reverb-wash",
        "club-vinyl-brake",
        "fakeout-drop-swap",
    ] {
        let mut input = fixture("drop");
        input["style"] = json!(id);
        let p = plan(&input).unwrap();
        assert_eq!(lane_at(&p, "B", "gain", 0.), 0.);
        let first = lane_at(&p, "B", "gain", 0.02);
        assert!((0.3..0.75).contains(&first), "{id}: {first}");
    }
}

#[test]
fn director_prefers_classic_for_compatible_pairs_without_a_drop() {
    let mut input = fixture("drop");
    input["to"] = track("B", 124.);
    let classic = "club-beatmatch-blend";
    assert_eq!(choose(&input).unwrap()["debug"]["djLab"]["style"], classic);
    input["history"] = json!([classic]);
    assert_ne!(choose(&input).unwrap()["debug"]["djLab"]["style"], classic);
    input["settings"]["eqHandoff"] = json!(false);
    assert!(choose(&input).is_none());
    input["preferredStyle"] = json!(classic);
    let p = choose(&input).unwrap();
    assert_eq!(p["debug"]["djLab"]["style"], classic);
    assert_eq!(arr(&p["automation"]).len(), 2);
}

#[test]
fn dj_plans_respect_the_repetition_check_on_both_decks() {
    for deck in ["from", "to"] {
        let mut input = fixture("drop");
        input["style"] = json!("club-beatmatch-blend");
        input[deck]["analysis"]["structure"]["gridCheck"]["periodHint"] =
            json!({"bpm":90,"share":0.8});
        assert!(plan(&input).is_none());
        assert!(choose(&input).is_none());
    }
}

#[test]
fn tempo_curves_land_on_measured_downbeats_after_a_pickup() {
    for (bpm, style) in [
        (124., "club-beatmatch-blend"),
        (128., "tempo-ladder-ride"),
        (60., "half-double-gearshift"),
        (240., "half-double-gearshift"),
        (124., "spotify-4bar-s-drop"),
    ] {
        let mut input = fixture("drop");
        input["to"] = track("B", bpm);
        input["to"]["analysis"]["audibleStart"] = json!(0.171);
        input["settings"]["entryMode"] = json!("preserve");
        input["style"] = json!(style);
        let p = plan(&input).unwrap();
        assert_eq!(n(&p, "bEntry"), 0.171);
        for (start, tempo, bar) in [("aExit", "tempoA", 2.), ("bEntry", "tempoB", 240. / bpm)] {
            let at = n(&p, start) + integrate_tempo(&points(&p[tempo]), n(&p, "swapAt"));
            let error = (at - (at / bar).round() * bar).abs();
            assert!(error < 0.003, "{style} {tempo}: {error}s");
        }
    }
}

#[test]
fn forced_gate_does_not_exceed_the_user_stretch_limit() {
    let mut input = fixture("teaser");
    input["style"] = json!("beat-gate-beat-first");
    input["settings"]["maxStretchPercent"] = json!(4.);
    let p = plan(&input).unwrap();
    assert!(p["beatAlign"].is_null());
    assert_eq!(p["tempoB"], json!([[0, 1]]));
    input["forced"] = json!(false);
    assert!(plan(&input).is_none());
}
