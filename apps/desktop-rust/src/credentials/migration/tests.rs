use super::*;
use crate::store::Store;
use aes_gcm::{Aes256Gcm, KeyInit, Nonce, aead::AeadInPlace};
use base64::{Engine, engine::general_purpose::STANDARD};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use tempfile::TempDir;

fn fixture(value: Value, sequence: u8) -> String {
    // MORA 0.5.24 provider format. Synthetic data only, no OS keyring.
    let mut body = value.to_string().into_bytes();
    let nonce = Nonce::from([sequence; 12]);
    let cipher = Aes256Gcm::new_from_slice(&[42; 32]).unwrap();
    let tag = cipher
        .encrypt_in_place_detached(&nonce, &[], &mut body)
        .unwrap();
    format!(
        "enc1:{}",
        STANDARD.encode([&nonce[..], &tag[..], &body].concat())
    )
}

fn profile() -> (TempDir, Mora) {
    let dir = tempfile::tempdir().unwrap();
    let db = Connection::open(dir.path().join("automix.sqlite")).unwrap();
    let schema = include_str!("../../../../server/src/db.ts")
        .split_once("const BASELINE = `")
        .unwrap()
        .1
        .split_once("`;")
        .unwrap()
        .0;
    db.execute_batch(schema).unwrap();
    for (i, (id, config, secret, enabled)) in [
        (
            "yandex",
            json!({}),
            json!({"token":"synthetic-yandex"}),
            true,
        ),
        (
            "subsonic",
            json!({"url":"https://demo.invalid/library","username":"u"}),
            json!({"password":"synthetic-server"}),
            true,
        ),
        (
            "lastfm",
            json!({}),
            json!({"apiKey":"test","apiSecret":"synthetic-key","sessionKey":"test-session"}),
            true,
        ),
        (
            "listenbrainz",
            json!({}),
            json!({"token":"synthetic-listen"}),
            false,
        ),
        (
            "unknown",
            json!({}),
            json!({"token":"synthetic-unsupported"}),
            true,
        ),
    ]
    .into_iter()
    .enumerate()
    {
        db.execute(
            "INSERT INTO providers (id,config,secret,enabled,updated_at) VALUES (?,?,?,?,1)",
            params![id, config.to_string(), fixture(secret, i as u8), enabled],
        )
        .unwrap();
    }
    db.execute(
        "INSERT INTO kv VALUES('discord.bot',?,1)",
        [json!({"token":"synthetic-discord-test"}).to_string()],
    )
    .unwrap();
    drop(db);
    let mut store = Store::open(Some(dir.path().to_owned())).unwrap();
    store.accounts = Default::default();
    let mut app = Mora::from_store(store, String::new(), []);
    app.migration.test_key = Some("2a".repeat(32));
    (dir, app)
}

#[test]
fn prompts_once_and_imports_only_selected_logins_without_modifying_the_source() {
    let (dir, mut app) = profile();
    let old = dir.path().join("automix.sqlite");
    let before = std::fs::read(&old).unwrap();
    assert!(app.migration.open && !app.migration.busy());
    assert!(app.store.accounts.yandex.is_none());
    assert!(app.migration.offers.len() == 4 + usize::from(cfg!(feature = "discord-voice")));
    for choice in &mut app.migration.offers {
        assert!(choice.selected == matches!(choice.provider, Provider::Yandex | Provider::Lastfm));
        choice.selected = choice.provider == Provider::Yandex;
    }
    app.postpone_transfer();
    assert!(!Migration::new(&app).open);
    app.start_transfer();
    assert!(!app.migration.busy());
    app.migration.open = true;
    app.start_transfer();
    assert!(app.migration.busy());
    app.poll_migration();
    assert!(!app.migration.busy());
    assert!(app.ya_login.saved && app.store.accounts.yandex.as_deref() == Some("synthetic-yandex"));
    assert!(app.store.accounts.subsonic.is_none());
    assert!(app.scrobbler.services.iter().all(|s| !s.configured()));
    assert!(app.store.settings().unwrap()["yandexAutoLogin"] == true);
    assert!(!app.migration.message.contains("synthetic"));
    app.store.accounts.yandex = None;
    app.ya_login.saved = false;
    let again = Migration::new(&app);
    assert!(!again.open);
    assert!(!again.offers.iter().any(|o| o.provider == Provider::Yandex));
    assert!(before == std::fs::read(&old).unwrap());
}

#[test]
fn vault_receives_only_valid_logins_and_scrobbling_or_voice_never_starts() {
    let (_dir, mut app) = profile();
    for offer in &mut app.migration.offers {
        offer.selected = true
    }
    app.start_transfer();
    app.poll_migration();
    assert!(app.migration.offers.is_empty());
    assert!(app.subsonic_login.saved && app.store.accounts.subsonic.is_some());
    assert!(
        app.scrobbler
            .services
            .iter()
            .all(|s| s.configured() && s.saved() && !s.enabled)
    );
    #[cfg(feature = "discord-voice")]
    assert!(
        app.discord_voice.saved_token && app.discord_bot.configured() && !app.discord_bot.running()
    );
    for text in [
        app.store.outbox(MARKER).unwrap().unwrap(),
        app.store.settings().unwrap().to_string(),
        app.migration.message,
    ] {
        assert!(!text.contains("synthetic"));
    }
}

#[test]
fn refuses_changed_server_unprotected_disabled_and_existing_accounts() {
    let (dir, mut app) = profile();
    let db = Connection::open(dir.path().join("automix.sqlite")).unwrap();
    db.execute(
        "UPDATE providers SET config=? WHERE id='subsonic'",
        [json!({"url":"https://changed.invalid","username":"u"}).to_string()],
    )
    .unwrap();
    db.execute_batch(
        "UPDATE providers SET enabled=0 WHERE id='yandex';
        UPDATE providers SET secret='unprotected' WHERE id='lastfm';
        UPDATE providers SET secret='opfs1:unsupported' WHERE id='listenbrainz';",
    )
    .unwrap();
    for offer in &app.migration.offers {
        if offer.provider.id() != "discord-bot" {
            assert!(app.store.read_selected_login(offer).is_err());
        }
    }
    app.store.accounts.subsonic = Some("synthetic-existing".into());
    assert!(
        Migration::new(&app)
            .offers
            .iter()
            .all(|o| o.provider.id() == "discord-bot")
    );
}

#[test]
fn unreadable_or_incomplete_data_never_reaches_vault_and_conflicts_do_not_overwrite() {
    let (_dir, app) = profile();
    let row = || {
        app.store
            .read_selected_login(&app.migration.offers[0])
            .unwrap()
    };
    let kind = Provider::Yandex;
    let mut broken = row();
    broken.value.truncate(broken.value.len() - 4);
    let mut invalid = row();
    invalid.value = fixture(json!({"unexpected":"synthetic-test"}), 7);
    for (record, key) in [
        (row(), None),
        (row(), Some("00".repeat(32))),
        (broken, app.migration.test_key.clone()),
        (invalid, app.migration.test_key.clone()),
    ] {
        let result = convert(vec![(kind, Some(record))], key.as_deref(), |_, _| {
            panic!("unvalidated write")
        });
        assert!(result[0].1.is_err());
    }
    let result = convert(
        vec![(kind, Some(row()))],
        app.migration.test_key.as_deref(),
        |_, _| Err(Failure::Existing),
    );
    assert!(matches!(result[0].1, Err(Failure::Existing)));
}

#[test]
fn accepts_own_relocated_library_but_never_an_unrelated_profile() {
    let dir = tempfile::tempdir().unwrap();
    let local = dir.path().join("Local");
    let stable = local.join("MORA");
    let preview = local.join("MORA-Native-Preview");
    let moved = dir.path().join("Audio library");
    let other = dir.path().join("Other user").join("MORA");
    for folder in [&stable, &preview, &moved, &other] {
        std::fs::create_dir_all(folder).unwrap();
    }
    assert!(vault::same_profile(&local, &stable, &stable.join("data")));
    assert!(vault::same_profile(&local, &preview, &preview.join("data")));
    assert!(!vault::same_profile(&local, &stable, &moved));
    for root in [&other, &stable] {
        std::fs::write(
            root.join("desktop.json"),
            json!({"dataDir":moved}).to_string(),
        )
        .unwrap();
    }
    assert!(vault::same_profile(&local, &stable, &moved));
    assert!(!vault::same_profile(&local, &other, &moved));
    assert!(!vault::same_profile(&local, &stable, &stable.join("data")));
    assert!(!vault::same_profile(&local, &stable, &preview.join("data")));
}
