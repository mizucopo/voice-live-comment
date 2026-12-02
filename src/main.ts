import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import { appleModelStatus, type AppleModelStatus } from "./apple-recognition.js";
import { ChatReadout, type ChatSnapshot, type SpeechMode } from "./chat-readout.js";
import { DesktopRecognition, listMicrophones } from "./desktop-recognition.js";
import {
  DEFAULT_SCORE_CRITERIA,
  DEFAULT_SCORE_ENDPOINT,
  DEFAULT_SCORE_MODEL,
  parseScoreCriteria,
  scoreComment,
  scoreSettingsError,
  type ScoreSettings,
} from "./jev-score.js";
import { ReadoutQueue } from "./readout-queue.js";
import {
  DEFAULT_RECOGNITION_VOLUME_THRESHOLD,
  normalizeRecognitionVolumeThreshold,
} from "./recognition-volume-gate.js";
import { applyDictionary, parseDictionaryRules } from "./utils/text.js";

type Connection = { session: number; target: string };
type SendOutcome = { status: "sent" | "unknown" | "blocked"; message: string };
type AutomaticDestination = { target: string; account: string; accountPhoto: string };

const POLL_MS = 750;
const COMMENT_LENGTH = 200;
const AUTOMATIC_DESTINATION_SETTING = "automatic-destination";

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
const connectionStatus = element("#connection-status");
const targetTitle = element("#target-title");
const chatEmpty = element("#chat-empty");
const chatMessages = element<HTMLOListElement>("#chat-messages");
const microphone = element<HTMLSelectElement>("#microphone");
const refreshMics = element<HTMLButtonElement>("#refresh-mics");
const provider = element<HTMLSelectElement>("#provider");
const providerStatus = element("#provider-status");
const appleOption = element<HTMLOptionElement>('#provider option[value="apple"]');
const windowsOption = element<HTMLOptionElement>('#provider option[value="windows"]');
const appleSettings = element("#apple-settings");
const appleStatus = element("#apple-status");
const applePrivacy = element("#apple-privacy");
const appleDownload = element<HTMLButtonElement>("#apple-download");
const macDesktop = isTauri() && navigator.userAgent.includes("Macintosh");
const windowsDesktop = isTauri() && navigator.userAgent.includes("Windows");
const windowsZipReason =
  "Windows（ローカル・実験機能）には Windows のパッケージ ID が必要です。この ZIP 版では利用できません。";
let appleModel: AppleModelStatus | undefined;
let checkingAppleModel = false;
let appleModelTimer: ReturnType<typeof setTimeout> | undefined;

const apiKey = element<HTMLInputElement>("#api-key");
const language = element<HTMLInputElement>("#language");
const threshold = element<HTMLInputElement>("#threshold");
const wordBoost = element<HTMLTextAreaElement>("#word-boost");
const dictionary = element<HTMLTextAreaElement>("#dictionary");
const inputLevel = element<HTMLMeterElement>("#input-level");
const recognitionStatus = element("#recognition-status");
const recognitionButton = element<HTMLButtonElement>("#toggle-recognition");
const shortcut = element("#shortcut");
const recognitionError = element("#recognition-error");
const editor = element<HTMLTextAreaElement>("#comment");
const sendButton = element<HTMLButtonElement>("#send");
const sendStatus = element("#send-status");
const autoToggle = element<HTMLInputElement>("#automatic");
const autoStatus = element("#automatic-status");
const readout = element<HTMLFieldSetElement>("#readout");
const speechError = element("#speech-error");
const scoreEnabled = element<HTMLInputElement>("#score-enabled");
const scoreStatus = element("#score-status");
const scoreDisclosure = element("#score-disclosure");
const scoreForm = element<HTMLFormElement>("#score-form");
const scoreEndpoint = element<HTMLInputElement>("#score-endpoint");
const scoreModel = element<HTMLInputElement>("#score-model");
const scoreAuth = element<HTMLSelectElement>("#score-auth");
const scoreKey = element<HTMLInputElement>("#score-key");
const scoreCriteria = element<HTMLTextAreaElement>("#score-criteria");
const scoreSettingsStatus = element("#score-settings-status");

let connection: Connection | undefined;
let connecting = false;
let chat = new ChatReadout();
let snapshot: ChatSnapshot | undefined;
let canPost = false;
let automatic = false;
let restoreAutomaticFor = loadAutomaticDestination();
let arming = false;
let automaticRevision = 0;
let pendingSend: Connection | undefined;
let hasGlobalShortcut = false;
const pendingAutomatic: string[] = [];
const seenByTarget = new Map<string, Set<string>>();

const savedMode = localStorage.getItem("speech-mode");
let speechMode: SpeechMode =
  savedMode === "author-body" || savedMode === "off" ? savedMode : "body";
element<HTMLInputElement>(`#readout input[value="${speechMode}"]`).checked = true;

const savedSettings: [HTMLInputElement | HTMLTextAreaElement, string][] = [
  [language, "ja-JP"],
  [threshold, String(DEFAULT_RECOGNITION_VOLUME_THRESHOLD)],
  [wordBoost, ""],
  [dictionary, ""],
];
for (const [field, defaultValue] of savedSettings) {
  field.value = localStorage.getItem(field.id) ?? defaultValue;
  field.addEventListener("change", () => localStorage.setItem(field.id, field.value));
}

appleOption.hidden = !macDesktop;
windowsOption.hidden = !windowsDesktop;
provider.value = localStorage.getItem(provider.id) ?? "google";
const savedOption = provider.selectedOptions[0];
let unavailableProviderMessage = "";
if (!savedOption?.value) {
  unavailableProviderMessage = "保存した音声認識サービスを利用できません。";
} else if (savedOption.hidden) {
  unavailableProviderMessage = `この OS では、保存した ${savedOption.text} を利用できません。`;
}
if (unavailableProviderMessage || savedOption === windowsOption) provider.value = "";

scoreEnabled.checked = localStorage.getItem(scoreEnabled.id) === "true";
scoreEndpoint.value = localStorage.getItem(scoreEndpoint.id) ?? DEFAULT_SCORE_ENDPOINT;
scoreModel.value = localStorage.getItem(scoreModel.id) ?? DEFAULT_SCORE_MODEL;
scoreAuth.value = localStorage.getItem(scoreAuth.id) === "none" ? "none" : "bearer";
scoreCriteria.value = localStorage.getItem(scoreCriteria.id) ?? DEFAULT_SCORE_CRITERIA;
scoreKey.disabled = scoreAuth.value === "none";
let scoreSettings = readScoreSettings();
let speechRevision = 0;
const speechQueue = new ReadoutQueue(
  speak,
  (body) => scoreComment(scoreSettings, body),
  reportScoring,
);
showScoreDisclosure();
speechQueue.reset(scoreEnabled.checked && speechMode !== "off");

const recognition = new DesktopRecognition(
  {
    onStateChange: (state) => {
      recognitionStatus.textContent = {
        idle: "停止中",
        starting: "マイクを開いています",
        listening: "認識中",
        stopping: "停止しています",
      }[state];
      recognitionStatus.dataset.active = String(state === "listening");
      recognitionButton.textContent =
        state === "idle" || state === "stopping" ? "認識を開始" : "認識を停止";
      updateRecognitionControls();
      microphone.disabled = state !== "idle";
      apiKey.disabled = state !== "idle";
      provider.disabled = state !== "idle";
      threshold.disabled = state !== "idle";
      refreshMics.disabled = state !== "idle";
      if (state === "listening") void populateMicrophones(false);
      if (state === "idle") {
        inputLevel.value = 0;
        if (automatic || arming || restoreAutomaticFor) {
          void stopAutomatic("音声認識が停止しました。");
        }
      }
    },
    onLevel: (level) => {
      inputLevel.value = level;
    },
    onResult: (text) => {
      const result = applyDictionary(text, parseDictionaryRules(dictionary.value)).trim();
      if (!result) return;
      if (!automatic || result.length > COMMENT_LENGTH) {
        appendDraft(result);
        return;
      }
      pendingAutomatic.push(result);
      void drainAutomatic();
    },
    onError: (error) => {
      showMessage(recognitionError, errorMessage(error));
      if (provider.value === "apple") void refreshAppleModel();
    },
  },
  (url, init) => tauriFetch(url, { ...init, maxRedirections: 0 }),
);

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readScoreSettings(): ScoreSettings {
  const endpoint = scoreEndpoint.value.trim();
  const auth = scoreAuth.value === "none" ? "none" : "bearer";
  return {
    endpoint,
    auth,
    model: scoreModel.value.trim(),
    criteria: parseScoreCriteria(scoreCriteria.value),
    apiKey: auth === "bearer" ? scoreKey.value.trim() : "",
  };
}

function showScoreDisclosure(): void {
  scoreDisclosure.textContent = `混雑時は保存済みの接続先（${scoreSettings.endpoint}）にコメント本文と採点基準を送信します。API キーはアプリを閉じるまで保持します。`;
}

function reportScoring(congested: boolean, error: unknown): void {
  scoreEnabled.disabled = speechMode === "off";
  const mode = congested ? "混雑中 · スコアで選別" : "通常読み上げ";
  let detail = "";
  if (error === "timeout") detail = "採点がタイムアウトしたコメントをスキップしました。";
  else if (error === "rate_limited") detail = "採点 API の利用制限でコメントをスキップしました。";
  else if (error === "invalid_response")
    detail = "採点 API の応答が不正なコメントをスキップしました。";
  else if (
    error === "authentication" ||
    (scoreSettings.auth === "bearer" && !scoreSettings.apiKey)
  ) {
    detail = "採点 API のキーを入力して保存してください。";
  } else if (error !== undefined) detail = "採点できなかったコメントをスキップしました。";
  const status =
    scoreEnabled.checked && speechMode !== "off" ? [mode, detail].filter(Boolean).join(" · ") : "";
  if (scoreStatus.textContent !== status) showMessage(scoreStatus, status);
}

function loadAutomaticDestination(): AutomaticDestination | undefined {
  const saved = localStorage.getItem(AUTOMATIC_DESTINATION_SETTING);
  if (!saved) return;
  try {
    const value: unknown = JSON.parse(saved);
    if (!Array.isArray(value)) return;
    const [target, account, accountPhoto]: unknown[] = value;
    if (
      typeof target === "string" &&
      target &&
      typeof account === "string" &&
      typeof accountPhoto === "string" &&
      (account || accountPhoto)
    ) {
      return { target, account, accountPhoto };
    }
  } catch {
    return;
  }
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

function setConnectionStatus(message: string, active = false): void {
  connectionStatus.textContent = message;
  connectionStatus.dataset.active = String(active);
}

function updateControls(): void {
  urlInput.readOnly = connecting || !!connection;
  connectButton.disabled = connecting;
  loginButton.disabled = connecting;
  disconnectButton.hidden = !connection;
  disconnectButton.disabled = connecting;
  const targetVerified = !connecting && canPost;
  sendButton.disabled = !targetVerified || !!pendingSend || !editor.value.trim();
  autoToggle.checked = automatic || !!restoreAutomaticFor;
  autoToggle.disabled = connecting || arming || (!autoToggle.checked && !targetVerified);
  autoStatus.dataset.active = String(automatic);
  if (automatic) autoStatus.textContent = `ON · ${snapshot?.title || connection?.target || ""}`;
  else autoStatus.textContent = restoreAutomaticFor ? "ON · 投稿先の確認待ち" : "OFF";
}

async function stopAutomatic(message = ""): Promise<void> {
  const active = connection;
  const wasEnabled = automatic || arming;
  automatic = false;
  arming = false;
  restoreAutomaticFor = undefined;
  localStorage.removeItem(AUTOMATIC_DESTINATION_SETTING);
  for (const candidate of pendingAutomatic.splice(0)) appendDraft(candidate);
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
  chat = new ChatReadout();
  renderChat();
}

async function openStream(): Promise<void> {
  if (connecting) return;
  const requestedUrl = urlInput.value.trim();
  if (!requestedUrl) return;

  connecting = true;
  stopSpeech();
  if (connection) await stopAutomatic();
  connection = undefined;
  resetChat();
  updateControls();
  targetTitle.textContent = "";
  showMessage(sendStatus);
  setConnectionStatus("専用 Chrome を開いています");

  try {
    connection = await invoke<Connection>("connect_chat", { url: requestedUrl });
    if (restoreAutomaticFor && restoreAutomaticFor.target !== connection.target) {
      void stopAutomatic("配信が変わったため、自動投稿を停止しました。");
    }
    const seen = seenByTarget.get(connection.target) ?? new Set<string>();
    seenByTarget.set(connection.target, seen);
    chat = new ChatReadout(seen);
    setConnectionStatus("チャットを確認中");
    void pollChat(connection);
  } catch (error) {
    setConnectionStatus(errorMessage(error));
  } finally {
    connecting = false;
    updateControls();
  }
}

async function openLogin(): Promise<void> {
  if (connecting) return;
  connecting = true;
  stopSpeech();
  if (connection) await stopAutomatic();
  connection = undefined;
  resetChat();
  updateControls();
  targetTitle.textContent = "";
  showMessage(sendStatus);
  setConnectionStatus("ログイン用 Chrome を開いています");
  try {
    await invoke("open_login");
    setConnectionStatus("ログインしたら専用 Chrome を終了し、「接続」を押してください");
  } catch (error) {
    setConnectionStatus(errorMessage(error));
  } finally {
    connecting = false;
    updateControls();
  }
}

async function disconnect(): Promise<void> {
  const active = connection;
  if (!active || connecting) return;
  connecting = true;
  stopSpeech();
  await stopAutomatic();
  connection = undefined;
  resetChat();
  targetTitle.textContent = "";
  showMessage(sendStatus);
  setConnectionStatus("切断しています");
  updateControls();
  try {
    await invoke("disconnect_chat", { session: active.session });
    setConnectionStatus("未接続");
  } catch (error) {
    setConnectionStatus(errorMessage(error));
  } finally {
    connecting = false;
    updateControls();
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
      !next.ready ||
      (!next.identityKnown && !next.signedOut) ||
      documentChanged ||
      accountChanged ||
      loginChanged
    ) {
      stopSpeech();
    }
    snapshot = next;
    canPost = next.ready && next.canPost;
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
    const result = chat.observe(next, speechMode);
    if (result.changed) renderChat();
    speechQueue.enqueue(result.speech);
  } catch (error) {
    if (connection !== active) return;
    canPost = false;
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

function renderChat(): void {
  const nearBottom =
    chatMessages.scrollHeight - chatMessages.clientHeight - chatMessages.scrollTop < 60;
  const rows = chat.visibleMessages();
  chatEmpty.hidden = rows.length > 0;
  chatMessages.replaceChildren(
    ...rows.map((message) => {
      const row = document.createElement("li");
      row.className = "chat-row";
      row.dataset.own = String(message.own);
      const avatar = document.createElement("span");
      avatar.className = "avatar";
      avatar.ariaHidden = "true";
      avatar.textContent = message.own ? "自" : (Array.from(message.author)[0] ?? "―");
      const content = document.createElement("div");
      const author = document.createElement("span");
      author.className = "author";
      author.textContent = message.own ? `自分 · ${message.author}` : message.author;
      content.append(author);
      if (message.timestamp) {
        const time = document.createElement("span");
        time.className = "timestamp";
        time.textContent = message.timestamp;
        content.append(time);
      }
      const body = document.createElement("p");
      body.textContent = message.text;
      content.append(body);
      row.append(avatar, content);
      return row;
    }),
  );
  if (nearBottom) chatMessages.scrollTop = chatMessages.scrollHeight;
}

function stopSpeech(): void {
  speechQueue.reset(scoreEnabled.checked && speechMode !== "off");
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
    await invoke("speak_comment", { revision, text });
    if (revision === speechRevision) showMessage(speechError);
  } catch (error) {
    if (revision === speechRevision) showMessage(speechError, errorMessage(error));
  }
}

function appendDraft(text: string): void {
  editor.value = editor.value.trimEnd() ? `${editor.value.trimEnd()}\n${text}` : text;
  updateControls();
}

async function transmit(text: string, useAutomatic: boolean): Promise<boolean> {
  const active = connection;
  if (!active || connecting || !canPost || pendingSend || (useAutomatic && !automatic)) {
    return false;
  }
  if (text.length > COMMENT_LENGTH) {
    showMessage(sendStatus, `${COMMENT_LENGTH} 文字以内に編集してください。`);
    return false;
  }

  const expectedEpoch = snapshot?.epoch;
  if (!expectedEpoch) return false;

  const originalDraft = editor.value;
  pendingSend = active;
  updateControls();
  showMessage(sendStatus, "送信結果を確認しています");
  try {
    const result = await invoke<SendOutcome>("submit_comment", {
      session: active.session,
      text,
      automatic: useAutomatic,
      revision: automaticRevision,
      expectedEpoch,
    });
    if (active !== connection) return false;
    if (result.status === "sent") {
      if (!useAutomatic && editor.value === originalDraft) editor.value = "";
      showMessage(sendStatus, result.message || "送信しました。");
      return true;
    }
    await stopAutomatic(result.message);
    return false;
  } catch (error) {
    if (active === connection) await stopAutomatic(errorMessage(error));
    return false;
  } finally {
    if (pendingSend === active) pendingSend = undefined;
    updateControls();
  }
}

async function drainAutomatic(): Promise<void> {
  while (pendingAutomatic.length) {
    if (!automatic || pendingSend) return;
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
  if (!active || !verified || connecting || !canPost || arming) return;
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
      localStorage.setItem(
        AUTOMATIC_DESTINATION_SETTING,
        JSON.stringify([active.target, verified.account, verified.accountPhoto]),
      );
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

async function populateMicrophones(requestAccess: boolean): Promise<void> {
  try {
    const selected = microphone.value;
    const microphones = await listMicrophones({ requestAccess });
    microphone.replaceChildren(
      new Option("既定のマイク", ""),
      ...microphones.map(({ id, label }) => new Option(label, id)),
    );
    if (microphones.some(({ id }) => id === selected)) microphone.value = selected;
  } catch (error) {
    if (requestAccess) showMessage(recognitionError, errorMessage(error));
  }
}

function updateRecognitionControls(): void {
  if (provider.value === "apple" && appleModel?.type === "unsupported") {
    provider.value = "";
    unavailableProviderMessage = "保存した Apple（ローカル）を利用できません。";
  }
  const selected = provider.value === "apple";
  const unsupported = appleModel?.type === "unsupported";
  const needsSelection = provider.value === "";
  showMessage(
    providerStatus,
    [
      windowsDesktop ? windowsZipReason : "",
      unavailableProviderMessage,
      needsSelection ? "音声認識サービスを選び直してください。" : "",
    ]
      .filter(Boolean)
      .join(" "),
  );
  appleOption.disabled = !appleModel || unsupported;
  appleSettings.hidden = !macDesktop || (!selected && !unsupported);
  applePrivacy.hidden = !selected || unsupported;
  for (const field of [apiKey, language, wordBoost]) {
    field.hidden = selected || needsSelection;
    for (const label of field.labels ?? []) label.hidden = field.hidden;
  }
  const idle = recognition.state === "idle";
  language.disabled = !idle;
  wordBoost.disabled = !idle;
  recognitionButton.disabled =
    recognition.state === "stopping" ||
    (idle && (needsSelection || (selected && appleModel?.type !== "ready")));

  appleDownload.hidden =
    !selected || (appleModel?.type !== "downloadRequired" && appleModel?.type !== "failed");
  appleDownload.disabled = checkingAppleModel || !idle;
  appleDownload.textContent =
    appleModel?.type === "failed" ? "再試行" : "日本語モデルをダウンロード";
  if (appleModel?.type === "unsupported") {
    appleStatus.textContent = appleModel.reason;
  } else {
    const labels = {
      downloadRequired: "日本語モデルのダウンロードが必要です。",
      downloading: "日本語モデルをダウンロード中…",
      ready: "日本語 · モデル準備完了",
      failed: "日本語モデルを準備できませんでした。通信環境を確認して再試行してください。",
    };
    appleStatus.textContent = appleModel ? labels[appleModel.type] : "日本語モデルを確認中…";
  }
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

async function toggleRecognition(): Promise<void> {
  if (recognition.state === "stopping") return;
  if (recognition.state !== "idle") {
    void stopAutomatic("認識を停止しました。");
    try {
      await recognition.stop();
    } catch (error) {
      showMessage(recognitionError, errorMessage(error));
    }
    return;
  }
  const selectedProvider = provider.value;
  if (
    selectedProvider !== "google" &&
    selectedProvider !== "grok" &&
    selectedProvider !== "apple"
  ) {
    return;
  }
  if (selectedProvider === "apple" && (!macDesktop || appleModel?.type !== "ready")) return;
  const key = selectedProvider === "apple" ? "" : apiKey.value.trim();
  if (selectedProvider !== "apple" && !key) {
    showMessage(recognitionError, "選択した音声認識サービスの API キーを入力してください。");
    apiKey.focus();
    return;
  }
  showMessage(recognitionError);
  try {
    await recognition.start({
      provider: selectedProvider,
      apiKey: key,
      language: language.value.trim() || "ja-JP",
      recognitionVolumeThreshold: normalizeRecognitionVolumeThreshold(threshold.valueAsNumber),
      boostPhrases: wordBoost.value
        .split("\n")
        .map((word) => word.trim())
        .filter(Boolean),
      deviceId: microphone.value,
    });
  } catch (error) {
    showMessage(recognitionError, errorMessage(error));
  }
}

const shortcutLabel = navigator.userAgent.includes("Mac") ? "⌘ + Shift + 9" : "Ctrl + Shift + 9";
shortcut.textContent = shortcutLabel;

connectionForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void openStream();
});
disconnectButton.addEventListener("click", () => void disconnect());
loginButton.addEventListener("click", () => void openLogin());
refreshMics.addEventListener("click", () => void populateMicrophones(true));
provider.addEventListener("change", () => {
  const option = provider.selectedOptions[0];
  if (!option || option.disabled || option.hidden) return;
  localStorage.setItem(provider.id, option.value);
  unavailableProviderMessage = "";
  apiKey.value = "";
  showMessage(recognitionError);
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
  const value = (event.target as HTMLInputElement).value;
  if (value !== "body" && value !== "author-body" && value !== "off") return;
  speechMode = value;
  localStorage.setItem("speech-mode", value);
  stopSpeech();
  showMessage(speechError);
});
scoreEnabled.addEventListener("change", () => {
  localStorage.setItem(scoreEnabled.id, String(scoreEnabled.checked));
  speechQueue.configure(scoreEnabled.checked && speechMode !== "off");
});
scoreAuth.addEventListener("change", () => {
  scoreKey.disabled = scoreAuth.value === "none";
});
scoreEndpoint.addEventListener("input", () => {
  if (
    scoreEndpoint.value.trim() !== scoreSettings.endpoint &&
    scoreKey.value === scoreSettings.apiKey
  ) {
    scoreKey.value = "";
  }
});
scoreForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const settings = readScoreSettings();
  const error = scoreSettingsError(settings);
  if (error) {
    showMessage(scoreSettingsStatus, error);
    return;
  }
  scoreSettings = settings;
  for (const field of [scoreEndpoint, scoreModel, scoreAuth, scoreCriteria]) {
    localStorage.setItem(field.id, field.value.trim());
  }
  scoreKey.value = settings.apiKey;
  showScoreDisclosure();
  if (scoreEnabled.checked && speechMode !== "off") speechQueue.configure(true);
  showMessage(scoreSettingsStatus, "保存しました。");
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

if (isTauri()) {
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
void populateMicrophones(false);
updateRecognitionControls();
void refreshAppleModel();
