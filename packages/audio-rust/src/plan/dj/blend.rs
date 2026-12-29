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
            let Some((c, g, t)) = self.locked_entry(bars, true) else {
                continue;
            };
            let native = g.span;
            let len = native * self.ratio;
            if relay
                && (c.pickup > 0.005
                    || !b.down.iter().any(|t| (t - c.entry).abs() <= 0.005)
                    || b.vocal(c.entry, c.entry + len / 2.) > 0.45)
            {
                continue;
            }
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
            let mut l = Lanes::new(d, 0.);
            let vocal = b.vocal(c.entry, c.entry + len);
            let mid_density = b.measure("midDensity", c.entry, c.entry + len);
            // The original beatmatch recipe keeps the treble and mids moving
            // independently, with a one-beat bass exchange and a two-bar exit.
            if id == "club-beatmatch-blend" {
                if self.settings["eqHandoff"] == false {
                    l.set("A", "gain", curve(0., d, cos_down, 12));
                    l.set("B", "gain", curve(0., d, sin_up, 12));
                } else {
                    let fade = swap.max(g.time((bars - 2.) * bar));
                    l.set("B", "gain", smooth(0., swap, sin_up));
                    l.set("A", "gain", smooth(fade, d, cos_down));
                    let (lo, hi) = (swap - beat / 2., swap + beat / 2.);
                    l.set("A", "low", [[lo, 1.], [hi, 0.]]);
                    l.set("B", "low", [[lo, 0.], [hi, 1.]]);
                    l.set(
                        "B",
                        "high",
                        smooth(0., swap, |u| 0.25 + 0.75 * smoothstep(u)),
                    );
                    l.set("A", "high", smooth(swap, d, |u| 1. - 0.75 * smoothstep(u)));
                    let overlap = a.measure("midDensity", t - native, t) * mid_density * 6.;
                    let duck_mids = key < 0.5
                        || overlap > 0.35
                        || (vocal >= 0.35 && a.vocal(t - native, t) >= 0.35);
                    let mid = if duck_mids { 0.18 } else { 0.4 };
                    let end = g.time((bars / 2. + 2.) * bar);
                    if key < 0.5 {
                        let start = swap - beat;
                        l.set(
                            "B",
                            "mid",
                            smooth(start, swap + beat, |u| mid + (1. - mid) * sin_up(u)),
                        );
                        l.set("A", "mid", smooth(start, end, |u| 0.2 + 0.8 * cos_down(u)));
                    } else {
                        l.set(
                            "B",
                            "mid",
                            smooth(0., swap, |u| mid + (1. - mid) * smoothstep(u)),
                        );
                        let duck = if duck_mids { 0.8 } else { 0.55 };
                        l.set("A", "mid", smooth(swap, end, |u| 1. - duck * smoothstep(u)));
                    }
                }
                let confidence = 0.8 + 0.12 * key + if g.active() { 0. } else { 0.04 };
                return finish(p, l, r3(confidence));
            }
            p["djDsp"] = json!({"clubCrossoverHz":250,"monoBassBelowHz":120,"softClipMaster":true});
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
            let dense = vocal >= 0.35 || mid_density >= 0.35 || key < 0.5;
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
                    gain.extend(smooth(swap, fade, |u| 0.82 * cos_down(u)));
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
                    l.set("A", "midPocket", smooth(0., swap, |u| 0.75 * smoothstep(u)));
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
