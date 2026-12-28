//! Run only on a private session bus with a disposable, unlocked Secret Service.
use super::{Credentials, SystemVault, Vault};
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

    // Seed the keyring 3 schema directly, independently of the new store.
    let mut previous = current.clone();
    previous.insert("application", "rust-keyring");
    let original = seed(previous, br#"{"gemini":{"key":"first"}}"#);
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

    vault.write(&empty, &updated)?;
    let created = collection.search_items(current).unwrap();
    assert_eq!(created.len(), 1);
    assert_eq!(created[0].get_secret_content_type().unwrap(), "text/plain");
    assert!(vault.read()? == updated);
    vault.write(&updated, &empty)?;
    assert!(vault.read()? == empty);
    assert!(targetless.get_secret().unwrap() == b"targetless");
    assert!(unrelated.get_secret().unwrap() == b"other");
    targetless.delete().unwrap();
    unrelated.delete().unwrap();
    Ok(())
}
