//! Native transition selection. Render checks may reject a technical failure,
//! but never replace the planner's geometry with an unrelated audition.
use super::{engine, pcm::Pcm};
use mora_audio::plan::{
    CREATIVE_STYLES, dj, fnv1a, has_material_mix_regression, plan, rating_bias,
};
use serde_json::{Value, json};
use std::time::{Duration, Instant};

fn n(v: &Value, key: &str) -> f64 {
    v[key].as_f64().unwrap_or_default()
}
fn candidate<'a>(plan: &'a Value, group: &str) -> &'a Value {
    let debug = &plan["debug"];
    debug[group]["candidates"]
        .as_array()
        .and_then(|cs| cs.iter().find(|c| c["name"] == debug["fullMix"]["this"]))
        .unwrap_or(&Value::Null)
}
fn cost(p: &Value) -> f64 {
    n(&candidate(p, "fullMix")["cost"], "total") - n(candidate(p, "ratingFeedback"), "bias")
}
fn winner(plans: &[Value], metrics: &[Value]) -> usize {
    let base = &plans[0];
    let bm = &metrics[0];
    if bm.is_null() {
        return 0;
    }
    let score = |i: usize| cost(&plans[i]) + n(&metrics[i], "cost");
    let mut best = 0;
    for (i, p) in plans.iter().enumerate().skip(1) {
        let m = &metrics[i];
        let flexible = [base, p].iter().any(|plan| {
            !plan["debug"]["humanScenario"].is_null()
                || !plan["debug"]["creativeSelection"].is_null()
        });
        let duration = if flexible {
            0.5..=64.
        } else {
            0.75 * n(base, "duration")..=1.25 * n(base, "duration") + 0.5
        };
        if m.is_null()
            || candidate(p, "fullMix")["automaticEligible"] == false
            || p["debug"]["humanScenario"]["auditionOnly"] == true
            || has_material_mix_regression(
                &candidate(base, "fullMix")["cost"],
                &candidate(p, "fullMix")["cost"],
            )
            || !duration.contains(&n(p, "duration"))
            || n(m, "underruns") > n(bm, "underruns")
            || n(m, "dipLU") < n(bm, "dipLU") - 2.
            || n(m, "bumpLU") > (n(bm, "bumpLU") + 0.5).max(1.5)
            || n(m, "limiterDb") > (n(bm, "limiterDb") + 0.5).max(2.5)
            || n(m, "flams") > (n(bm, "flams") + 4.).max(n(bm, "flams") * 1.5)
            || n(m, "lowHoleSeconds") > n(bm, "lowHoleSeconds") + 0.5
        {
            continue;
        }
        if score(i) < score(best) {
            best = i
        }
    }
    let p = &plans[best];
    let m = &metrics[best];
    let cleaner = cost(p) <= cost(base) + 0.1
        && n(bm, "flams") >= 4.
        && n(m, "flams") <= 0.6 * n(bm, "flams")
        && n(m, "flams") / n(p, "duration").max(1.)
            < n(bm, "flams") / n(base, "duration").max(1.) * 0.7
        && n(m, "dipLU") >= n(bm, "dipLU") - 0.5
        && n(m, "bumpLU") <= n(bm, "bumpLU") + 0.25
        && n(m, "limiterDb") <= n(bm, "limiterDb") + 0.25
        && n(m, "lowHoleSeconds") <= n(bm, "lowHoleSeconds") + 0.1;
    if score(best) < score(0) - if cleaner { 0.05 } else { 0.15 } {
        best
    } else {
        0
    }
}
fn checked(mut plans: Vec<Value>, a: &Pcm, b: &Pcm, position: f64) -> Value {
    if plans.len() == 1 {
        return plans.remove(0);
    }
    let deadline = Instant::now() + Duration::from_millis(1500);
    let mut metrics = Vec::new();
    for p in &plans {
        if n(p, "aExit") - position < 2. || Instant::now() >= deadline {
            break;
        }
        match engine::measure(p, a, b, deadline) {
            Ok(m) => metrics.push(m),
            Err(_) => break,
        }
    }
    if metrics.len() != plans.len() {
        let mut p = plans.remove(0);
        p["debug"]["renderCheck"] = json!({"policy":"render-finalists-3","skipped":if Instant::now()>=deadline{"render-timeout"}else{"pcm-not-ready"}});
        return p;
    }
    let idx = winner(&plans, &metrics);
    let rated:Vec<_>=plans.iter().zip(metrics).map(|(p,m)|json!({"name":p["id"],"method":p["method"],"duration":p["duration"],"musicalCost":cost(p),"metrics":m})).collect();
    let mut p = plans.swap_remove(idx);
    p["debug"]["renderCheck"] =
        json!({"policy":"render-finalists-3","margin":0.15,"selected":p["id"],"candidates":rated});
    if idx != 0 {
        p["id"] = json!(format!("{}_render", p["id"].as_str().unwrap_or_default()));
        if let Some(reasons) = p["reasons"].as_array_mut() {
            reasons.push(json!("проверка рендером: выбран вариант с меньшим суммарным музыкальным и техническим риском"))
        }
    }
    p
}

fn creative(input: &mut Value, base: &Value) -> Option<Value> {
    let s = &input["settings"];
    let preferred = input["preferredStyle"].is_string();
    if s["enabled"] != true
        || (!preferred
            && (s["djPhrasing"] == false
                || s["eqHandoff"] == false
                || s["entryMode"] == "preserve"
                || s["style"] == "smooth"))
        || base["debug"]["processingAllowed"] == false
        || !base["debug"]["reviewedTransition"].is_null()
        || !base["vocalA"].is_null()
        || !base["vocalB"].is_null()
        || !matches!(
            base["method"].as_str()?,
            "crossfade"
                | "beatmatch_blend"
                | "echo_out"
                | "drop_mix"
                | "tempo_bridge"
                | "phrase_cut"
        )
    {
        return None;
    }
    let bias = |v: &Value, p: &Value| {
        if v["feedback"].is_null() {
            0.
        } else {
            n(
                &rating_bias(
                    &v["feedback"],
                    p,
                    &v["from"]["analysis"],
                    &v["to"]["analysis"],
                ),
                "bias",
            )
        }
    };
    let floor = bias(input, base).min(0.);
    if let Some(mut p) = dj::choose(input).filter(|p| preferred || bias(input, p) >= floor) {
        p["debug"]["creativeSelection"] = json!({"policy":"dj-lab-director-1","baseline":base["id"],"style":p["debug"]["djLab"]["style"]});
        return Some(p);
    }
    let seed = u32::from_str_radix(
        &fnv1a(&format!(
            "{}|{}|creative-selection-1",
            input["from"]["id"].as_str()?,
            input["to"]["id"].as_str()?
        )),
        36,
    )
    .ok()?;
    if seed % 3 == 0 {
        return None;
    }
    input["mode"] = json!("creative");
    let mut suitable = vec![];
    for (id, _, _) in CREATIVE_STYLES {
        input["style"] = json!(id);
        let p = plan(input).ok()?;
        if !p.is_null() && bias(input, &p) >= floor {
            suitable.push(p)
        }
    }
    if suitable.is_empty() {
        return None;
    }
    let names: Vec<_> = suitable.iter().map(|p| p["id"].clone()).collect();
    let mut selected = suitable.swap_remove((seed / 3) as usize % suitable.len());
    selected["debug"]["creative"]["experimental"] = json!(false);
    selected["debug"]["creativeSelection"] =
        json!({"policy":"creative-selection-1","baseline":base["id"],"candidates":names});
    Some(selected)
}

fn requested(input: &mut Value) -> Option<Value> {
    let preferred = input["preferredStyle"].is_string();
    if input["settings"]["enabled"] != true
        || input["settings"]["mixOnNext"] == false
        || (!preferred && input["settings"]["djPhrasing"] == false)
    {
        return None;
    }
    let position = n(input, "position");
    let mut try_dj = |target: f64| {
        input["preferredHandoffA"] = json!(target);
        dj::choose(input)
            .filter(|p| !preferred || p["debug"]["djLab"]["style"] == input["preferredStyle"])
    };
    let mut p = try_dj(position + 4.)?;
    let exit = n(&p, "aExit");
    if exit < position - 0.25 {
        p = try_dj(position + 5.5 + (position - exit))?;
    }
    if !(position - 0.25..=position + 12.).contains(&n(&p, "aExit")) {
        return None;
    }
    p["debug"]["requested"] = json!(true);
    p["debug"]["mixNow"] = json!(true);
    Some(p)
}

// A progressive deck reports a provisional end to the renderer. Never use
// that sentinel for planning. Near the end of A a duration-only transition
// may use the committed prefix of B, without seeking beyond its buffer.
pub(super) fn buffered(
    tracks: [&super::Track; 2],
    pcm: [&Pcm; 2],
    settings: &Value,
    pos: f32,
    requested: bool,
) -> Option<Result<Value, String>> {
    let [a, b] = pcm;
    let duration = a.buffered_seconds();
    let ready = b.buffered_seconds();
    if !requested
        && (a.growing()
            || duration - f64::from(pos) > n(settings, "fallbackSeconds").clamp(4., 32.) + 2.)
    {
        return None;
    }
    // The mixer's maximum initial read is 3 s at 1.15x plus 4096 frames.
    // A user skip uses a 400 ms fade and a shorter pre-roll.
    if b.growing() && ready < if requested { 1.8 } else { 4. } {
        return None;
    }
    let from = super::planner_track(tracks[0], duration);
    let to = super::planner_track(tracks[1], ready);
    Some(plan(
        &json!({"from":from,"to":to,"settings":settings,"mode":if requested{"skip"}else{"normal"},"position":pos}),
    ))
}

pub fn choose(mut input: Value, a: &Pcm, b: &Pcm) -> Result<Value, String> {
    if input["from"]["analysis"].is_null() || input["to"]["analysis"].is_null() {
        return plan(&input);
    }
    if input["mode"] == "requested"
        && let Some(p) = requested(&mut input)
    {
        return Ok(p);
    }
    if input["mode"] != "normal" {
        return plan(&input);
    }
    input["mode"] = json!("finalists");
    let Value::Array(mut plans) = plan(&input)? else {
        return Err(crate::i18n::tr("Нет вариантов перехода", "No transition options").into());
    };
    if plans.is_empty() {
        return Err(crate::i18n::tr("Пустой план перехода", "Empty transition plan").into());
    }
    if let Some(p) = creative(&mut input, &plans[0]) {
        if input["preferredStyle"].is_string()
            && p["debug"]["djLab"]["style"] == input["preferredStyle"]
        {
            return Ok(p);
        }
        plans.insert(0, p)
    }
    Ok(checked(plans, a, b, n(&input, "position")))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn automatic_and_requested_blends_respect_eq_and_the_saved_style() {
        let style = "club-beatmatch-blend";
        let track = |id| {
            let down: Vec<_> = (0..64).step_by(2).collect();
            json!({"id":id, "mixingAllowed":true, "duration":64, "analysis":{
                "duration":64, "audibleStart":0, "audibleEnd":64, "bodyRmsDb":-16,
                "beat":{"period":0.5,"bpm":120,"confidence":0.95,"downbeatConfidence":0.9,
                    "stable":true,"jitterMs":2,"downbeats":down},
                "curves":{"rate":1,"rmsDb":vec![-16;64],"lowDb":vec![-19;64],
                    "midDb":vec![-22;64],"highDb":vec![-24;64],"midDensity":vec![0.1;64]}
            }})
        };
        let mut input = json!({"from":track("A"), "to":track("B"), "position":12,
            "settings":{"enabled":true,"eqHandoff":false,"maxBlendSeconds":32,"maxStretchPercent":12}});
        let base = json!({"method":"beatmatch_blend"});
        assert!(creative(&mut input, &base).is_none());
        assert!(requested(&mut input).is_none());
        input["preferredStyle"] = json!(style);
        for p in [creative(&mut input, &base), requested(&mut input)] {
            let p = p.unwrap();
            assert_eq!(p["debug"]["djLab"]["style"], style);
            assert_eq!(p["automation"].as_array().unwrap().len(), 2);
        }
        input["settings"]["disabledDjStyles"] = json!([style]);
        assert!(requested(&mut input).is_none());
    }

    #[test]
    fn render_only_changes_winner_inside_musical_and_technical_limits() {
        let base = json!({"duration":10,"debug":{}});
        let a = json!({"cost":0.8,"limiterDb":1.5});
        let b = json!({"cost":0.1,"limiterDb":1.});
        let select = |p: Value, m: Value| winner(&[base.clone(), p], &[a.clone(), m]);
        assert_eq!(select(base.clone(), b.clone()), 1);
        assert_eq!(select(json!({"duration":19}), b.clone()), 0);
        assert_eq!(select(base.clone(), json!({"cost":0.7})), 0);
        assert_eq!(select(base.clone(), json!({"cost":0.1,"underruns":1})), 0);
        assert_eq!(select(base.clone(), json!({"cost":0.1,"limiterDb":3.})), 0);
    }
}
