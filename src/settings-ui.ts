import {
  acceptApiTest,
  defaultSettings,
  discardApiTest,
  loadBannedUserAvatar,
  loadSettings,
  resetScoreCriteria,
  saveRecognitionSettings,
  saveScoreSettings,
  scoringApiKey,
  selectScoreEngine,
  setScoreEnabled,
  testApi,
  unbanUser,
  type BannedUser,
  type BanSettings,
  type RecognitionSettings,
  type ScoreUpdate,
  type ScoreEngine,
  type Settings,
  type TestConfig,
  type TestResult,
} from "./app-settings.js";
import { createApiKeyField, createHelp, mountGui } from "./lib/tauri-gui.js";
import { scoreCriteriaError } from "./jev-score.js";
import {
  formatRecognitionVolumeThreshold,
  thresholdFromDisplay,
} from "./recognition-volume-gate.js";
import { isValidDictionary } from "./utils/text.js";

type Service = TestConfig["service"];
type RecognitionService = "gemini-live" | "grok";
type RecognitionDetail = "language" | "threshold" | "wordBoost" | "dictionary";
type ScoreEdit = "key" | "criteria";
type SettingsDialogHooks = {
  version: string;
  onOpen: () => Promise<void> | void;
  onClose: (settings: Settings | undefined) => void;
  onRecognitionOptionsChanged?: (
    settings: Settings["recognition"] | undefined,
    blocked: boolean,
  ) => void;
  onRecognitionLogChanged?: (enabled: boolean) => void;
  onBansChanged?: (settings: BanSettings) => void;
};

const services = ["gemini-live", "grok", "gemini", "openai"] as const;
const AUTOSAVE_DELAY_MS = 300;
const saveError = "設定を保存できませんでした。OSの認証情報保管も確認してください。";

function element<T extends HTMLElement>(id: string): T {
  const item = document.querySelector<T>(`#${id}`);
  if (!item) throw new Error(`Missing element: ${id}`);
  return item;
}

async function showBannedUserAvatar(slot: HTMLElement, channelId: string): Promise<void> {
  try {
    const bytes = await loadBannedUserAvatar(channelId);
    const data = Array.isArray(bytes) ? bytes : new Uint8Array(bytes);
    const base64 = btoa(Array.from(data, (byte) => String.fromCharCode(byte)).join(""));
    const image = new Image();
    image.alt = "";
    image.src = `data:image/png;base64,${base64}`;
    await image.decode();
    if (slot.isConnected) slot.append(image);
  } catch {
    // The initial remains visible when the local image is missing or unreadable.
  }
}

const testFailures: Record<Exclude<TestResult, "authenticated">, string> = {
  connection_failed: "接続できません。",
  authentication_failed: "認証に失敗しました。",
  invalid_settings: "接続先またはキーを確認してください。",
  timeout: "接続がタイムアウトしました。",
  rate_limited: "API の利用制限に達しました。時間をおいて再試行してください。",
};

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
  version,
  onOpen,
  onClose,
  onRecognitionOptionsChanged,
  onRecognitionLogChanged,
  onBansChanged,
}: SettingsDialogHooks) {
  const sections = element("settings");
  const gui = mountGui({
    main: document.querySelector("main")!,
    header: document.querySelector(".connection-settings")!,
    settings: sections,
    version,
  });
  const dialog = gui.settingsDialog!;
  const settingsButton = gui.settingsButton!;
  const closeButton = dialog.querySelector<HTMLButtonElement>(".gui-close")!;
  dialog.id = "settings-dialog";
  settingsButton.id = "open-settings";
  settingsButton.title = "設定";
  settingsButton.setAttribute("aria-haspopup", "dialog");
  settingsButton.setAttribute("aria-controls", dialog.id);
  closeButton.id = "close-settings";
  sections.hidden = false;
  if (!version) dialog.querySelector<HTMLElement>(".gui-version")!.hidden = true;
  for (const note of sections.querySelectorAll<HTMLElement>("[data-help]")) {
    const help = createHelp(note.textContent.trim(), note.dataset.help);
    const toggle = note.parentElement?.querySelector('[role="switch"]');
    toggle?.setAttribute("aria-describedby", help.querySelector('[role="tooltip"]')!.id);
    note.replaceWith(help);
  }

  function apiField(service: Service, id: string, label: string, name: string, help = "") {
    const field = createApiKeyField({
      id,
      label,
      help,
      test: () => runTest(service),
    });
    const button = field.element.querySelector<HTMLButtonElement>(".gui-key-row button")!;
    button.id = `test-${service}`;
    button.setAttribute("aria-label", `${name} の疎通テスト`);
    if (service === "gemini") {
      field.input.disabled = true;
      field.input.readOnly = true;
    } else {
      field.input.autocapitalize = "off";
      field.input.placeholder = "APIキーを入力";
    }
    return {
      ...field,
      button,
      status: field.element.querySelector<HTMLElement>('[role="status"]')!,
      revision: 0,
      pending: false,
      accepting: false,
      failure: "",
    };
  }

  const api = {
    "gemini-live": apiField(
      "gemini-live",
      "gemini-key",
      "Gemini API キー",
      "Gemini Transcribe Live 1",
      "Gemini Transcribe Live 1 と Gemini Decision 2 で共用します。疎通テストは個別に実行します。",
    ),
    grok: apiField(
      "grok",
      "grok-key",
      "Grok STT API キー",
      "Grok STT",
      "疎通テストに合格するまで、このAPIは有効になりません。",
    ),
    gemini: apiField("gemini", "score-gemini-key", "Gemini API キーを共用", "Gemini Decision 2"),
    openai: apiField(
      "openai",
      "openai-key",
      "OpenAI API キー",
      "GPT-6 Luna Decisions",
      "疎通テストに合格するまで、このAPIは有効になりません。",
    ),
  };
  const pageStatus = element("settings-status");
  const credentialStatus = element("credential-status");
  const recognitionKeysStatus = element("recognition-keys-status");
  const recognitionStatus = element("recognition-settings-status");
  const logToggle = element<HTMLInputElement>("showRecognitionLog");
  const detailFields = {
    language: element<HTMLInputElement>("language"),
    threshold: element<HTMLInputElement>("threshold"),
    wordBoost: element<HTMLTextAreaElement>("word-boost"),
    dictionary: element<HTMLTextAreaElement>("dictionary"),
  };
  const scoreStatus = element("score-settings-status");
  const scoreConnectionStatus = element("score-connection-status");
  const scoreEngine = element<HTMLSelectElement>("score-engine");
  const geminiScoreFields = element("score-gemini-fields");
  const openaiScoreFields = element("score-openai-fields");
  recognitionKeysStatus.before(api["gemini-live"].element, api.grok.element);
  geminiScoreFields.append(api.gemini.element);
  openaiScoreFields.append(api.openai.element);
  const scoreCriteria = element<HTMLTextAreaElement>("score-criteria");
  const scoreEnabled = element<HTMLInputElement>("score-enabled");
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
  let switchingEngine = false;
  let writes = Promise.resolve();
  let autosave: ReturnType<typeof setTimeout> | undefined;
  let saveProblems = 0;
  let logRevision = 0;
  const editedDetails = new Set<RecognitionDetail>();
  const editedKeys = new Set<RecognitionService>();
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
      ...users.map(({ name, channelId, hasAvatar, commentPreview }) => {
        const row = document.createElement("li");
        const avatar = document.createElement("span");
        avatar.className = "avatar";
        avatar.ariaHidden = "true";
        avatar.textContent = Array.from(name)[0] ?? "―";
        if (hasAvatar) void showBannedUserAvatar(avatar, channelId);
        const label = document.createElement("span");
        const author = document.createElement("strong");
        author.textContent = name;
        const channel = document.createElement("small");
        channel.textContent = channelId;
        const comment = document.createElement("small");
        comment.className = "ban-comment";
        comment.textContent = commentPreview ? `コメント: ${commentPreview}` : "コメントの記録なし";
        label.append(author, channel, comment);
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
              onBansChanged?.(settings);
              renderBannedUsers(settings.bannedUsers);
            } catch {
              saveProblems++;
              showStatus(bannedUsersStatus, "BANを解除できませんでした。", true);
              remove.disabled = false;
            }
          });
        });
        row.append(avatar, label, remove);
        return row;
      }),
    );
  }

  function enteredKey(service: Service): string {
    return api[service === "gemini" ? "gemini-live" : service].input.value.trim();
  }

  function scoreMatchesSaved(): boolean {
    return enteredKey(settings.score.engine) === scoringApiKey(settings);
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
    onRecognitionOptionsChanged?.(ready ? settings.recognition : undefined, recognitionBlocked);
    for (const field of [detailFields.language, detailFields.threshold, detailFields.wordBoost]) {
      field.disabled = recognitionBlocked;
    }
    api.grok.input.disabled = recognitionBlocked || api.grok.accepting;
    api["gemini-live"].input.disabled =
      recognitionBlocked || api["gemini-live"].accepting || api.gemini.accepting;
    detailFields.dictionary.disabled = blocked;
    logToggle.disabled = blocked;

    const { engine } = settings.score;
    const scoreBlocked = blocked || switchingEngine;
    scoreEngine.disabled = scoreBlocked || api[engine].accepting;
    geminiScoreFields.hidden = engine !== "gemini";
    openaiScoreFields.hidden = engine !== "openai";
    api.openai.input.disabled = scoreEngine.disabled || openaiScoreFields.hidden;
    // A placeholder cannot be selected or copied. The field itself always stays empty.
    api.gemini.input.placeholder = ready && settings.recognition.geminiKey ? "••••••••••••" : "";
    scoreCriteria.disabled = scoreBlocked;
    resetScoreButton.disabled = scoreBlocked || scoreActionBusy;
    closeButton.disabled = closing;
    for (const service of services) {
      const field = api[service];
      const unavailable =
        service === "gemini"
          ? scoreBlocked || engine !== "gemini" || field.accepting
          : field.input.disabled;
      // Rust accepts only one in-flight probe per service, even after an edit.
      field.button.disabled = unavailable || field.pending || !enteredKey(service);
    }

    const canEnableScore = settings.score.verification === "authenticated" && scoreMatchesSaved();
    scoreEnabled.checked = canEnableScore && settings.score.enabled;
    scoreEnabled.disabled =
      scoreBlocked ||
      scoreActionBusy ||
      !canEnableScore ||
      localStorage.getItem("speech-mode") === "off";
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

  function queueRecognitionSave(draft: Partial<RecognitionSettings>, keys: boolean): void {
    const revision = logRevision;
    void write(async () => {
      let failed = false;
      const previous = settings.recognition;
      try {
        if (
          Object.entries(draft).some(
            ([key, value]) => previous[key as keyof RecognitionSettings] !== value,
          )
        ) {
          const { language, threshold, wordBoost, dictionary, showRecognitionLog } = previous;
          settings = await saveRecognitionSettings(
            { language, threshold, wordBoost, dictionary, showRecognitionLog, ...draft },
            keys,
          );
        }
      } catch {
        failed = true;
        if (draft.showRecognitionLog !== undefined && revision === logRevision) {
          logToggle.checked = previous.showRecognitionLog;
          onRecognitionLogChanged?.(logToggle.checked);
        }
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
          error = "認識音量しきい値は 0.00〜2.00 の範囲で 0.01 刻みで入力してください。";
        }
        if (name === "dictionary" && !isValidDictionary(value)) {
          error = "カスタム辞書は 1 行ずつ「誤認識→正しい表記」の形式で入力してください。";
        }
        recordValidation(field, error);
        if (!error) {
          draft[name] = name === "threshold" ? String(thresholdFromDisplay(Number(value))) : value;
        }
      }
      editedDetails.clear();
      queueRecognitionSave(draft, false);
    }

    if (editedKeys.size) {
      const draft: Partial<RecognitionSettings> = {};
      for (const service of editedKeys) {
        draft[service === "gemini-live" ? "geminiKey" : "grokKey"] = enteredKey(service);
      }
      editedKeys.clear();
      queueRecognitionSave(draft, true);
    }

    if (editedScore.size) {
      const edits = [...editedScore];
      const { engine } = settings.score;
      const draft: Partial<ScoreUpdate> = {};
      if (editedScore.has("key")) draft.apiKey = enteredKey("openai");
      if (editedScore.has("criteria")) {
        const criteria = scoreCriteria.value.trim();
        const error = scoreCriteriaError(criteria);
        recordValidation(scoreCriteria, error);
        if (!error) draft.criteria = criteria;
      }
      editedScore.clear();
      void write(async () => {
        const previous = settings.score;
        let failed = false;
        try {
          if (previous.engine !== engine) throw new Error("Scoring engine changed");
          if (
            (draft.apiKey !== undefined && draft.apiKey !== previous.apiKey) ||
            (draft.criteria !== undefined && draft.criteria !== previous.criteria)
          ) {
            settings = await saveScoreSettings({ engine, criteria: previous.criteria, ...draft });
          }
        } catch {
          failed = true;
          for (const edit of edits) editedScore.add(edit);
        }
        if (edits.includes("key")) reportSave(scoreConnectionStatus, [], failed);
        if (edits.includes("criteria")) reportSave(scoreStatus, [scoreCriteria], failed);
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

  function invalidateTest(service: Service): void {
    const field = api[service];
    if (testsToDiscard.has(service)) {
      void write(async () => {
        if (!testsToDiscard.has(service)) return;
        try {
          await discardTest(service);
        } catch {
          showStatus(pageStatus, "疎通テストの結果を更新できませんでした。", true);
        }
      });
    }
    field.revision++;
  }

  function changeApiKey(service: Exclude<Service, "gemini">): void {
    invalidateTest(service);
    if (!enteredKey(service)) api[service].setValue("");
    api[service].failure = "";
    if (service === "gemini-live") {
      invalidateTest("gemini");
      api.gemini.failure = "";
      api.gemini.setValue("");
    }
    if (service === "gemini-live" || service === "grok") editedKeys.add(service);
    else editedScore.add("key");
    scheduleAutosave();
    render();
  }

  async function runTest(service: Service): Promise<string | null> {
    const field = api[service];
    const config: TestConfig = { service, apiKey: enteredKey(service) };
    const revision = field.revision;
    const current = () =>
      !closing && field.revision === revision && enteredKey(service) === config.apiKey;
    const cancelled = "設定が変更されました。";
    field.pending = true;
    field.failure = "";
    render();
    try {
      flushAutosave();
      await writes;
      if (!current()) return cancelled;
      testsToDiscard.add(service);
      const { result, testId } = await testApi(config);
      if (!current()) {
        // An earlier discard may have arrived before the probe.
        await write(() => discardTest(service));
        return cancelled;
      }
      // A close request can still be rejected by validation of another setting.
      // Keep the result if the backend has already accepted this probe.
      let outcome: string | null = cancelled;
      await write(async () => {
        if (!current()) return;
        field.accepting = true;
        render();
        try {
          settings = await acceptApiTest(config, testId);
          outcome = result === "authenticated" ? null : testFailures[result];
        } finally {
          field.accepting = false;
        }
      });
      return outcome;
    } catch {
      return current() ? "時間をおいて再試行してください。" : cancelled;
    } finally {
      field.pending = false;
      render();
    }
  }

  function onInput(field: HTMLInputElement | HTMLTextAreaElement, handler: () => void): void {
    const changed = () => {
      if (ready && !closing && !field.disabled) handler();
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
  logToggle.addEventListener("change", () => {
    if (logToggle.disabled) return;
    logRevision++;
    onRecognitionLogChanged?.(logToggle.checked);
    queueRecognitionSave({ showRecognitionLog: logToggle.checked }, false);
  });
  for (const service of ["gemini-live", "grok", "openai"] as const) {
    onInput(api[service].input, () => changeApiKey(service));
  }
  for (const id of ["recognition-keys", "score-form"]) {
    element(id).addEventListener("submit", (event) => event.preventDefault());
  }

  onInput(scoreCriteria, () => {
    editedScore.add("criteria");
    scheduleAutosave();
  });

  function showScoreConnection(): void {
    const { engine, apiKey, verification } = settings.score;
    scoreEngine.value = engine;
    const { status, failure } = api[engine];
    const verified = !failure && verification === "authenticated";
    api.openai.setValue(engine === "openai" ? apiKey : "", verified);
    // The shared field never has a value. Restore its independent result and
    // retain a failed probe's reason when switching back to either engine.
    api.gemini.setValue("");
    if (failure) {
      status.dataset.state = "failed";
      status.textContent = failure;
    } else if (engine === "gemini" && verified && scoreMatchesSaved()) {
      status.dataset.state = "verified";
      status.textContent = "疎通テストに成功しました。";
    }
  }

  scoreEngine.addEventListener("change", () => {
    const engine = scoreEngine.value as ScoreEngine;
    if (scoreEngine.disabled || engine === settings.score.engine) return;
    const previous = api[settings.score.engine];
    previous.failure =
      previous.status.dataset.state === "failed" ? previous.status.textContent : "";
    invalidateTest(settings.score.engine);
    if (previous.pending) previous.setValue(previous.input.value);
    switchingEngine = true;
    flushAutosave();
    render();
    void write(async () => {
      if (editedScore.size > 0 || invalidFields.has(scoreCriteria)) {
        scoreEngine.value = settings.score.engine;
        switchingEngine = false;
        render();
        return;
      }
      let failed = false;
      try {
        settings = await selectScoreEngine(engine);
        showScoreConnection();
      } catch {
        scoreEngine.value = settings.score.engine;
        failed = true;
      } finally {
        switchingEngine = false;
        reportSave(scoreConnectionStatus, [], failed);
      }
    });
  });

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
        reportSave(scoreStatus, [scoreCriteria], failed);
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
      for (const service of services) api[service].setValue("");
      onClose(saved);
    } catch {
      showStatus(pageStatus, "設定を閉じられませんでした。時間をおいて再試行してください。", true);
    } finally {
      closing = false;
      render();
    }
  }

  // Defer the shared button's synchronous close until autosave has finished.
  closeButton.addEventListener(
    "click",
    (event) => {
      event.stopImmediatePropagation();
      void requestClose();
    },
    { capture: true },
  );
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    if (resetDialog.open) resetDialog.close();
    else void requestClose();
  });

  async function prepare(): Promise<void> {
    try {
      await onOpen();
      settings = await loadSettings();
      onBansChanged?.(settings);
      renderBannedUsers(settings.bannedUsers);
      for (const name of Object.keys(detailFields) as RecognitionDetail[]) {
        const value = settings.recognition[name];
        detailFields[name].value =
          name === "threshold" ? formatRecognitionVolumeThreshold(Number.parseFloat(value)) : value;
      }
      const { geminiKey, geminiLiveVerification, grokKey, grokVerification } = settings.recognition;
      api["gemini-live"].setValue(geminiKey, geminiLiveVerification === "authenticated");
      api.grok.setValue(grokKey, grokVerification === "authenticated");
      logToggle.checked = settings.recognition.showRecognitionLog;
      showScoreConnection();
      scoreCriteria.value = settings.score.criteria;
      ready = true;
    } catch {
      showStatus(pageStatus, "設定を読み込めませんでした。", true);
    } finally {
      render();
    }
  }

  settingsButton.addEventListener("click", () => {
    dialog.scrollTop = 0;
    showStatus(pageStatus);
    showStatus(recognitionStatus);
    showStatus(recognitionKeysStatus);
    showStatus(scoreStatus);
    showStatus(scoreConnectionStatus);
    showStatus(bannedUsersStatus);
    bannedUsers.replaceChildren();
    bannedUsersEmpty.hidden = true;
    for (const field of invalidFields.keys()) field.removeAttribute("aria-invalid");
    invalidFields.clear();
    for (const service of services) api[service].failure = "";
    render();
    opening = prepare();
  });
  return gui;
}
