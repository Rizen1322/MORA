//! Full-player backdrops. A single cached, low-resolution colour field is
//! composited under native vector details. Pause and reduced motion stop the
//! animation clock and the audio tap.
use super::appearance::{Background, PlayerLayout};
use super::*;
use crate::audio::spectrum::Levels;
use std::sync::Arc;
mod art;
mod field;
mod layers;
#[cfg(test)]
mod tests;
use art::{Art, Covers};
pub(super) use art::{cover_uri, spruce_weight};
use field::Field;

type Rgb = [f32; 3];
const BASE: Rgb = [8. / 255., 12. / 255., 16. / 255.];
#[inline]
fn color(c: Rgb) -> Color32 {
    let [r, g, b] = c.map(|v| (v * 255.).round() as u8);
    Color32::from_rgb(r, g, b)
}
#[inline]
fn mix(a: Rgb, b: Rgb, t: f32) -> Rgb {
    [0, 1, 2].map(|i| a[i] + (b[i] - a[i]) * t)
}
#[inline]
fn luma(c: Rgb) -> f32 {
    c[0] * 0.299 + c[1] * 0.587 + c[2] * 0.114
}
#[inline]
fn smooth(t: f32) -> f32 {
    let t = t.clamp(0., 1.);
    t * t * (3. - 2. * t)
}

/// Dominant colour for window accents, before the background's spruce tint.
pub(super) fn artwork_color(img: &ColorImage) -> Color32 {
    let (_, [main, _]) = art::art_pair(img);
    color(main)
}

#[derive(Clone)]
struct Motion {
    bass: f32,
    mid: f32,
    kick: f32,
    level: f32,
    bands: [f32; 16],
    average: f32,
    previous: f32,
    low_db: f32,
    cooldown: f32,
}
impl Default for Motion {
    fn default() -> Self {
        Self {
            bass: 0.,
            mid: 0.,
            kick: 0.,
            level: 0.,
            bands: [0.; 16],
            average: 0.08,
            previous: 0.,
            low_db: -100.,
            cooldown: 0.,
        }
    }
}
impl Motion {
    // Match music-motion.ts. A short attack and long release keep a transient
    // visible across multiple paints, independently of monitor refresh rate.
    fn update(&mut self, input: Option<Levels>, dt: f32) {
        let s = input.unwrap_or(Levels {
            low_db: -100.,
            ..Levels::default()
        });
        let dt = dt.clamp(0.001, 0.1);
        self.cooldown = (self.cooldown - dt).max(0.);
        let onset = (s.energy - self.previous).max(0.);
        let low_attack = (s.low_db - self.low_db).max(0.);
        if s.energy > 0.035 && (onset > 0.02 || low_attack > 0.8) && self.cooldown == 0. {
            self.kick =
                (onset * 5. + (s.energy - self.average).max(0.) * 1.8 + low_attack * 0.1).min(1.);
            self.cooldown = 0.12;
        }
        self.average += (s.energy - self.average) * (1. - (-dt / 0.7).exp());
        self.previous = s.energy;
        self.low_db = s.low_db;
        self.kick *= (-dt / 0.18).exp();
        let follow = |x: &mut f32, y: f32| {
            let tau = if y > *x { 0.035 } else { 0.23 };
            *x += (y - *x) * (1. - (-dt / tau).exp());
        };
        follow(&mut self.bass, s.bass);
        follow(&mut self.mid, s.mid);
        follow(&mut self.level, s.energy);
        for (x, y) in self.bands.iter_mut().zip(s.bands) {
            follow(x, y);
        }
    }
    fn pulse(&self, gain: f32, volume: f32) -> f32 {
        ((self.kick * 0.78 + self.bass * 0.42 + self.level * 0.16) * gain).min(1.) * volume
    }
}

#[derive(Clone, Default)]
struct Blend {
    from: Option<Arc<Art>>,
    to: Option<Arc<Art>>,
    fade: f32,
}
impl Blend {
    fn advance(&mut self, current: Arc<Art>, next: Option<(Arc<Art>, f32)>, dt: f32) {
        if let Some((to, k)) = next.filter(|(to, _)| current.id != to.id) {
            self.from = Some(current);
            self.to = Some(to);
            self.fade = k.clamp(0., 1.);
        } else if self.from.is_none() {
            self.from = Some(current);
        } else if self.from.as_ref().is_some_and(|a| a.id != current.id) {
            if self.to.as_ref().is_none_or(|b| b.id != current.id) {
                self.to = Some(current);
                self.fade = 0.;
            }
            self.fade = (self.fade + dt / 1.1).min(1.);
            if self.fade >= 0.999 {
                self.from = self.to.take();
                self.fade = 0.;
            }
        } else if self.to.is_some() {
            self.fade = (self.fade - dt / 1.1).max(0.);
            if self.fade == 0. {
                self.to = None;
            }
        }
    }
}

#[derive(Clone, Default)]
struct Stage {
    cache: Covers,
    art: Blend,
    motion: Motion,
    texture: Option<TextureHandle>,
    pattern_color: Option<Color32>,
    frame: Option<Id>,
    last_pass: u64,
    last: f64,
    phase: f32,
    settle: f64,
}

pub(super) fn paint(
    ui: &Ui,
    r: Rect,
    player: &Playback,
    tint: Color32,
    layout: &PlayerLayout,
    reduced_motion: bool,
    ambient: u8,
) -> f32 {
    let Some(current) = player.current() else {
        return 0.;
    };
    let style = layout.backdrop_style;
    let base = if style == Background::Amoled && layout.show_backdrop {
        Color32::BLACK
    } else {
        color(BASE)
    };
    // At full opacity the generated RGB image already covers every pixel.
    // Keep the underlay during fades and for disabled or translucent effects.
    if !layout.show_backdrop || ambient < 100 || ui.opacity() < 1. {
        ui.painter().rect_filled(r, 0, base);
    }
    if !layout.show_backdrop
        || ambient == 0
        || r.width() < 1.
        || r.height() < 1.
        || !ui.is_rect_visible(r)
        || ui.input(|i| i.viewport().minimized == Some(true))
    {
        return 0.;
    }
    let pattern = matches!(
        style,
        Background::GradientAscii
            | Background::NeonGlyphs
            | Background::PatternWaves
            | Background::MicroSlats
    );
    let volume = player.volume.clamp(0., 1.);
    let active = !player.paused && !player.dormant && !player.loading();
    let now = ui.input(|i| i.time);
    let id = Id::new("full-player-backdrop");
    let mut scene = ui
        .data_mut(|d| d.remove_temp::<Stage>(id))
        .unwrap_or_default();
    // While collapsed, the stage misses track changes. On the first visible
    // pass sample the current cover (or both live decks) without a stale fade.
    let pass = ui.ctx().cumulative_pass_nr();
    if pass.saturating_sub(scene.last_pass) > 1 {
        scene.art = Blend::default();
        scene.motion = Motion::default();
        scene.frame = None;
    }
    scene.last_pass = pass;
    let (a, b) = player
        .local
        .as_ref()
        .filter(|_| !reduced_motion)
        .and_then(|s| s.blend())
        .and_then(|(i, j, k)| Some((player.queue.get(i)?, Some((player.queue.get(j)?, k)))))
        .unwrap_or((current, None));
    let source = scene.cache.load(ui.ctx(), a, tint);
    let other = b.map(|(t, k)| (scene.cache.load(ui.ctx(), t, tint), k));
    let key = Id::new((
        style,
        source.id,
        other.as_ref().map(|(art, _)| art.id),
        reduced_motion,
        layout.backdrop_reaction,
        (volume * 100.).round() as u8,
        active,
        r.width() as u32,
        r.height() as u32,
    ));
    let interval = if !active {
        1. / 12.
    } else if pattern {
        1. / 22.
    } else {
        1. / 30.
    };
    let changed = scene.frame != Some(key);
    let elapsed = now - scene.last;
    if changed {
        scene.settle = now + 1.5;
    }
    // Cover, AMOLED and Spectrum are still images when there is no
    // local signal or the listener has set the reaction slider to zero.
    let live = pattern
        || matches!(style, Background::Shader | Background::Aurora)
        || other.is_some()
        || layout.backdrop_reaction > 0 && volume > 0. && (!player.streaming() || player.remote().is_none());
    let animate = !reduced_motion && (active && live || now < scene.settle);
    let advance = changed || elapsed >= interval - 0.002 && animate;
    if advance {
        let dt = if scene.frame.is_none() || elapsed > 1. {
            interval as f32
        } else {
            elapsed.clamp(0., 0.25) as f32
        };
        scene
            .art
            .advance(source, other, if reduced_motion { 1.1 } else { dt });
        scene.last = now;
        scene.frame = Some(key);
        if animate {
            scene.phase += dt;
        }
        if reduced_motion
            || pattern
            || layout.backdrop_reaction == 0
            || volume == 0.
            || elapsed > 1.
            || !active && now > scene.settle - 0.85
        {
            scene.motion = Motion::default();
        } else {
            let signal = if !active {
                None
            } else if player.streaming() {
                player
                    .native()
                    .filter(|_| player.remote().is_none())
                    .and_then(|n| n.output.meter.read())
            } else {
                player.local.as_ref().and_then(|s| s.levels())
            };
            scene.motion.update(signal, dt);
        }
    }
    let gain = layout.backdrop_reaction.min(100) as f32 / 65.;
    let motion = &scene.motion;
    // The meter is upstream of the volume fader. Apply volume after
    // saturation so even loud transients fade with the slider.
    let pulse = motion.pulse(gain, volume);
    let from = scene.art.from.as_ref().unwrap();
    let field = Field {
        from,
        to: scene.art.to.as_ref().unwrap_or(from),
        fade: scene.art.fade,
        phase: scene.phase,
        aspect: r.aspect_ratio(),
        pulse,
        bass: (motion.bass * 1.6 * gain).min(1.) * volume,
        mid: (motion.mid * gain).min(1.) * volume,
        kick: (motion.kick * gain).min(1.) * volume,
        reduced: reduced_motion,
        style,
    };
    let mut painter = ui.painter().with_clip_rect(r);
    painter.multiply_opacity(ambient.min(100) as f32 / 100.);
    let pair = field.pair();
    // The ink moves independently of the static radial wash behind patterns.
    let wash = pattern.then(|| color(pair[0]));
    if changed || advance && (!pattern || scene.pattern_color != wash) {
        scene.pattern_color = wash;
        // Both source images are only 24×24. Keep the warped field
        // oversampled while bounding its cost on high-DPI displays.
        let limit = if cfg!(debug_assertions) { 112. } else { 176. };
        let scale = (limit / r.width().max(r.height())).min(1.);
        let size = [r.width(), r.height()].map(|v| (v * scale).round().max(1.) as usize);
        let image = field.render(size);
        if let Some(tex) = &mut scene.texture {
            tex.set(image, TextureOptions::LINEAR);
        } else {
            scene.texture = Some(ui.ctx().load_texture(
                "Player backdrop",
                image,
                TextureOptions::LINEAR,
            ));
        }
    }
    if let Some(tex) = &scene.texture {
        painter.image(
            tex.id(),
            r,
            Rect::from_min_max(pos2(0., 0.), pos2(1., 1.)),
            Color32::WHITE,
        );
    }
    if pattern {
        layers::pattern(&painter, r, style, scene.phase, pair);
    } else if style == Background::Spectrum {
        layers::spectrum(&painter, r, pair, &motion.bands, volume * gain * 65. / 48.);
    }
    layers::shade(&painter, r, !pattern && style != Background::Shader);
    if animate {
        ui.ctx().request_repaint_after(Duration::from_secs_f64(
            (interval - (now - scene.last)).max(0.),
        ));
    }
    ui.data_mut(|d| d.insert_temp(id, scene));
    pulse
}
