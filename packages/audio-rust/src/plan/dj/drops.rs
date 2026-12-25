//! MORA's five "spotify-*" transition presets for mixable PCM sources.
use super::*;

impl Pair<'_> {
    pub(super) fn drop_mix(&self, id: &str) -> Option<Value> {
        if self.stretch > n(self.settings, "maxStretchPercent").min(10.) {
            return None;
        }
        let (a, b) = (&self.a, &self.b);
        let max = self.max_blend.min(48.);
        let takeover = id == "spotify-bar1-takeover";
        let ((entry, arrival, pre, found), mut post) = match id {
            "spotify-drop-lock" => (b.drop_entry(&[4., 6., 8.], self.max_skip)?, 4.),
            "spotify-bar1-takeover" => {
                let t = b.bed(8., self.max_skip, true)?;
                ((t, t, 1., false), 7.)
            }
            "spotify-diagonal-rise" => (b.drop_entry(&[8., 4.], self.max_skip)?, 1.5),
            "spotify-4bar-s-drop" => (b.drop_entry(&[2.], self.max_skip)?, 2.),
            _ => (b.drop_entry(&[4.], self.max_skip)?, 4.),
        };
        while (pre + post) * a.bar() > max && post > 2. {
            post = (post - 2.).max(2.)
        }
        let bars = pre + post;
        let g = Glide::new(bars, a.beat, self.ratio);
        let native = bars * a.bar();
        let d = g.duration;
        if d > max || entry + native * self.ratio > b.end {
            return None;
        }
        let t = self
            .handoffs(native, 0.05)
            .into_iter()
            .find(|&x| x - native >= a.start + 0.02 && x - native + native <= a.end)?;
        let beat = g.beat;
        let bar = beat * 4.;
        let swap = r3(if takeover {
            0.25 * beat
        } else {
            g.time(pre * a.bar())
        });
        let mut p = self.base(id, "beatmatch_blend", t - native, entry, d, swap, Some(0.));
        self.align(&mut p, &g, round(bars * 4.), t);
        p["entrySelection"] = self.entry_info(
            entry,
            arrival,
            if found {
                self.conf_b().max(0.85)
            } else {
                self.conf_b()
            },
        );
        p["djDsp"] = json!({"clubCrossoverHz":250,"monoBassBelowHz":140,"filterQ":{"A":1.1,"B":1.},"softClipMaster":true});
        let mut l = Lanes::new(d, 0.);
        let e = 0.024;
        let confidence = match id {
            "spotify-drop-lock" => {
                p["djDsp"]["sidechainDuckA"] = json!({"depth":0.24,"releaseMs":105});
                let v = (swap + bar).max(d - 2. * bar);
                l.set(
                    "A",
                    "gain",
                    [
                        [0., 1.],
                        [swap, 0.96],
                        [v.min(swap + 0.35 * bar), 0.74],
                        [v, 0.74],
                        [v + 1.6 * beat, 0.06],
                        [v + 3.2 * beat, 0.72],
                        [v + bar, 0.72],
                        [v + bar + 1.4 * beat, 0.05],
                        [v + bar + 2.6 * beat, 0.56],
                        [d, 0.],
                    ],
                );
                let mut gain = smooth(0., (swap - e).max(0.05), |u| 0.86 * sin_up(u));
                gain.push([d.min(swap + e), 1.]);
                l.set("B", "gain", gain);
                l.snap(swap, beat, 0.025);
                l.set(
                    "B",
                    "filter",
                    smooth(0., swap, |u| -0.72 * (1. - smoothstep(u))),
                );
                let mut filter = vec![[0., 0.], [(swap - bar).max(0.), 0.]];
                filter.extend(smooth(swap, d, |u| 0.14 + 0.44 * smoothstep(u)));
                l.set("A", "filter", filter);
                l.set("A", "midPocket", [[0., 0.], [swap, 0.30], [d, 0.60]]);
                if found { 0.91 } else { 0.85 }
            }
            "spotify-bar1-takeover" => {
                p["djDsp"]["sidechainDuckA"] = json!({"depth":0.34,"releaseMs":110});
                let start = bar.max(d - 2. * bar);
                let mut gain = vec![[0., 0.96], [0.15 * bar, 0.86]];
                gain.extend(smooth(start, d, |u| 0.78 * cos_down(u)));
                l.set("A", "gain", gain);
                l.set(
                    "B",
                    "gain",
                    [[0., 0.], [0.075, 0.94], [start, 0.96], [d, 1.]],
                );
                l.set("A", "low", [[0., 1.], [0.075, 0.], [d, 0.]]);
                l.set("B", "low", [[0., 0.], [0.075, 1.], [d, 1.]]);
                let mut f = vec![[0., 0.], [0.08, 0.20]];
                f.extend(smooth(start, d, |u| 0.25 + 0.38 * smoothstep(u)));
                l.set("A", "filter", f);
                let mut mid = vec![[0., 0.60]];
                mid.extend(smooth(start, d, |u| 0.72 + 0.28 * smoothstep(u)));
                l.set("B", "mid", mid);
                l.set("A", "midPocket", [[0., 0.42], [d, 0.42]]);
                0.87
            }
            "spotify-diagonal-rise" => {
                let mut gain = vec![[0., 1.], [0.5 * swap, 0.96]];
                gain.extend(smooth(swap, d.min(swap + 1.5 * beat), |u| {
                    0.76 * (1. - smoothstep(u))
                }));
                l.set("A", "gain", gain);
                l.set(
                    "B",
                    "gain",
                    [
                        [0., 0.],
                        [0.5 * bar, 0.22],
                        [swap, 0.95],
                        [d.min(swap + e), 1.],
                        [d, 1.],
                    ],
                );
                l.set(
                    "A",
                    "low",
                    [
                        [0., 1.],
                        [0.5 * swap, 1.],
                        [(0.5 * swap).max(swap - e), 0.35],
                        [d.min(swap + e), 0.],
                        [d, 0.],
                    ],
                );
                l.set(
                    "B",
                    "low",
                    [
                        [0., 0.],
                        [(swap - e).max(0.02), 0.],
                        [d.min(swap + e), 1.],
                        [d, 1.],
                    ],
                );
                let mut filter = smooth(0.5 * swap, swap, |u| 0.52 * smoothstep(u));
                filter.push([d, 0.62]);
                l.set("A", "filter", filter);
                l.set(
                    "B",
                    "filter",
                    smooth(0., swap, |u| -0.58 * (1. - smoothstep(u))),
                );
                if found { 0.90 } else { 0.85 }
            }
            "spotify-4bar-s-drop" => {
                let mut gain = vec![[0., 1.], [(swap - 0.5 * beat).max(0.), 0.84]];
                gain.extend(smooth(d.min(swap + 0.5 * bar), d, |u| 0.40 * cos_down(u)));
                l.set("A", "gain", gain);
                let mut gain = smooth(0., (swap - 0.25 * beat).max(0.05), |u| 0.64 * smoothstep(u));
                gain.extend([[d.min(swap + 0.25 * beat), 0.98], [d, 1.]]);
                l.set("B", "gain", gain);
                l.snap(swap, beat, 0.025);
                l.set(
                    "B",
                    "filter",
                    smooth(0., swap, |u| -0.74 * (1. - smoothstep(u))),
                );
                l.set("A", "filter", smooth(swap, d, |u| 0.64 * smoothstep(u)));
                if found { 0.91 } else { 0.86 }
            }
            _ => {
                let mut gain = vec![[0., 0.96], [swap, 0.92]];
                gain.extend(smooth(swap.max(d - bar), d, |u| {
                    0.86 * (1. - smoothstep(u))
                }));
                l.set("A", "gain", gain);
                l.set(
                    "B",
                    "gain",
                    [[0., 0.], [0.35 * bar, 0.88], [swap, 0.96], [d, 1.]],
                );
                l.snap(swap, beat, 0.025);
                l.set(
                    "A",
                    "filter",
                    [
                        [0., 0.],
                        [2. * bar, -0.45],
                        [4. * bar, 0.],
                        [6. * bar, 0.35],
                        [d, 0.60],
                    ],
                );
                l.set(
                    "B",
                    "filter",
                    [
                        [0., -0.62],
                        [2. * bar, -0.08],
                        [3.2 * bar, -0.35],
                        [4. * bar, 0.],
                        [5.5 * bar, -0.22],
                        [d, 0.],
                    ],
                );
                l.set(
                    "A",
                    "mid",
                    [[0., 1.], [2. * bar, 0.72], [4. * bar, 1.], [d, 0.68]],
                );
                l.set(
                    "B",
                    "mid",
                    [[0., 0.68], [2. * bar, 1.], [3.2 * bar, 0.74], [d, 1.]],
                );
                0.88
            }
        };
        finish(p, l, confidence)
    }
}
