//! The shader samples a small colour field, not the original full-size cover.
//! The companion pair follows the desktop artColors/spruce weighting.
use super::*;

const SIDE: usize = 24;
const SPRUCE: [Rgb; 2] = [
    [28. / 255., 74. / 255., 52. / 255.],
    [8. / 255., 26. / 255., 18. / 255.],
];

pub(super) struct Art {
    pub id: Id,
    pub pair: [Rgb; 2],
    pub aurora: [Rgb; 2],
    pub ratio: f32,
    pub field: Vec<Rgb>,
    pub blurred: Vec<Rgb>,
}

#[derive(Clone, Default)]
pub(super) struct Covers {
    entries: std::collections::VecDeque<Arc<Art>>,
}

pub(in crate::ui) fn cover_uri<'a>(
    ctx: &Context,
    track: &'a Track,
) -> Option<std::borrow::Cow<'a, str>> {
    let source = track.cover.as_deref()?;
    if !source.starts_with("subsonic:") {
        return Some(source.into());
    }
    // Only read the artwork cached by the authenticated cover loader.
    let url = format!("bytes://subsonic-{:x}", Id::new(source).value());
    (ctx.data(|data| data.get_temp::<bool>(Id::new(&url))) == Some(true)).then(|| url.into())
}

// The default theme keeps its forest tint on colourful artwork, but on a
// dark or monochrome image it would overpower the cover's actual colour.
pub(in crate::ui) fn spruce_weight(c: Color32) -> f32 {
    let peak = c.r().max(c.g()).max(c.b());
    let chroma = peak - c.r().min(c.g()).min(c.b());
    smooth((chroma as f32 - 6.) / 20.) * smooth((peak as f32 - 32.) / 54.)
}

impl Covers {
    pub fn load(&mut self, ctx: &Context, track: &Track, tint: Color32) -> Arc<Art> {
        let uri = cover_uri(ctx, track);
        let dynamic = palette(ctx).dynamic;
        // Keep a pending or missing cover stable during the window's tint transition.
        let tint = if dynamic || uri.is_some() {
            Color32::from_gray(48)
        } else {
            tint
        };
        let placeholder = Id::new(("placeholder", dynamic, tint));
        let (id, source) = if let Some(uri) = uri {
            let id = Id::new((uri.as_ref(), dynamic));
            if let Some(art) = self.entries.iter().find(|art| art.id == id) {
                return art.clone();
            }
            if let Ok(load::ImagePoll::Ready { image }) =
                ctx.try_load_image(&uri, Default::default())
                && image.width() > 0
                && image.height() > 0
            {
                (id, Some(image))
            } else {
                (placeholder, None)
            }
        } else {
            (placeholder, None)
        };
        if let Some(art) = self.entries.iter().find(|art| art.id == id) {
            return art.clone();
        }
        let art = Arc::new(Art::new(id, source.as_deref(), tint, dynamic));
        self.entries.push_back(art.clone());
        if self.entries.len() > 6 {
            self.entries.pop_front();
        }
        art
    }
}

fn thumbnail(img: &ColorImage, n: usize) -> Vec<Rgb> {
    let w = img.width();
    let h = img.height();
    let mut pixels = Vec::with_capacity(n * n);
    // Area sampling with a bounded 4x4 grid per texel, even for large covers.
    for y in 0..n {
        for x in 0..n {
            let mut sum = [0_u32; 3];
            for dy in [1, 3, 5, 7] {
                for dx in [1, 3, 5, 7] {
                    let p = img[((x * 8 + dx) * w / (n * 8), (y * 8 + dy) * h / (n * 8))];
                    for i in 0..3 {
                        sum[i] += u32::from(p[i]);
                    }
                }
            }
            pixels.push(sum.map(|s| s as f32 / (16. * 255.)));
        }
    }
    pixels
}

// color.ts uses the raw primary colour in the Dynamic theme, but always
// derives the dark companion and the aurora from the capped main colour.
pub(super) fn art_pair(img: &ColorImage) -> (Rgb, [Rgb; 2]) {
    let mut sum = [0.; 3];
    let mut weights = 0.;
    for c in thumbnail(img, 32) {
        let max = c[0].max(c[1]).max(c[2]);
        let min = c[0].min(c[1]).min(c[2]);
        let sat = if max > 0. { (max - min) / max } else { 0. };
        let lum = (c[0] + c[1] + c[2]) * 85.;
        let weight = 0.15 + sat * sat * if lum > 30. && lum < 230. { 1. } else { 0.2 };
        weights += weight;
        for i in 0..3 {
            sum[i] += weight * c[i];
        }
    }
    let raw = sum.map(|c| c / weights);
    let lum = raw[0] * 0.2126 + raw[1] * 0.7152 + raw[2] * 0.0722;
    let main = raw.map(|c| c * (110. / 255. / lum).min(1.));
    (raw, [main, main.map(|c| c * 0.35)])
}

impl Art {
    pub fn new(id: Id, image: Option<&ColorImage>, tint: Color32, dynamic: bool) -> Self {
        let palette = image.map(art_pair);
        let neutral = tint == Color32::from_gray(48);
        let fallback = if neutral {
            [[0.19; 3], [0.07; 3]]
        } else {
            SPRUCE
        };
        let aurora = palette.map(|(_, pair)| pair).unwrap_or(if neutral {
            fallback
        } else {
            [
                [69. / 255., 150. / 255., 128. / 255.],
                [20. / 255., 54. / 255., 60. / 255.],
            ]
        });
        let pair = match palette {
            None => fallback,
            Some((raw, _)) if dynamic => [raw, aurora[1]],
            Some(_) => {
                let weight = spruce_weight(color(aurora[0]));
                [
                    mix(aurora[0], SPRUCE[0], 0.3 * weight),
                    mix(aurora[1], SPRUCE[1], 0.45 * weight),
                ]
            }
        };
        let ratio = image.map_or(1., |img| img.width() as f32 / img.height() as f32);
        let mut field = if let Some(img) = image {
            thumbnail(img, SIDE)
        } else {
            let base = if tint == rgb(0x2a303a) {
                SPRUCE[0]
            } else {
                [tint.r(), tint.g(), tint.b()].map(|c| c as f32 / 255.)
            };
            (0..SIDE * SIDE)
                .map(|i| {
                    if (i % SIDE < SIDE / 2) == (i / SIDE < SIDE / 2) {
                        base
                    } else if neutral {
                        [0.11; 3]
                    } else {
                        [18. / 255., 92. / 255., 62. / 255.]
                    }
                })
                .collect()
        };
        let blurred = if image.is_some() {
            blur(&field)
        } else {
            vec![BASE; SIDE * SIDE]
        };
        // Match CanvasTexture auto-exposure and its sRGB decoding. The 90th
        // percentile keeps dark artwork visible without washing out highlights.
        let mut luminance: Vec<_> = field.iter().map(|c| luma(*c)).collect();
        let k = luminance.len() * 9 / 10;
        let p90 = *luminance.select_nth_unstable_by(k, f32::total_cmp).1;
        let gain = if image.is_some() {
            (0.5 / p90.max(0.02)).clamp(1., 4.)
        } else {
            1.
        };
        for c in &mut field {
            let l = luma(*c);
            *c = c.map(|v| {
                let v = if image.is_some() {
                    (l + (v - l) * 1.4) * gain
                } else {
                    v
                };
                ecolor::linear_f32_from_gamma_u8((v * 255.).round() as u8)
            });
        }
        Self {
            id,
            pair,
            aurora,
            ratio,
            field,
            blurred,
        }
    }
}

fn blur(raw: &[Rgb]) -> Vec<Rgb> {
    // Separable Gaussian on the 24x24 source (roughly 7vw on the viewport).
    let mut filtered = raw.to_vec();
    let mut next = vec![[0.; 3]; raw.len()];
    for vertical in [false, true] {
        for (i, pixel) in next.iter_mut().enumerate() {
            let (x, y) = (i % SIDE, i / SIDE);
            *pixel = [0.; 3];
            for (j, weight) in [0.029, 0.102, 0.225, 0.288, 0.225, 0.102, 0.029]
                .into_iter()
                .enumerate()
            {
                let at = |v: usize| (v + j).saturating_sub(3).min(SIDE - 1);
                let idx = if vertical {
                    at(y) * SIDE + x
                } else {
                    y * SIDE + at(x)
                };
                for c in 0..3 {
                    pixel[c] += filtered[idx][c] * weight;
                }
            }
        }
        std::mem::swap(&mut next, &mut filtered);
    }
    for c in &mut filtered {
        let l = c[0] * 0.213 + c[1] * 0.715 + c[2] * 0.072;
        *c = c.map(|v| (l + (v - l) * 1.35).clamp(0., 1.) * 0.46);
    }
    filtered
}

#[inline]
pub(super) fn sample(field: &[Rgb], u: f32, v: f32) -> Rgb {
    let coord = |f: f32| {
        let p = f * SIDE as f32 - 0.5;
        let whole = p.floor();
        let reflect = |i: i32| {
            let index = i.rem_euclid((SIDE * 2) as i32) as usize;
            index.min(2 * SIDE - 1 - index)
        };
        (reflect(whole as i32), reflect(whole as i32 + 1), p - whole)
    };
    let (a, b, tx) = coord(u);
    let (c, d, ty) = coord(v);
    let line = |y| mix(field[y * SIDE + a], field[y * SIDE + b], tx);
    mix(line(c), line(d), ty)
}
