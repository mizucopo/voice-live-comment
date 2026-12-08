//! Test-only bridge to the real settings and OS-vault code with an in-memory keyring.
use super::{RecognitionInput, SettingsData, SystemVault};
use keyring::credential::{Credential, CredentialApi, CredentialBuilderApi};
use std::{
    any::Any,
    collections::HashMap,
    sync::{Arc, Mutex, MutexGuard},
};

type Key = (Option<String>, String, String);
type Items = Arc<Mutex<HashMap<Key, Vec<u8>>>>;
static TEST_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug)]
struct MemoryBuilder(Items);

impl CredentialBuilderApi for MemoryBuilder {
    fn build(
        &self,
        target: Option<&str>,
        service: &str,
        user: &str,
    ) -> keyring::Result<Box<Credential>> {
        Ok(Box::new(MemoryEntry {
            items: Arc::clone(&self.0),
            key: (
                target.map(str::to_owned),
                service.to_owned(),
                user.to_owned(),
            ),
        }))
    }

    fn as_any(&self) -> &dyn Any {
        self
    }
}

#[derive(Debug)]
struct MemoryEntry {
    items: Items,
    key: Key,
}

impl CredentialApi for MemoryEntry {
    fn set_secret(&self, secret: &[u8]) -> keyring::Result<()> {
        self.items
            .lock()
            .unwrap()
            .insert(self.key.clone(), secret.to_vec());
        Ok(())
    }

    fn get_secret(&self) -> keyring::Result<Vec<u8>> {
        self.items
            .lock()
            .unwrap()
            .get(&self.key)
            .cloned()
            .ok_or(keyring::Error::NoEntry)
    }

    fn delete_credential(&self) -> keyring::Result<()> {
        self.items
            .lock()
            .unwrap()
            .remove(&self.key)
            .map(|_| ())
            .ok_or(keyring::Error::NoEntry)
    }

    fn as_any(&self) -> &dyn Any {
        self
    }
}

pub struct Harness {
    _guard: MutexGuard<'static, ()>,
    items: Items,
    directory: tempfile::TempDir,
    data: SettingsData,
}

impl Default for Harness {
    fn default() -> Self {
        Self::new()
    }
}

impl Harness {
    pub fn new() -> Self {
        let guard = TEST_LOCK.lock().unwrap();
        let items = Items::default();
        keyring::set_default_credential_builder(Box::new(MemoryBuilder(Arc::clone(&items))));
        let directory = tempfile::tempdir().unwrap();
        let mut data = SettingsData::default();
        data.initialize(
            &directory.path().join("preferences.json"),
            &SystemVault("test.app"),
            None,
        )
        .unwrap();
        Self {
            _guard: guard,
            items,
            directory,
            data,
        }
    }

    pub fn set(&mut self, field: &str, value: Option<&str>) -> Result<(), String> {
        let current = self.data.credential_values();
        let (google_key, grok_key) = match field {
            "provider-a" => (value.unwrap_or_default().to_owned(), current.grok.key),
            "provider-b" => (current.google.key, value.unwrap_or_default().to_owned()),
            _ => return Err("unknown test field".into()),
        };
        let input = RecognitionInput {
            values: self.data.preferences()?.recognition.clone(),
            google_key,
            grok_key,
        };
        self.data
            .save_recognition(
                &self.directory.path().join("preferences.json"),
                &SystemVault("test.app"),
                input,
                true,
            )
            .map(|_| ())
    }

    pub fn get(&self, field: &str) -> Result<Option<String>, String> {
        let credentials = self.data.credential_values();
        let value = match field {
            "provider-a" => credentials.google.key,
            "provider-b" => credentials.grok.key,
            _ => return Err("unknown test field".into()),
        };
        Ok((!value.is_empty()).then_some(value))
    }

    pub fn restart(&mut self) {
        self.data = SettingsData::default();
        self.data
            .initialize(
                &self.directory.path().join("preferences.json"),
                &SystemVault("test.app"),
                None,
            )
            .unwrap();
    }

    pub fn item_count(&self) -> usize {
        self.items.lock().unwrap().len()
    }
}
