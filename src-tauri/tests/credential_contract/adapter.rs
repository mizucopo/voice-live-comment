use voice_live_comment_lib::credential_contract_test;

pub struct Harness(credential_contract_test::Harness);

impl Harness {
    pub fn new() -> Self {
        Self(credential_contract_test::Harness::new())
    }

    pub fn set(&mut self, field: &str, value: Option<&str>) -> Result<(), ()> {
        self.0.set(field, value).map_err(|_| ())
    }

    pub fn get(&self, field: &str) -> Result<Option<String>, ()> {
        self.0.get(field).map_err(|_| ())
    }

    pub fn restart(&mut self) {
        self.0.restart();
    }

    pub fn item_count(&self) -> usize {
        self.0.item_count()
    }
}
