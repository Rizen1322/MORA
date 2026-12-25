//! Translate a planner result (seconds) to the mixer's frame clock.
//! This is the native equivalent of packages/core/src/engine/arm.ts.
use serde_json::{Value, json};

const LANES: [&str; 11] = [
    "gain",
    "low",
    "mid",
    "high",
    "echo",
    "voiceEcho",
    "filter",
    "reverb",
    "midPocket",
    "gate",
    "riser",
];

pub fn plan_to_armed(plan: &Value, sr: u32, from: &str, to: &str) -> Result<Value, String> {
    let frames = |s: f64| (s * sr as f64).round() as i64;
    let f = |v: &Value| v.as_f64().map(frames).ok_or("Missing transition time");
    let points = |v: &Value, delay: bool| -> Result<Value, String> {
        let mut out = vec![];
        for point in v.as_array().ok_or("Missing automation")? {
            let time = f(&point[0])?;
            let value = if delay {
                json!(f(&point[1])?)
            } else {
                point[1].clone()
            };
            out.push(json!([time, value]));
        }
        Ok(Value::Array(out))
    };
    let mut out = json!({
        "planId":plan["id"], "method":plan["method"],"fromToken":from,"toToken":to,
        "triggerFrame":f(&plan["aExit"])?,"entryFrame":f(&plan["bEntry"])?,
        "durationFrames":f(&plan["duration"])?.max(1),"gapFrames":f(&plan["gap"])?,
        "swapFrame":f(&plan["swapAt"])?,"tempoB":points(&plan["tempoB"],false)?,
        "djDsp":plan["djDsp"]
    });
    if let Some(delay) = plan["bDelay"].as_f64() {
        out["bDelayFrames"] = json!(frames(delay));
    }
    for key in ["tempoA", "vocalA", "vocalB"] {
        if !plan[key].is_null() {
            out[key] = points(&plan[key], false)?;
        }
    }
    let mut lanes = vec![];
    for l in plan["automation"].as_array().ok_or("Missing lanes")? {
        let lane = LANES
            .iter()
            .position(|name| l["lane"] == *name)
            .ok_or("Unknown automation lane")?;
        lanes.push(json!({"deck":l["deck"],"lane":lane,"points":points(&l["points"],false)?}));
    }
    out["lanes"] = Value::Array(lanes);
    for key in ["loopA", "loopB", "tapeStopA", "backspinA"] {
        let effect = &plan[key];
        if effect.is_null() {
            continue;
        }
        let start = f(&effect["start"])?;
        let mut data =
            json!({"start":start,"end":f(&effect["end"])?,"fade":f(&effect["crossfade"])?.max(1)});
        for k in ["equalPower", "release", "curve", "maxSpeed"] {
            if let Some(value) = effect.get(k) {
                data[k] = value.clone()
            }
        }
        if key.starts_with("loop") {
            data["until"] = json!(f(&effect["until"])?);
            if let Some(t) = effect["minRollSeconds"].as_f64() {
                data["minRollFrames"] = json!(frames(t))
            }
            if let Some(roll) = effect["roll"].as_array().filter(|v| !v.is_empty()) {
                // Quantize only once so each halving keeps an integral seam.
                let origin = effect["start"].as_f64().ok_or("Missing loop start")?;
                let seconds = effect["end"].as_f64().ok_or("Missing loop end")? - origin;
                if seconds <= 0. || roll.len() > 24 {
                    return Err("Invalid roll length".into());
                }
                let grid = 2f64.powi(roll.len() as i32);
                let length = (seconds * sr as f64 / grid).round() * grid;
                let offset = |t: f64| ((t - origin) / seconds * length).round() as i64;
                let mut steps = vec![];
                for step in roll {
                    let at = step["at"].as_f64().ok_or("Missing roll position")?;
                    let len = step["length"].as_f64().ok_or("Missing roll length")?;
                    steps.push(
                        json!({"at":start+offset(at),"length":(len/seconds*length).round() as i64}),
                    );
                }
                data["roll"] = Value::Array(steps);
                data["end"] = json!(start + length as i64);
                data["until"] =
                    json!(start + offset(effect["until"].as_f64().ok_or("Missing loop end")?));
            }
        }
        out[key] = data;
    }
    for key in ["echo", "voiceEcho"] {
        let echo = &plan[key];
        if echo.is_null() {
            continue;
        }
        out[format!("{key}DelayFrames")] = json!(f(&echo["delay"])?);
        out[format!("{key}Feedback")] = echo["feedback"].clone();
        if let Some(clear) = echo["clearAt"].as_f64() {
            if (0.0..=plan["duration"].as_f64().unwrap_or_default()).contains(&clear) {
                out[format!("{key}ClearFrame")] = json!(frames(clear));
            } else if key == "echo" {
                return Err("Invalid echo clear time".into());
            }
        }
    }
    let echo = &plan["echo"];
    if let Some(delay) = echo.get("delayPoints") {
        out["echoDelayPointsFrames"] = points(delay, true)?
    }
    for (name, target) in [
        ("width", "echoWidth"),
        ("lowpassHz", "echoLowpassHz"),
        ("interp", "echoInterp"),
        ("saturation", "echoSaturation"),
        ("sidechainDuck", "echoSidechainDuck"),
    ] {
        if let Some(v) = echo.get(name) {
            out[target] = v.clone()
        }
    }
    if plan["reverb"].is_object() {
        let mut reverb = plan["reverb"].clone();
        for (src, dest) in [("freezeAt", "freezeFrame"), ("clearAt", "clearFrame")] {
            if let Some(t) = reverb[src].as_f64() {
                reverb[dest] = json!(frames(t));
            }
        }
        out["reverb"] = reverb;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mixer::Mixer;
    fn plan() -> Value {
        json!({"id":"p","method":"crossfade","aExit":10.25,"bEntry":0.4,"gap":0,
            "duration":4,"swapAt":2,"tempoB":[[0,1.05],[4,1]],"bDelay":0.25,
            "automation":[{"deck":"A","lane":"filter","points":[[0,0],[4,1]]}],
            "reverb":{"decay":1.5,"freezeAt":1.3,"clearAt":3.8},
            "echo":{"delay":0.5,"feedback":0.3,"delayPoints":[[0,0.5],[1.5,0.25]]}})
    }
    #[test]
    fn converts_lane_effects_and_time_at_device_rates() {
        for sr in [44100, 48000, 96000] {
            let armed = plan_to_armed(&plan(), sr, "A", "B").unwrap();
            assert_eq!(armed["lanes"][0]["lane"], 6);
            assert_eq!(
                armed["echoDelayPointsFrames"][1],
                json!([sr * 3 / 2, sr / 4])
            );
            assert_eq!(armed["reverb"]["freezeFrame"], sr * 13 / 10);
            assert_eq!(armed["triggerFrame"], sr * 41 / 4);
            Mixer::new(sr)
                .unwrap()
                .command(&json!({"cmd":"arm","transition":armed}))
                .unwrap();
        }
    }
    #[test]
    fn loop_seams_halve_without_drift() {
        let mut p = plan();
        p["loopA"] = json!({"start":10.1,"end":10.5834,"until":11.0668,"crossfade":0.01,
        "roll":[{"at":10.5834,"length":0.2417},{"at":10.8251,"length":0.12085}]});
        let a = plan_to_armed(&p, 44100, "A", "B").unwrap();
        let l = &a["loopA"];
        let len = l["end"].as_i64().unwrap() - l["start"].as_i64().unwrap();
        assert_eq!(l["roll"][0]["at"], l["end"]);
        assert_eq!(l["roll"][1]["length"].as_i64().unwrap() * 4, len);
        p["automation"][0]["lane"] = json!("bad");
        assert!(plan_to_armed(&p, 44100, "A", "B").is_err());
    }
}
