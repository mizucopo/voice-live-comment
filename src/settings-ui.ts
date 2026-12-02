import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  acceptApiTest,
  closeSettings,
  defaultSettings,
  discardApiTest,
  loadSettings,
  resetScoreCriteria,
  saveRecognitionSettings,
  saveScoreSettings,
  setScoreEnabled,
  testApi,
  type RecognitionSettings,
  type ScoreConfig,
  type TestConfig,
  type TestResult,
} from "./app-settings.js";
import { parseScoreCriteria, scoreEndpointError, scoreSettingsError } from "./jev-score.js";

type Service = TestConfig["service"];
type ApiField = {
  key: HTMLInputElement;
  button: HTMLButtonElement;
  status: HTMLElement;
  revision: number;
  pending: number | undefined;
  accepting: boolean;
  edited: boolean;
  result: TestResult | undefined;
  error: string;
};

const services = ["google", "grok", "score"] as const;
const saveError = "設定を保存できませんでした。OSの認証情報保管も確認してください。";

function element<T extends HTMLElement>(id: string): T {
  const item = document.querySelector<T>(`#${id}`);
  if (!item) throw new Error(`Missing element: ${id}`);
  return item;
}

function apiField(service: Service): ApiField {
  return {
    key: element(`${service}-key`),
    button: element(`test-${service}`),
    status: element(`${service}-test-result`),
    revision: 0,
    pending: undefined,
    accepting: false,
    edited: false,
    result: undefined,
    error: "",
  };
}

const api = {
  google: apiField("google"),
  grok: apiField("grok"),
  score: apiField("score"),
};
const pageStatus = element("settings-status");
const credentialStatus = element("credential-status");
const recognitionKeysForm = element<HTMLFormElement>("recognition-keys");
const recognitionKeysStatus = element("recognition-keys-status");
const saveRecognitionKeysButton = element<HTMLButtonElement>("save-recognition-keys");
const recognitionStatus = element("recognition-settings-status");
const language = element<HTMLInputElement>("language");
const threshold = element<HTMLInputElement>("threshold");
const wordBoost = element<HTMLTextAreaElement>("word-boost");
const dictionary = element<HTMLTextAreaElement>("dictionary");
const scoreForm = element<HTMLFormElement>("score-form");
const scoreStatus = element("score-settings-status");
const scoreEndpoint = element<HTMLInputElement>("score-endpoint");
const scoreModel = element<HTMLInputElement>("score-model");
const scoreAuth = element<HTMLSelectElement>("score-auth");
const scoreCriteria = element<HTMLTextAreaElement>("score-criteria");
const scoreEnabled = element<HTMLInputElement>("score-enabled");
const scoreToggleHelp = element("score-toggle-help");
const scoreToggleDescription = element("score-toggle-description");
const saveScoreButton = element<HTMLButtonElement>("save-score");
const resetScoreButton = element<HTMLButtonElement>("reset-score-criteria");
const resetDialog = element<HTMLDialogElement>("reset-score-dialog");
const confirmReset = element<HTMLButtonElement>("confirm-score-reset");
const cancelReset = element<HTMLButtonElement>("cancel-score-reset");

let settings = defaultSettings();
let ready = false;
let recognitionActive = false;
let recognitionKeysSaving = false;
let scoreWriting = false;
let closing = false;
let writes = Promise.resolve();

function showStatus(target: HTMLElement, text = "", error = false): void {
  if (target.textContent !== text) target.textContent = text;
  target.hidden = !text;
  target.dataset.error = String(error);
}

function write(operation: () => Promise<void>): Promise<void> {
  const next = writes.then(operation);
  writes = next.catch(() => undefined);
  return next;
}

function scoreConfig(): ScoreConfig {
  const auth = scoreAuth.value === "none" ? "none" : "bearer";
  return {
    endpoint: scoreEndpoint.value.trim(),
    model: scoreModel.value.trim(),
    auth,
    apiKey: auth === "bearer" ? api.score.key.value.trim() : "",
    criteria: scoreCriteria.value.trim(),
  };
}

function scoreMatchesSaved(): boolean {
  const { endpoint, auth, apiKey } = scoreConfig();
  return (
    endpoint === settings.score.endpoint &&
    auth === settings.score.auth &&
    apiKey === settings.score.apiKey
  );
}

function testConfig(service: Service): TestConfig {
  if (service !== "score") return { service, apiKey: api[service].key.value.trim() };
  const { endpoint, auth, apiKey } = scoreConfig();
  return { service, endpoint, auth, apiKey };
}

function savedVerification(service: Service): TestResult | null {
  if (service === "score") return settings.score.verification;
  return service === "google"
    ? settings.recognition.googleVerification
    : settings.recognition.grokVerification;
}

function verification(service: Service): TestResult | undefined {
  const field = api[service];
  if (field.pending === field.revision) return;
  if (field.result) return field.result;
  if (field.edited) return;
  return savedVerification(service) ?? undefined;
}

function useSavedVerification(service: Service, revision: number): void {
  const field = api[service];
  if (field.revision !== revision || !savedVerification(service)) return;
  field.edited = false;
  field.result = undefined;
  field.error = "";
}

function renderApiField(service: Service): void {
  const field = api[service];
  const result = verification(service);
  const noAuth = service === "score" && scoreAuth.value === "none";
  const hasKey = Boolean(field.key.value.trim());
  const passed = result === "authenticated" || result === "connected";
  const invalidKey = hasKey && !noAuth && !passed;
  if (invalidKey) {
    field.key.setAttribute("aria-invalid", "true");
    field.key.setAttribute("aria-describedby", `${service}-key-help`);
  } else {
    field.key.removeAttribute("aria-invalid");
    field.key.removeAttribute("aria-describedby");
  }
  field.button.setAttribute(
    "aria-disabled",
    String(!ready || field.pending !== undefined || (!hasKey && !noAuth)),
  );
  const messages: Record<TestResult, string> = {
    authenticated: "接続・認証OK",
    connected: noAuth ? "接続のみ確認（認証なし）" : "接続のみ確認（認証は未確認）",
    connection_failed: "接続できません。",
    authentication_failed: "認証に失敗しました。",
    invalid_settings: "接続先またはキーを確認してください。",
    timeout: "接続がタイムアウトしました。",
  };
  const pending = field.pending === field.revision;
  showStatus(
    field.status,
    pending ? "確認中…" : field.error || (result ? messages[result] : ""),
    !pending && Boolean(field.error || (result && !passed)),
  );
}

function render(): void {
  showStatus(
    credentialStatus,
    settings.credentialError
      ? "OSの認証情報保管にアクセスできませんでした。APIキーを確認してください。"
      : "",
  );
  const blocked = !ready || recognitionActive;
  for (const field of [language, threshold, wordBoost]) {
    field.disabled = blocked;
  }
  for (const service of ["google", "grok"] as const) {
    api[service].key.disabled = blocked || api[service].accepting;
  }
  dictionary.disabled = !ready;
  saveRecognitionKeysButton.disabled = blocked || recognitionKeysSaving;

  const noAuth = scoreAuth.value === "none";
  for (const field of [scoreModel, scoreCriteria]) field.disabled = !ready;
  scoreEndpoint.disabled = scoreAuth.disabled = !ready || api.score.accepting;
  api.score.key.disabled = !ready || noAuth || api.score.accepting;
  saveScoreButton.disabled = !ready || scoreWriting;
  resetScoreButton.disabled = !ready || scoreWriting;
  for (const service of services) renderApiField(service);

  const scoreProof = verification("score");
  const canEnableScore =
    (scoreProof === "authenticated" || scoreProof === "connected") &&
    settings.score.verification !== null &&
    scoreMatchesSaved();
  scoreEnabled.checked = canEnableScore && settings.score.enabled;
  scoreEnabled.disabled =
    !ready || scoreWriting || !canEnableScore || localStorage.getItem("speech-mode") === "off";
  const showToggleHelp = ready && noAuth && !canEnableScore;
  scoreToggleDescription.hidden = !showToggleHelp;
  if (showToggleHelp) {
    scoreToggleHelp.tabIndex = 0;
    scoreToggleHelp.setAttribute("role", "group");
    scoreToggleHelp.setAttribute("aria-describedby", scoreToggleDescription.id);
  } else {
    scoreToggleHelp.removeAttribute("tabindex");
    scoreToggleHelp.removeAttribute("role");
    scoreToggleHelp.removeAttribute("aria-describedby");
  }
}

function changeApiConfig(service: Service): void {
  const field = api[service];
  if (field.pending === field.revision || field.result) {
    void write(async () => {
      try {
        await discardApiTest(service);
      } catch {
        field.error = "疎通テストの結果を更新できませんでした。";
        renderApiField(service);
      }
    });
  }
  field.revision++;
  field.edited = true;
  field.result = undefined;
  field.error = "";
  render();
}

async function runTest(service: Service): Promise<void> {
  const field = api[service];
  if (field.button.getAttribute("aria-disabled") === "true") return;
  const config = testConfig(service);
  if (config.service === "score") {
    const error = scoreEndpointError(config.endpoint);
    if (error) {
      field.error = error;
      renderApiField(service);
      return;
    }
  }

  const revision = field.revision;
  field.pending = revision;
  field.result = undefined;
  field.error = "";
  render();
  try {
    await writes;
    if (closing || field.revision !== revision) return;
    const { result, testId } = await testApi(config);
    if (closing || field.revision !== revision) return;
    await write(async () => {
      if (field.revision !== revision) return;
      field.accepting = true;
      render();
      try {
        settings = await acceptApiTest(config, testId);
        field.result = result;
      } finally {
        field.accepting = false;
      }
    });
  } catch {
    if (field.revision === revision) {
      field.edited = true;
      field.error = "疎通テストに失敗しました。時間をおいて再試行してください。";
    }
  } finally {
    field.pending = undefined;
    render();
  }
}

function recognitionConfig(): RecognitionSettings {
  const values = settings.recognition;
  return {
    language: values.language,
    threshold: values.threshold,
    wordBoost: values.wordBoost,
    dictionary: values.dictionary,
    googleKey: values.googleKey,
    grokKey: values.grokKey,
  };
}

const detailFields = { language, threshold, wordBoost, dictionary } as const;
for (const name of Object.keys(detailFields) as (keyof typeof detailFields)[]) {
  const field = detailFields[name];
  field.addEventListener("change", () => {
    const value = field.value;
    void write(async () => {
      try {
        settings = await saveRecognitionSettings({ ...recognitionConfig(), [name]: value }, false);
        showStatus(recognitionStatus);
      } catch {
        showStatus(recognitionStatus, saveError, true);
      }
      render();
    });
  });
}

recognitionKeysForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (!ready || recognitionActive || recognitionKeysSaving) return;
  const googleKey = api.google.key.value.trim();
  const grokKey = api.grok.key.value.trim();
  const googleRevision = api.google.revision;
  const grokRevision = api.grok.revision;
  recognitionKeysSaving = true;
  render();
  void write(async () => {
    try {
      settings = await saveRecognitionSettings(
        { ...recognitionConfig(), googleKey, grokKey },
        true,
      );
      useSavedVerification("google", googleRevision);
      useSavedVerification("grok", grokRevision);
      showStatus(recognitionKeysStatus, "保存しました。");
    } catch {
      showStatus(recognitionKeysStatus, saveError, true);
    } finally {
      recognitionKeysSaving = false;
      render();
    }
  });
});

for (const service of services) {
  const field = api[service];
  field.key.addEventListener("input", () => changeApiConfig(service));
  field.button.addEventListener("click", () => void runTest(service));
}

scoreEndpoint.addEventListener("input", () => {
  if (
    scoreEndpoint.value.trim() !== settings.score.endpoint &&
    api.score.key.value.trim() === settings.score.apiKey
  ) {
    api.score.key.value = "";
  }
  changeApiConfig("score");
});
scoreAuth.addEventListener("change", () => changeApiConfig("score"));

function writeScore(operation: () => Promise<void>): void {
  scoreWriting = true;
  render();
  void write(async () => {
    try {
      await operation();
    } catch {
      showStatus(scoreStatus, saveError, true);
    } finally {
      scoreWriting = false;
      render();
    }
  });
}

scoreForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (!ready || scoreWriting) return;
  const draft = scoreConfig();
  const error = scoreSettingsError({ ...draft, criteria: parseScoreCriteria(draft.criteria) });
  if (error) {
    showStatus(scoreStatus, error, true);
    return;
  }
  const revision = api.score.revision;
  writeScore(async () => {
    settings = await saveScoreSettings(draft);
    if (api.score.revision === revision) {
      api.score.key.value = settings.score.apiKey;
      useSavedVerification("score", revision);
    }
    showStatus(scoreStatus, "保存しました。");
  });
});

scoreEnabled.addEventListener("change", () => {
  if (scoreEnabled.disabled) return;
  const enabled = scoreEnabled.checked;
  writeScore(async () => {
    settings = await setScoreEnabled(enabled);
    showStatus(scoreStatus);
  });
});

resetScoreButton.addEventListener("click", () => {
  resetDialog.showModal();
  cancelReset.focus();
});
cancelReset.addEventListener("click", () => resetDialog.close());
resetDialog.addEventListener("cancel", (event) => {
  event.preventDefault();
  resetDialog.close();
});
confirmReset.addEventListener("click", () => {
  resetDialog.close();
  scoreCriteria.readOnly = true;
  writeScore(async () => {
    try {
      settings = await resetScoreCriteria();
      scoreCriteria.value = settings.score.criteria;
      showStatus(scoreStatus, "採点基準を初期値に戻しました。");
    } finally {
      scoreCriteria.readOnly = false;
    }
  });
});

async function requestClose(): Promise<void> {
  if (closing) return;
  closing = true;
  const focused = document.activeElement;
  // Moving focus commits the same change event that normally saves an edited detail field.
  if (focused instanceof HTMLElement) focused.blur();
  document.body.inert = true;
  try {
    await writes;
    await closeSettings();
  } catch {
    document.body.inert = false;
    closing = false;
    showStatus(pageStatus, "設定ウィンドウを閉じられませんでした。");
  }
}

window.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || event.isComposing || event.defaultPrevented || event.repeat) return;
  if (
    event.target instanceof HTMLSelectElement &&
    globalThis.CSS?.supports("selector(select:open)") &&
    event.target.matches("select:open")
  )
    return;
  event.preventDefault();
  if (resetDialog.open) {
    resetDialog.close();
    return;
  }
  void requestClose();
});

window.addEventListener("storage", (event) => {
  if (event.key === "speech-mode") render();
});

async function initialize(): Promise<void> {
  render();
  let observedRecognitionState = false;
  try {
    await getCurrentWindow().onCloseRequested((event) => {
      event.preventDefault();
      return requestClose();
    });
    await listen<boolean>("recognition-state", ({ payload }) => {
      observedRecognitionState = true;
      recognitionActive = payload;
      render();
    });
    settings = await loadSettings();
    if (!observedRecognitionState) recognitionActive = settings.recognitionActive;
    language.value = settings.recognition.language;
    threshold.value = settings.recognition.threshold;
    wordBoost.value = settings.recognition.wordBoost;
    dictionary.value = settings.recognition.dictionary;
    api.google.key.value = settings.recognition.googleKey;
    api.grok.key.value = settings.recognition.grokKey;
    scoreEndpoint.value = settings.score.endpoint;
    scoreModel.value = settings.score.model;
    scoreAuth.value = settings.score.auth;
    api.score.key.value = settings.score.apiKey;
    scoreCriteria.value = settings.score.criteria;
    ready = true;
    render();
  } catch {
    showStatus(pageStatus, "設定を読み込めませんでした。");
  }
}

void initialize();
