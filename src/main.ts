import { getVersion } from "@tauri-apps/api/app";
import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import {
  banUser,
  defaultSettings,
  loadSettings,
  type BannedUser,
  type BanSettings,
  type Settings,
} from "./app-settings.js";
import { initializeAppUpdateDialog } from "./app-update.js";
import { appleModelStatus, type AppleModelStatus } from "./apple-recognition.js";
import { ChatAvatars } from "./chat-avatars.js";
import {
  ChatReadout,
  type ChatMessage,
  type ChatSnapshot,
  type SpeechMode,
} from "./chat-readout.js";
import { ChatView } from "./chat-view.js";
import { DesktopRecognition } from "./desktop-recognition.js";
import { scoreComment } from "./jev-score.js";
import type { MicrophoneState } from "./microphone-monitor.js";
import { ReadoutQueue } from "./readout-queue.js";
import { RecognitionLog } from "./recognition-log.js";
import { meterLevel, RecognitionThresholdSlider } from "./recognition-threshold-slider.js";
import { initializeScoreLamp } from "./score-lamp.js";
import { initializeSettingsDialog } from "./settings-ui.js";
import { SuperChatSound } from "./super-chat-sound.js";
import { applyDictionary, parseDictionaryRules } from "./utils/text.js";

type Connection = { session: number; target: string; targetFingerprint: string };
type SendOutcome = { status: "sent" | "unknown" | "blocked"; message: string };
type AutomaticDestination = { fingerprint: string; account: string; accountPhoto: string };
type AccountStatus =
  | { status: "checking" | "signedOut" | "unavailable" | "loginWindowOpen" }
  | { status: "signedIn"; handle: string | null; channelPending?: boolean };
type AccountReading =
  | Exclude<AccountStatus, { status: "signedIn" }>
  | { status: "busy" }
  | {
      status: "signedIn";
      handle: string | null;
      accountKey: string | null;
      channelPending: boolean;
    };
type AccountCache = { accountKey: string; handle: string };
type AccountHistory = AccountCache | null | "signedOut";

const POLL_MS = 750;
const ACCOUNT_POLL_MS = 30_000;
const ACCOUNT_UNAVAILABLE_POLL_MS = 60_000;
const ACCOUNT_RETRY_MS = 1000;
const ACCOUNT_CHECK_LIMIT = 12;
const ACCOUNT_CHECK_TIMEOUT_MS = 15_000;
const RECOGNITION_ERROR_MS = 8000;
const ACCOUNT_CACHE_SETTING = "youtube-account-display";
const ACCOUNT_LOGIN_PENDING_SETTING = "youtube-login-pending";
const COMMENT_LENGTH = 200;
const AUTOMATIC_DESTINATION_SETTING = "automatic-destination";
const DESTINATION_FINGERPRINT = /^[a-f0-9]{64}$/u;

function element<T extends HTMLElement>(selector: string): T {
  const item = document.querySelector<T>(selector);
  if (!item) throw new Error(`Missing element: ${selector}`);
  return item;
}

const connectionForm = element<HTMLFormElement>("#connection-form");
const urlInput = element<HTMLInputElement>("#stream-url");
const connectButton = element<HTMLButtonElement>("#connect");
const disconnectButton = element<HTMLButtonElement>("#disconnect");
const loginButton = element<HTMLButtonElement>("#open-login");
const logoutButton = element<HTMLButtonElement>("#logout");
const loginFeedback = element("#login-feedback");
const accountStatus = element("#youtube-account-status");
const settingsAccountStatus = element("#settings-account-status");
const settingsButton = element<HTMLButtonElement>("#open-settings");
const settingsError = element("#settings-error");
const connectionStatus = element("#connection-status");
const targetTitle = element("#target-title");
const chatEmpty = element("#chat-empty");
const chatMessages = element<HTMLOListElement>("#chat-messages");
const chatAvatars = new ChatAvatars(chatMessages);
const banDialog = element<HTMLDialogElement>("#ban-user-dialog");
const appUpdateDialog = element<HTMLDialogElement>("#app-update-dialog");
const banQuestion = element("#ban-user-question");
const banError = element("#ban-user-error");
const confirmBan = element<HTMLButtonElement>("#confirm-ban");
const cancelBan = element<HTMLButtonElement>("#cancel-ban");
const microphone = element<HTMLSelectElement>("#microphone");
const refreshMics = element<HTMLButtonElement>("#refresh-mics");
const provider = element<HTMLSelectElement>("#provider");
const providerStatus = element("#provider-status");
const languageField = element("#language-field");
const wordBoostField = element("#word-boost-field");
const geminiLiveOption = element<HTMLOptionElement>('#provider option[value="gemini-live"]');
const grokOption = element<HTMLOptionElement>('#provider option[value="grok"]');
const appleOption = element<HTMLOptionElement>('#provider option[value="apple"]');
const windowsOption = element<HTMLOptionElement>('#provider option[value="windows"]');
const appleSettings = element("#apple-settings");
const appleStatus = element("#apple-status");
const appleDownload = element<HTMLButtonElement>("#apple-download");
const macDesktop = isTauri() && navigator.userAgent.includes("Macintosh");
const windowsDesktop = isTauri() && navigator.userAgent.includes("Windows");
const windowsPackageReason =
  "Windows（ローカル・実験機能）には Windows のパッケージ ID が必要です。インストーラー版と ZIP 版では利用できません。";
const unverifiedProviderReason = "保存した音声認識サービスの疎通テストを確認してください。";
let appleModel: AppleModelStatus | undefined;
let checkingAppleModel = false;
let appleModelTimer: ReturnType<typeof setTimeout> | undefined;

const microphoneLevel = element<HTMLMeterElement>("#microphone-level");
const recognitionLevel = element<HTMLMeterElement>("#recognition-level");
const recognitionThresholdInput = element<HTMLInputElement>("#recognition-threshold");
const recognitionThreshold = new RecognitionThresholdSlider(
  recognitionThresholdInput,
  element("#recognition-threshold-marker"),
  element("#recognition-threshold-status"),
  async (threshold) => {
    if (isTauri()) {
      await invoke("save_recognition_threshold", { hundredths: Math.round(threshold * 100) });
    }
  },
);
const microphoneStatus = element("#microphone-status");
const recognitionStatus = element("#recognition-status");
const recognitionLog = new RecognitionLog(element("#recognition-log"));
const logToggle = element<HTMLInputElement>("#toggle-recognition-log");
const logError = element("#recognition-log-error");
let savingLogPreference: Promise<void> | undefined;
const recognitionButton = element<HTMLButtonElement>("#toggle-recognition");
const recognitionStartControl = element("#recognition-start-control");
const recognitionStartHelp = element("#recognition-start-help");
const recognitionStartStatus = element("#recognition-start-status");
const shortcut = element("#shortcut");
const recognitionError = element("#recognition-error");
let recognitionErrorTimer: ReturnType<typeof setTimeout> | undefined;
let lastRecognitionError = "";
const editor = element<HTMLTextAreaElement>("#comment");
const sendButton = element<HTMLButtonElement>("#send");
const sendStatus = element("#send-status");
const autoToggle = element<HTMLInputElement>("#automatic");
const autoStatus = element("#automatic-status");
const readout = element<HTMLFieldSetElement>("#readout");
const speechVolume = element<HTMLInputElement>("#speech-volume");
const speechVolumeValue = element("#speech-volume-value");
const speechError = element("#speech-error");
const scoreStatus = element("#score-status");

let connection: Connection | undefined;
let connecting = false;
let accountState: AccountStatus = { status: "checking" };
let changingAccount = false;
let allowLogoutRetry = false;
let accountRequestId = 0;
let accountTimer: ReturnType<typeof setTimeout> | undefined;
let accountCheck:
  | { attempts: number; fallback: AccountStatus; deadline: ReturnType<typeof setTimeout> }
  | undefined;
// A null record marks a previous sign-in whose handle could not be cached.
let accountHistory = isTauri() ? loadAccountHistory() : undefined;
let accountHandleRequest: "awaitingStartup" | "awaitingLogin" | "readHandle" | undefined;
if (isTauri() && localStorage.getItem(ACCOUNT_LOGIN_PENDING_SETTING) === "true") {
  accountHandleRequest = "awaitingLogin";
} else if (accountHistory === undefined) accountHandleRequest = "awaitingStartup";
else if (accountHistory !== "signedOut") accountHandleRequest = "readHandle";
let confirmStartupLogout = accountHandleRequest === "readHandle";
let postingSuspendedForAccount = accountHandleRequest === "awaitingLogin";
let chat = new ChatReadout();
let snapshot: ChatSnapshot | undefined;
let canPost = false;
let automatic = false;
let restoreAutomaticFor: AutomaticDestination | undefined;
let arming = false;
let automaticRevision = 0;
let pendingSend: Connection | undefined;
let hasGlobalShortcut = false;
const pendingAutomatic: string[] = [];
const histories = new Map<string, { seen: Set<string>; excluded: Set<string> }>();
let bannedChannelIds = new Set<string>();
let unbannedAt: Record<string, number> = {};
let banTarget: { user: BannedUser; messageId: string; comment: string } | undefined;
let savingBanChannelId: string | undefined;
const chatView = new ChatView(chatMessages, openBanDialog);
const superChatSound = new SuperChatSound();

const savedMode = localStorage.getItem("speech-mode");
let speechMode: SpeechMode =
  savedMode === "author-body" || savedMode === "off" ? savedMode : "body";
element<HTMLInputElement>(`#readout input[value="${speechMode}"]`).checked = true;
const savedSpeechVolume = localStorage.getItem(speechVolume.id);
if (savedSpeechVolume && /^(?:100|[1-9]?\d)$/u.test(savedSpeechVolume)) {
  speechVolume.value = savedSpeechVolume;
}
updateSpeechVolumeValue();
let settingsActivity: { resumeRecognition: boolean } | undefined;

if (macDesktop) appleOption.hidden = false;
else appleOption.remove();
if (windowsDesktop) windowsOption.hidden = false;
else windowsOption.remove();
provider.value = "";
let unavailableProviderMessage = "";
let appSettings = defaultSettings();
let initializingSettings = isTauri();
let dialogRecognitionSettings: Settings["recognition"] | undefined;
let providerEditingBlocked = true;
let acquiringRecognitionSettings = false;
let pendingRecognitionStart: Promise<void> | undefined;
let recognitionSettingsLocked = false;
let releasingRecognitionSettings: Promise<void> | undefined;
let preferredMicrophone = localStorage.getItem(microphone.id) ?? "";
let microphoneState: MicrophoneState = "opening";
let refreshingMicrophones = false;
let speechRevision = 0;
const speechQueue = new ReadoutQueue(
  speak,
  (body, authorChannelId) => scoreComment(appSettings.score.engine, body, authorChannelId),
  reportScoring,
  ({ authorChannelId, messageId }) => {
    if (messageId && chat.isExcluded(messageId)) return true;
    const channelId = authorChannelId ?? (messageId ? chat.authorChannelId(messageId) : undefined);
    return Boolean(
      channelId && (bannedChannelIds.has(channelId) || channelId === savingBanChannelId),
    );
  },
);

let transcribing = false;
const recognition = new DesktopRecognition(
  {
    onStateChange: (state) => {
      if (state === "listening") recognitionLog.record("started");
      if (state === "idle") recognitionLog.record("stopped");
      if (state === "stopping") lastRecognitionError = "";
      if (state === "idle" || state === "stopping") transcribing = false;
      recognitionStatus.textContent = {
        idle: "",
        starting: "マイクを開いています",
        listening: listeningLabel(),
        stopping: "停止しています",
      }[state];
      recognitionStatus.dataset.active = String(state === "listening");
      recognitionButton.textContent =
        state === "idle" || state === "stopping" ? "認識を開始" : "認識を停止";
      updateRecognitionControls();
      updateMicrophoneStatus();
      if (state === "idle") {
        releaseRecognitionSettings();
        if (automatic || arming || restoreAutomaticFor) {
          void stopAutomatic("音声認識が停止したため、自動投稿を停止しました。");
        }
      }
    },
    onLevel: ({ microphone: inputRms, recognition: processedRms }) => {
      microphoneLevel.value = meterLevel(inputRms);
      recognitionLevel.value = meterLevel(processedRms);
    },
    onMicrophoneState: setMicrophoneState,
    onProgress: (event, stillProcessing) => {
      recognitionLog.record(event);
      // A new failed utterance can have the same message as the previous one.
      if (event === "failed" || event === "timeout" || event === "skipped") {
        lastRecognitionError = "";
      }
      if (event === "sending" || event === "sent" || event === "local") transcribing = true;
      else if (
        event === "received" ||
        event === "empty" ||
        event === "timeout" ||
        event === "failed"
      ) {
        transcribing = stillProcessing ?? false;
      } else return;
      if (recognition.state === "listening") recognitionStatus.textContent = listeningLabel();
    },
    onResult: (text) => {
      if (settingsActivity) {
        recognitionLog.record("late");
        return;
      }
      const result = applyDictionary(
        text,
        parseDictionaryRules(appSettings.recognition.dictionary),
      ).trim();
      if (!result) {
        if (text.trim()) recognitionLog.record("filtered");
        return;
      }
      if (!automatic || !postingAvailable() || result.length > COMMENT_LENGTH) {
        appendDraft(result);
        if (!automatic) recognitionLog.record("disabled");
        else if (result.length > COMMENT_LENGTH) recognitionLog.record("tooLong");
        else recognitionLog.posting("blocked", true);
        return;
      }
      recognitionLog.record("automatic");
      pendingAutomatic.push(result);
      void drainAutomatic();
    },
    onError: (error) => {
      showRecognitionError(error.message);
      if (provider.value === "apple") void refreshAppleModel();
    },
  },
  (url, init) => tauriFetch(url, { ...init, maxRedirections: 0 }),
);

function listeningLabel(): string {
  return transcribing ? "認識中（文字起こし中）" : "認識中";
}

const offerAppUpdate = isTauri()
  ? initializeAppUpdateDialog(
      appUpdateDialog,
      () =>
        !connecting &&
        !connection &&
        !changingAccount &&
        !pendingSend &&
        !savingLogPreference &&
        !initializingSettings &&
        !acquiringRecognitionSettings &&
        !recognitionSettingsLocked &&
        recognition.state === "idle" &&
        !settingsActivity &&
        !banDialog.open,
      () => recognitionThreshold.finishPendingSave(),
    )
  : () => undefined;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function setMicrophoneState(state: MicrophoneState): void {
  microphoneState = state;
  if (state !== "active") {
    microphoneLevel.value = 0;
    recognitionLevel.value = 0;
  }
  updateMicrophoneStatus();
}

function updateMicrophoneStatus(): void {
  const idle = recognition.state === "idle";
  const messages: Record<MicrophoneState, string> = {
    opening: idle ? "マイクを開いています…" : "",
    active: "",
    "permission-denied": "マイクの使用が許可されていません",
    unavailable: "マイクを利用できません",
  };
  microphoneStatus.dataset.state = microphoneState;
  microphoneStatus.textContent = messages[microphoneState];
}

function scoringEnabled(): boolean {
  return Boolean(appSettings.score.enabled && appSettings.score.verification);
}

function activeSpeechMode(): SpeechMode {
  return settingsActivity ? "off" : speechMode;
}

function displayRecognitionLog(enabled: boolean): void {
  recognitionLog.setEnabled(enabled);
  logToggle.checked = enabled;
  showMessage(logError);
}

// The full settings dialog pauses recognition. This switch must work mid-utterance
// without writing back a stale threshold, dictionary or API configuration.
logToggle.addEventListener("change", () => {
  if (logToggle.disabled || settingsActivity) return;
  const enabled = logToggle.checked;
  displayRecognitionLog(enabled);
  logToggle.disabled = true;
  savingLogPreference = invoke<void>("save_recognition_log", { enabled })
    .then(() => {
      appSettings.recognition.showRecognitionLog = enabled;
    })
    .catch(() => {
      displayRecognitionLog(appSettings.recognition.showRecognitionLog);
      showMessage(logError, "認識ログの表示設定を保存できませんでした。");
    })
    .finally(() => {
      savingLogPreference = undefined;
      logToggle.disabled = acquiringRecognitionSettings;
      offerAppUpdate();
    });
});

function applySettings(next: Settings): void {
  const previous = appSettings.score;
  const wasEnabled = scoringEnabled();
  appSettings = next;
  displayRecognitionLog(next.recognition.showRecognitionLog);
  const current = next.score;
  const enabled = scoringEnabled();
  if (
    activeSpeechMode() !== "off" &&
    (wasEnabled !== enabled ||
      (enabled &&
        (previous.engine !== current.engine ||
          previous.endpoint !== current.endpoint ||
          previous.auth !== current.auth ||
          previous.apiKey !== current.apiKey ||
          previous.model !== current.model ||
          previous.criteria !== current.criteria)))
  ) {
    speechQueue.configure(enabled);
  }
  updateRecognitionControls();
  showMessage(
    settingsError,
    next.credentialError ? "OS の認証情報保管にアクセスできません。設定を確認してください。" : "",
  );
}

async function initializeSettings(): Promise<void> {
  try {
    const settings = await loadSettings(true);
    recognitionThreshold.setValue(settings.recognition.threshold);
    applyBans(settings);
    applySettings(settings);
    restoreProvider();
  } catch {
    showMessage(settingsError, "設定を読み込めませんでした。");
  }
}

function reportScoring(_congested: boolean, error: unknown): void {
  let detail = "";
  if (error === "timeout") detail = "採点がタイムアウトしたコメントをスキップしました。";
  else if (error === "authentication_failed")
    detail = "採点 API の認証に失敗したコメントをスキップしました。";
  else if (error === "rate_limited") detail = "採点 API の利用制限でコメントをスキップしました。";
  else if (error === "invalid_response")
    detail = "採点 API の応答が不正なコメントをスキップしました。";
  else if (error !== undefined) detail = "採点できなかったコメントをスキップしました。";
  const status = scoringEnabled() && activeSpeechMode() !== "off" ? detail : "";
  if (scoreStatus.textContent !== status) showMessage(scoreStatus, status);
}

async function loadAutomaticDestination(): Promise<void> {
  const saved = localStorage.getItem(AUTOMATIC_DESTINATION_SETTING);
  if (!saved) return;
  try {
    const value: unknown = JSON.parse(saved);
    const [target, account, accountPhoto]: unknown[] = Array.isArray(value) ? value : [];
    if (
      typeof target === "string" &&
      target &&
      typeof account === "string" &&
      typeof accountPhoto === "string" &&
      (account || accountPhoto)
    ) {
      let fingerprint = target;
      if (!DESTINATION_FINGERPRINT.test(target)) {
        fingerprint = await invoke<string>("posting_destination_fingerprint", { target });
        if (localStorage.getItem(AUTOMATIC_DESTINATION_SETTING) !== saved) return;
        localStorage.removeItem(AUTOMATIC_DESTINATION_SETTING);
        if (!DESTINATION_FINGERPRINT.test(fingerprint)) return;
        saveAutomaticDestination({ fingerprint, account, accountPhoto });
      }
      restoreAutomaticFor = { fingerprint, account, accountPhoto };
      updateControls();
      return;
    }
  } catch {
    // Invalid or unreadable preferences cannot authorize automatic posting.
  }
  if (localStorage.getItem(AUTOMATIC_DESTINATION_SETTING) === saved) {
    localStorage.removeItem(AUTOMATIC_DESTINATION_SETTING);
  }
}

function saveAutomaticDestination({ fingerprint, account, accountPhoto }: AutomaticDestination) {
  localStorage.setItem(
    AUTOMATIC_DESTINATION_SETTING,
    JSON.stringify([fingerprint, account, accountPhoto]),
  );
}

function restoreAutomatic(saved: AutomaticDestination, next: ChatSnapshot): void {
  const hasHandles = saved.account && next.account;
  if (!hasHandles && !(saved.accountPhoto && next.accountPhoto)) return;
  const sameAccount = hasHandles
    ? saved.account.toLowerCase() === next.account.toLowerCase()
    : saved.accountPhoto === next.accountPhoto;
  if (sameAccount) void startAutomatic();
  // A changed photo alone cannot rule out the previously verified handle.
  else if (hasHandles || !saved.account) {
    void stopAutomatic("投稿アカウントが変わったため、自動投稿を停止しました。");
  }
}

function showMessage(target: HTMLElement, message = ""): void {
  target.textContent = message;
  target.hidden = message === "";
}

function showRecognitionError(message = ""): void {
  // Apple may report the same failure again when the session finishes stopping.
  if (message && message === lastRecognitionError) return;
  lastRecognitionError = message;
  clearTimeout(recognitionErrorTimer);
  showMessage(recognitionError, message);
  if (message) {
    recognitionErrorTimer = setTimeout(() => showMessage(recognitionError), RECOGNITION_ERROR_MS);
  }
}

function setConnectionStatus(message: string, active = false): void {
  connectionStatus.textContent = message;
  connectionStatus.dataset.active = String(active);
}

function loadAccountHistory(): AccountHistory | undefined {
  const saved = localStorage.getItem(ACCOUNT_CACHE_SETTING);
  if (saved === null) return undefined;
  try {
    const cache = JSON.parse(saved) as Partial<AccountCache> | null | "signedOut";
    if (cache === null || cache === "signedOut") return cache;
    if (
      typeof cache.accountKey === "string" &&
      /^[a-f0-9]{64}$/u.test(cache.accountKey) &&
      typeof cache.handle === "string" &&
      /^@[\p{L}\p{M}\p{N}_.·-]+$/u.test(cache.handle)
    ) {
      return { accountKey: cache.accountKey, handle: cache.handle };
    }
  } catch {
    // Invalid stored display data has no effect on the next account check.
  }
  return undefined;
}

function rememberAccount(record: AccountHistory): void {
  if (record === accountHistory) return;
  accountHistory = record;
  localStorage.setItem(ACCOUNT_CACHE_SETTING, JSON.stringify(record));
}

function clearAccountAfterLogout(): void {
  if (allowLogoutRetry) showMessage(loginFeedback);
  allowLogoutRetry = false;
  rememberAccount("signedOut");
  if (accountHandleRequest === "awaitingLogin")
    localStorage.removeItem(ACCOUNT_LOGIN_PENDING_SETTING);
  accountHandleRequest = undefined;
}

function renderAccount(account: AccountStatus): void {
  let label: string;
  let status: string = account.status;
  switch (account.status) {
    case "signedIn":
      if (account.handle) {
        label = `ログイン中：${account.handle}`;
      } else if (account.channelPending) {
        label = "ログイン中（チャンネル確認中）";
        status = "channelPending";
      } else {
        label = "ログイン中（チャンネル取得不可）";
        status = "channelUnavailable";
      }
      break;
    case "signedOut":
      label = "ログアウト中";
      break;
    case "checking":
      label = "アカウント確認中";
      break;
    case "unavailable":
      label = "アカウントを確認できません";
      break;
    case "loginWindowOpen":
      label = "ログイン用 Chrome を使用中";
      break;
  }
  const wasLoginWindowOpen = accountState.status === "loginWindowOpen";
  accountState = account;
  for (const indicator of [accountStatus, settingsAccountStatus]) {
    if (indicator.textContent !== label) indicator.textContent = label;
    indicator.dataset.status = status;
  }
  if (account.status === "loginWindowOpen" && !wasLoginWindowOpen) {
    showMessage(
      loginFeedback,
      "ログインが確認できると専用 Chrome が閉じます。閉じないときは手動で終了してください。",
    );
  } else if (account.status !== "loginWindowOpen" && wasLoginWindowOpen) {
    showMessage(loginFeedback);
  }
  updateAccountControls();
}

function cancelAccountCheck(): void {
  accountRequestId += 1;
  clearTimeout(accountTimer);
  clearTimeout(accountCheck?.deadline);
  accountCheck = undefined;
}

function pauseAccountCheck(): void {
  cancelAccountCheck();
  if (accountState.status === "checking") renderAccount({ status: "unavailable" });
  if (accountState.status === "signedIn" && accountState.channelPending) {
    renderAccount({ status: "signedIn", handle: accountState.handle });
  }
}

function refreshAccount(trigger: "explicit" | "periodic" | "stream" = "explicit"): void {
  if (!isTauri() || connecting || changingAccount) return;
  clearTimeout(accountTimer);
  const requestId = ++accountRequestId;
  // A focus or account change needs a fresh page, but cannot extend an in-flight check.
  const check = (accountCheck ??= {
    attempts: 0,
    fallback: { status: "unavailable" },
    deadline: setTimeout(() => finish(check.fallback), ACCOUNT_CHECK_TIMEOUT_MS),
  });
  check.fallback = { status: "unavailable" };
  const keepHandle =
    trigger === "stream" && accountState.status === "signedIn" && accountState.handle;
  if (trigger !== "periodic" && !keepHandle && accountState.status !== "loginWindowOpen") {
    renderAccount({ status: "checking" });
  }
  void probe();

  function finish(account: AccountStatus): void {
    if (accountCheck !== check) return;
    cancelAccountCheck();
    renderAccount(account);
    if (account.status === "loginWindowOpen") {
      accountTimer = setTimeout(() => refreshAccount("periodic"), ACCOUNT_RETRY_MS);
    } else {
      confirmStartupLogout = false;
      if (accountHandleRequest !== "awaitingLogin") accountHandleRequest = undefined;
      const confirmed =
        account.status === "signedOut" || (account.status === "signedIn" && account.handle);
      const delay = confirmed ? ACCOUNT_POLL_MS : ACCOUNT_UNAVAILABLE_POLL_MS;
      accountTimer = setTimeout(() => refreshAccount("periodic"), delay);
    }
  }

  async function probe(): Promise<void> {
    if (check.attempts >= ACCOUNT_CHECK_LIMIT) {
      finish(check.fallback);
      return;
    }
    check.attempts += 1;
    const includeHandle = accountHandleRequest === "readHandle";
    try {
      const account = await invoke<AccountReading>("youtube_account", { requestId, includeHandle });
      if (requestId !== accountRequestId) return;

      if (account.status === "signedIn") {
        confirmStartupLogout = false;
        postingSuspendedForAccount = false;
        const { accountKey, channelPending } = account;
        const handle = includeHandle ? account.handle : null;
        const cache = typeof accountHistory === "object" ? accountHistory : null;
        const matchingCache = cache && accountKey === cache.accountKey ? cache : null;
        const fallback = {
          status: "signedIn",
          handle: handle ?? matchingCache?.handle ?? null,
        } as const;
        check.fallback = fallback;
        if (
          accountHistory === undefined ||
          accountHistory === "signedOut" ||
          (cache &&
            ((accountKey && !matchingCache) || (handle && !accountKey && handle !== cache.handle)))
        ) {
          rememberAccount(null);
        }
        // A pre-cache installation can confirm a saved Chrome sign-in on its first startup.
        if (
          accountHandleRequest === "awaitingLogin" ||
          accountHandleRequest === "awaitingStartup"
        ) {
          if (accountHandleRequest === "awaitingLogin") {
            localStorage.removeItem(ACCOUNT_LOGIN_PENDING_SETTING);
          }
          accountHandleRequest = "readHandle";
          renderAccount({ ...fallback, channelPending: true });
          void probe();
          return;
        }
        if (handle && accountKey) {
          rememberAccount({ accountKey, handle });
          finish({ status: "signedIn", handle });
          return;
        }
        if (!includeHandle && (!cache || accountKey)) {
          finish(fallback);
          return;
        }
        if (accountState.status !== "signedIn" || !channelPending) {
          renderAccount({ ...fallback, channelPending });
        }
      } else if (account.status !== "busy" && account.status !== "checking") {
        if (account.status === "signedOut" && confirmStartupLogout) {
          // Check once on a fresh page before invalidating a previous sign-in.
          confirmStartupLogout = false;
          accountTimer = setTimeout(() => refreshAccount(), ACCOUNT_RETRY_MS);
          return;
        }
        if (account.status === "signedOut") clearAccountAfterLogout();
        finish(account.status === "unavailable" ? check.fallback : account);
        return;
      }
      if (accountState.status === "loginWindowOpen" && account.status !== "busy") {
        renderAccount({ status: "checking" });
      }
    } catch {
      if (requestId !== accountRequestId) return;
    }
    if (check.attempts < ACCOUNT_CHECK_LIMIT) {
      accountTimer = setTimeout(() => void probe(), ACCOUNT_RETRY_MS);
    } else {
      finish(check.fallback);
    }
  }
}

function canLogout(): boolean {
  return accountState.status === "signedIn" || allowLogoutRetry;
}

function canOpenLoginBrowser(): boolean {
  return (
    accountState.status === "signedOut" ||
    (accountState.status === "unavailable" && !allowLogoutRetry)
  );
}

function updateAccountControls(): void {
  const loginLabel =
    accountState.status === "unavailable" ? "専用 Chrome を開く" : "Googleログイン";
  if (loginButton.textContent !== loginLabel) loginButton.textContent = loginLabel;
  loginButton.hidden = !canOpenLoginBrowser();
  logoutButton.hidden = !canLogout();
  loginButton.disabled = logoutButton.disabled = connecting || changingAccount;
}

function postingAvailable(): boolean {
  return !connecting && !changingAccount && canPost;
}

function updateControls(): void {
  urlInput.readOnly = connecting || !!connection;
  connectButton.hidden = !!connection;
  connectButton.disabled = connecting;
  disconnectButton.hidden = !connection;
  disconnectButton.disabled = connecting;
  updateAccountControls();
  const targetVerified = postingAvailable();
  sendButton.disabled = !targetVerified || !!pendingSend || !editor.value.trim();
  autoToggle.checked = automatic || !!restoreAutomaticFor;
  autoToggle.disabled = connecting || arming || (!autoToggle.checked && !targetVerified);
  showMessage(autoStatus, restoreAutomaticFor ? "投稿先の確認待ち" : "");
  offerAppUpdate();
}

async function stopAutomatic(message = ""): Promise<void> {
  const active = connection;
  const wasEnabled = automatic || arming;
  automatic = false;
  arming = false;
  restoreAutomaticFor = undefined;
  localStorage.removeItem(AUTOMATIC_DESTINATION_SETTING);
  for (const candidate of pendingAutomatic.splice(0)) {
    recognitionLog.record("paused");
    appendDraft(candidate);
  }
  updateControls();
  if (message) showMessage(sendStatus, message);
  if (active && wasEnabled) {
    try {
      await invoke("set_automatic", {
        session: active.session,
        revision: ++automaticRevision,
        enabled: false,
      });
    } catch (error) {
      if (connection === active) showMessage(sendStatus, errorMessage(error));
    }
  }
}

function resetChat(): void {
  snapshot = undefined;
  canPost = false;
  targetTitle.textContent = "";
  chat = new ChatReadout();
  updateChat();
}

function excludedComment({ authorChannelId, postedAt, firstSeenAt }: ChatMessage): boolean {
  return Boolean(
    authorChannelId &&
    (bannedChannelIds.has(authorChannelId) ||
      (postedAt ?? firstSeenAt) <= (unbannedAt[authorChannelId] ?? -Infinity)),
  );
}

function applyBans(settings: BanSettings): void {
  bannedChannelIds = new Set(settings.bannedUsers.map((user) => user.channelId));
  unbannedAt = settings.unbannedAt;
  if (chat.discardExcluded()) updateChat();
  speechQueue.enqueue([]);
}

async function openStream(): Promise<void> {
  if (connecting || connection) return;
  const requestedUrl = urlInput.value.trim();
  if (!requestedUrl) return;

  connecting = true;
  pauseAccountCheck();
  stopSpeech();
  resetChat();
  updateControls();
  showMessage(sendStatus);
  setConnectionStatus("専用 Chrome を開いています");
  superChatSound.open();

  try {
    await automaticDestinationReady;
    await settingsReady;
    connection = await invoke<Connection>("connect_chat", { url: requestedUrl });
    if (restoreAutomaticFor && restoreAutomaticFor.fingerprint !== connection.targetFingerprint) {
      void stopAutomatic("配信が変わったため、自動投稿を停止しました。");
    }
    const history = histories.get(connection.target) ?? {
      seen: new Set<string>(),
      excluded: new Set<string>(),
    };
    histories.set(connection.target, history);
    chat = new ChatReadout(history.seen, history.excluded, excludedComment);
    setConnectionStatus("チャットを確認中");
    void pollChat(connection);
  } catch (error) {
    superChatSound.close();
    setConnectionStatus(errorMessage(error));
  } finally {
    connecting = false;
    updateControls();
    refreshAccount("stream");
  }
}

async function openLogin(): Promise<void> {
  if (connecting || changingAccount || !canOpenLoginBrowser()) return;
  changingAccount = true;
  cancelAccountCheck();
  updateControls();
  showMessage(loginFeedback, "ログイン用 Chrome を開いています");
  try {
    await invoke("open_login");
    postingSuspendedForAccount = true;
    canPost = false;
    accountHandleRequest = "awaitingLogin";
    localStorage.setItem(ACCOUNT_LOGIN_PENDING_SETTING, "true");
    renderAccount({ status: "loginWindowOpen" });
    void stopAutomatic();
  } catch (error) {
    showMessage(loginFeedback, errorMessage(error));
  } finally {
    changingAccount = false;
    updateControls();
    refreshAccount("periodic");
  }
}

async function logout(): Promise<void> {
  if (connecting || changingAccount || !canLogout()) return;
  changingAccount = true;
  pauseAccountCheck();
  updateControls();
  showMessage(loginFeedback, "ログアウトしています");
  try {
    await invoke("logout_youtube");
    postingSuspendedForAccount = true;
    canPost = false;
    clearAccountAfterLogout();
    renderAccount({ status: "signedOut" });
    showMessage(loginFeedback);
    void stopAutomatic();
  } catch (error) {
    allowLogoutRetry = true;
    showMessage(loginFeedback, errorMessage(error));
  } finally {
    changingAccount = false;
    updateControls();
    accountTimer = setTimeout(() => refreshAccount("periodic"), ACCOUNT_POLL_MS);
  }
}

async function disconnect(): Promise<void> {
  const active = connection;
  if (!active || connecting) return;
  connecting = true;
  pauseAccountCheck();
  stopSpeech();
  superChatSound.close();
  await stopAutomatic();
  resetChat();
  showMessage(sendStatus);
  setConnectionStatus("切断しています");
  updateControls();
  try {
    await invoke("disconnect_chat", { session: active.session });
    setConnectionStatus("未接続");
  } catch (error) {
    setConnectionStatus(errorMessage(error));
  } finally {
    connection = undefined;
    connecting = false;
    updateControls();
    refreshAccount("stream");
  }
}

async function pollChat(active: Connection): Promise<void> {
  try {
    const next = await invoke<ChatSnapshot>("chat_snapshot", { session: active.session });
    if (connection !== active || connecting) return;
    const documentChanged = snapshot?.ready && snapshot.epoch !== next.epoch;
    const accountChanged = snapshot?.account !== next.account;
    const loginChanged = snapshot?.signedOut !== next.signedOut;
    if (
      snapshot &&
      (accountChanged || loginChanged || snapshot.accountPhoto !== next.accountPhoto)
    ) {
      // The adapter returns an empty snapshot while it restarts observation
      // between the composer's photo and handle becoming available.
      const observing = !next.ready && !next.identityKnown && !next.account && !next.accountPhoto;
      const fillingIdentity =
        (!snapshot.account || !accountChanged) &&
        (!snapshot.accountPhoto || snapshot.accountPhoto === next.accountPhoto) &&
        accountState.status === "signedIn" &&
        (!next.account || next.account.toLowerCase() === accountState.handle?.toLowerCase());
      const keepDisplay = !loginChanged && !next.signedOut && (observing || fillingIdentity);
      refreshAccount(keepDisplay ? "stream" : "explicit");
    }
    if (
      !next.ready ||
      (!next.identityKnown && !next.signedOut) ||
      documentChanged ||
      accountChanged ||
      loginChanged
    ) {
      stopSpeech();
    }
    snapshot = next;
    canPost = !postingSuspendedForAccount && next.ready && next.canPost && !next.signedOut;
    targetTitle.textContent = next.title;
    let status = "ライブチャットに接続しています";
    if (next.ready) {
      status = canPost ? "ライブチャットに接続中" : "閲覧中 · 投稿できません";
    }
    setConnectionStatus(next.message || status, next.ready);
    if ((automatic || arming) && (!canPost || documentChanged || accountChanged)) {
      void stopAutomatic("投稿先を確認できなくなったため、自動投稿を停止しました。");
    } else if (restoreAutomaticFor && !arming && canPost) {
      restoreAutomatic(restoreAutomaticFor, next);
    }
    const result = chat.observe(next, activeSpeechMode());
    if (result.changed || result.avatarsChanged) updateChat(result.changed);
    for (const message of result.superChats) {
      if (savingBanChannelId && message.authorChannelId === savingBanChannelId) continue;
      superChatSound.play();
    }
    speechQueue.enqueue(result.speech);
  } catch (error) {
    if (connection !== active || connecting) return;
    canPost = false;
    targetTitle.textContent = "";
    chat.markUnverified();
    stopSpeech();
    void stopAutomatic();
    setConnectionStatus(errorMessage(error));
  } finally {
    if (connection === active) {
      updateControls();
      window.setTimeout(() => void pollChat(active), POLL_MS);
    }
  }
}

function updateChat(renderRows = true): void {
  if (renderRows) renderChat();
  const avatarSlots = new Map<Element, string>();
  for (const row of chatMessages.children) {
    const id = row.getAttribute("data-message-id");
    const avatarUrl = id ? chat.authorAvatarUrl(id) : undefined;
    if (!avatarUrl) continue;
    const avatar = row.firstElementChild;
    if (avatar) avatarSlots.set(avatar, avatarUrl);
  }
  chatAvatars.update(avatarSlots);
}

function renderChat(): void {
  const rows = chat.visibleMessages(savingBanChannelId, chatView.openMessageId());
  chatView.render(rows);
  chatEmpty.textContent = snapshot?.ready
    ? "表示できるコメントはまだありません。"
    : "配信に接続すると、ここにコメントが表示されます。";
  chatEmpty.hidden = rows.length > 0;
}

function openBanDialog(user: BannedUser, messageId: string, comment: string): void {
  banTarget = { user, messageId, comment };
  banQuestion.textContent = `${user.name}をBANしますか？`;
  showMessage(banError);
  banDialog.showModal();
  cancelBan.focus();
}

function cancelBanDialog(): void {
  if (confirmBan.disabled) return;
  banTarget = undefined;
  banDialog.close();
}

cancelBan.addEventListener("click", cancelBanDialog);
banDialog.addEventListener("close", offerAppUpdate);
banDialog.addEventListener("cancel", (event) => {
  event.preventDefault();
  cancelBanDialog();
});
confirmBan.addEventListener("click", async () => {
  if (!banTarget || confirmBan.disabled) return;
  const { user, messageId, comment } = banTarget;
  confirmBan.disabled = cancelBan.disabled = true;
  const avatar = chatAvatars.captureForBan(chat.banAvatarUrls(messageId, user.channelId));
  savingBanChannelId = user.channelId;
  updateChat();
  speechQueue.enqueue([]);
  try {
    const settings = await banUser(user, comment, avatar);
    banTarget = undefined;
    banDialog.close();
    applyBans(settings);
  } catch {
    showMessage(banError, "BANを保存できませんでした。もう一度お試しください。");
  } finally {
    savingBanChannelId = undefined;
    confirmBan.disabled = cancelBan.disabled = false;
    updateChat();
  }
});

function stopSpeech(): void {
  speechQueue.reset(scoringEnabled() && activeSpeechMode() !== "off");
  if (!speechQueue.speaking) return;
  speechRevision += 1;
  const revision = speechRevision;
  void invoke("cancel_speech", { revision: speechRevision }).catch((error: unknown) => {
    if (revision === speechRevision) showMessage(speechError, errorMessage(error));
  });
}

async function speak(text: string): Promise<void> {
  const revision = speechRevision;
  try {
    await invoke("speak_comment", { revision, text, volume: speechVolume.valueAsNumber });
    if (revision === speechRevision) showMessage(speechError);
  } catch (error) {
    if (revision === speechRevision) showMessage(speechError, errorMessage(error));
  }
}

function updateSpeechVolumeValue(): void {
  speechVolumeValue.textContent = `${speechVolume.value}%`;
  speechVolume.setAttribute("aria-valuetext", `${speechVolume.value}パーセント`);
}

function appendDraft(text: string): void {
  editor.value = editor.value.trimEnd() ? `${editor.value.trimEnd()}\n${text}` : text;
  recognitionLog.record("draft");
  updateControls();
}

async function transmit(text: string, useAutomatic: boolean): Promise<boolean> {
  const active = connection;
  const expectedEpoch = snapshot?.epoch;
  if (
    !active ||
    !postingAvailable() ||
    pendingSend ||
    (useAutomatic && !automatic) ||
    !expectedEpoch
  ) {
    recognitionLog.posting("blocked", useAutomatic);
    return false;
  }
  if (text.length > COMMENT_LENGTH) {
    recognitionLog.posting("blocked", useAutomatic);
    showMessage(sendStatus, `${COMMENT_LENGTH} 文字以内に編集してください。`);
    return false;
  }

  const originalDraft = editor.value;
  pendingSend = active;
  updateControls();
  showMessage(sendStatus);
  // Chrome may still reject a prepared draft before clicking the send button.
  let attempted = false;
  const onAttempt = () => {
    if (!attempted) recognitionLog.posting("attempt", useAutomatic);
    attempted = true;
  };
  try {
    const result = await invoke<SendOutcome>("submit_comment", {
      session: active.session,
      text,
      automatic: useAutomatic,
      revision: automaticRevision,
      expectedEpoch,
      attempted: new Channel<void>(onAttempt),
    });
    if (result.status !== "blocked") onAttempt();
    recognitionLog.posting(result.status, useAutomatic);
    if (active !== connection) return false;
    if (result.status === "sent") {
      if (!useAutomatic && editor.value === originalDraft) editor.value = "";
      return true;
    }
    await stopAutomatic(result.message);
    return false;
  } catch (error) {
    recognitionLog.posting("failed", useAutomatic);
    if (active === connection) await stopAutomatic(errorMessage(error));
    return false;
  } finally {
    if (pendingSend === active) pendingSend = undefined;
    updateControls();
  }
}

async function drainAutomatic(): Promise<void> {
  while (pendingAutomatic.length) {
    if (!automatic || !postingAvailable() || pendingSend) return;
    const text = pendingAutomatic.shift();
    if (text && !(await transmit(text, true))) {
      appendDraft(text);
      break;
    }
  }
}

async function startAutomatic(): Promise<void> {
  const active = connection;
  const verified = snapshot;
  if (!active || !verified || !postingAvailable() || arming) return;
  const revision = ++automaticRevision;
  arming = true;
  updateControls();
  try {
    await invoke("set_automatic", {
      session: active.session,
      revision,
      enabled: true,
    });
    if (active === connection && revision === automaticRevision) {
      saveAutomaticDestination({
        fingerprint: active.targetFingerprint,
        account: verified.account,
        accountPhoto: verified.accountPhoto,
      });
      restoreAutomaticFor = undefined;
      automatic = true;
      showMessage(sendStatus);
    }
  } catch (error) {
    if (active === connection && revision === automaticRevision) {
      await stopAutomatic(errorMessage(error));
    }
  } finally {
    if (active === connection && revision === automaticRevision) {
      arming = false;
      updateControls();
    }
  }
}

async function populateMicrophones(): Promise<void> {
  if (refreshingMicrophones) return;
  refreshingMicrophones = true;
  updateRecognitionControls();
  try {
    const { microphones, deviceId } = await recognition.refreshMicrophones(preferredMicrophone);
    microphone.replaceChildren(
      new Option("既定のマイク", ""),
      ...microphones.map(({ id, label }) => new Option(label, id)),
    );
    microphone.value = deviceId;
  } catch {
    if (microphoneState === "opening") setMicrophoneState("unavailable");
  } finally {
    refreshingMicrophones = false;
    updateRecognitionControls();
  }
}

function cloudKey(name: string, settings = appSettings.recognition): string {
  const { geminiKey, geminiLiveVerification, grokKey, grokVerification } = settings;
  if (name === "gemini-live" && geminiLiveVerification === "authenticated") return geminiKey;
  if (name === "grok" && grokVerification) return grokKey;
  return "";
}

function restoreProvider(): void {
  const savedProvider = localStorage.getItem(provider.id);
  if (!savedProvider) return;
  const option = [geminiLiveOption, grokOption, appleOption, windowsOption].find(
    ({ value }) => value === savedProvider,
  );
  if (savedProvider === "google") {
    localStorage.removeItem(provider.id);
    unavailableProviderMessage =
      "Gemini API キーの疎通テストを実行し、Gemini Transcribe Live 1 を選んでください。";
  } else if (!option) {
    unavailableProviderMessage = "保存した音声認識サービスを利用できません。";
  } else if (option.parentElement !== provider) {
    unavailableProviderMessage = `この OS では、保存した ${option.text} を利用できません。`;
  } else if (option === windowsOption) {
    unavailableProviderMessage = windowsPackageReason;
  } else if (option === appleOption || cloudKey(savedProvider)) {
    provider.value = savedProvider;
  } else {
    unavailableProviderMessage = unverifiedProviderReason;
  }
  updateRecognitionControls();
}

function updateRecognitionControls(): void {
  const idle = recognition.state === "idle";
  logToggle.disabled =
    !isTauri() || initializingSettings || acquiringRecognitionSettings || !!savingLogPreference;
  microphone.disabled = !idle || acquiringRecognitionSettings || refreshingMicrophones;
  provider.disabled = !idle || acquiringRecognitionSettings || providerEditingBlocked;
  refreshMics.disabled = !idle || acquiringRecognitionSettings || refreshingMicrophones;
  for (const option of [geminiLiveOption, grokOption]) {
    const verified = Boolean(cloudKey(option.value, dialogRecognitionSettings));
    option.disabled = !verified;
    if (idle && !verified && provider.value === option.value) {
      provider.value = "";
      unavailableProviderMessage = unverifiedProviderReason;
    }
  }
  if (provider.value === "apple" && appleModel?.type === "unsupported") {
    provider.value = "";
    unavailableProviderMessage = "保存した Apple（ローカル）を利用できません。";
  }
  const selectedProvider = provider.value;
  const appleSelected = selectedProvider === "apple";
  const unsupported = appleModel?.type === "unsupported";
  const needsSelection = idle && selectedProvider === "";
  const modelUnavailable = idle && appleSelected && appleModel?.type !== "ready";
  languageField.hidden = selectedProvider !== "gemini-live" && selectedProvider !== "grok";
  wordBoostField.hidden = selectedProvider !== "grok";
  showMessage(providerStatus, unavailableProviderMessage);
  appleOption.disabled = !appleModel || unsupported;
  const showAppleStatus = appleSelected || (needsSelection && unsupported);
  appleSettings.hidden = !showAppleStatus || appleModel?.type === "ready";
  recognitionButton.disabled =
    acquiringRecognitionSettings ||
    recognition.state === "stopping" ||
    needsSelection ||
    modelUnavailable;
  if (needsSelection) recognitionStartControl.tabIndex = 0;
  else recognitionStartControl.removeAttribute("tabindex");
  showMessage(
    recognitionStartHelp,
    needsSelection ? "設定で音声認識エンジンを選択してください。" : "",
  );
  showMessage(
    recognitionStartStatus,
    modelUnavailable ? "設定で音声認識モデルの状態を確認してください。" : "",
  );

  appleDownload.hidden =
    !appleSelected || (appleModel?.type !== "downloadRequired" && appleModel?.type !== "failed");
  appleDownload.disabled = checkingAppleModel || provider.disabled;
  appleDownload.textContent =
    appleModel?.type === "failed" ? "再試行" : "日本語モデルをダウンロード";
  if (appleModel?.type === "unsupported") {
    appleStatus.textContent = appleModel.reason;
  } else {
    const labels = {
      downloadRequired: "日本語モデルのダウンロードが必要です。",
      downloading: "日本語モデルをダウンロード中…",
      ready: "",
      failed: "日本語モデルを準備できませんでした。通信環境を確認して再試行してください。",
    };
    appleStatus.textContent = appleModel ? labels[appleModel.type] : "日本語モデルを確認中…";
  }
  offerAppUpdate();
}

async function refreshAppleModel(install = false): Promise<void> {
  if (!macDesktop || checkingAppleModel) return;
  if (appleModelTimer !== undefined) clearTimeout(appleModelTimer);
  checkingAppleModel = true;
  if (install) appleModel = { type: "downloading" };
  updateRecognitionControls();
  try {
    appleModel = await appleModelStatus(install);
  } catch {
    appleModel = { type: "failed" };
  } finally {
    checkingAppleModel = false;
    updateRecognitionControls();
    if (provider.value === "apple" && appleModel?.type === "downloading") {
      appleModelTimer = setTimeout(() => void refreshAppleModel(), 2000);
    }
  }
}

function releaseRecognitionSettings(): void {
  if (!recognitionSettingsLocked || releasingRecognitionSettings) return;
  releasingRecognitionSettings = invoke<void>("set_recognition_active", { active: false })
    .then(() => {
      recognitionSettingsLocked = false;
      offerAppUpdate();
    })
    .catch(() => showMessage(settingsError, "音声認識の設定ロックを解除できませんでした。"))
    .finally(() => {
      releasingRecognitionSettings = undefined;
    });
}

async function toggleRecognition(): Promise<void> {
  if (
    appUpdateDialog.open ||
    settingsActivity ||
    recognition.state === "stopping" ||
    acquiringRecognitionSettings
  ) {
    return;
  }
  if (recognition.state !== "idle") {
    void stopAutomatic();
    try {
      await recognition.stop();
    } catch (error) {
      recognitionLog.record("failed");
      showRecognitionError(errorMessage(error));
    }
    return;
  }
  const opening = startRecognition();
  pendingRecognitionStart = opening;
  try {
    await opening;
  } finally {
    if (pendingRecognitionStart === opening) pendingRecognitionStart = undefined;
  }
}

async function startRecognition(): Promise<void> {
  const selectedProvider = provider.value;
  if (
    selectedProvider !== "gemini-live" &&
    selectedProvider !== "grok" &&
    selectedProvider !== "apple"
  ) {
    return;
  }
  if (selectedProvider === "apple" && (!macDesktop || appleModel?.type !== "ready")) return;
  if (selectedProvider !== "apple" && !cloudKey(selectedProvider)) return;
  showRecognitionError();
  acquiringRecognitionSettings = true;
  updateRecognitionControls();
  try {
    let current = appSettings.recognition;
    if (isTauri()) {
      await releasingRecognitionSettings;
      await savingLogPreference;
      if (settingsActivity) return;
      const locked = await invoke<Settings>("set_recognition_active", { active: true });
      recognitionSettingsLocked = true;
      if (settingsActivity) return;
      current = locked.recognition;
      applySettings(locked);
    }
    const key = cloudKey(selectedProvider, current);
    if (selectedProvider !== "apple" && !key) return;
    const { language, wordBoost } = current;
    acquiringRecognitionSettings = false;
    await recognition.start({
      provider: selectedProvider,
      apiKey: key,
      language: language.trim() || "ja-JP",
      readVolumeThreshold: () => recognitionThreshold.value,
      boostPhrases: wordBoost
        .split("\n")
        .map((word) => word.trim())
        .filter(Boolean),
      deviceId: microphone.value,
    });
  } catch (error) {
    recognitionLog.record("failed");
    showRecognitionError(errorMessage(error));
  } finally {
    if (recognition.state === "idle") releaseRecognitionSettings();
    acquiringRecognitionSettings = false;
    updateRecognitionControls();
  }
}

async function pauseForSettings(): Promise<void> {
  const savedThreshold = recognitionThreshold.finishPendingSave();
  settingsActivity = {
    resumeRecognition: recognition.state === "listening",
  };
  stopSpeech();
  try {
    if (recognition.state !== "idle") {
      void stopAutomatic();
      await recognition.stop();
    }
  } catch (error) {
    showRecognitionError(errorMessage(error));
  }
  await pendingRecognitionStart;
  await releasingRecognitionSettings;
  await savingLogPreference;
  await settingsReady;
  await savedThreshold;
}

function resumeAfterSettings(next: Settings | undefined): void {
  const paused = settingsActivity;
  if (next) {
    recognitionThreshold.setValue(next.recognition.threshold);
    applySettings(next);
  }
  settingsActivity = undefined;
  // Chrome may have seen rows during settings that will only reach the UI on the next poll.
  chat.skipReadoutThrough(Date.now());
  speechQueue.configure(scoringEnabled() && activeSpeechMode() !== "off");
  if (paused?.resumeRecognition) void toggleRecognition();
  offerAppUpdate();
}

const shortcutLabel = navigator.userAgent.includes("Mac") ? "⌘ + Shift + 9" : "Ctrl + Shift + 9";
shortcut.textContent = shortcutLabel;

connectionForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void openStream();
});
disconnectButton.addEventListener("click", () => void disconnect());
loginButton.addEventListener("click", () => void openLogin());
logoutButton.addEventListener("click", () => void logout());
const openSettings = initializeSettingsDialog({
  onOpen: pauseForSettings,
  onClose: resumeAfterSettings,
  onRecognitionLogChanged: displayRecognitionLog,
  onRecognitionOptionsChanged: (settings, blocked) => {
    dialogRecognitionSettings = settings;
    providerEditingBlocked = blocked;
    updateRecognitionControls();
  },
  onBansChanged: applyBans,
});
settingsButton.addEventListener("click", () => {
  void openSettings().catch(() => showMessage(settingsError, "設定を開けませんでした。"));
});
refreshMics.addEventListener("click", () => void populateMicrophones());
microphone.addEventListener("change", () => {
  preferredMicrophone = microphone.value;
  localStorage.setItem(microphone.id, preferredMicrophone);
  void recognition.selectMicrophone(preferredMicrophone).catch(() => {
    if (microphoneState === "opening") setMicrophoneState("unavailable");
  });
});
provider.addEventListener("change", () => {
  const option = provider.selectedOptions[0];
  if (provider.disabled || !option || option.disabled || option.hidden) return;
  localStorage.setItem(provider.id, option.value);
  unavailableProviderMessage = "";
  showRecognitionError();
  updateRecognitionControls();
  if (provider.value === "apple") void refreshAppleModel();
});
appleDownload.addEventListener("click", () => void refreshAppleModel(true));
recognitionButton.addEventListener("click", () => void toggleRecognition());
editor.addEventListener("input", updateControls);
sendButton.addEventListener("click", async () => {
  await transmit(editor.value.trim(), false);
  void drainAutomatic();
});
autoToggle.addEventListener("change", () => {
  if (autoToggle.checked) void startAutomatic();
  else void stopAutomatic();
});
readout.addEventListener("change", (event) => {
  if (settingsActivity || !(event.target instanceof HTMLInputElement)) return;
  const { value } = event.target;
  if (value !== "body" && value !== "author-body" && value !== "off") return;
  speechMode = value;
  localStorage.setItem("speech-mode", value);
  stopSpeech();
  showMessage(speechError);
});
speechVolume.addEventListener("input", () => {
  updateSpeechVolumeValue();
  localStorage.setItem(speechVolume.id, speechVolume.value);
});
window.addEventListener("keydown", (event) => {
  if (
    !hasGlobalShortcut &&
    event.code === "Digit9" &&
    event.shiftKey &&
    (event.metaKey || event.ctrlKey) &&
    !event.repeat
  ) {
    event.preventDefault();
    void toggleRecognition();
  }
});
const accountFocusListener = isTauri()
  ? listen("tauri://focus", () => refreshAccount(), {
      target: { kind: "Window", label: "main" },
    }).catch(() => undefined)
  : undefined;
window.addEventListener(
  "pagehide",
  () => {
    void accountFocusListener?.then((unlisten) => unlisten?.()).catch(() => undefined);
    cancelAccountCheck();
    clearTimeout(recognitionErrorTimer);
    superChatSound.close();
    void recognition.close().catch(() => undefined);
  },
  { once: true },
);

if (isTauri()) {
  const settingsVersion = element("#settings-version");
  void getVersion()
    .then((version) => showMessage(settingsVersion, `バージョン ${version}`))
    .catch(() => undefined);
  initializeScoreLamp(element("#score-lamp"));
  refreshAccount();
  void listen("toggle-recognition", () => void toggleRecognition())
    .then(() => invoke<boolean>("global_shortcut_available"))
    .then((available) => {
      hasGlobalShortcut = available;
      if (!available) shortcut.textContent = `${shortcutLabel} · この画面内`;
    })
    .catch(() => {
      shortcut.textContent = `${shortcutLabel} · この画面内`;
    });
}

updateControls();
const automaticDestinationReady = loadAutomaticDestination();
const settingsReady = initializingSettings
  ? initializeSettings().finally(() => {
      initializingSettings = false;
      updateRecognitionControls();
    })
  : Promise.resolve();
updateMicrophoneStatus();
void populateMicrophones();
void refreshAppleModel();
void settingsReady.then(() => {
  recognitionThresholdInput.disabled = false;
});
