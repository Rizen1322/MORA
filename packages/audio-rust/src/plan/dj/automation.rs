use super::*;

pub(super) fn curve(a: f64, b: f64, f: impl Fn(f64) -> f64, count: usize) -> Points {
    if b <= a {
        return vec![[r3(a), r3(f(1.))]];
    }
    shape(a, b, f, count)
}
pub(super) fn smooth(a: f64, b: f64, f: impl Fn(f64) -> f64) -> Points {
    curve(a, b, f, 8)
}

fn points_in(mut v: Points, end: f64, lo: f64) -> Points {
    let end = r3(end).max(0.01);
    for p in &mut v {
        p[0] = r3(p[0].clamp(0., end));
        p[1] = r3(p[1].clamp(lo, 1.));
    }
    v.sort_by(|x, y| x[0].total_cmp(&y[0]));
    let mut out: Points = vec![];
    for p in v {
        if out.last().is_some_and(|x| x[0] == p[0]) {
            out.pop();
        }
        out.push(p)
    }
    if out.is_empty() {
        return vec![[0., lo], [end, lo]];
    }
    if out[0][0] > 0. {
        out.insert(0, [0., out[0][1]])
    }
    if let Some(&[t, v]) = out.last() {
        if t < end {
            out.push([end, v])
        }
    }
    out
}

pub(super) struct Lanes {
    duration: f64,
    delay: f64,
    pub list: Vec<Value>,
}
impl Lanes {
    pub fn new(duration: f64, delay: f64) -> Self {
        Self {
            duration,
            delay,
            list: vec![],
        }
    }
    pub fn set(&mut self, deck: &str, name: &str, knots: impl Into<Points>) {
        let end = if deck == "A" {
            self.duration
        } else {
            r3(self.duration - self.delay).max(0.02)
        };
        let mut v = knots.into();
        let incoming = deck == "B" && name == "gain";
        let needs_ramp =
            |v: &Points| incoming && v.first().is_some_and(|p| p[0] == 0. && p[1] > 0.001);
        let ramp = |v: &mut Points, t: f64| {
            let level = v[0][1];
            v.retain(|p| p[0] > t);
            v.splice(..0, [[0., 0.], [t, level]]);
        };
        if needs_ramp(&v) {
            ramp(&mut v, (end * 0.25).min(0.015))
        }
        let mut v = points_in(v, end, if name == "filter" { -1. } else { 0. });
        if needs_ramp(&v) {
            ramp(&mut v, r3((end * 0.25).min(0.025)));
            v = points_in(v, end, 0.)
        }
        let lane = json!({"deck":deck,"lane":name,"points":v});
        if let Some(old) = self
            .list
            .iter_mut()
            .find(|p| p["deck"] == deck && p["lane"] == name)
        {
            *old = lane
        } else {
            self.list.push(lane)
        }
    }
    pub fn punch(&mut self, pickup: f64, sharp: bool) {
        let span = (self.duration - self.delay).max(0.05);
        if pickup > 0.04 {
            let end = span.min(pickup);
            let ramp = (end * 0.35).min(0.02);
            if sharp {
                self.set(
                    "B",
                    "gain",
                    [
                        [0., 0.],
                        [ramp, 0.22],
                        [(end - 0.03).max(ramp), 0.22],
                        [end, 1.],
                        [span, 1.],
                    ],
                )
            } else {
                let mut p = vec![[0., 0.], [ramp, 0.55]];
                p.extend(curve(ramp, end, |u| 0.55 + 0.45 * sin_up(u), 4));
                p.push([span, 1.]);
                self.set("B", "gain", p);
            }
        } else {
            let fade = if sharp {
                if pickup > 0. {
                    pickup.min(0.004)
                } else {
                    0.004
                }
            } else {
                0.02
            };
            self.set(
                "B",
                "gain",
                [[0., 0.], [(span * 0.4).min(fade), 1.], [span, 1.]],
            );
        }
        self.set("B", "low", [[0., 1.], [span, 1.]]);
    }
    pub fn warm(&mut self, beat: f64, pickup: f64, depth: f64, open: f64, gain: f64) {
        let span = self.duration - self.delay;
        let end = span.min(pickup + open * beat);
        let mut p = if pickup > 0.02 {
            smooth(0., pickup.min(span), sin_up)
        } else {
            // With no preroll, let the transient through before the slower swell.
            let mut onset = vec![[0., 0.]];
            onset.extend(smooth(0.012, span.min(gain * beat), |u| {
                0.4 + 0.6 * sin_up(u)
            }));
            onset
        };
        p.push([span, 1.]);
        self.set("B", "gain", p);
        let mut p = vec![[0., depth], [pickup, depth]];
        p.extend(smooth(pickup, end, |u| depth * (1. - smoothstep(u))));
        p.push([span, 0.]);
        self.set("B", "filter", p);
    }
    pub fn snap(&mut self, swap: f64, beat: f64, seconds: f64) {
        let cut = seconds.clamp(0.02, (0.1 * beat).clamp(0.02, 0.05));
        self.set(
            "A",
            "low",
            [
                [0., 1.],
                [(swap - cut).max(0.), 1.],
                [swap, 0.],
                [self.duration, 0.],
            ],
        );
        let b = (swap - self.delay).max(0.);
        let span = self.duration - self.delay;
        self.set(
            "B",
            "low",
            [[0., 0.], [(b - cut).max(0.), 0.], [b, 1.], [span, 1.]],
        );
    }
}
pub(super) struct Glide {
    pub span: f64,
    pickup: f64,
    ratio: f64,
    pub duration: f64,
    pub swap: f64,
    pub beat: f64,
}
impl Glide {
    pub fn new(bars: f64, beat: f64, ratio: f64) -> Self {
        Self::with_pickup(bars, beat, ratio, 0.)
    }
    pub fn with_pickup(bars: f64, beat: f64, ratio: f64, pickup: f64) -> Self {
        let span = bars * 4. * beat + pickup;
        let avg = if (ratio - 1.).abs() > 0.0001 {
            (1. + 1. / ratio) / 2.
        } else {
            1.
        };
        let mut g = Self {
            span,
            pickup,
            ratio,
            duration: r3(span / avg),
            swap: 0.,
            beat,
        };
        g.swap = r3(g.time(bars * 2. * beat));
        g.beat = beat / g.rate(g.swap);
        g
    }
    pub fn active(&self) -> bool {
        (self.ratio - 1.).abs() > 0.0001
    }
    fn rate(&self, t: f64) -> f64 {
        if !self.active() {
            return 1.;
        }
        1. + (1. / self.ratio - 1.) * smoothstep((t / self.duration).clamp(0., 1.))
    }
    // Musical offsets start at the first downbeat, after any preserved pickup.
    pub fn time(&self, x: f64) -> f64 {
        let x = x + self.pickup;
        if !self.active() {
            return x.clamp(0., self.duration);
        }
        if x >= self.span {
            return self.duration;
        }
        let (mut lo, mut hi) = (0., 1.);
        for _ in 0..20 {
            let u: f64 = (lo + hi) / 2.;
            if self.duration * (u + (1. / self.ratio - 1.) * u.powi(3) * (1. - 0.5 * u)) < x {
                lo = u
            } else {
                hi = u
            }
        }
        self.duration * (lo + hi) / 2.
    }
    pub fn apply(&self, p: &mut Value) {
        if !self.active() {
            return;
        }
        let mut a = vec![];
        let mut b = vec![];
        for i in 0..=12 {
            let t = self.duration * i as f64 / 12.;
            let rate = self.rate(t);
            a.push([r3(t), round(rate * 1e6) / 1e6]);
            b.push([
                r3(t),
                if i == 12 {
                    1.
                } else {
                    round(rate * self.ratio * 1e6) / 1e6
                },
            ]);
        }
        p["tempoA"] = json!(a);
        p["tempoB"] = json!(b);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn lanes_clamp_merge_and_declick() {
        let mut lanes = Lanes::new(4., 1.);
        lanes.set("B", "gain", [[0., 0.9], [1., 0.5], [1., 1.3], [6., 1.]]);
        assert_eq!(
            lanes.list[0]["points"],
            json!([[0., 0.], [0.015, 0.9], [1., 1.], [3., 1.]])
        );
    }
    #[test]
    fn glide_tracks_measured_beats() {
        for ratio in [0.92, 1., 1.08] {
            let g = Glide::new(8., 0.5, ratio);
            assert!((g.time(8.) - g.swap).abs() < 0.001);
            assert!((g.time(16.) - g.duration).abs() < 0.001);
        }
    }
}
