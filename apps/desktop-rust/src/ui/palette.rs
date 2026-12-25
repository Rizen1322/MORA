use super::*;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Mode {
    #[default]
    Dark,
    Amoled,
    Dynamic,
    Light,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) struct Palette {
    pub mode: Mode,
    pub bg: Color32,
    pub panel: Color32,
    pub card: Color32,
    pub control: Color32,
    pub hover: Color32,
    pub primary: Color32,
    pub text: Color32,
    pub muted: Color32,
    pub accent: Color32,
    pub soft: Color32,
    pub on_accent: Color32,
    pub glow: Color32,
    pub line: Color32,
    pub light: bool,
    pub dynamic: bool,
    pub radius: Option<u8>,
    pub cover_radius: u8,
    pub ambient: u8,
}

pub(super) fn rgb(v: u32) -> Color32 {
    Color32::from_rgb((v >> 16) as u8, (v >> 8) as u8, v as u8)
}

pub(super) fn parse_hex(s: &str) -> Option<Color32> {
    let s = s.trim().strip_prefix('#')?;
    if s.len() != 6 || !s.bytes().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    u32::from_str_radix(s, 16).ok().map(rgb)
}

pub(super) fn blend(a: Color32, b: Color32, t: f32) -> Color32 {
    let [r, g, b] = [0, 1, 2].map(|i| lerp(a[i] as f32..=b[i] as f32, t).round() as u8);
    Color32::from_rgb(r, g, b)
}

// A one-level JPEG channel difference on nearly black artwork must not
// become a saturated hue when we raise the lightness for contrast.
fn dynamic_accent(art: Color32) -> (Color32, Color32) {
    let rgb = [art.r(), art.g(), art.b()].map(|c| c as f32 / 255.);
    let (hue, saturation, value) = ecolor::hsv_from_rgb(rgb);
    let chroma = saturation * value;
    let presence = ((chroma * 255. - 5.) / 16.).clamp(0., 1.);
    // Work in sRGB HSL, matching the original dynamic theme's two tones.
    let light = value - chroma / 2.;
    let sat = chroma / (1. - (2. * light - 1.).abs()).max(0.001);
    let sat = sat.clamp(0.55, 0.86) * presence;
    let tone = |l: f32, s: f32| {
        let v = l + s * (1. - l);
        let [r, g, b] = ecolor::rgb_from_hsv((hue, 2. * (1. - l / v), v));
        Color32::from_rgb(
            (r * 255.).round() as u8,
            (g * 255.).round() as u8,
            (b * 255.).round() as u8,
        )
    };
    let mut l = 0.64;
    let mut accent = tone(l, sat);
    // WCAG contrast >= 4.5:1 on the dark surface and under the button ink.
    while l < 0.85 {
        let [r, g, b, _] = ecolor::Rgba::from(accent).to_array();
        if r * 0.2126 + g * 0.7152 + b * 0.0722 >= 0.195 {
            break;
        }
        l += 0.03;
        accent = tone(l, sat);
    }
    (accent, tone((l + 0.14).min(0.88), sat * 0.85))
}

impl Mode {
    pub(super) fn palette(self, art: Color32) -> Palette {
        let mut p = Palette {
            mode: self,
            bg: rgb(0x0c0d0f),
            panel: rgb(0x121316),
            card: rgb(0x191b1f),
            control: rgb(0x22252b),
            hover: rgb(0x2d3239),
            primary: rgb(0xf2f4f7),
            text: rgb(0xb4bac4),
            muted: rgb(0x8c939e),
            accent: rgb(0x4ade9a),
            soft: rgb(0x93f2c0),
            on_accent: rgb(0x04150d),
            glow: rgb(0xf5c86e),
            line: wash(20),
            light: false,
            dynamic: self == Self::Dynamic,
            radius: None,
            cover_radius: 20,
            ambient: 100,
        };
        match self {
            Self::Dark => {}
            Self::Amoled => {
                p.bg = Color32::BLACK;
                p.panel = p.bg;
                p.card = rgb(0x0a0a0a);
                p.control = rgb(0x141414);
                p.hover = rgb(0x1d1d1d);
                p.primary = rgb(0xf5f7f6);
                p.text = rgb(0xb4beb8);
                p.muted = rgb(0x8c9791);
                p.ambient = 0;
            }
            Self::Light => {
                p.bg = rgb(0xf4f7f5);
                p.panel = Color32::WHITE;
                p.card = rgb(0xedf3ef);
                p.control = rgb(0xe1ece5);
                p.hover = rgb(0xd1e2d7);
                p.primary = rgb(0x102018);
                p.text = rgb(0x354e40);
                p.muted = rgb(0x567061);
                p.accent = rgb(0x138452);
                p.soft = rgb(0x0c6940);
                p.on_accent = Color32::WHITE;
                p.glow = rgb(0xb46d04);
                p.line = Color32::from_rgba_unmultiplied(16, 32, 24, 26);
                p.light = true;
                p.ambient = 40;
            }
            Self::Dynamic => {
                p.bg = rgb(0x07090b);
                p.panel = rgb(0x0c1014);
                p.card = rgb(0x13181e);
                p.control = rgb(0x1b222a);
                p.hover = rgb(0x242d37);
                p.ambient = 156;
                (p.accent, p.soft) = dynamic_accent(art);
                p.on_accent = rgb(0x080808);
            }
        }
        p
    }
}

impl Palette {
    fn set_accent(&mut self, c: Color32) {
        self.accent = c;
        let luminance = ecolor::Rgba::from(c).intensity();
        self.on_accent = if luminance > 0.18 {
            rgb(0x04150d)
        } else {
            Color32::WHITE
        };
        self.soft = if self.light {
            blend(c, Color32::BLACK, 0.42)
        } else {
            blend(c, Color32::WHITE, 0.38)
        };
    }
    pub(super) fn customize(&mut self, vars: &BTreeMap<String, String>, accent: Option<&str>) {
        if let Some(c) = accent.and_then(parse_hex).or_else(|| {
            vars.get("--accent")
                .and_then(|s| Color32::from_hex(s.trim()).ok())
        }) {
            self.set_accent(c);
        }
        for (name, target) in [
            ("--bg", &mut self.bg),
            ("--surface-1", &mut self.panel),
            ("--surface-2", &mut self.card),
            ("--surface-3", &mut self.control),
            ("--surface-4", &mut self.hover),
            ("--text", &mut self.primary),
            ("--text-2", &mut self.text),
            ("--text-3", &mut self.muted),
            ("--line", &mut self.line),
            ("--accent-soft", &mut self.soft),
            ("--on-accent", &mut self.on_accent),
            ("--glow", &mut self.glow),
        ] {
            if let Some(c) = vars
                .get(name)
                .and_then(|s| Color32::from_hex(s.trim()).ok())
            {
                *target = c;
            }
        }
    }

    pub(super) fn tint(self, a: u8) -> Color32 {
        if self.light {
            Color32::from_black_alpha(a)
        } else {
            wash(a)
        }
    }

    pub(super) fn apply(self, ctx: &Context) {
        let id = Id::new("mora-palette");
        if ctx.data(|d| d.get_temp::<Palette>(id)) == Some(self) {
            return;
        }
        ctx.data_mut(|d| d.insert_temp(id, self));
        ctx.set_visuals(if self.light {
            Visuals::light()
        } else {
            Visuals::dark()
        });
        ctx.style_mut(|s| {
            let v = &mut s.visuals;
            v.window_corner_radius = CornerRadius::same(self.radius.unwrap_or(15));
            v.menu_corner_radius = v.window_corner_radius;
            v.window_fill = self.card;
            v.extreme_bg_color = self.bg;
            v.panel_fill = self.panel;
            v.faint_bg_color = self.tint(8);
            v.window_stroke = Stroke::new(1_f32, self.line);
            v.hyperlink_color = self.soft;
            v.selection.bg_fill = blend(self.card, self.accent, 0.2);
            v.selection.stroke = Stroke::new(1_f32, self.soft);
            let widgets = &mut v.widgets;
            for (style, bg, fg) in [
                (&mut widgets.noninteractive, self.panel, self.text),
                (&mut widgets.inactive, self.control, self.primary),
                (&mut widgets.hovered, self.hover, self.primary),
                (
                    &mut widgets.active,
                    blend(self.card, self.accent, 0.2),
                    self.soft,
                ),
                (
                    &mut widgets.open,
                    blend(self.card, self.accent, 0.14),
                    self.soft,
                ),
            ] {
                style.weak_bg_fill = bg;
                style.bg_fill = bg;
                style.bg_stroke = Stroke::new(1_f32, self.line);
                style.fg_stroke = Stroke::new(1.3_f32, fg);
                style.corner_radius = CornerRadius::same(self.radius.unwrap_or(8).min(12));
                style.expansion = 0.;
            }
        });
    }
}
pub(crate) fn palette(ctx: &Context) -> Palette {
    ctx.data(|d| d.get_temp(Id::new("mora-palette")))
        .unwrap_or_else(|| Mode::Dark.palette(Color32::BLACK))
}

#[test]
fn dynamic_neutrals_do_not_pick_up_the_default_green_accent() {
    for art in [Color32::BLACK, rgb(0x040504), rgb(0x3e3f3e), Color32::WHITE] {
        let p = Mode::Dynamic.palette(art);
        for token in [p.accent, p.soft] {
            assert_eq!(token.r(), token.g());
            assert_eq!(token.g(), token.b());
        }
        assert!(p.accent.r() > 140 && p.soft.r() > p.accent.r());
    }
    let mut red = Mode::Dynamic.palette(rgb(0x420709));
    assert!(red.accent.r() > red.accent.g() + 80);
    red.customize(&Default::default(), Some("#ffb8bb"));
    assert_eq!(red.accent, rgb(0xffb8bb));
}
