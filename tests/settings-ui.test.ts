import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  defaultSettings,
  type RecognitionSettings,
  type ScoreConfig,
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
let stored: Settings;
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

function pending<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve = (_value: T) => undefined as void;
  const promise = new Promise<T>((finish) => (resolve = finish));
  return { promise, resolve };
}

function localCommand(command: string, args?: Record<string, unknown>): Settings | undefined {
  if (command === "save_recognition_settings") {
    const edit = args?.settings as RecognitionSettings;
    const previous = stored.recognition;
    stored.recognition = {
      ...previous,
      ...edit,
      googleVerification:
        previous.googleKey === edit.googleKey ? previous.googleVerification : null,
      grokVerification: previous.grokKey === edit.grokKey ? previous.grokVerification : null,
    };
  } else if (command === "save_score_settings") {
    const edit = args?.settings as ScoreConfig;
    const previous = stored.score;
    const sameConnection =
      edit.endpoint === previous.endpoint &&
      edit.auth === previous.auth &&
      edit.apiKey === previous.apiKey;
    stored.score = {
      ...previous,
      ...edit,
      enabled: sameConnection && previous.enabled,
      verification: sameConnection ? previous.verification : null,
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
  invoke.mockReset().mockImplementation(async (command, args) => localCommand(command, args));
  onOpen.mockReset();
  onClose.mockReset();
  open = initializeSettingsDialog({ onOpen, onClose });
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

  it("連続編集をまとめて自動保存し、再度開いても編集を読み出せる", async () => {
    await open();
    vi.useFakeTimers();
    enter("language", "en");
    await vi.advanceTimersByTimeAsync(100);
    enter("language", "en-US");
    enter("dictionary", "誤認識→正しい表記");
    enter("google-key", "  untested-google  ");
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
            googleKey: "",
          }),
          saveKeys: false,
        },
      ],
      [
        "save_recognition_settings",
        {
          settings: expect.objectContaining({ language: "en-US", googleKey: "untested-google" }),
          saveKeys: true,
        },
      ],
    ]);
    expect(stored.recognition.googleVerification).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith("test_api", expect.anything());

    click("close-settings");
    await vi.advanceTimersByTimeAsync(0);
    expect(onClose).toHaveBeenCalledWith(stored);
    expect(find<HTMLInputElement>("google-key").value).toBe("");
    await open();
    expect(find<HTMLInputElement>("language").value).toBe("en-US");
    expect(find<HTMLInputElement>("google-key").value).toBe("untested-google");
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

  it("無効な編集を保存せず、有効な編集を保存し、エラーを表示する", async () => {
    stored.score.apiKey = "saved-key";
    await open();
    enter("language", "Invalid language");
    enter("threshold", "2");
    enter("dictionary", "かえる→カエル");
    enter("score-endpoint", "http://example.com");
    enter("score-model", "new-model");
    enter("score-criteria", "1 行だけ");
    click("close-settings");

    await vi.waitFor(() => expect(find("score-settings-status").dataset.error).toBe("true"));
    expect(find<HTMLDialogElement>("settings-dialog").open).toBe(true);
    expect(find("language").getAttribute("aria-invalid")).toBe("true");
    expect(find("threshold").getAttribute("aria-invalid")).toBe("true");
    expect(find("recognition-settings-status").textContent).toContain("言語コード");
    expect(find("score-settings-status").textContent).toContain("HTTPS");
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
    enter("google-key", "failed-key");
    click("close-settings");

    await vi.waitFor(() => expect(find("recognition-keys-status").dataset.error).toBe("true"));
    expect(find<HTMLDialogElement>("settings-dialog").open).toBe(true);
    expect(find<HTMLInputElement>("google-key").value).toBe("failed-key");
    expect(invoke).not.toHaveBeenCalledWith("test_api", expect.anything());

    click("close-settings");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledExactlyOnceWith(stored));
    await open();
    expect(find<HTMLInputElement>("google-key").value).toBe("");
  });

  it("疎通テストは依頼したサービスだけに実行し、再確認の失敗をそのサービスに表示する", async () => {
    stored.recognition.googleKey = "google-key";
    stored.recognition.googleVerification = "connected";
    stored.recognition.grokKey = "grok-key";
    stored.score.apiKey = "score-key";
    await open();

    expect(find("google-key").hasAttribute("aria-invalid")).toBe(false);
    expect(find("google-test-result").textContent).toBe("接続のみ確認（認証は未確認）");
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
    stored.recognition.googleKey = "fixture-key";
    await open();
    const probe = pending<{ result: string; testId: number }>();
    invoke.mockReturnValueOnce(probe.promise);

    click("test-google");
    click("test-google");
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("test_api", {
        config: { service: "google", apiKey: "fixture-key" },
      }),
    );
    expect(find("google-test-result").textContent).toBe("確認中…");

    esc();
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledExactlyOnceWith(stored));
    expect(invoke.mock.calls.filter(([command]) => command === "test_api")).toHaveLength(1);
    expect(invoke).toHaveBeenCalledWith("discard_api_test", { service: "google" });

    await open();
    probe.resolve({ result: "connected", testId: 1 });
    await vi.waitFor(() => expect(find("test-google").getAttribute("aria-disabled")).toBe("false"));
    expect(invoke).not.toHaveBeenCalledWith("accept_api_test", expect.anything());
    expect(find("google-test-result").hidden).toBe(true);
  });

  it("テスト後に入力を変えて元に戻しても実行中の結果を受け入れない", async () => {
    stored.recognition.googleKey = "fixture-key";
    await open();
    const probe = pending<{ result: string; testId: number }>();
    invoke.mockReturnValueOnce(probe.promise);
    click("test-google");
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("test_api", expect.anything()));
    enter("google-key", "changed");
    enter("google-key", "fixture-key");
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("discard_api_test", { service: "google" }),
    );
    probe.resolve({ result: "connected", testId: 1 });
    await vi.waitFor(() => expect(find("test-google").getAttribute("aria-disabled")).toBe("false"));
    expect(invoke).not.toHaveBeenCalledWith("accept_api_test", expect.anything());
    click("close-settings");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it("認証なしでも明示した疎通テストだけを行い、合格しても絞り込みを自動で有効にしない", async () => {
    stored.score.apiKey = "saved-key";
    await open();
    enter("score-auth", "none", "change");
    const toggle = find<HTMLInputElement>("score-enabled");
    expect(toggle.disabled).toBe(true);
    expect(find("score-toggle-description").hidden).toBe(false);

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
      config: { service: "score", endpoint: stored.score.endpoint, auth: "none", apiKey: "" },
    });
    expect(invoke).toHaveBeenCalledWith("save_score_settings", {
      settings: expect.objectContaining({ auth: "none", apiKey: "" }),
    });
    expect(find<HTMLInputElement>("score-key").value).toBe("");

    stored.score.verification = "connected";
    acceptance.resolve(stored);
    await vi.waitFor(() => expect(toggle.disabled).toBe(false));
    expect(toggle.checked).toBe(false);
    expect(find("score-test-result").textContent).toBe("接続のみ確認（認証なし）");
    expect(invoke).not.toHaveBeenCalledWith("set_score_enabled", expect.anything());

    toggle.click();
    await vi.waitFor(() => expect(toggle.checked).toBe(true));
    expect(invoke).toHaveBeenCalledWith("set_score_enabled", { enabled: true });

    esc();
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    localStorage.setItem("speech-mode", "off");
    await open();
    expect(toggle.disabled).toBe(true);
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
