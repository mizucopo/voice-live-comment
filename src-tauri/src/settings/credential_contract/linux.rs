//! Run only on a private session bus with a disposable, unlocked Secret Service.
use super::{Credentials, Provider, SettingsData, SystemVault, Vault};
use crate::settings::CREDENTIAL_ERROR;
use secret_service::{EncryptionType, blocking::SecretService};
use std::collections::HashMap;
use uuid::Uuid;

#[test]
#[ignore = "requires a disposable Secret Service"]
fn linux_secret_service_round_trip() {
    assert_eq!(
        std::env::var("VLC_TEST_LINUX_CREDENTIALS").as_deref(),
        Ok("1")
    );
    // Exercise the same blocking worker context used by settings commands.
    tauri::async_runtime::block_on(crate::worker(round_trip)).unwrap();
}

fn round_trip() -> Result<(), String> {
    let service = format!("dev.mizu.voice-live-comment.test.{}", Uuid::new_v4());
    let vault = SystemVault::new(&service);
    let ss = SecretService::connect(EncryptionType::Dh).unwrap();
    let collection = ss.get_default_collection().unwrap();
    let account = HashMap::from([
        ("service", service.as_str()),
        ("username", "api-credentials"),
    ]);
    let mut current = account.clone();
    current.insert("target", "default");
    let mut other = account.clone();
    other.insert("target", "other");
    let seed = |attributes, secret: &[u8]| {
        collection
            .create_item("test fixture", attributes, secret, false, "text/plain")
            .unwrap()
    };
    let targetless = seed(account, b"targetless");
    let unrelated = seed(other, b"other");
    let empty = Credentials::default();
    assert!(vault.read()? == empty);

    // Settings must not treat an unreadable item as an empty store and overwrite it.
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("preferences.json");
    let mut data = SettingsData::default();
    let invalid = seed(current.clone(), b"invalid-json");
    data.initialize(&path, &vault, None)?;
    assert!(data.snapshot()?.credential_error);
    let save = |data: &mut SettingsData, value: Option<&str>| {
        data.update_from_storage(&path, &vault, None, |data, path, vault| {
            Provider::Gemini.save(data, path, vault, value)
        })
    };
    let result = save(&mut data, Some("replacement"));
    assert!(matches!(result, Err(error) if error == CREDENTIAL_ERROR));
    assert!(invalid.get_secret().unwrap() == b"invalid-json");
    invalid.delete().unwrap();

    // Seed the keyring 3 schema directly, independently of the new store.
    let mut previous = current.clone();
    previous.insert("application", "rust-keyring");
    let original = seed(previous, br#"{"gemini":{"key":"first"}}"#);
    data.initialize(&path, &vault, None)?;
    let recovered = data.snapshot()?;
    assert!(!recovered.credential_error);
    assert!(recovered.recognition.gemini_key == "first");
    let before = vault.read()?;
    assert!(before.gemini.key == "first");
    let mut updated = before.clone();
    updated.gemini.key = "second".into();
    vault.write(&before, &updated)?;
    assert!(vault.read()? == updated);
    assert_eq!(collection.search_items(current.clone()).unwrap().len(), 1);
    assert_eq!(original.get_secret_content_type().unwrap(), "text/plain");
    let saved: Credentials = serde_json::from_slice(&original.get_secret().unwrap()).unwrap();
    assert!(saved == updated);
    vault.write(&updated, &empty)?;
    assert!(collection.search_items(current.clone()).unwrap().is_empty());
    assert!(vault.read()? == empty);

    save(&mut data, Some(&updated.gemini.key))?;
    let created = collection.search_items(current).unwrap();
    assert_eq!(created.len(), 1);
    assert_eq!(created[0].get_secret_content_type().unwrap(), "text/plain");
    assert!(vault.read()? == updated);
    save(&mut data, None)?;
    assert!(vault.read()? == empty);
    assert!(targetless.get_secret().unwrap() == b"targetless");
    assert!(unrelated.get_secret().unwrap() == b"other");
    targetless.delete().unwrap();
    unrelated.delete().unwrap();
    Ok(())
}
