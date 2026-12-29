use super::*;

impl Pair<'_> {
    pub(super) fn double_drop(&self) -> Option<Value> {
        let compat = n(&self.key, "compatibility");
        if self.conf_a() < 0.2
            || self.conf_b() < 0.2
            || self.stretch > n(self.settings, "maxStretchPercent").min(6.)
            || compat < 0.65
            || self.max_skip < 4.
        {
            return None;
        }
        let (a, b) = (&self.a, &self.b);
        let drop = b.drop_at(self.max_skip)?;
        let bar = a.bar();
        let pre = if drop.time - b.start >= 2. * bar * self.ratio + 0.05 {
            2.
        } else {
            0.
        };
        let bars = pre + 4.;
        let g = Glide::new(bars, a.beat, self.ratio);
        let d = g.duration;
        let lead = pre * bar;
        let tail = 4. * bar;
        let entry = drop.time - lead * self.ratio;
        if d > self.max_blend.min(48.)
            || entry < b.start + 0.01
            || drop.time + tail * self.ratio > b.end
        {
            return None;
        }
        let (early, _, late) = a.exit_window(lead, tail);
        let min = early.max(a.min_exit() + lead).max(a.start + lead + 0.05);
        let max = late.min(a.end - tail - 0.05);
        if max <= min {
            return None;
        }
        let score = |t: f64| {
            if let Some(target) = self.preferred {
                return -(t - target).abs();
            }
            let near = |x: f64| (x - t).abs() <= a.beat * 1.5;
            let post = a.rms(t, a.end.min(t + 2. * a.beat));
            let hit = post - a.rms(a.start.max(t - 2. * a.beat), t);
            let mut s = 0.;
            if arr(&a.dj["drops"]).iter().any(|d| near(n(d, "time"))) {
                s += 0.5
            }
            if arr(&a.dj["buildups"])
                .iter()
                .any(|d| near(opt(d, "dropTime", n(d, "end"))))
            {
                s += 0.35
            }
            s += (hit / 10.).clamp(-0.2, 0.4);
            if post >= a.body - 4. {
                s += 0.2
            }
            s - 0.015 * (a.strong.active - t).max(0.)
        };
        let t = a
            .down
            .iter()
            .copied()
            .filter(|&t| {
                t >= min && t <= max && t - lead >= a.start + 0.02 && t - lead + bars * bar <= a.end
            })
            .min_by(|&x, &y| score(y).total_cmp(&score(x)))?;
        let swap = r3(g.time(lead));
        let b2 = r3(g.time((pre + 2.) * bar));
        let b3 = r3(g.time((pre + 3.) * bar));
        let mut p = self.base(
            "double-drop",
            "beatmatch_blend",
            t - lead,
            entry,
            d,
            swap,
            Some(0.),
        );
        self.align(&mut p, &g, bars * 4., t);
        p["djDsp"] = json!({"clubCrossoverHz":250,"monoBassBelowHz":120,"sidechainDuckA":{"depth":0.30,"releaseMs":90},"filterQ":{"A":1.35,"B":1.35},"softClipMaster":true});
        p["entrySelection"] = self.entry_info(entry, drop.time, drop.confidence);
        p["entrySelection"]["kind"] = json!("section");
        let mut l = Lanes::new(d, 0.);
        let snap = (0.09 * g.beat).clamp(0.022, 0.05);
        let (mut al, mut bl) = if pre > 0. {
            l.set("B", "gain", smooth(0., swap, sin_up));
            l.set(
                "B",
                "filter",
                smooth(0., swap, |u| -0.25 * (1. - smoothstep(u))),
            );
            (
                vec![[0., 1.], [(swap - snap).max(0.), 1.], [swap, 0.]],
                vec![[0., 0.], [(swap - snap).max(0.), 0.], [swap, 1.]],
            )
        } else {
            l.set("B", "gain", [[0., 0.], [0.02, 1.], [d, 1.]]);
            (vec![[0., 0.]], vec![[0., 1.]])
        };
        al.extend([
            [b2 - snap, 0.],
            [b2, 0.5],
            [b2 + snap, 1.],
            [b3 - snap, 1.],
            [b3, 0.42],
            [b3 + snap, 0.],
            [d, 0.],
        ]);
        bl.extend([
            [b2 - snap, 1.],
            [b2, 0.5],
            [b2 + snap, 0.],
            [b3 - snap, 0.],
            [b3, 0.58],
            [b3 + snap, 1.],
            [d, 1.],
        ]);
        l.set("A", "low", al);
        l.set("B", "low", bl);
        l.set("A", "mid", smooth(swap, b3, |u| 1. - 0.55 * smoothstep(u)));
        l.set("A", "filter", smooth(b2, d, |u| 0.42 * smoothstep(u)));
        l.set("A", "midPocket", [[0., 0.], [swap, 0.65], [d, 0.65]]);
        l.set("A", "high", [[0., 1.], [b2, 1.], [b3, 0.72], [d, 0.45]]);
        l.set("A", "gain", smooth(b3, d, cos_down));
        finish(
            p,
            l,
            r3((0.8 + 0.12 * compat + 0.05 * drop.confidence).clamp(0., 1.)),
        )
    }

    pub(super) fn teaser(&self) -> Option<Value> {
        if self.conf_a() < 0.2
            || self.conf_b() < 0.2
            || self.stretch > n(self.settings, "maxStretchPercent").min(8.)
        {
            return None;
        }
        let (a, b) = (&self.a, &self.b);
        let bar = a.bar();
        let drop = if self.max_skip >= 4. {
            b.drop_at(self.max_skip)
        } else {
            None
        };
        let g = Glide::new(6., a.beat, self.ratio);
        let (d, beat) = (g.duration, g.beat);
        if d > self.max_blend.min(48.) {
            return None;
        }
        let span = 6. * bar * self.ratio;
        let lead = 4. * bar * self.ratio;
        let (entry, arrival) = if let Some(hit) =
            drop.filter(|v| v.time - lead >= b.start && v.time + 2. * bar * self.ratio <= b.end)
        {
            (hit.time - lead, hit.time)
        } else {
            let c = b.entry(span, self.max_skip)?;
            if c.first - b.start > self.max_skip + 0.001 {
                return None;
            }
            (c.first, c.first + lead)
        };
        if entry + span > b.end {
            return None;
        }
        let fill = |t: f64| {
            if arr(&a.dj["fills"])
                .iter()
                .any(|f| (n(f, "barEnd") - t).abs() <= 0.06)
            {
                return true;
            }
            let local = &a.an["local"];
            if local.is_null() {
                return false;
            }
            let mid = t - 2. * a.beat;
            let avg = |x, y| curve_mean_values(&local["transients"], n(local, "rate"), x, y);
            let last = avg(mid, t);
            last >= 0.5
                && last >= avg(t - bar, mid) + 0.18
                && a.measure("highDb", mid, t) >= a.measure("highDb", t - bar, mid) + 1.5
        };
        let mut times = self.handoffs(4. * bar, 2. * bar);
        if self.preferred.is_none() {
            if let Some(i) = times.iter().take(5).position(|&x| fill(x)) {
                times[..=i].rotate_right(1)
            }
        }
        let t = times
            .into_iter()
            .find(|&x| x - 4. * bar >= a.start + 0.02 && x - 4. * bar + 6. * bar <= a.end)?;
        let [b1, b2, b3, swap] = [1., 2., 3., 4.].map(|i| r3(g.time(i * bar)));
        let mut p = self.base(
            "teaser-stabs",
            "beatmatch_blend",
            t - 4. * bar,
            entry,
            d,
            swap,
            Some(0.),
        );
        self.align(&mut p, &g, 24., t);
        p["djDsp"] = json!({"clubCrossoverHz":250,"monoBassBelowHz":120,"filterQ":{"A":1.45,"B":1.15},"riser":{"fromHz":340,"toHz":7500,"q":2.0},"softClipMaster":true});
        p["reverb"] = json!({"decay":0.80,"highpassHz":280,"damp":0.34,"freezeAt":swap,"sidechainDuck":0.35,"clearAt":d});
        p["entrySelection"] =
            self.entry_info(entry, arrival, drop.map_or(self.conf_b(), |v| v.confidence));
        let leads = fill(t);
        p["debug"]["djLab"]["variant"] = json!(if leads {
            "fill-to-drop"
        } else {
            "teaser-stabs"
        });
        let mut l = Lanes::new(d, 0.);
        let s1 = r3(b1.min(g.time(a.beat)));
        let s2 = r3(swap.min(g.time(2. * bar + a.beat)));
        let hit = if leads { 0.48 } else { 0.98 };
        l.set(
            "B",
            "gain",
            [
                [0., 0.],
                [0.015, 0.94],
                [(s1 - 0.04).max(0.03), 0.94],
                [s1, 0.],
                [b2, 0.],
                [b2 + 0.015, hit],
                [(b2 + 0.03).max(s2 - 0.04), hit],
                [s2, 0.],
                [(s2 + 0.02).max(swap - 0.02), 0.],
                [swap, 1.],
                [d, 1.],
            ],
        );
        l.set(
            "B",
            "filter",
            [
                [0., -0.24],
                [b2, -0.18],
                [swap - 0.02, -0.10],
                [swap, -0.10],
                [d.min(swap + 0.4 * beat), 0.],
                [d, 0.],
            ],
        );
        l.set(
            "A",
            "midPocket",
            [
                [0., 0.],
                [0.02, 0.72],
                [s1, 0.15],
                [b2, 0.15],
                [b2 + 0.02, 0.78],
                [s2, 0.35],
                [swap, 0.78],
                [d, 0.78],
            ],
        );
        l.snap(swap, beat, 0.03);
        l.set(
            "A",
            "mid",
            smooth((swap - 0.5 * beat).max(0.), d.min(swap + 2.5 * beat), |u| {
                1. - 0.65 * smoothstep(u)
            }),
        );
        l.set(
            "A",
            "gain",
            [
                [0., 1.],
                [0.015, 0.18],
                [s1, 0.90],
                [b2, 0.85],
                [b2 + 0.015, 0.15],
                [s2, 0.78],
                [b3, 0.74],
                [(b3 + 0.02).max(swap - 0.02), 0.55],
                [d.min(swap + 0.5 * beat), 0.],
                [d, 0.],
            ],
        );
        let mut f = vec![[0., 0.], [b1, 0.16], [b2, 0.32]];
        f.extend(smooth(b3, swap, |u| 0.44 + 0.16 * smoothstep(u)));
        l.set("A", "filter", f);
        let mut rise = smooth(b3, (b3 + 0.05).max(swap - 0.02), |u| 0.38 * smoothstep(u));
        rise.push([swap, 0.]);
        l.set("A", "riser", rise);
        l.set(
            "A",
            "reverb",
            [
                [0., 0.],
                [b3, 0.],
                [(b3 + 0.02).max(swap - 0.015), 0.56],
                [swap, 0.],
                [d, 0.],
            ],
        );
        finish(p, l, if drop.is_some() { 0.87 } else { 0.79 })
    }
}
