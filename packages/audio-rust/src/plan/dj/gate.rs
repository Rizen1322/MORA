use super::*;

impl Pair<'_> {
    pub(super) fn gate_or_wash(&self, id: &str) -> Option<Value> {
        let wash = id == "space-reverb-wash";
        let (a, b) = (&self.a, &self.b);
        let tail = if wash {
            r3((2.5 * b.bar()).clamp(3.5, 6.5))
        } else {
            self.tail()
        };
        let c = b.entry(tail, self.max_skip)?;
        let pre = if wash {
            let lead = r3(if 2. * a.bar() >= 2.8 {
                2. * a.bar()
            } else {
                3. * a.bar()
            });
            r3(lead.max(c.pickup + a.beat))
        } else {
            r3(a.bar().max((c.pickup / a.bar()).ceil() * a.bar()))
        };
        let delay = r3(pre - c.pickup);
        let d = r3((pre + tail).max(delay + c.pickup + tail));
        if d > self.max_blend.min(48.) || c.entry + d - delay > b.end {
            return None;
        }
        let t = self
            .handoffs(pre, 0.05)
            .into_iter()
            .find(|&x| x - pre >= a.start + 0.02 && x - pre + pre <= a.end)?;
        let mut p = self.base(
            id,
            if wash { "echo_out" } else { "drop_mix" },
            t - pre,
            c.entry,
            d,
            pre,
            Some(delay),
        );
        p["entrySelection"] = self.cue(c);
        let mut l = Lanes::new(d, delay);
        if wash {
            let (outgoing, incoming) = (a.key_at(t - a.beat), b.key_at(c.first));
            let clash = !outgoing.is_empty()
                && !incoming.is_empty()
                && n(&camelot_compatibility(outgoing, incoming), "score") < 0.45;
            p["reverb"] = json!({"decay":0.88,"highpassHz":150,"damp":0.32,"freezeAt":pre,"clearAt":if clash{r3(pre+tail.min(b.beat))}else{d},"sidechainDuck":0.38});
            p["djDsp"] = json!({"filterQ":{"A":1.35,"B":1.35},"softClipMaster":true});
            let color = r3(pre - a.beat);
            l.set(
                "A",
                "low",
                smooth(color, pre, |u| 1. - 0.45 * smoothstep(u)),
            );
            l.set("A", "filter", smooth(color, pre, |u| 0.16 * smoothstep(u)));
            let mut rev = smooth(r3(pre - 3. * a.beat), r3(pre - 0.6 * a.beat), |u| {
                0.96 * smoothstep(u)
            });
            rev.extend([[pre, 0.96], [pre + 0.01, 0.]]);
            l.set("A", "reverb", rev);
            l.set("A", "gain", smooth(r3(pre - 0.18 * a.beat), pre, cos_down));
            l.warm(b.beat, c.pickup, -0.64, 3.5, 1.15);
            finish(p, l, 0.84)
        } else {
            p["reverb"] = json!({"decay":0.78,"highpassHz":280,"damp":0.34,"freezeAt":pre,"sidechainDuck":0.3,"clearAt":r3(d.min(pre+2.5*b.beat))});
            p["djDsp"] = json!({"gaterA":{"rateHz":2./a.beat,"duty":0.44,"autoPan":0.34},"filterQ":{"A":1.45},"riser":{"fromHz":320,"toHz":7500,"q":1.8},"softClipMaster":true});
            let g = (pre - a.bar()).max(0.);
            let rev = (pre - 2. * a.beat).max(0.);
            l.set(
                "A",
                "gate",
                [
                    [0., 0.],
                    [g, 0.],
                    [g + 0.015, 0.92],
                    [(g + 0.02).max(pre - 2. * a.beat), 0.96],
                    [pre, 1.],
                    [d, 1.],
                ],
            );
            l.set("A", "low", smooth(g, pre, |u| 1. - 0.9 * smoothstep(u)));
            l.set("A", "filter", smooth(g, pre, |u| 0.52 * smoothstep(u)));
            for (lane, level) in [("riser", 0.36), ("reverb", 0.46)] {
                l.set(
                    "A",
                    lane,
                    [
                        [0., 0.],
                        [rev, 0.],
                        [(rev + 0.02).max(pre - 0.02), level],
                        [pre, 0.],
                        [d, 0.],
                    ],
                );
            }
            l.set(
                "A",
                "gain",
                [
                    [0., 1.],
                    [(pre - 0.03).max(0.), 1.],
                    [d.min(pre + 0.04), 0.],
                    [d, 0.],
                ],
            );
            l.punch(c.pickup, true);
            finish(p, l, 0.83)
        }
    }

    pub(super) fn staggered(&self, id: &str, forced: bool) -> Option<Value> {
        let (a, b) = (&self.a, &self.b);
        let limit = n(self.settings, "maxStretchPercent");
        let matched = self.stretch
            <= if forced {
                limit.clamp(8., 12.)
            } else {
                limit.min(7.)
            };
        if !matched && !forced {
            return None;
        }
        let native = 4. * a.bar();
        let b_len = if matched { native * self.ratio } else { native };
        if b_len + 2. >= b.end - b.start {
            return None;
        }
        let c = b.entry(b_len, self.max_skip)?;
        let g = Glide::new(4., a.beat, if matched { self.ratio } else { 1. });
        let (d, swap, beat) = (g.duration, g.swap, g.beat);
        if d > self.max_blend.min(48.) {
            return None;
        }
        let b1 = r3(g.time(a.bar()));
        let b3 = r3(g.time(3. * a.bar()));
        let t = self
            .handoffs(native, 0.05)
            .into_iter()
            .find(|&x| x - native >= a.start + 0.02 && x - native + native <= a.end)?;
        let mut p = self.base(
            id,
            if matched {
                "beatmatch_blend"
            } else {
                "drop_mix"
            },
            t - native,
            c.entry,
            d,
            swap,
            Some(0.),
        );
        if matched {
            self.align(&mut p, &g, 16., t)
        }
        p["djDsp"] = json!({"clubCrossoverHz":250,"monoBassBelowHz":120,"gaterA":{"rateHz":2./beat,"duty":0.44,"autoPan":0.5},"filterQ":{"A":1.75},"softClipMaster":true});
        p["reverb"] =
            json!({"decay":0.62,"highpassHz":380,"damp":0.34,"sidechainDuck":0.35,"clearAt":d});
        p["entrySelection"] = self.cue(c);
        let mut l = Lanes::new(d, 0.);
        let gap = r3((0.125 * beat).min(0.08));
        let rev = r3(swap.max(d - beat));
        let end = r3((swap + 0.05).max(d - 0.02));
        let vocal = id == "beat-gate-vocal-first";
        let attack = if vocal { r3(b1.min(2. * beat)) } else { b1 };
        l.set("B", "gain", smooth(0., attack, sin_up));
        l.set("A", "gain", smooth(swap, end, cos_down));
        if vocal {
            let mid = r3((swap - 0.5 * beat).max(0.2));
            l.set("A", "mid", smooth(0., mid, |u| 1. - 0.88 * smoothstep(u)));
            l.set("A", "midPocket", smooth(0., mid, |u| 0.85 * smoothstep(u)));
            l.set("A", "high", smooth(0., swap, |u| 1. - 0.52 * smoothstep(u)));
            l.set("B", "mid", smooth(0., b1, smoothstep));
            l.set("B", "high", smooth(0., b1, |u| 0.35 + 0.65 * smoothstep(u)));
        }
        let bass = if vocal { swap } else { b1 };
        let cut = (bass - gap).max(0.02);
        l.set("A", "low", [[0., 1.], [cut, 1.], [bass, 0.], [d, 0.]]);
        l.set("B", "low", [[0., 0.], [cut, 0.], [bass, 1.], [d, 1.]]);
        if vocal {
            let mut gate = curve(
                b1,
                (b1 + 0.02).max(swap - 0.02),
                |u| 0.42 * smoothstep(u),
                4,
            );
            gate.extend([[swap, 0.95], [d, 1.]]);
            l.set("A", "gate", gate);
            l.set("A", "filter", smooth(swap, d, |u| 0.58 * smoothstep(u)));
        } else {
            l.set(
                "B",
                "mid",
                smooth(swap, b3, |u| 0.14 + 0.86 * smoothstep(u)),
            );
            l.set(
                "B",
                "midPocket",
                smooth(swap, b3, |u| 0.84 * (1. - smoothstep(u))),
            );
            l.set(
                "B",
                "high",
                smooth(swap, b3, |u| 0.55 + 0.45 * smoothstep(u)),
            );
            l.set("A", "mid", smooth(swap, d, |u| 1. - smoothstep(u)));
            l.set("A", "high", smooth(swap, d, |u| 1. - 0.55 * smoothstep(u)));
            l.set(
                "A",
                "gate",
                [
                    [0., 0.],
                    [(swap - 0.015).max(0.), 0.],
                    [swap, 0.94],
                    [d, 1.],
                ],
            );
            l.set("A", "filter", smooth(swap, d, |u| 0.55 * smoothstep(u)));
        }
        l.set(
            "A",
            "reverb",
            [[0., 0.], [rev, 0.], [(rev + 0.02).max(end), 0.14], [d, 0.]],
        );
        finish(p, l, if matched { 0.84 } else { 0.78 })
    }
}
