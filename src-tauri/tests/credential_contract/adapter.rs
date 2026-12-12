use super::Platform;
use std::ops::{Deref, DerefMut};
use voice_live_comment_lib::MacosHarness;

pub struct Harness(MacosHarness);

impl Harness {
    pub fn new(platform: Platform) -> Self {
        assert_eq!(platform, Platform::Macos);
        Self(MacosHarness::default())
    }

    pub fn new_with_legacy_only(platform: Platform, field: &str, value: &str) -> Self {
        assert_eq!(platform, Platform::Macos);
        Self(MacosHarness::new_with_legacy_only(field, value))
    }
}

impl Deref for Harness {
    type Target = MacosHarness;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl DerefMut for Harness {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.0
    }
}
