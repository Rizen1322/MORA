use super::{Config, PRESETS};
use serde_json::{Value, json};

impl Config {
    // Older desktop profiles sometimes only recorded the changed preset fields.
    // Reconstruct the preset before applying the explicit overrides.
    pub(in crate::ui) fn from_desktop(desktop: &Value) -> Option<Self> {
        let preset = desktop["preset"]
            .as_str()
            .filter(|v| *v == "custom" || PRESETS.iter().any(|(id, _)| id == v))
            .unwrap_or("studio");
        let mut base = Self::default();
        base.use_preset(preset);
        let mut raw = desktop.clone();
        raw["preset"] = json!(preset);
        if raw["scrubberStyle"].is_null() {
            raw["scrubberStyle"] = json!(base.scrubber_style);
        }
        let mut layout = json!(base.layout);
        if let Some(fields) = raw["layout"].as_object() {
            layout.as_object_mut()?.extend(fields.clone());
        }
        raw["layout"] = layout;
        let mut config: Self = serde_json::from_value(raw).ok()?;
        config
            .layout
            .controls_order
            .extend(base.layout.controls_order);
        let home = &mut config.home;
        if !home.order.is_empty() {
            if !home.order.iter().any(|id| id == "greeting") {
                home.order.insert(0, "greeting".into());
            }
            if !home.order.iter().any(|id| id == "waveShortcut") {
                if home.hidden.iter().any(|id| id == "featured") {
                    home.hidden.push("waveShortcut".into());
                }
                if home.order
                    == [
                        "greeting",
                        "featured",
                        "shortcuts",
                        "recent",
                        "liked",
                        "playlists",
                        "albums",
                        "forgotten",
                        "import",
                    ]
                {
                    home.order.clear();
                } else if let Some(pos) = home.order.iter().position(|k| k == "featured") {
                    home.order.insert(pos + 1, "waveShortcut".into());
                }
            }
        }
        for id in &mut config.sidebar.order {
            match id.as_str() {
                "listen" => *id = "primary".into(),
                "collection" => *id = "library".into(),
                _ => {}
            }
        }
        if desktop["sidebar"]["hiddenItems"].is_null() {
            config.sidebar.hidden_items = config.sidebar.hidden.clone();
        }
        config
            .sidebar
            .hidden_items
            .retain(|id| matches!(id.as_str(), "wave" | "liked" | "stats"));
        config.custom_css = config.custom_css.chars().take(32_000).collect();
        config
            .custom_vars
            .retain(|key, value| key.starts_with("--") && value.len() < 320);
        config.normalize();
        Some(config)
    }
}

#[test]
fn v1_partial_preset_and_retired_sidebar_keys() {
    let c = Config::from_desktop(&json!({
        "version":1,"preset":"minimal","layout":{"coverRadius":12},
        "home":{"order":["recent","featured","albums"],"hidden":["featured"]},
        "sidebar":{"order":["collection","listen"],"hidden":["liked","wave"]}
    }))
    .unwrap();
    assert_eq!(json!(c.scrubber_style), "minimal");
    assert_eq!(c.layout.cover_radius, 12);
    assert!(!c.layout.show_vinyl && !c.layout.show_backdrop);
    assert_eq!(
        c.home.order[..5],
        ["greeting", "recent", "featured", "waveShortcut", "albums"]
    );
    assert!(!c.home.visible("waveShortcut"));
    assert_eq!(c.sidebar.order[..2], ["library", "primary"]);
    assert!(!c.sidebar.visible("liked") && !c.sidebar.visible("wave"));
}
