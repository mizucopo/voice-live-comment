import {
  acceptApiTest,
  defaultSettings,
  discardApiTest,
  loadBannedUserAvatar,
  loadSettings,
  resetScoreCriteria,
  saveRecognitionSettings,
  saveScoreSettings,
  selectScoreEngine,
  setScoreEnabled,
  testApi,
  unbanUser,
  type BannedUser,
  type BanSettings,
  type RecognitionSettings,
  type ScoreConfig,
  type ScoreEngine,
  type Settings,
  type TestConfig,
  type TestResult,
} from "./app-settings.js";
import { scoreCriteriaError, scoreEndpointError, scoreModelError } from "./jev-score.js";
import {
  formatRecognitionVolumeThreshold,
  thresholdFromDisplay,
} from "./recognition-volume-gate.js";
import { isValidDictionary } from "./utils/text.js";

type Service = TestConfig["service"];
type RecognitionService = "gemini-live" | "grok";
type ScoreService = Exclude<Service, RecognitionService>;
type RecognitionDetail = "language" | "threshold" | "wordBoost" | "dictionary";
type ScoreEdit = "connection" | "key" | "model" | "criteria";
type SettingsDialogHooks = {
  onOpen: () => Promise<void> | void;
  onClose: (settings: Settings | undefined) => void;
  onRecognitionOptionsChanged?: (
    settings: Settings["recognition"] | undefined,
    blocked: boolean,
  ) => void;
  onRecognitionLogChanged?: (enabled: boolean) => void;
  onBansChanged?: (settings: BanSettings) => void;
};

const recognitionServices = ["gemini-live", "grok"] as const;
const scoreServices = { typesafe: "score", gemini: "gemini", openai: "openai" } as const;
const services = [...recognitionServices, ...Object.values(scoreServices)];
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

function apiField(service: Service, keyId = `${service}-key`) {
  return {
    key: element<HTMLInputElement>(keyId),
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
  onRecognitionOptionsChanged,
  onRecognitionLogChanged,
  onBansChanged,
}: SettingsDialogHooks): () => Promise<void> {
  const dialog = element<HTMLDialogElement>("settings-dialog");
  const closeButton = element<HTMLButtonElement>("close-settings");
  const api = {
    "gemini-live": apiField("gemini-live", "gemini-key"),
    grok: apiField("grok"),
    score: apiField("score"),
    gemini: apiField("gemini"),
    openai: apiField("openai"),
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
  const scoreEngineField = element("score-engine-field");
  const typeSafeFields = element("score-typesafe-fields");
  const typeSafeKeyField = element("score-key-field");
  const cloudScoreFields = {
    gemini: element("score-gemini-fields"),
    openai: element("score-openai-fields"),
  };
  const scoreEndpoint = element<HTMLInputElement>("score-endpoint");
  const scoreModel = element<HTMLInputElement>("score-model");
  const scoreAuth = element<HTMLSelectElement>("score-auth");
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
  let scoreKeyEndpoint = "";
  let scoreKeyDraft: { endpoint: string; value: string } | undefined;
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

  function currentScoreService(): ScoreService {
    return scoreServices[settings.score.engine];
  }

  function savedScoreConfig(): ScoreConfig {
    const { engine, endpoint, model, auth, apiKey, criteria } = settings.score;
    return { engine, endpoint, model, auth, apiKey, criteria };
  }

  function scoreConfig(): ScoreConfig {
    const saved = savedScoreConfig();
    const service = currentScoreService();
    const criteria = scoreCriteria.value.trim();
    if (service !== "score") {
      return { ...saved, apiKey: api[service].key.value.trim(), criteria };
    }
    const auth = scoreAuth.value === "none" ? "none" : "bearer";
    const endpoint = scoreEndpoint.value.trim();
    return {
      engine: saved.engine,
      endpoint,
      model: scoreModel.value.trim(),
      auth,
      apiKey: endpoint === scoreKeyEndpoint ? api.score.key.value.trim() : "",
      criteria,
    };
  }

  function scoreMatchesSaved(): boolean {
    const { endpoint, model, auth, apiKey } = scoreConfig();
    return (
      endpoint === settings.score.endpoint &&
      model === settings.score.model &&
      auth === settings.score.auth &&
      apiKey === settings.score.apiKey
    );
  }

  function savedVerification(service: Service): TestResult | undefined {
    if (service === currentScoreService()) {
      return scoreMatchesSaved() ? (settings.score.verification ?? undefined) : undefined;
    }
    if (
      service === "gemini-live" &&
      api.gemini.key.value.trim() === settings.recognition.geminiKey
    ) {
      return settings.recognition.geminiLiveVerification ?? undefined;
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
    const passed =
      result === "authenticated" || (service !== "gemini-live" && result === "connected");
    if (service !== "gemini") {
      if (hasKey && !noAuth && !passed) {
        field.key.setAttribute("aria-invalid", "true");
        field.key.setAttribute("aria-describedby", `${service}-key-help`);
      } else {
        field.key.removeAttribute("aria-invalid");
        field.key.removeAttribute("aria-describedby");
      }
    }
    field.button.setAttribute(
      "aria-disabled",
      String(
        (service === "gemini"
          ? currentScoreService() !== "gemini" || switchingEngine || field.accepting
          : noAuth
            ? scoreEndpoint.disabled
            : field.key.disabled) ||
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
      rate_limited: "API の利用制限に達しました。時間をおいて再試行してください。",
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
    onRecognitionOptionsChanged?.(ready ? settings.recognition : undefined, recognitionBlocked);
    for (const field of [detailFields.language, detailFields.threshold, detailFields.wordBoost]) {
      field.disabled = recognitionBlocked;
    }
    api.grok.key.disabled = recognitionBlocked || api.grok.accepting;
    api.gemini.key.disabled =
      recognitionBlocked || api["gemini-live"].accepting || api.gemini.accepting;
    detailFields.dictionary.disabled = blocked;
    logToggle.disabled = blocked;

    const activeScoreService = currentScoreService();
    const scoreBlocked = blocked || switchingEngine;
    const connectionBlocked = scoreBlocked || api[activeScoreService].accepting;
    const typeSafe = activeScoreService === "score";
    scoreEngine.disabled = connectionBlocked;
    scoreEngineField.classList.toggle("settings-full-width", typeSafe);
    typeSafeFields.hidden = !typeSafe;
    const typeSafeBlocked = connectionBlocked || !typeSafe;
    scoreEndpoint.disabled = typeSafeBlocked;
    scoreModel.disabled = typeSafeBlocked;
    scoreAuth.disabled = typeSafeBlocked;
    typeSafeKeyField.hidden = scoreAuth.value === "none";
    api.score.key.disabled = scoreEndpoint.disabled || typeSafeKeyField.hidden;
    for (const cloud of ["gemini", "openai"] as const) {
      const inactive = activeScoreService !== cloud;
      cloudScoreFields[cloud].hidden = inactive;
      if (cloud === "openai") api.openai.key.disabled = connectionBlocked || inactive;
    }
    scoreCriteria.disabled = scoreBlocked;
    resetScoreButton.disabled = scoreBlocked || scoreActionBusy;
    closeButton.disabled = closing;
    for (const service of services) renderApiField(service);

    const canEnableScore = settings.score.verification !== null && scoreMatchesSaved();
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
        draft[service === "gemini-live" ? "geminiKey" : "grokKey"] = api[service].key.value.trim();
      }
      editedKeys.clear();
      queueRecognitionSave(draft, true);
    }

    if (editedScore.size) {
      const edits = [...editedScore];
      const draft: Partial<ScoreConfig> = {};
      const next = scoreConfig();
      const keyRevision = api.score.revision;
      const keyDraft = scoreKeyDraft;
      const connectionEdited = edits.some((edit) => edit !== "criteria");
      const criteriaEdited = editedScore.has("criteria");
      if (editedScore.has("connection") || editedScore.has("key")) {
        const error = next.engine === "typesafe" ? scoreEndpointError(next.endpoint) : undefined;
        if (next.engine === "typesafe") recordValidation(scoreEndpoint, error);
        if (!error) {
          draft.endpoint = next.endpoint;
          draft.auth = next.auth;
          if (
            editedScore.has("key") &&
            (next.engine !== "typesafe" || next.endpoint === scoreKeyEndpoint)
          ) {
            draft.apiKey = next.apiKey;
          }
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
        const previous = savedScoreConfig();
        let failed = false;
        try {
          if (previous.engine !== next.engine) throw new Error("Scoring engine changed");
          if (
            (draft.apiKey !== undefined && next.endpoint !== previous.endpoint) ||
            Object.entries(draft).some(
              ([key, value]) => previous[key as keyof ScoreConfig] !== value,
            )
          ) {
            const { engine, endpoint, model, auth, criteria } = previous;
            settings = await saveScoreSettings({
              engine,
              endpoint,
              model,
              auth,
              criteria,
              ...draft,
            });
            if (
              next.engine === "typesafe" &&
              draft.endpoint !== undefined &&
              !editedScore.has("key") &&
              api.score.revision === keyRevision &&
              scoreKeyEndpoint === settings.score.endpoint &&
              api.score.key.value.trim() !== settings.score.apiKey
            ) {
              api.score.key.value = settings.score.apiKey;
              invalidateTest("score");
            }
          }
          if (
            next.engine === "typesafe" &&
            scoreKeyDraft === keyDraft &&
            (draft.apiKey !== undefined ||
              (settings.score.endpoint !== previous.endpoint &&
                scoreKeyEndpoint === settings.score.endpoint))
          ) {
            scoreKeyDraft = undefined;
          }
        } catch {
          failed = true;
          for (const edit of edits) {
            if (
              edit !== "key" ||
              next.engine !== "typesafe" ||
              next.endpoint === scoreKeyEndpoint
            ) {
              editedScore.add(edit);
            }
          }
        }
        if (connectionEdited)
          reportSave(scoreConnectionStatus, [scoreEndpoint, scoreModel], failed);
        if (criteriaEdited) reportSave(scoreStatus, [scoreCriteria], failed);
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
          field.error = "疎通テストの結果を更新できませんでした。";
          renderApiField(service);
        }
      });
    }
    field.revision++;
  }

  function changeApiConfig(service: Service, scoreEdit: ScoreEdit = "connection"): void {
    const field = api[service];
    invalidateTest(service);
    field.result = undefined;
    field.error = "";
    if (service === "gemini-live" || service === "grok") editedKeys.add(service);
    else editedScore.add(scoreEdit);
    scheduleAutosave();
    render();
  }

  async function runTest(service: Service): Promise<void> {
    const field = api[service];
    if (field.button.getAttribute("aria-disabled") === "true") return;

    let config: TestConfig;
    if (service === "score") {
      const { endpoint, model, auth, apiKey } = scoreConfig();
      const error = scoreEndpointError(endpoint) ?? scoreModelError(model);
      if (error) {
        field.error = error;
        renderApiField(service);
        return;
      }
      config = { service, endpoint, model, auth, apiKey: auth === "bearer" ? apiKey : "" };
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
  for (const service of services) {
    const field = api[service];
    if (service !== "gemini")
      onInput(field.key, () => {
        if (service === "score") {
          scoreKeyEndpoint = scoreEndpoint.value.trim();
          scoreKeyDraft = { endpoint: scoreKeyEndpoint, value: field.key.value };
        }
        if (service === "gemini-live") {
          invalidateTest("gemini");
          api.gemini.result = undefined;
          api.gemini.error = "";
        }
        changeApiConfig(service, "key");
      });
    field.button.addEventListener("click", () => void runTest(service));
  }
  for (const id of ["recognition-keys", "score-form"]) {
    element(id).addEventListener("submit", (event) => event.preventDefault());
  }

  onInput(scoreEndpoint, () => {
    const endpoint = scoreEndpoint.value.trim();
    if (endpoint !== scoreKeyEndpoint) {
      scoreKeyEndpoint = endpoint;
      if (scoreKeyDraft?.endpoint === endpoint) {
        api.score.key.value = scoreKeyDraft.value;
        editedScore.add("key");
      } else {
        api.score.key.value = endpoint === settings.score.endpoint ? settings.score.apiKey : "";
        editedScore.delete("key");
      }
    }
    changeApiConfig("score");
  });
  scoreAuth.addEventListener("change", () => {
    if (!scoreAuth.disabled) changeApiConfig("score");
  });
  onInput(scoreModel, () => changeApiConfig("score", "model"));
  onInput(scoreCriteria, () => {
    editedScore.add("criteria");
    scheduleAutosave();
  });

  function showScoreConnection(): void {
    const { engine, endpoint, model, auth, apiKey } = settings.score;
    scoreEngine.value = engine;
    scoreEndpoint.value = scoreKeyEndpoint = endpoint;
    scoreKeyDraft = undefined;
    scoreModel.value = model;
    scoreAuth.value = auth;
    const current = currentScoreService();
    for (const service of Object.values(scoreServices)) {
      if (service !== "gemini") api[service].key.value = service === current ? apiKey : "";
    }
  }

  scoreEngine.addEventListener("change", () => {
    const engine = scoreEngine.value as ScoreEngine;
    if (scoreEngine.disabled || engine === settings.score.engine) return;
    invalidateTest(currentScoreService());
    switchingEngine = true;
    flushAutosave();
    render();
    void write(async () => {
      if (
        editedScore.size > 0 ||
        [scoreEndpoint, scoreModel, scoreCriteria].some((field) => invalidFields.has(field))
      ) {
        scoreEngine.value = settings.score.engine;
        switchingEngine = false;
        render();
        return;
      }
      let failed = false;
      try {
        settings = await selectScoreEngine(engine);
        showScoreConnection();
        recordValidation(scoreEndpoint);
        recordValidation(scoreModel);
      } catch {
        scoreEngine.value = settings.score.engine;
        failed = true;
      } finally {
        switchingEngine = false;
        reportSave(scoreConnectionStatus, [scoreEndpoint, scoreModel], failed);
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
      onBansChanged?.(settings);
      renderBannedUsers(settings.bannedUsers);
      for (const name of Object.keys(detailFields) as RecognitionDetail[]) {
        const value = settings.recognition[name];
        detailFields[name].value =
          name === "threshold" ? formatRecognitionVolumeThreshold(Number.parseFloat(value)) : value;
      }
      api.gemini.key.value = settings.recognition.geminiKey;
      api.grok.key.value = settings.recognition.grokKey;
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

  return async () => {
    if (dialog.open) return;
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
