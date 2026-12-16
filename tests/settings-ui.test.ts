// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  defaultSettings,
  type RecognitionUpdate,
  type ScoreEngine,
  type ScoreUpdate,
  type Settings,
} from "../src/app-settings.js";
import { DEFAULT_SCORE_CRITERIA } from "../src/jev-score.js";
import { initializeSettingsDialog } from "../src/settings-ui.js";

const invoke = vi.hoisted(() =>
  vi.fn<(command: string, args?: Record<string, unknown>) => Promise<unknown>>(),
);
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const markup = readFileSync("index.html", "utf8");
const onOpen = vi.fn<() => Promise<void> | void>();
const onClose = vi.fn<(settings: Settings | undefined) => void>();
const onRecognitionLogChanged = vi.fn<(enabled: boolean) => void>();
let stored: Settings;
let inactiveScores: Partial<Record<ScoreEngine, Settings["score"]>>;
let open: () => Promise<void>;

function find<T extends HTMLElement>(id: string): T {
  const target = document.querySelector<T>(`#${id}`);
  if (!target) throw new Error(`Missing ${id}`);
  return target;
}

function enter(id: string, value: string, type = "input"): void {
  const field = find<HTMLInputElement>(id);
  field.value = value;
  field.dispatchEvent(new Event(type));
}

function esc(id = "settings-dialog"): void {
  const event = new Event("cancel", { cancelable: true });
  find(id).dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
}

function click(id: string): void {
  find<HTMLButtonElement>(id).click();
}

async function selectEngine(engine: ScoreEngine): Promise<void> {
  const select = find<HTMLSelectElement>("score-engine");
  enter(select.id, engine, "change");
  await vi.waitFor(() => expect(select.disabled).toBe(false));
  expect(select.value).toBe(engine);
}

function pending<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve = (_value: T) => undefined as void;
  const promise = new Promise<T>((finish) => (resolve = finish));
  return { promise, resolve };
}

function localCommand(command: string, args?: Record<string, unknown>): Settings | undefined {
  if (command === "save_recognition_settings") {
    const edit = args?.settings as RecognitionUpdate;
    const previous = stored.recognition;
    const geminiKey = edit.geminiKey ?? previous.geminiKey;
    const grokKey = edit.grokKey ?? previous.grokKey;
    const geminiChanged = previous.geminiKey !== geminiKey;
    stored.recognition = {
      ...previous,
      ...edit,
      geminiLiveVerification: geminiChanged ? null : previous.geminiLiveVerification,
      grokVerification: previous.grokKey === grokKey ? previous.grokVerification : null,
    };
    if (geminiChanged) {
      if (stored.score.engine === "gemini") {
        stored.score = { ...stored.score, apiKey: geminiKey, verification: null, enabled: false };
      }
      delete inactiveScores.gemini;
    }
  } else if (command === "save_score_settings") {
    const edit = args?.settings as ScoreUpdate;
    const previous = stored.score;
    const apiKey = edit.apiKey ?? (edit.endpoint === previous.endpoint ? previous.apiKey : "");
    const sameConnection =
      edit.endpoint === previous.endpoint &&
      edit.model === previous.model &&
      edit.auth === previous.auth &&
      (edit.auth === "none" || apiKey === previous.apiKey);
    stored.score = {
      ...previous,
      ...edit,
      apiKey,
      enabled: sameConnection && previous.enabled,
      verification: sameConnection ? previous.verification : null,
    };
  } else if (command === "select_score_engine") {
    const engine = args?.engine as ScoreEngine;
    const previous = stored.score;
    inactiveScores[previous.engine] = previous;
    const next = inactiveScores[engine] ?? defaultSettings().score;
    stored.score = {
      ...next,
      engine,
      apiKey: engine === "gemini" ? stored.recognition.geminiKey : next.apiKey,
      criteria: previous.criteria,
      enabled: previous.enabled && !!next.verification,
    };
  } else if (command === "set_score_enabled") {
    stored.score.enabled = Boolean(args?.enabled);
  } else if (command === "reset_score_criteria") {
    stored.score.criteria = DEFAULT_SCORE_CRITERIA;
  } else if (command !== "load_settings") {
    return undefined;
  }
  return structuredClone(stored);
}

beforeEach(() => {
  document.body.innerHTML = new DOMParser().parseFromString(markup, "text/html").body.innerHTML;
  for (const id of ["settings-dialog", "reset-score-dialog"]) {
    const dialog = find<HTMLDialogElement>(id);
    // jsdom provides the open attribute but does not implement native modal methods.
    dialog.showModal = () => {
      dialog.open = true;
    };
    dialog.close = () => {
      dialog.open = false;
    };
  }

  stored = defaultSettings();
  inactiveScores = {};
  localStorage.removeItem("speech-mode");
  invoke.mockReset().mockImplementation(async (command, args) => localCommand(command, args));
  onOpen.mockReset();
  onClose.mockReset();
  onRecognitionLogChanged.mockReset();
  open = initializeSettingsDialog({ onOpen, onClose, onRecognitionLogChanged });
});

afterEach(() => vi.useRealTimers());

describe("設定モーダル", () => {
  it("開いた時点で停止処理を開始し、完了してから設定を読み込む", async () => {
    const stopped = pending<void>();
    onOpen.mockImplementation(() => {
      expect(find<HTMLDialogElement>("settings-dialog").open).toBe(true);
      return stopped.promise;
    });
    const opened = open();
    expect(onOpen).toHaveBeenCalledOnce();
    expect(invoke).not.toHaveBeenCalledWith("load_settings");
    expect(find<HTMLInputElement>("language").disabled).toBe(true);
    stopped.resolve(undefined);
    await opened;
    expect(invoke).toHaveBeenCalledWith("load_settings");
    expect(find<HTMLInputElement>("language").disabled).toBe(false);
  });

  it("音声認識ログは既定でオフで、認識中も切り替えを即時反映し自動保存する", async () => {
    stored.recognitionActive = true;
    stored.recognition.grokKey = "saved-key";
    await open();
    const toggle = find<HTMLInputElement>("showRecognitionLog");
    expect(toggle.checked).toBe(false);
    expect(find<HTMLInputElement>("language").disabled).toBe(true);
    expect(toggle.disabled).toBe(false);
    toggle.click();
    expect(onRecognitionLogChanged).toHaveBeenCalledExactlyOnceWith(true);
    await vi.waitFor(() => expect(stored.recognition.showRecognitionLog).toBe(true));
    expect(invoke).toHaveBeenCalledWith("save_recognition_settings", {
      settings: {
        language: "ja-JP",
        threshold: stored.recognition.threshold,
        wordBoost: "",
        dictionary: "",
        showRecognitionLog: true,
      },
      saveKeys: false,
    });
    enter("dictionary", "誤認識→正しい表記");
    click("close-settings");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    await open();
    expect(toggle.checked).toBe(true);
    expect(stored.recognition.dictionary).toBe("誤認識→正しい表記");
    toggle.click();
    expect(onRecognitionLogChanged).toHaveBeenLastCalledWith(false);
    click("close-settings");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(2));
    await open();
    expect(toggle.checked).toBe(false);
    expect(stored.recognition.grokKey).toBe("saved-key");
  });

  it("音声認識ログの保存に失敗するとスイッチと表示を保存済みの状態へ戻す", async () => {
    await open();
    invoke.mockRejectedValueOnce(new Error("unavailable"));
    const toggle = find<HTMLInputElement>("showRecognitionLog");
    toggle.click();
    expect(onRecognitionLogChanged).toHaveBeenCalledExactlyOnceWith(true);
    await vi.waitFor(() => expect(find("recognition-settings-status").dataset.error).toBe("true"));
    expect(onRecognitionLogChanged).toHaveBeenLastCalledWith(false);
    expect(toggle.checked).toBe(false);
  });

  it("連続編集をまとめて自動保存し、再度開いても編集を読み出せる", async () => {
    await open();
    vi.useFakeTimers();
    enter("language", "en");
    await vi.advanceTimersByTimeAsync(100);
    enter("language", "en-US");
    enter("dictionary", "誤認識→正しい表記");
    enter("gemini-key", "  untested-gemini  ");
    expect(invoke).toHaveBeenCalledExactlyOnceWith("load_settings");
    await vi.advanceTimersByTimeAsync(400);

    expect(
      invoke.mock.calls.filter(([command]) => command === "save_recognition_settings"),
    ).toEqual([
      [
        "save_recognition_settings",
        {
          settings: expect.objectContaining({
            language: "en-US",
            dictionary: "誤認識→正しい表記",
          }),
          saveKeys: false,
        },
      ],
      [
        "save_recognition_settings",
        {
          settings: expect.objectContaining({ language: "en-US", geminiKey: "untested-gemini" }),
          saveKeys: true,
        },
      ],
    ]);
    expect(stored.recognition.geminiLiveVerification).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith("test_api", expect.anything());

    click("close-settings");
    await vi.advanceTimersByTimeAsync(0);
    expect(onClose).toHaveBeenCalledWith(stored);
    expect(find<HTMLInputElement>("gemini-key").value).toBe("");
    await open();
    expect(find<HTMLInputElement>("language").value).toBe("en-US");
    expect(find<HTMLInputElement>("gemini-key").value).toBe("untested-gemini");
  });

  it.each(["×", "Esc"])("%s で未完了の保存を待ってから閉じる", async (action) => {
    await open();
    const saved = pending<Settings>();
    invoke.mockImplementationOnce(() => saved.promise);
    enter("dictionary", "誤認識→表記");
    if (action === "Esc") esc();
    else click("close-settings");

    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("save_recognition_settings", {
        settings: expect.objectContaining({ dictionary: "誤認識→表記" }),
        saveKeys: false,
      }),
    );
    expect(onClose).not.toHaveBeenCalled();
    expect(find<HTMLDialogElement>("settings-dialog").open).toBe(true);

    stored.recognition.dictionary = "誤認識→表記";
    saved.resolve(stored);
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledExactlyOnceWith(stored));
    expect(find<HTMLDialogElement>("settings-dialog").open).toBe(false);
  });

  it("カスタム辞書を検証してから自動保存し、空の置換やコメントも扱う", async () => {
    stored.recognition.dictionary = "保存→済み";
    await open();
    enter("dictionary", "誤認識");
    click("close-settings");

    await vi.waitFor(() => expect(find("recognition-settings-status").dataset.error).toBe("true"));
    expect(find("recognition-settings-status").textContent).toContain("カスタム辞書");
    expect(find("dictionary").getAttribute("aria-invalid")).toBe("true");
    expect(invoke).not.toHaveBeenCalledWith("save_recognition_settings", expect.anything());
    expect(stored.recognition.dictionary).toBe("保存→済み");

    const rules = "# コメント\n\n不要→\n誤認識→表記";
    enter("dictionary", rules);
    click("close-settings");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledExactlyOnceWith(stored));
    expect(stored.recognition.dictionary).toBe(rules);
  });

  it("しきい値の表示を10倍にし、編集した値だけを従来の尺度で保存する", async () => {
    stored.recognition.threshold = "0.01";
    await open();
    const field = find<HTMLInputElement>("threshold");
    expect(field.value).toBe("0.10");
    enter("threshold", "0.23");
    click("close-settings");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(stored.recognition.threshold).toBe("0.023");
    await open();
    expect(field.value).toBe("0.23");
    enter("dictionary", "誤認識→表記");
    click("close-settings");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(2));
    expect(stored.recognition.threshold).toBe("0.023");
  });

  it("無効な編集を保存せず、有効な編集を保存し、エラーを表示する", async () => {
    stored.score.apiKey = "saved-key";
    await open();
    enter("language", "Invalid language");
    enter("threshold", "2.01");
    enter("dictionary", "かえる→カエル");
    enter("score-endpoint", "http://example.com");
    enter("score-model", "new-model");
    enter("score-criteria", "1 行だけ");
    click("close-settings");

    await vi.waitFor(() => expect(find("score-settings-status").dataset.error).toBe("true"));
    expect(find<HTMLDialogElement>("settings-dialog").open).toBe(true);
    expect(find("language").getAttribute("aria-invalid")).toBe("true");
    expect(find("threshold").getAttribute("aria-invalid")).toBe("true");
    expect(find("recognition-settings-status").textContent).toContain("0.00〜2.00");
    expect(find("recognition-settings-status").textContent).toContain("言語コード");
    expect(find("score-connection-status").textContent).toContain("HTTPS");
    expect(find("score-settings-status").textContent).toContain("採点基準");
    expect(stored.recognition).toEqual({
      ...defaultSettings().recognition,
      dictionary: "かえる→カエル",
    });
    expect(stored.score).toEqual({
      ...defaultSettings().score,
      apiKey: "saved-key",
      model: "new-model",
    });

    click("close-settings");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledExactlyOnceWith(stored));
    await open();
    expect(find<HTMLInputElement>("language").value).toBe("ja-JP");
    expect(find<HTMLInputElement>("score-key").value).toBe("saved-key");
  });

  it("保存に失敗した入力を残して通知し、再度開いたときは最後に成功した値を使う", async () => {
    await open();
    invoke.mockRejectedValueOnce(new Error("unavailable"));
    enter("gemini-key", "failed-key");
    click("close-settings");

    await vi.waitFor(() => expect(find("recognition-keys-status").dataset.error).toBe("true"));
    expect(find<HTMLDialogElement>("settings-dialog").open).toBe(true);
    expect(find<HTMLInputElement>("gemini-key").value).toBe("failed-key");
    expect(invoke).not.toHaveBeenCalledWith("test_api", expect.anything());

    click("close-settings");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledExactlyOnceWith(stored));
    await open();
    expect(find<HTMLInputElement>("gemini-key").value).toBe("");
  });

  it("疎通テストは依頼したサービスだけに実行し、再確認の失敗をそのサービスに表示する", async () => {
    stored.recognition.geminiKey = "gemini-key";
    stored.recognition.geminiLiveVerification = "authenticated";
    stored.recognition.grokKey = "grok-key";
    stored.score.apiKey = "score-key";
    await open();

    expect(find("gemini-key").hasAttribute("aria-invalid")).toBe(false);
    expect(find("gemini-live-test-result").textContent).toBe("接続・認証OK");
    expect(find("grok-key").getAttribute("aria-describedby")).toBe("grok-key-help");
    expect(find("score-key").getAttribute("aria-invalid")).toBe("true");

    invoke.mockResolvedValueOnce({ result: "authentication_failed", testId: 3 });
    invoke.mockResolvedValueOnce(stored);
    click("test-grok");
    await vi.waitFor(() =>
      expect(find("grok-test-result").textContent).toBe("認証に失敗しました。"),
    );
    expect(invoke).toHaveBeenCalledWith("test_api", {
      config: { service: "grok", apiKey: "grok-key" },
    });
    expect(invoke).not.toHaveBeenCalledWith("save_recognition_settings", expect.anything());
    expect(find("grok-key").getAttribute("aria-invalid")).toBe("true");
    expect(find("score-test-result").hidden).toBe(true);

    enter("grok-key", "");
    expect(find("grok-test-result").hidden).toBe(true);
    expect(find("test-grok").getAttribute("aria-disabled")).toBe("true");
    click("close-settings");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it("疎通テストの連打を防ぎ、閉じるときは応答を待たずに古いテストを破棄する", async () => {
    stored.recognition.geminiKey = "fixture-key";
    await open();
    const probe = pending<{ result: string; testId: number }>();
    invoke.mockReturnValueOnce(probe.promise);

    click("test-gemini-live");
    click("test-gemini-live");
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("test_api", {
        config: { service: "gemini-live", apiKey: "fixture-key" },
      }),
    );
    expect(find("gemini-live-test-result").textContent).toBe("確認中…");

    esc();
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledExactlyOnceWith(stored));
    expect(invoke.mock.calls.filter(([command]) => command === "test_api")).toHaveLength(1);
    expect(invoke).toHaveBeenCalledWith("discard_api_test", { service: "gemini-live" });

    await open();
    probe.resolve({ result: "connected", testId: 1 });
    await vi.waitFor(() =>
      expect(find("test-gemini-live").getAttribute("aria-disabled")).toBe("false"),
    );
    expect(invoke).not.toHaveBeenCalledWith("accept_api_test", expect.anything());
    expect(find("gemini-live-test-result").hidden).toBe(true);
  });

  it("テスト後に入力を変えて元に戻しても実行中の結果を受け入れない", async () => {
    stored.recognition.geminiKey = "fixture-key";
    await open();
    const probe = pending<{ result: string; testId: number }>();
    invoke.mockReturnValueOnce(probe.promise);
    click("test-gemini-live");
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("test_api", expect.anything()));
    enter("gemini-key", "changed");
    enter("gemini-key", "fixture-key");
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("discard_api_test", { service: "gemini-live" }),
    );
    probe.resolve({ result: "connected", testId: 1 });
    await vi.waitFor(() =>
      expect(find("test-gemini-live").getAttribute("aria-disabled")).toBe("false"),
    );
    expect(invoke).not.toHaveBeenCalledWith("accept_api_test", expect.anything());
    click("close-settings");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it("認証なしでも明示した疎通テストだけを行い、合格しても絞り込みを自動で有効にしない", async () => {
    stored.score.apiKey = "saved-key";
    await open();
    const keyField = find("score-key-field");
    expect(keyField.hidden).toBe(false);
    expect(find("score-auth-help").closest("#score-key-field")).toBe(keyField);
    expect(find("score-auth-help").textContent.trim()).toBe(
      "接続先で発行したAPIキーを入力し、疎通テストを実行してください。",
    );
    const testButton = find("test-score");
    enter("score-auth", "none", "change");
    const toggle = find<HTMLInputElement>("score-enabled");
    expect(toggle.disabled).toBe(true);
    expect(keyField.hidden).toBe(true);
    expect(find("score-auth-help").closest("[hidden]")).toBe(keyField);
    expect(testButton.closest("[hidden]")).toBeNull();
    expect(testButton.getAttribute("aria-disabled")).toBe("false");

    const acceptance = pending<Settings>();
    invoke.mockImplementation(async (command, args) => {
      if (command === "test_api") return { result: "connected", testId: 7 };
      if (command === "accept_api_test") return acceptance.promise;
      return localCommand(command, args);
    });

    click("test-score");
    await vi.waitFor(() => expect(find<HTMLInputElement>("score-endpoint").disabled).toBe(true));
    expect(find<HTMLInputElement>("grok-key").disabled).toBe(false);
    expect(invoke).toHaveBeenCalledWith("test_api", {
      config: {
        service: "score",
        endpoint: stored.score.endpoint,
        model: stored.score.model,
        auth: "none",
        apiKey: "",
      },
    });
    expect(invoke).toHaveBeenCalledWith("save_score_settings", {
      settings: expect.objectContaining({ auth: "none" }),
    });

    stored.score.verification = "connected";
    acceptance.resolve(stored);
    await vi.waitFor(() => expect(toggle.disabled).toBe(false));
    expect(toggle.checked).toBe(false);
    expect(find("score-test-result").textContent).toBe("接続のみ確認（認証なし）");
    expect(find("score-test-result").closest("[hidden]")).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith("set_score_enabled", expect.anything());

    toggle.click();
    await vi.waitFor(() => expect(toggle.checked).toBe(true));
    expect(invoke).toHaveBeenCalledWith("set_score_enabled", { enabled: true });

    esc();
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    localStorage.setItem("speech-mode", "off");
    await open();
    expect(toggle.disabled).toBe(true);
    expect(keyField.hidden).toBe(true);
    enter("score-auth", "bearer", "change");
    expect(keyField.hidden).toBe(false);
    expect(find<HTMLInputElement>("score-key").value).toBe("saved-key");
    expect(find<HTMLInputElement>("score-key").type).toBe("password");
    expect(testButton.getAttribute("aria-disabled")).toBe("false");
    expect(toggle.disabled).toBe(true);
    click("close-settings");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(2));
  });

  it("非表示の直前に編集したキーを保存し、エンジンの往復や再表示から復元する", async () => {
    await open();
    enter("score-model", "fixture-model");
    enter("score-key", "new-fixture-key");
    enter("score-auth", "none", "change");
    await selectEngine("gemini");
    expect(find<HTMLInputElement>("score-key").value).toBe("");
    enter("gemini-key", "gemini-fixture-key");
    await selectEngine("openai");
    enter("openai-key", "openai-fixture-key");
    await selectEngine("typesafe");
    expect(find<HTMLSelectElement>("score-auth").value).toBe("none");
    expect(find<HTMLInputElement>("score-model").value).toBe("fixture-model");
    expect(find("score-key-field").hidden).toBe(true);
    enter("score-criteria", "低い基準\n高い基準");
    click("close-settings");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    await open();
    enter("score-auth", "bearer", "change");
    expect(find<HTMLInputElement>("score-key").value).toBe("new-fixture-key");
    await selectEngine("gemini");
    expect(find<HTMLInputElement>("gemini-key").value).toBe("gemini-fixture-key");
    await selectEngine("openai");
    expect(find<HTMLInputElement>("openai-key").value).toBe("openai-fixture-key");
    await selectEngine("typesafe");
    enter("score-key", "");
    enter("score-auth", "none", "change");
    click("close-settings");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(2));
    await open();
    enter("score-auth", "bearer", "change");
    expect(find<HTMLInputElement>("score-key").value).toBe("");
    expect(find("test-score").getAttribute("aria-disabled")).toBe("true");
    click("close-settings");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(3));
  });

  it("採点先を変えても以前の接続先のキーを新しい接続先の保存やテストに使わない", async () => {
    stored.score.apiKey = "saved-key";
    await open();
    const first = "http://localhost:8081/score";
    const second = "http://localhost:8082/score";
    enter("score-endpoint", first);
    expect(find<HTMLInputElement>("score-key").value).toBe("");
    enter("score-key", "draft-key-for-first");
    enter("score-endpoint", second);

    expect(find("test-score").getAttribute("aria-disabled")).toBe("true");
    click("test-score");
    click("close-settings");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(invoke).not.toHaveBeenCalledWith("test_api", expect.anything());
    expect(stored.score.endpoint).toBe(second);
    expect(stored.score.apiKey).toBe("");
  });

  it("キー保存の失敗後に採点基準を保存しても、未保存の削除を取り消さない", async () => {
    vi.useFakeTimers();
    stored.score.apiKey = "saved-key";
    const firstSave = pending<void>();
    let failNextKeySave = true;
    invoke.mockImplementation(async (command, args) => {
      if (command === "save_score_settings" && failNextKeySave) {
        const edit = args?.settings as ScoreUpdate;
        if (edit.apiKey === "") {
          failNextKeySave = false;
          await firstSave.promise;
          throw new Error("credential error");
        }
      }
      return localCommand(command, args);
    });
    await open();
    enter("score-key", "");
    await vi.advanceTimersByTimeAsync(300);
    enter("score-criteria", "低い基準\n高い基準");
    await vi.advanceTimersByTimeAsync(300);
    firstSave.resolve();
    await vi.waitFor(() => expect(stored.score.criteria).toBe("低い基準\n高い基準"));
    expect(find<HTMLInputElement>("score-key").value).toBe("");
    enter("score-auth", "none", "change");
    click("close-settings");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(stored.score.apiKey).toBe("");
  });

  it("接続先の入力をすぐ元に戻しても、その接続先で削除したキーを復元しない", async () => {
    stored.score.apiKey = "saved-key";
    const { endpoint } = stored.score;
    await open();
    enter("score-key", "");
    enter("score-endpoint", "http://localhost:8081/score");
    expect(find<HTMLInputElement>("score-key").value).toBe("");
    enter("score-endpoint", endpoint);
    expect(find<HTMLInputElement>("score-key").value).toBe("");
    enter("score-auth", "none", "change");
    click("close-settings");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    await open();
    enter("score-auth", "bearer", "change");
    expect(find<HTMLInputElement>("score-key").value).toBe("");
    click("close-settings");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(2));
  });

  it("接続先の保存でキーが消えたとき、待機中の疎通テストに旧キーを使わない", async () => {
    vi.useFakeTimers();
    stored.score.apiKey = "saved-key";
    const { endpoint } = stored.score;
    const otherEndpoint = "http://localhost:8081/score";
    const firstSave = pending<void>();
    invoke.mockImplementation(async (command, args) => {
      const edit = args?.settings as ScoreUpdate | undefined;
      if (command === "save_score_settings" && edit?.endpoint === otherEndpoint) {
        await firstSave.promise;
      }
      return localCommand(command, args);
    });
    await open();
    enter("score-endpoint", otherEndpoint);
    await vi.advanceTimersByTimeAsync(300);
    expect(invoke).toHaveBeenCalledWith("save_score_settings", {
      settings: expect.objectContaining({ endpoint: otherEndpoint }),
    });
    enter("score-endpoint", endpoint);
    click("test-score");
    firstSave.resolve();
    await vi.waitFor(() => expect(find<HTMLInputElement>("score-key").value).toBe(""));
    expect(stored.score.endpoint).toBe(endpoint);
    expect(invoke).not.toHaveBeenCalledWith("test_api", expect.anything());
  });

  it("API設定と読み上げ設定を分け、選択した採点エンジンの項目だけを表示する", async () => {
    await open();
    const sections = [...document.querySelectorAll(".settings-workspace section")];
    expect(sections.map((section) => section.querySelector("h2")?.textContent)).toEqual([
      "YouTube アカウント",
      "API設定",
      "音声認識の詳細設定",
      "読み上げ設定",
      "BANユーザー",
    ]);
    const [youtubeAccount, apiSettings, , readoutSettings] = sections;
    expect(find("open-login").closest("section")).toBe(youtubeAccount);
    for (const id of ["gemini-key", "grok-key", "score-engine"]) {
      expect(find(id).closest("section")).toBe(apiSettings);
    }
    for (const id of ["score-criteria", "score-enabled", "reset-score-criteria"]) {
      expect(find(id).closest("section")).toBe(readoutSettings);
    }
    expect(
      [...find<HTMLSelectElement>("score-engine").options].map((option) => option.textContent),
    ).toEqual(["TypeSafe / OpenJev", "Gemini Decision 2", "GPT-6 Luna Decisions"]);

    expect(find("score-typesafe-fields").hidden).toBe(false);
    expect(find("score-gemini-fields").hidden).toBe(true);
    expect(find("score-openai-fields").hidden).toBe(true);
    await selectEngine("gemini");
    expect(find("score-typesafe-fields").hidden).toBe(true);
    expect(find("score-gemini-fields").hidden).toBe(false);
    expect(find("test-gemini").getAttribute("aria-label")).toBe("Gemini Decision 2 の疎通テスト");
    expect(find("gemini-live-key-help").textContent).toContain(
      "Gemini Transcribe Live 1 と Gemini Decision 2",
    );
    expect(find("score-openai-fields").hidden).toBe(true);
    expect(
      document.querySelector("#score-gemini-help, #score-gemini-fields .help-icon"),
    ).toBeNull();
    await selectEngine("openai");
    expect(find("score-typesafe-fields").hidden).toBe(true);
    expect(find("score-gemini-fields").hidden).toBe(true);
    expect(find("score-openai-fields").hidden).toBe(false);
    expect(
      document.querySelector("#score-openai-help, #score-openai-fields .help-icon"),
    ).toBeNull();
  });

  it("採点基準を共用し、エンジンごとにキーと確認状態を保持する", async () => {
    stored.score.apiKey = "typesafe-fixture";
    const criteria = "低い基準\n高い基準";
    await open();
    enter("score-criteria", criteria);
    await selectEngine("gemini");
    const toggle = find<HTMLInputElement>("score-enabled");
    expect(find("gemini-key").hasAttribute("aria-invalid")).toBe(false);
    expect(toggle.disabled).toBe(true);
    enter("gemini-key", "gemini-fixture");
    expect(find("gemini-key").getAttribute("aria-describedby")).toBe("gemini-live-key-help");

    invoke.mockImplementation(async (command, args) => {
      if (command === "test_api") {
        return {
          result: stored.score.engine === "gemini" ? "authenticated" : "rate_limited",
          testId: 1,
        };
      }
      if (command === "accept_api_test") {
        stored.score.verification = stored.score.engine === "gemini" ? "authenticated" : null;
        return structuredClone(stored);
      }
      return localCommand(command, args);
    });
    click("test-gemini");
    await vi.waitFor(() => expect(toggle.disabled).toBe(false));
    expect(invoke).toHaveBeenCalledWith("test_api", {
      config: { service: "gemini", apiKey: "gemini-fixture" },
    });
    expect(find("gemini-key").getAttribute("aria-invalid")).toBe("true");
    expect(find("gemini-live-test-result").hidden).toBe(true);
    expect(toggle.checked).toBe(false);

    await selectEngine("openai");
    expect(find<HTMLInputElement>("openai-key").value).toBe("");
    expect(find<HTMLInputElement>("gemini-key").value).toBe("gemini-fixture");
    enter("openai-key", "openai-fixture");
    click("test-openai");
    await vi.waitFor(() =>
      expect(find("openai-test-result").textContent).toContain("API の利用制限"),
    );
    expect(invoke).toHaveBeenCalledWith("test_api", {
      config: { service: "openai", apiKey: "openai-fixture" },
    });
    expect(toggle.disabled).toBe(true);
    expect(find("openai-key").getAttribute("aria-invalid")).toBe("true");

    await selectEngine("gemini");
    expect(find<HTMLInputElement>("gemini-key").value).toBe("gemini-fixture");
    expect(find("gemini-test-result").textContent).toBe("接続・認証OK");
    expect(toggle.disabled).toBe(false);
    expect(find<HTMLTextAreaElement>("score-criteria").value).toBe(criteria);
    expect(stored.score.criteria).toBe(criteria);
    await selectEngine("typesafe");
    expect(find<HTMLInputElement>("score-key").value).toBe("typesafe-fixture");
    await selectEngine("openai");
    expect(find<HTMLInputElement>("openai-key").value).toBe("openai-fixture");
    expect(find("openai-test-result").textContent).toContain("API の利用制限");
    expect(toggle.disabled).toBe(true);
  });

  it("疎通テスト中に採点エンジンを切り替えて元に戻しても古い応答を受け入れない", async () => {
    await open();
    await selectEngine("gemini");
    const probe = pending<{ result: string; testId: number }>();
    invoke.mockImplementation(async (command, args) =>
      command === "test_api" ? probe.promise : localCommand(command, args),
    );
    enter("gemini-key", "gemini-fixture");
    click("test-gemini");
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("test_api", expect.anything()));
    await selectEngine("openai");
    await selectEngine("gemini");
    expect(find("gemini-test-result").hidden).toBe(true);
    expect(invoke).toHaveBeenCalledWith("discard_api_test", { service: "gemini" });
    probe.resolve({ result: "authenticated", testId: 1 });
    await vi.waitFor(() => expect(find("test-gemini").getAttribute("aria-disabled")).toBe("false"));
    expect(invoke).not.toHaveBeenCalledWith("accept_api_test", expect.anything());
    expect(find<HTMLInputElement>("score-enabled").disabled).toBe(true);
  });

  it("切り替え前の自動保存に失敗したときは編集中のキーとエラーを残す", async () => {
    await open();
    await selectEngine("openai");
    const save = pending<void>();
    invoke.mockClear().mockImplementation(async (command, args) => {
      if (command === "save_score_settings") {
        await save.promise;
        throw new Error("OS credential store unavailable");
      }
      return localCommand(command, args);
    });
    const select = find<HTMLSelectElement>("score-engine");
    enter("openai-key", "unsaved-openai-fixture");
    enter(select.id, "gemini", "change");
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("save_score_settings", expect.anything()),
    );
    expect(select.disabled).toBe(true);

    save.resolve();
    await vi.waitFor(() => expect(select.disabled).toBe(false));
    expect(select.value).toBe("openai");
    expect(find<HTMLInputElement>("openai-key").value).toBe("unsaved-openai-fixture");
    expect(find("score-connection-status").textContent).toContain("設定を保存できませんでした");
    expect(invoke).not.toHaveBeenCalledWith("select_score_engine", expect.anything());

    invoke.mockImplementation(async (command, args) => localCommand(command, args));
    await selectEngine("gemini");
    expect(find<HTMLInputElement>("openai-key").value).toBe("");
    await selectEngine("openai");
    expect(find<HTMLInputElement>("openai-key").value).toBe("unsaved-openai-fixture");
  });

  it("TypeSafe / OpenJev のモデルを編集すると絞り込みには再確認が必要になる", async () => {
    stored.score.apiKey = "typesafe-fixture";
    stored.score.enabled = true;
    stored.score.verification = "authenticated";
    await open();
    const toggle = find<HTMLInputElement>("score-enabled");
    expect(toggle.checked).toBe(true);
    enter("score-model", "edited-model");
    expect(toggle.disabled).toBe(true);
    expect(find("score-key").getAttribute("aria-invalid")).toBe("true");
    click("close-settings");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    await open();
    expect(find<HTMLInputElement>("score-model").value).toBe("edited-model");
    expect(toggle.disabled).toBe(true);
  });

  it("採点基準のリセット確認では Esc が確認だけを閉じ、承認しても基準だけを更新する", async () => {
    stored.score.criteria = "カスタム低\nカスタム高";
    await open();
    const modal = find<HTMLDialogElement>("settings-dialog");
    const confirmation = find<HTMLDialogElement>("reset-score-dialog");
    enter("score-criteria", "編集中の文章");
    enter("score-model", "edited-model");

    click("reset-score-criteria");
    expect(confirmation.open).toBe(true);
    expect(document.activeElement).toBe(find("cancel-score-reset"));
    esc("reset-score-dialog");
    expect(confirmation.open).toBe(false);
    expect(modal.open).toBe(true);
    expect(find<HTMLTextAreaElement>("score-criteria").value).toBe("編集中の文章");
    expect(invoke).not.toHaveBeenCalledWith("reset_score_criteria");

    click("reset-score-criteria");
    click("confirm-score-reset");
    await vi.waitFor(() =>
      expect(find<HTMLTextAreaElement>("score-criteria").value).toBe(DEFAULT_SCORE_CRITERIA),
    );
    expect(invoke).toHaveBeenCalledWith("reset_score_criteria");
    expect(stored.score.model).toBe("edited-model");
    expect(stored.score.criteria).toBe(DEFAULT_SCORE_CRITERIA);
    expect(modal.open).toBe(true);
  });
});
