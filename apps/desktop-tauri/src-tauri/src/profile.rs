use std::{fs, path::{Path, PathBuf}};

pub fn read_settings(profile: &Path) -> Result<serde_json::Value, String> {
    let mut invalid = None;
    for name in ["desktop.json", "desktop.json.bak"] {
        let settings = profile.join(name);
        let bytes = match fs::read(&settings) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(format!("Не удалось прочитать {}: {e}", settings.display())),
        };
        if let Ok(config) = serde_json::from_slice::<serde_json::Value>(&bytes) {
            if config.is_object() && (config["dataDir"].is_null() || config["dataDir"].is_string()) {
                return Ok(config);
            }
        }
        invalid.get_or_insert(settings);
    }
    match invalid {
        Some(file) => Err(format!("Неверный формат настроек {}. Файл сохранён.", file.display())),
        None => Ok(serde_json::json!({})),
    }
}

fn has_library(profile: &Path) -> Result<bool, String> {
    let config = read_settings(profile)?;
    let data = config["dataDir"].as_str().filter(|s| !s.is_empty()).map(PathBuf::from).unwrap_or_else(|| profile.join("data"));
    Ok(data.join("automix.sqlite").is_file() || data.join("native.sqlite").is_file())
}
pub fn choose(base: &Path) -> Result<PathBuf, String> {
    let stable = base.join("MORA");
    let preview = base.join("MORA-Native-Preview");
    // Existing Electron data wins; a separate Native library is preserved untouched.
    Ok(if !has_library(&stable)? && has_library(&preview)? { preview } else { stable })
}
#[cfg(test)]
mod tests {
    #[test]
    fn only_missing_settings_use_defaults() {
        let root = std::env::temp_dir().join(format!("mora-settings-{}", std::process::id()));
        std::fs::create_dir(&root).unwrap();
        let file = root.join("desktop.json");
        assert_eq!(super::read_settings(&root).unwrap(), serde_json::json!({}));
        for invalid in ["{", "[]", "null", r#"{"dataDir":42}"#] {
            std::fs::write(&file, invalid).unwrap();
            assert!(super::read_settings(&root).is_err());
            assert_eq!(std::fs::read_to_string(&file).unwrap(), invalid);
        }
        std::fs::write(root.join("desktop.json.bak"), r#"{"dataDir":"music"}"#).unwrap();
        assert_eq!(super::read_settings(&root).unwrap()["dataDir"], "music");
        std::fs::remove_file(&file).unwrap();
        assert_eq!(super::read_settings(&root).unwrap()["dataDir"], "music");
        std::fs::create_dir(&file).unwrap();
        assert!(super::read_settings(&root).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn stable_wins_and_preview_is_retained() {
        let root = std::env::temp_dir().join(format!("mora-profile-test-{}", std::process::id()));
        std::fs::create_dir_all(root.join("MORA-Native-Preview/data")).unwrap();
        std::fs::write(root.join("MORA-Native-Preview/data/automix.sqlite"), []).unwrap();
        assert_eq!(super::choose(&root).unwrap(), root.join("MORA-Native-Preview"));
        std::fs::create_dir_all(root.join("MORA/data")).unwrap();
        std::fs::write(root.join("MORA/data/automix.sqlite"), []).unwrap();
        assert_eq!(super::choose(&root).unwrap(), root.join("MORA"));
        assert!(root.join("MORA-Native-Preview/data/automix.sqlite").exists());
        std::fs::remove_dir_all(root).unwrap();
    }
}
