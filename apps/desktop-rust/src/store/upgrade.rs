use super::*;
use std::path::Path;

mod desktop;
pub(super) use desktop::restore as desktop;

pub(super) const VERSION: i64 = 1;

fn has_table(db: &Connection, name: &str) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?)",
        [name],
        |r| r.get(0),
    )
}

// SQLite backup includes committed WAL pages. Never copy or change the stable database.
pub(super) fn before_schema(db: &Connection, dir: Option<&Path>) -> Result<()> {
    let version: i64 = db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    anyhow::ensure!(
        version <= VERSION,
        "Профиль создан более новой версией MORA"
    );
    let Some(dir) = dir else { return Ok(()) };
    if version == VERSION || !has_table(db, "kv")? {
        return Ok(());
    }
    let backup = dir.join(format!("native-before-v{VERSION}.sqlite"));
    if !backup.try_exists()? {
        let temp = tempfile::NamedTempFile::new_in(dir)?.into_temp_path();
        db.backup(rusqlite::DatabaseName::Main, &temp, None)?;
        temp.persist_noclobber(&backup)?;
    }
    Ok(())
}

pub(super) fn folders(mut settings: Value, legacy: Option<&Connection>) -> Result<Value> {
    // Native previews omitted this flag when saving other Yandex preferences.
    if settings["yandex"]["uncensored"].is_null()
        && (settings["yandex"].is_object() || settings["yandex"].is_null())
        && let Some(db) = legacy
        && has_table(db, "kv")?
    {
        let saved: Option<String> = db
            .query_row("SELECT value FROM kv WHERE key='settings'", [], |r| {
                r.get(0)
            })
            .optional()?;
        if let Some(old) = saved.and_then(|s| serde_json::from_str::<Value>(&s).ok())
            && let Some(value) = old["yandex"]["uncensored"].as_bool()
        {
            settings["yandex"]["uncensored"] = json!(value);
        }
    }
    if settings.get("watchFolders").is_none()
        && let Some(db) = legacy
        && has_table(db, "watch_folders")?
    {
        let mut paths =
            db.prepare("SELECT path FROM watch_folders WHERE enabled=1 ORDER BY created_at")?;
        settings["watchFolders"] = Value::Array(
            paths
                .query_map([], |r| r.get::<_, String>(0).map(Value::String))?
                .collect::<rusqlite::Result<_>>()?,
        );
    }
    Ok(settings)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_0524_merges_appearance_audio_and_sqlite_once() -> Result<()> {
        let profile = tempfile::tempdir()?;
        let data = profile.path().join("data");
        std::fs::create_dir(&data)?;
        let path = profile.path().join("desktop.json");
        let desktop = json!({
            "appearance":{"version":2,"preset":"custom","scrubberStyle":"waveform",
                "layout":{"backdropStyle":"aurora","showVinyl":false,"coverRadius":7,
                    "showRoomOverlay":false,"controlsOrder":["transport","meta"]},
                "home":{"order":["greeting","albums","featured"],"hidden":["recent"]},
                "sidebar":{"hiddenItems":["stats"]},
                "wave":{"order":["onAir","source"],"hidden":["about"]},
                "dock":{"showMixControls":false},
                "app":{"radius":18,"fontFamily":"serif","showRoomReactions":false},
                "frames":{"home":{"albums":{"span":6,"height":248,"fixedHeight":true}}},
                "customVars":{"--accent":"#ffb8bb"},
                "customCss":".player { color: #ffb8bb }","cssEnabled":false,
                "unknown":"ignored-test-value"},
            "audio":{"quality":"lossless","outputDevice":"Test Output","userVolume":0.42,
                "volume":0.13,"ignored":"ignored-test-value"},
            "closeToTray":true,"other":"ignored-test-value"
        })
        .to_string();
        std::fs::write(&path, &desktop)?;
        std::fs::write(
            profile.path().join("tauri-window.json"),
            r#"{"compactOnTop":false}"#,
        )?;
        let sqlite = data.join("automix.sqlite");
        let db = Connection::open(&sqlite)?;
        db.execute_batch("CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT NOT NULL)")?;
        db.execute(
            "INSERT INTO kv VALUES('settings',?)",
            [json!({
                "version":2,"ui":{"theme":"amoled","compactTrackRows":true,
                    "motion":"reduced","showTrackArtwork":false,"showTrackDuration":false},
                "sound":{"playback":{"speed":0.92,"semitones":-1}},
                "desktop":{"globalHotkeys":false}
            })
            .to_string()],
        )?;
        drop(db);
        let before = std::fs::read(&sqlite)?;
        let open = || Store::open(Some(data.clone()));
        let store = open()?;
        let mut settings = store.settings()?;
        assert!(!settings.to_string().contains("ignored-test-value"));
        let shell = crate::ui::Shell::new(&store, &settings);
        let player = crate::Playback::new(&settings);
        assert_eq!(json!(shell.mode), "amoled");
        assert!(shell.reduced_motion && shell.compact_rows);
        assert!(!shell.track_artwork && !shell.track_duration);
        assert!(!shell.global_hotkeys() && !shell.compact_on_top());
        assert_eq!(settings["closeToTray"], true);
        assert_eq!(player.volume, 0.42);
        assert_eq!(json!(player.sound.quality), "lossless");
        assert_eq!(player.sound.output_device, "Test Output");
        assert_eq!(player.sound.playback.speed, 0.92);
        let a = shell.appearance_settings();
        assert_eq!(a["layout"]["backdropStyle"], "aurora");
        assert_eq!(a["layout"]["showVinyl"], false);
        assert_eq!(a["layout"]["showRoomOverlay"], false);
        assert_eq!(a["layout"]["controlsOrder"][0], "transport");
        assert_eq!(a["home"]["order"][1], "albums");
        assert_eq!(a["wave"]["hidden"][0], "about");
        assert_eq!(a["dock"]["showMixControls"], false);
        assert_eq!(a["sidebar"]["hiddenItems"][0], "stats");
        assert_eq!(a["app"]["fontFamily"], "serif");
        assert_eq!(a["app"]["showRoomReactions"], false);
        assert_eq!(a["frames"]["home"]["albums"]["height"], 248);
        assert_eq!(a["customVars"]["--accent"], "#ffb8bb");
        assert_eq!(a["customCss"], ".player { color: #ffb8bb }");
        assert_eq!(a["cssEnabled"], false);
        // A first Rust build saved its stock layout before importing desktop.json.
        let stock = crate::ui::Shell::new(&store, &json!({})).appearance_settings();
        settings["appearance"] = stock.clone();
        settings["appearance"]
            .as_object_mut()
            .unwrap()
            .remove("nativeProfileVersion");
        store.save_settings(&settings)?;
        assert_eq!(
            crate::ui::Shell::new(&store, &store.settings()?).appearance_settings(),
            a
        );
        // A deliberate reset on the new build must stay reset on the next launch.
        settings["appearance"] = stock.clone();
        settings["volume"] = json!(0.11);
        store.save_settings(&settings)?;
        drop(store);
        let store = open()?;
        let saved = store.settings()?;
        assert_eq!(
            crate::ui::Shell::new(&store, &saved).appearance_settings(),
            stock
        );
        assert_eq!(saved["volume"], 0.11);
        assert_eq!(std::fs::read_to_string(path)?, desktop);
        assert_eq!(std::fs::read(sqlite)?, before);
        Ok(())
    }

    #[test]
    fn backup_includes_wal_and_is_not_replaced_on_restart() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path();
        let db = Connection::open(path.join("native.sqlite"))?;
        db.execute_batch(
            "PRAGMA journal_mode=WAL;
            CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL);
            INSERT INTO kv VALUES('settings','{\"version\":2}');",
        )?;
        let open = || Store::open(Some(path.into()));
        open()?.save_settings(&json!({"version":3}))?;
        assert_eq!(open()?.settings()?["version"], 3);
        let old = Connection::open_with_flags(
            path.join("native-before-v1.sqlite"),
            OpenFlags::SQLITE_OPEN_READ_ONLY,
        )?;
        assert_eq!(
            old.query_row("SELECT value FROM kv", [], |r| r.get::<_, String>(0))?,
            r#"{"version":2}"#
        );
        db.pragma_update(None, "user_version", VERSION + 1)?;
        assert!(open().is_err());
        assert_eq!(
            db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))?,
            VERSION + 1
        );
        Ok(())
    }

    #[test]
    fn only_enabled_legacy_folders_are_restored_and_removal_sticks() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path();
        let old = path.join("automix.sqlite");
        Connection::open(&old)?.execute_batch(
            "CREATE TABLE kv(key,value);
            CREATE TABLE watch_folders(path,enabled,created_at);
            INSERT INTO watch_folders VALUES('a',1,10),('b',0,1),('c',1,5);",
        )?;
        let before = std::fs::read(&old)?;
        let open = || Store::open(Some(path.into()));
        assert_eq!(open()?.settings()?["watchFolders"], json!(["c", "a"]));
        open()?.save_settings(&json!({"watchFolders":[]}))?;
        assert_eq!(open()?.settings()?["watchFolders"], json!([]));
        assert_eq!(std::fs::read(old)?, before);
        assert!(!path.join("native-before-v1.sqlite").exists());
        Ok(())
    }
}

#[test]
fn uncensored_migrates_once_and_respects_a_later_opt_out() -> Result<()> {
    let old = Connection::open_in_memory()?;
    old.execute_batch(
        r#"CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT);
        INSERT INTO kv VALUES('settings','{"yandex":{"uncensored":true}}');"#,
    )?;
    let mut store = Store::open(None)?;
    store.legacy = Some(old);
    store.save_settings(&json!({"yandex":{"waveFeedback":false}}))?;
    let mut app = crate::Mora::from_store(store, String::new(), []);
    assert!(app.player.uncensored);
    assert!(!app.feedback.enabled);
    app.player.uncensored = false;
    app.save_settings();
    assert_eq!(app.store.settings()?["yandex"]["uncensored"], false);
    Ok(())
}
