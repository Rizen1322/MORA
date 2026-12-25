use super::*;

impl Pair<'_> {
    pub(super) fn bridge(&self, id: &str) -> Option<Value> {
        let (a, b) = (&self.a, &self.b);
        let max = self.max_blend.min(48.);
        let limit = n(self.settings, "maxStretchPercent");
        let submerge = id == "submerge-emerge";
        let gear = id == "half-double-gearshift";
        if gear {
            if !matches!(self.multiple, 0.5 | 2.) || self.stretch > limit.min(12.) {
                return None;
            }
        } else if !submerge && (self.multiple != 1. || self.stretch <= 4. || self.stretch > 14.) {
            return None;
        }
        for bars in [8., 4.] {
            if submerge && (bars != 4. || self.stretch > limit.min(10.)) {
                continue;
            }
            let native = bars * a.bar();
            let len = native * self.ratio;
            if native / ((1. + 1. / self.ratio) / 2.) > max || len + 2. >= b.end - b.start {
                continue;
            }
            let Some(c) = b.entry(len, self.max_skip) else {
                continue;
            };
            let Some(t) = self
                .handoffs(native, 0.05)
                .into_iter()
                .find(|&x| x - native >= a.start + 0.02 && x - native + native <= a.end)
            else {
                continue;
            };
            let g = Glide::new(bars, a.beat, self.ratio);
            let (d, swap, beat) = (g.duration, g.swap, g.beat);
            let mut p = self.base(
                id,
                if submerge {
                    "beatmatch_blend"
                } else {
                    "tempo_bridge"
                },
                t - native,
                c.entry,
                d,
                swap,
                Some(0.),
            );
            self.align(&mut p, &g, bars * 4., t);
            p["entrySelection"] = self.cue(c);
            p["djDsp"] = json!({"clubCrossoverHz":250,"monoBassBelowHz":120,"softClipMaster":true});
            let mut l = Lanes::new(d, 0.);
            if submerge || gear {
                l.set("A", "gain", smooth(swap, d, cos_down))
            } else {
                let mut gain = vec![[0., 1.]];
                gain.extend(smooth(swap, d, |u| 0.88 * cos_down(u)));
                l.set("A", "gain", gain)
            }
            l.set("B", "gain", smooth(0., swap.min(2. * a.bar()), sin_up));
            l.snap(swap, beat, 0.03);
            if submerge {
                p["djDsp"]["filterQ"] = json!({"A":1.75,"B":1.55});
                p["djDsp"]["sidechainDuckA"] = json!({"depth":0.30,"releaseMs":95});
                p["reverb"] = json!({"decay":0.84,"highpassHz":200,"damp":0.34,"sidechainDuck":0.28,"clearAt":d});
                let fast = r3(swap * 0.35);
                let mut f = smooth(0., fast, |u| -0.48 * smoothstep(u));
                f.extend(smooth(fast, swap, |u| -0.48 - 0.34 * smoothstep(u)));
                f.extend(smooth(swap, d, |u| -0.82 - 0.08 * smoothstep(u)));
                l.set("A", "filter", f);
                let mut rev = smooth(0., swap, |u| 0.52 * smoothstep(u));
                rev.extend(smooth(swap, d, |u| 0.52 * (1. - smoothstep(u))));
                l.set("A", "reverb", rev);
                l.set(
                    "B",
                    "filter",
                    smooth(g.time(native / 3.), d.min(swap + 4. * beat), |u| {
                        -0.77 * (1. - smoothstep(u))
                    }),
                );
                l.set(
                    "A",
                    "midPocket",
                    smooth((swap - 2. * beat).max(0.), d.min(swap + beat), |u| {
                        0.65 * smoothstep(u)
                    }),
                );
                return finish(p, l, 0.83);
            }
            p["djDsp"]["sidechainDuckA"] = json!({"depth":if gear{0.30}else{0.35},"releaseMs":110});
            if gear {
                p["djDsp"]["filterQ"] = json!({"A":1.35});
                l.set("A", "filter", smooth(swap, d, |u| 0.35 * smoothstep(u)));
            } else {
                p["djDsp"]["filterQ"] = json!({"A":1.35,"B":1.15});
                p["reverb"] = json!({"decay":0.82,"highpassHz":260,"damp":0.34,"freezeAt":swap,"sidechainDuck":0.28,"clearAt":d});
                let mut f = smooth(0., swap, |u| 0.24 * smoothstep(u));
                f.extend(smooth(swap, d, |u| 0.24 + 0.24 * smoothstep(u)));
                l.set("A", "filter", f);
                let mut rev = smooth(0., swap, |u| 0.08 + 0.44 * smoothstep(u));
                rev.push([d.min(swap + 0.04), 0.]);
                l.set("A", "reverb", rev);
                let mut f = smooth(0., swap, |u| -0.48 + 0.34 * smoothstep(u));
                f.extend(smooth(swap, d.min(swap + 1.5 * beat), |u| {
                    -0.14 * (1. - smoothstep(u))
                }));
                l.set("B", "filter", f);
            }
            let (hi, lo) = if gear { (0.55, 0.55) } else { (0.5, 0.6) };
            l.set(
                "B",
                "high",
                smooth(0., swap, |u| hi + (1. - hi) * smoothstep(u)),
            );
            l.set("A", "high", smooth(swap, d, |u| 1. - lo * smoothstep(u)));
            l.set(
                "B",
                "mid",
                smooth(0., swap, |u| 0.65 + 0.35 * smoothstep(u)),
            );
            l.set(
                "A",
                "midPocket",
                smooth((swap - beat).max(0.), d.min(swap + beat), |u| {
                    0.72 * smoothstep(u)
                }),
            );
            return finish(
                p,
                l,
                if gear {
                    0.86
                } else {
                    r3(0.82 + 0.04 * n(&self.key, "compatibility"))
                },
            );
        }
        if !submerge {
            return None;
        }
        let tail = r3((2. * b.bar()).clamp(2.8, 5.4));
        let c = b.entry(tail, self.max_skip)?;
        let pre = r3(r3((2. * a.bar()).clamp(2.6, 5.)).max(c.pickup + a.beat));
        let delay = r3(pre - c.pickup);
        let d = r3((pre + 0.8 * b.beat).max(delay + c.pickup + tail));
        if d > max || c.entry + d - delay > b.end {
            return None;
        }
        let t = self
            .handoffs(pre, 0.05)
            .into_iter()
            .find(|&t| t - pre >= a.start + 0.02 && t - pre + pre <= a.end)?;
        let mut p = self.base(id, "crossfade", t - pre, c.entry, d, pre, Some(delay));
        p["djDsp"] = json!({"clubCrossoverHz":250,"monoBassBelowHz":120,"filterQ":{"A":1.35,"B":1.35},"sidechainDuckA":{"depth":0.30,"releaseMs":95},"softClipMaster":true});
        p["entrySelection"] = self.cue(c);
        let mut l = Lanes::new(d, delay);
        let start = (pre - 1.5 * a.beat).max(0.);
        l.set(
            "A",
            "gain",
            smooth(start, pre + (0.6 * a.beat).min(0.6), cos_down),
        );
        l.set("A", "low", smooth(start, pre, |u| 1. - smoothstep(u)));
        l.set("A", "filter", smooth(0., pre, |u| -0.82 * smoothstep(u)));
        l.set(
            "A",
            "midPocket",
            smooth((pre - 2. * a.beat).max(0.), pre, |u| 0.65 * smoothstep(u)),
        );
        l.warm(b.beat, c.pickup, -0.78, 3.2, 1.2);
        finish(p, l, 0.82)
    }
}
