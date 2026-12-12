//! Native Windows check, separate from the in-memory cross-platform contract.
use super::{Provider, SettingsData, SystemVault};
use keyring::{Entry, Error};
use std::{env, process::Command};
use uuid::Uuid;

const CHILD_ID: &str = "VLC_TEST_CREDENTIAL_CHILD_ID";
const LEGACY: &[u8] = br#"{"gemini":{"key":"old-dummy"}}"#;

struct TestEntries([Entry; 5]);

impl Drop for TestEntries {
    fn drop(&mut self) {
        // On failure, remove only this run's fixtures, never enumerate the store.
        for entry in &self.0 {
            let _ = entry.delete_credential();
        }
    }
}

fn assert_absent(entry: &Entry) {
    assert!(matches!(entry.get_secret(), Err(Error::NoEntry)));
}

#[test]
fn windows_credential_manager_round_trip() {
    if env::var("RUNNER_ENVIRONMENT").as_deref() != Ok("github-hosted")
        && env::var("VLC_TEST_WINDOWS_CREDENTIALS").as_deref() != Ok("1")
    {
        assert!(
            env::var_os("NATIVE_PR_TARGET").is_none(),
            "native PR check must run"
        );
        return;
    }

    let child = env::var(CHILD_ID)
        .ok()
        .map(|id| Uuid::parse_str(&id).unwrap());
    let id = child.unwrap_or_else(Uuid::new_v4);
    let service = format!("dev.mizu.voice-live-comment.test.{id}");
    let vault = SystemVault {
        service: &service,
        open: &Entry::new,
        windows: true,
    };
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("preferences.json");
    let load = || {
        let mut data = SettingsData::default();
        data.initialize(&path, &vault, None).unwrap();
        data.credentials.unwrap()
    };
    let save = |provider: Provider, key: Option<&str>| {
        SettingsData::default().update_from_storage(&path, &vault, None, |data, path, vault| {
            provider.save(data, path, vault, key)
        })
    };

    let recognition = "a".repeat(1400);
    let scoring = "b".repeat(1400);
    if child.is_some() {
        // A fresh process must recover both keys before replacing just one.
        let restored = load();
        assert!(restored.gemini.key == recognition && restored.score.key == scoring);
        save(Provider::Gemini, Some("replacement")).unwrap();
        return;
    }

    let entries = [
        "api-credentials",
        "api-gemini",
        "api-typesafe",
        "api-grok",
        "api-openai",
    ]
    .map(|account| Entry::new(&service, account).unwrap());
    for entry in &entries {
        assert_absent(entry);
    }
    let fixtures = TestEntries(entries);
    let [legacy, gemini, typesafe, grok, openai] = &fixtures.0;
    legacy.set_secret(LEGACY).unwrap();
    assert!(load() == Default::default());
    save(Provider::Gemini, Some(&recognition)).unwrap();
    save(Provider::TypeSafe, Some(&scoring)).unwrap();
    assert!(gemini.get_secret().unwrap().len() + typesafe.get_secret().unwrap().len() > 2560);
    assert_absent(grok);
    assert_absent(openai);

    let status = Command::new(env::current_exe().unwrap())
        .arg("windows_credential_manager_round_trip")
        .env(CHILD_ID, id.to_string())
        .status()
        .unwrap();
    assert!(status.success());
    let restored = load();
    assert!(restored.gemini.key == "replacement" && restored.score.key == scoring);

    // Include the serialized metadata in the byte limit, even if the format changes.
    let overhead = gemini.get_secret().unwrap().len() - restored.gemini.key.len();
    let limit = "x".repeat(2560 - overhead);
    save(Provider::Gemini, Some(&limit)).unwrap();
    assert_eq!(gemini.get_secret().unwrap().len(), 2560);
    assert!(save(Provider::Gemini, Some(&format!("{limit}x"))).is_err());
    let restored = load();
    assert!(restored.gemini.key == limit && restored.score.key == scoring);

    save(Provider::Gemini, None).unwrap();
    assert_absent(gemini);
    assert!(load().score.key == scoring);
    save(Provider::TypeSafe, None).unwrap();
    assert_absent(typesafe);
    assert!(load() == Default::default());
    assert!(legacy.get_secret().unwrap() == LEGACY);
    legacy.delete_credential().unwrap();
    assert_absent(legacy);
}
