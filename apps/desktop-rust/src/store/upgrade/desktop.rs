use crate::{audio::sound::Sound, library, profile, ui::Shell};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

// 0.5.24 kept settings next to the library, including when dataDir was moved.
// An isolated MORA_DATA directory must never inherit an unrelated profile.
fn source(data: &Path) -> Option<(PathBuf, Value)> {
    let read = |dir: &Path| {
        let desktop = profile::read_settings(dir).ok()?;
        let path = library::data_path(dir, &desktop);
        (path == data).then(|| (dir.to_path_buf(), desktop))
    };
    if let Some(dir) = data.parent()
        && (dir.join("desktop.json").is_file()
            || dir.join("desktop.json.bak").is_file()
            || dir.join("tauri-window.json").is_file())
        && let Some(source) = read(dir)
    {
        return Some(source);
    }
    read(&library::profile_dir().ok()??)
}

pub(in crate::store) fn restore(settings: &mut Value, data: Option<&Path>) {
    if !settings["globalHotkeys"].is_boolean()
        && let Some(keys) = settings["desktop"]["globalHotkeys"].as_bool()
    {
        settings["globalHotkeys"] = json!(keys);
    }
    if settings["appearance"]["nativeProfileVersion"].is_number() {
        return;
    }
    let Some((dir, desktop)) = data.and_then(source) else {
        return;
    };
    let window = std::fs::read(dir.join("tauri-window.json"))
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .unwrap_or_default();
    for key in ["compactOnTop", "closeToTray"] {
        if !settings[key].is_boolean()
            && let Some(value) = window[key].as_bool().or_else(|| desktop[key].as_bool())
        {
            settings[key] = json!(value);
        }
    }
    if !settings["desktop"]["discordRpc"].is_boolean()
        && let Some(rpc) = desktop["discordRpc"].as_bool()
        && (settings["desktop"].is_null() || settings["desktop"].is_object())
    {
        settings["desktop"]["discordRpc"] = json!(rpc);
    }
    if let Some(config) = Shell::desktop_appearance(&settings["appearance"], &desktop["appearance"])
    {
        settings["appearance"] = config;
    }
    let audio = &desktop["audio"];
    if !audio.is_object() {
        return;
    }
    if !settings["volume"].is_number() {
        let slider = ["userVolume", "volume"]
            .into_iter()
            .filter_map(|k| audio[k].as_f64())
            .find(|v| (0.0..=1.0).contains(v));
        if audio["muted"] == true {
            settings["volume"] = json!(0);
        } else if let Some(value) = slider {
            settings["volume"] = json!(value);
        }
    }
    // Keep the SQLite presets and device profiles. Copy only fields known to the
    // player from desktop.json, never an opaque desktop or account object.
    let sound = &mut settings["sound"];
    if !sound.is_object() {
        *sound = json!({});
    }
    let parsed = json!(Sound::read(audio));
    for key in ["quality", "outputDevice", "playback", "tone"] {
        if (audio.get(key).is_some() || key == "quality" && audio["hires"] == true)
            && sound.get(key).is_none()
        {
            sound[key] = parsed[key].clone();
        }
    }
}
