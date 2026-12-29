//! DJ Lab transition planner. Validate and measure the pair once, then try
//! compatible styles before letting the director rank their automation.
use super::{common::*, grid_trust, normalization_gain, tempo_relation};
use serde_json::{Value, json};

mod automation;
mod deck;
mod director;
mod strong;
mod styles;
use automation::*;
use deck::Deck;
pub use director::choose;
use strong::{Entry, Strong};
pub use styles::STYLES;

mod accents;
mod blend;
mod bridge;
mod cuts;
mod drops;
mod gate;

struct Pair<'a> {
    a: Deck<'a>,
    b: Deck<'a>,
    settings: &'a Value,
    preferred: Option<f64>,
    max_skip: f64,
    max_blend: f64,
    ratio: f64,
    multiple: f64,
    stretch: f64,
    key: Value,
}
impl<'a> Pair<'a> {
    fn new(input: &'a Value) -> Option<Self> {
        let settings = &input["settings"];
        let max_blend = n(settings, "maxBlendSeconds");
        if settings["enabled"] != true || !max_blend.is_finite() || max_blend <= 0. {
            return None;
        }
        let a = Deck::new(&input["from"], settings)?;
        let b = Deck::new(&input["to"], settings)?;
        let max_skip = if settings["entryMode"] == "preserve" {
            0.
        } else {
            opt(settings, "maxEntrySkipSeconds", 45.)
        };
        let preferred = input["preferredHandoffA"].as_f64();
        let rel = tempo_relation(a.bpm, b.bpm);
        let compat = camelot_compatibility(a.key(), b.key());
        let key = json!({"a":a.key(),"b":b.key(),"compatibility":compat["score"],"label":compat["label"]});
        Some(Self {
            a,
            b,
            settings,
            preferred,
            max_skip,
            max_blend,
            ratio: n(&rel, "ratio"),
            multiple: n(&rel, "m"),
            stretch: n(&rel, "stretchPercent"),
            key,
        })
    }
    fn handoffs(&self, lead: f64, tail: f64) -> Vec<f64> {
        self.a.handoffs(lead, tail, self.preferred)
    }
    fn locked_entry(&self, bars: f64, matched: bool) -> Option<(Entry, Glide, f64)> {
        let ratio = if matched { self.ratio } else { 1. };
        let len = bars * self.a.bar() * ratio;
        if len + 2. >= self.b.end - self.b.start {
            return None;
        }
        let cue = self.b.entry(len, self.max_skip)?;
        let pickup = if matched { cue.pickup / ratio } else { 0. };
        let g = Glide::with_pickup(bars, self.a.beat, ratio, pickup);
        if g.duration > self.max_blend.min(48.) || cue.entry + g.span * ratio > self.b.end {
            return None;
        }
        let t = self.handoffs(g.span, 0.05).into_iter().next()?;
        Some((cue, g, t))
    }
    fn conf_a(&self) -> f64 {
        n(&self.a.an["beat"], "downbeatConfidence")
    }
    fn conf_b(&self) -> f64 {
        n(&self.b.an["beat"], "downbeatConfidence")
    }
    fn entry_info(&self, start: f64, arrival: f64, confidence: f64) -> Value {
        json!({"kind":if start>self.b.start+0.1{"section"}else{"start"},
            "skippedSeconds":r3(start-self.b.start),"arrivalTime":r3(arrival),"confidence":r3(confidence)})
    }
    fn cue(&self, entry: Entry) -> Value {
        self.entry_info(entry.entry, entry.first, self.conf_b())
    }
    fn tail(&self) -> f64 {
        r3((6. * self.b.beat).clamp(2.2, 4.5))
    }
    fn lead(&self, min: f64, max: f64) -> f64 {
        let bar = self.a.bar();
        let mut bars = 2.;
        while bars * bar < min && bars < 4. {
            bars += 1.
        }
        while bars * bar > max && bars > 1. {
            bars -= 1.
        }
        r3(bars * bar)
    }

    #[allow(clippy::too_many_arguments)]
    fn base(
        &self,
        style: &str,
        method: &str,
        exit: f64,
        entry: f64,
        duration: f64,
        swap: f64,
        delay: Option<f64>,
    ) -> Value {
        let (_, category, name, description) = STYLES.iter().find(|f| f.0 == style).unwrap();
        let a = &self.a;
        let b = &self.b;
        let revision = match style {
            "club-beatmatch-blend" if self.settings["eqHandoff"] == false => {
                "djlab-classic-flat-v1"
            }
            "club-beatmatch-blend" => "djlab-classic-v1",
            id if id.starts_with("spotify-") => "djlab-spotify-v2",
            "double-drop"
            | "teaser-stabs"
            | "cross-filter-x-swap"
            | "sidechain-pump-blend"
            | "eq-ghost-blend"
            | "submerge-emerge"
            | "half-double-gearshift"
            | "tempo-ladder-ride"
            | "slam-on-the-one"
            | "club-vinyl-brake"
            | "space-reverb-wash"
            | "fakeout-drop-swap" => "djlab-v7",
            "beat-gate-cut" => "djlab-v5",
            "filter-stutter-drop" | "beat-gate-vocal-first" | "beat-gate-beat-first" => "djlab-v4",
            _ => "djlab-v3",
        };
        let key = format!(
            "{revision}|{}|{}|{style}|{}|{}|{}|{}|{}",
            a.id(),
            b.id(),
            r3(exit),
            r3(entry),
            r3(duration),
            a.gain,
            b.gain
        );
        let mut p = json!({"id":format!("djlab_{}",fnv1a(&key)),"version":VERSION,
            "fromTrackId":a.id(),"toTrackId":b.id(),"method":method,"confidence":0.8,
            "reasons":[description],"aExit":r3(exit),"bEntry":r3(entry),"duration":r3(duration),
            "gap":0,"swapAt":r3(swap.clamp(0.,duration)),"tempoB":[[0,1]],"automation":[],
            "gainA":a.gain,"gainB":b.gain,"keyInfo":self.key,
            "debug":{"processingAllowed":true,"djLab":{"style":style,"name":name,"category":category}}});
        if let Some(t) = delay {
            p["bDelay"] = json!(r3(t.clamp(0., duration)))
        }
        p
    }
    fn align(&self, p: &mut Value, g: &Glide, beats: f64, t: f64) {
        g.apply(p);
        p["beatAlign"] = json!({"bpmA":self.a.bpm,"bpmB":self.b.bpm,"relation":self.multiple,
            "ratio":round(self.ratio*1e5)/1e5,"stretchPercent":round(self.stretch*100.)/100.,
            "overlapBeats":beats,"phraseAligned":arr(&self.a.an["phrases"]).iter().any(|v|(num(v)-t).abs()<=0.08),
            "glide":g.active()});
    }
    fn style(&self, id: &str, forced: bool) -> Option<Value> {
        let relaxed = matches!(
            id,
            "space-reverb-wash"
                | "submerge-emerge"
                | "slam-on-the-one"
                | "club-vinyl-brake"
                | "beat-gate-cut"
                | "beat-gate-vocal-first"
                | "beat-gate-beat-first"
                | "filter-stutter-drop"
                | "riser-tension-hijack"
        );
        if !relaxed && !(self.a.strict && self.b.strict) {
            return None;
        }
        match id {
            "club-beatmatch-blend"
            | "cross-filter-x-swap"
            | "sidechain-pump-blend"
            | "eq-ghost-blend"
            | "phrase-bass-relay" => self.blend(id),
            "double-drop" => self.double_drop(),
            "teaser-stabs" => self.teaser(),
            "submerge-emerge" | "half-double-gearshift" | "tempo-ladder-ride" => self.bridge(id),
            "filter-stutter-drop" | "riser-tension-hijack" => self.buildup(id),
            "spotify-drop-lock"
            | "spotify-bar1-takeover"
            | "spotify-diagonal-rise"
            | "spotify-4bar-s-drop"
            | "spotify-zigzag-weave" => self.drop_mix(id),
            "space-reverb-wash" | "beat-gate-cut" => self.gate_or_wash(id),
            "beat-gate-vocal-first" | "beat-gate-beat-first" => self.staggered(id, forced),
            "dry-phrase-cut" | "pickup-answer-cut" => self.phrase(id),
            "slam-on-the-one" => self.slam(),
            "club-vinyl-brake" => self.vinyl(),
            "fakeout-drop-swap" => self.fakeout(),
            _ => None,
        }
    }
}

fn finish(mut p: Value, lanes: Lanes, confidence: f64) -> Option<Value> {
    p["automation"] = Value::Array(lanes.list);
    p["confidence"] = json!(confidence);
    Some(p)
}

pub fn plan(input: &Value) -> Option<Value> {
    Pair::new(input)?.style(s(input, "style"), input["forced"] == true)
}

#[cfg(test)]
mod tests;
