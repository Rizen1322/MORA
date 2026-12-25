//! Exact, explicitly reviewed transitions from the stable desktop profile.
//! Missing files, stale settings, ambiguous or invalid pairs use normal planning.
use super::{Store, Track};
use mora_audio::{
    arm::plan_to_armed,
    js_stringify,
    plan::{VERSION, integrate_tempo},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, fs::File, io::Read};

const SETTINGS: &[&str] = &[
    "style",
    "maxBlendSeconds",
    "maxStretchPercent",
    "entryMode",
    "maxEntrySkipSeconds",
    "loudnessTarget",
    "eqHandoff",
    "loopBridges",
    "masterTempo",
    "djPhrasing",
    "respectAlbums",
];
const GEOMETRY: &[&str] = &[
    "method",
    "aExit",
    "bEntry",
    "duration",
    "gap",
    "swapAt",
    "tempoA",
    "tempoB",
    "gainA",
    "gainB",
    "bDelay",
    "automation",
    "loopA",
    "vocalA",
    "vocalB",
    "echo",
    "voiceEcho",
    "tapeStopA",
];

fn hash(value: &Value) -> String {
    format!("{:x}", Sha256::digest(js_stringify(value)))
}
fn valid_hash(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|c| c.is_ascii_digit() || matches!(c, b'a'..=b'f'))
}
fn geometry(p: &Value) -> String {
    hash(&Value::Object(
        GEOMETRY.iter().map(|&k| (k.into(), p[k].clone())).collect(),
    ))
}

fn points(v: &Value, duration: f64, lo: f64, hi: f64) -> Option<Vec<[f64; 2]>> {
    let values = v.as_array()?;
    if !(1..=256).contains(&values.len()) {
        return None;
    }
    let mut last = -1.;
    let mut data = Vec::with_capacity(values.len());
    for point in values {
        let [x, y] = point.as_array()?.as_slice() else {
            return None;
        };
        let (x, y) = (x.as_f64()?, y.as_f64()?);
        if !(0. ..=duration + 0.001).contains(&x)
            || x <= last
            || (last < 0. && x != 0.)
            || !(lo..=hi).contains(&y)
        {
            return None;
        }
        data.push([x, y]);
        last = x;
    }
    Some(data)
}
fn fits(p: &Value, a: &Track, b: &Track, aa: &Value, bb: &Value) -> Option<()> {
    let d = p["duration"].as_f64()?;
    let exit = p["aExit"].as_f64()?;
    let entry = p["bEntry"].as_f64()?;
    if p["method"] != "beatmatch_blend"
        || !p["version"].is_string()
        || !(0.5..=64.).contains(&d)
        || !(0. ..=1.).contains(&p["confidence"].as_f64()?)
        || !(0. ..=d).contains(&p["swapAt"].as_f64()?)
        || exit < 0.
        || entry < 0.
        || p["gap"].as_f64()? != 0.
        || (!p["bDelay"].is_null() && p["bDelay"].as_f64()? != 0.)
        || !(-60. ..=24.).contains(&p["gainA"].as_f64()?)
        || !(-60. ..=24.).contains(&p["gainB"].as_f64()?)
        || [
            "vocalA",
            "vocalB",
            "echo",
            "voiceEcho",
            "tapeStopA",
            "loopB",
            "backspinA",
            "reverb",
            "djDsp",
        ]
        .iter()
        .any(|&key| !p[key].is_null())
    {
        return None;
    }
    let lanes = p["automation"].as_array()?;
    if !(2..=10).contains(&lanes.len()) {
        return None;
    }
    let mut seen = HashSet::new();
    for row in lanes {
        let deck = row["deck"].as_str()?;
        let lane = row["lane"].as_str()?;
        if !matches!(deck, "A" | "B")
            || !matches!(lane, "gain" | "low" | "mid" | "high" | "filter")
            || !seen.insert((deck, lane))
        {
            return None;
        }
        points(
            &row["points"],
            d,
            if lane == "filter" { -1. } else { 0. },
            if lane == "gain" { 2. } else { 1. },
        )?;
    }
    if !seen.contains(&("A", "gain")) || !seen.contains(&("B", "gain")) {
        return None;
    }
    let ta = if p.get("tempoA").is_some() {
        points(&p["tempoA"], d, 0.5, 2.)?
    } else {
        vec![]
    };
    let tb = points(&p["tempoB"], d, 0.5, 2.)?;
    let end_a = exit + integrate_tempo(&ta, d);
    let end_b = entry + integrate_tempo(&tb, d);
    for (start, end, t, analysis) in [(exit, end_a, a, aa), (entry, end_b, b, bb)] {
        let len = t.duration as f64;
        if !len.is_finite()
            || start < analysis["audibleStart"].as_f64().unwrap_or_default() - 0.001
            || end > len.min(analysis["audibleEnd"].as_f64().unwrap_or(len)) + 0.025
        {
            return None;
        }
    }
    let lp = &p["loopA"];
    if !lp.is_null() {
        if !lp["roll"].is_null()
            || lp["start"].as_f64()? < exit
            || lp["until"].as_f64()? > end_a + 0.001
        {
            return None;
        }
        for rate in [44100, 48000] {
            let armed = plan_to_armed(p, rate, "A", "B").ok()?;
            let mut source = mora_audio::source::Store::new(rate as f64);
            source.total = (a.duration as f64 * rate as f64).ceil() as i64;
            if !source.set_loop(Some(serde_json::from_value(armed["loopA"].clone()).ok()?)) {
                return None;
            }
        }
    }
    Some(())
}
impl Store {
    fn rejected(&self, identity: &Value) -> bool {
        for db in std::iter::once(&self.db).chain(self.legacy.iter()) {
            let Ok(mut query)=db.prepare("SELECT plan, rating, outcome FROM transition_log WHERE rating IS NOT NULL AND CASE WHEN json_valid(plan) THEN json_extract(plan,'$.debug.reviewedTransition.sourcePlanSha256') END=?1 ORDER BY id DESC") else {continue};
            let Ok(rows) = query.query_map([identity["sourcePlanSha256"].as_str()], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            }) else {
                continue;
            };
            for (p, rating, outcome) in rows.flatten() {
                let (Ok(plan), Ok(v)) = (
                    serde_json::from_str::<Value>(&p),
                    serde_json::from_str::<Value>(&outcome),
                ) else {
                    continue;
                };
                let old = &plan["debug"]["reviewedTransition"];
                if v["forced"] != true
                    && v["late"] != true
                    && old["fromHash"] == identity["fromHash"]
                    && old["toHash"] == identity["toHash"]
                    && identity["geometrySha256"] == geometry(&plan)
                {
                    return rating == "bad";
                }
            }
        }
        false
    }

    pub fn reviewed(
        &self,
        a: &Track,
        b: &Track,
        aa: &Value,
        bb: &Value,
        s: &Value,
    ) -> Option<Value> {
        if s["enabled"] != true
            || s["stemMixing"] == false
            || !aa.is_object()
            || !bb.is_object()
            || !valid_hash(&a.hash)
            || !valid_hash(&b.hash)
            || matches!(a.source, crate::library::Source::Spotify(_))
            || matches!(b.source, crate::library::Source::Spotify(_))
        {
            return None;
        }
        let artist = |t: &Track| {
            if t.album_artist.is_empty() {
                t.artist.clone()
            } else {
                t.album_artist.clone()
            }
        };
        if s["respectAlbums"] == true
            && !a.album.is_empty()
            && a.album == b.album
            && artist(a) == artist(b)
        {
            return None;
        }
        let file = File::open(self.dir.as_ref()?.join("reviewed-transitions.json")).ok()?;
        const LIMIT: u64 = 1024 * 1024;
        if !file.metadata().ok()?.is_file() {
            return None;
        }
        let mut bytes = Vec::new();
        file.take(LIMIT + 1).read_to_end(&mut bytes).ok()?;
        if bytes.len() > LIMIT as usize {
            return None;
        }
        let data: Value = serde_json::from_slice(&bytes).ok()?;
        let entries = data["entries"].as_array()?;
        if data["schema"] != "mora-reviewed-transitions-1" || entries.len() > 200 {
            return None;
        }
        let mut matching = entries
            .iter()
            .filter(|e| e["fromHash"] == a.hash && e["toHash"] == b.hash);
        let e = matching.next()?;
        let proof = &e["evidence"];
        let mut p = e["plan"].clone();
        let digest = hash(&p);
        if matching.next().is_some()
            || proof["rating"] != "good"
            || [&e["id"], &proof["reviewId"], &proof["variantId"]]
                .iter()
                .any(|v| v.as_str().is_none_or(str::is_empty))
            || !valid_hash(proof["manifestSha256"].as_str()?)
            || e["planSha256"] != digest
            || SETTINGS.iter().any(|&k| {
                let a = &e["settings"][k];
                a != &s[k] && !(a.is_number() && a.as_f64() == s[k].as_f64())
            })
        {
            return None;
        }
        fits(&p, a, b, aa, bb)?;
        let identity = json!({"id":e["id"],"fromHash":a.hash,"toHash":b.hash,"sourcePlanSha256":digest,"geometrySha256":geometry(&p),
            "sourcePlanVersion":p["version"],"reviewId":proof["reviewId"],"manifestSha256":proof["manifestSha256"],"variantId":proof["variantId"],"rating":"good"});
        if self.rejected(&identity) {
            return None;
        }
        p["id"] = json!(format!("reviewed-{}", &digest[..20]));
        p["version"] = json!(VERSION);
        p["fromTrackId"] = json!(a.id);
        p["toTrackId"] = json!(b.id);
        p["reasons"] = json!(["Сохранённый оценённый переход для этих аудиозаписей"]);
        p["debug"] = json!({"processingAllowed":true,"reviewedTransition":identity});
        Some(p)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{audio::mix_settings, library::Source};
    use std::fs;

    #[test]
    fn exact_recordings_only_and_a_later_rating_must_match_the_actual_mix() {
        let dir = tempfile::tempdir().unwrap();
        let db = Store::open(Some(dir.path().into())).unwrap();
        let path = dir.path().join("reviewed-transitions.json");
        let track = |id: &str| {
            let mut t = Track::new(id.into(), Source::File("test".into()), "Title".into());
            t.hash = id.repeat(64);
            t.duration = 60.;
            t
        };
        let (a, b) = (track("a"), track("b"));
        let settings = mix_settings(&Value::Null);
        let analysis = json!({"audibleStart":0,"audibleEnd":60});
        // Same input and expected digests as the original TypeScript reader.
        let p = json!({"id":"review-source","version":"historical","fromTrackId":"old-a","toTrackId":"old-b",
            "method":"beatmatch_blend","aExit":20,"bEntry":2,"duration":8,"swapAt":4,"gap":0,"tempoB":[[0,1]],
            "gainA":0,"gainB":0,"confidence":0.8,"reasons":[],"automation":[
                {"deck":"A","lane":"gain","points":[[0,1],[8,0]]},{"deck":"B","lane":"gain","points":[[0,0],[4,1],[8,1]]}],
            "loopA":{"start":22,"end":24,"until":28,"crossfade":0.006},"debug":{"humanScenario":{"auditionOnly":true}}});
        assert_eq!(
            hash(&p),
            "476b13e66954e9b6471807a2fd5106b56f597b5efeda4d3afe505e911485cf24"
        );
        assert_eq!(
            geometry(&p),
            "52ac0b7ef176c84bdc2c6e4978b1780735af281128b358b2d6e1936c8b0a9b19"
        );
        let e = json!({"id":"ok","fromHash":a.hash,"toHash":b.hash,"plan":p,"settings":settings,"planSha256":hash(&p),
            "evidence":{"rating":"good","reviewId":"one","variantId":"two","manifestSha256":"c".repeat(64)}});
        let write = |entries: Value| {
            fs::write(
                &path,
                json!({"schema":"mora-reviewed-transitions-1","entries":entries}).to_string(),
            )
            .unwrap()
        };
        let read = |store: &Store| store.reviewed(&a, &b, &analysis, &analysis, &settings);
        assert!(read(&db).is_none());
        write(json!([e, e]));
        assert!(read(&db).is_none());
        let mut bad = e.clone();
        bad["plan"]["bEntry"] = json!(0);
        write(json!([bad]));
        assert!(read(&db).is_none());
        bad["plan"]["loopA"]["end"] = json!(22);
        bad["planSha256"] = json!(hash(&bad["plan"]));
        write(json!([bad]));
        assert!(read(&db).is_none());
        write(json!([e]));
        let plan = read(&db).unwrap();
        assert_eq!(plan["fromTrackId"], "a");
        assert_eq!(plan["version"], VERSION);
        let mut different = plan.clone();
        different["aExit"] = json!(23);
        let mut db = db;
        for (tested, outcome) in [
            (&different, json!({})),
            (&plan, json!({"forced":true})),
            (&plan, json!({"late":true})),
        ] {
            let id = db.transition(tested, &outcome).unwrap();
            db.rate(id, Some("bad"), None).unwrap();
            assert!(read(&db).is_some());
        }
        let id = db.transition(&plan, &json!({})).unwrap();
        db.rate(id, Some("bad"), None).unwrap();
        assert!(read(&db).is_none());
        db.rate(id, Some("good"), None).unwrap();
        assert!(read(&db).is_some());
    }
}
