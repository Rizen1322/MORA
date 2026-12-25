use super::*;

impl Pair<'_> {
    pub(super) fn blend(&self, id: &str) -> Option<Value> {
        if self.stretch > n(self.settings, "maxStretchPercent").min(10.) {
            return None;
        }
        let (a, b) = (&self.a, &self.b);
        let relay = id == "phrase-bass-relay";
        let key = n(&self.key, "compatibility");
        if relay && (self.multiple != 1. || self.stretch > 5. || key < 0.65) {
            return None;
        }
        let bar = a.bar();
        let sizes: &[f64] = match id {
            "phrase-bass-relay" => &[4.],
            "eq-ghost-blend" => &[8., 4.],
            _ => &[8., 16., 4.],
        };
        for &bars in sizes {
            let native = bars * bar;
            let len = native * self.ratio;
            if native / ((1. + 1. / self.ratio) / 2.) > self.max_blend.min(48.)
                || len + 2. >= b.end - b.start
            {
                continue;
            }
            let Some(c) = b.entry(len, self.max_skip) else {
                continue;
            };
            if relay
                && (c.pickup > 0.005
                    || !b.down.iter().any(|t| (t - c.entry).abs() <= 0.005)
                    || b.vocal(c.entry, c.entry + len / 2.) > 0.45)
            {
                continue;
            }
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
                "beatmatch_blend",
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
            let dense = b.vocal(c.entry, c.entry + len) >= 0.35
                || b.measure("midDensity", c.entry, c.entry + len) >= 0.35
                || key < 0.5;
            let fade = d.min(swap + 2.5 * bar);
            if relay {
                let end = g.time(bar);
                let tail = g.time(3. * bar);
                let cut = swap - (beat / 8.).min(0.06);
                l.set("A", "gain", smooth(swap, tail, cos_down));
                let mut gain = smooth(0., end, |u| 0.66 * sin_up(u));
                gain.extend(smooth(end, swap, |u| 0.66 + 0.34 * sin_up(u)));
                l.set("B", "gain", gain);
                l.set("A", "low", [[0., 1.], [cut, 1.], [swap, 0.], [d, 0.]]);
                l.set("B", "low", [[0., 0.], [cut, 0.], [swap, 1.], [d, 1.]]);
                l.set(
                    "A",
                    "high",
                    smooth(end, swap, |u| 1. - 0.58 * smoothstep(u)),
                );
                l.set(
                    "B",
                    "mid",
                    smooth(swap - beat, tail, |u| 0.22 + 0.78 * smoothstep(u)),
                );
                return finish(p, l, 0.87);
            }
            l.set("B", "gain", smooth(0., swap.min(2. * bar), sin_up));
            let (depth, release) = match id {
                "sidechain-pump-blend" => (0.78, 120),
                "eq-ghost-blend" => (0.20, 110),
                _ => (0.25, 95),
            };
            p["djDsp"]["sidechainDuckA"] = json!({"depth":depth,"releaseMs":release});
            let pocket = |l: &mut Lanes| {
                if dense {
                    l.set(
                        "A",
                        "midPocket",
                        smooth((swap - beat).max(0.), d.min(swap + beat), |u| {
                            0.65 * smoothstep(u)
                        }),
                    )
                }
            };
            let confidence = match id {
                "club-beatmatch-blend" => {
                    let start = swap.max(fade - bar);
                    p["djDsp"]["filterQ"] = json!({"A":1.35});
                    p["reverb"] = json!({"decay":0.65,"highpassHz":340,"damp":0.35,"clearAt":d,"sidechainDuck":0.30});
                    l.set("A", "gain", smooth(swap, fade, cos_down));
                    let ramp = (beat * 0.12).min(0.055);
                    l.set(
                        "A",
                        "low",
                        [
                            [0., 1.],
                            [swap - ramp, 1.],
                            [swap, 0.42],
                            [swap + ramp, 0.],
                            [d, 0.],
                        ],
                    );
                    l.set(
                        "B",
                        "low",
                        [
                            [0., 0.],
                            [swap - ramp, 0.],
                            [swap, 0.58],
                            [swap + ramp, 1.],
                            [d, 1.],
                        ],
                    );
                    l.set(
                        "B",
                        "high",
                        smooth(0., d.min(swap + 0.5 * beat), |u| {
                            0.58 + 0.42 * smoothstep(u)
                        }),
                    );
                    l.set(
                        "A",
                        "high",
                        smooth(swap, fade, |u| 1. - 0.5 * smoothstep(u)),
                    );
                    l.set(
                        "B",
                        "mid",
                        smooth(0., d.min(swap + beat), |u| 0.78 + 0.22 * smoothstep(u)),
                    );
                    l.set(
                        "A",
                        "mid",
                        smooth(swap, fade, |u| 1. - 0.45 * smoothstep(u)),
                    );
                    pocket(&mut l);
                    l.set("A", "filter", smooth(swap, fade, |u| 0.35 * smoothstep(u)));
                    let mut rev = curve(
                        start,
                        (start + 0.05).max(fade - 0.15 * beat),
                        |u| 0.12 * smoothstep(u),
                        4,
                    );
                    rev.push([fade, 0.]);
                    l.set("A", "reverb", rev);
                    0.8 + 0.12 * key + if g.active() { 0. } else { 0.04 }
                }
                "cross-filter-x-swap" => {
                    p["djDsp"]["filterQ"] = json!({"A":1.25,"B":1.25});
                    l.set("A", "gain", smooth(swap, d, cos_down));
                    l.snap(swap, beat, 0.03);
                    let mut f = smooth((swap - 2. * bar).max(0.), swap, |u| 0.26 * smoothstep(u));
                    f.extend(smooth(swap, d, |u| 0.26 + 0.32 * smoothstep(u)));
                    l.set("A", "filter", f);
                    l.set(
                        "B",
                        "filter",
                        smooth(0., d.min(swap + 0.35 * beat), |u| {
                            -0.32 * (1. - smoothstep(u))
                        }),
                    );
                    pocket(&mut l);
                    0.78 + 0.14 * key
                }
                "eq-ghost-blend" => {
                    l.set("A", "gain", smooth(swap, d, cos_down));
                    l.snap(swap, beat, 0.035);
                    l.set(
                        "B",
                        "high",
                        smooth(0., d.min(swap + beat), |u| 0.45 + 0.55 * smoothstep(u)),
                    );
                    l.set("A", "high", smooth(swap, d, |u| 1. - 0.55 * smoothstep(u)));
                    l.set(
                        "B",
                        "mid",
                        smooth(0., d.min(swap + 1.5 * beat), |u| {
                            0.55 + 0.45 * smoothstep(u)
                        }),
                    );
                    l.set(
                        "A",
                        "mid",
                        smooth((swap - 0.5 * beat).max(0.), d, |u| {
                            1. - 0.65 * smoothstep(u)
                        }),
                    );
                    0.82 + 0.08 * key
                }
                _ => {
                    p["djDsp"]["filterQ"] = json!({"A":1.35,"B":1.15});
                    let mut gain = smooth(0., swap, |u| 1. - 0.18 * smoothstep(u));
                    gain.extend(smooth(swap, fade, cos_down));
                    l.set("A", "gain", gain);
                    l.snap(swap, beat, 0.03);
                    let mut f = smooth(0., swap, |u| -0.55 + 0.37 * smoothstep(u));
                    f.extend(smooth(swap, d.min(swap + 2. * bar), |u| {
                        -0.18 * (1. - smoothstep(u))
                    }));
                    l.set("B", "filter", f);
                    l.set(
                        "B",
                        "high",
                        smooth(0., d.min(swap + 0.5 * beat), |u| {
                            0.58 + 0.42 * smoothstep(u)
                        }),
                    );
                    l.set("A", "high", smooth(swap, d, |u| 1. - 0.55 * smoothstep(u)));
                    l.set(
                        "B",
                        "mid",
                        smooth(0., d.min(swap + beat), |u| 0.78 + 0.22 * smoothstep(u)),
                    );
                    let mut mid = smooth(0., swap, |u| 1. - 0.28 * smoothstep(u));
                    mid.extend(smooth(swap, d, |u| 0.72 - 0.47 * smoothstep(u)));
                    l.set("A", "mid", mid);
                    l.set(
                        "A",
                        "midPocket",
                        smooth(0., swap, |u| 0.15 + 0.60 * smoothstep(u)),
                    );
                    let mut f = smooth(0., swap, |u| 0.24 * smoothstep(u));
                    f.extend(smooth(swap, d, |u| 0.24 + 0.26 * smoothstep(u)));
                    l.set("A", "filter", f);
                    0.78 + 0.12 * key
                }
            };
            return finish(p, l, r3(confidence.clamp(0., 1.)));
        }
        None
    }
}
