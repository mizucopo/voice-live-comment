use super::{CREDENTIAL_ERROR, Credential, Credentials, Vault, Verification};
use keyring::Entry;
#[cfg(target_os = "linux")]
use keyring_core as keyring;
use serde::{Deserialize, Serialize, de::DeserializeOwned};

const COMBINED: &str = "api-credentials";
const GEMINI: &str = "api-gemini";
const GROK: &str = "api-grok";
const OPENAI: &str = "api-openai";
const WINDOWS_MAX_BYTES: usize = 2560;

type OpenCredential<'a> = dyn Fn(&str, &str) -> keyring::Result<Entry> + 'a;

pub(super) struct SystemVault<'a> {
    pub service: &'a str,
    pub open: &'a OpenCredential<'a>,
    pub windows: bool,
}

// Keep a key and all verification data bound to it in the same Windows item.
#[derive(Default, Deserialize, Serialize)]
struct GeminiItem {
    credential: Credential,
    live_verification: Option<Verification>,
}

fn encode(data: &impl Serialize) -> Result<Vec<u8>, String> {
    serde_json::to_vec(data).map_err(|_| CREDENTIAL_ERROR.to_owned())
}

fn store(entry: &Entry, secret: Option<&[u8]>) -> Result<(), String> {
    let result = match secret {
        Some(bytes) => entry.set_secret(bytes),
        None => match entry.delete_credential() {
            Err(keyring::Error::NoEntry) => Ok(()),
            result => result,
        },
    };
    result.map_err(|_| CREDENTIAL_ERROR.to_owned())
}

struct Change {
    entry: Entry,
    before: Option<Vec<u8>>,
    after: Option<Vec<u8>>,
}

#[cfg(target_os = "linux")]
fn secret_service_entry(service: &str, account: &str) -> keyring::Result<Entry> {
    use keyring::api::CredentialStoreApi;
    use std::collections::HashMap;
    use zbus_secret_service_keyring_store::Store;

    // Match keyring 3 items exactly. Omitting the target would also select
    // unrelated targets and older items without a target.
    let modifiers = HashMap::from([("target", "default"), ("secret-content-type", "text/plain")]);
    Store::new()?.build(service, account, Some(&modifiers))
}

impl<'a> SystemVault<'a> {
    pub(super) fn new(service: &'a str) -> Self {
        Self {
            service,
            #[cfg(target_os = "linux")]
            open: &secret_service_entry,
            #[cfg(not(target_os = "linux"))]
            open: &Entry::new,
            windows: cfg!(windows),
        }
    }

    fn entry(&self, account: &str) -> Result<Entry, String> {
        (self.open)(self.service, account).map_err(|_| CREDENTIAL_ERROR.to_owned())
    }

    fn load<T: DeserializeOwned + Default>(&self, account: &str) -> Result<T, String> {
        match self.entry(account)?.get_secret() {
            Ok(value) => serde_json::from_slice(&value).map_err(|_| CREDENTIAL_ERROR.into()),
            Err(keyring::Error::NoEntry) => Ok(T::default()),
            Err(_) => Err(CREDENTIAL_ERROR.into()),
        }
    }

    fn write_windows(&self, previous: &Credentials, next: &Credentials) -> Result<(), String> {
        // The caller holds the settings lock from the initial read through the entire save.
        let mut changes = Vec::new();
        for account in [GEMINI, GROK, OPENAI] {
            let before = windows_item(previous, account)?;
            let after = windows_item(next, account)?;
            if before != after {
                if after
                    .as_ref()
                    .is_some_and(|bytes| bytes.len() > WINDOWS_MAX_BYTES)
                {
                    return Err(CREDENTIAL_ERROR.into());
                }
                changes.push(Change {
                    entry: self.entry(account)?,
                    before,
                    after,
                });
            }
        }

        for (index, change) in changes.iter().enumerate() {
            if let Err(error) = store(&change.entry, change.after.as_deref()) {
                // A store outage may also affect rollback. Attempt every earlier item.
                for saved in changes[..index].iter().rev() {
                    let _ = store(&saved.entry, saved.before.as_deref());
                }
                return Err(error);
            }
        }
        Ok(())
    }
}

fn windows_item(values: &Credentials, account: &str) -> Result<Option<Vec<u8>>, String> {
    let bytes = match account {
        GEMINI if !values.gemini.key.is_empty() => encode(&GeminiItem {
            credential: values.gemini.clone(),
            live_verification: values.gemini_live_verification,
        })?,
        GROK if !values.grok.key.is_empty() => encode(&values.grok)?,
        OPENAI if !values.openai.key.is_empty() => encode(&values.openai)?,
        _ => return Ok(None),
    };
    Ok(Some(bytes))
}

impl Vault for SystemVault<'_> {
    fn read(&self) -> Result<Credentials, String> {
        if !self.windows {
            return self.load(COMBINED);
        }
        let gemini: GeminiItem = self.load(GEMINI)?;
        Ok(Credentials {
            gemini: gemini.credential,
            gemini_live_verification: gemini.live_verification,
            grok: self.load(GROK)?,
            openai: self.load(OPENAI)?,
            ..Default::default()
        })
    }

    fn write(&self, previous: &Credentials, credentials: &Credentials) -> Result<(), String> {
        if self.windows {
            return self.write_windows(previous, credentials);
        }
        let entry = self.entry(COMBINED)?;
        if *credentials == Credentials::default() {
            store(&entry, None)
        } else {
            store(&entry, Some(&encode(credentials)?))
        }
    }
}
