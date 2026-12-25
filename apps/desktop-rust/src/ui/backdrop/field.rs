//! The original colour-field shader in software. It only samples 24×24
//! textures, so bilinearly upscaling one small surface keeps the flow soft
//! on any display and needs no GPU-specific callback or extra GL context.
use super::*;

pub(super) struct Field<'a> {
    pub from: &'a Art,
    pub to: &'a Art,
    pub fade: f32,
    pub phase: f32,
    pub aspect: f32,
    pub pulse: f32,
    pub bass: f32,
    pub mid: f32,
    pub kick: f32,
    pub reduced: bool,
    pub style: Background,
}

impl Field<'_> {
    pub fn render(&self, size: [usize; 2]) -> ColorImage {
        let [w, h] = size;
        let mut pixels = Vec::with_capacity(w * h);
        let style = self.style;
        let art = self.pair();
        if style == Background::Shader && !self.reduced {
            self.liquid(size, art[0], &mut pixels);
        } else {
            let aurora = (style == Background::Aurora && !self.reduced).then(|| {
                let dark = mix(self.from.aurora[1], self.to.aurora[1], self.fade);
                let bright = mix(self.from.aurora[0], self.to.aurora[0], self.fade);
                Aurora::new(w, self.aspect, self.phase * 0.65, dark, bright)
            });
            let zoom = 1.12 * (1. + 0.08 * self.pulse);
            let contrast = 0.54 + 0.3 * self.pulse;
            // Project the viewport onto the 122° CSS gradient direction.
            let (sin, cos) = 122_f32.to_radians().sin_cos();
            let x_weight = self.aspect * sin / (self.aspect * sin - cos);
            for y in 0..h {
                let v = (y as f32 + 0.5) / h as f32;
                for x in 0..w {
                    let u = (x as f32 + 0.5) / w as f32;
                    let light = |cx, cy, radius| {
                        ellipse(
                            (u - 0.5) / zoom + 0.5,
                            (v - 0.5) / zoom + 0.5,
                            cx,
                            cy,
                            radius,
                        )
                    };
                    let c = match style {
                        Background::Amoled => mix(
                            [0.; 3],
                            art[0],
                            light(0.25, 1.03, 0.48) * 0.62 * (0.24 + 0.38 * self.pulse),
                        ),
                        Background::Shader => {
                            let base = mix(BASE, art[1], ellipse(u, v, 0.82, 1., 0.65) * 0.68);
                            mix(base, art[0], ellipse(u, v, 0.18, 0.24, 0.68) * 0.64)
                        }
                        Background::Aurora => {
                            let under = mix(BASE, art[1], light(0.86, 0., 0.5) * 0.64);
                            let c = mix(
                                BASE,
                                mix(under, art[0], light(0.5, -0.18, 0.52) * 0.76),
                                contrast,
                            );
                            match &aurora {
                                Some(lights) if v < 0.64 => {
                                    lights.shade(c, x, v / 0.64, self.pulse)
                                }
                                _ => c,
                            }
                        }
                        Background::Spectrum | Background::Cover => {
                            let base = if style == Background::Cover {
                                self.blurred(u, v)
                            } else {
                                BASE
                            };
                            let under = mix(base, art[1], light(0.82, 0.82, 0.59) * 0.55);
                            mix(
                                base,
                                mix(under, art[0], light(0.20, 0.28, 0.63) * 0.60),
                                contrast,
                            )
                        }
                        Background::PatternWaves
                        | Background::MicroSlats
                        | Background::NeonGlyphs
                        | Background::GradientAscii => {
                            let t = (v + (u - v) * x_weight) / 0.74;
                            let base = mix(
                                [13., 17., 26.].map(|n| n / 255.),
                                [8., 10., 15.].map(|n| n / 255.),
                                t.min(1.),
                            );
                            mix(base, art[0], ellipse(u, v, 0.29, 0.56, 0.66) * 0.32)
                        }
                    };
                    pixels.push(color(c));
                }
            }
        }
        ColorImage { size, pixels }
    }

    pub fn pair(&self) -> [Rgb; 2] {
        let k = smooth(self.fade);
        [0, 1].map(|i| mix(self.from.pair[i], self.to.pair[i], k))
    }

    fn blurred(&self, u: f32, v: f32) -> Rgb {
        let cover = |source: &Art| {
            let zoom = 1.2 * (1. + self.pulse * 0.045);
            let x = (u - 0.5) * (self.aspect / source.ratio).min(1.) / zoom + 0.5;
            let y = (v - 0.5) * (source.ratio / self.aspect).min(1.) / zoom + 0.5;
            art::sample(&source.blurred, x, y)
        };
        let a = cover(self.from);
        if self.fade == 0. {
            a
        } else {
            mix(a, cover(self.to), self.fade)
        }
    }

    fn liquid(&self, [w, h]: [usize; 2], tint: Rgb, pixels: &mut Vec<Color32>) {
        let t = self.phase * 0.7;
        let zoom = 1.25 - self.bass * 0.14 - self.kick * 0.08;
        let (sin, cos) = (t * 0.025).sin_cos();
        let warp = 0.7 + self.mid * 0.5;
        let intensity = 0.78 + self.bass * 0.3 + self.kick * 0.4;
        let glow = mix([0.12, 0.42, 0.29], tint, 0.5);
        let noise = Noise::new();
        // Mixing the two tiny fields first is equivalent to mixing every
        // bilinear texture fetch in the shader, including mirrored edges.
        let blended;
        let texture = if self.fade > 0. {
            blended = self
                .from
                .field
                .iter()
                .zip(&self.to.field)
                .map(|(&a, &b)| mix(a, b, self.fade))
                .collect::<Vec<_>>();
            &blended
        } else {
            &self.from.field
        };
        for y in 0..h {
            let py = 0.5 - (y as f32 + 0.5) / h as f32;
            for x in 0..w {
                let px = ((x as f32 + 0.5) / w as f32 - 0.5) * self.aspect;
                let ax = noise.at(px * 1.3 + t * 0.06, py * 1.3 + t * 0.06);
                let ay = noise.at(px * 1.3 - t * 0.05 + 7.3, py * 1.3 - t * 0.05 + 7.3);
                let bx = noise.at(
                    px * 2.2 + ax * 1.8 + t * 0.09,
                    py * 2.2 + ay * 1.8 + t * 0.09,
                );
                let by = noise.at(
                    px * 2. - ax * 1.6 - t * 0.08 + 3.1,
                    py * 2. - ay * 1.6 - t * 0.08 + 3.1,
                );
                let dx = px + (bx - 0.5) * warp;
                let dy = py + (by - 0.5) * warp;
                let qx = (cos * dx + sin * dy) / zoom;
                let qy = (cos * dy - sin * dx) / zoom;
                let first = art::sample(texture, qx * 0.55 + 0.5, 0.5 - qy * 0.55);
                let second = art::sample(
                    texture,
                    qy * 0.8 + 0.5 + (ax - 0.5) * 0.3,
                    0.5 - qx * 0.8 - (ay - 0.5) * 0.3,
                );
                let c = mix(first, second, 0.4);
                let l = luma(c);
                let light = noise.at(px * 1.1 - t * 0.07 + 11., py * 1.1 - t * 0.07 + 11.);
                let strength = 0.05 + light * 0.1 + self.bass * 0.22 + self.kick * 0.30;
                let edge = 1. - smooth((((px * 0.75).powi(2) + py * py).sqrt() - 0.1) / 1.35);
                let out = [0, 1, 2].map(|i| {
                    let value = l + (c[i] - l) * 1.3 + glow[i] * strength;
                    (value * intensity).clamp(0., 0.31) * edge
                });
                pixels.push(color(out));
            }
        }
    }
}

fn distance(u: f32, v: f32, cx: f32, cy: f32) -> f32 {
    let dx = (u - cx) / cx.max(1. - cx);
    let dy = (v - cy) / cy.max(1. - cy);
    ((dx * dx + dy * dy) * 0.5).sqrt()
}

fn ellipse(u: f32, v: f32, cx: f32, cy: f32, radius: f32) -> f32 {
    (1. - distance(u, v, cx, cy) / radius).max(0.)
}

// listening.css masks only the canvas. Keep the sleeve's colour halo intact.
pub(super) fn pattern_mask(u: f32, v: f32) -> f32 {
    let d = distance(u, v, 0.32, 0.56);
    if d < 0.48 {
        1. - 0.42 * (d - 0.12).max(0.) / 0.36
    } else {
        0.58 * (0.85 - d).max(0.) / 0.37
    }
}

// Cached lattice values for the two-stage warp in PlayerBackdrop.tsx.
struct Noise(&'static [f32]);
impl Noise {
    fn new() -> Self {
        static LATTICE: std::sync::OnceLock<Box<[f32]>> = std::sync::OnceLock::new();
        Self(LATTICE.get_or_init(|| {
            (0..4096)
                .map(|i| {
                    let x = (i % 64) as f32 - 32.;
                    let y = (i / 64) as f32 - 32.;
                    let n = (x * 127.1 + y * 311.7).sin() * 43758.547;
                    n - n.floor()
                })
                .collect()
        }))
    }
    #[inline]
    fn at(&self, x: f32, y: f32) -> f32 {
        let ix = x.floor();
        let iy = y.floor();
        let u = smooth(x - ix);
        let v = smooth(y - iy);
        let i = ix as i32 + 32;
        let j = iy as i32 + 32;
        let sample = |a: i32, b: i32| self.0[((b & 63) * 64 + (a & 63)) as usize];
        let row = |b| sample(i, b) * (1. - u) + sample(i + 1, b) * u;
        row(j) * (1. - v) + row(j + 1) * v
    }
}

// One layer, no pointer influence: the preset used by AuroraBackdrop. All
// horizontal noise is shared across rows of the same column.
struct Aurora {
    columns: Vec<(f32, f32, f32)>,
    t: f32,
    dark: Rgb,
    bright: Rgb,
}
impl Aurora {
    fn new(w: usize, aspect: f32, t: f32, dark: Rgb, bright: Rgb) -> Self {
        let columns = (0..w)
            .map(|i| {
                let u = (i as f32 + 0.5) / w as f32;
                let x = (u - 0.5) * aspect / 0.64;
                let warp = simplex(x * 0.45 + t * 0.02, t * 0.05);
                let wave = simplex(x * 0.75 + warp * 0.35 - t * 0.03, t * 0.07) * 0.72
                    + simplex(x * 1.6 + warp * 0.5 + t * 0.04, t * 0.1) * 0.28;
                (
                    x * 0.9 - t * 0.025,
                    u + 0.05 * (t * 0.08).sin(),
                    0.57 + wave * 0.15,
                )
            })
            .collect();
        Self {
            columns,
            t,
            dark,
            bright,
        }
    }
    fn shade(&self, base: Rgb, x: usize, y: f32, pulse: f32) -> Rgb {
        let (offset, u, hem) = self.columns[x];
        let rise = hem - y;
        let t = ((rise + 0.2392) / 0.59232).clamp(0., 1.);
        let body = (t * t * t * (t * (t * 6. - 15.) + 10.)).powf(1.86);
        let lobes = 0.86 + 0.14 * simplex(offset, y * 0.3 + self.t * 0.04);
        let tint = mix(
            self.dark,
            self.bright,
            smooth(1. - ((u + rise.max(0.) * 0.05) * 2. - 1.).abs()),
        );
        mix(base, tint, body * lobes * 0.72 * (0.84 + 0.16 * pulse))
    }
}

// 2D simplex gradient and permutation from the application's Aurora renderer.
fn simplex(x: f32, y: f32) -> f32 {
    let skew = (x + y) * 0.3660254;
    let i = (x + skew).floor();
    let j = (y + skew).floor();
    let unskew = (i + j) * 0.21132487;
    let u = x - i + unskew;
    let v = y - j + unskew;
    let (a, b) = if u > v { (1., 0.) } else { (0., 1.) };
    let permute = |p: f32| ((p * 34. + 1.) * p).rem_euclid(289.);
    let point = |du: f32, dv: f32, ox: f32, oy: f32| {
        let p = permute(permute(j.rem_euclid(289.) + oy) + i.rem_euclid(289.) + ox);
        let m = (0.5 - du * du - dv * dv).max(0.);
        let x = 2. * (p / 41.).fract() - 1.;
        let h = x.abs() - 0.5;
        let a = x - (x + 0.5).floor();
        m.powi(4) * (1.7928429 - 0.85373473 * (a * a + h * h)) * (a * du + h * dv)
    };
    130. * (point(u, v, 0., 0.)
        + point(u + 0.21132487 - a, v + 0.21132487 - b, a, b)
        + point(u - 0.57735026, v - 0.57735026, 1., 1.))
}
