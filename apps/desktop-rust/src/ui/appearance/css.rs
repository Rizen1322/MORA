//! Map the desktop theme tokens to egui. No browser, resource loading or scripts.
use super::*;
use std::collections::BTreeMap;

#[derive(Default)]
pub(super) struct Rules {
    entries: Vec<(String, String, String)>,
    pub skipped: usize,
    pub skipped_items: Vec<String>,
}

impl Rules {
    fn skip(&mut self, item: impl Into<String>) {
        self.skipped += 1;
        if self.skipped_items.len() < 8 {
            self.skipped_items.push(item.into());
        }
    }
}

pub(super) fn strip_code_fence(raw: &str) -> &str {
    let trimmed = raw.trim();
    let Some(rest) = trimmed.strip_prefix("```") else {
        return trimmed;
    };
    let after_lang = rest
        .find('\n')
        .map(|i| &rest[i + 1..])
        .unwrap_or(rest);
    after_lang
        .trim_end()
        .strip_suffix("```")
        .map(str::trim)
        .unwrap_or(trimmed)
}

fn hsl_to_rgb(h: f32, s: f32, l: f32) -> (u8, u8, u8) {
    let h = ((h % 360.) + 360.) % 360.;
    let s = s.clamp(0., 1.);
    let l = l.clamp(0., 1.);
    let c = (1. - (2. * l - 1.).abs()) * s;
    let x = c * (1. - ((h / 60.) % 2. - 1.).abs());
    let m = l - c / 2.;
    let (r1, g1, b1) = match h as u32 {
        0..=59 => (c, x, 0.),
        60..=119 => (x, c, 0.),
        120..=179 => (0., c, x),
        180..=239 => (0., x, c),
        240..=299 => (x, 0., c),
        _ => (c, 0., x),
    };
    (
        ((r1 + m) * 255.).round().clamp(0., 255.) as u8,
        ((g1 + m) * 255.).round().clamp(0., 255.) as u8,
        ((b1 + m) * 255.).round().clamp(0., 255.) as u8,
    )
}

fn parse_alpha(raw: Option<&str>) -> Option<u8> {
    let s = raw.unwrap_or("1").trim();
    let alpha = if let Some(pct) = s.strip_suffix('%') {
        pct.trim().parse::<f32>().ok()? / 100.
    } else {
        s.parse::<f32>().ok()?
    };
    (0.0..=1.0)
        .contains(&alpha)
        .then_some((alpha * 255.).round() as u8)
}

fn color(value: &str) -> Option<String> {
    let value = value.trim();
    let c = if value.starts_with('#') {
        Color32::from_hex(value).ok()?
    } else if let Some(body) = value
        .strip_prefix("rgb(")
        .or_else(|| value.strip_prefix("rgba("))
        .and_then(|s| s.strip_suffix(')'))
    {
        let mut parts = body.split([',', ' ', '/', '\t']).filter(|s| !s.is_empty());
        let [r, g, b] = [
            parts.next()?.parse().ok()?,
            parts.next()?.parse().ok()?,
            parts.next()?.parse().ok()?,
        ];
        let a = parse_alpha(parts.next())?;
        if parts.next().is_some() {
            return None;
        }
        Color32::from_rgba_unmultiplied(r, g, b, a)
    } else {
        let body = value
            .strip_prefix("hsl(")
            .or_else(|| value.strip_prefix("hsla("))?
            .strip_suffix(')')?;
        let mut parts = body.split([',', ' ', '/', '\t']).filter(|s| !s.is_empty());
        let h_raw = parts.next()?.trim();
        let h = h_raw
            .strip_suffix("deg")
            .unwrap_or(h_raw)
            .parse::<f32>()
            .ok()?;
        let s = parts.next()?.trim().strip_suffix('%')?.parse::<f32>().ok()? / 100.;
        let l = parts.next()?.trim().strip_suffix('%')?.parse::<f32>().ok()? / 100.;
        let a = parse_alpha(parts.next())?;
        if parts.next().is_some() {
            return None;
        }
        let (r, g, b) = hsl_to_rgb(h, s, l);
        Color32::from_rgba_unmultiplied(r, g, b, a)
    };
    let mut hex = c.to_hex();
    if c.a() == 255 {
        hex.truncate(7);
    }
    Some(hex)
}

fn parse_radius(v: &str) -> Option<String> {
    let v = v.trim();
    if let Some(px) = v.strip_suffix("px") {
        return Some(px.trim().parse::<u8>().ok()?.min(36).to_string());
    }
    if let Some(rem) = v.strip_suffix("rem").or_else(|| v.strip_suffix("em")) {
        let px = rem.trim().parse::<f32>().ok()? * 16.;
        if px.is_finite() && px >= 0. {
            return Some((px.round() as u16).min(36).to_string());
        }
    }
    None
}

fn parse_var_ref(v: &str) -> Option<&str> {
    let inner = v.trim().strip_prefix("var(")?.strip_suffix(')')?.trim();
    let name = inner.split(',').next()?.trim();
    name.starts_with("--").then_some(name)
}

fn declaration(raw: &str) -> Option<(&str, String)> {
    let (name, v) = raw.split_once(':')?;
    let v = v.trim().trim_end_matches("!important").trim();
    let name = match name.trim() {
        "background" | "background-color" => "--bg",
        "color" | "--primary" | "--fg" => "--text",
        "border-color" | "--border" => "--line",
        "--surface" | "--card" | "--bg-card" => "--surface-1",
        "--panel" | "--bg-elevated" => "--surface-2",
        "--muted" | "--text-muted" => "--text-3",
        "border-radius"
        | "--radius-panel"
        | "--radius-card"
        | "--mora-radius"
        | "--radius"
        | "--radius-sm"
        | "--radius-md"
        | "--radius-lg" => "--mora-radius",
        "--cover-radius" => "--radius-art",
        other => other,
    };
    let value = match name {
        "--radius-art" | "--mora-radius" => parse_radius(v)?,
        "--accent" | "--accent-soft" | "--on-accent" | "--glow" | "--bg" | "--line" | "--text"
        | "--text-2" | "--text-3" | "--surface-1" | "--surface-2" | "--surface-3"
        | "--surface-4" => {
            if let Some(target) = parse_var_ref(v) {
                format!("var({target})")
            } else {
                color(v)?
            }
        }
        _ => return None,
    };
    Some((name, value))
}

impl Rules {
    pub fn parse(source: &str) -> Self {
        static COMMENTS: std::sync::LazyLock<regex::Regex> =
            std::sync::LazyLock::new(|| regex::Regex::new(r"(?s)/\*.*?\*/").unwrap());
        let source = strip_code_fence(source);
        let clean = COMMENTS.replace_all(source, "");
        let mut rules = Self::default();
        for rule in clean
            .split_inclusive('}')
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let Some((selectors, body)) = rule.strip_suffix('}').and_then(|s| s.split_once('{'))
            else {
                rules.skip(rule.chars().take(36).collect::<String>());
                continue;
            };
            let mut seen = std::collections::HashSet::new();
            for selector in selectors
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty() && seen.insert(*s))
            {
                let selector = selector.replace('\'', "\"");
                if !matches!(
                    selector.as_str(),
                    ":root"
                        | "html"
                        | "body"
                        | ".app"
                        | ".home-page"
                        | ".full-player"
                        | ".player"
                        | ".sidebar"
                        | ".dock"
                        | ".wave-page"
                        | ":root[data-theme=\"dark\"]"
                        | ":root[data-theme=\"amoled\"]"
                        | ":root[data-theme=\"light\"]"
                        | ":root[data-theme=\"dynamic\"]"
                        | "[data-theme=\"dark\"]"
                        | "[data-theme=\"amoled\"]"
                        | "[data-theme=\"light\"]"
                        | "[data-theme=\"dynamic\"]"
                        | "body[data-theme=\"dark\"]"
                        | "body[data-theme=\"amoled\"]"
                        | "body[data-theme=\"light\"]"
                        | "body[data-theme=\"dynamic\"]"
                ) {
                    rules.skip(selector);
                    continue;
                }
                for raw in body.split(';').map(str::trim).filter(|s| !s.is_empty()) {
                    if let Some((key, value)) = declaration(raw) {
                        rules.entries.push((selector.clone(), key.into(), value));
                    } else {
                        let prop = raw.split(':').next().unwrap_or(raw).trim();
                        rules.skip(prop);
                    }
                }
            }
        }
        rules
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn apply(
        &self,
        vars: &mut BTreeMap<String, String>,
        mode: Option<Mode>,
        full: bool,
        home: bool,
    ) {
        let mut deferred_vars = Vec::new();
        for (selector, key, value) in &self.entries {
            let active = match selector.as_str() {
                ".home-page" => home && !full,
                ".full-player" | ".player" => full,
                s if s.ends_with("[data-theme=\"dark\"]") => mode == Some(Mode::Dark),
                s if s.ends_with("[data-theme=\"amoled\"]") => mode == Some(Mode::Amoled),
                s if s.ends_with("[data-theme=\"light\"]") => mode == Some(Mode::Light),
                s if s.ends_with("[data-theme=\"dynamic\"]") => mode == Some(Mode::Dynamic),
                _ => true,
            };
            if active {
                if let Some(target) = parse_var_ref(value) {
                    deferred_vars.push((key.clone(), target.to_owned()));
                } else {
                    vars.insert(key.clone(), value.clone());
                }
            }
        }
        for _ in 0..4 {
            let mut changed = false;
            for (key, target) in &deferred_vars {
                if let Some(resolved) = vars.get(target).cloned()
                    && vars.get(key) != Some(&resolved)
                {
                    vars.insert(key.clone(), resolved);
                    changed = true;
                }
            }
            if !changed {
                break;
            }
        }
    }
}

pub(in crate::ui) fn apply(
    cfg: &Config,
    vars: &mut BTreeMap<String, String>,
    mode: Option<Mode>,
    full: bool,
    home: bool,
) {
    if !cfg.css_enabled || cfg.custom_css.is_empty() {
        return;
    }
    thread_local! {static CACHE:std::cell::RefCell<(String,Rules)>=Default::default();}
    CACHE.with_borrow_mut(|(source, rules)| {
        if *source != cfg.custom_css {
            *rules = Rules::parse(&cfg.custom_css);
            source.clone_from(&cfg.custom_css);
        }
        rules.apply(vars, mode, full, home);
    });
}

#[test]
fn desktop_css_is_scoped_and_unsupported_rules_are_reported() {
    let mut cfg = Config::default();
    let css = r#"/* MORA */
    :root, html { --accent: #abc; --radius-card: 14px; --line: rgba(240,240,240,0.2); }
    :root[data-theme="light"] { --text: #333 !important; }
    .home-page { background-color: rgb(20 30 40); }
    .full-player { --accent: #ff4499; }
    .unsupported { display:none; }
    "#;
    assert_eq!(import_style(css, &mut cfg), Ok(1));
    let render = |cfg: &Config, mode, full, home| cfg.palette(mode, Color32::BLACK, full, home);
    let home = render(&cfg, Mode::Dark, false, true);
    assert_eq!(home.accent, rgb(0xaabbcc));
    assert_eq!(home.bg, rgb(0x141e28));
    assert_eq!(home.line.a(), 51);
    assert_eq!(home.radius, Some(14));
    assert_eq!(
        render(&cfg, Mode::Light, false, false).primary,
        rgb(0x333333)
    );
    assert_eq!(render(&cfg, Mode::Dark, true, true).accent, rgb(0xff4499));
    assert!(
        import_style(
            ":root { --invalid:#fff; background:url(file:///secret) }",
            &mut cfg
        )
        .is_err()
    );
    assert_eq!(cfg.custom_css, css.trim());
    let profile = serde_json::to_string(&cfg).unwrap();
    assert_eq!(import_style(&profile, &mut cfg), Ok(1));
    assert_eq!(render(&cfg, Mode::Dark, true, true).accent, rgb(0xff4499));
    cfg.css_enabled = false;
    assert_eq!(
        render(&cfg, Mode::Dark, false, true).accent,
        Mode::Dark.palette(Color32::BLACK).accent
    );
}

#[test]
fn css_supports_fences_hsl_rem_aliases_and_var_references() {
    let fenced = "```css\n:root { --accent: hsl(210, 100%, 50%); --glow: var(--accent); --card: hsla(220, 20%, 10%, 0.5); --border: #223344; --muted: #8899aa; --radius: 1rem; }\n[data-theme=\"amoled\"] { --bg: #000000; }\n.unknown { foo: bar; }\n```";
    let mut cfg = Config::default();
    let skipped = import_style(fenced, &mut cfg).unwrap();
    assert_eq!(skipped, 1);

    let rules = Rules::parse(fenced);
    assert_eq!(rules.skipped_items, vec![".unknown"]);

    let p = cfg.palette(Mode::Amoled, Color32::BLACK, false, false);
    assert_eq!(p.accent, rgb(0x0080ff));
    assert_eq!(p.glow, rgb(0x0080ff));
    assert_eq!(p.bg, rgb(0x000000));
    assert_eq!(p.line, rgb(0x223344));
    assert_eq!(p.muted, rgb(0x8899aa));
    assert_eq!(p.radius, Some(16));
}
