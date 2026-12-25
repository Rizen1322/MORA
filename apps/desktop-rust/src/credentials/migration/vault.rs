//! Adapter for MORA 0.5.24's own provider records (apps/server/src/providers/base.ts).
//! The original shell unlocks its existing key. This adapter cannot create or
//! replace it and never accepts a path from the UI.
use super::{Failure, Provider, Record};
use aes_gcm::{Aes256Gcm, KeyInit, Nonce, Tag, aead::AeadInPlace};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::Value;
use std::path::Path;

#[cfg(windows)]
#[allow(dead_code)]
#[rustfmt::skip]
#[path = "../../../../desktop-tauri/src-tauri/src/secrets.rs"]
mod old_shell;

pub(super) fn same_profile(base: &Path, root: &Path, data: &Path) -> bool {
    base.is_absolute()
        && data.is_absolute()
        && (base.join("MORA") == root || base.join("MORA-Native-Preview") == root)
        && crate::profile::read_settings(root)
            .is_ok_and(|settings| crate::library::data_path(root, &settings) == data)
}

#[cfg(not(test))]
pub(super) fn profile(data: &std::path::Path) -> Option<std::path::PathBuf> {
    use std::{
        env, fs,
        os::windows::fs::MetadataExt,
        path::{Component, Prefix},
    };
    if env::var_os("MORA_DATA").is_some() || env::var_os("AUTOMIX_PROFILE_DIR").is_some() {
        return None;
    }
    // Use the OS known folder, independent of the process environment.
    let base = dirs::data_local_dir()?;
    let root = crate::library::profile_dir().ok()??;
    if !matches!(data.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)))
        || !same_profile(&base, &root, data)
    {
        return None;
    }
    // No junctions, links or substituted files for this user's application key.
    for path in [
        root.clone(),
        root.join("desktop.json"),
        root.join("desktop.json.bak"),
        root.join("tauri-secret.bin"),
        root.join("secret.bin"),
        root.join("Local State"),
        data.to_owned(),
        data.join("automix.sqlite"),
    ] {
        match fs::symlink_metadata(&path) {
            Ok(meta) if meta.file_attributes() & 0x400 == 0 => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && path != root => {}
            _ => return None,
        }
    }
    Some(root)
}

#[cfg(not(test))]
pub(super) fn transfer(
    data: &std::path::Path,
    records: Vec<super::Selected>,
) -> Vec<super::Outcome> {
    let Some(root) = profile(data) else {
        return records
            .into_iter()
            .map(|(kind, _)| (kind, Err(Failure::Unavailable)))
            .collect();
    };
    let needs_key = records
        .iter()
        .any(|(kind, record)| record.is_some() && kind.id() != "discord-bot");
    let key = if needs_key {
        old_shell::read_existing_key(&root).ok().flatten()
    } else {
        None
    };
    super::convert(records, key.as_deref(), |provider, secret| {
        let entry =
            super::super::vault_entry(provider.id(), data).map_err(|_| Failure::Unavailable)?;
        match entry.get_attributes() {
            Err(keyring::Error::NoEntry) => {
                entry.set_password(secret).map_err(|_| Failure::Unavailable)
            }
            Ok(_) => Err(Failure::Existing),
            Err(_) => Err(Failure::Unavailable),
        }
    })
}

fn provider_secret(key: &str, stored: &str) -> Option<Value> {
    if key.len() != 64 || !key.is_ascii() {
        return None;
    }
    let mut bytes = [0u8; 32];
    for (i, b) in bytes.iter_mut().enumerate() {
        *b = u8::from_str_radix(&key[i * 2..i * 2 + 2], 16).ok()?;
    }
    let cipher = Aes256Gcm::new_from_slice(&bytes).ok()?;
    let mut payload = STANDARD.decode(stored.strip_prefix("enc1:")?).ok()?;
    let (header, content) = payload.split_at_mut_checked(28)?;
    let (nonce, tag) = header.split_at(12);
    cipher
        .decrypt_in_place_detached(Nonce::from_slice(nonce), &[], content, Tag::from_slice(tag))
        .ok()?;
    serde_json::from_slice(content).ok()
}

pub(super) fn convert(record: Record, key: Option<&str>) -> Result<String, Failure> {
    let raw = &record.value;
    #[cfg(feature = "discord-voice")]
    if record.provider == Provider::Discord {
        let token = raw.trim();
        return ((15..=512).contains(&token.len())
            && token
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-' | b'_')))
        .then(|| token.to_owned())
        .ok_or(Failure::Invalid);
    }
    let granted = provider_secret(key.ok_or(Failure::Unavailable)?, raw).ok_or(Failure::Invalid)?;
    let required = |value: &Value, name: &str| {
        value[name]
            .as_str()
            .filter(|s| !s.is_empty() && !s.contains('\0'))
            .map(str::to_owned)
            .ok_or(Failure::Invalid)
    };
    match record.provider {
        Provider::Yandex => {
            crate::catalog::yandex::account::manual_token(&required(&granted, "token")?)
                .ok_or(Failure::Invalid)
        }
        Provider::Subsonic => crate::catalog::subsonic::Server {
            url: required(&record.config, "url")?,
            username: required(&record.config, "username")?,
            password: required(&granted, "password")?,
        }
        .encode()
        .map_err(|_| Failure::Invalid),
        Provider::Lastfm | Provider::ListenBrainz => {
            crate::scrobble::legacy_secret(record.provider == Provider::Lastfm, &granted)
                .ok_or(Failure::Invalid)
        }
        #[cfg(feature = "discord-voice")]
        Provider::Discord => unreachable!(),
    }
}

#[cfg(windows)]
#[test]
fn synthetic_windows_profile_round_trips_through_dpapi_and_credential_manager() {
    // Use a fresh, random test profile and a non-functional dummy login only.
    let dir = tempfile::tempdir().unwrap();
    let key = old_shell::secret_key(dir.path()).unwrap();
    let unlocked = old_shell::read_existing_key(dir.path()).unwrap().unwrap();
    assert!(unlocked == key);
    let bytes: Vec<_> = (0..64)
        .step_by(2)
        .map(|i| u8::from_str_radix(&key[i..i + 2], 16).unwrap())
        .collect();
    let mut body = br#"{"token":"mora-synthetic-test"}"#.to_vec();
    let nonce = Nonce::from([1; 12]);
    let tag = Aes256Gcm::new_from_slice(&bytes)
        .unwrap()
        .encrypt_in_place_detached(&nonce, &[], &mut body)
        .unwrap();
    let record = Record {
        provider: Provider::Yandex,
        config: Value::Null,
        value: format!(
            "enc1:{}",
            STANDARD.encode([&nonce[..], &tag[..], &body].concat())
        ),
    };
    let token = convert(record, Some(&unlocked)).ok().unwrap();
    let entry = super::super::vault_entry("test-migration", dir.path()).unwrap();
    assert!(matches!(
        entry.get_attributes(),
        Err(keyring::Error::NoEntry)
    ));
    entry.set_password(&token).unwrap();
    let read = entry.get_password();
    entry.delete_credential().unwrap();
    assert!(read.unwrap() == "mora-synthetic-test");
}
