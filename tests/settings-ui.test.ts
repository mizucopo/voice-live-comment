import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultSettings, type Settings, type TestResult } from "../src/app-settings.js";
import { DEFAULT_SCORE_CRITERIA } from "../src/jev-score.js";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn<(command: string, args?: Record<string, unknown>) => Promise<unknown>>(),
  recognitionState: (_event: { payload: boolean }) => undefined as void,
  closeRequested: (_event: { preventDefault: () => void }) => undefined as void | Promise<void>,
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (_event: string, handler: typeof mocks.recognitionState) => {
    mocks.recognitionState = handler;
  },
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    onCloseRequested: async (handler: typeof mocks.closeRequested) => {
      mocks.closeRequested = handler;
    },
  }),
}));

const markup = readFileSync("settings.html", "utf8");
let saved: Settings;
let listeners: [string, EventListenerOrEventListenerObject][];

function find<T extends HTMLElement>(id: string): T {
  const target = document.querySelector<T>(`#${id}`);
  if (!target) throw new Error(`Missing ${id}`);
  return target;
}

function typeValue(id: string, value: string, eventName = "input"): void {
  const field = find<HTMLInputElement>(id);
  field.value = value;
  field.dispatchEvent(new Event(eventName));
}

function esc(options: KeyboardEventInit = {}): void {
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", ...options }));
}

function click(id: string): void {
  find<HTMLButtonElement>(id).click();
}

async function startSettings(): Promise<void> {
  await import("../src/settings-ui.js");
  await vi.waitFor(() => expect(find<HTMLButtonElement>("save-score").disabled).toBe(false));
}

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  document.body.inert = false;
  saved = defaultSettings();
  document.body.innerHTML = new DOMParser().parseFromString(markup, "text/html").body.innerHTML;
  const dialog = find<HTMLDialogElement>("reset-score-dialog");
  // jsdom provides the open attribute but does not implement the native modal methods.
  dialog.showModal = () => {
    dialog.open = true;
  };
  dialog.close = () => {
    dialog.open = false;
  };

  listeners = [];
  const addEventListener = window.addEventListener.bind(window);
  vi.spyOn(window, "addEventListener").mockImplementation((name, listener, options) => {
    if (name === "keydown" || name === "storage") listeners.push([name, listener]);
    addEventListener(name, listener, options);
  });
  mocks.invoke.mockImplementation(async (command) => {
    if (command === "load_settings") return saved;
    return undefined;
  });
});

afterEach(() => {
  for (const listener of listeners) window.removeEventListener(...listener);
  vi.restoreAllMocks();
});

describe("設定ウィンドウ", () => {
  it("未確認の入力済みキーを個別に案内し、対象サービスの認証失敗だけを表示する", async () => {
    saved.recognition.googleKey = "google-key";
    saved.recognition.googleVerification = "connected";
    saved.recognition.grokKey = "grok-key";
    saved.score.apiKey = "score-key";
    await startSettings();

    expect(find("google-key").hasAttribute("aria-invalid")).toBe(false);
    expect(find("google-test-result").textContent).toBe("接続のみ確認（認証は未確認）");
    expect(find("grok-key").getAttribute("aria-invalid")).toBe("true");
    expect(find("grok-key").getAttribute("aria-describedby")).toBe("grok-key-help");
    expect(find("score-key").getAttribute("aria-invalid")).toBe("true");

    mocks.invoke.mockResolvedValueOnce({ result: "authentication_failed", testId: 3 });
    mocks.invoke.mockResolvedValueOnce(saved);
    click("test-grok");

    await vi.waitFor(() =>
      expect(find("grok-test-result").textContent).toBe("認証に失敗しました。"),
    );
    expect(mocks.invoke).toHaveBeenCalledWith("test_api", {
      config: { service: "grok", apiKey: "grok-key" },
    });
    expect(mocks.invoke).not.toHaveBeenCalledWith("save_recognition_settings", expect.anything());
    expect(find("grok-key").getAttribute("aria-invalid")).toBe("true");
    expect(find("google-key").hasAttribute("aria-invalid")).toBe(false);
    expect(find("score-test-result").hidden).toBe(true);

    typeValue("grok-key", "");
    expect(find("grok-key").hasAttribute("aria-invalid")).toBe(false);
    expect(find("grok-test-result").hidden).toBe(true);
    expect(find("test-grok").getAttribute("aria-disabled")).toBe("true");
  });

  it("テスト中に同じボタンを連打しても一度だけ確認し、入力を戻しても古い応答を捨てる", async () => {
    await startSettings();
    typeValue("google-key", "first-draft");
    type ProbeReply = { result: TestResult; testId: number };
    let finishProbe = (_reply: ProbeReply) => undefined as void;
    const probe = new Promise<ProbeReply>((resolve) => {
      finishProbe = resolve;
    });
    mocks.invoke.mockReturnValueOnce(probe);
    click("test-google");
    click("test-google");
    await vi.waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("test_api", {
        config: { service: "google", apiKey: "first-draft" },
      }),
    );
    expect(find("google-test-result").textContent).toBe("確認中…");
    typeValue("google-key", "different");
    typeValue("google-key", "first-draft");
    expect(find("google-test-result").hidden).toBe(true);

    finishProbe({ result: "connected", testId: 1 });
    await vi.waitFor(() => expect(find("test-google").getAttribute("aria-disabled")).toBe("false"));
    expect(mocks.invoke.mock.calls.filter(([command]) => command === "test_api")).toHaveLength(1);
    expect(mocks.invoke).toHaveBeenCalledWith("discard_api_test", { service: "google" });
    expect(mocks.invoke).not.toHaveBeenCalledWith("accept_api_test", expect.anything());
    expect(find("google-key").getAttribute("aria-invalid")).toBe("true");
  });

  it("疎通結果を反映する間だけ対応する認証入力を固定する", async () => {
    saved.score.apiKey = "fixture-key";
    await startSettings();
    let finishAcceptance = (_reply: Settings) => undefined as void;
    const acceptance = new Promise<Settings>((resolve) => {
      finishAcceptance = resolve;
    });
    mocks.invoke.mockResolvedValueOnce({ result: "authenticated", testId: 7 });
    mocks.invoke.mockReturnValueOnce(acceptance);
    click("test-score");

    const endpoint = find<HTMLInputElement>("score-endpoint");
    await vi.waitFor(() => expect(endpoint.disabled).toBe(true));
    expect(find<HTMLSelectElement>("score-auth").disabled).toBe(true);
    expect(find<HTMLInputElement>("score-key").disabled).toBe(true);
    expect(find<HTMLInputElement>("grok-key").disabled).toBe(false);
    finishAcceptance({ ...saved, score: { ...saved.score, verification: "authenticated" } });
    await vi.waitFor(() => expect(endpoint.disabled).toBe(false));
    expect(find("score-test-result").textContent).toBe("接続・認証OK");
  });

  it("確認済みキーを元の値に戻して保存すると保存済みの合格状態を表示する", async () => {
    saved.score.apiKey = "fixture-key";
    saved.score.verification = "authenticated";
    saved.score.enabled = true;
    await startSettings();

    const toggle = find<HTMLInputElement>("score-enabled");
    typeValue("score-key", "different");
    typeValue("score-key", saved.score.apiKey);
    expect(toggle.disabled).toBe(true);
    expect(find("score-key").getAttribute("aria-invalid")).toBe("true");

    mocks.invoke.mockResolvedValueOnce(saved);
    click("save-score");
    await vi.waitFor(() => expect(toggle.disabled).toBe(false));
    expect(toggle.checked).toBe(true);
    expect(find("score-key").hasAttribute("aria-invalid")).toBe(false);
  });

  it("採点APIの認証なしテストは入力済みキーを送らず、保存後も絞り込みを自動で有効にしない", async () => {
    saved.score.apiKey = "masked-key";
    await startSettings();
    typeValue("score-auth", "none", "change");
    const toggle = find<HTMLInputElement>("score-enabled");
    expect(toggle.disabled).toBe(true);
    expect(find("score-toggle-description").hidden).toBe(false);
    expect(find("score-key").hasAttribute("aria-invalid")).toBe(false);

    mocks.invoke.mockResolvedValueOnce({ result: "connected", testId: 4 });
    mocks.invoke.mockResolvedValueOnce(saved);
    click("test-score");
    await vi.waitFor(() =>
      expect(find("score-test-result").textContent).toBe("接続のみ確認（認証なし）"),
    );
    expect(mocks.invoke).toHaveBeenCalledWith("test_api", {
      config: { service: "score", endpoint: saved.score.endpoint, auth: "none", apiKey: "" },
    });
    expect(mocks.invoke).not.toHaveBeenCalledWith("save_score_settings", expect.anything());
    expect(toggle.disabled).toBe(true);

    saved = {
      ...saved,
      score: { ...saved.score, apiKey: "", auth: "none", verification: "connected" },
    };
    mocks.invoke.mockResolvedValueOnce(saved);
    click("save-score");
    await vi.waitFor(() => expect(toggle.disabled).toBe(false));
    expect(toggle.checked).toBe(false);
    expect(find("score-toggle-description").hidden).toBe(true);
    expect(mocks.invoke).not.toHaveBeenCalledWith("set_score_enabled", expect.anything());

    mocks.invoke.mockResolvedValueOnce({ ...saved, score: { ...saved.score, enabled: true } });
    toggle.click();
    await vi.waitFor(() => expect(toggle.checked).toBe(true));
    expect(mocks.invoke).toHaveBeenCalledWith("set_score_enabled", { enabled: true });
  });

  it("採点基準の確認はいいえにフォーカスし、Escで取り消し、承認しても基準だけを保存する", async () => {
    saved.score.criteria = "カスタム低\nカスタム高";
    await startSettings();
    expect(find<HTMLTextAreaElement>("score-criteria").value).toBe(saved.score.criteria);
    typeValue("score-criteria", "編集中の文章");
    typeValue("score-endpoint", "http://localhost:6500/custom");
    typeValue("score-model", "edited-model");
    const dialog = find<HTMLDialogElement>("reset-score-dialog");

    click("reset-score-criteria");
    expect(dialog.open).toBe(true);
    expect(document.activeElement).toBe(find("cancel-score-reset"));
    esc();
    expect(dialog.open).toBe(false);
    expect(find<HTMLTextAreaElement>("score-criteria").value).toBe("編集中の文章");
    expect(mocks.invoke).not.toHaveBeenCalledWith("close_settings");
    expect(mocks.invoke).not.toHaveBeenCalledWith("reset_score_criteria");

    click("reset-score-criteria");
    dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
    expect(dialog.open).toBe(false);
    expect(mocks.invoke).not.toHaveBeenCalledWith("close_settings");

    mocks.invoke.mockResolvedValueOnce({
      ...saved,
      score: { ...saved.score, criteria: DEFAULT_SCORE_CRITERIA },
    });
    click("reset-score-criteria");
    click("confirm-score-reset");
    await vi.waitFor(() =>
      expect(find<HTMLTextAreaElement>("score-criteria").value).toBe(DEFAULT_SCORE_CRITERIA),
    );
    expect(DEFAULT_SCORE_CRITERIA.split("\n")).toHaveLength(5);
    expect(find<HTMLInputElement>("score-endpoint").value).toBe("http://localhost:6500/custom");
    expect(find<HTMLInputElement>("score-model").value).toBe("edited-model");
    expect(mocks.invoke).toHaveBeenCalledWith("reset_score_criteria");
    expect(mocks.invoke).not.toHaveBeenCalledWith("save_score_settings", expect.anything());

    esc({ isComposing: true });
    expect(mocks.invoke).not.toHaveBeenCalledWith("close_settings");
    esc();
    await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("close_settings"));
  });

  it.each(["Esc", "native close"])(
    "%s は詳細設定の自動保存が完了してから閉じる",
    async (action) => {
      await startSettings();
      let finishKeySave = (_reply: Settings) => undefined as void;
      let finishDictionarySave = (_reply: Settings) => undefined as void;
      mocks.invoke.mockReturnValueOnce(
        new Promise<Settings>((resolve) => (finishKeySave = resolve)),
      );
      mocks.invoke.mockReturnValueOnce(
        new Promise<Settings>((resolve) => (finishDictionarySave = resolve)),
      );
      click("save-recognition-keys");
      await vi.waitFor(() =>
        expect(mocks.invoke).toHaveBeenCalledWith(
          "save_recognition_settings",
          expect.objectContaining({ saveKeys: true }),
        ),
      );

      const dictionary = find<HTMLTextAreaElement>("dictionary");
      dictionary.value = "古い表記→表記";
      dictionary.focus();
      dictionary.addEventListener("blur", () => dictionary.dispatchEvent(new Event("change")), {
        once: true,
      });
      if (action === "Esc") esc();
      else {
        const preventDefault = vi.fn();
        void mocks.closeRequested({ preventDefault });
        expect(preventDefault).toHaveBeenCalledOnce();
      }

      expect(mocks.invoke).not.toHaveBeenCalledWith("close_settings");
      finishKeySave(saved);
      await vi.waitFor(() =>
        expect(mocks.invoke).toHaveBeenCalledWith("save_recognition_settings", {
          settings: expect.objectContaining({ dictionary: "古い表記→表記" }),
          saveKeys: false,
        }),
      );
      expect(mocks.invoke).not.toHaveBeenCalledWith("close_settings");
      finishDictionarySave(saved);
      await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("close_settings"));
      expect(mocks.invoke).not.toHaveBeenCalledWith("save_score_settings", expect.anything());
    },
  );

  it("認識中はサービスのキーと認識開始時に使う設定をロックし、辞書の編集は独立して保存する", async () => {
    await startSettings();
    typeValue("google-key", "not-yet-saved");
    mocks.recognitionState({ payload: true });
    for (const id of ["google-key", "grok-key", "language", "threshold", "word-boost"]) {
      expect(find<HTMLInputElement>(id).disabled).toBe(true);
    }
    expect(find<HTMLTextAreaElement>("dictionary").disabled).toBe(false);
    mocks.invoke.mockResolvedValueOnce(saved);
    typeValue("dictionary", "誤認識→正しい表記", "change");
    await vi.waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("save_recognition_settings", {
        settings: expect.objectContaining({ dictionary: "誤認識→正しい表記", googleKey: "" }),
        saveKeys: false,
      }),
    );
    expect(find<HTMLInputElement>("google-key").value).toBe("not-yet-saved");
  });
});
