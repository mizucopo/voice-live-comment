use super::Platform;
use std::ops::{Deref, DerefMut};
use voice_live_comment_lib::CredentialHarness;

pub struct Harness(CredentialHarness);

impl Harness {
    pub fn new(platform: Platform) -> Self {
        Self(CredentialHarness::new(platform == Platform::Windows))
    }

    pub fn new_with_legacy_only(platform: Platform, field: &str, value: &str) -> Self {
        Self(CredentialHarness::new_with_legacy_only(
            platform == Platform::Windows,
            field,
            value,
        ))
    }
}

impl Deref for Harness {
    type Target = CredentialHarness;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl DerefMut for Harness {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.0
    }
}
