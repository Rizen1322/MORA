use super::*;
use std::path::Path;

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
