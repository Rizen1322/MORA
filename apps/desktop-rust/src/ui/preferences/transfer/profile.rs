//! Only portable presentation/playback choices are accepted from a profile.
//! Never round-trip account settings, watch paths, plug-ins or service flags.
use super::*;
use crate::audio::sound::Sound;
use mora_audio::plan::dj::STYLES;
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Profile {
    settings: Value,
    #[serde(default)]
    appearance: Option<appearance::Config>,
    #[serde(default)]
    hotkeys: Value,
    #[serde(default)]
    device_eq: Value,
}

fn mix_settings(input: &Value) -> Value {
    let mut m = audio::mix_settings(&Value::Null);
    for (key, current) in m.as_object_mut().unwrap() {
        if current.is_boolean() && input[key].is_boolean() {
            *current = input[key].clone();
        }
    }
    for (key, min, max) in [
        ("maxEntrySkipSeconds", 0., 75.),
        ("maxStretchPercent", 0., 16.),
        ("maxBlendSeconds", 8., 48.),
        ("fallbackSeconds", 1., 12.),
        ("loudnessTarget", -24., -8.),
    ] {
        if let Some(value) = input[key].as_f64() {
            m[key] = if (min..=max).contains(&value) {
                input[key].clone()
            } else {
                json!(value.clamp(min, max))
            };
        }
    }
    if input.get("loudnessTarget").is_some_and(Value::is_null) {
        m["loudnessTarget"] = Value::Null;
    }
    for (key, choices) in [
        ("djProfile", &["chill", "balanced", "club", "chaos"][..]),
        ("style", &["auto", "smooth", "tight"][..]),
        ("entryMode", &["smart", "preserve"][..]),
    ] {
        if input[key].as_str().is_some_and(|s| choices.contains(&s)) {
            m[key] = input[key].clone();
        }
    }
    for (style, _, _, _) in STYLES {
        if !controls::dj_enabled(input, style) {
            controls::set_dj_enabled(&mut m, style, false);
        }
        if let Some(values) = input["djGenreRules"][*style].as_array() {
            let genres = ["breaks", "club", "quiet", "other", "unknown"];
            m["djGenreRules"][*style] = json!(
                genres
                    .into_iter()
                    .filter(|genre| values.iter().any(|value| value == genre))
                    .collect::<Vec<_>>()
            );
        }
    }
    m
}

// The native renderer recognises :root colour variables only. Export the
// effective colours rather than arbitrary user comments or URLs in CSS.
fn palette_only(mut cfg: appearance::Config) -> appearance::Config {
    cfg.normalize();
    if cfg.css_enabled {
        for rule in cfg.custom_css.split('}') {
            if let Some((selector, body)) = rule.split_once('{')
                && selector.trim() == ":root"
            {
                for decl in body.split(';') {
                    if let Some((name, value)) = decl.split_once(':')
                        && parse_hex(value).is_some()
                    {
                        cfg.custom_vars
                            .insert(name.trim().into(), value.trim().into());
                    }
                }
            }
        }
    }
    cfg.custom_css.clear();
    cfg.custom_vars.retain(|name, value| {
        name.starts_with("--")
            && name.len() < 64
            && name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
            && parse_hex(value).is_some()
    });
    cfg
}

impl Profile {
    pub(super) fn export(app: &Mora) -> Self {
        let s = &app.shell;
        let mut sound = app.player.sound.clone();
        let device_eq = json!(sound.device_profiles);
        sound.output_device.clear();
        sound.device_profiles.clear();
        Self {
            settings: json!({
                "version":2,
                "automix":mix_settings(&app.player.mix),
                "sound":sound,
                "wave":{"continueRadio":app.wave_settings.continue_radio},
                "analysis":{"onlyWhenIdle":app.scan.power.only_idle},
                "ui":{"theme":s.mode,"motion":if s.reduced_motion{"reduced"}else{"full"},
                    "compactTrackRows":s.compact_rows, "showTrackArtwork":s.track_artwork, "showTrackDuration":s.track_duration},
            }),
            hotkeys: s.shortcut_settings(),
            device_eq,
            appearance: Some(palette_only(s.appearance.clone())),
        }
    }

    pub(super) fn apply(self, app: &mut Mora) {
        let s = &mut app.shell;
        let raw = &self.settings;
        let ui = &raw["ui"];
        if let Some(cfg) = self.appearance {
            s.appearance = palette_only(cfg);
        }
        if let Ok(theme) = serde_json::from_value(ui["theme"].clone()) {
            s.mode = theme;
        }
        if let Some(motion) = ui["motion"].as_str() {
            s.reduced_motion = motion == "reduced";
        }
        s.compact_rows = ui["compactTrackRows"].as_bool().unwrap_or(s.compact_rows);
        s.track_artwork = ui["showTrackArtwork"].as_bool().unwrap_or(s.track_artwork);
        s.track_duration = ui["showTrackDuration"]
            .as_bool()
            .unwrap_or(s.track_duration);
        app.wave_settings.continue_radio = raw["wave"]["continueRadio"]
            .as_bool()
            .unwrap_or(app.wave_settings.continue_radio);
        app.scan.power.only_idle = raw["analysis"]["onlyWhenIdle"]
            .as_bool()
            .unwrap_or(app.scan.power.only_idle);
        if self.hotkeys.is_object() {
            s.prefs.commands = Preferences::new(&self.hotkeys).commands;
        }
        if raw["automix"].is_object() {
            app.player.mix = mix_settings(&raw["automix"]);
            app.player.update_mix();
        }
        if raw["sound"].is_object() || self.device_eq.is_object() {
            let mut sound = if raw["sound"].is_object() {
                raw["sound"].clone()
            } else {
                json!(app.player.sound)
            };
            sound["deviceProfiles"] = self.device_eq;
            let mut restored = Sound::read(&sound);
            restored.output_device = app.player.sound.output_device.clone();
            app.player.sound = restored;
            if let Some(session) = &app.player.local {
                session.sound(&app.player.sound);
            }
            if let Some(native) = app.player.spotify.as_ref().and_then(|s| s.native.as_ref()) {
                native.output.sound(&app.player.sound);
            }
        }
    }
}
