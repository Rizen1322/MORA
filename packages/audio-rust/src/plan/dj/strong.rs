//! Active body, sustained rhythm entries and late handoffs. Uses the cached
//! analyzer-14 curves once per pair, even when trying every DJ Lab style.
use super::*;

#[derive(Default)]
pub(super) struct Strong {
    pub low: f64,
    pub full: f64,
    pub first: f64,
    pub active: f64,
    pub sections: Vec<(f64, f64)>,
}

#[derive(Clone, Copy)]
pub(super) struct Entry {
    pub entry: f64,
    pub first: f64,
    pub pickup: f64,
}

impl Deck<'_> {
    fn power(&self, key: &str, a: f64, b: f64) -> f64 {
        let mut sum = 0.;
        let mut count = 0;
        for v in self
            .slice(key, a, b)
            .iter()
            .map(num)
            .filter(|v| v.is_finite())
        {
            sum += 10f64.powf(v.max(-120.) / 10.);
            count += 1;
        }
        if count == 0 {
            -90.
        } else {
            10. * (sum / count as f64).max(1e-12).log10()
        }
    }

    fn full_beat(&self, low: f64) -> f64 {
        let mut candidates = vec![];
        let passes = |a: f64, b: f64, margin: f64| {
            self.power("rmsDb", a, b) >= self.body - 5. - margin
                && self.power("lowDb", a, b) >= low - 6. - margin
        };
        if let Some(&first) = self.down.iter().find(|&&x| x >= self.start - 0.05) {
            if first > self.start + 0.5 && passes(self.start, first.min(self.start + 1.5), 0.) {
                candidates.push(self.start)
            }
        }
        for &t in &self.down {
            if t >= self.start - 0.05 && t <= self.end - 0.25 {
                let t = t.max(self.start);
                if candidates.last().is_none_or(|last| t - last > 0.02) {
                    candidates.push(t)
                }
            }
        }
        let mut fallback = None;
        for (i, &t) in candidates.iter().enumerate() {
            let end = (t + 1.5).min(self.end);
            if fallback.is_none() && self.power("rmsDb", t, end) >= self.body - 5. {
                fallback = Some(t)
            }
            if !passes(t, end, 0.) || !passes(t, (t + 0.45).min(self.end), 1.) {
                continue;
            }
            if i > 0 {
                let prev = candidates[i - 1];
                if t - prev <= self.bar() + 0.08 && passes(prev, (prev + 0.8).min(self.end), 0.) {
                    return prev;
                }
            }
            return t;
        }
        fallback.unwrap_or(self.start)
    }

    fn active_end(&self, low: f64) -> f64 {
        let len = (self.end - self.start).max(1.);
        let floor = self
            .end
            .min(self.start + len * if len < 90. { 0.65 } else { 0.72 });
        let passes = |a: f64, b: f64| {
            let rms = self.power("rmsDb", a, b);
            b > a + 0.02
                && rms >= self.body - 6.
                && (self.power("lowDb", a, b) >= low - 7.5 || rms >= self.body - 5.)
        };
        let mut active = floor;
        let mut t = self.end;
        while t > floor + 0.05 {
            if passes((t - 0.25).max(floor), t) && passes((t - 0.5).max(floor), t) {
                active = t;
                break;
            }
            t -= 0.25;
        }
        let outro = n(&self.an["outro"], "start");
        if outro >= floor
            && outro <= active
            && outro + 0.05 < self.end
            && self.power("rmsDb", outro, (outro + 6.).min(self.end)) < self.body - 6.
        {
            active = outro;
        }
        r3(active)
    }

    // Quarter-second slots bridge fills up to 1.5 s. Refine both edges at
    // curve resolution so a quiet intro never becomes part of the drop.
    fn spans(
        &self,
        low: f64,
        interval: (f64, f64),
        margins: (f64, f64),
        length: f64,
    ) -> Vec<(f64, f64)> {
        let start = interval.0.max(self.start);
        let end = interval.1.min(self.end);
        if end - start < length {
            return vec![];
        }
        let (r, l) = (self.body - margins.0, low - margins.1);
        let passes = |a, b| self.power("rmsDb", a, b) >= r && self.power("lowDb", a, b) >= l;
        let mut runs: Vec<(f64, f64)> = vec![];
        let mut t = start;
        while t < end - 0.05 {
            let next = end.min(t + 0.25);
            if passes(t, next) {
                if let Some(last) = runs.last_mut().filter(|s| t - s.1 <= 1.5) {
                    last.1 = next
                } else {
                    runs.push((t, next))
                }
            }
            t += 0.25;
        }
        let rate = self.rate;
        let active = |&i: &usize| {
            num(&self.an["curves"]["rmsDb"][i]) >= r && num(&self.an["curves"]["lowDb"][i]) >= l
        };
        runs.into_iter()
            .filter_map(|(a, b)| {
                let first = ((a - 0.25).max(start) * rate).floor() as usize;
                let limit = ((a + 0.25).min(b) * rate).ceil() as usize;
                let a = (first..limit)
                    .find(active)
                    .map_or(a, |i| start.max(i as f64 / rate));
                let left = ((b - 0.25).max(a) * rate).floor() as usize;
                let last =
                    (((b + 0.25) * rate).ceil() as usize + 1).min((end * rate).ceil() as usize);
                let b = (left..last)
                    .rev()
                    .find(active)
                    .map_or(b, |i| end.min((i + 1) as f64 / rate));
                (b - a >= length && (margins.0 != 3.5 || passes(a, b))).then_some((r3(a), r3(b)))
            })
            .collect()
    }
    pub(super) fn chorus(&self) -> &[Value] {
        let st = &self.an["structure"];
        st["likelyChorus"]["group"]
            .as_u64()
            .map(|g| arr(&st["groups"][g as usize]["occurrences"]))
            .unwrap_or_default()
    }

    pub(super) fn strong(&self) -> Strong {
        let mut values: Vec<_> = self
            .slice("lowDb", self.start, self.end)
            .iter()
            .map(num)
            .filter(|v| v.is_finite())
            .collect();
        let low = if values.is_empty() {
            self.body - 6.
        } else {
            let i = ((values.len() - 1) as f64 * 0.7).floor() as usize;
            *values.select_nth_unstable_by(i, f64::total_cmp).1
        };
        let full = self.full_beat(low);
        let st = &self.an["structure"];
        let chorus = &st["likelyChorus"];
        let mut spans = vec![];
        let range = |s: &Value| (n(s, "start"), n(s, "end"));
        if !chorus.is_null() {
            for occ in self.chorus() {
                spans.extend(self.spans(low, range(occ), (4.5, 6.), 4.))
            }
            for seg in arr(&st["segments"]) {
                let (a, b) = range(seg);
                if b - a < 4. {
                    continue;
                }
                if seg["group"] == chorus["group"] {
                    spans.extend(self.spans(low, (a, b), (4.5, 6.), 4.));
                } else if n(seg, "chorusLikelihood") >= 0.4
                    || (self.power("rmsDb", a, b) >= self.body - 2.5
                        && self.power("lowDb", a, b) >= low - 4.)
                {
                    spans.extend(self.spans(low, (a, b), (4., 5.5), 4.));
                }
            }
        }
        if !arr(&self.an["sections"]).is_empty() {
            for seg in arr(&self.an["sections"]) {
                spans.extend(self.spans(low, range(seg), (3.5, 5.), 5.))
            }
        } else {
            let mut cuts = vec![self.start, self.end];
            cuts.extend(
                nums(&self.an["sectionBoundaries"])
                    .into_iter()
                    .filter(|&t| t > self.start + 0.5 && t < self.end - 0.5),
            );
            cuts.sort_by(f64::total_cmp);
            for w in cuts.windows(2) {
                spans.extend(self.spans(low, (w[0], w[1]), (3.5, 5.), 5.))
            }
        }
        if chorus.is_null() || spans.is_empty() {
            spans.extend(self.spans(low, (self.start, self.end), (3.5, 5.), 6.))
        }
        spans.sort_by(|x, y| x.0.total_cmp(&y.0));
        let mut sections: Vec<(f64, f64)> = vec![];
        for (start, end) in spans {
            if let Some(last) = sections.last_mut().filter(|p| start <= p.1 + 0.25) {
                last.1 = last.1.max(end)
            } else {
                sections.push((start, end))
            }
        }
        let first = sections
            .iter()
            .find(|&&(a, b)| b > full + 1. && a >= full - 2. && a <= full + 4.)
            .map_or(full, |s| s.0);
        Strong {
            low: round(low * 10.) / 10.,
            full: r3(full),
            first: r3(first),
            active: self.active_end(low),
            sections,
        }
    }
    pub(super) fn exit_window(&self, lead: f64, tail: f64) -> (f64, f64, f64) {
        let anchor = self.strong.active;
        let len = (anchor - self.start).max(1.);
        let min = self.start + lead + 0.05;
        let mut earliest = min
            .max(self.start + len * 0.74)
            .max(anchor - (len * 0.18).clamp(14., 22.));
        let mut latest =
            (self.end - tail - 0.05).min(anchor + (self.end - anchor - tail).clamp(0., 4.));
        if earliest > latest {
            earliest = min.max(latest.min(self.start + len * 0.72)).min(latest)
        }
        if latest < self.start + 0.5 {
            latest = latest.clamp(self.start, self.end);
            earliest = earliest.max(self.start)
        }
        let outro = n(&self.an["outro"], "start");
        let ideal = if outro >= earliest
            && outro <= latest
            && self.power("rmsDb", outro, self.end.min(outro + 2.)) >= self.body - 6.
        {
            outro
        } else {
            (anchor - (len * 0.04).min(4.)).clamp(earliest, latest)
        };
        (r3(earliest), r3(ideal), r3(latest))
    }
    pub(super) fn entry(&self, need: f64, max_skip: f64) -> Option<Entry> {
        let limit = self.end - need;
        if limit < self.start - 0.005 {
            return None;
        }
        let cue = |start: f64, beat: f64| {
            Some(Entry {
                entry: r3(start),
                first: r3(beat),
                pickup: r3((beat - start).max(0.)),
            })
        };
        let beats = || {
            self.down
                .iter()
                .copied()
                .filter(|&t| t >= self.start - 0.005)
        };
        if max_skip <= 0. || self.strong.full <= self.start + 4. {
            return cue(self.start, beats().next().unwrap_or(self.start));
        }
        let max_skip = max_skip
            .min(34.)
            .min(((self.end - self.start) * 0.26).max(16.));
        let cands: Vec<_> = beats()
            .take_while(|&t| t <= limit.min(self.start + max_skip) + 0.005)
            .collect();
        let first = *cands.first()?;
        let low = self.strong.low;
        let rms = |t: f64| self.power("rmsDb", t, self.end.min(t + 1.5));
        let bass = |t: f64| self.power("lowDb", t, self.end.min(t + 1.5));
        let passes = |t: f64| {
            let end = self.end.min(t + 0.45);
            let on_rms = self.power("rmsDb", t, end);
            let on_low = self.power("lowDb", t, end);
            t + 0.05 < self.end
                && rms(t) >= self.body - 5.5
                && (bass(t) >= low - 7.5 || (on_rms >= self.body - 6. && on_low >= low - 6.5))
                && on_rms >= self.body - 6.8
                && on_low >= low - 8.
        };
        let next = |t: f64| beats().find(|&x| x > t + 0.05 && x <= self.end - 0.5);
        let mut chosen = None;
        for (i, &t) in cands.iter().enumerate() {
            if !passes(t) {
                continue;
            }
            chosen.get_or_insert(t);
            if let Some(x) = cands
                .get(i + 1)
                .copied()
                .or_else(|| next(t))
                .filter(|&x| x <= self.end - 0.5)
            {
                let y = cands.get(i + 2).copied().or_else(|| next(x));
                if !passes(x) && !y.is_some_and(|v| v <= self.end - 0.5 && passes(v)) {
                    continue;
                }
                let full = self.strong.full - 0.5;
                if i + 1 < cands.len()
                    && passes(x)
                    && t < full
                    && x >= full
                    && (bass(x) - bass(t) >= 1.5 || rms(x) - rms(t) >= 2.)
                {
                    chosen = Some(x);
                    break;
                }
            }
            chosen = Some(t);
            break;
        }
        if let Some(t) = chosen {
            cue(
                if t - self.start <= 2. * self.beat {
                    self.start
                } else {
                    t
                },
                t,
            )
        } else {
            cue(
                self.start,
                cands
                    .into_iter()
                    .find(|&t| t + 0.05 < self.end && rms(t) >= self.body - 8.5)
                    .unwrap_or(first),
            )
        }
    }
}
