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
    ("club-beatmatch-blend","drop","djlab_rqxgbb","qwvykt"),
    ("club-vinyl-brake","drop","djlab_14s2wsn","177pf27"),
    ("spotify-drop-lock","drop","djlab_1sd0y9b","1qlde61"),
    ("spotify-bar1-takeover","drop","djlab_8sp6o0","1qynrws"),
    ("spotify-diagonal-rise","drop","djlab_llt30k","obl1ys"),
    ("spotify-4bar-s-drop","drop","djlab_gm1q8y","1q03mqf"),
    ("spotify-zigzag-weave","drop","djlab_1m2bpa9","1wq8xx6"),
    ("fakeout-drop-swap","drop","djlab_dmyifv","bzy0bg"),
    ("space-reverb-wash","drop","djlab_un16gj","j155zr"),
    ("cross-filter-x-swap","drop","djlab_1o8ui52","1n3r0wa"),
    ("beat-gate-cut","drop","djlab_cibv8h","e0vh8j"),
    ("beat-gate-vocal-first","drop","djlab_18ftuwh","tohf63"),
    ("beat-gate-beat-first","drop","djlab_119dzpk","zgup2a"),
    ("sidechain-pump-blend","drop","djlab_19sn4iz","tsxvjy"),
    ("double-drop","drop","djlab_7h1tu0","3ni0r6"),
    ("teaser-stabs","drop","djlab_m6isq0","z7rjb4"),
    ("slam-on-the-one","drop","djlab_1sh9ron","gjh2cn"),
    ("submerge-emerge","drop","djlab_1d2og8v","fa0lfh"),
    ("eq-ghost-blend","drop","djlab_8068e","1mv2dg"),
    ("half-double-gearshift","half","djlab_195nc7h","1eayyha"),
    ("filter-stutter-drop","drop","djlab_17gby1j","2i40i5"),
    ("tempo-ladder-ride","teaser","djlab_18sqff3","1hf17ie"),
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
