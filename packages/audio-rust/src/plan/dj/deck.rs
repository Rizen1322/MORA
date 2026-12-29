use super::*;

#[derive(Clone, Copy)]
pub(super) struct DropPoint {
    pub time: f64,
    pub confidence: f64,
}

pub(super) struct Deck<'a> {
    pub track: &'a Value,
    pub an: &'a Value,
    pub dj: &'a Value,
    pub down: Vec<f64>,
    pub start: f64,
    pub end: f64,
    pub body: f64,
    pub rate: f64,
    pub beat: f64,
    pub bpm: f64,
    pub gain: f64,
    pub strong: Strong,
    pub stable: bool,
    pub strict: bool,
}
impl<'a> Deck<'a> {
    pub fn new(t: &'a Value, settings: &Value) -> Option<Self> {
        let an = &t["analysis"];
        let (start, end, rate, body) = (
            n(an, "audibleStart"),
            n(an, "audibleEnd"),
            n(&an["curves"], "rate"),
            n(an, "bodyRmsDb"),
        );
        let len = n(t, "duration");
        let duration = n(an, "duration");
        if t["mixingAllowed"] != true
            || grid_trust(an)["trusted"] != true
            || ![start, end, rate, body, len, duration]
                .iter()
                .all(|v| v.is_finite())
            || rate <= 0.
            || rate > 200.
            || start < 0.
            || end <= start
            || end > len.min(duration) + 0.05
            || ["rmsDb", "lowDb", "midDb", "highDb", "midDensity"]
                .iter()
                .any(|k| {
                    (arr(&an["curves"][*k]).len() as f64) < ((end * rate).floor() - 1.).max(1.)
                })
        {
            return None;
        }
        let grid = &an["beat"];
        let down = nums(&grid["downbeats"]);
        let (beat, bpm, conf, dc, jitter) = (
            n(grid, "period"),
            n(grid, "bpm"),
            n(grid, "confidence"),
            n(grid, "downbeatConfidence"),
            n(grid, "jitterMs"),
        );
        if ![beat, bpm, conf, dc, jitter].iter().all(|x| x.is_finite())
            || !(0.25..=1.5).contains(&beat)
            || (beat * bpm - 60.).abs() > 0.6
            || conf < 0.45
            || dc < 0.
            || jitter > 35.
            || down.len() < 2
            || down.iter().any(|x| !(0.0..=duration).contains(x))
            || down.windows(2).any(|p| p[1] <= p[0])
        {
            return None;
        }
        let stable = grid["stable"] == true;
        let strict = stable
            && conf >= 0.5
            && dc
                >= if conf >= 0.85 {
                    0.
                } else if conf >= 0.72 {
                    0.12
                } else {
                    0.3
                };
        let gain = if n(&an["loudness"], "truePeakDb").is_finite() {
            normalization_gain(an, settings["loudnessTarget"].as_f64())
        } else {
            0.
        };
        let mut d = Self {
            track: t,
            an,
            dj: &t["dj"],
            down,
            start,
            end,
            body,
            rate,
            beat,
            bpm,
            gain,
            strong: Strong::default(),
            strict,
            stable,
        };
        d.strong = d.strong();
        Some(d)
    }
    pub fn id(&self) -> &str {
        s(self.track, "id")
    }
    pub fn key(&self) -> &str {
        s(&self.an["key"], "camelot")
    }
    pub fn bar(&self) -> f64 {
        self.beat * 4.
    }
    pub fn slice(&self, key: &str, a: f64, b: f64) -> &[Value] {
        let levels = arr(&self.an["curves"][key]);
        let lo = ((a * self.rate).floor() as usize).min(levels.len() - 1);
        let hi = ((b * self.rate).ceil() as usize).clamp(lo + 1, levels.len());
        &levels[lo..hi]
    }
    pub fn measure(&self, key: &str, a: f64, b: f64) -> f64 {
        let p = self.slice(key, a, b);
        if key == "midDensity" {
            return p.iter().map(num).sum::<f64>() / p.len() as f64;
        }
        let sum = p.iter().map(|x| 10f64.powf(num(x) / 10.)).sum::<f64>();
        10. * (sum / p.len() as f64).max(1e-12).log10()
    }
    pub fn rms(&self, a: f64, b: f64) -> f64 {
        self.measure("rmsDb", a, b)
    }
    pub fn low(&self, a: f64, b: f64) -> f64 {
        self.measure("lowDb", a, b)
    }
    pub fn vocal(&self, a: f64, b: f64) -> f64 {
        for (src, key) in [
            (self.dj, "vocalLikelihood"),
            (&self.an["vocalActivity"], "values"),
        ] {
            let rate = n(src, "rate");
            let values = arr(&src[key]);
            if !values.is_empty() && rate > 0. {
                let lo = ((a * rate).floor() as usize).min(values.len() - 1);
                let hi = ((b * rate).ceil() as usize).clamp(lo + 1, values.len());
                let x = values[lo..hi].iter().map(num).sum::<f64>() / (hi - lo) as f64;
                if x.is_finite() {
                    return x;
                }
            }
        }
        let md = self.measure("midDensity", a, b);
        if md.is_finite() {
            (md * 0.6).clamp(0., 1.)
        } else {
            0.25
        }
    }
    pub fn key_at(&self, t: f64) -> &str {
        let local = &self.an["local"];
        if local.is_null() {
            return if n(&self.an["key"], "confidence") >= 0.4 {
                self.key()
            } else {
                ""
            };
        }
        let i = (t * n(local, "rate")).floor() as usize;
        if num(&local["keyConfidence"][i]) >= 0.35 {
            local["camelot"][i].as_str().unwrap_or_default()
        } else {
            ""
        }
    }
    pub fn min_exit(&self) -> f64 {
        let anchor = self.strong.active;
        let len = (anchor - self.start).max(1.);
        let (frac, cut) = if len < 90. {
            (0.62, 0.36)
        } else {
            (0.70, 0.30)
        };
        (self.start + len * frac).max(anchor - (len * cut).min(36.))
    }
    pub fn marked(&self, t: f64) -> bool {
        (n(self.an, "phraseConfidence") >= 0.35
            && arr(&self.an["phrases"]).iter().any(|x| r3(num(x)) == r3(t)))
            || arr(&self.an["sectionBoundaries"])
                .iter()
                .any(|x| (num(x) - t).abs() <= 0.08)
    }
    pub fn handoffs(&self, lead: f64, tail: f64, preferred: Option<f64>) -> Vec<f64> {
        let (earliest, ideal, latest) = match preferred {
            Some(t) => (
                (self.start + lead + 0.05).max(t - 2.),
                t,
                self.end - tail - 0.05,
            ),
            None => self.exit_window(lead, tail),
        };
        if latest <= earliest {
            return vec![];
        }
        let mut times: Vec<_> = self
            .down
            .iter()
            .copied()
            .filter(|&t| t >= earliest && t <= latest)
            .collect();
        if let Some(target) = preferred {
            times.sort_by(|x, y| {
                (*x < target - 0.1)
                    .cmp(&(*y < target - 0.1))
                    .then_with(|| (x - target).abs().total_cmp(&(y - target).abs()))
            });
            return times;
        }
        let min = self.min_exit() + lead;
        if times.iter().any(|&t| t >= min) {
            times.retain(|&t| t >= min)
        }
        let mut scored: Vec<_> = times
            .into_iter()
            .map(|t| {
                let pre = self.rms(self.start.max(t - 2. * self.beat), t);
                let cues = self.rms(self.start.max(t - lead), t);
                let loud = pre >= self.body - 6.5;
                let good = cues >= self.body - 7.5;
                let middle = |a: f64, b: f64| t > a + 0.5 && t < b - 2. * self.bar();
                let mid = self.strong.sections.iter().any(|&(a, b)| middle(a, b))
                    || self
                        .chorus()
                        .iter()
                        .any(|o| middle(n(o, "start"), n(o, "end")));
                let drums = arr(&self.dj["drumOutros"])
                    .iter()
                    .any(|o| t >= n(o, "start") - 0.1 && t <= n(o, "end") + 0.1);
                let mut score = if loud { 0.45 } else { -2. };
                if !good {
                    score -= 1.2
                }
                if self.marked(t) {
                    score += 0.35
                }
                if drums {
                    score += 0.25
                }
                score += 0.38 * closure_at(&self.an["structure"], t, 1.5);
                if mid {
                    score -= 0.75
                }
                score += 0.40 * (-(t - ideal).abs() / 6.).exp();
                score -= 0.25
                    * self.vocal(self.start.max(t - self.bar()), self.end.min(t + self.beat))
                    + 0.012 * (self.end - t).max(0.);
                (loud && good, score, t)
            })
            .collect();
        scored.sort_by(|x, y| y.0.cmp(&x.0).then_with(|| y.1.total_cmp(&x.1)));
        scored.into_iter().map(|c| c.2).collect()
    }
    pub fn drop_at(&self, skip: f64) -> Option<DropPoint> {
        let limit = self.start + skip.min(34.).min(((self.end - self.start) * 0.26).max(16.));
        let min = self.start + (2. * self.beat).min(2.);
        let valid = |t: f64| t >= min && t <= limit && t + self.bar() <= self.end;
        let mut best = None;
        let mut score = f64::NEG_INFINITY;
        let rank = |t: f64, conf: f64| {
            conf * (-(t - self.strong.full).max(0.) / 14.).exp()
                + if (t - self.strong.first).abs() <= 3. {
                    0.25
                } else {
                    0.
                }
        };
        for drop in arr(&self.dj["drops"]) {
            let Some(&t) = self
                .down
                .iter()
                .find(|&&x| (x - n(drop, "time")).abs() <= 0.3 * self.beat)
            else {
                continue;
            };
            if !valid(t) || self.rms(t, t + 2. * self.beat) < self.body - 4. {
                continue;
            }
            let value = rank(
                t,
                n(drop, "confidence") * (n(drop, "impactDb") / 8.).clamp(0.4, 1.6),
            );
            if value > score {
                score = value;
                best = Some(DropPoint {
                    time: t,
                    confidence: n(drop, "confidence"),
                })
            }
        }
        if best.is_some() {
            return best;
        }
        let low = self.low(self.start, self.end);
        for &t in &self.down {
            if !valid(t) {
                continue;
            }
            let (a, b) = (self.start.max(t - 2. * self.beat), t + 2. * self.beat);
            let (post, bass) = (self.rms(t, b), self.low(t, b));
            let hit = post - self.rms(a, t);
            if hit < 3.
                || bass < low - 5.
                || post < self.body - 4.
                || self.rms(b, self.end.min(t + 5. * self.beat)) < self.body - 6.
            {
                continue;
            }
            let value = rank(
                t,
                ((hit + (bass - self.low(a, t)).max(0.)) / 18.).clamp(0., 1.),
            );
            if value > score {
                score = value;
                best = Some(DropPoint {
                    time: t,
                    confidence: ((hit + (bass - self.low(a, t)).max(0.)) / 18.).clamp(0., 1.),
                })
            }
        }
        best
    }
    fn body_low(&self) -> f64 {
        let start = self.start + 3.;
        let mut v: Vec<_> = self
            .slice("lowDb", start, (start + 6.).max(self.end - 3.))
            .iter()
            .map(num)
            .filter(|v| v.is_finite())
            .collect();
        if v.is_empty() {
            return -16.;
        }
        let i = ((v.len() - 1) as f64 * 0.72).floor() as usize;
        *v.select_nth_unstable_by(i, f64::total_cmp).1
    }
    pub fn drop_entry(&self, bars: &[f64], skip: f64, bar: f64) -> Option<(f64, f64, f64, bool)> {
        let min = self.start + (1.6 * bar).max(2.2);
        let max = (self.end - 4. * bar).min(self.start + (skip + 24.).max(24.));
        if skip >= 4. {
            if let Some(t) = self
                .drop_at(skip.max(24.))
                .map(|p| p.time)
                .filter(|&t| t >= min && t <= max)
            {
                if self.low(t, t + 2. * bar) >= self.body_low() - 3.5
                    && self.rms(t, t + 2. * bar) >= self.body - 3.8
                {
                    for &pre in bars {
                        let entry = r3(t - pre * bar);
                        if entry >= self.start + 0.05
                            && entry <= self.start + skip + 0.001
                            && self.rms(entry, t) >= self.body - 13.5
                        {
                            return Some((entry, t, pre, true));
                        }
                    }
                }
            }
        }
        let pre = bars[0];
        let cue = self.entry(pre * bar, skip)?;
        Some((cue.entry, r3(cue.first + pre * bar), pre, false))
    }
    pub fn bed(&self, bars: f64, skip: f64, quiet: bool) -> Option<f64> {
        let len = bars.max(2.) * self.bar();
        let max = (self.start + skip).min(self.end - len - 1.);
        let threshold = self.body_low() - 5.8;
        let mut best = None;
        let mut score = f64::NEG_INFINITY;
        for &t in &self.down {
            if t < self.start + 0.1 || t > max {
                continue;
            }
            let mut value = 16.;
            let mut a = t;
            while a < t + len - 0.3 {
                let b = (t + len).min(a + 1.8);
                if self.rms(a, b) < self.body - 5.8 || self.low(a, b) < threshold {
                    value = -28.;
                    break;
                }
                a += 1.8;
            }
            for k in ["phrases", "sectionBoundaries"] {
                if arr(&self.an[k]).iter().any(|v| (num(v) - t).abs() <= 0.22) {
                    value += 2.5
                }
            }
            if quiet {
                value -= 9. * self.measure("midDensity", t, t + len)
            }
            value -= 0.05 * (t - self.start);
            if value > score {
                best = Some(r3(t));
                score = value
            }
        }
        best.or_else(|| (self.start + len < self.end).then(|| r3(self.start)))
    }
}
