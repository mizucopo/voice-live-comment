use crate::{
    Desktop,
    api_test::{self, Config, Service, TestResult, Verification},
    chat_avatar::{MAX_IMAGE_BYTES, valid_saved_avatar},
    jev::{self, Engine},
    lock, worker,
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fmt::Write as _,
    fs::{self, File},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager, State, WebviewWindow, ipc::Response};
use unicode_segmentation::UnicodeSegmentation;

const DEFAULT_CRITERIA: &str = concat!(
    "荒らし・宣伝・連投、配信に無関係な発言、攻撃的な内容や個人情報を含む投稿。\n",
    "挨拶・絵文字・短い相づちだけ、または配信に関係していても内容をほとんど伝えない反応。\n",
    "配信中の場面について、何にどう感じたかが伝わる具体的な感想や観察。\n",
    "配信者が答えやすい具体的な質問、理解を助ける補足、役立つヒント。\n",
    "今の場面で特に役立つ要点や見落としの指摘、配信者や視聴者の会話を前に進める具体的な質問・情報。"
);
const STORE_ERROR: &str = "設定を読み込み・保存できませんでした。";
const CREDENTIAL_ERROR: &str =
    "OS の認証情報保管を利用できません。API キーを安全に読み込み・保存できませんでした。";
const STALE_TEST: &str = "入力内容が変わりました。もう一度疎通テストを行ってください。";
const BANNED_AVATAR_UNAVAILABLE: &str = "BAN登録時のアイコンを表示できません。";
const MAX_ENCODED_AVATAR_BYTES: usize = MAX_IMAGE_BYTES.div_ceil(3) * 4;
const MAX_BAN_COMMENT_GRAPHEMES: usize = 80;
const MAX_BAN_COMMENT_BYTES: usize = 512;

#[derive(Clone, Default, Deserialize, PartialEq, Serialize)]
#[serde(default, rename_all = "camelCase")]
struct Preferences {
    recognition: Recognition,
    #[serde(deserialize_with = "deserialize_score")]
    score: Score,
    banned_users: Vec<BannedUser>,
    #[serde(
        deserialize_with = "deserialize_banned_user_avatars",
        skip_serializing_if = "BTreeMap::is_empty"
    )]
    banned_user_avatars: BTreeMap<String, String>,
    unbanned_at: BTreeMap<String, u64>,
}

fn deserialize_banned_user_avatars<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<BTreeMap<String, String>, D::Error> {
    let Value::Object(avatars) = Value::deserialize(deserializer)? else {
        return Ok(BTreeMap::new());
    };
    Ok(avatars
        .into_iter()
        .filter_map(|(channel_id, avatar)| match avatar {
            Value::String(avatar) if avatar.len() <= MAX_ENCODED_AVATAR_BYTES => {
                Some((channel_id, avatar))
            }
            _ => None,
        })
        .collect())
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BannedUser {
    channel_id: String,
    name: String,
    #[serde(
        default,
        deserialize_with = "deserialize_ban_comment",
        skip_serializing_if = "Option::is_none"
    )]
    comment_preview: Option<String>,
}

fn ban_comment_preview(comment: &str) -> Option<String> {
    let text = comment.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.is_empty() {
        return None;
    }
    let end = text
        .grapheme_indices(true)
        .take(MAX_BAN_COMMENT_GRAPHEMES)
        .map(|(index, grapheme)| index + grapheme.len())
        .take_while(|end| *end <= MAX_BAN_COMMENT_BYTES - '…'.len_utf8())
        .last()
        .unwrap_or(0);
    if end == text.len() {
        Some(text)
    } else {
        Some(format!("{}…", text[..end].trim_end()))
    }
}

fn deserialize_ban_comment<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    Ok(Value::deserialize(deserializer)?
        .as_str()
        .and_then(ban_comment_preview))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BannedUserView {
    #[serde(flatten)]
    user: BannedUser,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    has_avatar: bool,
}

// Credentials are serialized only for the OS store and IPC, never for Preferences.
#[derive(Clone, Default, Deserialize, PartialEq, Serialize)]
#[serde(default)]
struct Credentials {
    // Preserve retired providers in the combined OS item for older installations.
    // They are opaque here and never used to authenticate or sent over IPC.
    #[serde(flatten, deserialize_with = "deserialize_legacy_credentials")]
    legacy: BTreeMap<String, Value>,
    grok: Credential,
    gemini: Credential,
    gemini_live_verification: Option<Verification>,
    openai: Credential,
}

#[derive(Clone, Default, Deserialize, PartialEq, Serialize)]
#[serde(default)]
struct Credential {
    key: String,
    verification: Option<Verification>,
}

fn deserialize_legacy_credentials<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<BTreeMap<String, Value>, D::Error> {
    let mut legacy = BTreeMap::<String, Value>::deserialize(deserializer)?;
    // Empty placeholders and connection metadata alone must not keep a vault item alive.
    if !legacy
        .values()
        .any(|item| item["key"].as_str().is_some_and(|key| !key.is_empty()))
    {
        legacy.clear();
    }
    Ok(legacy)
}

#[derive(Clone, Deserialize, PartialEq, Serialize)]
#[serde(default, rename_all = "camelCase")]
struct Recognition {
    language: String,
    threshold: String,
    word_boost: String,
    dictionary: String,
    show_recognition_log: bool,
}

impl Default for Recognition {
    fn default() -> Self {
        Self {
            language: "ja-JP".into(),
            threshold: "0.05".into(),
            word_boost: String::new(),
            dictionary: String::new(),
            show_recognition_log: false,
        }
    }
}

#[derive(Clone, Deserialize, PartialEq, Serialize)]
#[serde(default, rename_all = "camelCase")]
struct Score {
    engine: Engine,
    criteria: String,
    enabled: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pending_tests: Vec<Engine>,
}

impl Default for Score {
    fn default() -> Self {
        Self {
            engine: Engine::Gemini,
            criteria: DEFAULT_CRITERIA.into(),
            enabled: false,
            pending_tests: vec![Engine::Gemini, Engine::Openai],
        }
    }
}

// Only persisted settings may name the retired engine. A missing selection used
// that same default. Never inherit its opt-in or reuse a cached cloud test.
fn deserialize_score<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Score, D::Error> {
    let mut saved = Value::deserialize(deserializer)?;
    if let Some(fields) = saved.as_object_mut()
        && (!fields.contains_key("engine") || fields["engine"] == "typesafe")
    {
        let mut score = Score::default();
        if let Some(criteria) = fields.remove("criteria") {
            score.criteria = serde_json::from_value(criteria).map_err(serde::de::Error::custom)?;
        }
        return Ok(score);
    }
    serde_json::from_value(saved).map_err(serde::de::Error::custom)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Legacy {
    language: Option<String>,
    threshold: Option<String>,
    word_boost: Option<String>,
    dictionary: Option<String>,
    score_criteria: Option<String>,
}

impl From<Legacy> for Preferences {
    fn from(legacy: Legacy) -> Self {
        let defaults = Self::default();
        Self {
            recognition: Recognition {
                language: legacy.language.unwrap_or(defaults.recognition.language),
                threshold: legacy.threshold.unwrap_or(defaults.recognition.threshold),
                word_boost: legacy.word_boost.unwrap_or(defaults.recognition.word_boost),
                dictionary: legacy.dictionary.unwrap_or(defaults.recognition.dictionary),
                ..defaults.recognition
            },
            score: Score {
                criteria: legacy.score_criteria.unwrap_or(defaults.score.criteria),
                ..defaults.score
            },
            ..defaults
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecognitionInput {
    #[serde(flatten)]
    values: Recognition,
    gemini_key: Option<String>,
    grok_key: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScoreInput {
    engine: Engine,
    api_key: Option<String>,
    criteria: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    recognition: RecognitionView,
    score: ScoreView,
    banned_users: Vec<BannedUserView>,
    unbanned_at: BTreeMap<String, u64>,
    credential_error: bool,
    recognition_active: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RecognitionView {
    #[serde(flatten)]
    values: Recognition,
    gemini_key: String,
    grok_key: String,
    gemini_live_verification: Option<Verification>,
    grok_verification: Option<Verification>,
}

#[derive(PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct ScoreView {
    engine: Engine,
    api_key: String,
    criteria: String,
    enabled: bool,
    verification: Option<Verification>,
}

impl Score {
    fn connection(&self, credentials: &Credentials) -> Config {
        match self.engine {
            Engine::Gemini => Config::Gemini {
                api_key: credentials.gemini.key.clone(),
            },
            Engine::Openai => Config::Openai {
                api_key: credentials.openai.key.clone(),
            },
        }
    }

    fn credential<'a>(&self, credentials: &'a Credentials) -> &'a Credential {
        match self.engine {
            Engine::Gemini => &credentials.gemini,
            Engine::Openai => &credentials.openai,
        }
    }

    fn verification(&self, credentials: &Credentials) -> Option<Verification> {
        let credential = self.credential(credentials);
        credential
            .verification
            .filter(|_| !self.pending_tests.contains(&self.engine) && !credential.key.is_empty())
    }

    fn view(&self, credentials: &Credentials) -> ScoreView {
        let verification = self.verification(credentials);
        ScoreView {
            engine: self.engine,
            api_key: self.credential(credentials).key.clone(),
            criteria: self.criteria.clone(),
            enabled: self.enabled && verification.is_some(),
            verification,
        }
    }

    fn store_verification(
        &mut self,
        credentials: &mut Credentials,
        verification: Option<Verification>,
    ) {
        match self.engine {
            Engine::Gemini => credentials.gemini.verification = verification,
            Engine::Openai => credentials.openai.verification = verification,
        }
        if verification.is_some() {
            self.pending_tests.retain(|engine| *engine != self.engine);
        }
        self.enabled &= verification.is_some();
    }
}

fn scoring_service(engine: Engine) -> Service {
    match engine {
        Engine::Gemini => Service::Gemini,
        Engine::Openai => Service::Openai,
    }
}

pub fn fingerprint(value: &str) -> String {
    let digest = Sha256::digest(value.as_bytes());
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        write!(hex, "{byte:02x}").expect("writing to a String cannot fail");
    }
    hex
}

fn validate_channel_id(channel_id: &str) -> Result<(), String> {
    if channel_id.strip_prefix("UC").is_some_and(|suffix| {
        suffix.len() == 22
            && suffix
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    }) {
        Ok(())
    } else {
        Err("有効な YouTube チャンネル ID を確認できませんでした。".into())
    }
}

fn read_preferences(path: &Path) -> Result<Option<Preferences>, String> {
    match fs::read(path) {
        Ok(content) => serde_json::from_slice(&content)
            .map(Some)
            .map_err(|_| STORE_ERROR.into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(STORE_ERROR.into()),
    }
}

fn banned_user_avatar(preferences: &Preferences, channel_id: &str) -> Option<Vec<u8>> {
    if !is_banned(preferences, Some(channel_id)) {
        return None;
    }
    let image = STANDARD
        .decode(preferences.banned_user_avatars.get(channel_id)?)
        .ok()?;
    valid_saved_avatar(&image).then_some(image)
}

fn lock_preferences(path: &Path) -> Result<File, String> {
    let directory = path.parent().ok_or(STORE_ERROR)?;
    fs::create_dir_all(directory).map_err(|_| STORE_ERROR)?;
    let file = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path.with_extension("lock"))
        .map_err(|_| STORE_ERROR)?;
    file.lock().map_err(|_| STORE_ERROR)?;
    Ok(file)
}

fn staged_preferences(
    path: &Path,
    preferences: &Preferences,
) -> io::Result<tempfile::NamedTempFile> {
    let directory = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    fs::create_dir_all(directory)?;
    let mut staged = tempfile::NamedTempFile::new_in(directory)?;
    serde_json::to_writer(&mut staged, preferences)?;
    staged.flush()?;
    staged.as_file().sync_all()?;
    Ok(staged)
}

mod system_vault;
use system_vault::SystemVault;

trait Vault {
    fn read(&self) -> Result<Credentials, String>;
    fn write(&self, previous: &Credentials, credentials: &Credentials) -> Result<(), String>;
}

#[derive(Default)]
pub struct Settings {
    data: Mutex<SettingsData>,
}

impl Settings {
    pub fn recognition_active(&self) -> Result<bool, String> {
        Ok(lock(&self.data)?.recognition_active)
    }
}

#[derive(Default)]
struct SettingsData {
    preferences: Option<Preferences>,
    credentials: Option<Credentials>,
    recognition_active: bool,
    tests: [TestSlot; Service::COUNT],
    test_id: u32,
    scoring_generation: u64,
}

#[derive(Default)]
struct TestSlot {
    running: bool,
    pending: Option<PendingTest>,
    accepted: Option<(Config, Option<Verification>)>,
}

struct PendingTest {
    id: u32,
    config: Config,
    result: Option<TestResult>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestOutcome {
    result: TestResult,
    test_id: u32,
}

impl SettingsData {
    fn update_from_storage<T, V: Vault>(
        &mut self,
        path: &Path,
        vault: &V,
        legacy: Option<Legacy>,
        action: impl FnOnce(&mut Self, &Path, &V) -> Result<T, String>,
    ) -> Result<T, String> {
        let _write_lock = lock_preferences(path)?;
        let previous_score = self.score_view();
        let previous_gemini_key = self
            .credentials
            .as_ref()
            .map(|saved| saved.gemini.key.clone());
        self.preferences = None;
        self.credentials = None;
        self.initialize(path, vault, legacy)?;
        self.refresh_scoring(previous_score);
        if previous_gemini_key.as_deref()
            != self
                .credentials
                .as_ref()
                .map(|saved| saved.gemini.key.as_str())
        {
            self.discard_gemini_tests();
        }
        action(self, path, vault)
    }

    fn initialize(
        &mut self,
        path: &Path,
        vault: &impl Vault,
        legacy: Option<Legacy>,
    ) -> Result<(), String> {
        if self.preferences.is_none() {
            self.preferences = Some(match (read_preferences(path)?, legacy) {
                (Some(saved), _) => saved,
                (None, Some(legacy)) => {
                    let prefs = Preferences::from(legacy);
                    staged_preferences(path, &prefs)
                        .and_then(|staged| staged.persist(path).map_err(|err| err.error))
                        .map_err(|_| STORE_ERROR.to_owned())?;
                    prefs
                }
                (None, None) => Preferences::default(),
            });
        }
        if self.credentials.is_none() {
            self.credentials = vault.read().ok();
        }
        Ok(())
    }

    fn preferences(&self) -> Result<&Preferences, String> {
        self.preferences.as_ref().ok_or_else(|| STORE_ERROR.into())
    }

    fn credential_values(&self) -> Credentials {
        self.credentials.clone().unwrap_or_default()
    }

    fn write_credentials(
        &mut self,
        vault: &impl Vault,
        previous: &Credentials,
        next: &Credentials,
    ) -> Result<(), String> {
        vault.write(previous, next).inspect_err(|_| {
            // A failed Windows batch may also have lost access during rollback.
            let stored = vault.read().ok();
            if self.credentials != stored {
                let previous_score = self.score_view();
                self.credentials = stored;
                for slot in &mut self.tests {
                    slot.pending = None;
                    slot.accepted = None;
                }
                self.refresh_scoring(previous_score);
            }
        })
    }

    fn commit(
        &mut self,
        path: &Path,
        vault: &impl Vault,
        mut preferences: Preferences,
        mut credentials: Credentials,
    ) -> Result<Snapshot, String> {
        let previous_score = self.score_view();
        let previous_credentials = self.credential_values();
        let gemini_key_changed = previous_credentials.gemini.key != credentials.gemini.key;
        if gemini_key_changed {
            credentials.gemini.verification = None;
            credentials.gemini_live_verification = None;
            if preferences.score.engine == Engine::Gemini {
                preferences.score.enabled = false;
            }
        }
        let changed_credentials = previous_credentials != credentials;
        let staged = if &preferences != self.preferences()? {
            Some(staged_preferences(path, &preferences).map_err(|_| STORE_ERROR.to_owned())?)
        } else {
            None
        };
        if changed_credentials {
            if self.credentials.is_none() {
                return Err(CREDENTIAL_ERROR.into());
            }
            self.write_credentials(vault, &previous_credentials, &credentials)?;
        }
        if staged.is_some_and(|staged| staged.persist(path).is_err()) {
            if changed_credentials {
                self.write_credentials(vault, &credentials, &previous_credentials)?;
            }
            return Err(STORE_ERROR.into());
        }
        self.preferences = Some(preferences);
        if changed_credentials {
            self.credentials = Some(credentials);
        }
        if gemini_key_changed {
            self.discard_gemini_tests();
        }
        self.refresh_scoring(previous_score);
        self.snapshot()
    }

    fn score_view(&self) -> Option<ScoreView> {
        let score = &self.preferences.as_ref()?.score;
        Some(score.view(&self.credential_values()))
    }

    fn refresh_scoring(&mut self, previous: Option<ScoreView>) {
        let current = self.score_view();
        if current == previous {
            return;
        }
        self.scoring_generation = self.scoring_generation.wrapping_add(1);
        if let (Some(previous), Some(current)) = (previous, current)
            && previous.engine != current.engine
        {
            self.discard_test(scoring_service(previous.engine));
        }
    }

    fn snapshot(&self) -> Result<Snapshot, String> {
        let preferences = self.preferences()?;
        let credentials = self.credential_values();
        let mut score = preferences.score.view(&credentials);
        // Keep the shared key only in recognition settings in the IPC snapshot.
        if score.engine == Engine::Gemini {
            score.api_key.clear();
        }
        Ok(Snapshot {
            recognition: RecognitionView {
                values: preferences.recognition.clone(),
                gemini_key: credentials.gemini.key,
                grok_key: credentials.grok.key,
                gemini_live_verification: credentials.gemini_live_verification,
                grok_verification: credentials.grok.verification,
            },
            score,
            banned_users: preferences
                .banned_users
                .iter()
                .map(|user| BannedUserView {
                    user: user.clone(),
                    has_avatar: preferences
                        .banned_user_avatars
                        .contains_key(&user.channel_id),
                })
                .collect(),
            unbanned_at: preferences.unbanned_at.clone(),
            credential_error: self.credentials.is_none(),
            recognition_active: self.recognition_active,
        })
    }

    fn slot(&mut self, service: Service) -> &mut TestSlot {
        &mut self.tests[service.index()]
    }

    fn begin_test(&mut self, config: Config) -> Result<u32, String> {
        let service = config.service();
        if self.inactive_scoring_service(service)? {
            return Err(STALE_TEST.into());
        }
        if let Config::GeminiLive { api_key } | Config::Gemini { api_key } = &config
            && !self.has_gemini_key(api_key)
        {
            return Err(STALE_TEST.into());
        }
        if self.slot(service).running {
            return Err("この API は確認中です。".into());
        }
        self.test_id = self.test_id.wrapping_add(1);
        let id = self.test_id;
        let slot = self.slot(service);
        slot.running = true;
        slot.pending = Some(PendingTest {
            id,
            config,
            result: None,
        });
        Ok(id)
    }

    fn finish_test(&mut self, service: Service, id: u32, result: TestResult) {
        let slot = self.slot(service);
        slot.running = false;
        if let Some(pending) = &mut slot.pending
            && pending.id == id
        {
            pending.result = Some(result);
        }
    }

    fn discard_test(&mut self, service: Service) {
        let slot = self.slot(service);
        slot.pending = None;
        slot.accepted = None;
    }

    fn discard_gemini_tests(&mut self) {
        self.discard_test(Service::GeminiLive);
        self.discard_test(Service::Gemini);
    }

    fn has_gemini_key(&self, key: &str) -> bool {
        !key.is_empty()
            && self
                .credentials
                .as_ref()
                .is_some_and(|saved| saved.gemini.key == key)
    }

    fn inactive_scoring_service(&self, service: Service) -> Result<bool, String> {
        Ok(match service {
            Service::GeminiLive | Service::Grok => false,
            _ => service != scoring_service(self.preferences()?.score.engine),
        })
    }

    fn accept_test(
        &mut self,
        path: &Path,
        vault: &impl Vault,
        config: Config,
        id: u32,
    ) -> Result<Snapshot, String> {
        let service = config.service();
        if self.inactive_scoring_service(service)? {
            return Err(STALE_TEST.into());
        }
        let slot = self.slot(service);
        let Some(result) = slot
            .pending
            .as_ref()
            .filter(|pending| pending.id == id && pending.config == config)
            .and_then(|pending| pending.result)
        else {
            return Err(STALE_TEST.into());
        };
        slot.pending = None;
        let verification = result.verification();
        let mut preferences = self.preferences()?.clone();
        let mut credentials = self.credential_values();
        let score = &mut preferences.score;
        let matches_saved = match &config {
            Config::GeminiLive { api_key } => {
                if !self.has_gemini_key(api_key) {
                    return Err(STALE_TEST.into());
                }
                credentials.gemini_live_verification = verification;
                true
            }
            Config::Grok { api_key } if &credentials.grok.key == api_key => {
                credentials.grok.verification = verification;
                true
            }
            Config::Gemini { .. } | Config::Openai { .. } => {
                if score.connection(&credentials) != config {
                    return Err(STALE_TEST.into());
                }
                score.store_verification(&mut credentials, verification);
                true
            }
            _ => false,
        };
        if matches_saved {
            self.commit(path, vault, preferences, credentials)
        } else {
            self.slot(service).accepted = Some((config, verification));
            self.snapshot()
        }
    }

    fn accepted(&mut self, config: &Config) -> Option<Option<Verification>> {
        self.slot(config.service())
            .accepted
            .as_ref()
            .filter(|(accepted_config, _)| config == accepted_config)
            .map(|(_, verification)| *verification)
    }

    fn consume_accepted(&mut self, config: &Config) {
        if self.accepted(config).is_some() {
            self.slot(config.service()).accepted = None;
        }
    }

    fn save_recognition_threshold(
        &mut self,
        path: &Path,
        vault: &impl Vault,
        thousandths: u8,
    ) -> Result<Snapshot, String> {
        if thousandths > 200 {
            return Err("認識音量しきい値の範囲は 0.00〜2.00 です。".into());
        }
        let mut preferences = self.preferences()?.clone();
        preferences.recognition.threshold = if thousandths.is_multiple_of(10) {
            format!("0.{:02}", thousandths / 10)
        } else {
            format!("0.{thousandths:03}")
        };
        self.commit(path, vault, preferences, self.credential_values())
    }

    fn save_recognition(
        &mut self,
        path: &Path,
        vault: &impl Vault,
        input: RecognitionInput,
        save_keys: bool,
    ) -> Result<Snapshot, String> {
        if save_keys && self.credentials.is_none() {
            return Err(CREDENTIAL_ERROR.into());
        }
        let mut preferences = self.preferences()?.clone();
        let mut credentials = self.credential_values();
        let gemini_key = input
            .gemini_key
            .filter(|_| save_keys)
            .map(|key| key.trim().to_owned());
        let grok_key = input
            .grok_key
            .filter(|_| save_keys)
            .map(|key| key.trim().to_owned());
        let keys_changed = gemini_key
            .as_ref()
            .is_some_and(|key| *key != credentials.gemini.key)
            || grok_key
                .as_ref()
                .is_some_and(|key| *key != credentials.grok.key);
        if self.recognition_active
            && (keys_changed
                || input.values.threshold != preferences.recognition.threshold
                || input.values.language != preferences.recognition.language
                || input.values.word_boost != preferences.recognition.word_boost)
        {
            return Err("音声認識を停止してから設定を変更してください。".into());
        }
        preferences.recognition = input.values;
        if let Some(key) = gemini_key {
            credentials.gemini.key = key;
        }
        let Some(grok_key) = grok_key else {
            return self.commit(path, vault, preferences, credentials);
        };
        let grok = Config::Grok {
            api_key: grok_key.clone(),
        };
        let saved = &mut credentials.grok;
        let old_verification = saved.verification.filter(|_| saved.key == grok_key);
        saved.verification = self.accepted(&grok).unwrap_or(old_verification);
        saved.key = grok_key;
        let result = self.commit(path, vault, preferences, credentials);
        if result.is_ok() {
            self.consume_accepted(&grok);
        }
        result
    }

    fn save_score(
        &mut self,
        path: &Path,
        vault: &impl Vault,
        input: ScoreInput,
    ) -> Result<Snapshot, String> {
        let mut preferences = self.preferences()?.clone();
        let score = &mut preferences.score;
        if input.engine != score.engine {
            return Err("採点エンジンが変わりました。現在の選択を確認してください。".into());
        }
        if self.credentials.is_none() {
            return Err(CREDENTIAL_ERROR.into());
        }
        let mut credentials = self.credential_values();
        let criteria = input.criteria.trim().to_owned();
        if !jev::valid_criteria(&jev::parse_criteria(&criteria)) {
            return Err(
                "採点基準を低い順に 2〜10 行、1 行あたり 1000 文字以内で入力してください。".into(),
            );
        }

        score.criteria = criteria;
        let new_key = input
            .api_key
            .filter(|_| score.engine == Engine::Openai)
            .map(|key| key.trim().to_owned())
            .filter(|key| *key != credentials.openai.key);
        let changed = new_key.is_some();
        if let Some(key) = new_key {
            credentials.openai.key = key;
            score.store_verification(&mut credentials, None);
        }
        let snapshot = self.commit(path, vault, preferences, credentials)?;
        if changed {
            self.discard_test(Service::Openai);
        }
        Ok(snapshot)
    }

    fn select_score_engine(
        &mut self,
        path: &Path,
        vault: &impl Vault,
        engine: Engine,
    ) -> Result<Snapshot, String> {
        let mut preferences = self.preferences()?.clone();
        let credentials = self.credential_values();
        let score = &mut preferences.score;
        score.engine = engine;
        score.enabled &= score.verification(&credentials).is_some();
        self.commit(path, vault, preferences, credentials)
    }

    fn reset_score_criteria(
        &mut self,
        path: &Path,
        vault: &impl Vault,
    ) -> Result<Snapshot, String> {
        let mut preferences = self.preferences()?.clone();
        preferences.score.criteria = DEFAULT_CRITERIA.into();
        self.commit(path, vault, preferences, self.credential_values())
    }

    fn set_score_enabled(
        &mut self,
        path: &Path,
        vault: &impl Vault,
        enabled: bool,
    ) -> Result<Snapshot, String> {
        let mut preferences = self.preferences()?.clone();
        let credentials = self.credential_values();
        if enabled && preferences.score.verification(&credentials).is_none() {
            return Err("疎通テストに合格するまで、この API は有効になりません。".into());
        }
        preferences.score.enabled = enabled;
        self.commit(path, vault, preferences, credentials)
    }

    fn ban_user(
        &mut self,
        path: &Path,
        vault: &impl Vault,
        user: BannedUser,
        avatar: Option<Vec<u8>>,
    ) -> Result<Snapshot, String> {
        validate_channel_id(&user.channel_id)?;
        let mut preferences = self.preferences()?.clone();
        if is_banned(&preferences, Some(&user.channel_id)) {
            return self.snapshot();
        }
        let channel_id = user.channel_id.clone();
        preferences.banned_users.push(user);
        preferences.banned_user_avatars.remove(&channel_id);
        let credentials = self.credential_values();
        if let Some(avatar) = avatar.filter(|image| valid_saved_avatar(image)) {
            let mut with_avatar = preferences.clone();
            with_avatar
                .banned_user_avatars
                .insert(channel_id, STANDARD.encode(avatar));
            // Optional image bytes must not prevent saving the BAN itself.
            if let Ok(snapshot) = self.commit(path, vault, with_avatar, credentials.clone()) {
                return Ok(snapshot);
            }
        }
        self.commit(path, vault, preferences, credentials)
    }

    fn unban_user(
        &mut self,
        path: &Path,
        vault: &impl Vault,
        channel_id: &str,
    ) -> Result<Snapshot, String> {
        validate_channel_id(channel_id)?;
        let mut preferences = self.preferences()?.clone();
        let banned_count = preferences.banned_users.len();
        preferences
            .banned_users
            .retain(|user| user.channel_id != channel_id);
        if preferences.banned_users.len() < banned_count {
            preferences.banned_user_avatars.remove(channel_id);
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_err(|_| STORE_ERROR)?
                .as_millis()
                .try_into()
                .map_err(|_| STORE_ERROR)?;
            preferences.unbanned_at.insert(channel_id.into(), now);
        }
        self.commit(path, vault, preferences, self.credential_values())
    }
}

fn require_main(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err("このウィンドウから設定を操作できません。".into())
    }
}

fn preferences_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .map(|directory| directory.join("preferences.json"))
        .map_err(|_| STORE_ERROR.into())
}

async fn with_data<T: Send + 'static>(
    state: Arc<Settings>,
    app: AppHandle,
    legacy: Option<Legacy>,
    persists: bool,
    action: impl FnOnce(&mut SettingsData, &Path, &SystemVault<'_>) -> Result<T, String>
    + Send
    + 'static,
) -> Result<T, String> {
    let path = preferences_path(&app)?;
    worker(move || {
        let mut data = lock(&state.data)?;
        let vault = SystemVault {
            service: &app.config().identifier,
            open: &keyring::Entry::new,
            windows: cfg!(target_os = "windows"),
        };
        if persists || legacy.is_some() {
            data.update_from_storage(&path, &vault, legacy, action)
        } else {
            data.initialize(&path, &vault, None)?;
            action(&mut data, &path, &vault)
        }
    })
    .await
}

#[tauri::command]
pub async fn load_settings(
    window: WebviewWindow,
    state: State<'_, Arc<Settings>>,
    legacy: Option<Legacy>,
) -> Result<Snapshot, String> {
    require_main(&window)?;
    with_data(
        Arc::clone(&state),
        window.app_handle().clone(),
        legacy,
        false,
        |data, _, _| data.snapshot(),
    )
    .await
}

async fn update(
    window: WebviewWindow,
    state: State<'_, Arc<Settings>>,
    action: impl FnOnce(&mut SettingsData, &Path, &SystemVault<'_>) -> Result<Snapshot, String>
    + Send
    + 'static,
) -> Result<Snapshot, String> {
    require_main(&window)?;
    with_data(
        Arc::clone(&state),
        window.app_handle().clone(),
        None,
        true,
        action,
    )
    .await
}

#[tauri::command]
pub async fn save_recognition_settings(
    window: WebviewWindow,
    state: State<'_, Arc<Settings>>,
    settings: RecognitionInput,
    save_keys: bool,
) -> Result<Snapshot, String> {
    update(window, state, move |data, path, vault| {
        data.save_recognition(path, vault, settings, save_keys)
    })
    .await
}

#[tauri::command]
pub async fn save_recognition_threshold(
    window: WebviewWindow,
    state: State<'_, Arc<Settings>>,
    thousandths: u8,
) -> Result<(), String> {
    update(window, state, move |data, path, vault| {
        data.save_recognition_threshold(path, vault, thousandths)
    })
    .await
    .map(|_| ())
}

#[tauri::command]
pub async fn save_score_settings(
    window: WebviewWindow,
    state: State<'_, Arc<Settings>>,
    settings: ScoreInput,
) -> Result<Snapshot, String> {
    update(window, state, move |data, path, vault| {
        data.save_score(path, vault, settings)
    })
    .await
}

#[tauri::command]
pub async fn select_score_engine(
    window: WebviewWindow,
    state: State<'_, Arc<Settings>>,
    engine: Engine,
) -> Result<Snapshot, String> {
    update(window, state, move |data, path, vault| {
        data.select_score_engine(path, vault, engine)
    })
    .await
}

#[tauri::command]
pub async fn reset_score_criteria(
    window: WebviewWindow,
    state: State<'_, Arc<Settings>>,
) -> Result<Snapshot, String> {
    update(window, state, |data, path, vault| {
        data.reset_score_criteria(path, vault)
    })
    .await
}

#[tauri::command]
pub async fn set_score_enabled(
    window: WebviewWindow,
    state: State<'_, Arc<Settings>>,
    enabled: bool,
) -> Result<Snapshot, String> {
    update(window, state, move |data, path, vault| {
        data.set_score_enabled(path, vault, enabled)
    })
    .await
}

#[tauri::command]
pub async fn ban_user(
    window: WebviewWindow,
    state: State<'_, Arc<Settings>>,
    mut user: BannedUser,
    comment: Option<String>,
    avatar: Option<Vec<u8>>,
) -> Result<Snapshot, String> {
    update(window, state, move |data, path, vault| {
        user.comment_preview = comment.as_deref().and_then(ban_comment_preview);
        data.ban_user(path, vault, user, avatar)
    })
    .await
}

#[tauri::command]
pub async fn load_banned_user_avatar(
    window: WebviewWindow,
    state: State<'_, Arc<Settings>>,
    channel_id: String,
) -> Result<Response, String> {
    require_main(&window)?;
    validate_channel_id(&channel_id)?;
    let state = Arc::clone(&state);
    worker(move || {
        let data = lock(&state.data)?;
        banned_user_avatar(data.preferences()?, &channel_id)
            .map(Response::new)
            .ok_or_else(|| BANNED_AVATAR_UNAVAILABLE.into())
    })
    .await
}

#[tauri::command]
pub async fn unban_user(
    window: WebviewWindow,
    state: State<'_, Arc<Settings>>,
    channel_id: String,
) -> Result<Snapshot, String> {
    update(window, state, move |data, path, vault| {
        data.unban_user(path, vault, &channel_id)
    })
    .await
}

#[tauri::command]
pub async fn set_recognition_active(
    window: WebviewWindow,
    state: State<'_, Arc<Settings>>,
    desktop: State<'_, Arc<Desktop>>,
    active: bool,
) -> Result<Snapshot, String> {
    require_main(&window)?;
    let activity = active
        .then(|| desktop.update_gate.begin_work())
        .transpose()?;
    with_data(
        Arc::clone(&state),
        window.app_handle().clone(),
        None,
        false,
        move |data, _, _| {
            let _activity = activity;
            data.recognition_active = active;
            data.snapshot()
        },
    )
    .await
}

#[tauri::command]
pub async fn test_api(
    window: WebviewWindow,
    state: State<'_, Arc<Settings>>,
    config: Config,
) -> Result<TestOutcome, String> {
    require_main(&window)?;
    let config = config.normalized();
    let id = {
        let mut data = lock(&state.data)?;
        data.begin_test(config.clone())?
    };
    let result = api_test::check(&config).await;
    lock(&state.data)?.finish_test(config.service(), id, result);
    Ok(TestOutcome {
        result,
        test_id: id,
    })
}

#[tauri::command]
pub async fn accept_api_test(
    window: WebviewWindow,
    state: State<'_, Arc<Settings>>,
    config: Config,
    test_id: u32,
) -> Result<Snapshot, String> {
    update(window, state, move |data, path, vault| {
        data.accept_test(path, vault, config.normalized(), test_id)
    })
    .await
}

#[tauri::command]
pub async fn discard_api_test(
    window: WebviewWindow,
    state: State<'_, Arc<Settings>>,
    service: Service,
) -> Result<(), String> {
    require_main(&window)?;
    let state = Arc::clone(&state);
    worker(move || {
        lock(&state.data)?.discard_test(service);
        Ok(())
    })
    .await
}

pub struct ScoringConfig {
    pub criteria: Vec<String>,
    pub api_key: String,
    pub generation: u64,
}

fn is_banned(preferences: &Preferences, author_channel_id: Option<&str>) -> bool {
    author_channel_id.is_some_and(|channel_id| {
        preferences
            .banned_users
            .iter()
            .any(|user| user.channel_id == channel_id)
    })
}

impl Settings {
    pub fn scoring_config(
        &self,
        engine: Engine,
        author_channel_id: Option<&str>,
    ) -> Result<Option<ScoringConfig>, jev::ScoreError> {
        let data = lock(&self.data).map_err(|_| jev::ScoreError::Settings)?;
        let preferences = data.preferences().map_err(|_| jev::ScoreError::Settings)?;
        let score = &preferences.score;
        if score.engine != engine || is_banned(preferences, author_channel_id) {
            return Ok(None);
        }
        let credentials = data.credential_values();
        if !score.enabled || score.verification(&credentials).is_none() {
            return Err(jev::ScoreError::Settings);
        }
        Ok(Some(ScoringConfig {
            criteria: jev::parse_criteria(&score.criteria),
            api_key: score.credential(&credentials).key.clone(),
            generation: data.scoring_generation,
        }))
    }

    pub fn scoring_is_current(
        &self,
        generation: u64,
        author_channel_id: Option<&str>,
    ) -> Result<bool, jev::ScoreError> {
        let data = lock(&self.data).map_err(|_| jev::ScoreError::Settings)?;
        let preferences = data.preferences().map_err(|_| jev::ScoreError::Settings)?;
        Ok(data.scoring_generation == generation && !is_banned(preferences, author_channel_id))
    }
}

#[cfg(feature = "credential-contract-test")]
pub(super) mod credential_contract;

#[cfg(test)]
mod tests {
    use super::*;

    const DEMO_CHANNEL_ID: &str = "UC0123456789abcdefghij_-";

    #[derive(Default)]
    struct MemoryVault {
        credentials: std::cell::RefCell<Credentials>,
        unavailable: bool,
    }

    impl Vault for MemoryVault {
        fn read(&self) -> Result<Credentials, String> {
            if self.unavailable {
                return Err(CREDENTIAL_ERROR.into());
            }
            Ok(self.credentials.borrow().clone())
        }

        fn write(&self, _previous: &Credentials, credentials: &Credentials) -> Result<(), String> {
            if self.unavailable {
                return Err(CREDENTIAL_ERROR.into());
            }
            self.credentials.replace(credentials.clone());
            Ok(())
        }
    }

    struct Fixture {
        _directory: tempfile::TempDir,
        path: PathBuf,
        vault: MemoryVault,
        data: SettingsData,
    }

    impl Fixture {
        fn new() -> Self {
            let directory = tempfile::tempdir().unwrap();
            let path = directory.path().join("preferences.json");
            let vault = MemoryVault::default();
            let mut data = SettingsData::default();
            data.initialize(&path, &vault, None).unwrap();
            Self {
                _directory: directory,
                path,
                vault,
                data,
            }
        }

        fn accept(&mut self, config: Config, result: TestResult) -> Snapshot {
            let id = self.data.begin_test(config.clone()).unwrap();
            self.data.finish_test(config.service(), id, result);
            self.data
                .accept_test(&self.path, &self.vault, config, id)
                .unwrap()
        }

        fn restart(&mut self) -> Snapshot {
            self.data = SettingsData::default();
            self.data.initialize(&self.path, &self.vault, None).unwrap();
            self.data.snapshot().unwrap()
        }

        fn avatar(&self, channel_id: &str) -> Option<Vec<u8>> {
            banned_user_avatar(self.data.preferences().unwrap(), channel_id)
        }
    }

    fn recognition(gemini_key: &str, grok_key: &str) -> RecognitionInput {
        RecognitionInput {
            values: Recognition::default(),
            gemini_key: Some(gemini_key.into()),
            grok_key: Some(grok_key.into()),
        }
    }

    fn openai_score(api_key: &str) -> ScoreInput {
        ScoreInput {
            engine: Engine::Openai,
            criteria: "custom low\ncustom high".into(),
            api_key: Some(api_key.into()),
        }
    }

    #[test]
    fn bans_keep_the_original_name_and_comment_until_unban_without_credentials() {
        let mut fixture = Fixture::new();
        fixture.vault.unavailable = true;
        fs::write(&fixture.path, r#"{"recognition":{"language":"en-US"}}"#).unwrap();
        let before = fixture.restart();
        assert!(before.credential_error);
        assert!(before.banned_users.is_empty());
        assert!(before.unbanned_at.is_empty());

        let user = BannedUser {
            channel_id: DEMO_CHANNEL_ID.into(),
            name: "デモ太郎".into(),
            comment_preview: ban_comment_preview("操作した行\r\n👩🏽‍💻"),
        };
        let banned = fixture
            .data
            .update_from_storage(&fixture.path, &fixture.vault, None, |data, path, vault| {
                data.ban_user(path, vault, user.clone(), None)
            })
            .unwrap();
        assert_eq!(banned.banned_users.len(), 1);
        assert_eq!(banned.banned_users[0].user, user);
        assert_eq!(
            banned.banned_users[0].user.comment_preview.as_deref(),
            Some("操作した行 👩🏽‍💻")
        );
        assert_eq!(banned.recognition.values.language, "en-US");

        let mut other = SettingsData::default();
        let duplicate = other
            .update_from_storage(&fixture.path, &fixture.vault, None, |data, path, vault| {
                data.ban_user(
                    path,
                    vault,
                    BannedUser {
                        channel_id: DEMO_CHANNEL_ID.into(),
                        name: "名前変更後".into(),
                        comment_preview: ban_comment_preview("同じ投稿者の別のコメント"),
                    },
                    None,
                )
            })
            .unwrap();
        assert_eq!(duplicate.banned_users.len(), 1);
        assert_eq!(duplicate.banned_users[0].user, user);
        assert_eq!(fixture.restart().banned_users[0].user, user);

        let unbanned = fixture
            .data
            .update_from_storage(&fixture.path, &fixture.vault, None, |data, path, vault| {
                data.unban_user(path, vault, DEMO_CHANNEL_ID)
            })
            .unwrap();
        assert!(unbanned.banned_users.is_empty());
        assert!(unbanned.unbanned_at[DEMO_CHANNEL_ID] > 0);
        let restarted = fixture.restart();
        assert!(restarted.banned_users.is_empty());
        assert_eq!(restarted.unbanned_at, unbanned.unbanned_at);
        assert!(
            !fs::read_to_string(&fixture.path)
                .unwrap()
                .contains("commentPreview")
        );
    }

    #[test]
    fn ban_comment_preview_is_bounded_without_splitting_emoji() {
        let emoji = "👩🏽‍💻";
        let comment = format!("{}{emoji}続き", "あ".repeat(MAX_BAN_COMMENT_GRAPHEMES - 1));
        let expected = format!("{}{emoji}…", "あ".repeat(MAX_BAN_COMMENT_GRAPHEMES - 1));
        let preview = ban_comment_preview(&comment).unwrap();
        assert_eq!(preview, expected);
        assert_eq!(ban_comment_preview(&preview), Some(preview));

        let oversized_grapheme = format!("a{}", "\u{0301}".repeat(MAX_BAN_COMMENT_BYTES));
        assert_eq!(
            ban_comment_preview(&oversized_grapheme).as_deref(),
            Some("…")
        );
        assert!(ban_comment_preview(" \n \t ").is_none());
    }

    #[test]
    fn legacy_and_invalid_comment_previews_keep_the_channel_banned() {
        let mut fixture = Fixture::new();
        for preview in [
            None,
            Some(serde_json::json!({})),
            Some(serde_json::json!(" \n ")),
        ] {
            let mut user = serde_json::json!({ "channelId": DEMO_CHANNEL_ID, "name": "デモ太郎" });
            if let Some(preview) = preview {
                user["commentPreview"] = preview;
            }
            let prefs = serde_json::json!({ "bannedUsers": [user] });
            fs::write(&fixture.path, serde_json::to_vec(&prefs).unwrap()).unwrap();
            let snapshot = fixture.restart();
            assert_eq!(snapshot.banned_users.len(), 1);
            assert!(snapshot.banned_users[0].user.comment_preview.is_none());
            assert!(is_banned(
                fixture.data.preferences().unwrap(),
                Some(DEMO_CHANNEL_ID)
            ));
        }
    }

    fn ban_avatar(size: u32, red: u8) -> Vec<u8> {
        let mut image = Vec::new();
        let mut encoder = png::Encoder::new(&mut image, size, size);
        encoder.set_color(png::ColorType::Rgba);
        encoder
            .write_header()
            .unwrap()
            .write_image_data(&[red, 128, 255, 255].repeat((size * size) as usize))
            .unwrap();
        image
    }

    #[test]
    fn keeps_the_first_local_avatar_by_exact_channel_id_until_unban() {
        const OTHER_CHANNEL_ID: &str = "UC0123456789Abcdefghij_-";
        let mut fixture = Fixture::new();
        let first = ban_avatar(32, 0);
        let other = ban_avatar(32, 255);
        for (channel_id, avatar) in [
            (DEMO_CHANNEL_ID, &first),
            (OTHER_CHANNEL_ID, &other),
            (DEMO_CHANNEL_ID, &other),
        ] {
            fixture
                .data
                .ban_user(
                    &fixture.path,
                    &fixture.vault,
                    BannedUser {
                        channel_id: channel_id.into(),
                        name: "同じ表示名".into(),
                        comment_preview: None,
                    },
                    Some(avatar.clone()),
                )
                .unwrap();
        }
        let restarted = fixture.restart();
        assert_eq!(restarted.banned_users.len(), 2);
        assert!(restarted.banned_users.iter().all(|user| user.has_avatar));
        assert_eq!(
            serde_json::to_value(&restarted.banned_users[0]).unwrap(),
            serde_json::json!({
                "channelId": DEMO_CHANNEL_ID, "name": "同じ表示名", "hasAvatar": true,
            })
        );
        assert_eq!(fixture.avatar(DEMO_CHANNEL_ID).as_ref(), Some(&first));
        assert_eq!(fixture.avatar(OTHER_CHANNEL_ID).as_ref(), Some(&other));

        fixture
            .data
            .unban_user(&fixture.path, &fixture.vault, DEMO_CHANNEL_ID)
            .unwrap();
        let preferences = read_preferences(&fixture.path).unwrap().unwrap();
        assert!(
            !preferences
                .banned_user_avatars
                .contains_key(DEMO_CHANNEL_ID)
        );
        assert!(fixture.avatar(DEMO_CHANNEL_ID).is_none());
        assert_eq!(fixture.avatar(OTHER_CHANNEL_ID).as_ref(), Some(&other));
    }

    #[test]
    fn legacy_or_damaged_avatars_leave_the_ban_operable() {
        let mut fixture = Fixture::new();
        let png = ban_avatar(32, 168);
        for avatars in [
            None,
            Some(serde_json::json!(["invalid map"])),
            Some(serde_json::json!({ DEMO_CHANNEL_ID: [1, 2, 3] })),
            Some(serde_json::json!({ DEMO_CHANNEL_ID: "not base64" })),
            Some(serde_json::json!({ DEMO_CHANNEL_ID: STANDARD.encode(&png[..png.len() - 1]) })),
            Some(serde_json::json!({ DEMO_CHANNEL_ID: STANDARD.encode(ban_avatar(33, 168)) })),
            Some(serde_json::json!({ DEMO_CHANNEL_ID: "A".repeat(MAX_ENCODED_AVATAR_BYTES + 1) })),
        ] {
            let mut saved = serde_json::json!({
                "bannedUsers": [{ "channelId": DEMO_CHANNEL_ID, "name": "デモ太郎" }],
            });
            if let Some(avatars) = avatars {
                saved["bannedUserAvatars"] = avatars;
            }
            fs::write(&fixture.path, serde_json::to_vec(&saved).unwrap()).unwrap();
            assert_eq!(fixture.restart().banned_users.len(), 1);
            assert!(fixture.avatar(DEMO_CHANNEL_ID).is_none());
            fixture
                .data
                .ban_user(
                    &fixture.path,
                    &fixture.vault,
                    BannedUser {
                        channel_id: DEMO_CHANNEL_ID.into(),
                        name: "Alt".into(),
                        comment_preview: None,
                    },
                    Some(png.clone()),
                )
                .unwrap();
            assert!(fixture.avatar(DEMO_CHANNEL_ID).is_none());

            fixture
                .data
                .unban_user(&fixture.path, &fixture.vault, DEMO_CHANNEL_ID)
                .unwrap();
            assert!(fixture.restart().banned_users.is_empty());
        }
    }

    #[test]
    fn rejects_invalid_avatar_bytes_without_rejecting_a_new_ban() {
        let mut fixture = Fixture::new();
        let user = BannedUser {
            channel_id: DEMO_CHANNEL_ID.into(),
            name: "デモ太郎".into(),
            comment_preview: None,
        };
        let snapshot = fixture
            .data
            .ban_user(
                &fixture.path,
                &fixture.vault,
                user,
                Some(vec![0; MAX_IMAGE_BYTES + 1]),
            )
            .unwrap();
        assert_eq!(snapshot.banned_users.len(), 1);
        assert!(!snapshot.banned_users[0].has_avatar);
        assert_eq!(
            serde_json::to_value(&snapshot.banned_users[0]).unwrap(),
            serde_json::json!({ "channelId": DEMO_CHANNEL_ID, "name": "デモ太郎" })
        );
        assert_eq!(fixture.restart().banned_users.len(), 1);
        assert!(fixture.avatar(DEMO_CHANNEL_ID).is_none());
    }

    #[test]
    fn updates_the_cutoff_only_when_a_current_ban_is_removed() {
        let mut fixture = Fixture::new();
        let previous_cutoff = 1234;
        fs::write(
            &fixture.path,
            serde_json::to_vec(&serde_json::json!({
                "unbannedAt": BTreeMap::from([(DEMO_CHANNEL_ID, previous_cutoff)]),
            }))
            .unwrap(),
        )
        .unwrap();
        fixture.restart();

        let repeated = fixture
            .data
            .unban_user(&fixture.path, &fixture.vault, DEMO_CHANNEL_ID)
            .unwrap();
        assert_eq!(repeated.unbanned_at[DEMO_CHANNEL_ID], previous_cutoff);
        let rebanned = fixture
            .data
            .ban_user(
                &fixture.path,
                &fixture.vault,
                BannedUser {
                    channel_id: DEMO_CHANNEL_ID.into(),
                    name: "デモ太郎".into(),
                    comment_preview: None,
                },
                None,
            )
            .unwrap();
        assert_eq!(rebanned.unbanned_at[DEMO_CHANNEL_ID], previous_cutoff);

        let unbanned = fixture
            .data
            .unban_user(&fixture.path, &fixture.vault, DEMO_CHANNEL_ID)
            .unwrap();
        assert!(unbanned.banned_users.is_empty());
        assert!(unbanned.unbanned_at[DEMO_CHANNEL_ID] > previous_cutoff);
        assert_eq!(fixture.restart().unbanned_at, unbanned.unbanned_at);
    }

    #[test]
    fn rejects_a_handle_as_a_ban_key() {
        let mut fixture = Fixture::new();
        assert!(
            fixture
                .data
                .ban_user(
                    &fixture.path,
                    &fixture.vault,
                    BannedUser {
                        channel_id: "@demo".into(),
                        name: "デモ太郎".into(),
                        comment_preview: None,
                    },
                    None,
                )
                .is_err()
        );
        assert!(fixture.data.snapshot().unwrap().banned_users.is_empty());
    }

    #[test]
    fn scoring_uses_the_current_ban_before_loading_api_settings() {
        let mut fixture = Fixture::new();
        fixture
            .data
            .ban_user(
                &fixture.path,
                &fixture.vault,
                BannedUser {
                    channel_id: DEMO_CHANNEL_ID.into(),
                    name: "デモ太郎".into(),
                    comment_preview: None,
                },
                None,
            )
            .unwrap();
        let settings = Settings {
            data: Mutex::new(fixture.data),
        };
        assert!(matches!(
            settings.scoring_config(Engine::Gemini, Some(DEMO_CHANNEL_ID)),
            Ok(None)
        ));
        assert!(matches!(
            settings.scoring_config(Engine::Gemini, None),
            Err(jev::ScoreError::Settings)
        ));
        lock(&settings.data)
            .unwrap()
            .unban_user(&fixture.path, &fixture.vault, DEMO_CHANNEL_ID)
            .unwrap();
        assert!(matches!(
            settings.scoring_config(Engine::Gemini, Some(DEMO_CHANNEL_ID)),
            Err(jev::ScoreError::Settings)
        ));
    }

    #[test]
    fn saved_gemini_selection_stays_enabled_without_reconfiguration() {
        let mut fixture = Fixture::new();
        fs::write(
            &fixture.path,
            r#"{"score":{"engine":"gemini","model":"custom-model","criteria":"挨拶\n質問","enabled":true}}"#,
        )
        .unwrap();
        fixture.vault.credentials.replace(
            serde_json::from_value(serde_json::json!({
                "gemini": {"key": "shared-key", "verification": "authenticated"},
                "gemini_live_verification": "authenticated"
            }))
            .unwrap(),
        );

        let saved = fixture.restart();
        assert_eq!(saved.score.engine, Engine::Gemini);
        assert!(saved.score.api_key.is_empty());
        assert!(saved.score.enabled);
        assert_eq!(saved.recognition.gemini_key, "shared-key");
        assert_eq!(
            saved.recognition.gemini_live_verification,
            Some(Verification::Authenticated)
        );

        let settings = Settings {
            data: Mutex::new(fixture.data),
        };
        let active = settings
            .scoring_config(Engine::Gemini, None)
            .unwrap()
            .unwrap();
        assert_eq!(active.api_key, saved.recognition.gemini_key);
        assert_eq!(active.criteria, ["挨拶", "質問"]);
    }

    #[test]
    fn gemini_live_and_scoring_share_one_key_and_verify_independently() {
        let mut fixture = Fixture::new();
        let live = Config::GeminiLive {
            api_key: "gemini-key".into(),
        };
        let scoring = Config::Gemini {
            api_key: "gemini-key".into(),
        };
        let grok = Config::Grok {
            api_key: "grok-key".into(),
        };
        assert!(fixture.data.begin_test(live.clone()).is_err());
        fixture
            .data
            .save_recognition(
                &fixture.path,
                &fixture.vault,
                recognition("gemini-key", "grok-key"),
                true,
            )
            .unwrap();
        let checked = fixture.accept(live.clone(), TestResult::Authenticated);
        assert_eq!(
            checked.recognition.gemini_live_verification,
            Some(Verification::Authenticated)
        );
        assert_eq!(checked.score.verification, None);
        assert_eq!(checked.recognition.grok_verification, None);
        fixture.accept(grok, TestResult::Authenticated);

        let selected = fixture
            .data
            .select_score_engine(&fixture.path, &fixture.vault, Engine::Gemini)
            .unwrap();
        assert!(selected.score.api_key.is_empty());
        assert_eq!(selected.score.verification, None);
        let checked = fixture.accept(scoring.clone(), TestResult::AuthenticationFailed);
        assert_eq!(
            checked.recognition.gemini_live_verification,
            Some(Verification::Authenticated)
        );
        assert_eq!(checked.score.verification, None);
        fixture.accept(scoring.clone(), TestResult::Authenticated);
        let stored = fixture.restart();
        assert_eq!(
            stored.recognition.gemini_live_verification,
            Some(Verification::Authenticated)
        );
        assert_eq!(stored.score.verification, Some(Verification::Authenticated));
        assert_eq!(
            stored.recognition.grok_verification,
            Some(Verification::Authenticated)
        );

        let live_test = fixture.data.begin_test(live.clone()).unwrap();
        let score_test = fixture.data.begin_test(scoring.clone()).unwrap();
        let mut input = recognition("changed-key", "");
        input.grok_key = None;
        let changed = fixture
            .data
            .save_recognition(&fixture.path, &fixture.vault, input, true)
            .unwrap();
        assert_eq!(changed.recognition.gemini_live_verification, None);
        assert_eq!(changed.score.verification, None);
        assert!(changed.score.api_key.is_empty());
        assert_eq!(changed.recognition.gemini_key, "changed-key");
        assert_eq!(changed.recognition.grok_key, "grok-key");
        assert_eq!(
            changed.recognition.grok_verification,
            Some(Verification::Authenticated)
        );
        let reverted = fixture
            .data
            .save_recognition(
                &fixture.path,
                &fixture.vault,
                recognition("gemini-key", "grok-key"),
                true,
            )
            .unwrap();
        assert_eq!(reverted.recognition.gemini_live_verification, None);
        assert_eq!(reverted.score.verification, None);
        for (config, id) in [(live, live_test), (scoring, score_test)] {
            fixture
                .data
                .finish_test(config.service(), id, TestResult::Authenticated);
            assert!(
                fixture
                    .data
                    .accept_test(&fixture.path, &fixture.vault, config, id)
                    .is_err()
            );
        }
    }

    #[test]
    fn clears_the_last_key_after_upgrading_with_no_google_key() {
        let mut fixture = Fixture::new();
        fixture.vault.credentials.replace(
            serde_json::from_value(serde_json::json!({
                "google": {"key": "", "verification": null},
                "grok": {"key": "test-grok-key", "verification": null}
            }))
            .unwrap(),
        );
        assert_eq!(fixture.restart().recognition.grok_key, "test-grok-key");

        fixture
            .data
            .save_recognition(&fixture.path, &fixture.vault, recognition("", ""), true)
            .unwrap();

        assert!(*fixture.vault.credentials.borrow() == Credentials::default());
    }

    #[test]
    fn ignores_the_legacy_google_key_and_retains_existing_gemini_scoring_verification() {
        let mut fixture = Fixture::new();
        fs::write(&fixture.path, r#"{"score":{"engine":"gemini"}}"#).unwrap();
        fixture.vault.credentials.replace(
            serde_json::from_value(serde_json::json!({
                "google": {"key": "legacy-google-key", "verification": "connected"},
                "gemini": {"key": "scoring-key", "verification": "authenticated"}
            }))
            .unwrap(),
        );
        fixture.restart();
        let selected = fixture
            .data
            .select_score_engine(&fixture.path, &fixture.vault, Engine::Gemini)
            .unwrap();
        assert!(selected.score.api_key.is_empty());
        assert_eq!(selected.recognition.gemini_key, "scoring-key");
        assert_eq!(
            selected.score.verification,
            Some(Verification::Authenticated)
        );
        assert_eq!(selected.recognition.gemini_live_verification, None);
        assert!(
            !serde_json::to_string(&selected)
                .unwrap()
                .contains("legacy-google-key")
        );
        assert!(
            fixture
                .data
                .begin_test(Config::GeminiLive {
                    api_key: "legacy-google-key".into()
                })
                .is_err()
        );
        fixture
            .data
            .save_recognition(
                &fixture.path,
                &fixture.vault,
                recognition("new-gemini-key", ""),
                true,
            )
            .unwrap();
        let stored = serde_json::to_value(&*fixture.vault.credentials.borrow()).unwrap();
        assert_eq!(stored["google"]["key"], "legacy-google-key");
        assert_eq!(stored["gemini"]["key"], "new-gemini-key");
    }

    #[test]
    fn accepts_only_current_test_results_and_preserves_pending_checks_on_other_edits() {
        let mut fixture = Fixture::new();
        let test = Config::Grok {
            api_key: "test-key".into(),
        };
        let old_id = fixture.data.begin_test(test.clone()).unwrap();
        fixture.data.discard_test(Service::Grok);
        assert!(fixture.data.begin_test(test.clone()).is_err());
        fixture
            .data
            .finish_test(Service::Grok, old_id, TestResult::Authenticated);
        assert!(
            fixture
                .data
                .accept_test(&fixture.path, &fixture.vault, test.clone(), old_id)
                .is_err()
        );

        let new_id = fixture.data.begin_test(test.clone()).unwrap();
        fixture.data.recognition_active = true;
        assert!(
            fixture
                .data
                .save_recognition(
                    &fixture.path,
                    &fixture.vault,
                    recognition("", "test-key"),
                    true
                )
                .is_err()
        );
        let mut dictionary_only = recognition("", "");
        dictionary_only.values.dictionary = "誤認識→表記".into();
        fixture
            .data
            .save_recognition(&fixture.path, &fixture.vault, dictionary_only, false)
            .unwrap();
        fixture
            .data
            .finish_test(Service::Grok, new_id, TestResult::Authenticated);
        fixture
            .data
            .accept_test(&fixture.path, &fixture.vault, test, new_id)
            .unwrap();
        fixture.data.recognition_active = false;
        let saved = fixture
            .data
            .save_recognition(
                &fixture.path,
                &fixture.vault,
                recognition("", "test-key"),
                true,
            )
            .unwrap();
        assert_eq!(
            saved.recognition.grok_verification,
            Some(Verification::Authenticated)
        );
    }

    #[test]
    fn recognition_log_defaults_off_and_survives_restarts_after_live_changes() {
        let mut fixture = Fixture::new();
        let initial = fixture.data.snapshot().unwrap();
        assert!(!initial.recognition.values.show_recognition_log);
        fs::write(
            &fixture.path,
            r#"{"recognition":{"language":"en-US","threshold":"0.01"}}"#,
        )
        .unwrap();
        let mut restored = fixture.restart().recognition.values;
        assert!(!restored.show_recognition_log);

        for enabled in [true, false] {
            fixture.data.recognition_active = true;
            let mut input = recognition("", "");
            input.values = restored;
            input.values.show_recognition_log = enabled;
            let saved = fixture
                .data
                .save_recognition(&fixture.path, &fixture.vault, input, false)
                .unwrap();
            assert!(saved.recognition_active);
            let view = serde_json::to_value(saved.recognition).unwrap();
            assert_eq!(view["showRecognitionLog"], enabled);
            restored = fixture.restart().recognition.values;
            assert_eq!(restored.show_recognition_log, enabled);
            assert_eq!(restored.language, "en-US");
            assert_eq!(restored.threshold, "0.01");
        }
    }

    #[test]
    fn saves_only_the_threshold_during_recognition_and_restores_it() {
        let mut fixture = Fixture::new();
        let mut initial = recognition("gemini-key", "grok-key");
        initial.values.language = "en-US".into();
        initial.values.show_recognition_log = true;
        fixture
            .data
            .save_recognition(&fixture.path, &fixture.vault, initial, true)
            .unwrap();
        for (thousandths, expected) in [(0, "0.00"), (1, "0.001"), (200, "0.20"), (23, "0.023")] {
            fixture.data.recognition_active = true;
            let saved = fixture
                .data
                .save_recognition_threshold(&fixture.path, &fixture.vault, thousandths)
                .unwrap();
            assert!(saved.recognition_active);
            let restored = fixture.restart().recognition;
            assert_eq!(restored.values.threshold, expected);
            assert_eq!(restored.values.language, "en-US");
            assert!(restored.values.show_recognition_log);
            assert_eq!(restored.gemini_key, "gemini-key");
        }
        fixture.data.recognition_active = true;
        assert!(
            fixture
                .data
                .save_recognition_threshold(&fixture.path, &fixture.vault, 201)
                .is_err()
        );
        let mut changed = recognition("gemini-key", "grok-key");
        changed.values = fixture.data.snapshot().unwrap().recognition.values;
        changed.values.threshold = "0.024".into();
        assert!(
            fixture
                .data
                .save_recognition(&fixture.path, &fixture.vault, changed, true)
                .is_err()
        );
        assert_eq!(fixture.restart().recognition.values.threshold, "0.023");
    }

    #[test]
    fn scoring_requires_a_pass_and_rubric_reset_saves_no_other_changes() {
        let mut fixture = Fixture::new();
        fixture
            .data
            .select_score_engine(&fixture.path, &fixture.vault, Engine::Openai)
            .unwrap();
        let key = "score-test-key";
        let first = fixture
            .data
            .save_score(&fixture.path, &fixture.vault, openai_score(key))
            .unwrap();
        assert!(!first.score.enabled);
        assert!(
            fixture
                .data
                .set_score_enabled(&fixture.path, &fixture.vault, true)
                .is_err()
        );
        let result = fixture.accept(
            Config::Openai {
                api_key: key.into(),
            },
            TestResult::Authenticated,
        );
        assert!(!result.score.enabled);
        assert_eq!(result.score.verification, Some(Verification::Authenticated));
        fixture
            .data
            .set_score_enabled(&fixture.path, &fixture.vault, true)
            .unwrap();
        assert!(fixture.restart().score.enabled);
        let before_reset = fixture.data.preferences().unwrap().score.clone();
        assert!(before_reset.criteria.contains("custom"));
        fixture
            .data
            .reset_score_criteria(&fixture.path, &fixture.vault)
            .unwrap();
        let mut expected = before_reset;
        expected.criteria = DEFAULT_CRITERIA.into();
        let restarted = fixture.restart();
        assert!(fixture.data.preferences().unwrap().score == expected);
        assert_eq!(restarted.score.api_key, key);
        assert!(restarted.score.enabled);

        let failure = fixture.accept(
            Config::Openai {
                api_key: key.into(),
            },
            TestResult::AuthenticationFailed,
        );
        assert!(!failure.score.enabled);
        assert_eq!(failure.score.verification, None);
        let changed = fixture
            .data
            .save_score(&fixture.path, &fixture.vault, openai_score(""))
            .unwrap();
        assert_eq!(changed.score.verification, None);
        assert!(fixture.vault.credentials.borrow().openai.key.is_empty());
        let prefs = fs::read_to_string(&fixture.path).unwrap();
        assert!(!prefs.contains(key));
        assert!(!prefs.contains("apiKey"));
    }

    #[test]
    fn fingerprint_preserves_leading_zeroes_in_saved_connection_ids() {
        assert_eq!(
            fingerprint("https://example.test/v1\nmodel-102"),
            "0089c2938283bdc5a948f5991371f2d549ebe8501039be62115a2526b8f315ea"
        );
    }

    #[test]
    fn retired_or_implicit_engine_requires_new_test_and_explicit_opt_in() {
        for explicit in [false, true] {
            let mut fixture = Fixture::new();
            let mut score = serde_json::json!({
                "endpoint": "https://retired.invalid",
                "auth": "none",
                "model": "old",
                "anonymousVerifiedConnection": "old-verification",
                "criteria": "low\nhigh",
                "enabled": true
            });
            if explicit {
                score["engine"] = "typesafe".into();
            }
            fs::write(
                &fixture.path,
                serde_json::json!({"score":score}).to_string(),
            )
            .unwrap();
            fixture.vault.credentials.replace(
                serde_json::from_value(serde_json::json!({
                    "score": {"key":"old-key","verification":"connected"},
                    "gemini": {"key":"shared-key","verification":"authenticated"},
                    "gemini_live_verification":"authenticated",
                    "openai": {"key":"other-key","verification":"authenticated"}
                }))
                .unwrap(),
            );
            let saved = fixture.restart();
            assert_eq!(saved.score.engine, Engine::Gemini);
            assert_eq!(saved.score.criteria, "low\nhigh");
            assert!(saved.score.api_key.is_empty());
            assert_eq!(saved.score.verification, None);
            assert!(!saved.score.enabled);
            assert_eq!(
                saved.recognition.gemini_live_verification,
                Some(Verification::Authenticated)
            );
            assert!(!serde_json::to_string(&saved).unwrap().contains("old-key"));

            let settings = Settings {
                data: Mutex::new(fixture.data),
            };
            assert!(matches!(
                settings.scoring_config(Engine::Gemini, None),
                Err(jev::ScoreError::Settings)
            ));
            fixture.data = settings.data.into_inner().unwrap();
            // Switching providers and reloading must not revive a cached pass.
            for engine in [Engine::Openai, Engine::Gemini] {
                fixture
                    .data
                    .select_score_engine(&fixture.path, &fixture.vault, engine)
                    .unwrap();
                assert_eq!(fixture.restart().score.verification, None);
                assert!(
                    fixture
                        .data
                        .set_score_enabled(&fixture.path, &fixture.vault, true)
                        .is_err()
                );
            }
            let config = Config::Gemini {
                api_key: "shared-key".into(),
            };
            let failed = fixture.accept(config.clone(), TestResult::AuthenticationFailed);
            assert!(!failed.score.enabled);
            assert_eq!(fixture.restart().score.verification, None);
            let tested = fixture.accept(config, TestResult::Authenticated);
            assert!(!tested.score.enabled);
            assert_eq!(
                fixture.restart().score.verification,
                Some(Verification::Authenticated)
            );
            fixture
                .data
                .set_score_enabled(&fixture.path, &fixture.vault, true)
                .unwrap();
            assert!(fixture.restart().score.enabled);
            let other = fixture
                .data
                .select_score_engine(&fixture.path, &fixture.vault, Engine::Openai)
                .unwrap();
            assert!(!other.score.enabled);
            assert_eq!(fixture.restart().score.verification, None);
            assert!(
                fixture
                    .data
                    .set_score_enabled(&fixture.path, &fixture.vault, true)
                    .is_err()
            );
            let tested = fixture.accept(
                Config::Openai {
                    api_key: "other-key".into(),
                },
                TestResult::Authenticated,
            );
            assert!(!tested.score.enabled);
            assert_eq!(tested.score.verification, Some(Verification::Authenticated));
            fixture
                .data
                .set_score_enabled(&fixture.path, &fixture.vault, true)
                .unwrap();
            assert!(fixture.restart().score.enabled);
            let persisted = fs::read_to_string(&fixture.path).unwrap();
            for retired in [
                "typesafe",
                "endpoint",
                "auth",
                "model",
                "anonymousVerifiedConnection",
            ] {
                assert!(!persisted.contains(retired));
            }
            let vault = serde_json::to_value(&*fixture.vault.credentials.borrow()).unwrap();
            assert_eq!(vault["score"]["key"], "old-key");
        }
    }

    #[test]
    fn saved_openai_stays_enabled_and_gemini_key_can_only_change_in_recognition() {
        let mut fixture = Fixture::new();
        fs::write(
            &fixture.path,
            r#"{"score":{"engine":"openai","criteria":"low\nhigh","enabled":true}}"#,
        )
        .unwrap();
        fixture.vault.credentials.replace(
            serde_json::from_value(serde_json::json!({
                "gemini": {"key":"shared-key","verification":"authenticated"},
                "openai": {"key":"openai-key","verification":"authenticated"}
            }))
            .unwrap(),
        );
        let restored = fixture.restart();
        assert!(restored.score.enabled);
        assert_eq!(restored.score.api_key, "openai-key");
        let settings = Settings {
            data: Mutex::new(fixture.data),
        };
        let active = settings
            .scoring_config(Engine::Openai, None)
            .unwrap()
            .unwrap();
        assert_eq!(active.api_key, "openai-key");
        assert_eq!(active.criteria, ["low", "high"]);
        fixture.data = settings.data.into_inner().unwrap();

        let gemini = fixture
            .data
            .select_score_engine(&fixture.path, &fixture.vault, Engine::Gemini)
            .unwrap();
        assert!(gemini.score.enabled);
        assert_eq!(gemini.score.criteria, "low\nhigh");
        assert!(
            fixture
                .data
                .save_score(&fixture.path, &fixture.vault, openai_score("stale"))
                .is_err()
        );
        let input = ScoreInput {
            engine: Engine::Gemini,
            ..openai_score("ignored")
        };
        fixture
            .data
            .save_score(&fixture.path, &fixture.vault, input)
            .unwrap();
        let saved = fixture.restart();
        assert!(saved.score.api_key.is_empty());
        assert_eq!(saved.recognition.gemini_key, "shared-key");
        assert!(saved.score.enabled);

        let openai = fixture
            .data
            .select_score_engine(&fixture.path, &fixture.vault, Engine::Openai)
            .unwrap();
        assert_eq!(openai.score.api_key, "openai-key");
        assert_eq!(openai.score.criteria, "custom low\ncustom high");
        assert!(openai.score.enabled);
        fixture.accept(
            Config::Openai {
                api_key: "openai-key".into(),
            },
            TestResult::RateLimited,
        );
        assert_eq!(fixture.restart().score.verification, None);
        let gemini = fixture
            .data
            .select_score_engine(&fixture.path, &fixture.vault, Engine::Gemini)
            .unwrap();
        assert_eq!(gemini.score.verification, Some(Verification::Authenticated));
        assert!(!gemini.score.enabled);
        let preferences = fs::read_to_string(&fixture.path).unwrap();
        for secret in ["shared-key", "openai-key"] {
            assert!(!preferences.contains(secret));
        }
    }

    #[test]
    fn rejects_delayed_results_after_editing_the_key_or_switching_away_and_back() {
        let mut fixture = Fixture::new();
        fixture
            .data
            .select_score_engine(&fixture.path, &fixture.vault, Engine::Openai)
            .unwrap();
        let config = Config::Openai {
            api_key: "original".into(),
        };
        fixture
            .data
            .save_score(&fixture.path, &fixture.vault, openai_score("original"))
            .unwrap();
        fixture.accept(config.clone(), TestResult::Authenticated);
        fixture
            .data
            .set_score_enabled(&fixture.path, &fixture.vault, true)
            .unwrap();
        let settings = Settings {
            data: Mutex::new(fixture.data),
        };
        let before = settings
            .scoring_config(Engine::Openai, None)
            .unwrap()
            .unwrap()
            .generation;
        {
            let mut data = lock(&settings.data).unwrap();
            let id = data.begin_test(config.clone()).unwrap();
            for engine in [Engine::Gemini, Engine::Openai] {
                data.select_score_engine(&fixture.path, &fixture.vault, engine)
                    .unwrap();
            }
            data.finish_test(Service::Openai, id, TestResult::Authenticated);
            assert!(
                data.accept_test(&fixture.path, &fixture.vault, config.clone(), id)
                    .is_err()
            );
            let id = data.begin_test(config.clone()).unwrap();
            let input = openai_score("replacement");
            let changed = data
                .save_score(&fixture.path, &fixture.vault, input)
                .unwrap();
            assert!(!changed.score.enabled);
            assert_eq!(changed.score.verification, None);
            data.finish_test(Service::Openai, id, TestResult::Authenticated);
            assert!(
                data.accept_test(&fixture.path, &fixture.vault, config, id)
                    .is_err()
            );
        }
        assert!(!settings.scoring_is_current(before, None).unwrap());
        assert!(
            settings
                .scoring_config(Engine::Gemini, None)
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn migrates_only_nonsecret_preferences_and_keeps_scoring_off_without_a_vault() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("preferences.json");
        let vault = MemoryVault {
            unavailable: true,
            ..MemoryVault::default()
        };
        let legacy = serde_json::from_value(serde_json::json!({
            "language": "en-US",
            "dictionary": "保存していた辞書",
            "scoreEndpoint": "http://localhost:4215/v1/systemone",
            "scoreAuth": "none",
            "scoreCriteria": "保存した低い評価\n保存した高い評価",
            "apiKey": "should-never-be-read",
            "scoreEnabled": true,
        }))
        .unwrap();
        let mut data = SettingsData::default();
        data.initialize(&path, &vault, Some(legacy)).unwrap();
        let settings = data.snapshot().unwrap();
        assert!(settings.credential_error);
        assert!(!settings.score.enabled);
        assert_eq!(settings.recognition.values.language, "en-US");
        assert_eq!(
            settings.score.criteria,
            "保存した低い評価\n保存した高い評価"
        );
        assert!(
            data.save_recognition(&path, &vault, recognition("lost-key", ""), true)
                .is_err()
        );
        assert_eq!(settings.score.engine, Engine::Gemini);
        assert!(data.set_score_enabled(&path, &vault, true).is_err());
        let mut restarted = SettingsData::default();
        restarted.initialize(&path, &vault, None).unwrap();
        assert!(!restarted.snapshot().unwrap().score.enabled);
        let prefs = fs::read_to_string(path).unwrap();
        assert!(!prefs.contains("should-never-be-read"));
        assert!(!prefs.contains("lost-key"));
    }

    #[test]
    fn unavailable_vault_rejects_explicit_key_deletion_but_allows_detail_edits() {
        let mut fixture = Fixture::new();
        fixture
            .data
            .select_score_engine(&fixture.path, &fixture.vault, Engine::Openai)
            .unwrap();
        fixture
            .data
            .save_recognition(
                &fixture.path,
                &fixture.vault,
                recognition("saved-gemini-key", "saved-grok-key"),
                true,
            )
            .unwrap();
        fixture
            .data
            .save_score(
                &fixture.path,
                &fixture.vault,
                openai_score("saved-score-key"),
            )
            .unwrap();

        let mut details = recognition("", "");
        details.values.dictionary = "誤認識→正しい表記".into();
        let populated = fixture
            .data
            .save_recognition(&fixture.path, &fixture.vault, details, false)
            .unwrap();
        assert_eq!(populated.recognition.gemini_key, "saved-gemini-key");
        assert_eq!(populated.recognition.grok_key, "saved-grok-key");

        fixture.vault.unavailable = true;
        assert!(fixture.restart().credential_error);
        assert!(matches!(
            fixture.data.save_recognition(
                &fixture.path,
                &fixture.vault,
                recognition("", ""),
                true
            ),
            Err(error) if error == CREDENTIAL_ERROR
        ));
        assert!(matches!(
            fixture.data.save_score(
                &fixture.path,
                &fixture.vault,
                openai_score("")
            ),
            Err(error) if error == CREDENTIAL_ERROR
        ));
        let mut details = recognition("", "");
        details.values.dictionary = "二度目の修正→新しい表記".into();
        fixture
            .data
            .save_recognition(&fixture.path, &fixture.vault, details, false)
            .unwrap();
        fixture.vault.unavailable = false;
        let restored = fixture.restart();
        assert_eq!(restored.recognition.gemini_key, "saved-gemini-key");
        assert_eq!(restored.recognition.grok_key, "saved-grok-key");
        assert_eq!(restored.score.api_key, "saved-score-key");
        assert_eq!(
            restored.recognition.values.dictionary,
            "二度目の修正→新しい表記"
        );
    }

    #[test]
    fn rubric_reset_refreshes_changes_saved_by_another_instance() {
        let mut fixture = Fixture::new();
        let mut other = SettingsData::default();
        other
            .initialize(&fixture.path, &fixture.vault, None)
            .unwrap();
        fixture
            .data
            .update_from_storage(&fixture.path, &fixture.vault, None, |data, path, vault| {
                data.select_score_engine(path, vault, Engine::Openai)?;
                data.save_score(path, vault, openai_score("fresh-key"))
            })
            .unwrap();
        fixture.accept(
            Config::Openai {
                api_key: "fresh-key".into(),
            },
            TestResult::Authenticated,
        );
        fixture
            .data
            .set_score_enabled(&fixture.path, &fixture.vault, true)
            .unwrap();
        let fresh = other
            .update_from_storage(&fixture.path, &fixture.vault, None, |data, path, vault| {
                data.reset_score_criteria(path, vault)
            })
            .unwrap();
        assert_eq!(fresh.score.engine, Engine::Openai);
        assert_eq!(fresh.score.api_key, "fresh-key");
        assert_eq!(fresh.score.criteria, DEFAULT_CRITERIA);
        assert!(fresh.score.enabled);
        assert!(fixture.restart().score.enabled);
    }

    #[test]
    fn rolls_back_credential_write_when_settings_cannot_be_replaced() {
        let mut fixture = Fixture::new();
        fs::create_dir(&fixture.path).unwrap();
        let mut values = recognition("new-key", "");
        values.values.dictionary = "修正する辞書".into();
        assert!(
            fixture
                .data
                .save_recognition(&fixture.path, &fixture.vault, values, true)
                .is_err()
        );
        assert!(
            fixture
                .data
                .snapshot()
                .unwrap()
                .recognition
                .values
                .dictionary
                .is_empty()
        );
        assert!(fixture.vault.credentials.borrow().gemini.key.is_empty());
    }
}
