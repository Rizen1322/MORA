use crate::wsola::round;
use serde_json::Value;
use std::f64::consts::{FRAC_1_SQRT_2, PI, SQRT_2};

#[derive(Clone, Copy, Default)]
pub struct Coefs {
    pub b0: f64,
    pub b1: f64,
    pub b2: f64,
    pub a1: f64,
    pub a2: f64,
}
fn norm(b0: f64, b1: f64, b2: f64, a0: f64, a1: f64, a2: f64) -> Coefs {
    Coefs {
        b0: b0 / a0,
        b1: b1 / a0,
        b2: b2 / a0,
        a1: a1 / a0,
        a2: a2 / a0,
    }
}
fn filter(sr: f64, f: f64, mode: u8) -> Coefs {
    let w = 2. * PI * f / sr;
    let c = w.cos();
    let a = w.sin() / (2. * FRAC_1_SQRT_2);
    match mode {
        0 => norm(
            (1. - c) / 2.,
            1. - c,
            (1. - c) / 2.,
            1. + a,
            -2. * c,
            1. - a,
        ),
        1 => norm(
            (1. + c) / 2.,
            -(1. + c),
            (1. + c) / 2.,
            1. + a,
            -2. * c,
            1. - a,
        ),
        _ => norm(1. - a, -2. * c, 1. + a, 1. + a, -2. * c, 1. - a),
    }
}
fn peaking(sr: f64, f: f64, gain: f64) -> Coefs {
    let a = 10f64.powf(gain / 40.);
    let w = 2. * PI * f / sr;
    let c = w.cos();
    let alpha = w.sin() / (2. * SQRT_2);
    norm(
        1. + alpha * a,
        -2. * c,
        1. - alpha * a,
        1. + alpha / a,
        -2. * c,
        1. - alpha / a,
    )
}
#[allow(dead_code)]
fn magnitude(c: Coefs, sr: f64, f: f64) -> f64 {
    let w = 2. * PI * f / sr;
    let (cr, ci, c2r, c2i) = (w.cos(), -w.sin(), (2. * w).cos(), -(2. * w).sin());
    let (nr, ni) = (c.b0 + c.b1 * cr + c.b2 * c2r, c.b1 * ci + c.b2 * c2i);
    let (dr, di) = (1. + c.a1 * cr + c.a2 * c2r, c.a1 * ci + c.a2 * c2i);
    ((nr * nr + ni * ni) / (dr * dr + di * di)).sqrt()
}
#[derive(Clone, Copy, Default)]
pub struct Biquad {
    pub c: Coefs,
    z1: f64,
    z2: f64,
}
impl Biquad {
    pub fn step(&mut self, x: f64) -> f64 {
        let c = self.c;
        let y = c.b0 * x + self.z1;
        self.z1 = c.b1 * x - c.a1 * y + self.z2;
        self.z2 = c.b2 * x - c.a2 * y;
        y
    }
    fn new(c: Coefs) -> Self {
        Self {
            c,
            ..Self::default()
        }
    }
    fn reset(&mut self) {
        self.z1 = 0.;
        self.z2 = 0.;
    }
}
struct Splitter {
    b: [Biquad; 11],
}
impl Splitter {
    #[allow(dead_code)]
    fn new(sr: f64) -> Self {
        Self::with_crossover(sr, 180.)
    }
    fn with_crossover(sr: f64, low_mid_hz: f64) -> Self {
        let l = filter(sr, low_mid_hz, 0);
        let h = filter(sr, low_mid_hz, 1);
        let l2 = filter(sr, 2500., 0);
        let h2 = filter(sr, 2500., 1);
        Self {
            b: [
                l,
                l,
                h,
                h,
                l2,
                l2,
                h2,
                h2,
                filter(sr, 2500., 2),
                filter(sr, low_mid_hz, 2),
                filter(sr, 2500., 2),
            ]
            .map(Biquad::new),
        }
    }
    fn full(&mut self, x: f64, g: [f64; 3]) -> f64 {
        let b = &mut self.b;
        let v = b[0].step(x);
        let v = b[1].step(v);
        let low = b[8].step(v);
        let v = b[2].step(x);
        let rest = b[3].step(v);
        let v = b[4].step(rest);
        let mid = b[5].step(v);
        let v = b[6].step(rest);
        let high = b[7].step(v);
        g[0] * low + g[1] * mid + g[2] * high
    }
    fn unity(&mut self, x: f64) -> f64 {
        let v = self.b[9].step(x);
        self.b[10].step(v)
    }
}
pub struct Isolator {
    l: Splitter,
    r: Splitter,
    warm: f64,
    full: f64,
    uni: f64,
}
impl Isolator {
    pub fn new(sr: f64) -> Self {
        Self::new_with_crossover(sr, 180.)
    }
    pub fn new_with_crossover(sr: f64, low_mid_hz: f64) -> Self {
        Self {
            l: Splitter::with_crossover(sr, low_mid_hz),
            r: Splitter::with_crossover(sr, low_mid_hz),
            warm: round(sr * 0.05),
            full: f64::INFINITY,
            uni: f64::INFINITY,
        }
    }
    pub fn reset(&mut self) {
        for b in self.l.b.iter_mut().chain(self.r.b.iter_mut()) {
            b.reset();
        }
        self.full = f64::INFINITY;
        self.uni = f64::INFINITY;
    }
    pub fn process(
        &mut self,
        l: &mut [f32],
        r: &mut [f32],
        from: [f64; 3],
        to: [f64; 3],
        idle: bool,
    ) {
        let n = l.len() as f64;
        if n == 0. {
            return;
        }
        let unity = from == [1.; 3] && to == [1.; 3];
        let use_uni = unity && self.uni >= self.warm && (idle || self.full < self.warm);
        let run_full = !use_uni || (!idle && self.full < self.warm);
        let run_uni = use_uni || (unity && idle && self.uni < self.warm);
        self.full = if run_full { self.full + n } else { 0. };
        self.uni = if run_uni { self.uni + n } else { 0. };
        let mut g = from;
        let delta = std::array::from_fn::<_, 3, _>(|i| (to[i] - from[i]) / n);
        for i in 0..l.len() {
            let (xl, xr) = (l[i] as f64, r[i] as f64);
            let (ul, ur) = if run_uni {
                (self.l.unity(xl), self.r.unity(xr))
            } else {
                (0., 0.)
            };
            let (fl, fr) = if run_full {
                (self.l.full(xl, g), self.r.full(xr, g))
            } else {
                (0., 0.)
            };
            l[i] = if use_uni { ul } else { fl } as f32;
            r[i] = if use_uni { ur } else { fr } as f32;
            for k in 0..3 {
                g[k] += delta[k];
            }
        }
    }
}

pub struct Sweep {
    sr: f64,
    smoothing: f64,
    value: f64,
    l1: f64,
    l2: f64,
    r1: f64,
    r2: f64,
    mode: i32,
    control: i32,
    a1: f64,
    a2: f64,
    a3: f64,
    k_cur: f64,
    resonance: f64,
}
impl Sweep {
    pub fn new(sr: f64) -> Self {
        Self {
            sr,
            smoothing: 1. - (-1. / (sr * 0.02)).exp(),
            value: 0.,
            l1: 0.,
            l2: 0.,
            r1: 0.,
            r2: 0.,
            mode: 1,
            control: 0,
            a1: 1.,
            a2: 0.,
            a3: 0.,
            k_cur: SQRT_2,
            resonance: 0.,
        }
    }
    pub fn set_resonance(&mut self, q: f64) {
        self.resonance = if q.is_finite() && q > 0. { q.min(8.) } else { 0. };
    }
    fn clear_state(&mut self) {
        self.value = 0.;
        self.l1 = 0.;
        self.l2 = 0.;
        self.r1 = 0.;
        self.r2 = 0.;
        self.control = 0;
        self.mode = 1;
        self.k_cur = SQRT_2;
    }
    pub fn reset(&mut self) {
        self.clear_state();
        self.resonance = 0.;
    }
    pub fn process(&mut self, l: &mut [f32], r: &mut [f32], from: f64, to: f64) {
        let from = from.clamp(-1., 1.);
        let to = to.clamp(-1., 1.);
        if from == 0. && to == 0. && self.value.abs() < 1e-6 {
            self.clear_state();
            return;
        }
        let step = (to - from) / l.len().max(1) as f64;
        let mut target = from;
        if self.resonance == 0. {
            for i in 0..l.len() {
                self.value += (target - self.value) * self.smoothing;
                target += step;
                let amount = self.value.abs();
                let mode = if self.value < 0. { -1 } else { 1 };
                if mode != self.mode {
                    self.mode = mode;
                    self.l1 = 0.;
                    self.l2 = 0.;
                    self.r1 = 0.;
                    self.r2 = 0.;
                    self.control = 0;
                }
                self.control -= 1;
                if self.control < 0 {
                    let upper = self.sr * 0.45;
                    let cutoff = if mode > 0 {
                        20. * ((6000f64.min(upper) / 20.).ln() * amount).exp()
                    } else {
                        upper * ((180. / upper).ln() * amount).exp()
                    };
                    let g = (PI * cutoff / self.sr).tan();
                    self.a1 = 1. / (1. + g * (g + SQRT_2));
                    self.a2 = g * self.a1;
                    self.a3 = g * self.a2;
                    self.control = 15;
                }
                let (xl, xr) = (l[i] as f64, r[i] as f64);
                let (vl, vr) = (xl - self.l2, xr - self.r2);
                let (bl, br) = (
                    self.a1 * self.l1 + self.a2 * vl,
                    self.a1 * self.r1 + self.a2 * vr,
                );
                let (ll, lr) = (
                    self.l2 + self.a2 * self.l1 + self.a3 * vl,
                    self.r2 + self.a2 * self.r1 + self.a3 * vr,
                );
                self.l1 = 2. * bl - self.l1;
                self.r1 = 2. * br - self.r1;
                self.l2 = 2. * ll - self.l2;
                self.r2 = 2. * lr - self.r2;
                let wet = (amount / 0.08).min(1.);
                l[i] = (xl + ((if mode > 0 { xl - SQRT_2 * bl - ll } else { ll }) - xl) * wet) as f32;
                r[i] = (xr + ((if mode > 0 { xr - SQRT_2 * br - lr } else { lr }) - xr) * wet) as f32;
            }
            return;
        }
        let k_res = SQRT_2.min(1. / self.resonance.max(FRAC_1_SQRT_2));
        let upper = self.sr * 0.45;
        for i in 0..l.len() {
            self.value += (target - self.value) * self.smoothing;
            target += step;
            let amount = self.value.abs();
            let mode = if self.value < 0. { -1 } else { 1 };
            if mode != self.mode {
                self.mode = mode;
                self.control = 0;
            }
            self.control -= 1;
            if self.control < 0 {
                let ramp = (amount / 0.15).min(1.);
                let k = SQRT_2 + (k_res - SQRT_2) * ramp;
                self.k_cur = k;
                let cutoff = if mode > 0 {
                    20. * ((10000f64.min(upper) / 20.).ln() * amount).exp()
                } else {
                    upper * ((120. / upper).ln() * amount).exp()
                };
                let g = (PI * cutoff / self.sr).tan();
                self.a1 = 1. / (1. + g * (g + k));
                self.a2 = g * self.a1;
                self.a3 = g * self.a2;
                self.control = 15;
            }
            let k = self.k_cur;
            let (xl, xr) = (l[i] as f64, r[i] as f64);
            let (vl, vr) = (xl - self.l2, xr - self.r2);
            let (bl, br) = (
                self.a1 * self.l1 + self.a2 * vl,
                self.a1 * self.r1 + self.a2 * vr,
            );
            let (bsl, bsr) = (bl.tanh(), br.tanh());
            let (ll, lr) = (
                self.l2 + self.a2 * self.l1 + self.a3 * vl,
                self.r2 + self.a2 * self.r1 + self.a3 * vr,
            );
            self.l1 = 2. * bsl - self.l1;
            self.r1 = 2. * bsr - self.r1;
            self.l2 = 2. * ll - self.l2;
            self.r2 = 2. * lr - self.r2;
            let wet = (amount / 0.08).min(1.);
            let (hl, hr) = (xl - k * bsl - ll, xr - k * bsr - lr);
            let hp_blend = ((self.value + 0.04) / 0.08).clamp(0., 1.);
            let (fl, fr) = (ll + (hl - ll) * hp_blend, lr + (hr - lr) * hp_blend);
            l[i] = (xl + (fl - xl) * wet) as f32;
            r[i] = (xr + (fr - xr) * wet) as f32;
        }
    }
}
fn hermite_sample(y0: f64, y1: f64, y2: f64, y3: f64, t: f64) -> f64 {
    let c0 = y1;
    let c1 = 0.5 * (y2 - y0);
    let c2 = y0 - 2.5 * y1 + 2. * y2 - 0.5 * y3;
    let c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
    ((c3 * t + c2) * t + c1) * t + c0
}

pub struct Echo {
    sr: f64,
    l: Vec<f32>,
    r: Vec<f32>,
    pos: usize,
    delay: usize,
    feedback: f64,
    hp: [f64; 2],
    hx: [f64; 2],
    lp: [f64; 2],
    ha: f64,
    la: f64,
    cur_la: f64,
    width: f64,
    hermite: bool,
    saturation: f64,
    zeros: usize,
    out: f64,
    out_step: f64,
    deadline: Option<f64>,
    deadline_fade: f64,
    delay_map: Vec<[f64; 2]>,
    delay_origin: f64,
}
impl Echo {
    pub fn new(sr: f64) -> Self {
        let n = (sr * 2.5).ceil() as usize;
        let la = 1. - (-2. * PI * 6000. / sr).exp();
        Self {
            sr,
            l: vec![0.; n],
            r: vec![0.; n],
            pos: 0,
            delay: 1,
            feedback: 0.5,
            hp: [0.; 2],
            hx: [0.; 2],
            lp: [0.; 2],
            ha: (-2. * PI * 250. / sr).exp(),
            la,
            cur_la: la,
            width: 0.,
            hermite: false,
            saturation: 0.,
            zeros: n,
            out: 1.,
            out_step: 0.,
            deadline: None,
            deadline_fade: 1.,
            delay_map: Vec::new(),
            delay_origin: 0.,
        }
    }
    pub fn reset(&mut self) {
        self.l.fill(0.);
        self.r.fill(0.);
        self.pos = 0;
        self.hp = [0.; 2];
        self.hx = [0.; 2];
        self.lp = [0.; 2];
        self.zeros = self.l.len();
        self.out = 1.;
        self.out_step = 0.;
        self.deadline = None;
        self.delay_map.clear();
        self.width = 0.;
        self.cur_la = self.la;
        self.hermite = false;
        self.saturation = 0.;
    }
    pub fn configure(&mut self, delay: f64, feedback: f64) {
        self.configure_opts(delay, feedback, None, None, false, None);
    }
    pub fn configure_opts(
        &mut self,
        delay: f64,
        feedback: f64,
        width: Option<f64>,
        lowpass_hz: Option<f64>,
        hermite: bool,
        saturation: Option<f64>,
    ) {
        self.reset();
        self.delay = (round(delay) as usize).clamp(1, self.l.len() - 1);
        // 0.85 keeps runaway away: the ring is high-passed (250 Hz) and low-passed (6 kHz) on every pass
        self.feedback = feedback.clamp(0., 0.85);
        self.width = width.filter(|x| x.is_finite()).map_or(0., |x| x.clamp(0., 1.));
        self.cur_la = lowpass_hz
            .filter(|x| x.is_finite())
            .map_or(self.la, |hz| 1. - (-2. * PI * hz.clamp(200., self.sr * 0.45) / self.sr).exp());
        self.hermite = hermite;
        self.saturation = saturation.filter(|x| x.is_finite()).map_or(0., |x| x.clamp(0., 1.));
    }
    pub fn process(&mut self, il: &[f32], ir: &[f32], l: &mut [f32], r: &mut [f32]) {
        self.process_at_with_duck(il, ir, l, r, 0., None);
    }
    pub fn set_delay_map(&mut self, points: Vec<[f64; 2]>, origin: f64) {
        self.delay_map = points;
        self.delay_origin = origin;
    }
    pub fn fade_out(&mut self, frames: f64) {
        self.out_step = 1. / frames.max(1.);
    }
    pub fn limit_tail_at(&mut self, frame: f64, fade: f64) {
        self.deadline = Some(frame);
        self.deadline_fade = fade.max(1.);
    }
    pub fn process_at(&mut self, il: &[f32], ir: &[f32], l: &mut [f32], r: &mut [f32], clock: f64) {
        self.process_at_with_duck(il, ir, l, r, clock, None);
    }
    pub fn process_at_with_duck(
        &mut self,
        il: &[f32],
        ir: &[f32],
        l: &mut [f32],
        r: &mut [f32],
        clock: f64,
        duck: Option<&[f64]>,
    ) {
        let len_ring = self.l.len();
        if self.zeros >= len_ring && self.out_step == 0. && il.iter().chain(ir).all(|v| *v == 0.) {
            self.hp = [0.; 2];
            self.hx = [0.; 2];
            self.lp = [0.; 2];
            return;
        }
        let use_simple = self.width == 0.
            && !self.hermite
            && self.saturation == 0.
            && self.cur_la == self.la
            && duck.is_none();
        for i in 0..l.len() {
            let tail = self.deadline.map_or(1., |end| {
                ((end - clock - i as f64) / self.deadline_fade).clamp(0., 1.)
            });
            if tail == 0. {
                return;
            }
            let delay = if self.delay_map.is_empty() { self.delay as f64 } else {
                let t = clock + i as f64 - self.delay_origin;
                let hi = self.delay_map.partition_point(|p| p[0] <= t);
                if hi == 0 { self.delay_map[0][1] }
                else if hi == self.delay_map.len() { self.delay_map[hi - 1][1] }
                else {
                    let [t0, v0] = self.delay_map[hi - 1];
                    let [t1, v1] = self.delay_map[hi];
                    v0 + (v1 - v0) * (t - t0) / (t1 - t0)
                }
            };
            let rp = (self.pos as f64 - delay + len_ring as f64) % len_ring as f64;
            let at = rp.floor() as usize;
            let fraction = rp - at as f64;
            let next = (at + 1) % len_ring;
            let y = if use_simple || !self.hermite {
                [
                    self.l[at] as f64 + (self.l[next] as f64 - self.l[at] as f64) * fraction,
                    self.r[at] as f64 + (self.r[next] as f64 - self.r[at] as f64) * fraction,
                ]
            } else {
                let i0 = if at == 0 { len_ring - 1 } else { at - 1 };
                let i3 = (next + 1) % len_ring;
                [
                    hermite_sample(self.l[i0] as f64, self.l[at] as f64, self.l[next] as f64, self.l[i3] as f64, fraction),
                    hermite_sample(self.r[i0] as f64, self.r[at] as f64, self.r[next] as f64, self.r[i3] as f64, fraction),
                ]
            };
            if self.out_step > 0. {
                self.out = (self.out - self.out_step).max(0.);
                if self.out == 0. {
                    self.reset();
                    return;
                }
            }
            if use_simple {
                l[i] = (l[i] as f64 + y[0] * self.out * tail) as f32;
                r[i] = (r[i] as f64 + y[1] * self.out * tail) as f32;
                for (c, &sample) in y.iter().enumerate() {
                    let h = self.ha * (self.hp[c] + sample - self.hx[c]);
                    self.hx[c] = sample;
                    self.hp[c] = h;
                    self.lp[c] += self.la * (h - self.lp[c]);
                }
                self.l[self.pos] = (il[i] as f64 + self.lp[0] * self.feedback) as f32;
                self.r[self.pos] = (ir[i] as f64 + self.lp[1] * self.feedback) as f32;
            } else {
                let d_gain = duck.map_or(1., |d| d[i]);
                l[i] = (l[i] as f64 + y[0] * self.out * tail * d_gain) as f32;
                r[i] = (r[i] as f64 + y[1] * self.out * tail * d_gain) as f32;
                for (c, &sample) in y.iter().enumerate() {
                    let h = self.ha * (self.hp[c] + sample - self.hx[c]);
                    self.hx[c] = sample;
                    self.hp[c] = h;
                    self.lp[c] += self.cur_la * (h - self.lp[c]);
                }
                let mut fbl = self.lp[0];
                let mut fbr = self.lp[1];
                if self.saturation > 0. {
                    let sat = self.saturation;
                    let drive = 1. + sat * 2.;
                    fbl = fbl * (1. - sat) + ((fbl * drive).tanh() / drive) * sat;
                    fbr = fbr * (1. - sat) + ((fbr * drive).tanh() / drive) * sat;
                }
                if self.width > 0. {
                    let w = self.width;
                    let mono_in = 0.5 * (il[i] as f64 + ir[i] as f64);
                    let win_l = il[i] as f64 * (1. - w) + mono_in * SQRT_2 * w;
                    let win_r = ir[i] as f64 * (1. - w);
                    let fb_l = fbl * (1. - w) + fbr * w;
                    let fb_r = fbr * (1. - w) + fbl * w;
                    self.l[self.pos] = (win_l + fb_l * self.feedback) as f32;
                    self.r[self.pos] = (win_r + fb_r * self.feedback) as f32;
                } else {
                    self.l[self.pos] = (il[i] as f64 + fbl * self.feedback) as f32;
                    self.r[self.pos] = (ir[i] as f64 + fbr * self.feedback) as f32;
                }
            }
            self.zeros = if self.l[self.pos] == 0. && self.r[self.pos] == 0. {
                self.zeros + 1
            } else {
                0
            };
            self.pos = (self.pos + 1) % len_ring;
        }
    }
}
struct Comb {
    data: Vec<f32>,
    index: usize,
    low: f64,
}
impl Comb {
    fn new(n: f64) -> Self {
        Self {
            data: vec![0.; (round(n) as usize).max(1)],
            index: 0,
            low: 0.,
        }
    }
    fn step(&mut self, input: f64) -> f64 {
        let v = self.data[self.index] as f64;
        self.low += (v - self.low) * 0.32;
        self.data[self.index] = (input + self.low * 0.72) as f32;
        self.index = (self.index + 1) % self.data.len();
        v
    }
    fn reset(&mut self) {
        self.data.fill(0.);
        self.index = 0;
        self.low = 0.;
    }
}
pub struct Reverb {
    l: [Comb; 4],
    r: [Comb; 4],
    mix: f64,
    pub target: f64,
    glide: f64,
    clean: bool,
}
impl Reverb {
    pub fn new(sr: f64) -> Self {
        Self {
            l: [0.0297, 0.0371, 0.0411, 0.0437].map(|s| Comb::new(s * sr)),
            r: [0.0302, 0.0383, 0.0403, 0.0451].map(|s| Comb::new(s * sr)),
            mix: 0.,
            target: 0.,
            glide: 1. - (-1. / (0.025 * sr)).exp(),
            clean: true,
        }
    }
    pub fn reset(&mut self) {
        for c in self.l.iter_mut().chain(self.r.iter_mut()) {
            c.reset();
        }
        self.clean = true;
    }
    pub fn process(&mut self, l: &mut [f32], r: &mut [f32]) {
        if self.target == 0. && self.mix < 1e-5 {
            self.mix = 0.;
            if !self.clean {
                self.reset();
            }
            return;
        }
        self.clean = false;
        for i in 0..l.len() {
            self.mix += (self.target - self.mix) * self.glide;
            let (xl, xr) = (l[i] as f64, r[i] as f64);
            let (mut wl, mut wr) = (0., 0.);
            for c in 0..4 {
                wl += self.l[c].step(xl * 0.85 + xr * 0.15);
                wr += self.r[c].step(xr * 0.85 + xl * 0.15);
            }
            l[i] = (xl * (1. - self.mix) + wl * 0.07 * self.mix) as f32;
            r[i] = (xr * (1. - self.mix) + wr * 0.07 * self.mix) as f32;
        }
    }
}
const BANDS: [f64; 10] = [
    31., 62., 125., 250., 500., 1000., 2000., 4000., 8000., 16000.,
];
pub fn number(v: &Value, k: &str, default: f64) -> f64 {
    v[k].as_f64().filter(|x| x.is_finite()).unwrap_or(default)
}
pub struct Tone {
    sr: f64,
    on: bool,
    gains: [f64; 10],
    cur: [f64; 10],
    c: [Option<Coefs>; 10],
    z: [[f64; 4]; 10],
    pre: f64,
    pre_target: f64,
    bal: f64,
    mono: f64,
    bal_target: f64,
    mono_target: f64,
    idle: bool,
}
impl Tone {
    pub fn new(sr: f64) -> Self {
        Self {
            sr,
            on: false,
            gains: [0.; 10],
            cur: [0.; 10],
            c: [None; 10],
            z: [[0.; 4]; 10],
            pre: 1.,
            pre_target: 1.,
            bal: 0.,
            mono: 0.,
            bal_target: 0.,
            mono_target: 0.,
            idle: true,
        }
    }
    pub fn reset(&mut self) {
        self.z = [[0.; 4]; 10];
    }
    pub fn set(&mut self, v: &Value, pre: Option<f64>) {
        self.on = v["enabled"] == true;
        self.gains = std::array::from_fn(|i| {
            round(v["gains"][i].as_f64().unwrap_or(0.).clamp(-12., 12.) * 10.) / 10.
        });
        let pre = match pre {
            Some(p) => p.clamp(-36., 6.),
            None => {
                let mut p = number(v, "preampDb", 0.).clamp(-12., 6.);
                if self.on && v["autoHeadroom"] == true {
                    let boost = self.gains.iter().copied().fold(0.0_f64, f64::max);
                    if boost > 0. {
                        p = (p - boost).max(-12.);
                    }
                }
                p
            }
        };
        self.pre_target = if self.on { 10f64.powf(pre / 20.) } else { 1. };
        self.bal_target = if self.on {
            number(v, "balance", 0.).clamp(-1., 1.)
        } else {
            0.
        };
        self.mono_target = if self.on && v["mono"] == true { 1. } else { 0. };
        self.idle = false;
    }
    pub fn process(&mut self, l: &mut [f32], r: &mut [f32]) {
        if self.idle {
            return;
        }
        for s in (0..l.len()).step_by(64) {
            let mut moving = false;
            for b in 0..10 {
                let goal = if self.on { self.gains[b] } else { 0. };
                let d = goal - self.cur[b];
                if d.abs() < 1e-6 {
                    continue;
                }
                moving = true;
                self.cur[b] += d.clamp(-0.5, 0.5);
                let was = self.c[b].is_some();
                self.c[b] = if BANDS[b] < self.sr * 0.45 && self.cur[b].abs() > 0.01 {
                    Some(peaking(self.sr, BANDS[b], self.cur[b]))
                } else {
                    None
                };
                if !was && self.c[b].is_some() {
                    self.z[b] = [0.; 4];
                }
            }
            if !moving
                && !self.on
                && self.bal == self.bal_target
                && self.mono == self.mono_target
                && self.pre == self.pre_target
            {
                self.idle = true;
            }
            let e = (s + 64).min(l.len());
            for b in 0..10 {
                let Some(c) = self.c[b] else {
                    continue;
                };
                let z = &mut self.z[b];
                for i in s..e {
                    let xl = l[i] as f64;
                    let yl = c.b0 * xl + z[0];
                    z[0] = c.b1 * xl - c.a1 * yl + z[1];
                    z[1] = c.b2 * xl - c.a2 * yl;
                    l[i] = yl as f32;
                    let xr = r[i] as f64;
                    let yr = c.b0 * xr + z[2];
                    z[2] = c.b1 * xr - c.a1 * yr + z[3];
                    z[3] = c.b2 * xr - c.a2 * yr;
                    r[i] = yr as f32;
                }
            }
            let n = (e - s) as f64;
            let dp = (self.pre_target - self.pre) / n;
            let db = (self.bal_target - self.bal).clamp(-0.02, 0.02) / n;
            let dm = (self.mono_target - self.mono).clamp(-0.02, 0.02) / n;
            for i in s..e {
                self.pre += dp;
                self.bal += db;
                self.mono += dm;
                let xl = l[i] as f64 * self.pre;
                let xr = r[i] as f64 * self.pre;
                let m = (xl + xr) * 0.5;
                // Keep the EQ linear; the true-peak limiter after the tone stage handles boosts.
                let out_l = (xl + (m - xl) * self.mono) * (1. - self.bal).min(1.);
                let out_r = (xr + (m - xr) * self.mono) * (1. + self.bal).min(1.);
                l[i] = out_l as f32;
                r[i] = out_r as f32;
            }
            if (self.pre_target - self.pre).abs() < 1e-6 {
                self.pre = self.pre_target;
            }
            if (self.bal_target - self.bal).abs() < 1e-6 {
                self.bal = self.bal_target;
            }
            if (self.mono_target - self.mono).abs() < 1e-6 {
                self.mono = self.mono_target;
            }
        }
    }
}

fn bessel(x: f64) -> f64 {
    let (mut sum, mut term) = (1., 1.);
    for k in 1..30 {
        term *= (x / (2. * k as f64)).powi(2);
        sum += term;
    }
    sum
}
fn crest(a: f64, b: f64, c: f64) -> f64 {
    let d = a - 2. * b + c;
    if b.abs() < a.abs() || b.abs() < c.abs() || b * d >= 0. {
        b.abs()
    } else {
        (b - (a - c).powi(2) / (8. * d)).abs()
    }
}
pub struct Limiter {
    pub lookahead: usize,
    win: usize,
    hl: [f32; 48],
    hr: [f32; 48],
    hp: usize,
    prev_seg: f64,
    prev_cl: f64,
    prev_cr: f64,
    dl: Vec<f32>,
    dr: Vec<f32>,
    er: Vec<f32>,
    mr: Vec<f32>,
    ep: usize,
    mp: usize,
    es: f64,
    ms: f64,
    pos: usize,
    env: f64,
    slow_env: f64,
    rel: f64,
    fast_rel: f64,
    slow_atk: f64,
    pub soft_clip: bool,
    clip_mix: f64,
    dq: Vec<i64>,
    dv: Vec<f32>,
    head: usize,
    tail: usize,
    counter: i64,
    p: [f64; 12],
    m: [f64; 12],
    h: [f64; 12],
    pub min_gain: f64,
}
impl Limiter {
    pub fn new(sr: f64) -> Self {
        let win = (round(sr * 0.005) as usize).max(2);
        let half = (win / 2).max(1);
        let kernel = |k: f64| {
            let mut h = std::array::from_fn::<_, 24, _>(|j| {
                let d = 12. - j as f64 - k / 4.;
                let u = d / 12.25;
                let sinc = if d == 0. {
                    1.
                } else {
                    (PI * d).sin() / (PI * d)
                };
                sinc * bessel(6. * (1. - u * u).sqrt())
            });
            let sum: f64 = h.iter().sum();
            for v in &mut h {
                *v /= sum;
            }
            h
        };
        let k1 = kernel(1.);
        let k2 = kernel(2.);
        Self {
            lookahead: win + 12,
            win,
            hl: [0.; 48],
            hr: [0.; 48],
            hp: 0,
            prev_seg: 0.,
            prev_cl: 0.,
            prev_cr: 0.,
            dl: vec![0.; win + 12],
            dr: vec![0.; win + 12],
            er: vec![1.; half],
            mr: vec![1.; win - half],
            ep: 0,
            mp: 0,
            es: half as f64,
            ms: (win - half) as f64,
            pos: 0,
            env: 1.,
            slow_env: 1.,
            rel: 1. - (-1. / (sr * 0.12)).exp(),
            fast_rel: 1. - (-1. / (sr * 0.045)).exp(),
            slow_atk: 1. - (-1. / (sr * 0.030)).exp(),
            soft_clip: false,
            clip_mix: 0.,
            dq: vec![0; win + 2],
            dv: vec![0.; win + 2],
            head: 0,
            tail: 0,
            counter: 0,
            p: std::array::from_fn(|j| (k1[j] + k1[23 - j]) / 2.),
            m: std::array::from_fn(|j| (k1[j] - k1[23 - j]) / 2.),
            h: std::array::from_fn(|j| (k2[j] + k2[23 - j]) / 2.),
            min_gain: 1.,
        }
    }
    pub fn reset(&mut self) {
        self.dl.fill(0.);
        self.dr.fill(0.);
        self.hl.fill(0.);
        self.hr.fill(0.);
        self.hp = 0;
        self.prev_seg = 0.;
        self.prev_cl = 0.;
        self.prev_cr = 0.;
        self.er.fill(1.);
        self.mr.fill(1.);
        self.es = self.er.len() as f64;
        self.ms = self.mr.len() as f64;
        self.ep = 0;
        self.mp = 0;
        self.env = 1.;
        self.slow_env = 1.;
        self.soft_clip = false;
        self.clip_mix = 0.;
        self.head = 0;
        self.tail = 0;
        self.counter = 0;
        self.pos = 0;
        self.min_gain = 1.;
    }
    pub fn process(&mut self, l: &mut [f32], r: &mut [f32]) {
        let thr = 10f64.powf(-1. / 20.);
        let peak_boost = 10f64.powf(0.05 / 20.);
        let clip_knee = thr * 0.708;
        let clip_head = thr * 0.5;
        // Blend the curves before true-peak detection over one lookahead window.
        let target = if self.soft_clip { 1. } else { 0. };
        let step = (2. * target - 1.) / self.win as f64;
        if self.counter == 0 {
            self.clip_mix = target;
        }
        for i in 0..l.len() {
            let (mut xl, mut xr) = (l[i], r[i]);
            if self.clip_mix != target {
                self.clip_mix = (self.clip_mix + step).clamp(0., 1.);
            }
            if self.clip_mix > 0. {
                let clip = |x: f32| {
                    let dry = x as f64;
                    let delta = dry.abs() - clip_knee;
                    if delta <= 0. {
                        return x;
                    }
                    let wet = dry.signum() * (clip_knee + clip_head * (delta / clip_head).tanh());
                    ((1. - self.clip_mix) * dry + self.clip_mix * wet) as f32
                };
                xl = clip(xl);
                xr = clip(xr);
            }
            self.hp = if self.hp == 0 { 23 } else { self.hp - 1 };
            let tp = self.hp;
            self.hl[tp] = xl;
            self.hl[tp + 24] = xl;
            self.hr[tp] = xr;
            self.hr[tp + 24] = xr;
            let (mut pl, mut ml, mut bl, mut pr, mut mr, mut br) = (0., 0., 0., 0., 0., 0.);
            for j in 0..12 {
                let q = tp + 23 - j;
                let (ul, wl, ur, wr) = (
                    self.hl[tp + j] as f64,
                    self.hl[q] as f64,
                    self.hr[tp + j] as f64,
                    self.hr[q] as f64,
                );
                pl += self.p[j] * (ul + wl);
                ml += self.m[j] * (ul - wl);
                bl += self.h[j] * (ul + wl);
                pr += self.p[j] * (ur + wr);
                mr += self.m[j] * (ur - wr);
                br += self.h[j] * (ur + wr);
            }
            let (al, cl, ar, cr) = (pl + ml, pl - ml, pr + mr, pr - mr);
            let (sl, sr, nl, nr) = (
                self.hl[tp + 12] as f64,
                self.hr[tp + 12] as f64,
                self.hl[tp + 11] as f64,
                self.hr[tp + 11] as f64,
            );
            let seg = [
                crest(self.prev_cl, sl, al),
                crest(sl, al, bl),
                crest(al, bl, cl),
                crest(bl, cl, nl),
                crest(self.prev_cr, sr, ar),
                crest(sr, ar, br),
                crest(ar, br, cr),
                crest(br, cr, nr),
            ]
            .into_iter()
            .fold(0., f64::max);
            self.prev_cl = cl;
            self.prev_cr = cr;
            let peak = seg.max(self.prev_seg) * peak_boost;
            self.prev_seg = seg;
            let req = if peak > thr { thr / peak } else { 1. };
            let c = self.counter;
            self.counter += 1;
            let n = self.dq.len();
            while self.tail != self.head {
                let last = (self.tail + n - 1) % n;
                if self.dv[last] as f64 >= req {
                    self.tail = last;
                } else {
                    break;
                }
            }
            self.dq[self.tail] = c;
            self.dv[self.tail] = req as f32;
            self.tail = (self.tail + 1) % n;
            while self.dq[self.head] < c - self.win as i64 {
                self.head = (self.head + 1) % n;
            }
            let min = self.dv[self.head] as f64;
            if self.soft_clip {
                if min < self.slow_env {
                    self.slow_env += (min - self.slow_env) * self.slow_atk;
                } else {
                    self.slow_env += (min - self.slow_env) * self.rel;
                }
                if min < self.env {
                    self.env = min;
                } else {
                    let coef = if self.env < req.min(self.slow_env) - 0.005 {
                        self.fast_rel
                    } else {
                        self.rel
                    };
                    self.env += (min - self.env) * coef;
                }
            } else if min < self.env {
                self.env = min;
            } else {
                self.env += (min - self.env) * self.rel;
            }
            let e = self.env as f32;
            self.es += e as f64 - self.er[self.ep] as f64;
            self.er[self.ep] = e;
            self.ep = (self.ep + 1) % self.er.len();
            let m1 = (self.es / self.er.len() as f64).min(1.) as f32;
            self.ms += m1 as f64 - self.mr[self.mp] as f64;
            self.mr[self.mp] = m1;
            self.mp = (self.mp + 1) % self.mr.len();
            if self.pos == 0 {
                self.es = self.er.iter().map(|v| *v as f64).sum();
                self.ms = self.mr.iter().map(|v| *v as f64).sum();
            }
            let g = (self.ms / self.mr.len() as f64).min(1.);
            let (dl, dr) = (self.dl[self.pos], self.dr[self.pos]);
            self.dl[self.pos] = xl;
            self.dr[self.pos] = xr;
            self.pos = (self.pos + 1) % self.lookahead;
            self.min_gain = self.min_gain.min(g);
            l[i] = (dl as f64 * g) as f32;
            r[i] = (dr as f64 * g) as f32;
        }
    }
}

fn peaking_q(sr: f64, f: f64, gain: f64, q: f64) -> Coefs {
    let a = 10f64.powf(gain / 40.);
    let w = 2. * PI * f / sr;
    let c = w.cos();
    let alpha = w.sin() / (2. * q);
    norm(
        1. + alpha * a,
        -2. * c,
        1. - alpha * a,
        1. + alpha / a,
        -2. * c,
        1. - alpha / a,
    )
}

/// 4x4 Hadamard FDN stereo hall reverb matching `packages/core/src/dsp/dj-fx.ts`.
pub struct TransitionReverb {
    sr: f64,
    del_l: [Vec<f32>; 4],
    del_r: [Vec<f32>; 4],
    pos_l: [usize; 4],
    pos_r: [usize; 4],
    lp_l: [f64; 4],
    lp_r: [f64; 4],
    max_delay: usize,
    decay: f64,
    damp: f64,
    input_norm: f64,
    hp_a: f64,
    hp_l: f64,
    hp_r: f64,
    hp_xl: f64,
    hp_xr: f64,
    freeze_at: Option<f64>,
    frozen: bool,
    deadline: Option<f64>,
    deadline_fade: f64,
    zeros: usize,
}
impl TransitionReverb {
    pub fn new(sr: f64) -> Self {
        let l_ms = [31.1, 43.3, 59.7, 73.1];
        let r_ms = [31.7, 43.9, 60.1, 73.9];
        let del_l = l_ms.map(|ms| vec![0.; round(sr * ms / 1000.).max(8.) as usize]);
        let del_r = r_ms.map(|ms| vec![0.; round(sr * ms / 1000.).max(8.) as usize]);
        let max_delay = del_l.iter().chain(del_r.iter()).map(|b| b.len()).max().unwrap_or(8);
        Self {
            sr,
            del_l,
            del_r,
            pos_l: [0; 4],
            pos_r: [0; 4],
            lp_l: [0.; 4],
            lp_r: [0.; 4],
            max_delay,
            decay: 0.78,
            damp: 0.35,
            input_norm: (1.0f64 - 0.78 * 0.78).max(0.08).sqrt() * 0.65,
            hp_a: (-2. * PI * 300. / sr).exp(),
            hp_l: 0.,
            hp_r: 0.,
            hp_xl: 0.,
            hp_xr: 0.,
            freeze_at: None,
            frozen: false,
            deadline: None,
            deadline_fade: 1.,
            zeros: max_delay,
        }
    }
    pub fn reset(&mut self) {
        for k in 0..4 {
            self.del_l[k].fill(0.);
            self.del_r[k].fill(0.);
        }
        self.pos_l = [0; 4];
        self.pos_r = [0; 4];
        self.lp_l = [0.; 4];
        self.lp_r = [0.; 4];
        self.hp_l = 0.;
        self.hp_r = 0.;
        self.hp_xl = 0.;
        self.hp_xr = 0.;
        self.freeze_at = None;
        self.frozen = false;
        self.deadline = None;
        self.deadline_fade = 1.;
        self.zeros = self.max_delay;
    }
    pub fn configure(&mut self, decay: f64, hp_hz: Option<f64>, damp: Option<f64>, freeze_at: Option<f64>) {
        self.reset();
        self.decay = if decay.is_finite() { decay.clamp(0.3, 0.96) } else { 0.78 };
        self.input_norm = (1. - self.decay * self.decay).max(0.08).sqrt() * 0.65;
        let hp = hp_hz.filter(|x| x.is_finite()).map_or(300., |x| x.clamp(20., self.sr * 0.45));
        self.hp_a = (-2. * PI * hp / self.sr).exp();
        self.damp = damp.filter(|x| x.is_finite()).map_or(0.35, |x| x.clamp(0., 0.95));
        self.freeze_at = freeze_at.filter(|x| x.is_finite());
    }
    pub fn limit_tail_at(&mut self, frame: f64, fade: f64) {
        self.deadline = Some(frame);
        self.deadline_fade = fade.max(1.);
    }
    pub fn process(&mut self, in_l: &[f32], in_r: &[f32], out_l: &mut [f32], out_r: &mut [f32], clock: f64, duck: Option<&[f64]>) {
        let n = in_l.len();
        if n == 0 {
            return;
        }
        if self.zeros >= self.max_delay && in_l.iter().chain(in_r).all(|v| *v == 0.) {
            self.hp_l = 0.;
            self.hp_r = 0.;
            self.hp_xl = 0.;
            self.hp_xr = 0.;
            self.lp_l = [0.; 4];
            self.lp_r = [0.; 4];
            return;
        }
        for i in 0..n {
            let sc = clock + i as f64;
            let tail = self.deadline.map_or(1., |d| ((d - sc) / self.deadline_fade).clamp(0., 1.));
            if tail == 0. {
                return;
            }
            if self.freeze_at.is_some_and(|fa| sc >= fa) {
                self.frozen = true;
            }
            let dry_send = if self.frozen { 0. } else { 1. };
            let fb = if self.frozen { 0.982 } else { self.decay };
            let one_minus_damp = 1. - if self.frozen { self.damp * 0.12 } else { self.damp };
            let xl = in_l[i] as f64 * dry_send;
            let xr = in_r[i] as f64 * dry_send;
            let hl = self.hp_a * (self.hp_l + xl - self.hp_xl);
            let hr = self.hp_a * (self.hp_r + xr - self.hp_xr);
            self.hp_xl = xl;
            self.hp_xr = xr;
            self.hp_l = hl;
            self.hp_r = hr;

            let mut rl = [0.; 4];
            let mut rr = [0.; 4];
            for k in 0..4 {
                rl[k] = self.del_l[k][self.pos_l[k]] as f64;
                rr[k] = self.del_r[k][self.pos_r[k]] as f64;
                self.lp_l[k] += one_minus_damp * (rl[k] - self.lp_l[k]);
                self.lp_r[k] += one_minus_damp * (rr[k] - self.lp_r[k]);
            }
            let sl0 = self.lp_l[0] + self.lp_l[1];
            let sl1 = self.lp_l[0] - self.lp_l[1];
            let sl2 = self.lp_l[2] + self.lp_l[3];
            let sl3 = self.lp_l[2] - self.lp_l[3];
            let ml = [0.5 * (sl0 + sl2), 0.5 * (sl1 + sl3), 0.5 * (sl0 - sl2), 0.5 * (sl1 - sl3)];
            let sr0 = self.lp_r[0] + self.lp_r[1];
            let sr1 = self.lp_r[0] - self.lp_r[1];
            let sr2 = self.lp_r[2] + self.lp_r[3];
            let sr3 = self.lp_r[2] - self.lp_r[3];
            let mr = [0.5 * (sr0 + sr2), 0.5 * (sr1 + sr3), 0.5 * (sr0 - sr2), 0.5 * (sr1 - sr3)];

            let d_gain = duck.map_or(1., |d| d[i]);
            let wet = 0.42 * tail * d_gain;
            out_l[i] = (out_l[i] as f64 + (rl[0] + rl[1] + rl[2] + rl[3]) * wet) as f32;
            out_r[i] = (out_r[i] as f64 + (rr[0] + rr[1] + rr[2] + rr[3]) * wet) as f32;

            let send_l = (0.8 * hl + 0.2 * hr) * self.input_norm;
            let send_r = (0.8 * hr + 0.2 * hl) * self.input_norm;
            let soft = |v: f64| if v.abs() > 0.65 { 0.95 * (v / 0.95).tanh() } else { v };
            let wl = [
                soft(send_l + ml[0] * fb) as f32,
                soft(send_l + ml[1] * fb) as f32,
                soft(-send_l + ml[2] * fb) as f32,
                soft(send_l + ml[3] * fb) as f32,
            ];
            let wr = [
                soft(send_r + mr[0] * fb) as f32,
                soft(-send_r + mr[1] * fb) as f32,
                soft(send_r + mr[2] * fb) as f32,
                soft(send_r + mr[3] * fb) as f32,
            ];
            let mut all_zero = true;
            for k in 0..4 {
                if wl[k] != 0. || wr[k] != 0. {
                    all_zero = false;
                }
                self.del_l[k][self.pos_l[k]] = wl[k];
                self.del_r[k][self.pos_r[k]] = wr[k];
                self.pos_l[k] = (self.pos_l[k] + 1) % self.del_l[k].len();
                self.pos_r[k] = (self.pos_r[k] + 1) % self.del_r[k].len();
            }
            self.zeros = if all_zero { self.zeros + 1 } else { 0 };
        }
    }
}

pub struct MidSideVocalPocket {
    sr: f64,
    mid_eq: Biquad,
    lp_s: f64,
    lp_sa: f64,
    pub mono_bass_hz: f64,
    mono_mix: f64,
}
impl MidSideVocalPocket {
    pub fn new(sr: f64) -> Self {
        Self {
            sr,
            mid_eq: Biquad::new(peaking_q(sr, 1200., -10., 0.65)),
            lp_s: 0.,
            lp_sa: 0.,
            mono_bass_hz: 0.,
            mono_mix: 0.,
        }
    }
    pub fn set_mono_bass_below_hz(&mut self, hz: f64) {
        if hz.is_finite() && hz > 0. {
            self.mono_bass_hz = hz.min(self.sr * 0.4);
            self.lp_sa = 1. - (-2. * PI * self.mono_bass_hz / self.sr).exp();
        } else {
            self.mono_bass_hz = 0.;
        }
    }
    pub fn reset(&mut self) {
        self.mid_eq.reset();
        self.lp_s = 0.;
        self.lp_sa = 0.;
        self.mono_bass_hz = 0.;
        self.mono_mix = 0.;
    }
    pub fn process(&mut self, l: &mut [f32], r: &mut [f32], from: f64, to: f64) {
        if l.is_empty() {
            return;
        }
        let f = from.clamp(0., 1.);
        let t = to.clamp(0., 1.);
        let use_pocket = f > 0. || t > 0.;
        if !use_pocket && self.lp_sa == 0. {
            return;
        }
        // Keep filtering Side during the 15 ms release. B is already at full gain.
        let mono_step =
            if self.mono_bass_hz > 0. { 1. } else { -1. } / round(self.sr * 0.015).max(1.);
        let step = (t - f) / l.len() as f64;
        let mut depth = f;
        for i in 0..l.len() {
            let (xl, xr) = (l[i] as f64, r[i] as f64);
            let mut m = 0.5 * (xl + xr);
            let mut s = 0.5 * (xl - xr);
            if use_pocket {
                let m_cut = self.mid_eq.step(m);
                m += (m_cut - m) * depth;
                depth += step;
            }
            if self.lp_sa > 0. {
                self.lp_s += self.lp_sa * (s - self.lp_s);
                self.mono_mix = (self.mono_mix + mono_step).clamp(0., 1.);
                s -= self.mono_mix * self.lp_s;
            }
            l[i] = (m + s) as f32;
            r[i] = (m - s) as f32;
        }
        if self.mono_mix == 0. {
            self.lp_sa = 0.;
            self.lp_s = 0.;
        }
    }
}

pub struct SidechainKickDuck {
    sr: f64,
    lp_a: f64,
    atk: f64,
    rel: f64,
    lp: f64,
    env: f64,
}
impl SidechainKickDuck {
    pub fn new(sr: f64) -> Self {
        Self {
            sr,
            lp_a: 1. - (-2. * PI * 150. / sr).exp(),
            atk: 1. - (-1. / (sr * 0.003)).exp(),
            rel: 1. - (-1. / (sr * 0.09)).exp(),
            lp: 0.,
            env: 0.,
        }
    }
    pub fn configure(&mut self, release_ms: f64) {
        let ms = if release_ms.is_finite() { release_ms.clamp(10., 1000.) } else { 90. };
        self.rel = 1. - (-1. / (self.sr * ms / 1000.)).exp();
    }
    pub fn reset(&mut self) {
        self.lp = 0.;
        self.env = 0.;
    }
    pub fn process_envelope(&mut self, bl: &[f32], br: &[f32], out: &mut [f64]) {
        for i in 0..out.len() {
            let mono = 0.5 * (bl[i] as f64 + br[i] as f64);
            self.lp += self.lp_a * (mono - self.lp);
            let rect = self.lp.abs();
            let c = if rect > self.env { self.atk } else { self.rel };
            self.env += (rect - self.env) * c;
            out[i] = (self.env * 2.5).min(1.);
        }
    }
}

pub struct BeatGater {
    sr: f64,
    rate_hz: f64,
    duty: f64,
    auto_pan: f64,
    phase: f64,
    parity: u8,
    gate_ramp: f64,
    pan_l: f64,
    pan_r: f64,
    low_l: [f64; 2],
    low_r: [f64; 2],
    ramp_step: f64,
    low_alpha: f64,
}
impl BeatGater {
    pub fn new(sr: f64) -> Self {
        Self {
            sr,
            rate_hz: 4.,
            duty: 0.5,
            auto_pan: 0.,
            phase: 0.,
            parity: 0,
            gate_ramp: 1.,
            pan_l: 1.,
            pan_r: 1.,
            low_l: [0.; 2],
            low_r: [0.; 2],
            ramp_step: 1. / round(sr * 0.006).max(1.),
            low_alpha: 1. - (-2. * PI * 120. / sr).exp(),
        }
    }
    pub fn reset(&mut self) {
        self.phase = 0.;
        self.parity = 0;
        self.gate_ramp = 1.;
        self.pan_l = 1.;
        self.pan_r = 1.;
        self.low_l = [0.; 2];
        self.low_r = [0.; 2];
    }
    pub fn configure(&mut self, rate_hz: f64, duty: f64, auto_pan: f64) {
        self.reset();
        self.rate_hz = if rate_hz.is_finite() && rate_hz > 0. { rate_hz.min(32.) } else { 4. };
        self.duty = if duty.is_finite() { duty.clamp(0.05, 0.95) } else { 0.5 };
        self.auto_pan = if auto_pan.is_finite() { auto_pan.clamp(0., 1.) } else { 0. };
    }
    pub fn process(&mut self, l: &mut [f32], r: &mut [f32], from: f64, to: f64) {
        if l.is_empty() {
            return;
        }
        let mut wet = if from.is_finite() { from.clamp(0., 1.) } else { 0. };
        let end = if to.is_finite() { to.clamp(0., 1.) } else { 0. };
        let step = (end - wet) / l.len() as f64;
        let inc = self.rate_hz / self.sr;
        for i in 0..l.len() {
            let t_open = if self.phase < self.duty { 1. } else { 0. };
            self.gate_ramp += (t_open - self.gate_ramp).clamp(-self.ramp_step, self.ramp_step);
            let tl = if self.parity == 0 { 1. } else { 1. - self.auto_pan };
            let tr = if self.parity == 0 { 1. - self.auto_pan } else { 1. };
            self.pan_l += (tl - self.pan_l).clamp(-self.ramp_step, self.ramp_step);
            self.pan_r += (tr - self.pan_r).clamp(-self.ramp_step, self.ramp_step);
            let x_l = l[i] as f64;
            let x_r = r[i] as f64;
            self.low_l[0] += self.low_alpha * (x_l - self.low_l[0]);
            self.low_l[1] += self.low_alpha * (self.low_l[0] - self.low_l[1]);
            self.low_r[0] += self.low_alpha * (x_r - self.low_r[0]);
            self.low_r[1] += self.low_alpha * (self.low_r[0] - self.low_r[1]);
            if wet > 0. {
                let open = 0.5 - 0.5 * (PI * self.gate_ramp).cos();
                let gain_l = 1. - wet * (1. - open * self.pan_l);
                let gain_r = 1. - wet * (1. - open * self.pan_r);
                l[i] = (self.low_l[1] + (x_l - self.low_l[1]) * gain_l) as f32;
                r[i] = (self.low_r[1] + (x_r - self.low_r[1]) * gain_r) as f32;
            }
            self.phase += inc;
            if self.phase >= 1. {
                self.phase -= self.phase.floor();
                self.parity ^= 1;
            }
            wet += step;
        }
    }
}

pub struct NoiseRiser {
    sr: f64,
    from_hz: f64,
    to_hz: f64,
    q: f64,
    seed_l: u32,
    seed_r: u32,
    b_l: [f64; 3],
    b_r: [f64; 3],
    s_l: [f64; 2],
    s_r: [f64; 2],
    control: i32,
    a1: f64,
    a2: f64,
    a3: f64,
}
impl NoiseRiser {
    pub fn new(sr: f64) -> Self {
        Self {
            sr,
            from_hz: 300.,
            to_hz: 8000.,
            q: 2.5,
            seed_l: 0x12345678,
            seed_r: 0x9e3779b9,
            b_l: [0.; 3],
            b_r: [0.; 3],
            s_l: [0.; 2],
            s_r: [0.; 2],
            control: 0,
            a1: 1.,
            a2: 0.,
            a3: 0.,
        }
    }
    pub fn reset(&mut self) {
        self.seed_l = 0x12345678;
        self.seed_r = 0x9e3779b9;
        self.b_l = [0.; 3];
        self.b_r = [0.; 3];
        self.s_l = [0.; 2];
        self.s_r = [0.; 2];
        self.control = 0;
    }
    pub fn configure(&mut self, from_hz: f64, to_hz: f64, q: f64) {
        self.reset();
        let upper = self.sr * 0.45;
        self.from_hz = if from_hz.is_finite() { from_hz.clamp(40., upper) } else { 300. };
        self.to_hz = if to_hz.is_finite() { to_hz.clamp(40., upper) } else { 8000. };
        self.q = if q.is_finite() { q.clamp(0.5, 12.) } else { 2.5 };
    }
    pub fn process(&mut self, out_l: &mut [f32], out_r: &mut [f32], from: f64, to: f64) {
        if out_l.is_empty() {
            return;
        }
        let f = from.clamp(0., 1.);
        let t = to.clamp(0., 1.);
        if f <= 0. && t <= 0. {
            return;
        }
        let step = (t - f) / out_l.len() as f64;
        let k = 1. / self.q;
        let norm_scale = 1. / self.q.sqrt();
        let ratio = self.to_hz / self.from_hz;
        let mut level = f;
        for i in 0..out_l.len() {
            self.control -= 1;
            if self.control < 0 {
                let cutoff = (self.sr * 0.45).min(self.from_hz * ratio.powf(level));
                let g = (PI * cutoff / self.sr).tan();
                self.a1 = 1. / (1. + g * (g + k));
                self.a2 = g * self.a1;
                self.a3 = g * self.a2;
                self.control = 15;
            }
            self.seed_l ^= self.seed_l << 13;
            self.seed_l ^= self.seed_l >> 17;
            self.seed_l ^= self.seed_l << 5;
            let wl = (self.seed_l & 0xffffff) as f64 / 0x800000 as f64 - 1.;
            self.b_l[0] = 0.99765 * self.b_l[0] + wl * 0.0990460;
            self.b_l[1] = 0.96300 * self.b_l[1] + wl * 0.2965164;
            self.b_l[2] = 0.57000 * self.b_l[2] + wl * 1.0526913;
            let pl = (self.b_l[0] + self.b_l[1] + self.b_l[2] + wl * 0.1848) * 0.15;

            self.seed_r ^= self.seed_r << 13;
            self.seed_r ^= self.seed_r >> 17;
            self.seed_r ^= self.seed_r << 5;
            let wr = (self.seed_r & 0xffffff) as f64 / 0x800000 as f64 - 1.;
            self.b_r[0] = 0.99765 * self.b_r[0] + wr * 0.0990460;
            self.b_r[1] = 0.96300 * self.b_r[1] + wr * 0.2965164;
            self.b_r[2] = 0.57000 * self.b_r[2] + wr * 1.0526913;
            let pr = (self.b_r[0] + self.b_r[1] + self.b_r[2] + wr * 0.1848) * 0.15;

            let vl = pl - self.s_l[1];
            let bpl = self.a1 * self.s_l[0] + self.a2 * vl;
            let low_l = self.s_l[1] + self.a2 * self.s_l[0] + self.a3 * vl;
            self.s_l[0] = 2. * bpl - self.s_l[0];
            self.s_l[1] = 2. * low_l - self.s_l[1];

            let vr = pr - self.s_r[1];
            let bpr = self.a1 * self.s_r[0] + self.a2 * vr;
            let low_r = self.s_r[1] + self.a2 * self.s_r[0] + self.a3 * vr;
            self.s_r[0] = 2. * bpr - self.s_r[0];
            self.s_r[1] = 2. * low_r - self.s_r[1];

            let out_gain = 0.18 * level;
            out_l[i] = (out_l[i] as f64 + (bpl * norm_scale).tanh() * out_gain) as f32;
            out_r[i] = (out_r[i] as f64 + (bpr * norm_scale).tanh() * out_gain) as f32;
            level += step;
        }
    }
}

#[test]
fn mono_bass_releases_stereo_without_a_sample_step() {
    for sr in [44100, 48000] {
        let mut fx = MidSideVocalPocket::new(sr as f64);
        let n = sr / 10;
        let mut l: Vec<f32> = (0..n * 2)
            .map(|i| (0.3 * (i as f64 * 2. * PI * 50. / sr as f64).cos()) as f32)
            .collect();
        let original = l.clone();
        let mut r: Vec<_> = l.iter().map(|x| -x).collect();
        fx.set_mono_bass_below_hz(120.);
        fx.process(&mut l[..n], &mut r[..n], 0., 0.);
        assert!(l[n - 1].abs() < 0.1);
        fx.set_mono_bass_below_hz(0.);
        for (a, b) in l[n..].chunks_mut(128).zip(r[n..].chunks_mut(128)) {
            fx.process(a, b, 0., 0.);
        }
        let step = l.windows(2).map(|p| (p[1] - p[0]).abs()).fold(0., f32::max);
        assert!(step < 0.003, "{sr} Hz, peak step {step}");
        assert_eq!(l[n + sr / 50..], original[n + sr / 50..]);
        assert!(l.iter().zip(&r).all(|(a, b)| a == &-b));
    }
}

#[test]
fn soft_clip_changes_do_not_step_or_exceed_the_ceiling() {
    for sr in [44100, 48000] {
        let n = sr / 10;
        let mut limiter = Limiter::new(sr as f64);
        let mut l: Vec<f32> = (0..n * 3)
            .map(|i| (1.3 * (i as f64 * 2. * PI * 50. / sr as f64).cos()) as f32)
            .collect();
        let mut r = l.clone();
        for j in 0..3 {
            limiter.soft_clip = j == 1;
            limiter.process(&mut l[j * n..][..n], &mut r[j * n..][..n]);
        }
        let step = l[n / 2..]
            .windows(2)
            .map(|p| (p[1] - p[0]).abs())
            .fold(0., f32::max);
        assert!(step < 0.01, "{sr} Hz, peak step {step}");
        assert!(l.iter().all(|v| v.abs() <= 10f32.powf(-1. / 20.) + 1e-5));
        assert_eq!(l, r);
    }
}
