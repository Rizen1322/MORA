use super::*;

impl Pair<'_> {
    pub(super) fn phrase(&self, id: &str) -> Option<Value> {
        if self.conf_a() < 0.6 || self.conf_b() < 0.6 {
            return None;
        }
        let (a, b) = (&self.a, &self.b);
        let answer = id == "pickup-answer-cut";
        let tail = b.bar();
        let cue = b.entry(tail, if answer { 0. } else { self.max_skip })?;
        if !b.down.iter().any(|t| (t - cue.first).abs() <= 0.001) {
            return None;
        }
        let entry = if answer {
            b.start
        } else {
            b.start.max(cue.first)
        };
        let pickup = cue.first - entry;
        if entry - b.start > self.max_skip
            || cue.first + tail > b.end
            || b.rms(cue.first, cue.first + b.beat) < b.body - 8.
        {
            return None;
        }
        if answer
            && (pickup < 0.5 * b.beat
                || pickup > 2. * b.beat
                || b.rms(entry, cue.first) < b.body - 12.)
        {
            return None;
        }
        let lead = a.bar().max(pickup + 0.1);
        let d = r3(lead + tail);
        if d > self.max_blend {
            return None;
        }
        let mut markers = nums(&a.an["sectionBoundaries"]);
        if n(a.an, "phraseConfidence") >= 0.55 {
            markers.extend(nums(&a.an["phrases"]))
        }
        let handoff = self.handoffs(lead, tail + 0.05).into_iter().find(|&t| {
            t + tail <= a.end
                && markers
                    .iter()
                    .any(|m| (m - t).abs() <= (a.beat / 6.).min(0.09))
        })?;
        let delay = r3(lead - pickup);
        let mut p = self.base(id, "drop_mix", handoff - lead, entry, d, lead, Some(delay));
        let mut l = Lanes::new(d, delay);
        l.set(
            "A",
            "gain",
            [[0., 1.], [delay - 0.008, 1.], [delay, 0.], [d, 0.]],
        );
        if answer {
            l.set(
                "B",
                "gain",
                [[0., 0.], [0.008, 0.84], [pickup, 1.], [d - delay, 1.]],
            )
        } else {
            l.set("B", "gain", [[0., 0.], [0.004, 1.], [d - delay, 1.]])
        }
        p["entrySelection"] = self.entry_info(entry, cue.first, self.conf_b());
        finish(p, l, 0.8)
    }

    pub(super) fn slam(&self) -> Option<Value> {
        if self.conf_a() < 0.35 || self.conf_b() < 0.35 {
            return None;
        }
        let (a, b) = (&self.a, &self.b);
        let tail = self.tail();
        let c = b.entry(tail, self.max_skip)?;
        if !b.down.iter().any(|t| (t - c.first).abs() <= 0.001) {
            return None;
        }
        let pre = r3(self
            .lead(2.2, 5.2)
            .max((c.pickup / a.bar()).ceil() * a.bar()));
        let delay = r3(pre - c.pickup);
        let d = r3(pre + tail);
        if d > self.max_blend.min(48.) || c.first + tail > b.end {
            return None;
        }
        let release = (0.35 * b.beat).min(0.25);
        let handoff = self
            .handoffs(pre, release + 0.05)
            .into_iter()
            .find(|&t| t - pre >= a.start + 0.02 && t + release <= a.end)?;
        let mut p = self.base(
            "slam-on-the-one",
            "drop_mix",
            handoff - pre,
            c.entry,
            d,
            pre,
            Some(delay),
        );
        p["reverb"] = json!({"decay":0.72,"highpassHz":300,"damp":0.35,"sidechainDuck":0.25,"clearAt":r3(d.min(pre+2.*b.beat))});
        p["djDsp"] = json!({"riser":{"fromHz":450,"toHz":5300,"q":1.5},"filterQ":{"A":1.3,"B":0.85},"softClipMaster":true});
        p["entrySelection"] = self.cue(c);
        let mut l = Lanes::new(d, delay);
        let start = r3(pre - a.beat);
        for (k, v) in [("gain", 0.22), ("low", 0.12)] {
            l.set(
                "A",
                k,
                [
                    [0., 1.],
                    [pre - 0.35 * a.beat, 1.],
                    [pre, v],
                    [pre + release, 0.],
                    [d, 0.],
                ],
            );
        }
        let mut filter = vec![[0., 0.], [start, 0.]];
        filter.extend(curve(start, pre, |u| 0.35 * smoothstep(u), 4));
        l.set("A", "filter", filter);
        l.set(
            "A",
            "reverb",
            [
                [0., 0.],
                [start, 0.],
                [pre - 0.25 * a.beat, 0.20],
                [pre, 0.],
                [d, 0.],
            ],
        );
        l.set(
            "A",
            "riser",
            [
                [0., 0.],
                [start, 0.],
                [pre - 0.11, 0.21],
                [pre - 0.012, 0.],
                [d, 0.],
            ],
        );
        l.warm(b.beat, c.pickup, -0.36, 1.1, 0.65);
        finish(p, l, 0.82)
    }
    pub(super) fn vinyl(&self) -> Option<Value> {
        let (a, b) = (&self.a, &self.b);
        let brake = r3((a.beat * if a.bpm >= 120. { 2. } else { 1. }).clamp(0.35, 1.05));
        let tail = self.tail();
        let c = b.entry(tail, self.max_skip)?;
        let pre = r3(a.bar().max(brake + 0.4).max(c.pickup + 0.15));
        let delay = r3((pre - c.pickup).max(0.));
        let d = r3((pre + tail).max(delay + c.pickup + tail));
        if d > self.max_blend.min(48.) || c.entry + d - delay > b.end {
            return None;
        }
        let handoff = self.handoffs(pre, 0.05).into_iter().find(|&t| {
            r3(t - pre) >= a.start + 0.02 && r3(t) <= a.end && a.vocal(r3(t - brake), r3(t)) <= 0.6
        })?;
        let start = r3(handoff - brake);
        let exit = r3(handoff - pre);
        let mut p = self.base(
            "club-vinyl-brake",
            "drop_mix",
            exit,
            c.entry,
            d,
            pre,
            Some(delay),
        );
        p["reverb"] =
            json!({"decay":0.78,"highpassHz":220,"damp":0.38,"sidechainDuck":0.25,"clearAt":d});
        p["tapeStopA"] = json!({"start":start,"end":r3(handoff),"crossfade":0.025,"curve":"exp"});
        p["djDsp"] = json!({"softClipMaster":true});
        p["entrySelection"] = self.cue(c);
        let rel = r3(start - exit);
        let mut l = Lanes::new(d, delay);
        l.set(
            "A",
            "gain",
            [[0., 1.], [(pre - 0.025).max(0.), 1.], [pre, 0.], [d, 0.]],
        );
        let mut low = curve(rel, pre, |u| 1. - 0.35 * smoothstep(u), 4);
        low.push([d, 0.]);
        l.set("A", "low", low);
        let mut rev = smooth(rel, pre - 0.08, |u| 0.72 * sin_up(u));
        rev.push([pre, 0.]);
        l.set("A", "reverb", rev);
        l.warm(b.beat, c.pickup, -0.59, 2., 0.65);
        finish(p, l, 0.81)
    }
    pub(super) fn fakeout(&self) -> Option<Value> {
        if self.max_skip < 4. {
            return None;
        }
        let (a, b) = (&self.a, &self.b);
        let drop = b.drop_at(self.max_skip)?;
        let tail = (1.5 * b.bar()).clamp(2.2, 4.5);
        if drop.time + tail * self.ratio.max(1.) > b.end {
            return None;
        }
        let lead = 2. * a.bar();
        let handoff = self
            .handoffs(lead, 0.05)
            .into_iter()
            .find(|&t| r3(t - lead) >= a.start + 0.02 && t <= a.end)?;
        let pre = r3(lead);
        let cut = r3((pre - 0.025).max(0.05));
        let d = r3(pre + tail);
        if d > self.max_blend.min(48.) {
            return None;
        }
        let mut p = self.base(
            "fakeout-drop-swap",
            "drop_mix",
            handoff - lead,
            drop.time,
            d,
            pre,
            Some(pre),
        );
        p["reverb"] = json!({"decay":0.78,"highpassHz":280,"damp":0.34,"freezeAt":cut,"sidechainDuck":0.32,"clearAt":r3(d.min(pre+2.5*b.beat))});
        p["djDsp"] = json!({"filterQ":{"A":1.5},"riser":{"fromHz":400,"toHz":7500,"q":1.8},"softClipMaster":true});
        p["entrySelection"] = self.entry_info(drop.time, drop.time, drop.confidence);
        let low = (cut - 1.5 * a.beat).max(0.);
        let rev = (cut - 2. * a.beat).max(0.);
        let mut l = Lanes::new(d, pre);
        l.set(
            "A",
            "gain",
            [[0., 1.], [(cut - 0.015).max(0.), 1.], [cut, 0.], [d, 0.]],
        );
        l.set("A", "low", curve(low, cut, |u| 1. - smoothstep(u), 4));
        l.set("A", "filter", smooth(0., cut, |u| 0.45 * smoothstep(u)));
        let mut rise = smooth(0., (cut - 0.02).max(0.05), |u| 0.32 * smoothstep(u));
        rise.push([cut, 0.]);
        l.set("A", "riser", rise);
        l.set(
            "A",
            "reverb",
            [
                [0., 0.],
                [rev, 0.],
                [(rev + 0.02).max(cut - 0.015), 0.52],
                [cut, 0.],
                [d, 0.],
            ],
        );
        l.warm(b.beat, 0., -0.52, 1.25, 0.25);
        finish(p, l, r3((0.79 + 0.06 * drop.confidence).clamp(0.81, 0.85)))
    }
}

impl Pair<'_> {
    pub(super) fn buildup(&self, id: &str) -> Option<Value> {
        let (a, b) = (&self.a, &self.b);
        let riser = id == "riser-tension-hijack";
        if riser && (self.conf_a() < 0.35 || self.conf_b() < 0.35) {
            return None;
        }
        let tail = if riser {
            r3((2. * b.bar()).clamp(2.8, 5.))
        } else {
            self.tail()
        };
        let drop = if self.max_skip > 0. && (!riser || self.max_skip >= 4.) {
            b.drop_at(self.max_skip).filter(|v| v.time + tail <= b.end)
        } else {
            None
        };
        let cue = b.entry(tail, self.max_skip);
        if riser && cue.is_none() {
            return None;
        }
        let c = drop
            .map(|v| Entry {
                entry: v.time,
                first: v.time,
                pickup: 0.,
            })
            .or(cue)?;
        let room = c.pickup + if riser { 0.25 } else { 0. };
        let pre = r3((2. * a.bar()).max((room / a.bar()).ceil() * a.bar()));
        let delay = r3(pre - c.pickup);
        let release = if riser { tail } else { 1.5 * b.beat };
        let d = r3((pre + release).max(delay + c.pickup + tail));
        if d > self.max_blend.min(48.) || c.entry + d - delay > b.end {
            return None;
        }
        let t = self
            .handoffs(pre, 0.05)
            .into_iter()
            .find(|&x| x - pre >= a.start + 0.02 && x - pre + pre <= a.end)?;
        let mut p = self.base(id, "drop_mix", t - pre, c.entry, d, pre, Some(delay));
        let conf = drop
            .filter(|_| riser)
            .map_or(self.conf_b(), |v| v.confidence);
        p["entrySelection"] = self.entry_info(c.entry, c.first, conf);
        let mut l = Lanes::new(d, delay);
        if riser {
            let cut = r3((pre - (0.24 * a.beat).min(0.14)).max(0.1));
            p["djDsp"] = json!({"filterQ":{"A":1.5},"riser":{"fromHz":310,"toHz":6800,"q":1.5},"softClipMaster":true});
            let low = r3((cut - 1.5 * a.beat).max(0.));
            l.set(
                "A",
                "gain",
                [[0., 1.], [(cut - 0.015).max(0.), 1.], [cut, 0.], [d, 0.]],
            );
            l.set("A", "low", curve(low, cut, |u| 1. - smoothstep(u), 4));
            l.set("A", "filter", smooth(0., cut, |u| 0.71 * smoothstep(u)));
            let mut rise = smooth(0., (cut - 0.045).max(0.05), |u| 0.88 * smoothstep(u));
            rise.push([cut, 0.]);
            l.set("A", "riser", rise);
        } else {
            p["reverb"] = json!({"decay":0.62,"highpassHz":360,"damp":0.35,"sidechainDuck":0.40,"clearAt":r3(d.min(pre+2.5*b.beat))});
            p["djDsp"] = json!({"filterQ":{"A":2.0},"softClipMaster":true});
            let mut filter = vec![[0., 0.]];
            let mut gain = vec![[0., 1.]];
            for i in (1..=7).rev() {
                let t = r3(pre - i as f64 * 0.5 * a.beat);
                let closed = i % 2 == 1;
                let depth = -(0.68 + 0.02 * (7 - i) as f64);
                filter.extend([
                    [t - 0.015, filter.last()?[1]],
                    [t, if closed { depth } else { 0. }],
                ]);
                gain.extend([
                    [t - 0.015, gain.last()?[1]],
                    [t, if closed { 0.18 } else { 1. }],
                ]);
            }
            gain.extend([[pre - 0.012, 0.18], [pre, 0.], [d, 0.]]);
            let reverb = (pre - a.beat).max(0.);
            l.set("A", "gain", gain);
            l.set(
                "A",
                "low",
                curve((pre - 1.5 * a.beat).max(0.), pre, |u| 1. - smoothstep(u), 4),
            );
            l.set("A", "filter", filter);
            l.set(
                "A",
                "reverb",
                [
                    [0., 0.],
                    [reverb, 0.],
                    [(reverb + 0.02).max(pre - 0.015), 0.10],
                    [pre, 0.],
                    [d, 0.],
                ],
            );
        }
        l.punch(c.pickup, !riser);
        finish(p, l, if riser { 0.83 } else { 0.82 })
    }
}
