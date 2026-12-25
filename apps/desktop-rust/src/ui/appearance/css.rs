//! Map the desktop theme tokens to egui. No browser, resource loading or scripts.
use super::*;
use std::collections::BTreeMap;

#[derive(Default)]
pub(super) struct Rules {
    entries: Vec<(String, String, String)>,
    pub skipped: usize,
}

fn color(value: &str) -> Option<String> {
    let c = if value.starts_with('#') {
        Color32::from_hex(value).ok()?
    } else {
        let body = value
            .strip_prefix("rgb(")
            .or_else(|| value.strip_prefix("rgba("))?
            .strip_suffix(')')?;
        let mut parts = body.split([',', ' ', '/', '\t']).filter(|s| !s.is_empty());
        let [r, g, b] = [
            parts.next()?.parse().ok()?,
            parts.next()?.parse().ok()?,
            parts.next()?.parse().ok()?,
        ];
        let alpha = parts.next().unwrap_or("1").parse::<f32>().ok()?;
        if parts.next().is_some() || !(0.0..=1.0).contains(&alpha) {
            return None;
        }
        Color32::from_rgba_unmultiplied(r, g, b, (alpha * 255.).round() as u8)
    };
    let mut hex = c.to_hex();
    if c.a() == 255 {
        hex.truncate(7);
    }
    Some(hex)
}

fn declaration(raw: &str) -> Option<(&str, String)> {
    let (name, v) = raw.split_once(':')?;
    let v = v.trim().trim_end_matches("!important").trim();
    let name = match name.trim() {
        "background" | "background-color" => "--bg",
        "color" => "--text",
        "border-radius" | "--radius-panel" | "--radius-card" | "--mora-radius" => "--mora-radius",
        other => other,
    };
    let value = match name {
        "--radius-art" | "--mora-radius" => v
            .strip_suffix("px")?
            .trim()
            .parse::<u8>()
            .ok()?
            .min(36)
            .to_string(),
        "--accent" | "--accent-soft" | "--on-accent" | "--glow" | "--bg" | "--line" | "--text"
        | "--text-2" | "--text-3" | "--surface-1" | "--surface-2" | "--surface-3"
        | "--surface-4" => color(v)?,
        _ => return None,
    };
    Some((name, value))
}

impl Rules {
    pub fn parse(source: &str) -> Self {
        static COMMENTS: std::sync::LazyLock<regex::Regex> =
            std::sync::LazyLock::new(|| regex::Regex::new(r"(?s)/\*.*?\*/").unwrap());
        let clean = COMMENTS.replace_all(source, "");
        let mut rules = Self::default();
        for rule in clean
            .split_inclusive('}')
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let Some((selectors, body)) = rule.strip_suffix('}').and_then(|s| s.split_once('{'))
            else {
                rules.skipped += 1;
                continue;
            };
            let mut seen = std::collections::HashSet::new();
            for selector in selectors
                .split(',')
                .map(str::trim)
                .filter(|s| seen.insert(*s))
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
                        | ":root[data-theme=\"dark\"]"
                        | ":root[data-theme=\"amoled\"]"
                        | ":root[data-theme=\"light\"]"
                        | ":root[data-theme=\"dynamic\"]"
                ) {
                    rules.skipped += 1;
                    continue;
                }
                for raw in body.split(';').map(str::trim).filter(|s| !s.is_empty()) {
                    if let Some((key, value)) = declaration(raw) {
                        rules.entries.push((selector.clone(), key.into(), value));
                    } else {
                        rules.skipped += 1;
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
        for (selector, key, value) in &self.entries {
            let active = match selector.as_str() {
                ".home-page" => home && !full,
                ".full-player" => full,
                ":root[data-theme=\"dark\"]" => mode == Some(Mode::Dark),
                ":root[data-theme=\"amoled\"]" => mode == Some(Mode::Amoled),
                ":root[data-theme=\"light\"]" => mode == Some(Mode::Light),
                ":root[data-theme=\"dynamic\"]" => mode == Some(Mode::Dynamic),
                _ => true,
            };
            if active {
                vars.insert(key.clone(), value.clone());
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
