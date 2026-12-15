use super::{Auth, Config, Credentials, Engine, RecognitionInput, ScoreInput, SettingsData};
use super::{Snapshot, SystemVault, TestResult, Vault};
use keyring::{Entry, Error, credential::CredentialApi};
use std::{
    any::Any,
    collections::HashMap,
    io,
    path::{Path, PathBuf},
    sync::{Arc, Barrier, Condvar, Mutex},
    thread,
    time::Duration,
};

#[cfg(all(test, windows))]
mod windows;

const PRODUCTION: &str = "dev.mizu.voice-live-comment";
const DEVELOPMENT: &str = "dev.mizu.voice-live-comment.dev";
const OTHER_APP: &str = "dev.mizu.other-app";

fn legacy_account(windows: bool) -> &'static str {
    if windows {
        "api-credentials"
    } else {
        "legacy-api-credentials"
    }
}

#[derive(Clone, Copy)]
enum Provider {
    Gemini,
    TypeSafe,
}

impl Provider {
    fn from_field(field: &str) -> Self {
        match field {
            "provider-a" => Self::Gemini,
            "provider-b" => Self::TypeSafe,
            _ => panic!("unknown credential contract field: {field}"),
        }
    }

    fn saved_key(self, credentials: &Credentials) -> &str {
        match self {
            Self::Gemini => &credentials.gemini.key,
            Self::TypeSafe => &credentials.score.key,
        }
    }

    fn save(
        self,
        data: &mut SettingsData,
        path: &Path,
        vault: &impl Vault,
        value: Option<&str>,
    ) -> Result<Snapshot, String> {
        let key = Some(value.unwrap_or_default().to_owned());
        match self {
            Self::Gemini => data.save_recognition(
                path,
                vault,
                RecognitionInput {
                    values: data.preferences()?.recognition.clone(),
                    gemini_key: key,
                    grok_key: None,
                },
                true,
            ),
            Self::TypeSafe => {
                if data.preferences()?.score.engine != Engine::TypeSafe {
                    data.select_score_engine(path, vault, Engine::TypeSafe)?;
                }
                data.save_score(path, vault, typesafe_input(data, Auth::Bearer, key)?)
            }
        }
    }
}

fn typesafe_input(
    data: &SettingsData,
    auth: Auth,
    api_key: Option<String>,
) -> Result<ScoreInput, String> {
    let score = &data.preferences()?.score;
    Ok(ScoreInput {
        engine: Engine::TypeSafe,
        endpoint: score.endpoint.clone(),
        model: score.model.clone(),
        criteria: score.criteria.clone(),
        auth,
        api_key,
    })
}

type ItemId = (String, String);

#[derive(Default)]
struct FakeKeychain {
    items: HashMap<ItemId, Vec<u8>>,
    windows: bool,
    unavailable: bool,
    legacy_accesses: usize,
    read_race: Option<Arc<ReadRace>>,
    #[cfg(test)]
    fail_set: Vec<&'static str>,
}

#[derive(Default)]
struct ReadRace {
    snapshots: Mutex<usize>,
    ready: Condvar,
}

impl ReadRace {
    fn rendezvous(&self) {
        let mut snapshots = self.snapshots.lock().unwrap();
        *snapshots += 1;
        self.ready.notify_all();
        // When the settings lock works, the second writer cannot read until the first saves.
        let _wait = self
            .ready
            .wait_timeout_while(snapshots, Duration::from_millis(500), |count| *count < 2)
            .unwrap();
    }
}

struct FakeCredential {
    keychain: Arc<Mutex<FakeKeychain>>,
    id: ItemId,
}

impl FakeCredential {
    fn access<T>(
        &self,
        operation: impl FnOnce(&mut FakeKeychain) -> keyring::Result<T>,
    ) -> keyring::Result<T> {
        let mut keychain = self.keychain.lock().unwrap();
        if self.id.1 == legacy_account(keychain.windows) {
            keychain.legacy_accesses += 1;
        } else if keychain.unavailable {
            return Err(Error::NoStorageAccess(Box::new(io::Error::other(
                "fake Keychain is unavailable",
            ))));
        }
        operation(&mut keychain)
    }
}

impl CredentialApi for FakeCredential {
    fn get_secret(&self) -> keyring::Result<Vec<u8>> {
        let (secret, race) = self.access(|keychain| {
            Ok((
                keychain.items.get(&self.id).cloned(),
                keychain.read_race.clone(),
            ))
        })?;
        if let Some(race) = race {
            race.rendezvous();
        }
        secret.ok_or(Error::NoEntry)
    }

    fn set_secret(&self, secret: &[u8]) -> keyring::Result<()> {
        self.access(|keychain| {
            #[cfg(test)]
            if keychain.fail_set.contains(&self.id.1.as_str()) {
                return Err(Error::NoStorageAccess(Box::new(io::Error::other(
                    "test write failure",
                ))));
            }
            if keychain.windows && secret.len() > 2560 {
                return Err(Error::TooLong("secret".into(), 2560));
            }
            keychain.items.insert(self.id.clone(), secret.to_vec());
            Ok(())
        })
    }

    fn delete_credential(&self) -> keyring::Result<()> {
        self.access(|keychain| keychain.items.remove(&self.id).ok_or(Error::NoEntry))?;
        Ok(())
    }

    fn as_any(&self) -> &dyn Any {
        self
    }
}

fn entry_factory(
    keychain: &Arc<Mutex<FakeKeychain>>,
) -> impl Fn(&str, &str) -> keyring::Result<Entry> {
    |service: &str, account: &str| {
        Ok(Entry::new_with_credential(Box::new(FakeCredential {
            keychain: Arc::clone(keychain),
            id: (service.to_owned(), account.to_owned()),
        })))
    }
}

pub struct CredentialHarness {
    directory: tempfile::TempDir,
    windows: bool,
    service: &'static str,
    keychain: Arc<Mutex<FakeKeychain>>,
    data: SettingsData,
}

impl CredentialHarness {
    pub fn new(windows: bool) -> Self {
        let mut harness = Self::empty(windows);
        harness.restart();
        harness
    }

    pub fn new_with_legacy_only(windows: bool, field: &str, value: &str) -> Self {
        let mut harness = Self::empty(windows);
        harness.seed_legacy(field, value);
        harness.restart();
        harness
    }

    fn empty(windows: bool) -> Self {
        Self {
            directory: tempfile::tempdir().unwrap(),
            service: PRODUCTION,
            windows,
            keychain: Arc::new(Mutex::new(FakeKeychain {
                windows,
                ..Default::default()
            })),
            data: SettingsData::default(),
        }
    }

    fn path(&self) -> PathBuf {
        self.directory
            .path()
            .join(self.service)
            .join("preferences.json")
    }

    fn edit(
        &mut self,
        action: impl FnOnce(&mut SettingsData, &Path, &SystemVault<'_>) -> Result<Snapshot, String>,
    ) -> Result<Snapshot, String> {
        let path = self.path();
        let open = entry_factory(&self.keychain);
        let vault = SystemVault {
            service: self.service,
            windows: self.windows,
            open: &open,
        };
        self.data.update_from_storage(&path, &vault, None, action)
    }

    pub fn set(&mut self, field: &str, value: Option<&str>) -> Result<(), String> {
        self.edit(|data, path, vault| Provider::from_field(field).save(data, path, vault, value))
            .map(|_| ())
    }

    pub fn get(&self, field: &str) -> Result<Option<String>, String> {
        let credentials = self
            .data
            .credentials
            .as_ref()
            .ok_or(super::CREDENTIAL_ERROR)?;
        let key = Provider::from_field(field).saved_key(credentials);
        Ok((!key.is_empty()).then(|| key.to_owned()))
    }

    pub fn race_new_version_updates(&mut self) -> Result<(), String> {
        let path = self.path();
        let service = self.service;
        let windows = self.windows;
        let keychain = &self.keychain;
        keychain.lock().unwrap().read_race = Some(Arc::new(ReadRace::default()));
        let start = Barrier::new(2);
        let outcomes = thread::scope(|threads| {
            let write = |provider: Provider, value: &str| {
                let open = entry_factory(keychain);
                let vault = SystemVault {
                    service,
                    windows,
                    open: &open,
                };
                start.wait();
                SettingsData::default().update_from_storage(
                    &path,
                    &vault,
                    None,
                    |data, path, vault| provider.save(data, path, vault, Some(value)),
                )
            };
            let gemini = threads.spawn(move || write(Provider::Gemini, "new-a"));
            let typesafe = threads.spawn(move || write(Provider::TypeSafe, "new-b"));
            (gemini.join().unwrap(), typesafe.join().unwrap())
        });
        keychain.lock().unwrap().read_race = None;
        outcomes.0?;
        outcomes.1?;
        Ok(())
    }

    pub fn select_scope(&mut self, scope: &str) {
        self.service = match scope {
            "production" => PRODUCTION,
            "development" => DEVELOPMENT,
            "other-app" => OTHER_APP,
            _ => panic!("unknown credential contract scope: {scope}"),
        };
        self.restart();
    }

    pub fn restart(&mut self) {
        let path = self.path();
        let open = entry_factory(&self.keychain);
        let vault = SystemVault {
            service: self.service,
            windows: self.windows,
            open: &open,
        };
        self.data = SettingsData::default();
        self.data.initialize(&path, &vault, None).unwrap();
    }

    pub fn item_count(&self) -> usize {
        self.keychain.lock().unwrap().items.len()
    }

    fn legacy_id(&self) -> ItemId {
        (self.service.into(), legacy_account(self.windows).into())
    }

    fn seed_legacy(&self, field: &str, value: &str) {
        let mut credentials = Credentials::default();
        match Provider::from_field(field) {
            Provider::Gemini => credentials.gemini.key = value.into(),
            Provider::TypeSafe => credentials.score.key = value.into(),
        }
        self.keychain
            .lock()
            .unwrap()
            .items
            .insert(self.legacy_id(), serde_json::to_vec(&credentials).unwrap());
    }

    pub fn legacy_only_value(&self, field: &str) -> Option<String> {
        let keychain = self.keychain.lock().unwrap();
        let credentials = serde_json::from_slice(keychain.items.get(&self.legacy_id())?).unwrap();
        Some(
            Provider::from_field(field)
                .saved_key(&credentials)
                .to_owned(),
        )
    }

    pub fn legacy_accesses(&self) -> usize {
        self.keychain.lock().unwrap().legacy_accesses
    }

    pub fn set_visible(&mut self, field: &str, visible: bool) {
        assert_eq!(field, "provider-b");
        let auth = if visible { Auth::Bearer } else { Auth::None };
        let saved = self
            .edit(|data, path, vault| {
                data.save_score(path, vault, typesafe_input(data, auth, None)?)
            })
            .unwrap();
        assert!(saved.score.auth == auth);
    }

    pub fn set_selected(&mut self, field: &str, selected: bool) {
        assert_eq!(field, "provider-b");
        let engine = if selected {
            Engine::TypeSafe
        } else {
            Engine::Openai
        };
        let saved = self
            .edit(|data, path, vault| data.select_score_engine(path, vault, engine))
            .unwrap();
        assert!(saved.score.engine == engine);
    }

    pub fn set_enabled(&mut self, field: &str, enabled: bool) {
        assert_eq!(field, "provider-b");
        let saved = self
            .edit(|data, path, vault| {
                let score = &data.preferences()?.score;
                let result = if score.auth == Auth::Bearer {
                    TestResult::Authenticated
                } else {
                    TestResult::Connected
                };
                let config = score.connection(&data.credential_values());
                let test = data.begin_test(config.clone())?;
                data.finish_test(config.service(), test, result);
                data.accept_test(path, vault, config, test)?;
                data.set_score_enabled(path, vault, true)?;
                data.set_score_enabled(path, vault, enabled)
            })
            .unwrap();
        assert_eq!(saved.score.enabled, enabled);
    }

    pub fn resolve_for_operation(&mut self, field: &str, fallback: &str) -> Result<String, String> {
        assert_eq!(field, "provider-a");
        self.seed_legacy(field, fallback);
        self.restart();
        let api_key = self.data.snapshot()?.recognition.gemini_key;
        self.data.begin_test(Config::GeminiLive {
            api_key: api_key.clone(),
        })?;
        Ok(api_key)
    }

    pub fn fallback_uses(&self) -> usize {
        self.legacy_accesses()
    }

    pub fn run_local_operation(&mut self) -> Result<(), String> {
        let saved =
            self.edit(|data, path, vault| data.save_recognition_threshold(path, vault, 120))?;
        assert_eq!(saved.recognition.values.threshold, "0.12");
        Ok(())
    }

    pub fn set_unavailable(&mut self, unavailable: bool) {
        self.keychain.lock().unwrap().unavailable = unavailable;
        self.restart();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::settings::{Credential, Verification};

    #[test]
    fn windows_keeps_each_key_with_its_verification_data() {
        let mut harness = CredentialHarness::new(true);
        harness.set("provider-a", Some("gemini-key")).unwrap();
        let key = |name: &str| Credential {
            key: name.to_owned(),
            verification: Some(Verification::Authenticated),
        };
        let saved = Credentials {
            gemini: key("gemini-key"),
            gemini_live_verification: Some(Verification::Connected),
            grok: key("grok-key"),
            openai: key("openai-key"),
            score: key("typesafe-key"),
            score_endpoint: Some("endpoint-hash".into()),
            score_verified_model: Some("example-model".into()),
            ..Default::default()
        };
        harness
            .edit(|data, path, vault| {
                data.commit(path, vault, data.preferences()?.clone(), saved.clone())
            })
            .unwrap();
        harness.restart();
        assert!(harness.data.credentials.as_ref() == Some(&saved));
        let store = harness.keychain.lock().unwrap();
        assert_eq!(store.items.len(), 4);
        for (account, name) in [
            ("api-gemini", "gemini-key"),
            ("api-grok", "grok-key"),
            ("api-openai", "openai-key"),
            ("api-typesafe", "typesafe-key"),
        ] {
            let bytes = &store.items[&(PRODUCTION.into(), account.into())];
            let value = std::str::from_utf8(bytes).unwrap();
            assert!(value.contains(name));
            assert_eq!(value.matches("-key").count(), 1);
        }
    }

    #[test]
    fn windows_restores_both_recognition_keys_on_failed_batch() {
        let mut harness = CredentialHarness::new(true);
        let save = |harness: &mut CredentialHarness, gemini: &str, grok: &str| {
            harness.edit(|data, path, vault| {
                data.save_recognition(
                    path,
                    vault,
                    RecognitionInput {
                        values: data.preferences()?.recognition.clone(),
                        gemini_key: Some(gemini.into()),
                        grok_key: Some(grok.into()),
                    },
                    true,
                )
            })
        };
        save(&mut harness, "old-gemini", "old-grok").unwrap();
        let before = harness.keychain.lock().unwrap().items.clone();
        // Under 2,560 characters, but over the limit once encoded as UTF-8.
        assert!(save(&mut harness, "new-gemini", &"あ".repeat(900)).is_err());
        assert_eq!(harness.keychain.lock().unwrap().items, before);
        harness.keychain.lock().unwrap().fail_set = vec!["api-grok"];
        assert!(save(&mut harness, "", "new-grok").is_err());
        harness.restart();
        let restored = harness.data.credentials.as_ref().unwrap();
        assert_eq!(restored.gemini.key, "old-gemini");
        assert_eq!(restored.grok.key, "old-grok");

        // A second failure during rollback must not leave a deleted key usable in memory.
        harness.keychain.lock().unwrap().fail_set.push("api-gemini");
        assert!(save(&mut harness, "", "new-grok").is_err());
        assert!(harness.get("provider-a").unwrap().is_none());
        assert_eq!(harness.data.credentials.unwrap().grok.key, "old-grok");
    }
}
