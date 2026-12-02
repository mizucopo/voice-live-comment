import {
  acceptApiTest,
  defaultSettings,
  discardApiTest,
  loadSettings,
  resetScoreCriteria,
  saveRecognitionSettings,
  saveScoreSettings,
  setScoreEnabled,
  testApi,
  unbanUser,
  type BannedUser,
  type RecognitionSettings,
  type ScoreConfig,
  type Settings,
  type TestConfig,
  type TestResult,
} from "./app-settings.js";
import { scoreCriteriaError, scoreEndpointError, scoreModelError } from "./jev-score.js";
import { isValidDictionary } from "./utils/text.js";

type Service = TestConfig["service"];
type RecognitionDetail = "language" | "threshold" | "wordBoost" | "dictionary";
type ScoreEdit = "connection" | "model" | "criteria";
type SettingsDialogHooks = {
  onOpen: () => Promise<void> | void;
  onClose: (settings: Settings | undefined) => void;
  onBannedUsers?: (users: BannedUser[]) => void;
};

const services = ["google", "grok", "score"] as const;
const AUTOSAVE_DELAY_MS = 300;
const saveError = "設定を保存できませんでした。OSの認証情報保管も確認してください。";

function element<T extends HTMLElement>(id: string): T {
  const item = document.querySelector<T>(`#${id}`);
  if (!item) throw new Error(`Missing element: ${id}`);
  return item;
}

function apiField(service: Service) {
  return {
    key: element<HTMLInputElement>(`${service}-key`),
    button: element<HTMLButtonElement>(`test-${service}`),
    status: element(`${service}-test-result`),
    revision: 0,
    pending: undefined as number | undefined,
    accepting: false,
    result: undefined as TestResult | undefined,
    error: "",
  };
}

function showStatus(target: HTMLElement, text = "", error = false): void {
  if (target.textContent !== text) target.textContent = text;
  target.hidden = !text;
  target.dataset.error = String(error);
}

function languageError(value: string): string | undefined {
  try {
    if (value.length <= 35 && Intl.getCanonicalLocales(value).length > 0) return;
  } catch {
    // The entered value is not a language tag.
  }
  return "ja-JP などの言語コードを入力してください。";
}

export function initializeSettingsDialog({
  onOpen,
  onClose,
  onBannedUsers,
}: SettingsDialogHooks): () => Promise<void> {
  const dialog = element<HTMLDialogElement>("settings-dialog");
  const closeButton = element<HTMLButtonElement>("close-settings");
  const api = {
    google: apiField("google"),
    grok: apiField("grok"),
    score: apiField("score"),
  };
  const pageStatus = element("settings-status");
  const credentialStatus = element("credential-status");
  const recognitionKeysStatus = element("recognition-keys-status");
  const recognitionStatus = element("recognition-settings-status");
  const detailFields = {
    language: element<HTMLInputElement>("language"),
    threshold: element<HTMLInputElement>("threshold"),
    wordBoost: element<HTMLTextAreaElement>("word-boost"),
    dictionary: element<HTMLTextAreaElement>("dictionary"),
  };
  const scoreStatus = element("score-settings-status");
  const scoreEndpoint = element<HTMLInputElement>("score-endpoint");
  const scoreModel = element<HTMLInputElement>("score-model");
  const scoreAuth = element<HTMLSelectElement>("score-auth");
  const scoreCriteria = element<HTMLTextAreaElement>("score-criteria");
  const scoreEnabled = element<HTMLInputElement>("score-enabled");
  const scoreToggleHelp = element("score-toggle-help");
  const scoreToggleDescription = element("score-toggle-description");
  const resetScoreButton = element<HTMLButtonElement>("reset-score-criteria");
  const resetDialog = element<HTMLDialogElement>("reset-score-dialog");
  const confirmReset = element<HTMLButtonElement>("confirm-score-reset");
  const cancelReset = element<HTMLButtonElement>("cancel-score-reset");
  const bannedUsers = element<HTMLUListElement>("banned-users");
  const bannedUsersEmpty = element("banned-users-empty");
  const bannedUsersStatus = element("banned-users-status");

  let settings = defaultSettings();
  let opening = Promise.resolve();
  let ready = false;
  let closing = false;
  let scoreActionBusy = false;
  let writes = Promise.resolve();
  let autosave: ReturnType<typeof setTimeout> | undefined;
  let saveProblems = 0;
  let scoreKeyEndpoint = "";
  const editedDetails = new Set<RecognitionDetail>();
  const editedKeys = new Set<"google" | "grok">();
  const editedScore = new Set<ScoreEdit>();
  const invalidFields = new Map<HTMLElement, string>();
  const testsToDiscard = new Set<Service>();

  function write(operation: () => Promise<void>): Promise<void> {
    const next = writes.then(operation);
    writes = next.catch(() => undefined);
    return next;
  }

  function renderBannedUsers(users: BannedUser[]): void {
    bannedUsersEmpty.hidden = users.length > 0;
    bannedUsers.replaceChildren(
      ...users.map(({ name, channelId }) => {
        const row = document.createElement("li");
        const label = document.createElement("span");
        label.textContent = `${name} - ${channelId}`;
        const remove = document.createElement("button");
        remove.type = "button";
        remove.textContent = "解除";
        remove.ariaLabel = `${name}（${channelId}）のBANを解除`;
        remove.addEventListener("click", () => {
          remove.disabled = true;
          showStatus(bannedUsersStatus);
          void write(async () => {
            try {
              settings = await unbanUser(channelId);
              onBannedUsers?.(settings.bannedUsers);
              renderBannedUsers(settings.bannedUsers);
            } catch {
              saveProblems++;
              showStatus(bannedUsersStatus, "BANを解除できませんでした。", true);
              remove.disabled = false;
            }
          });
        });
        row.append(label, remove);
        return row;
      }),
    );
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

  function savedVerification(service: Service): TestResult | undefined {
    if (service === "score") {
      return scoreMatchesSaved() ? (settings.score.verification ?? undefined) : undefined;
    }
    if (service === "google" && api.google.key.value.trim() === settings.recognition.googleKey) {
      return settings.recognition.googleVerification ?? undefined;
    }
    if (service === "grok" && api.grok.key.value.trim() === settings.recognition.grokKey) {
      return settings.recognition.grokVerification ?? undefined;
    }
  }

  function renderApiField(service: Service): void {
    const field = api[service];
    const pending = field.pending === field.revision;
    const result = pending ? undefined : (field.result ?? savedVerification(service));
    const noAuth = service === "score" && scoreAuth.value === "none";
    const hasKey = Boolean(field.key.value.trim());
    const passed = result === "authenticated" || result === "connected";
    if (hasKey && !noAuth && !passed) {
      field.key.setAttribute("aria-invalid", "true");
      field.key.setAttribute("aria-describedby", `${service}-key-help`);
    } else {
      field.key.removeAttribute("aria-invalid");
      field.key.removeAttribute("aria-describedby");
    }
    field.button.setAttribute(
      "aria-disabled",
      String(
        (field.key.disabled && !noAuth) ||
          !ready ||
          closing ||
          field.pending !== undefined ||
          (!hasKey && !noAuth),
      ),
    );
    const messages: Record<TestResult, string> = {
      authenticated: "接続・認証OK",
      connected: noAuth ? "接続のみ確認（認証なし）" : "接続のみ確認（認証は未確認）",
      connection_failed: "接続できません。",
      authentication_failed: "認証に失敗しました。",
      invalid_settings: "接続先またはキーを確認してください。",
      timeout: "接続がタイムアウトしました。",
    };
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
      settings.credentialError,
    );
    const blocked = !ready || closing;
    const recognitionBlocked = blocked || settings.recognitionActive;
    for (const field of [detailFields.language, detailFields.threshold, detailFields.wordBoost]) {
      field.disabled = recognitionBlocked;
    }
    for (const service of ["google", "grok"] as const) {
      api[service].key.disabled = recognitionBlocked || api[service].accepting;
    }
    detailFields.dictionary.disabled = blocked;

    const noAuth = scoreAuth.value === "none";
    scoreModel.disabled = scoreCriteria.disabled = blocked;
    scoreEndpoint.disabled = scoreAuth.disabled = blocked || api.score.accepting;
    api.score.key.disabled = scoreEndpoint.disabled || noAuth;
    resetScoreButton.disabled = blocked || scoreActionBusy;
    closeButton.disabled = closing;
    for (const service of services) renderApiField(service);

    const canEnableScore = settings.score.verification !== null && scoreMatchesSaved();
    scoreEnabled.checked = canEnableScore && settings.score.enabled;
    scoreEnabled.disabled =
      blocked ||
      scoreActionBusy ||
      !canEnableScore ||
      localStorage.getItem("speech-mode") === "off";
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

  function recordValidation(field: HTMLElement, error?: string): void {
    if (error) {
      saveProblems++;
      invalidFields.set(field, error);
      field.setAttribute("aria-invalid", "true");
    } else {
      invalidFields.delete(field);
      field.removeAttribute("aria-invalid");
    }
  }

  function reportSave(target: HTMLElement, fields: HTMLElement[], failed: boolean): void {
    const messages = fields.map((field) => invalidFields.get(field)).filter(Boolean);
    if (failed) {
      saveProblems++;
      messages.push(saveError);
    }
    showStatus(target, messages.join(" "), messages.length > 0);
    render();
  }

  function recognitionConfig(): RecognitionSettings {
    const { language, threshold, wordBoost, dictionary, googleKey, grokKey } = settings.recognition;
    return { language, threshold, wordBoost, dictionary, googleKey, grokKey };
  }

  function queueRecognitionSave(draft: Partial<RecognitionSettings>, keys: boolean): void {
    void write(async () => {
      let failed = false;
      const previous = recognitionConfig();
      try {
        if (
          Object.entries(draft).some(
            ([key, value]) => previous[key as keyof RecognitionSettings] !== value,
          )
        ) {
          settings = await saveRecognitionSettings({ ...previous, ...draft }, keys);
        }
      } catch {
        failed = true;
      }
      reportSave(
        keys ? recognitionKeysStatus : recognitionStatus,
        keys ? [] : Object.values(detailFields),
        failed,
      );
    });
  }

  function flushAutosave(): void {
    clearTimeout(autosave);
    autosave = undefined;
    if (editedDetails.size) {
      const draft: Partial<RecognitionSettings> = {};
      for (const name of editedDetails) {
        const field = detailFields[name];
        const value = name === "language" ? field.value.trim() : field.value;
        let error: string | undefined;
        if (name === "language") error = languageError(value);
        if (name === "threshold" && (!value || !field.validity.valid)) {
          error = "認識音量しきい値は 0〜1 の範囲で 0.01 刻みで入力してください。";
        }
        if (name === "dictionary" && !isValidDictionary(value)) {
          error = "カスタム辞書は 1 行ずつ「誤認識→正しい表記」の形式で入力してください。";
        }
        recordValidation(field, error);
        if (!error) draft[name] = value;
      }
      editedDetails.clear();
      queueRecognitionSave(draft, false);
    }

    if (editedKeys.size) {
      const draft: Partial<RecognitionSettings> = {};
      for (const service of editedKeys) draft[`${service}Key`] = api[service].key.value.trim();
      editedKeys.clear();
      queueRecognitionSave(draft, true);
    }

    if (editedScore.size) {
      const draft: Partial<ScoreConfig> = {};
      const next = scoreConfig();
      if (editedScore.has("connection")) {
        const error = scoreEndpointError(next.endpoint);
        recordValidation(scoreEndpoint, error);
        if (!error) {
          draft.endpoint = next.endpoint;
          draft.auth = next.auth;
          draft.apiKey = next.apiKey;
        }
      }
      if (editedScore.has("model")) {
        const error = scoreModelError(next.model);
        recordValidation(scoreModel, error);
        if (!error) draft.model = next.model;
      }
      if (editedScore.has("criteria")) {
        const error = scoreCriteriaError(next.criteria);
        recordValidation(scoreCriteria, error);
        if (!error) draft.criteria = next.criteria;
      }
      editedScore.clear();
      void write(async () => {
        const { endpoint, model, auth, apiKey, criteria } = settings.score;
        const previous = { endpoint, model, auth, apiKey, criteria };
        let failed = false;
        try {
          if (
            Object.entries(draft).some(
              ([key, value]) => previous[key as keyof ScoreConfig] !== value,
            )
          ) {
            settings = await saveScoreSettings({ ...previous, ...draft });
            if (draft.auth === "none" && scoreAuth.value === "none") api.score.key.value = "";
          }
        } catch {
          failed = true;
        }
        reportSave(scoreStatus, [scoreEndpoint, scoreModel, scoreCriteria], failed);
      });
    }
  }

  function scheduleAutosave(): void {
    clearTimeout(autosave);
    autosave = setTimeout(flushAutosave, AUTOSAVE_DELAY_MS);
  }

  async function discardTest(service: Service): Promise<void> {
    await discardApiTest(service);
    testsToDiscard.delete(service);
  }

  function changeApiConfig(service: Service): void {
    const field = api[service];
    if (testsToDiscard.has(service)) {
      void write(async () => {
        if (!testsToDiscard.has(service)) return;
        try {
          await discardTest(service);
        } catch {
          field.error = "疎通テストの結果を更新できませんでした。";
          renderApiField(service);
        }
      });
    }
    field.revision++;
    field.result = undefined;
    field.error = "";
    if (service === "score") editedScore.add("connection");
    else editedKeys.add(service);
    scheduleAutosave();
    render();
  }

  async function runTest(service: Service): Promise<void> {
    const field = api[service];
    if (field.button.getAttribute("aria-disabled") === "true") return;

    let config: TestConfig;
    if (service === "score") {
      const { endpoint, auth, apiKey } = scoreConfig();
      const error = scoreEndpointError(endpoint);
      if (error) {
        field.error = error;
        renderApiField(service);
        return;
      }
      config = { service, endpoint, auth, apiKey };
    } else {
      config = { service, apiKey: field.key.value.trim() };
    }

    const revision = field.revision;
    field.pending = revision;
    field.result = undefined;
    field.error = "";
    render();
    try {
      flushAutosave();
      await writes;
      if (closing || field.revision !== revision) return;
      testsToDiscard.add(service);
      const { result, testId } = await testApi(config);
      if (closing || field.revision !== revision) {
        // Discard after the response as well in case the earlier discard arrived before the probe.
        await write(() => discardTest(service));
        return;
      }
      await write(async () => {
        if (closing || field.revision !== revision) return;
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
        field.error = "疎通テストに失敗しました。時間をおいて再試行してください。";
      }
    } finally {
      if (field.pending === revision) field.pending = undefined;
      render();
    }
  }

  function onInput(field: HTMLElement, handler: () => void): void {
    const changed = () => {
      if (ready && !closing) handler();
    };
    field.addEventListener("input", (event) => {
      if (!(event instanceof InputEvent && event.isComposing)) changed();
    });
    field.addEventListener("compositionend", changed);
  }

  for (const name of Object.keys(detailFields) as RecognitionDetail[]) {
    onInput(detailFields[name], () => {
      editedDetails.add(name);
      scheduleAutosave();
    });
  }
  for (const service of services) {
    const field = api[service];
    onInput(field.key, () => {
      if (service === "score") scoreKeyEndpoint = scoreEndpoint.value.trim();
      changeApiConfig(service);
    });
    field.button.addEventListener("click", () => void runTest(service));
  }
  for (const id of ["recognition-keys", "score-form"]) {
    element(id).addEventListener("submit", (event) => event.preventDefault());
  }

  onInput(scoreEndpoint, () => {
    const endpoint = scoreEndpoint.value.trim();
    if (endpoint !== scoreKeyEndpoint) {
      api.score.key.value = endpoint === settings.score.endpoint ? settings.score.apiKey : "";
      scoreKeyEndpoint = endpoint;
    }
    changeApiConfig("score");
  });
  scoreAuth.addEventListener("change", () => {
    if (ready && !closing) changeApiConfig("score");
  });
  for (const [name, field] of [
    ["model", scoreModel],
    ["criteria", scoreCriteria],
  ] as const) {
    onInput(field, () => {
      editedScore.add(name);
      scheduleAutosave();
    });
  }

  function writeScoreAction(operation: () => Promise<void>): void {
    scoreActionBusy = true;
    render();
    void write(async () => {
      let failed = false;
      try {
        await operation();
      } catch {
        failed = true;
      } finally {
        scoreActionBusy = false;
        reportSave(scoreStatus, [scoreEndpoint, scoreModel, scoreCriteria], failed);
      }
    });
  }

  scoreEnabled.addEventListener("change", () => {
    if (scoreEnabled.disabled) return;
    const enabled = scoreEnabled.checked;
    flushAutosave();
    writeScoreAction(async () => {
      settings = await setScoreEnabled(enabled);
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
    editedScore.delete("criteria");
    flushAutosave();
    scoreCriteria.readOnly = true;
    writeScoreAction(async () => {
      try {
        settings = await resetScoreCriteria();
        scoreCriteria.value = settings.score.criteria;
        recordValidation(scoreCriteria);
      } finally {
        scoreCriteria.readOnly = false;
      }
    });
  });

  async function requestClose(): Promise<void> {
    if (!dialog.open || closing) return;
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    closing = true;
    render();
    const previousProblems = saveProblems;
    flushAutosave();
    try {
      await opening;
      await writes;
      if (saveProblems !== previousProblems) return;
      for (const service of services) api[service].revision++;
      for (const service of testsToDiscard) await discardTest(service);
      dialog.close();
      const saved = ready ? settings : undefined;
      ready = false;
      for (const service of services) api[service].key.value = "";
      onClose(saved);
    } catch {
      showStatus(pageStatus, "設定を閉じられませんでした。時間をおいて再試行してください。", true);
    } finally {
      closing = false;
      render();
    }
  }

  closeButton.addEventListener("click", () => void requestClose());
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    if (resetDialog.open) resetDialog.close();
    else void requestClose();
  });

  async function prepare(): Promise<void> {
    try {
      await onOpen();
      settings = await loadSettings();
      onBannedUsers?.(settings.bannedUsers);
      renderBannedUsers(settings.bannedUsers);
      for (const name of Object.keys(detailFields) as RecognitionDetail[]) {
        detailFields[name].value = settings.recognition[name];
      }
      api.google.key.value = settings.recognition.googleKey;
      api.grok.key.value = settings.recognition.grokKey;
      api.score.key.value = settings.score.apiKey;
      scoreEndpoint.value = settings.score.endpoint;
      scoreKeyEndpoint = settings.score.endpoint;
      scoreModel.value = settings.score.model;
      scoreAuth.value = settings.score.auth;
      scoreCriteria.value = settings.score.criteria;
      ready = true;
    } catch {
      showStatus(pageStatus, "設定を読み込めませんでした。", true);
    } finally {
      render();
    }
  }

  return async () => {
    if (dialog.open) return;
    showStatus(pageStatus);
    showStatus(recognitionStatus);
    showStatus(recognitionKeysStatus);
    showStatus(scoreStatus);
    showStatus(bannedUsersStatus);
    bannedUsers.replaceChildren();
    bannedUsersEmpty.hidden = true;
    for (const field of invalidFields.keys()) field.removeAttribute("aria-invalid");
    invalidFields.clear();
    for (const service of services) {
      api[service].result = undefined;
      api[service].error = "";
    }
    render();
    dialog.showModal();
    opening = prepare();
    await opening;
  };
}
