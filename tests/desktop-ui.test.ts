// @vitest-environment jsdom

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultSettings, type RecognitionSettings, type Settings } from "../src/app-settings.js";
import type { ChatMessage, ChatSnapshot } from "../src/chat-readout.js";
import type { DesktopRecognitionSettings, RecognitionState } from "../src/desktop-recognition.js";
import { createExternalPipeline } from "../src/external-pipeline.js";
import { openGeminiLiveRecognition } from "../src/gemini-live-recognition.js";
import { MicrophoneInput } from "../src/microphone-input.js";
import type { MicrophoneLevels, MicrophoneState } from "../src/microphone-monitor.js";
import type { ReportProgress } from "../src/recognition-log.js";
import { GrokSttProvider } from "../src/stt/grok-stt-provider.js";
import { Vad } from "../src/vad.js";
import { MockAudioContext } from "./setup.js";

const mocks = vi.hoisted(() => ({
  getVersion: vi.fn<() => Promise<string>>(),
  invoke: vi.fn<(command: string, args?: Record<string, unknown>) => Promise<unknown>>(),
  isTauri: false,
  startRecognition: vi.fn<(settings: DesktopRecognitionSettings) => Promise<void>>(),
  stopRecognition: vi.fn<() => Promise<void>>(),
  refreshMicrophones: vi.fn<
    (preferredDeviceId: string) => Promise<{
      microphones: { id: string; label: string }[];
      deviceId: string;
    }>
  >(),
  selectMicrophone: vi.fn<(deviceId: string) => Promise<void>>(),
  closeRecognition: vi.fn<() => Promise<void>>(),
  focusWindow: undefined as (() => void) | undefined,
  scoreRequestSent: undefined as (() => void) | undefined,
  toggleRecognition: undefined as (() => void) | undefined,
  microphones: [] as { id: string; label: string }[],
  microphoneLevels: (_levels: MicrophoneLevels) => undefined as void,
  microphoneState: (_state: MicrophoneState) => undefined as void,
  recognize: (_text: string) => undefined as void,
  recognitionError: (_error: Error) => undefined as void,
  progress: (() => undefined) as ReportProgress,
  recognitionState: (_state: RecognitionState) => undefined as void,
}));

type LiveFinal = { type: "final"; text: string; afterActivityEnd: boolean };
vi.mock("@tauri-apps/api/app", () => ({ getVersion: mocks.getVersion }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
  isTauri: () => mocks.isTauri,
  Channel: class {
    constructor(readonly onmessage: (event: LiveFinal) => void) {}
  },
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (event: string, listener: () => void) => {
    if (event === "toggle-recognition") mocks.toggleRecognition = listener;
    if (event === "score-request-sent") {
      mocks.scoreRequestSent = listener;
      return () => {
        if (mocks.scoreRequestSent === listener) mocks.scoreRequestSent = undefined;
      };
    }
    if (event === "tauri://focus") {
      mocks.focusWindow = listener;
      return () => {
        if (mocks.focusWindow === listener) mocks.focusWindow = undefined;
      };
    }
    return undefined;
  },
}));
vi.mock("../src/desktop-recognition.js", () => ({
  DesktopRecognition: class {
    state: RecognitionState = "idle";
    readonly start = mocks.startRecognition;
    readonly stop = mocks.stopRecognition;
    readonly refreshMicrophones = mocks.refreshMicrophones;
    readonly selectMicrophone = mocks.selectMicrophone;
    readonly close = mocks.closeRecognition;

    constructor(callbacks: {
      onResult: (text: string) => void;
      onError: (error: Error) => void;
      onProgress: ReportProgress;
      onStateChange: (state: RecognitionState) => void;
      onLevel: (levels: MicrophoneLevels) => void;
      onMicrophoneState: (state: MicrophoneState) => void;
    }) {
      mocks.recognize = callbacks.onResult;
      mocks.recognitionError = callbacks.onError;
      mocks.progress = callbacks.onProgress;
      mocks.microphoneLevels = callbacks.onLevel;
      mocks.microphoneState = callbacks.onMicrophoneState;
      mocks.recognitionState = (state) => {
        this.state = state;
        callbacks.onStateChange(state);
      };
    }
  },
}));

const streamUrl = "https://www.youtube.com/watch?v=abcdefghijk";
const initialSnapshot: ChatSnapshot = {
  ready: true,
  canPost: true,
  identityKnown: true,
  signedOut: false,
  epoch: "first",
  title: "テスト配信",
  account: "@me",
  accountPhoto: "",
  message: "",
  messages: [],
};
let snapshot: ChatSnapshot;
let confirmSend: boolean;
let enableRequest: Promise<void> | undefined;
let scoreReply: number;
let settings: Settings;
let account:
  | { status: string; handle?: string | null; accountKey?: string | null; channelPending?: boolean }
  | Promise<unknown>;

function fingerprint(target: string): string {
  return createHash("sha256").update(target).digest("hex");
}

function desktopCommand(command: string, args?: Record<string, unknown>): unknown {
  switch (command) {
    case "connect_chat":
      return { session: 1, target: args?.url, targetFingerprint: fingerprint(String(args?.url)) };
    case "posting_destination_fingerprint":
      return fingerprint(String(args?.target));
    case "chat_snapshot":
      return snapshot;
    case "youtube_account":
      return account;
    case "load_settings":
    case "set_recognition_active":
      return structuredClone(settings);
    case "save_recognition_threshold":
      settings.recognition.threshold = String(Number(args?.thousandths) / 1000);
      return undefined;
    case "save_recognition_settings":
      settings.recognition = {
        ...settings.recognition,
        ...(args?.settings as RecognitionSettings),
      };
      return structuredClone(settings);
    case "set_automatic":
      return args?.enabled ? enableRequest : undefined;
    case "score_chat_comment":
      mocks.scoreRequestSent?.();
      return scoreReply;
    case "ban_user":
      settings.bannedUsers.push({
        ...(args?.user as Settings["bannedUsers"][number]),
        commentPreview: args?.comment as string,
      });
      return structuredClone(settings);
    case "unban_user":
      settings.bannedUsers = settings.bannedUsers.filter(
        (user) => user.channelId !== args?.channelId,
      );
      settings.unbannedAt[String(args?.channelId)] = Date.now();
      return structuredClone(settings);
    case "submit_comment":
      return confirmSend
        ? { status: "sent", message: "送信しました。" }
        : { status: "unknown", message: "送信結果を確認できません。" };
    default:
      return undefined;
  }
}

function find<T extends HTMLElement>(selector: string): T {
  const target = document.querySelector<T>(selector);
  if (!target) throw new Error(`Missing ${selector}`);
  return target;
}

async function connect(url = streamUrl): Promise<void> {
  find<HTMLInputElement>("#stream-url").value = url;
  find<HTMLFormElement>("#connection-form").dispatchEvent(
    new Event("submit", { cancelable: true }),
  );
  await vi.waitFor(() => expect(find("#connection-status").dataset.active).toBe("true"));
}

async function enableAutomatic(): Promise<void> {
  const toggle = find<HTMLInputElement>("#automatic");
  toggle.click();
  await vi.waitFor(() => {
    expect(toggle.checked).toBe(true);
    expect(toggle.disabled).toBe(false);
  });
}

// jsdom exposes the open attribute but lacks the native dialog methods.
Object.assign(HTMLDialogElement.prototype, {
  showModal(this: HTMLDialogElement) {
    this.open = true;
  },
  close(this: HTMLDialogElement) {
    this.open = false;
  },
});

async function openDesktop(): Promise<void> {
  vi.resetModules();
  const html = new DOMParser().parseFromString(readFileSync("index.html", "utf8"), "text/html");
  document.title = html.title;
  document.body.innerHTML = html.body.innerHTML;
  await import("../src/main.js");
  await vi.advanceTimersByTimeAsync(0);
}

async function restartDesktop(): Promise<void> {
  window.dispatchEvent(new Event("pagehide"));
  vi.clearAllTimers();
  mocks.invoke.mockClear();
  await openDesktop();
}

async function openOnDesktop(userAgent: string): Promise<void> {
  mocks.isTauri = true;
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgent);
  await restartDesktop();
}

async function openOptions(): Promise<void> {
  find<HTMLButtonElement>("#open-settings").click();
  await vi.waitFor(() => expect(find<HTMLDialogElement>("#settings-dialog").open).toBe(true));
  await vi.waitFor(() => expect(find<HTMLSelectElement>("#provider").disabled).toBe(false));
}

async function closeOptions(): Promise<void> {
  find<HTMLButtonElement>("#close-settings").click();
  await vi.waitFor(() => expect(find<HTMLDialogElement>("#settings-dialog").open).toBe(false));
}

function selectProvider(value: string): void {
  const provider = find<HTMLSelectElement>("#settings-dialog #provider");
  expect(provider.disabled).toBe(false);
  provider.value = value;
  provider.dispatchEvent(new Event("change"));
}

beforeEach(async () => {
  vi.useFakeTimers();
  localStorage.clear();
  snapshot = initialSnapshot;
  account = { status: "signedOut" };
  confirmSend = false;
  enableRequest = undefined;
  scoreReply = 2;
  settings = defaultSettings();
  mocks.getVersion.mockResolvedValue("4.1.3");
  mocks.invoke.mockImplementation(async (command, args) => desktopCommand(command, args));
  mocks.stopRecognition.mockImplementation(async () => mocks.recognitionState("idle"));
  mocks.refreshMicrophones.mockImplementation(async (preferredDeviceId) => {
    mocks.microphoneState("active");
    return {
      microphones: mocks.microphones,
      deviceId: mocks.microphones.some(({ id }) => id === preferredDeviceId)
        ? preferredDeviceId
        : "",
    };
  });
  mocks.selectMicrophone.mockResolvedValue(undefined);
  mocks.closeRecognition.mockResolvedValue(undefined);
  await openDesktop();
});

afterEach(() => {
  window.dispatchEvent(new Event("pagehide"));
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  mocks.isTauri = false;
  mocks.focusWindow = undefined;
  mocks.toggleRecognition = undefined;
  mocks.microphones = [];
});

describe("設定画面", () => {
  it("設定の共通アイコンにフォーカスでき、各項目の補足説明を参照できる", async () => {
    settings.recognition.grokKey = "grok-test-key";
    settings.recognition.grokVerification = "authenticated";
    await openOnDesktop("Macintosh");
    await openOptions();
    selectProvider("grok");

    const groups = [
      ...document.querySelectorAll("#settings-dialog .gui-label:has(.gui-help)"),
    ].filter((group) => !group.closest("[hidden]"));
    expect(groups).toHaveLength(8);
    for (const group of groups) {
      const icon = group.querySelector<HTMLButtonElement>("button.gui-help");
      if (!icon) throw new Error("補足アイコンがありません");
      const tooltip = group.querySelector('[role="tooltip"]');
      expect(tooltip?.textContent.trim()).toBeTruthy();
      expect(icon.getAttribute("aria-describedby")).toBe(tooltip?.id);
      expect(icon.closest("[hidden]")).toBeNull();
      expect(icon.getAttribute("aria-label")).toBeTruthy();
      expect(icon.tabIndex).toBe(0);
      icon.focus();
      expect(document.activeElement).toBe(icon);
    }
  });

  // jsdom does not dispatch the top modal's native cancel on Escape.
  function escape(top?: HTMLDialogElement, options: KeyboardEventInit = {}) {
    const down = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
      ...options,
    });
    if (
      document.body.dispatchEvent(down) &&
      top?.dispatchEvent(new Event("cancel", { cancelable: true }))
    )
      top.close();
    document.body.dispatchEvent(new KeyboardEvent("keyup", { key: "Escape", bubbles: true }));
  }

  it("Esc はリセット確認、設定の順に閉じ、変更を保存して認識を再開する", async () => {
    settings.recognition.grokKey = "fixture";
    settings.recognition.grokVerification = "authenticated";
    localStorage.setItem("provider", "grok");
    await openOnDesktop("Windows");
    mocks.recognitionState("listening");
    await openOptions();
    const dialog = find<HTMLDialogElement>("#settings-dialog");
    const dictionary = find<HTMLTextAreaElement>("#dictionary");
    dictionary.value = "誤認識→表記";
    dictionary.dispatchEvent(new Event("input"));
    find<HTMLButtonElement>("#reset-score-criteria").click();
    const reset = find<HTMLDialogElement>("#reset-score-dialog");
    expect(reset.open).toBe(true);
    escape(reset);
    expect(reset.open).toBe(false);
    expect(dialog.open).toBe(true);
    expect(mocks.startRecognition).not.toHaveBeenCalled();
    escape(dialog);
    await vi.waitFor(() => expect(dialog.open).toBe(false));
    expect(settings.recognition.dictionary).toBe("誤認識→表記");
    await vi.waitFor(() => expect(mocks.startRecognition).toHaveBeenCalledOnce());
    expect(document.querySelector("dialog[open]")).toBeNull();
  });

  it("認識を中止するのは Esc の確認で中止を選んだときだけで、処理終了時にも確認を閉じる", () => {
    const confirmation = find<HTMLDialogElement>(".gui-confirm");
    escape();
    expect(confirmation.open).toBe(false);
    mocks.recognitionState("starting");
    escape(undefined, { repeat: true });
    escape(undefined, { isComposing: true });
    expect(confirmation.open).toBe(false);
    const background = vi.fn();
    document.body.addEventListener("keydown", background);
    document.body.addEventListener("keyup", background);
    escape();
    expect(confirmation.open).toBe(true);
    mocks.recognitionState("listening");
    expect(confirmation.open).toBe(true);
    escape(confirmation);
    expect(confirmation.open).toBe(false);
    expect(background).not.toHaveBeenCalled();
    document.body.removeEventListener("keydown", background);
    document.body.removeEventListener("keyup", background);
    escape();
    confirmation.querySelector<HTMLButtonElement>("[autofocus]")!.click();
    expect(mocks.stopRecognition).not.toHaveBeenCalled();
    escape();
    confirmation.querySelector<HTMLButtonElement>(".gui-danger")!.click();
    expect(mocks.stopRecognition).toHaveBeenCalledOnce();
    expect(confirmation.open).toBe(false);
    mocks.recognitionState("listening");
    escape();
    expect(confirmation.open).toBe(true);
    mocks.recognitionState("stopping");
    expect(confirmation.open).toBe(false);
    escape();
    expect(confirmation.open).toBe(false);
  });

  it.each(["Windows", "Macintosh", "X11; Linux x86_64"])(
    "%s で更新確認に失敗しても実行中の版を表示し、再起動後は新しい版に切り替わる",
    async (userAgent) => {
      mocks.invoke.mockImplementation(async (command, args) => {
        if (command === "check_app_update") throw new Error("offline");
        return desktopCommand(command, args);
      });
      await openOnDesktop(userAgent);
      await openOptions();
      const version = find("#settings-dialog .gui-version");
      expect(version.hidden).toBe(false);
      expect(version.previousElementSibling).toBe(find("#settings"));
      expect(version.nextElementSibling).toBeNull();
      expect(find("#settings-dialog > header .gui-close").getAttribute("aria-label")).toBe(
        "設定を閉じる",
      );
      expect(version.textContent).toBe("v4.1.3");
      await closeOptions();

      mocks.getVersion.mockResolvedValue("4.1.4");
      await restartDesktop();
      await openOptions();
      expect(find("#settings-dialog .gui-version").textContent).toBe("v4.1.4");
    },
  );

  it("バージョンを取得できない場合も設定を開閉できる", async () => {
    mocks.getVersion.mockRejectedValue(new Error("unavailable"));
    await openOnDesktop("Windows");
    await openOptions();
    expect(find(".gui-version").hidden).toBe(true);
    await closeOptions();
  });
});

describe("アプリのアップデート", () => {
  const linuxRelease = {
    currentVersion: "4.1.3",
    version: "4.1.4",
    action: "install",
    macosLaunchApproval: false,
  };
  const windowsRelease = { ...linuxRelease, action: "openReleasePage" };
  const macosRelease = { ...linuxRelease, macosLaunchApproval: true };

  function updateButton(label: string): HTMLButtonElement {
    const buttons = document.querySelectorAll<HTMLButtonElement>("#app-update-dialog button");
    const button = [...buttons].find(
      (item) => (item.getAttribute("aria-label") ?? item.textContent) === label,
    );
    if (!button) throw new Error(`Missing update button: ${label}`);
    return button;
  }

  it.each([null, new Error("offline")])(
    "起動時の確認を一度だけ行い、新版がなければ表示しない (%s)",
    async (result) => {
      mocks.invoke.mockImplementation(async (command, args) => {
        if (command !== "check_app_update") return desktopCommand(command, args);
        await new Promise((resolve) => setTimeout(resolve, 100));
        if (result instanceof Error) throw result;
        return result;
      });
      await openOnDesktop("Windows");

      expect(document.querySelector("#app-update-dialog")).toBeNull();
      await connect();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(document.querySelector("#app-update-dialog")).toBeNull();
      expect(
        mocks.invoke.mock.calls.filter(([command]) => command === "check_app_update"),
      ).toHaveLength(1);
    },
  );

  it("配信の切断と進行中の送信が終わるまでダイアログを表示しない", async () => {
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === "check_app_update") {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return windowsRelease;
      }
      if (command === "disconnect_chat") {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      if (command === "submit_comment") {
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      return desktopCommand(command, args);
    });
    await openOnDesktop("Windows");
    await connect();
    await vi.advanceTimersByTimeAsync(100);
    expect(document.querySelector("#app-update-dialog")).toBeNull();

    const draft = find<HTMLTextAreaElement>("#comment");
    draft.value = "テストコメント";
    draft.dispatchEvent(new Event("input"));
    find<HTMLButtonElement>("#send").click();
    find<HTMLButtonElement>("#disconnect").click();
    await vi.advanceTimersByTimeAsync(50);
    expect(find("#connection-status").textContent).toBe("未接続");
    expect(document.querySelector("#app-update-dialog")).toBeNull();

    await vi.advanceTimersByTimeAsync(100);
    expect(find<HTMLDialogElement>("#app-update-dialog").open).toBe(true);
    expect(find("#app-update-dialog dl div:first-child dd").textContent).toBe(
      windowsRelease.currentVersion,
    );
    expect(find("#app-update-dialog dl div:last-child dd").textContent).toBe(
      windowsRelease.version,
    );
    expect(find("#app-update-dialog [role=note]").hidden).toBe(true);
    expect(mocks.invoke).not.toHaveBeenCalledWith("install_app_update", expect.anything());
  });

  it("音声認識の停止と設定ロックの解除が終わるまで待つ", async () => {
    settings.recognition.geminiKey = "test-key";
    settings.recognition.geminiLiveVerification = "authenticated";
    localStorage.setItem("provider", "gemini-live");
    mocks.startRecognition.mockImplementation(async () => mocks.recognitionState("listening"));
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === "check_app_update") {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return windowsRelease;
      }
      if (command === "set_recognition_active" && args?.active === false) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      return desktopCommand(command, args);
    });
    await openOnDesktop("Windows");
    find<HTMLButtonElement>("#toggle-recognition").click();
    await vi.advanceTimersByTimeAsync(100);
    expect(mocks.startRecognition).toHaveBeenCalledOnce();
    expect(document.querySelector("#app-update-dialog")).toBeNull();

    find<HTMLButtonElement>("#toggle-recognition").click();
    await vi.advanceTimersByTimeAsync(199);
    expect(document.querySelector("#app-update-dialog")).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(find<HTMLDialogElement>("#app-update-dialog").open).toBe(true);

    mocks.toggleRecognition?.();
    expect(mocks.startRecognition).toHaveBeenCalledOnce();
  });

  describe.each([
    ["Windows", windowsRelease],
    ["X11; Linux x86_64", linuxRelease],
    ["Macintosh", macosRelease],
  ])("%s", (userAgent, release) => {
    it.each(["あとで", "閉じる", "Escape"])(
      "あとで・閉じる・Esc は同じ版を次回起動時に再表示する (%s)",
      async (control) => {
        mocks.invoke.mockImplementation(async (command, args) =>
          command === "check_app_update" ? release : desktopCommand(command, args),
        );
        await openOnDesktop(userAgent);
        const dialog = find<HTMLDialogElement>("#app-update-dialog");
        expect(dialog.open).toBe(true);
        if (control === "Escape") dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
        else updateButton(control).click();

        expect(dialog.open).toBe(false);
        mocks.recognitionState("listening");
        mocks.recognitionState("idle");
        await vi.advanceTimersByTimeAsync(60_000);
        expect(document.querySelector("#app-update-dialog")).toBeNull();
        expect(mocks.invoke).not.toHaveBeenCalledWith("skip_app_update", expect.anything());
        expect(mocks.invoke).not.toHaveBeenCalledWith("open_app_release_page", expect.anything());
        expect(mocks.invoke).not.toHaveBeenCalledWith("install_app_update", expect.anything());
        await restartDesktop();
        expect(find<HTMLDialogElement>("#app-update-dialog").open).toBe(true);
      },
    );

    it("スキップした版は再起動後も表示せず、その後の新版を表示する", async () => {
      let latest = release.version;
      let skipped: unknown;
      mocks.invoke.mockImplementation(async (command, args) => {
        if (command === "check_app_update") {
          return latest === skipped ? null : { ...release, version: latest };
        }
        if (command === "skip_app_update") skipped = args?.version;
        return desktopCommand(command, args);
      });
      await openOnDesktop(userAgent);
      updateButton("このバージョンはスキップ").click();
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.invoke).toHaveBeenCalledWith("skip_app_update", { version: latest });
      expect(mocks.invoke).not.toHaveBeenCalledWith("open_app_release_page", expect.anything());
      expect(mocks.invoke).not.toHaveBeenCalledWith("install_app_update", expect.anything());
      expect(document.querySelector("#app-update-dialog")).toBeNull();

      await restartDesktop();
      expect(document.querySelector("#app-update-dialog")).toBeNull();
      latest = "4.1.5";
      await restartDesktop();
      expect(find<HTMLDialogElement>("#app-update-dialog").open).toBe(true);
      expect(find("#app-update-dialog dl div:last-child dd").textContent).toBe(latest);
    });
  });

  it("Windows では表示中の版のリリースページを開き、失敗した場合は再試行できる", async () => {
    const openPage = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(undefined);
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === "check_app_update") return windowsRelease;
      if (command === "open_app_release_page") return openPage(args);
      return desktopCommand(command, args);
    });
    await openOnDesktop("Windows");
    const dialog = find<HTMLDialogElement>("#app-update-dialog");
    const button = updateButton("リリースページを開く");
    expect(find("#app-update-dialog dl div:first-child dd").textContent).toBe("4.1.3");
    expect(find("#app-update-dialog dl div:last-child dd").textContent).toBe("4.1.4");
    expect(openPage).not.toHaveBeenCalled();

    button.click();
    button.dispatchEvent(new Event("click"));
    await vi.advanceTimersByTimeAsync(0);
    expect(openPage).toHaveBeenCalledExactlyOnceWith({ version: "4.1.4" });
    expect(dialog.open).toBe(true);
    expect(find("#app-update-dialog [role=status]").textContent).toContain(
      "リリースページを開けませんでした",
    );
    expect(button.disabled).toBe(false);

    button.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(openPage).toHaveBeenCalledTimes(2);
    expect(openPage).toHaveBeenLastCalledWith({ version: "4.1.4" });
    expect(dialog.open).toBe(false);
    expect(mocks.invoke).not.toHaveBeenCalledWith("install_app_update", expect.anything());
    expect(mocks.invoke).not.toHaveBeenCalledWith("skip_app_update", expect.anything());
  });

  it("Linux では適用直前に状態を再確認し、署名検証に失敗した場合はダイアログ内で知らせる", async () => {
    const install = vi.fn(async (_args: Record<string, unknown> | undefined) => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return Promise.reject(
        "アップデートを取得または検証できませんでした。現在のバージョンを引き続き使用できます。",
      );
    });
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === "check_app_update") return linuxRelease;
      if (command === "install_app_update") return install(args);
      return desktopCommand(command, args);
    });
    await openOnDesktop("X11; Linux x86_64");
    const dialog = find<HTMLDialogElement>("#app-update-dialog");
    const button = updateButton("更新して再起動");
    const status = find("#app-update-dialog [role=status]");
    expect(find("#app-update-dialog [role=note]").hidden).toBe(true);
    expect(install).not.toHaveBeenCalled();
    mocks.recognitionState("listening");
    button.click();
    expect(install).not.toHaveBeenCalled();
    expect(dialog.open).toBe(false);

    mocks.recognitionState("idle");
    expect(dialog.open).toBe(true);
    expect(install).not.toHaveBeenCalled();
    button.click();
    button.dispatchEvent(new Event("click"));
    dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
    expect(button.disabled).toBe(true);
    expect(dialog.open).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(status.textContent).toContain("取得しています");
    expect(install).toHaveBeenCalledExactlyOnceWith({ version: linuxRelease.version });

    await vi.advanceTimersByTimeAsync(100);
    expect(dialog.open).toBe(true);
    expect(button.disabled).toBe(false);
    expect(status.textContent).toContain("現在のバージョンを引き続き使用できます");
  });

  it("macOS の更新失敗時は起動許可を促さず、再試行で適用できたら再び案内する", async () => {
    const install = vi
      .fn()
      .mockRejectedValueOnce("署名を検証できませんでした。")
      .mockResolvedValue(false);
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === "check_app_update") return macosRelease;
      if (command === "install_app_update") return install();
      return desktopCommand(command, args);
    });
    await openOnDesktop("Macintosh");

    const approval = find("#app-update-dialog [role=note]");
    const feedback = find("#app-update-dialog [role=status]");
    expect(approval.hidden).toBe(false);
    expect(approval.textContent).toContain("インストール済み");
    expect(approval.textContent).toContain("Voice Live Comment");
    expect(approval.textContent).toContain("このまま開く");
    const button = updateButton("更新して再起動");
    button.click();
    await vi.advanceTimersByTimeAsync(0);

    expect(approval.hidden).toBe(true);
    expect(feedback.textContent).toContain("署名を検証できませんでした");
    expect(button.disabled).toBe(false);
    button.click();
    await vi.advanceTimersByTimeAsync(0);

    expect(approval.hidden).toBe(false);
    expect(feedback.textContent).toContain("更新が完了しました");
    expect(button.disabled).toBe(true);
    expect(updateButton("このバージョンはスキップ").disabled).toBe(true);
    expect(updateButton("閉じる").disabled).toBe(false);
    updateButton("あとで").click();
    expect(document.querySelector("#app-update-dialog")).toBeNull();
  });

  it("スキップの保存に失敗した場合は同じ版で再試行できる", async () => {
    const save = vi
      .fn()
      .mockRejectedValueOnce(new Error("write failed"))
      .mockResolvedValue(undefined);
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === "check_app_update") return windowsRelease;
      if (command === "skip_app_update") return save(args);
      return desktopCommand(command, args);
    });
    await openOnDesktop("Windows");

    const skip = updateButton("このバージョンはスキップ");
    skip.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(find("#app-update-dialog [role=status]").textContent).toContain("保存できませんでした");
    expect(skip.disabled).toBe(false);
    skip.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(save).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenLastCalledWith({ version: windowsRelease.version });
    expect(document.querySelector("#app-update-dialog")).toBeNull();
  });

  async function prepareUpdateWhileSaving(): Promise<void> {
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === "check_app_update") {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return linuxRelease;
      }
      if (command === "install_app_update") return true;
      if (command === "save_recognition_threshold") {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return desktopCommand(command, args);
    });
    await openOnDesktop("X11; Linux x86_64");
    const threshold = find<HTMLInputElement>("#recognition-threshold");
    threshold.valueAsNumber = 0.8;
    threshold.dispatchEvent(new Event("change"));
    await vi.advanceTimersByTimeAsync(50);
    updateButton("更新して再起動").click();
    expect(updateButton("更新して再起動").disabled).toBe(true);
    expect(find("#app-update-dialog [role=status]").textContent).toContain("準備しています");
    expect(mocks.invoke).not.toHaveBeenCalledWith("install_app_update", expect.anything());
  }

  it("しきい値の保存中に音声認識が始まったら、停止後も再操作まで更新を保留する", async () => {
    await prepareUpdateWhileSaving();
    const dialog = find<HTMLDialogElement>("#app-update-dialog");
    mocks.recognitionState("listening");
    expect(dialog.open).toBe(false);
    mocks.recognitionState("idle");
    await vi.advanceTimersByTimeAsync(50);
    expect(dialog.open).toBe(true);
    expect(find("#app-update-dialog [role=status]").textContent).toContain("保留");
    expect(mocks.invoke).not.toHaveBeenCalledWith("install_app_update", expect.anything());

    updateButton("更新して再起動").click();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.invoke).toHaveBeenCalledWith("install_app_update", {
      version: linuxRelease.version,
    });
  });

  it("認識しきい値の保存が終わってから更新を適用し、再起動中は操作を受け付けない", async () => {
    await prepareUpdateWhileSaving();
    await vi.advanceTimersByTimeAsync(50);
    expect(mocks.invoke).toHaveBeenCalledWith("install_app_update", {
      version: linuxRelease.version,
    });
    const dialog = find<HTMLDialogElement>("#app-update-dialog");
    expect(find("#app-update-dialog [role=status]").textContent).toContain("再起動しています");
    expect(dialog.querySelector("button:enabled")).toBeNull();
    dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
    expect(dialog.open).toBe(true);
  });
});

describe("音声認識サービスの選択", () => {
  it.each([
    ["Windows NT 10.0", ["gemini-live", "grok", "windows"]],
    ["Macintosh", ["gemini-live", "grok", "apple"]],
    ["X11; Linux x86_64", ["gemini-live", "grok"]],
  ])(
    "shows the options for %s and blocks unverified cloud services",
    async (userAgent, expected) => {
      await openOnDesktop(userAgent);
      expect(find("main").querySelector("#provider, #provider-status, #apple-settings")).toBeNull();
      await openOptions();
      const provider = find<HTMLSelectElement>("#provider");
      const options = Array.from(provider.options).filter((option) => option.value !== "");
      expect(options.map((option) => option.value)).toEqual(expected);
      expect(options.every((option) => !option.hidden)).toBe(true);
      expect(provider.value).toBe("");
      const live = find<HTMLOptionElement>('#provider option[value="gemini-live"]');
      const grok = find<HTMLOptionElement>('#provider option[value="grok"]');
      expect(live.text).toBe("Gemini Transcribe Live 1");
      expect(grok.text).toBe("Grok STT");
      expect(live.disabled).toBe(true);
      expect(grok.disabled).toBe(true);
      expect(find("#provider-status").hidden).toBe(true);
      expect(find("#language-field").hidden).toBe(true);
      expect(find("#word-boost-field").hidden).toBe(true);
      if (userAgent.includes("Windows")) {
        expect(find<HTMLOptionElement>('#provider option[value="windows"]').disabled).toBe(true);
        expect(mocks.invoke).not.toHaveBeenCalledWith("apple_model", expect.anything());
      }
    },
  );

  it.each([
    ["Windows NT 10.0", "apple", "保存した Apple（ローカル）"],
    ["Windows NT 10.0", "windows", "インストーラー版と ZIP 版では利用できません"],
    ["X11; Linux x86_64", "windows", "保存した Windows（ローカル・実験機能）"],
    ["Macintosh", "apple", "macOS 26 以降が必要です"],
    ["Macintosh", "other", "保存した音声認識サービスを利用できません"],
    ["X11; Linux x86_64", "gemini-live", "疎通テストを確認してください"],
  ])("requires a new choice on %s when %s is unavailable", async (userAgent, saved, reason) => {
    mocks.invoke.mockImplementation(async (command) => {
      if (command === "apple_model")
        return { type: "unsupported", reason: "macOS 26 以降が必要です。" };
      if (command === "global_shortcut_available") return false;
      return desktopCommand(command);
    });
    settings.recognition.grokKey = "test-key";
    settings.recognition.grokVerification = "authenticated";
    localStorage.setItem("provider", saved);
    await openOnDesktop(userAgent);

    const provider = find<HTMLSelectElement>("#provider");
    const start = find<HTMLButtonElement>("#toggle-recognition");
    expect(provider.value).toBe("");
    expect(localStorage.getItem("provider")).toBe(saved);
    const visibleStatuses = document.querySelectorAll(
      "#provider-status:not([hidden]), #apple-settings:not([hidden]) #apple-status",
    );
    expect(Array.from(visibleStatuses, (status) => status.textContent).join(" ")).toContain(reason);
    expect(start.disabled).toBe(true);

    start.click();
    expect(mocks.toggleRecognition).toBeTypeOf("function");
    mocks.toggleRecognition?.();
    await vi.waitFor(() => expect(find("#shortcut").textContent).toContain("この画面内"));
    const keydown = new KeyboardEvent("keydown", {
      code: "Digit9",
      shiftKey: true,
      ctrlKey: true,
      cancelable: true,
    });
    window.dispatchEvent(keydown);
    expect(keydown.defaultPrevented).toBe(true);
    expect(mocks.startRecognition).not.toHaveBeenCalled();

    const startHelp = find('#recognition-start-control > #recognition-start-help[role="tooltip"]');
    expect(start.parentElement?.tabIndex).toBe(0);
    expect(startHelp.hidden).toBe(false);
    expect(startHelp.textContent).toBe("設定で音声認識エンジンを選択してください。");
    expect(find("#recognition-start-status").hidden).toBe(true);
    await openOptions();
    selectProvider("grok");
    expect(find("#provider-status").textContent).not.toContain("保存した");
    expect(localStorage.getItem("provider")).toBe("grok");
    await closeOptions();
    expect(startHelp.hidden).toBe(true);
    expect(start.parentElement?.tabIndex).toBe(-1);
    start.click();
    await vi.waitFor(() =>
      expect(mocks.startRecognition).toHaveBeenCalledWith(
        expect.objectContaining({ provider: "grok", apiKey: "test-key" }),
      ),
    );
  });

  it("エンジンに応じて詳細欄を切り替え、非表示にした入力値を復元する", async () => {
    mocks.invoke.mockImplementation(async (command, args) =>
      command === "apple_model" ? { type: "ready" } : desktopCommand(command, args),
    );
    settings.recognition.geminiKey = "gemini-test-key";
    settings.recognition.geminiLiveVerification = "authenticated";
    settings.recognition.grokKey = "grok-test-key";
    settings.recognition.grokVerification = "authenticated";
    await openOnDesktop("Macintosh");
    await openOptions();

    const language = find<HTMLInputElement>("#language");
    const wordBoost = find<HTMLTextAreaElement>("#word-boost");
    selectProvider("grok");
    language.value = "en-US";
    wordBoost.value = "ゲーム名\n人名";
    language.dispatchEvent(new Event("input"));
    wordBoost.dispatchEvent(new Event("input"));
    for (const [engine, languageVisible, boostVisible] of [
      ["grok", true, true],
      ["apple", false, false],
      ["gemini-live", true, false],
      ["grok", true, true],
    ] as const) {
      selectProvider(engine);
      expect(language.closest("[hidden]") === null).toBe(languageVisible);
      expect(wordBoost.closest("[hidden]") === null).toBe(boostVisible);
      expect(find("#word-boost-field .gui-help").closest("[hidden]") === null).toBe(boostVisible);
      expect(find("#threshold").closest("[hidden]")).toBeNull();
      expect(find("#dictionary").closest("[hidden]")).toBeNull();
      expect(find("#provider-status").hidden).toBe(true);
      expect(find("#apple-settings").hidden).toBe(true);
    }
    expect(language.value).toBe("en-US");
    expect(wordBoost.value).toBe("ゲーム名\n人名");
    selectProvider("apple");
    await closeOptions();
    expect(mocks.invoke).toHaveBeenCalledWith("save_recognition_settings", {
      saveKeys: false,
      settings: expect.objectContaining({ language: "en-US", wordBoost: "ゲーム名\n人名" }),
    });
    await openOptions();
    expect(find("#language-field").hidden).toBe(true);
    selectProvider("grok");
    expect(language.value).toBe("en-US");
    expect(wordBoost.value).toBe("ゲーム名\n人名");
    await closeOptions();
    await restartDesktop();
    await openOptions();
    expect(find("#word-boost-field").hidden).toBe(false);
    expect(find<HTMLInputElement>("#language").value).toBe("en-US");
    expect(find<HTMLTextAreaElement>("#word-boost").value).toBe("ゲーム名\n人名");
  });

  it("requires an explicit service choice after verification of a legacy selection", async () => {
    localStorage.setItem("provider", "google");
    localStorage.setItem("language", "en-US");
    await openOnDesktop("X11; Linux x86_64");

    const provider = find<HTMLSelectElement>("#provider");
    const live = find<HTMLOptionElement>('#provider option[value="gemini-live"]');
    const grok = find<HTMLOptionElement>('#provider option[value="grok"]');
    expect(provider.value).toBe("");
    expect(localStorage.getItem("provider")).toBeNull();
    expect(mocks.invoke).toHaveBeenCalledWith("load_settings", {
      legacy: expect.objectContaining({ language: "en-US" }),
    });

    settings.recognition.geminiKey = "gemini-test-key";
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === "test_api") return { result: "authenticated", testId: 1 };
      if (command === "accept_api_test") {
        settings.recognition.geminiLiveVerification = "authenticated";
        return structuredClone(settings);
      }
      return desktopCommand(command, args);
    });
    await openOptions();
    expect(live.disabled).toBe(true);
    find<HTMLButtonElement>("#test-gemini-live").click();
    await vi.waitFor(() => expect(live.disabled).toBe(false));
    expect(grok.disabled).toBe(true);
    expect(provider.value).toBe("");

    selectProvider("gemini-live");
    await closeOptions();
    await restartDesktop();
    expect(find<HTMLSelectElement>("#provider").value).toBe("gemini-live");

    settings.recognition.geminiLiveVerification = null;
    await openOptions();
    mocks.toggleRecognition?.();
    expect(mocks.startRecognition).not.toHaveBeenCalled();

    await closeOptions();
    await vi.waitFor(() => expect(find<HTMLSelectElement>("#provider").value).toBe(""));
    mocks.toggleRecognition?.();
    expect(mocks.startRecognition).not.toHaveBeenCalled();
  });
});

describe("Apple（ローカル）のモデル", () => {
  it("blocks starting until the model is ready and keeps Apple selected after a failed download", async () => {
    let modelAvailable = false;
    let attempts = 0;
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === "apple_model") {
        if (args?.install) modelAvailable = ++attempts === 2;
        if (modelAvailable) return { type: "ready" };
        return { type: args?.install ? "failed" : "downloadRequired" };
      }
      return desktopCommand(command, args);
    });
    const savedCloudLanguage = "en-US";
    settings.recognition.language = savedCloudLanguage;
    settings.recognition.grokKey = "test-key";
    settings.recognition.grokVerification = "authenticated";
    await openOnDesktop("Macintosh");
    await openOptions();

    const provider = find<HTMLSelectElement>("#provider");
    expect(provider.value).toBe("");
    expect(find<HTMLOptionElement>('#provider option[value="apple"]').disabled).toBe(false);
    selectProvider("apple");
    const start = find<HTMLButtonElement>("#toggle-recognition");
    const download = find<HTMLButtonElement>("#apple-download");
    expect(document.querySelector("#api-key")).toBeNull();
    expect(start.disabled).toBe(true);
    expect(find("#recognition-start-status").textContent).toContain("モデルの状態を確認");
    expect(find("#recognition-start-help").hidden).toBe(true);
    expect(download.closest("[hidden]")).toBeNull();

    await vi.waitFor(() => expect(download.disabled).toBe(false));
    download.click();
    expect(find("#apple-status").textContent).toContain("ダウンロード中");
    await vi.waitFor(() => expect(find("#apple-status").textContent).toContain("再試行"));
    expect(provider.value).toBe("apple");
    expect(download.closest("[hidden]")).toBeNull();
    expect(download.textContent).toBe("再試行");
    expect(start.disabled).toBe(true);
    expect(mocks.startRecognition).not.toHaveBeenCalled();

    download.click();
    await vi.waitFor(() => expect(start.disabled).toBe(false));
    expect(find("#apple-settings").hidden).toBe(true);
    await closeOptions();
    start.click();
    await vi.waitFor(() =>
      expect(mocks.startRecognition).toHaveBeenCalledWith(
        expect.objectContaining({ provider: "apple", apiKey: "" }),
      ),
    );

    await openOptions();
    selectProvider("grok");
    await closeOptions();
    expect(localStorage.getItem("provider")).toBe("grok");
    start.click();
    await vi.waitFor(() =>
      expect(mocks.startRecognition).toHaveBeenCalledWith(
        expect.objectContaining({ provider: "grok", language: savedCloudLanguage }),
      ),
    );
  });

  it("retains the saved cloud provider when Apple is disabled", async () => {
    mocks.invoke.mockImplementation(async (command, args) =>
      command === "apple_model"
        ? { type: "unsupported", reason: "macOS 26 以降が必要です。" }
        : desktopCommand(command, args),
    );
    settings.recognition.grokKey = "test-key";
    settings.recognition.grokVerification = "authenticated";
    localStorage.setItem("provider", "grok");
    await openOnDesktop("Macintosh");
    expect(find<HTMLSelectElement>("#provider").value).toBe("grok");
    expect(find<HTMLOptionElement>('#provider option[value="apple"]').disabled).toBe(true);
    expect(find("#apple-settings").hidden).toBe(true);
  });

  it("restores Apple when its model is ready", async () => {
    mocks.invoke.mockImplementation(async (command, args) =>
      command === "apple_model" ? { type: "ready" } : desktopCommand(command, args),
    );
    localStorage.setItem("provider", "apple");
    await openOnDesktop("Macintosh");
    expect(find<HTMLSelectElement>("#provider").value).toBe("apple");
    expect(find<HTMLButtonElement>("#toggle-recognition").disabled).toBe(false);
  });
});

describe("Voice Live Comment の配信接続", () => {
  it("接続開始から切断完了まで URL を読み取り専用にし、切断後は別の配信に接続できる", async () => {
    const urlInput = find<HTMLInputElement>("#stream-url");
    const connectButton = find<HTMLButtonElement>("#connect");
    const disconnectButton = find<HTMLButtonElement>("#disconnect");
    expect(urlInput.readOnly).toBe(false);
    expect(connectButton.hidden).toBe(false);
    expect(disconnectButton.hidden).toBe(true);

    const connecting = connect();
    expect(urlInput.readOnly).toBe(true);
    expect(connectButton.hidden).toBe(false);
    expect(connectButton.disabled).toBe(true);
    await connecting;
    expect(urlInput.readOnly).toBe(true);
    expect(urlInput.disabled).toBe(false);
    expect(urlInput.value).toBe(streamUrl);
    expect(connectButton.hidden).toBe(true);
    expect(disconnectButton.hidden).toBe(false);
    expect(disconnectButton.disabled).toBe(false);

    mocks.invoke.mockImplementationOnce(() => new Promise((resolve) => setTimeout(resolve, 100)));
    disconnectButton.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.invoke).toHaveBeenCalledWith("disconnect_chat", { session: 1 });
    expect(urlInput.readOnly).toBe(true);
    expect(connectButton.hidden).toBe(true);
    expect(disconnectButton.disabled).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(urlInput.readOnly).toBe(false);
    expect(find("#target-title").textContent).toBe("");
    expect(connectButton.hidden).toBe(false);
    expect(disconnectButton.hidden).toBe(true);

    const nextUrl = "https://www.youtube.com/watch?v=lmnopqrstuv";
    snapshot = { ...initialSnapshot, title: "別のテスト配信" };
    await connect(nextUrl);
    expect(mocks.invoke).toHaveBeenCalledWith("connect_chat", { url: nextUrl });
    expect(urlInput.value).toBe(nextUrl);
    expect(urlInput.readOnly).toBe(true);
    expect(find("#target-title").textContent).toBe("別のテスト配信");
  });

  it("処理中と接続済みの送信を無視し、失敗から接続し直せる", async () => {
    let rejectConnection!: (error: Error) => void;
    const request = new Promise((_resolve, reject) => {
      rejectConnection = reject;
    });
    mocks.invoke.mockImplementationOnce(() => request);
    const connectButton = find<HTMLButtonElement>("#connect");
    const disconnectButton = find<HTMLButtonElement>("#disconnect");
    const form = find<HTMLFormElement>("#connection-form");
    const submit = () => form.dispatchEvent(new Event("submit", { cancelable: true }));
    const attempts = () =>
      mocks.invoke.mock.calls.filter(([command]) => command === "connect_chat");
    find<HTMLInputElement>("#stream-url").value = streamUrl;

    submit();
    await vi.advanceTimersByTimeAsync(0);
    submit();
    expect(attempts()).toHaveLength(1);
    expect(connectButton.disabled).toBe(true);
    expect(disconnectButton.hidden).toBe(true);
    rejectConnection(new Error("専用 Chrome に接続できません"));
    await vi.advanceTimersByTimeAsync(0);
    expect(find("#connection-status").textContent).toBe("専用 Chrome に接続できません");
    await openOptions();
    await closeOptions();
    expect(connectButton.hidden).toBe(false);
    expect(connectButton.disabled).toBe(false);
    expect(disconnectButton.hidden).toBe(true);

    await connect();
    submit();
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts()).toHaveLength(2);
    expect(connectButton.hidden).toBe(true);
    expect(disconnectButton.hidden).toBe(false);
  });

  it("タイトルの取得前は空欄にし、取得後は配信タイトルだけを表示する", async () => {
    snapshot = { ...initialSnapshot, title: "" };
    const targetTitle = find("#target-title");
    await connect();
    expect(targetTitle.textContent).toBe("");

    snapshot = initialSnapshot;
    await vi.advanceTimersByTimeAsync(750);
    expect(targetTitle.textContent).toBe(initialSnapshot.title);
  });

  it("チャットを確認できない状態や取得エラーでは直前のタイトルを消す", async () => {
    await connect();
    const targetTitle = find("#target-title");
    expect(targetTitle.textContent).toBe(initialSnapshot.title);

    snapshot = { ...initialSnapshot, ready: false };
    await vi.advanceTimersByTimeAsync(750);
    expect(targetTitle.textContent).toBe(initialSnapshot.title);

    snapshot = { ...initialSnapshot, ready: false, title: "", message: "チャットを確認できません" };
    await vi.advanceTimersByTimeAsync(750);
    expect(targetTitle.textContent).toBe("");

    snapshot = initialSnapshot;
    await vi.advanceTimersByTimeAsync(750);
    expect(targetTitle.textContent).toBe(initialSnapshot.title);

    mocks.invoke.mockImplementationOnce(async () => {
      throw new Error("接続エラー");
    });
    await vi.advanceTimersByTimeAsync(750);
    expect(find("#connection-status").textContent).toBe("接続エラー");
    expect(targetTitle.textContent).toBe("");
  });
});

describe("メイン画面の設定", () => {
  function thresholdPosition(): number {
    const marker = find("#recognition-threshold-marker");
    return Number.parseFloat(marker.style.getPropertyValue("--threshold-position")) / 100;
  }

  it("マイクと読み上げ方式を復元し、配信や認識を開始しない", async () => {
    mocks.microphones = [{ id: "usb", label: "USB microphone" }];
    await openOnDesktop("X11; Linux x86_64");
    const microphone = find<HTMLSelectElement>("#microphone");
    await vi.waitFor(() => expect(microphone.options).toHaveLength(2));
    microphone.value = "usb";
    microphone.dispatchEvent(new Event("change"));
    expect(mocks.selectMicrophone).toHaveBeenCalledWith("usb");
    find<HTMLInputElement>('#readout input[value="author-body"]').click();

    await restartDesktop();
    expect(find<HTMLSelectElement>("#microphone").value).toBe("usb");
    expect(find<HTMLInputElement>('#readout input[value="author-body"]').checked).toBe(true);
    expect(find<HTMLInputElement>("#stream-url").value).toBe("");
    expect(mocks.invoke).not.toHaveBeenCalledWith("connect_chat", expect.anything());
    expect(mocks.startRecognition).not.toHaveBeenCalled();
  });

  it("認識停止中も両方の音量を共通の尺度で表示し、しきい値未満の実測値が見える", async () => {
    const microphoneLevel = find<HTMLMeterElement>("#microphone-level");
    const recognitionLevel = find<HTMLMeterElement>("#recognition-level");
    const threshold = find("#recognition-threshold-marker");
    const status = find("#microphone-status");
    const recognitionStatus = find("#recognition-status");
    const start = find<HTMLButtonElement>("#toggle-recognition");
    expect(status.hidden).toBe(false);
    expect(recognitionStatus.hidden).toBe(false);
    expect(status.textContent).toBe("");
    expect(recognitionStatus.textContent).toBe("");
    expect(start.textContent?.trim()).toBe("認識を開始");
    expect(threshold.hidden).toBe(false);
    expect(threshold.dataset.value).toBe("0.50");

    mocks.microphoneLevels({ microphone: 0.05, recognition: 0.05 });
    expect(microphoneLevel.value).toBe(recognitionLevel.value);
    expect(thresholdPosition()).toBeCloseTo(recognitionLevel.value);
    const sameLevel = recognitionLevel.value;
    mocks.microphoneLevels({ microphone: 0.1, recognition: 0.01 });
    expect(microphoneLevel.value).toBeGreaterThan(sameLevel);
    expect(recognitionLevel.value).toBeGreaterThan(0.01);
    expect(recognitionLevel.value).toBeLessThan(sameLevel);
    expect(mocks.startRecognition).not.toHaveBeenCalled();

    mocks.recognitionState("starting");
    expect(recognitionStatus.textContent).toBe("マイクを開いています");
    mocks.recognitionState("listening");
    expect(status.textContent).toBe("");
    expect(recognitionStatus.textContent).toBe("認識中");
    const measuredLevel = recognitionLevel.value;
    mocks.recognitionState("idle");
    expect(status.textContent).toBe("");
    expect(recognitionStatus.textContent).toBe("");
    expect(start.textContent).toBe("認識を開始");
    expect(recognitionLevel.value).toBe(measuredLevel);
    mocks.microphoneLevels({ microphone: 0, recognition: 0 });
    expect(microphoneLevel.value).toBe(0);
    expect(recognitionLevel.value).toBe(0);

    settings.recognition.threshold = "0";
    await openOnDesktop("X11; Linux x86_64");
    expect(find("#recognition-threshold").getAttribute("aria-valuetext")).toBe("0.00（無効）");
    expect(thresholdPosition()).toBe(0);
  });

  it("ドラッグ中も認識を続け、対数目盛りで選んだ値を確定時に保存して復元する", async () => {
    settings.recognition.grokKey = "sample-key";
    settings.recognition.grokVerification = "authenticated";
    localStorage.setItem("provider", "grok");
    await openOnDesktop("Windows NT 10.0");
    const slider = find<HTMLInputElement>("#recognition-threshold");
    const meter = find<HTMLMeterElement>("#recognition-level");
    vi.spyOn(slider, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 0, 400, 20));
    slider.setPointerCapture = vi.fn();
    slider.hasPointerCapture = () => true;
    slider.releasePointerCapture = vi.fn();
    const pointAt = (type: string, rms: number) => {
      mocks.microphoneLevels({ microphone: rms, recognition: rms });
      slider.dispatchEvent(
        new PointerEvent(type, { pointerId: 1, clientX: 100 + meter.value * 400 }),
      );
    };

    find("#toggle-recognition").click();
    await vi.waitFor(() => expect(mocks.startRecognition).toHaveBeenCalledOnce());
    const readThreshold = mocks.startRecognition.mock.calls[0]?.[0].readVolumeThreshold;
    mocks.recognitionState("listening");
    pointAt("pointerdown", 0.05);
    for (const rms of [0.022, 0.023, 0.024, 0.023]) {
      pointAt("pointermove", rms);
      expect(slider.dataset.dragging).toBe("true");
      const displayed = (rms * 10).toFixed(2);
      expect(slider.valueAsNumber).toBe(Number(displayed));
      expect(slider.getAttribute("aria-valuetext")).toBe(displayed);
      expect(find("#recognition-threshold-marker").dataset.value).toBe(displayed);
      expect(readThreshold?.()).toBe(rms);
    }
    expect(thresholdPosition()).toBeCloseTo(meter.value);
    expect(mocks.invoke).not.toHaveBeenCalledWith("save_recognition_threshold", expect.anything());
    // A release can arrive after a layout change. Save the last displayed preview.
    pointAt("pointerup", 0.16);
    await vi.waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("save_recognition_threshold", { thousandths: 23 });
    });
    expect(mocks.stopRecognition).not.toHaveBeenCalled();
    expect(find("#recognition-status").textContent).toBe("認識中");

    pointAt("pointerdown", 0.023);
    pointAt("pointermove", 0.02);
    expect(readThreshold?.()).toBe(0.02);
    pointAt("pointercancel", 0.02);
    expect(readThreshold?.()).toBe(0.023);
    expect(
      mocks.invoke.mock.calls.filter(([command]) => command === "save_recognition_threshold"),
    ).toHaveLength(1);

    await restartDesktop();
    expect(find<HTMLInputElement>("#recognition-threshold").valueAsNumber).toBe(0.23);
    expect(find("#recognition-threshold-marker").dataset.value).toBe("0.23");
    await openOptions();
    const field = find<HTMLInputElement>("#threshold");
    expect(field.value).toBe("0.23");
    field.value = "2.00";
    field.dispatchEvent(new Event("input"));
    await closeOptions();
    expect(Number(settings.recognition.threshold)).toBe(0.2);
    expect(find("#recognition-threshold").getAttribute("aria-valuetext")).toBe("2.00");
  });

  it("1pxずつドラッグすると対数目盛りの高い側でも全201段階を往復できる", () => {
    const slider = find<HTMLInputElement>("#recognition-threshold");
    const width = 400;
    vi.spyOn(slider, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, width, 20));
    slider.setPointerCapture = vi.fn();
    slider.hasPointerCapture = () => false;
    const point = (type: string, clientX: number) =>
      slider.dispatchEvent(new PointerEvent(type, { pointerId: 1, clientX }));
    point("pointerdown", 0);
    const steps = [slider.valueAsNumber];
    let x = 0;
    for (const direction of [1, -1]) {
      const end = direction === 1 ? 2 : 0;
      for (let i = 0; i < width && slider.valueAsNumber !== end; i++) {
        x += direction;
        point("pointermove", x);
        if (slider.valueAsNumber !== steps.at(-1)) steps.push(slider.valueAsNumber);
      }
    }
    point("pointerup", x);
    const ascending = Array.from({ length: 201 }, (_, i) => i / 100);
    expect(steps).toEqual([...ascending, ...ascending.slice(0, -1).reverse()]);
  });

  it("従来の感度を復元し、キー操作は表示値の0.01刻みで保存し失敗時は値を戻す", async () => {
    settings.recognition.threshold = "0.01";
    await openOnDesktop("Windows NT 10.0");
    const slider = find<HTMLInputElement>("#recognition-threshold");
    expect(slider.getAttribute("aria-valuetext")).toBe("0.10");
    // jsdom does not perform a range input's native key action.
    const step = (count: number) => {
      if (count < 0) slider.stepDown(-count);
      else slider.stepUp(count);
      slider.dispatchEvent(new Event("input"));
      slider.dispatchEvent(new Event("change"));
    };
    step(-10);
    await vi.waitFor(() => expect(settings.recognition.threshold).toBe("0"));
    expect(slider.getAttribute("aria-valuetext")).toBe("0.00（無効）");
    step(1);
    await vi.waitFor(() => expect(settings.recognition.threshold).toBe("0.001"));
    step(21);
    await vi.waitFor(() => expect(settings.recognition.threshold).toBe("0.022"));
    step(1);
    await vi.waitFor(() => expect(settings.recognition.threshold).toBe("0.023"));
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === "save_recognition_threshold") throw new Error("disk unavailable");
      return desktopCommand(command, args);
    });
    step(1);
    expect(slider.getAttribute("aria-valuetext")).toBe("0.24");
    await vi.waitFor(() => expect(find("#recognition-threshold-status").hidden).toBe(false));
    expect(slider.valueAsNumber).toBe(0.23);
    expect(slider.getAttribute("aria-valuetext")).toBe("0.23");
    expect(settings.recognition.threshold).toBe("0.023");
    expect(mocks.startRecognition).not.toHaveBeenCalled();
    expect(find("#recognition-status").textContent).toBe("");
  });

  it("起動時の許可拒否を示し、更新で保存済みのマイクを復元できる", async () => {
    localStorage.setItem("microphone", "usb");
    mocks.refreshMicrophones.mockClear();
    mocks.refreshMicrophones.mockImplementationOnce(async () => {
      mocks.microphoneState("permission-denied");
      throw new DOMException("Permission denied", "NotAllowedError");
    });
    await restartDesktop();
    const status = find("#microphone-status");
    const microphone = find<HTMLSelectElement>("#microphone");
    expect(status.hidden).toBe(false);
    expect(status.textContent).toBe("マイクの使用が許可されていません");
    expect(microphone.value).toBe("");
    expect(mocks.refreshMicrophones).toHaveBeenCalledExactlyOnceWith("usb");

    const refresh = find<HTMLButtonElement>("#refresh-mics");
    refresh.click();
    await vi.waitFor(() => expect(status.textContent).toBe(""));
    expect(microphone.value).toBe("");
    expect(localStorage.getItem("microphone")).toBe("usb");

    mocks.microphones = [{ id: "usb", label: "USB microphone" }];
    refresh.click();
    await vi.waitFor(() => expect(microphone.value).toBe("usb"));
    expect(localStorage.getItem("microphone")).toBe("usb");
    expect(mocks.startRecognition).not.toHaveBeenCalled();

    mocks.microphoneLevels({ microphone: 0.3, recognition: 0.1 });
    mocks.microphoneState("unavailable");
    expect(status.hidden).toBe(false);
    expect(status.textContent).toBe("マイクを利用できません");
    expect(find<HTMLMeterElement>("#microphone-level").value).toBe(0);
    expect(find<HTMLMeterElement>("#recognition-level").value).toBe(0);
  });

  it("配信とコメント一覧を維持し、読み上げと認識を停止して現在の設定で再開する", async () => {
    settings.recognition.grokKey = "test-key";
    settings.recognition.grokVerification = "authenticated";
    settings.recognition.geminiKey = "gemini-test-key";
    settings.recognition.geminiLiveVerification = "authenticated";
    localStorage.setItem("provider", "grok");
    await openOnDesktop("X11; Linux x86_64");
    let speechFinished: (() => void) | undefined;
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === "speak_comment") {
        return new Promise<void>((resolve) => {
          speechFinished = resolve;
        });
      }
      if (command === "cancel_speech") speechFinished?.();
      return desktopCommand(command, args);
    });
    await connect();
    mocks.startRecognition.mockImplementation(async () => mocks.recognitionState("listening"));
    find<HTMLButtonElement>("#toggle-recognition").click();
    await vi.waitFor(() => expect(find("#recognition-status").textContent).toBe("認識中"));
    const messages: ChatMessage[] = [];
    const comment = (text: string) => {
      messages.push({
        id: text,
        author: "視聴者",
        text,
        firstSeenAt: Date.now(),
        own: false,
        ownershipKnown: true,
      });
      snapshot = { ...initialSnapshot, messages: [...messages] };
    };
    comment("読み上げ中のコメント");
    comment("読み上げ待ちのコメント");
    await vi.advanceTimersByTimeAsync(750);
    expect(mocks.invoke).toHaveBeenCalledWith("speak_comment", {
      revision: expect.any(Number),
      text: "読み上げ中のコメント",
      volume: 100,
    });

    await openOptions();
    expect(mocks.stopRecognition).toHaveBeenCalledOnce();
    expect(mocks.invoke).toHaveBeenCalledWith("cancel_speech", { revision: expect.any(Number) });
    expect(mocks.invoke).toHaveBeenCalledWith("set_recognition_active", { active: false });
    expect(find("#recognition-status").textContent).toBe("");
    mocks.toggleRecognition?.();
    mocks.recognize("誤認識");
    expect(find<HTMLTextAreaElement>("#comment").value).toBe("");
    comment("設定中のコメント");
    await vi.advanceTimersByTimeAsync(750);
    expect(find("#chat-messages").textContent).toContain("設定中のコメント");
    expect(find("#connection-status").dataset.active).toBe("true");
    expect(mocks.startRecognition).toHaveBeenCalledOnce();

    comment("閉じる直前のコメント");
    selectProvider("gemini-live");
    mocks.microphoneState("unavailable");
    settings.recognition.language = "en-US";
    settings.recognition.dictionary = "誤認識→修正";
    await closeOptions();
    await vi.waitFor(() => expect(mocks.startRecognition).toHaveBeenCalledTimes(2));
    expect(mocks.startRecognition).toHaveBeenLastCalledWith(
      expect.objectContaining({ provider: "gemini-live", language: "en-US" }),
    );
    mocks.recognize("誤認識");
    expect(find<HTMLTextAreaElement>("#comment").value).toBe("修正");
    expect(find("#chat-messages").textContent).not.toContain("閉じる直前のコメント");
    await vi.advanceTimersByTimeAsync(1);
    comment("閉じた後のコメント");
    await vi.advanceTimersByTimeAsync(750);
    expect(find("#chat-messages").textContent).toContain("閉じる直前のコメント");
    expect(
      mocks.invoke.mock.calls
        .filter(([command]) => command === "speak_comment")
        .map(([, args]) => args?.text),
    ).toEqual(["読み上げ中のコメント", "閉じた後のコメント"]);
    expect(mocks.invoke).not.toHaveBeenCalledWith("disconnect_chat", expect.anything());
  });

  it("未確認になった認識サービスと設定を開く前から無効な読み上げを再開しない", async () => {
    settings.recognition.grokKey = "test-key";
    settings.recognition.grokVerification = "authenticated";
    localStorage.setItem("provider", "grok");
    await openOnDesktop("X11; Linux x86_64");
    await connect();
    find<HTMLInputElement>('#readout input[value="off"]').click();
    mocks.recognitionState("listening");
    await openOptions();
    expect(
      find("#settings-dialog").querySelector('[name="speech"], #settings-speech-mode'),
    ).toBeNull();
    settings.recognition.grokVerification = null;
    await closeOptions();
    await vi.waitFor(() =>
      expect(find<HTMLButtonElement>("#toggle-recognition").disabled).toBe(true),
    );
    expect(find("#recognition-start-help").textContent).toContain("設定で音声認識エンジンを選択");

    snapshot = {
      ...initialSnapshot,
      messages: [
        {
          id: "new",
          author: "視聴者",
          text: "新着",
          firstSeenAt: Date.now() + 1,
          own: false,
          ownershipKnown: true,
        },
      ],
    };
    await vi.advanceTimersByTimeAsync(750);
    expect(find("#chat-messages").textContent).toContain("新着");
    expect(find<HTMLInputElement>('#readout input[value="off"]').checked).toBe(true);
    expect(mocks.invoke).not.toHaveBeenCalledWith("speak_comment", expect.anything());
    expect(mocks.startRecognition).not.toHaveBeenCalled();
  });

  it("開始のための設定取得中にモーダルを開くとマイクを開かない", async () => {
    settings.recognition.grokKey = "test-key";
    settings.recognition.grokVerification = "authenticated";
    localStorage.setItem("provider", "grok");
    await openOnDesktop("X11; Linux x86_64");
    let unlock: ((value: Settings) => void) | undefined;
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === "set_recognition_active" && args?.active) {
        return new Promise<Settings>((resolve) => {
          unlock = resolve;
        });
      }
      return desktopCommand(command, args);
    });
    find<HTMLButtonElement>("#toggle-recognition").click();
    await vi.waitFor(() => expect(unlock).toBeTypeOf("function"));
    find<HTMLButtonElement>("#open-settings").click();
    expect(find<HTMLDialogElement>("#settings-dialog").open).toBe(true);
    unlock?.(settings);
    await vi.waitFor(() => expect(find<HTMLInputElement>("#language").disabled).toBe(false));
    await closeOptions();
    expect(mocks.invoke).toHaveBeenCalledWith("set_recognition_active", { active: false });
    expect(mocks.startRecognition).not.toHaveBeenCalled();
  });
});

describe("デスクトップの読み上げ音量", () => {
  it("読み上げ中に音量を調整しても中断せず、待機中のコメントから反映する", async () => {
    await openOnDesktop("Macintosh");
    let finishSpeech: (() => void) | undefined;
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === "speak_comment" && args?.text === "一件目") {
        return new Promise<void>((resolve) => {
          finishSpeech = resolve;
        });
      }
      return desktopCommand(command, args);
    });
    await connect();
    const messages = ["一件目", "二件目"].map((text) => ({
      id: text,
      text,
      author: "視聴者",
      firstSeenAt: Date.now(),
      own: false,
      ownershipKnown: true,
    }));
    snapshot = { ...snapshot, messages };
    await vi.advanceTimersByTimeAsync(750);
    expect(mocks.invoke).toHaveBeenCalledWith("speak_comment", {
      revision: 0,
      text: "一件目",
      volume: 100,
    });

    const slider = find<HTMLInputElement>("#speech-volume");
    slider.value = "37";
    slider.dispatchEvent(new Event("input"));
    expect(find("#speech-volume-value").textContent).toBe("37%");
    expect(slider.getAttribute("aria-valuetext")).toBe("37パーセント");
    expect(mocks.invoke).not.toHaveBeenCalledWith("cancel_speech", expect.anything());
    expect(mocks.invoke.mock.calls.filter(([name]) => name === "speak_comment")).toHaveLength(1);
    finishSpeech?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.invoke).toHaveBeenCalledWith("speak_comment", {
      revision: 0,
      text: "二件目",
      volume: 37,
    });
  });

  it("消音を保存し、OFF のまま再起動しても名前付き読み上げに引き継ぐ", async () => {
    await openOnDesktop("X11; Linux x86_64");
    const slider = find<HTMLInputElement>("#speech-volume");
    slider.value = "0";
    slider.dispatchEvent(new Event("input"));
    find<HTMLInputElement>('#readout input[value="off"]').click();
    await restartDesktop();
    expect(find<HTMLInputElement>('#readout input[value="off"]').checked).toBe(true);
    expect(find<HTMLInputElement>("#speech-volume").valueAsNumber).toBe(0);
    expect(find("#speech-volume-value").textContent).toBe("0%");

    await connect();
    find<HTMLInputElement>('#readout input[value="author-body"]').click();
    snapshot = {
      ...snapshot,
      messages: [
        {
          id: "muted",
          text: "新着コメント",
          author: "視聴者",
          firstSeenAt: Date.now(),
          own: false,
          ownershipKnown: true,
        },
      ],
    };
    await vi.advanceTimersByTimeAsync(750);
    expect(mocks.invoke.mock.calls.filter(([name]) => name === "speak_comment")).toEqual([
      ["speak_comment", { revision: 0, text: "視聴者。新着コメント", volume: 0 }],
    ]);
  });
});

function chatMessage(id: string, text: string, own = false): ChatMessage {
  return { id, text, author: "投稿者名", firstSeenAt: Date.now(), own, ownershipKnown: true };
}

describe("スーパーチャット", () => {
  it("金額を本文と分けて表示し、新着だけに1件ずつ効果音を鳴らす", async () => {
    const start = vi.fn<(at: number) => void>();
    const stop = vi.fn<(at: number) => void>();
    const close = vi.fn(async () => undefined);
    vi.stubGlobal(
      "AudioContext",
      class {
        currentTime = 1;
        close = close;
        createOscillator() {
          return { start, stop, connect: vi.fn(), frequency: { setValueAtTime: vi.fn() } };
        }
        createGain() {
          return {
            connect: vi.fn(),
            gain: {
              setValueAtTime: vi.fn(),
              linearRampToValueAtTime: vi.fn(),
              exponentialRampToValueAtTime: vi.fn(),
            },
          };
        }
      },
    );
    const channelId = "UC_DEMO00000000000000001";
    settings.bannedUsers = [{ channelId, name: "除外" }];
    await openOnDesktop("X11; Linux x86_64");
    find<HTMLInputElement>('#readout input[value="author-body"]').click();
    const existing = { ...chatMessage("old", "過去分"), superChatAmount: "￥500" };
    snapshot = { ...initialSnapshot, messages: [existing] };
    await connect();
    expect(start).not.toHaveBeenCalled();

    const normal = chatMessage("regular", "通常コメント");
    const tip = {
      ...chatMessage("tip", "応援しています"),
      superChatAmount: "￥1,000",
      timestamp: "20:01",
    };
    const empty = {
      ...chatMessage("empty", ""),
      superChatAmount: "US$\u00a04.99",
      postedAt: new Date(2026, 11, 13, 10, 23).getTime(),
    };
    const own = { ...tip, id: "own", own: true };
    const banned = { ...tip, id: "banned", authorChannelId: channelId };
    snapshot.messages = [existing, normal, tip, empty, own, banned];
    await vi.advanceTimersByTimeAsync(1500);
    expect(find("#chat-messages").children).toHaveLength(5);
    expect(find('[data-message-id="regular"]').classList.contains("super-chat")).toBe(false);
    expect(find('[data-message-id="tip"].super-chat .author').textContent).toBe(tip.author);
    expect(find('[data-message-id="tip"] .timestamp').textContent).toBe("20:01");
    expect(find('[data-message-id="tip"] p').textContent).toBe(tip.text);
    expect(find('[data-message-id="tip"] .super-chat-amount').textContent).toBe("￥1,000");
    expect(find('[data-message-id="empty"].super-chat .super-chat-amount').textContent).toBe(
      empty.superChatAmount,
    );
    expect(find('[data-message-id="empty"] .timestamp').textContent).toContain("10:23");
    expect(find('[data-message-id="own"] .author').textContent).toContain("自分");
    expect(document.querySelector('[data-message-id="banned"]')).toBeNull();
    expect(start).toHaveBeenCalledTimes(2);
    expect(start.mock.calls[1]![0]).toBeGreaterThan(stop.mock.calls[0]![0]);
    const spoken = () => mocks.invoke.mock.calls.filter(([name]) => name === "speak_comment");
    expect(spoken()).toEqual(
      [normal, tip].map(({ author, text }) => [
        "speak_comment",
        { revision: 0, text: `${author}。${text}`, volume: 100 },
      ]),
    );

    find<HTMLInputElement>('#readout input[value="off"]').click();
    snapshot.messages = [
      normal,
      { ...tip, superChatAmount: "JPY 1,000" },
      { ...empty, id: "silent" },
      { ...tip, id: "silent-body" },
    ];
    await vi.advanceTimersByTimeAsync(1500);
    expect(find('[data-message-id="tip"] .super-chat-amount').textContent).toBe("JPY 1,000");
    expect(start).toHaveBeenCalledTimes(4);
    expect(spoken()).toHaveLength(2);
    find<HTMLButtonElement>("#disconnect").click();
    expect(close).toHaveBeenCalledOnce();
  });

  it("効果音を再生できなくても接続を保ち、金額を読まずに本文を読み上げる", async () => {
    await connect();
    snapshot = {
      ...initialSnapshot,
      messages: [{ ...chatMessage("tip", "ありがとう"), superChatAmount: "￥500" }],
    };
    await vi.advanceTimersByTimeAsync(750);
    expect(find("#connection-status").dataset.active).toBe("true");
    expect(mocks.invoke).toHaveBeenCalledWith("speak_comment", {
      revision: 0,
      text: "ありがとう",
      volume: 100,
    });
  });
});

describe("デスクトップの混雑時採点", () => {
  it.each(["gemini", "openai"] as const)(
    "%s で本文だけを採点し、一覧と名前付き読み上げを維持する",
    async (engine) => {
      await openOnDesktop("X11; Linux x86_64");
      const lamp = find("#score-lamp");
      expect(lamp.dataset.lit).toBe("false");
      find<HTMLInputElement>('#readout input[value="author-body"]').click();
      if (engine === "gemini") settings.recognition.geminiKey = "test-key";
      settings.score = {
        engine,
        apiKey: engine === "openai" ? "test-key" : "",
        criteria: "低い\n優先する",
        enabled: true,
        verification: "authenticated",
      };
      await openOptions();
      await closeOptions();
      expect(lamp.dataset.lit).toBe("false");
      expect(Object.values(localStorage)).not.toContain("test-key");

      const existing = chatMessage("existing", "既存");
      const own = chatMessage("own", "自分の投稿", true);
      snapshot = { ...initialSnapshot, messages: [existing] };
      await connect();
      const normal = chatMessage("normal", "通常の新着");
      snapshot = { ...snapshot, messages: [existing, normal] };
      await vi.advanceTimersByTimeAsync(750);
      expect(mocks.invoke).toHaveBeenCalledWith("speak_comment", {
        revision: 0,
        text: "投稿者名。通常の新着",
        volume: 100,
      });
      expect(mocks.invoke.mock.calls.filter(([name]) => name === "score_chat_comment")).toEqual([]);
      expect(lamp.dataset.lit).toBe("false");
      expect(find("#score-status").hidden).toBe(true);

      scoreReply = 0.85;
      const first = chatMessage("first", "説明".repeat(35));
      const second = chatMessage("second", "攻略".repeat(35));
      snapshot = { ...snapshot, messages: [existing, normal, own, first, second] };
      await vi.advanceTimersByTimeAsync(750);
      expect(mocks.invoke.mock.calls.filter(([name]) => name === "score_chat_comment")).toEqual(
        [second, first].map((message) => ["score_chat_comment", { engine, body: message.text }]),
      );
      expect(mocks.invoke.mock.calls.filter(([name]) => name === "speak_comment").slice(1)).toEqual(
        [first, second].map((message) => [
          "speak_comment",
          { revision: 0, text: `投稿者名。${message.text}`, volume: 100 },
        ]),
      );
      expect(find("#chat-messages").querySelectorAll("li")).toHaveLength(5);

      // Both requests and readouts have finished while the first flash is still visible.
      expect(lamp.dataset.lit).toBe("true");
      await vi.advanceTimersByTimeAsync(200);
      expect(lamp.dataset.lit).toBe("false");
      await vi.advanceTimersByTimeAsync(200);
      expect(lamp.dataset.lit).toBe("true");
      await vi.advanceTimersByTimeAsync(200);
      expect(lamp.dataset.lit).toBe("false");
      await vi.advanceTimersByTimeAsync(200);
      expect(lamp.dataset.lit).toBe("false");

      await restartDesktop();
      expect(find("#score-lamp").dataset.lit).toBe("false");
    },
  );

  it("消灯直後に次の送信があっても、間隔を空けてもう一度だけ点灯する", async () => {
    await openOnDesktop("X11; Linux x86_64");
    const lamp = find("#score-lamp");
    mocks.scoreRequestSent?.();
    expect(lamp.dataset.lit).toBe("true");
    await vi.advanceTimersByTimeAsync(210);
    mocks.scoreRequestSent?.();
    expect(lamp.dataset.lit).toBe("false");
    await vi.advanceTimersByTimeAsync(200);
    expect(lamp.dataset.lit).toBe("true");
    await vi.advanceTimersByTimeAsync(200);
    expect(lamp.dataset.lit).toBe("false");
  });

  it("送信前に除外した候補は数えず、送信後に失敗した分だけ点滅して警告を残す", async () => {
    settings.score.enabled = true;
    settings.score.verification = "authenticated";
    await openOnDesktop("X11; Linux x86_64");
    await connect();
    const lamp = find("#score-lamp");
    const status = find("#score-status");
    let fail!: (error: string) => void;
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command !== "score_chat_comment") return desktopCommand(command, args);
      if (args?.body === "除外") return null;
      mocks.scoreRequestSent?.();
      return new Promise((_, reject) => {
        fail = reject;
      });
    });
    snapshot = {
      ...snapshot,
      messages: [chatMessage("a", "説明".repeat(35)), chatMessage("b", "除外")],
    };
    await vi.advanceTimersByTimeAsync(750);
    expect(lamp.dataset.lit).toBe("true");
    expect(status.hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(400);
    expect(lamp.dataset.lit).toBe("false");
    await vi.advanceTimersByTimeAsync(1000);
    expect(lamp.dataset.lit).toBe("false");
    fail("timeout");
    await vi.advanceTimersByTimeAsync(0);
    expect(status.hidden).toBe(false);
    expect(status.textContent).toBe("採点がタイムアウトしたコメントをスキップしました。");
    expect(lamp.dataset.lit).toBe("false");
    find<HTMLInputElement>('#readout input[value="off"]').click();
    expect(status.hidden).toBe(true);
  });

  it("設定画面の採点 API 疎通テストと音声認識では点灯しない", async () => {
    settings.recognition.geminiKey = "test-key";
    await openOnDesktop("X11; Linux x86_64");
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === "test_api") return { result: "authenticated", testId: 1 };
      if (command === "accept_api_test") return structuredClone(settings);
      return desktopCommand(command, args);
    });
    await openOptions();
    find<HTMLButtonElement>("#test-gemini").click();
    await vi.waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("test_api", expect.anything()),
    );
    expect(find("#score-lamp").dataset.lit).toBe("false");
    await closeOptions();
    mocks.recognize("音声の下書き");
    expect(find("#score-lamp").dataset.lit).toBe("false");
  });

  it("新着コメントの採点を待たずに音声コメントを下書き・自動投稿し、採点には送らない", async () => {
    settings.score.enabled = true;
    settings.score.verification = "authenticated";
    settings.recognition.dictionary = "はいしん→配信";
    await openOnDesktop("X11; Linux x86_64");
    confirmSend = true;
    await connect();

    let finishScoring!: (score: number) => void;
    const pendingScore = new Promise<number>((resolve) => {
      finishScoring = resolve;
    });
    mocks.invoke.mockImplementation(async (command, args) =>
      command === "score_chat_comment" ? pendingScore : desktopCommand(command, args),
    );
    const messages = [chatMessage("a", "説明".repeat(35)), chatMessage("b", "質問")];
    snapshot = { ...snapshot, messages };
    await vi.advanceTimersByTimeAsync(750);
    const scored = () =>
      mocks.invoke.mock.calls
        .filter(([command]) => command === "score_chat_comment")
        .map(([, args]) => args?.body);
    expect(scored()).toHaveLength(2);

    const editor = find<HTMLTextAreaElement>("#comment");
    mocks.recognize("はいしんの下書き");
    expect(editor.value).toBe("配信の下書き");
    expect(mocks.invoke).not.toHaveBeenCalledWith("submit_comment", expect.anything());
    await enableAutomatic();
    mocks.recognize("はいしんありがとう");
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.invoke).toHaveBeenCalledWith(
      "submit_comment",
      expect.objectContaining({ automatic: true, text: "配信ありがとう" }),
    );

    finishScoring(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(scored().sort()).toEqual(messages.map(({ text }) => text).sort());
    expect(mocks.invoke.mock.calls.filter(([command]) => command === "speak_comment")).toHaveLength(
      2,
    );
    expect(
      mocks.invoke.mock.calls.filter(([command]) => command === "submit_comment"),
    ).toHaveLength(1);
    expect(editor.value).toBe("配信の下書き");
  });

  it("読み上げない設定では、混雑時採点がオンでも新着を送信しない", async () => {
    settings.recognition.geminiKey = "test-key";
    settings.score.enabled = true;
    settings.score.verification = "authenticated";
    await openOnDesktop("X11; Linux x86_64");
    find<HTMLInputElement>('#readout input[value="off"]').click();
    expect(find("#score-lamp").dataset.lit).toBe("false");
    expect(find("#score-status").hidden).toBe(true);
    await connect();
    snapshot = {
      ...snapshot,
      messages: [chatMessage("a", "説明".repeat(35)), chatMessage("b", "質問")],
    };
    await vi.advanceTimersByTimeAsync(750);
    expect(find("#chat-messages").querySelectorAll("li")).toHaveLength(2);
    expect(mocks.invoke.mock.calls.filter(([name]) => name === "score_chat_comment")).toEqual([]);
    expect(mocks.invoke.mock.calls.filter(([name]) => name === "speak_comment")).toEqual([]);
  });

  it.each([
    { enabled: true, verification: null },
    { enabled: false, verification: "authenticated" },
  ] as const)(
    "未確認または無効な採点設定では API に送らず、通常の読み上げを続ける（%o）",
    async ({ enabled, verification }) => {
      settings.recognition.geminiKey = "test-key";
      settings.score.enabled = enabled;
      settings.score.verification = verification;
      await openOnDesktop("X11; Linux x86_64");
      expect(find("#score-lamp").dataset.lit).toBe("false");
      await connect();
      const first = chatMessage("first", "説明".repeat(35));
      const second = chatMessage("second", "質問");
      snapshot = { ...snapshot, messages: [first, second] };
      await vi.advanceTimersByTimeAsync(750);
      expect(mocks.invoke).not.toHaveBeenCalledWith("score_chat_comment", expect.anything());
      expect(mocks.invoke).toHaveBeenCalledWith("speak_comment", {
        revision: 0,
        text: first.text,
        volume: 100,
      });
    },
  );
});

describe("アプリ内BAN", () => {
  const channel = "UC_DEMO00000000000000001";
  const otherChannel = "UC_DEMO00000000000000002";
  const message = (
    id: string,
    author = "はる",
    authorChannelId: string | undefined = channel,
  ): ChatMessage => ({
    id,
    author,
    authorChannelId,
    text: `コメント ${id}`,
    own: false,
    ownershipKnown: true,
    firstSeenAt: Date.now(),
    postedAt: Date.now(),
  });

  function openBan(): void {
    find<HTMLElement>('[data-message-id="original"] summary').click();
    find<HTMLButtonElement>('[data-message-id="original"] button').click();
    expect(find<HTMLDialogElement>("#ban-user-dialog").open).toBe(true);
  }

  function layoutChat(rowHeight = 48) {
    const list = find("#chat-messages");
    const viewportHeight = 192;
    const maxScrollTop = () =>
      Math.max(0, Math.trunc(list.children.length * rowHeight - viewportHeight));
    let scrollTop = 0;
    Object.defineProperties(list, {
      clientHeight: { value: viewportHeight },
      scrollHeight: { get: () => Math.round(list.children.length * rowHeight) },
      scrollTop: {
        get: () => Math.min(scrollTop, maxScrollTop()),
        set: (value: number) => {
          scrollTop = Math.min(Math.max(0, Math.trunc(value)), maxScrollTop());
        },
      },
    });
    // Model fractional row positions and a WebView that rounds scrollTop writes.
    function rowRect(row: Element): DOMRect {
      const index = Array.from(list.children).indexOf(row);
      return new DOMRect(0, index * rowHeight - list.scrollTop, 0, rowHeight);
    }
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.parentElement === list ? rowRect(this) : new DOMRect();
    });

    return { list, maxScrollTop, rowRect };
  }

  async function receive(next: ChatMessage): Promise<void> {
    snapshot.messages = [...snapshot.messages, next];
    await vi.advanceTimersByTimeAsync(750);
    expect(find("#chat-messages").lastElementChild?.textContent).toContain(next.text);
  }

  function mockAvatarImages(): void {
    vi.stubGlobal("Image", function () {
      const image = document.createElement("img");
      image.decode = async () => undefined;
      return image;
    });
  }

  it.each([true, false])(
    "確定時に対象チャンネルの読み込み済み画像だけを保存する (%s)",
    async (loaded) => {
      layoutChat();
      mockAvatarImages();
      vi.stubGlobal(
        "URL",
        class extends URL {
          static override createObjectURL = vi
            .fn()
            .mockReturnValueOnce("blob:other")
            .mockReturnValueOnce("blob:target");
        },
      );
      const drawImage = vi.fn((image: HTMLImageElement) => {
        expect(find('[data-message-id="original"]').isConnected).toBe(true);
        expect(image.src).toBe("blob:target");
      });
      vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
        drawImage,
      } as unknown as CanvasRenderingContext2D);
      vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(
        "data:image/png;base64,AQID",
      );
      const otherUrl = "https://yt3.ggpht.com/other=s32";
      const targetUrl = "https://yt3.ggpht.com/target=s32";
      mocks.invoke.mockImplementation(async (command, args) => {
        if (command === "load_chat_avatar") {
          if (args?.url === targetUrl && !loaded) return new Promise(() => {});
          return [1, 2, 3];
        }
        return desktopCommand(command, args);
      });
      snapshot = {
        ...initialSnapshot,
        messages: [
          {
            ...message("other", "はる", otherChannel),
            authorAvatarUrl: otherUrl,
            authorAvatarMatchesChannel: true,
          },
          { ...message("original"), authorAvatarUrl: targetUrl, authorAvatarMatchesChannel: true },
        ],
      };
      await connect();
      await vi.advanceTimersByTimeAsync(100);
      expect(find('[data-message-id="other"] .avatar img').getAttribute("src")).toBe("blob:other");
      expect(document.querySelector('[data-message-id="original"] .avatar img') !== null).toBe(
        loaded,
      );
      openBan();
      find<HTMLButtonElement>("#confirm-ban").click();
      await vi.advanceTimersByTimeAsync(100);
      expect(drawImage).toHaveBeenCalledTimes(loaded ? 1 : 0);
      expect(mocks.invoke).toHaveBeenCalledWith("ban_user", {
        user: { channelId: channel, name: "はる" },
        comment: "コメント original",
        ...(loaded ? { avatar: [1, 2, 3] } : {}),
      });
      expect(mocks.invoke.mock.calls.filter(([command]) => command === "load_chat_avatar")).toEqual(
        [
          ["load_chat_avatar", { url: otherUrl }],
          ["load_chat_avatar", { url: targetUrl }],
        ],
      );
    },
  );

  it("設定で保存画像をローカル表示し、破損画像と旧BANを頭文字で表示する", async () => {
    const legacyChannel = "UC_DEMO00000000000000003";
    settings.bannedUsers = [
      { channelId: channel, name: "はる", hasAvatar: true },
      { channelId: otherChannel, name: "はる", hasAvatar: true },
      { channelId: legacyChannel, name: "りん" },
    ];
    mockAvatarImages();
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === "load_banned_user_avatar") {
        if (args?.channelId === channel) return new Uint8Array([1, 2, 3]).buffer;
        throw new Error("画像を読み込めませんでした。");
      }
      return desktopCommand(command, args);
    });
    await openOptions();
    expect(find("#banned-users li:nth-child(1) img").getAttribute("src")).toBe(
      "data:image/png;base64,AQID",
    );
    expect(find("#banned-users li:nth-child(2) .avatar").textContent).toBe("は");
    expect(find("#banned-users li:nth-child(3) .avatar").textContent).toBe("り");
    expect(find("#banned-users li:nth-child(3) .ban-comment").textContent).toBe(
      "コメントの記録なし",
    );
    expect(document.querySelectorAll("#banned-users img")).toHaveLength(1);
    expect(mocks.invoke.mock.calls.filter(([command]) => command.includes("avatar"))).toEqual([
      ["load_banned_user_avatar", { channelId: channel }],
      ["load_banned_user_avatar", { channelId: otherChannel }],
    ]);
  });

  it("最下部で新着に追従し、過去の行とBAN操作を保ち、最下部で追従を再開する", async () => {
    const { list, maxScrollTop, rowRect } = layoutChat(48.4);
    find<HTMLInputElement>('#readout input[value="off"]').click();
    const earlier = Array.from({ length: 248 }, (_, index) =>
      message(`earlier-${index}`, "はる", otherChannel),
    );
    snapshot = { ...initialSnapshot, messages: [...earlier, message("original")] };
    await connect();
    expect(list.scrollTop).toBe(maxScrollTop());
    await receive(message("first", "はる", otherChannel));
    expect(list.scrollTop).toBe(maxScrollTop());
    await receive(message("second", "はる", otherChannel));
    expect(list.scrollTop).toBe(maxScrollTop());

    // Even a short scroll away from the bottom pauses following.
    list.scrollTop -= 20;
    const original = find('[data-message-id="original"]');
    const originalTop = rowRect(original).top;
    const actions = find<HTMLDetailsElement>('[data-message-id="original"] details');
    actions.querySelector("summary")?.click();
    const ban = find<HTMLButtonElement>('[data-message-id="original"] button');
    ban.focus();
    await receive(message("third", "はる", otherChannel));
    await receive(message("fourth", "はる", otherChannel));
    await receive(message("fifth", "はる", otherChannel));
    expect(Math.abs(rowRect(original).top - originalTop)).toBeLessThan(1);
    expect(actions.open).toBe(true);
    expect(document.activeElement).toBe(ban);

    list.scrollTop += Math.ceil(rowRect(original).top) + 2;
    const banAnchorTop = rowRect(original).top;
    const neighbor = find('[data-message-id="first"]');
    const neighborTop = rowRect(neighbor).top;
    ban.click();
    await receive(message("sixth", "はる", otherChannel));
    expect(find<HTMLDialogElement>("#ban-user-dialog").open).toBe(true);
    expect(find("#ban-user-question").textContent).toBe("はるをBANしますか？");
    expect(Math.abs(rowRect(original).top - banAnchorTop)).toBeLessThan(1);
    find<HTMLButtonElement>("#confirm-ban").click();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.invoke.mock.calls.filter(([command]) => command === "ban_user")).toEqual([
      ["ban_user", { user: { channelId: channel, name: "はる" }, comment: "コメント original" }],
    ]);
    expect(original.isConnected).toBe(false);
    expect(Math.abs(rowRect(neighbor).top - neighborTop)).toBeLessThan(1);
    expect(list.scrollTop).toBeLessThan(maxScrollTop());

    list.scrollTop = maxScrollTop();
    await receive(message("seventh", "はる", otherChannel));
    expect(list.scrollTop).toBe(maxScrollTop());
    await receive(message("eighth", "はる", otherChannel));
    expect(list.scrollTop).toBe(maxScrollTop());
  });

  it.each([
    { label: "操作なしなら追従しない", returnedToBottom: false },
    { label: "手動で最下部に戻ったら追従する", returnedToBottom: true },
  ])("BANで下の行が消えた後、$label", async ({ returnedToBottom }) => {
    const { list, maxScrollTop } = layoutChat();
    find<HTMLInputElement>('#readout input[value="off"]').click();
    snapshot = {
      ...initialSnapshot,
      messages: [
        ...Array.from({ length: 5 }, (_, index) => message(`past-${index}`, "はる", otherChannel)),
        message("original"),
        message("survivor", "はる", otherChannel),
        message("tail-1"),
        message("tail-2"),
        message("tail-3"),
      ],
    };
    await connect();
    list.scrollTop = 96;
    openBan();
    find<HTMLButtonElement>("#confirm-ban").click();
    await vi.advanceTimersByTimeAsync(0);
    expect(list.scrollTop).toBe(96);
    expect(list.scrollTop).toBe(maxScrollTop());

    if (returnedToBottom) {
      list.scrollTop = 48;
      list.dispatchEvent(new Event("scroll"));
      list.scrollTop = maxScrollTop();
      list.dispatchEvent(new Event("scroll"));
    }
    await receive(message("new", "はる", otherChannel));
    expect(list.scrollTop).toBe(returnedToBottom ? maxScrollTop() : 96);
    list.scrollTop = maxScrollTop();
    await receive(message("after-return", "はる", otherChannel));
    expect(list.scrollTop).toBe(maxScrollTop());
  });

  it("最古の行が表示件数の上限を超えても、開いているメニューを保持する", async () => {
    const { list } = layoutChat();
    find<HTMLInputElement>('#readout input[value="off"]').click();
    snapshot = {
      ...initialSnapshot,
      messages: [
        message("original"),
        ...Array.from({ length: 249 }, (_, index) =>
          message(`other-${index}`, "はる", otherChannel),
        ),
      ],
    };
    await connect();
    list.scrollTop = 0;
    const actions = find<HTMLDetailsElement>('[data-message-id="original"] details');
    find('[data-message-id="original"] summary').click();
    await receive(message("new", "はる", otherChannel));
    expect(actions.isConnected).toBe(true);
    expect(actions.open).toBe(true);
    expect(list.scrollTop).toBe(0);

    find<HTMLButtonElement>('[data-message-id="original"] button').click();
    find<HTMLButtonElement>("#confirm-ban").click();
    await vi.advanceTimersByTimeAsync(0);
    expect(actions.isConnected).toBe(false);
    expect(list.children).toHaveLength(250);
    expect(settings.bannedUsers).toEqual([
      { channelId: channel, name: "はる", commentPreview: "コメント original" },
    ]);
  });

  it("Escapeとキャンセルで変更せず、IDがない投稿者のBANを無効にする", async () => {
    const unknown = message("unknown");
    delete unknown.authorChannelId;
    snapshot = { ...initialSnapshot, messages: [message("original"), unknown] };
    await connect();
    expect(find<HTMLButtonElement>('[data-message-id="unknown"] button').disabled).toBe(true);
    openBan();
    find("#ban-user-dialog").dispatchEvent(new Event("cancel", { cancelable: true }));
    expect(find<HTMLDialogElement>("#ban-user-dialog").open).toBe(false);
    find<HTMLButtonElement>('[data-message-id="original"] button').click();
    find<HTMLButtonElement>("#cancel-ban").click();
    expect(find<HTMLDialogElement>("#ban-user-dialog").open).toBe(false);
    expect(find("#chat-messages").children).toHaveLength(2);
    expect(mocks.invoke.mock.calls.some(([command]) => command === "ban_user")).toBe(false);
  });

  it("同じ投稿者のコメントが増えても、BAN操作元の本文をプレーンテキストで表示する", async () => {
    const original = { ...message("original"), text: "<b>操作元</b> 👩🏽‍💻" };
    snapshot = { ...initialSnapshot, messages: [original] };
    await connect();
    openBan();
    await receive(message("newer"));
    find<HTMLButtonElement>("#confirm-ban").click();
    await vi.advanceTimersByTimeAsync(0);
    await openOptions();
    const preview = find("#banned-users .ban-comment");
    expect(preview.textContent).toBe(`コメント: ${original.text}`);
    expect(preview.childElementCount).toBe(0);
    expect(preview.hasAttribute("title")).toBe(false);
  });

  it("チャンネルIDで一致するコメントを除外し、再起動と配信切替を経て確認なしで解除する", async () => {
    await openOnDesktop("X11; Linux x86_64");
    const original = message("original");
    const sameName = message("same-name", "はる", otherChannel);
    snapshot = { ...initialSnapshot, messages: [original, sameName] };
    await connect();
    openBan();
    find<HTMLButtonElement>("#confirm-ban").click();
    await vi.advanceTimersByTimeAsync(0);
    expect(find<HTMLDialogElement>("#ban-user-dialog").open).toBe(false);
    expect(find("#chat-messages").textContent).not.toContain(original.text);
    expect(find("#chat-messages").textContent).toContain(sameName.text);

    const renamed = message("renamed", "新しい名前");
    snapshot.messages = [original, sameName, renamed];
    await vi.advanceTimersByTimeAsync(750);
    expect(find("#chat-messages").textContent).not.toContain(renamed.text);
    expect(mocks.invoke.mock.calls.some(([command]) => command === "speak_comment")).toBe(false);
    await restartDesktop();
    await connect("https://www.youtube.com/watch?v=bbbbbbbbbbb");
    expect(find("#chat-messages").children).toHaveLength(1);
    await openOptions();
    expect(find("#banned-users strong").textContent).toBe("はる");
    expect(find("#banned-users small").textContent).toBe(channel);
    expect(find("#banned-users-empty").hidden).toBe(true);
    find<HTMLButtonElement>("#banned-users button").click();
    await vi.waitFor(() => expect(find("#banned-users-empty").hidden).toBe(false));
    expect(mocks.invoke).toHaveBeenCalledWith("unban_user", { channelId: channel });
    await closeOptions();
    await vi.advanceTimersByTimeAsync(1);
    const fresh = message("fresh", "新しい名前");
    snapshot.messages = [original, sameName, renamed, fresh];
    await vi.advanceTimersByTimeAsync(750);
    expect(find("#chat-messages").children).toHaveLength(2);
    expect(find("#chat-messages").textContent).toContain(fresh.text);
    expect(mocks.invoke).toHaveBeenCalledWith("speak_comment", {
      revision: 0,
      text: fresh.text,
      volume: 100,
    });

    await restartDesktop();
    snapshot.messages = snapshot.messages.map((row) => ({ ...row, firstSeenAt: Date.now() }));
    await connect("https://www.youtube.com/watch?v=bbbbbbbbbbb");
    expect(find("#chat-messages").children).toHaveLength(2);
    expect(find("#chat-messages").textContent).toContain(fresh.text);
    expect(find("#chat-messages").textContent).not.toContain(renamed.text);
  });

  it("確定した瞬間から、保存待ちの間もBAN対象を表示・読み上げ・採点しない", async () => {
    let finishWrite = () => {};
    const write = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === "ban_user") await write;
      return desktopCommand(command, args);
    });
    settings.score.verification = "authenticated";
    settings.score.enabled = true;
    await openOnDesktop("X11; Linux x86_64");
    const original = message("original");
    snapshot = { ...initialSnapshot, messages: [original] };
    await connect();
    openBan();
    find<HTMLButtonElement>("#confirm-ban").click();
    expect(find("#chat-messages").textContent).not.toContain(original.text);

    const fresh = { ...message("fresh"), text: "採点に送ってはいけない本文".repeat(7) };
    const other = {
      ...message("other", "他の投稿者", otherChannel),
      text: "対象外の本文".repeat(12),
    };
    snapshot.messages = [original, fresh, other];
    await vi.advanceTimersByTimeAsync(750);
    expect(find("#chat-messages").textContent).not.toContain(fresh.text);
    expect(mocks.invoke).not.toHaveBeenCalledWith("score_chat_comment", {
      engine: "gemini",
      body: fresh.text,
      authorChannelId: channel,
    });
    expect(mocks.invoke).not.toHaveBeenCalledWith("speak_comment", {
      revision: 0,
      text: fresh.text,
    });
    expect(find("#chat-messages").textContent).toContain(other.text);
    finishWrite();
    await vi.waitFor(() => expect(find<HTMLDialogElement>("#ban-user-dialog").open).toBe(false));
    expect(find("#chat-messages").children).toHaveLength(1);
  });

  it("保存に失敗した場合はコメントを表示し直して、変更前の状態でキャンセルできる", async () => {
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === "ban_user") throw new Error("保存に失敗");
      return desktopCommand(command, args);
    });
    const original = message("original");
    snapshot = { ...initialSnapshot, messages: [original] };
    await connect();
    openBan();
    find<HTMLButtonElement>("#confirm-ban").click();
    await vi.waitFor(() => expect(find("#ban-user-error").hidden).toBe(false));
    expect(find("#chat-messages").textContent).toContain(original.text);
    find<HTMLButtonElement>("#cancel-ban").click();
    expect(find<HTMLDialogElement>("#ban-user-dialog").open).toBe(false);
    expect(settings.bannedUsers).toEqual([]);
  });
});

describe("YouTube アカウントの状態表示", () => {
  const cacheSetting = "youtube-account-display";
  const originalKey = "1".repeat(64);
  const selectedKey = "2".repeat(64);

  function signedIn(
    handle: string | null = null,
    accountKey: string | null = originalKey,
    channelPending = false,
  ) {
    return { status: "signedIn", handle, accountKey, channelPending };
  }

  function remember(handle: string | null = null): void {
    localStorage.setItem(
      cacheSetting,
      JSON.stringify(handle && { handle, accountKey: originalKey }),
    );
  }

  function expectStatus(label: string): void {
    expect(find("#youtube-account-status").textContent).toBe(label);
    expect(find("#settings-account-status").textContent).toBe(label);
  }

  function expectAccountAction(action?: "login" | "logout" | "recover"): void {
    const loginButton = find<HTMLButtonElement>("#open-login");
    expect(loginButton.hidden).toBe(action !== "login" && action !== "recover");
    if (action === "login") expect(loginButton.textContent).toBe("Googleログイン");
    if (action === "recover") expect(loginButton.textContent).toBe("専用 Chrome を開く");
    expect(find<HTMLButtonElement>("#logout").hidden).toBe(action !== "logout");
  }

  function requests() {
    return mocks.invoke.mock.calls
      .filter(([command]) => command === "youtube_account")
      .map(([, args]) => args);
  }

  function focusWindow(): void {
    if (!mocks.focusWindow) throw new Error("Missing native window focus listener");
    mocks.focusWindow();
  }

  it("起動時は状態を確認してから操作を表示し、チャンネルの取得中もログイン済みと分かる", async () => {
    let confirmSignIn!: (value: unknown) => void;
    account = new Promise((resolve) => {
      confirmSignIn = resolve;
    });
    await openOnDesktop("Macintosh");
    expectStatus("アカウント確認中");
    expectAccountAction();

    let provideHandle!: (value: unknown) => void;
    account = new Promise((resolve) => {
      provideHandle = resolve;
    });
    confirmSignIn(signedIn(null, originalKey, true));
    await vi.advanceTimersByTimeAsync(0);
    expectStatus("ログイン中（チャンネル確認中）");
    expectAccountAction("logout");

    provideHandle(signedIn("@sample-channel"));
    await vi.advanceTimersByTimeAsync(0);
    expectStatus("ログイン中：@sample-channel");
    expectAccountAction("logout");
  });

  it("アカウントを確認できない場合は専用 Chrome を開いて確認を再開できる", async () => {
    let finishCheck!: (value: unknown) => void;
    account = new Promise((resolve) => {
      finishCheck = resolve;
    });
    await openOnDesktop("Macintosh");
    await openOptions();
    expectStatus("アカウント確認中");
    expectAccountAction();

    finishCheck({ status: "unavailable" });
    await vi.advanceTimersByTimeAsync(0);
    expectStatus("アカウントを確認できません");
    expectAccountAction("recover");

    account = { status: "loginWindowOpen" };
    find<HTMLButtonElement>("#open-login").click();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.invoke).toHaveBeenCalledWith("open_login");
    expectStatus("ログイン用 Chrome を使用中");
    expectAccountAction();

    account = signedIn("@recovered");
    await vi.advanceTimersByTimeAsync(1000);
    expectStatus("ログイン中：@recovered");
    expectAccountAction("logout");
  });

  it("旧版からの更新後は専用 Chrome に残ったログインを確認し、両画面に表示する", async () => {
    account = signedIn("@sample-channel");
    await openOnDesktop("Macintosh");
    expectStatus("ログイン中：@sample-channel");
    expect(requests().map((request) => request?.includeHandle)).toEqual([false, true]);
    const status = find("#youtube-account-status");
    expect(status.matches("button, a, [tabindex]")).toBe(false);
    expect(document.querySelector("main #open-login")).toBeNull();
    const count = requests().length;
    await openOptions();
    expectStatus("ログイン中：@sample-channel");
    expect(requests()).toHaveLength(count);

    const commands = mocks.invoke.mock.calls.map(([command]) => command);
    for (const command of ["open_login", "connect_chat", "submit_comment", "set_automatic"]) {
      expect(commands).not.toContain(command);
    }
    expect(mocks.startRecognition).not.toHaveBeenCalled();
  });

  it("ログイン用 Chrome の終了後にログインを確認してから、新しいハンドルを取得する", async () => {
    await openOnDesktop("Macintosh");
    expectStatus("ログアウト中");
    expectAccountAction("login");

    await openOptions();
    let finishCheck: (value: unknown) => void = vi.fn();
    account = new Promise((resolve) => {
      finishCheck = resolve;
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expectStatus("ログアウト中");
    account = { status: "loginWindowOpen" };
    find<HTMLButtonElement>("#open-login").click();
    await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("open_login"));
    await vi.advanceTimersByTimeAsync(0);
    expectStatus("ログイン用 Chrome を使用中");
    expectAccountAction();
    expect(find("#login-feedback").textContent).toContain("閉じないときは手動で終了");
    const loginStarted = requests().length - 1;
    focusWindow();
    finishCheck(signedIn("@late"));
    await vi.advanceTimersByTimeAsync(60_000);
    expectStatus("ログイン用 Chrome を使用中");
    expect(
      requests()
        .slice(loginStarted)
        .every((request) => request?.includeHandle === false),
    ).toBe(true);

    account = { status: "checking" };
    await vi.advanceTimersByTimeAsync(1000);
    expectStatus("アカウント確認中");
    expect(find("#login-feedback").hidden).toBe(true);
    account = signedIn("@selected", selectedKey);
    await vi.advanceTimersByTimeAsync(1000);
    expectStatus("ログイン中：@selected");
    expectAccountAction("logout");
    expect(
      requests()
        .slice(-2)
        .map((request) => request?.includeHandle),
    ).toEqual([false, true]);
    expect(JSON.parse(localStorage.getItem(cacheSetting)!)).toEqual({
      accountKey: selectedKey,
      handle: "@selected",
    });
    expect(mocks.invoke.mock.calls.map(([command]) => command)).not.toContain("connect_chat");
  });

  it("ログイン確認前にアプリを再起動しても、完了したログインからハンドルを取得できる", async () => {
    await openOnDesktop("Macintosh");
    expectStatus("ログアウト中");
    await openOptions();
    account = { status: "loginWindowOpen" };
    find<HTMLButtonElement>("#open-login").click();
    await vi.advanceTimersByTimeAsync(0);
    expectStatus("ログイン用 Chrome を使用中");

    account = { status: "unavailable" };
    await restartDesktop();
    expectStatus("アカウントを確認できません");
    account = signedIn("@selected", selectedKey);
    focusWindow();
    await vi.advanceTimersByTimeAsync(0);
    expectStatus("ログイン中：@selected");
    expect(requests().map((request) => request?.includeHandle)).toEqual([false, false, true]);
  });

  it("ライブの接続と表示を保ったままログインとログアウトを行い、閲覧と読み上げを続ける", async () => {
    const existing = {
      id: "existing",
      author: "視聴者",
      text: "接続時のコメント",
      firstSeenAt: Date.now(),
      own: false,
      ownershipKnown: false,
    };
    const guestSnapshot = {
      ...initialSnapshot,
      signedOut: true,
      identityKnown: false,
      canPost: false,
      account: "",
      messages: [existing],
    };
    snapshot = guestSnapshot;
    await openOnDesktop("Macintosh");
    expectStatus("ログアウト中");
    expectAccountAction("login");
    await connect();
    await openOptions();

    function expectConnected(): void {
      expect(find<HTMLButtonElement>("#connect").hidden).toBe(true);
      expect(find<HTMLButtonElement>("#disconnect").hidden).toBe(false);
      expect(find<HTMLInputElement>("#stream-url").readOnly).toBe(true);
      expect(find("#target-title").textContent).toBe(initialSnapshot.title);
      expect(find("#chat-messages").textContent).toContain(existing.text);
    }

    account = { status: "loginWindowOpen" };
    find<HTMLButtonElement>("#open-login").click();
    await vi.advanceTimersByTimeAsync(0);
    expectStatus("ログイン用 Chrome を使用中");
    expectConnected();

    account = signedIn("@sample-channel");
    snapshot = { ...initialSnapshot, messages: [existing] };
    await vi.advanceTimersByTimeAsync(2000);
    expectStatus("ログイン中：@sample-channel");
    expectAccountAction("logout");
    expectConnected();
    await closeOptions();
    await enableAutomatic();
    const editor = find<HTMLTextAreaElement>("#comment");
    editor.value = "下書き";
    editor.dispatchEvent(new Event("input"));
    const send = find<HTMLButtonElement>("#send");
    expect(send.disabled).toBe(false);
    await openOptions();

    const handleCommand = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === "logout_youtube") account = { status: "signedOut" };
      return handleCommand(command, args);
    });
    find<HTMLButtonElement>("#logout").click();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.invoke).toHaveBeenCalledWith("logout_youtube");
    expectStatus("ログアウト中");
    expectAccountAction("login");
    expect(localStorage.getItem(cacheSetting)).toBe(JSON.stringify("signedOut"));
    expectConnected();

    await closeOptions();
    await vi.advanceTimersByTimeAsync(750);
    expect(send.disabled).toBe(true);
    expect(find<HTMLInputElement>("#automatic").checked).toBe(false);
    expect(find<HTMLInputElement>("#automatic").disabled).toBe(true);
    send.click();
    expect(mocks.invoke).not.toHaveBeenCalledWith("submit_comment", expect.anything());

    snapshot = { ...guestSnapshot, epoch: "guest-after-logout" };
    await vi.advanceTimersByTimeAsync(750);
    const afterLogout = {
      ...existing,
      id: "guest",
      text: "ログアウト後の新着",
      firstSeenAt: Date.now(),
    };
    snapshot.messages = [existing, afterLogout];
    await vi.advanceTimersByTimeAsync(750);
    expect(find("#chat-messages").textContent).toContain(afterLogout.text);
    expect(mocks.invoke).toHaveBeenCalledWith("speak_comment", {
      revision: expect.any(Number),
      text: afterLogout.text,
      volume: 100,
    });
    expectConnected();
    expect(mocks.invoke.mock.calls.filter(([command]) => command === "connect_chat")).toHaveLength(
      1,
    );
    expect(mocks.invoke).not.toHaveBeenCalledWith("disconnect_chat", expect.anything());

    await restartDesktop();
    expectStatus("ログアウト中");
    expectAccountAction("login");
    expect(find<HTMLButtonElement>("#connect").hidden).toBe(false);
    expect(find<HTMLButtonElement>("#disconnect").hidden).toBe(true);
  });

  it("失敗したログアウトを再試行でき、成功後は確認中だった古いハンドルを無視する", async () => {
    account = signedIn("@sample-channel");
    await openOnDesktop("Macintosh");
    await openOptions();
    const logout = find<HTMLButtonElement>("#logout");
    let failLogout!: (error: Error) => void;
    const pendingLogout = new Promise((_resolve, reject) => {
      failLogout = reject;
    });
    mocks.invoke.mockImplementationOnce(() => pendingLogout);
    logout.click();
    logout.click();
    expect(logout.disabled).toBe(true);
    expect(
      mocks.invoke.mock.calls.filter(([command]) => command === "logout_youtube"),
    ).toHaveLength(1);

    failLogout(new Error("専用セッションからログアウトできませんでした。"));
    await vi.advanceTimersByTimeAsync(0);
    expectStatus("ログイン中：@sample-channel");
    expectAccountAction("logout");
    expect(logout.disabled).toBe(false);
    expect(find("#login-feedback").textContent).toContain("ログアウトできませんでした");

    account = { status: "unavailable" };
    await vi.advanceTimersByTimeAsync(30_000);
    expectStatus("アカウントを確認できません");
    expectAccountAction("logout");

    let finishPreviousCheck!: (reading: unknown) => void;
    account = new Promise((resolve) => {
      finishPreviousCheck = resolve;
    });
    focusWindow();
    expectStatus("アカウント確認中");
    expectAccountAction("logout");

    logout.click();
    await vi.advanceTimersByTimeAsync(0);
    finishPreviousCheck(signedIn("@sample-channel"));
    await vi.advanceTimersByTimeAsync(0);
    expectStatus("ログアウト中");
    expectAccountAction("login");
    expect(find("#login-feedback").hidden).toBe(true);
    expect(
      mocks.invoke.mock.calls.filter(([command]) => command === "logout_youtube"),
    ).toHaveLength(2);
  });

  it("失敗後に専用セッションのログアウトを確認できたら再試行を表示しない", async () => {
    account = signedIn("@sample-channel");
    await openOnDesktop("Macintosh");
    await openOptions();
    mocks.invoke.mockRejectedValueOnce(new Error("専用セッションを確認できませんでした。"));
    find<HTMLButtonElement>("#logout").click();
    await vi.advanceTimersByTimeAsync(0);
    expectAccountAction("logout");

    account = { status: "signedOut" };
    focusWindow();
    await vi.advanceTimersByTimeAsync(0);
    expectStatus("ログアウト中");
    expectAccountAction("login");
    expect(find("#login-feedback").hidden).toBe(true);
  });

  it("ログイン確認とハンドルの取得で同じ再試行回数の上限を使う", async () => {
    account = { status: "checking" };
    await openOnDesktop("Macintosh");
    await vi.advanceTimersByTimeAsync(7000);
    account = signedIn();
    await vi.advanceTimersByTimeAsync(5000);
    expectStatus("ログイン中（チャンネル取得不可）");
    expectAccountAction("logout");
    expect(requests()).toHaveLength(12);
    expect(requests().some((request) => request?.includeHandle === true)).toBe(true);
  });

  it.each([
    [signedIn(), "ログイン中（チャンネル取得不可）"],
    [{ status: "busy" }, "アカウントを確認できません"],
    [{ status: "checking" }, "アカウントを確認できません"],
  ] as const)("確認が未完了の場合に再試行を打ち切る (%o)", async (reading, fallback) => {
    remember();
    account = reading;
    await openOnDesktop("Macintosh");
    expectStatus(reading.status === "signedIn" ? fallback : "アカウント確認中");
    await vi.advanceTimersByTimeAsync(60_000);
    expectStatus(fallback);
    const firstRequest = requests();
    expect(firstRequest).toHaveLength(12);
    expect(new Set(firstRequest.map((request) => request?.requestId)).size).toBe(1);
    expect(firstRequest.every((request) => request?.includeHandle === true)).toBe(true);

    account = { status: "signedOut" };
    focusWindow();
    await vi.advanceTimersByTimeAsync(0);
    expectStatus("ログアウト中");
    expect(requests().at(-1)?.includeHandle).toBe(false);
    expect(requests().at(-1)?.requestId).not.toBe(firstRequest[0]?.requestId);
  });

  it("通信失敗後に同じ選択を確認できれば、通常のポーリングは保存した表示を再利用する", async () => {
    remember("@original");
    account = signedIn("@original");
    await openOnDesktop("Macintosh");
    account = { status: "checking" };
    await vi.advanceTimersByTimeAsync(30_000);
    expectStatus("ログイン中：@original");

    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === "youtube_account") throw new Error("通信に失敗");
      return desktopCommand(command, args);
    });
    await vi.advanceTimersByTimeAsync(11_000);
    expectStatus("アカウントを確認できません");
    expect(requests()).toHaveLength(13);

    mocks.invoke.mockImplementation(async (command, args) => desktopCommand(command, args));
    account = signedIn("@ignored");
    await vi.advanceTimersByTimeAsync(59_000);
    expectStatus("アカウントを確認できません");
    await vi.advanceTimersByTimeAsync(1000);
    expectStatus("ログイン中：@original");
    expect(requests()).toHaveLength(14);
    expect(
      requests()
        .slice(1)
        .every((request) => request?.includeHandle === false),
    ).toBe(true);
    expect(JSON.parse(localStorage.getItem(cacheSetting)!).handle).toBe("@original");
  });

  it("再起動直後の一時的な未ログインでハンドルを消さず、新しいページで確認する", async () => {
    remember("@original");
    account = { status: "signedOut" };
    await openOnDesktop("Windows");
    expectStatus("アカウント確認中");
    expectAccountAction();
    expect(JSON.parse(localStorage.getItem(cacheSetting)!).handle).toBe("@original");
    expect(find<HTMLButtonElement>("#send").disabled).toBe(true);

    account = signedIn("@renamed");
    await vi.advanceTimersByTimeAsync(1000);
    expectStatus("ログイン中：@renamed");
    expect(requests()).toHaveLength(2);
    expect(requests()[1]?.requestId).not.toBe(requests()[0]?.requestId);
    expect(JSON.parse(localStorage.getItem(cacheSetting)!).handle).toBe("@renamed");
  });

  it("再起動後も未ログインなら再確認でキャッシュを破棄する", async () => {
    remember("@original");
    account = { status: "signedOut" };
    await openOnDesktop("Windows");
    await vi.advanceTimersByTimeAsync(1000);
    expect(requests()).toHaveLength(2);
    expectStatus("ログアウト中");
    expectAccountAction("login");
    expect(localStorage.getItem(cacheSetting)).toBe(JSON.stringify("signedOut"));
  });

  it("再起動時の再確認に失敗してもキャッシュだけでログイン済みにしない", async () => {
    remember("@original");
    account = { status: "signedOut" };
    await openOnDesktop("Windows");
    account = { status: "unavailable" };
    await vi.advanceTimersByTimeAsync(1000);
    expectStatus("アカウントを確認できません");
    expectAccountAction("recover");
    account = signedIn(null, selectedKey);
    focusWindow();
    await vi.advanceTimersByTimeAsync(0);
    expectStatus("ログイン中（チャンネル取得不可）");
    expect(localStorage.getItem(cacheSetting)).toBe("null");
  });

  it("前面に戻るたびに確認し直しても最初の期限を超えない", async () => {
    account = new Promise(() => {});
    await openOnDesktop("Macintosh");
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(4000);
      focusWindow();
    }
    await vi.advanceTimersByTimeAsync(3000);
    expectStatus("アカウントを確認できません");
    expectAccountAction("recover");
  });

  it("確認の途中でログアウトに失敗してもチャンネル確認中のままにしない", async () => {
    account = signedIn(null, null, true);
    await openOnDesktop("Macintosh");
    await openOptions();
    expectStatus("ログイン中（チャンネル確認中）");
    mocks.invoke.mockRejectedValueOnce(new Error("ログアウトに失敗しました"));
    find<HTMLButtonElement>("#logout").click();
    await vi.advanceTimersByTimeAsync(0);
    expectStatus("ログイン中（チャンネル取得不可）");
    expectAccountAction("logout");
  });

  it("配信接続で確認を中断したときはチャンネル確認中のままにしない", async () => {
    account = signedIn(null, null, true);
    await openOnDesktop("Macintosh");
    expectStatus("ログイン中（チャンネル確認中）");
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === "connect_chat") return new Promise(() => {});
      return desktopCommand(command, args);
    });
    find<HTMLInputElement>("#stream-url").value = streamUrl;
    find<HTMLFormElement>("#connection-form").dispatchEvent(
      new Event("submit", { cancelable: true }),
    );
    await vi.advanceTimersByTimeAsync(15_000);
    expectStatus("ログイン中（チャンネル取得不可）");
  });

  it("再起動時の取得失敗では照合できたキャッシュだけを表示し、取得できれば更新する", async () => {
    remember("@original");
    account = signedIn();
    await openOnDesktop("Windows");
    expectStatus("ログイン中：@original");
    await vi.advanceTimersByTimeAsync(11_000);
    expectStatus("ログイン中：@original");

    account = signedIn(null, null);
    await restartDesktop();
    await vi.advanceTimersByTimeAsync(11_000);
    expectStatus("ログイン中（チャンネル取得不可）");
    expect(JSON.parse(localStorage.getItem(cacheSetting)!).handle).toBe("@original");

    account = signedIn("@renamed");
    await restartDesktop();
    expectStatus("ログイン中：@renamed");
    expect(JSON.parse(localStorage.getItem(cacheSetting)!).handle).toBe("@renamed");
  });

  it("通常はアカウントメニューの読み込みを待つが、照合できないと判明したら表示を外す", async () => {
    remember("@original");
    account = signedIn("@original");
    await openOnDesktop("Macintosh");
    account = signedIn(null, null, true);
    await vi.advanceTimersByTimeAsync(30_000);
    expectStatus("ログイン中：@original");
    account = signedIn(null, null);
    await vi.advanceTimersByTimeAsync(1000);
    expectStatus("ログイン中（チャンネル取得不可）");
    expect(
      requests()
        .slice(1)
        .every((request) => request?.includeHandle === false),
    ).toBe(true);
    account = signedIn();
    await vi.advanceTimersByTimeAsync(1000);
    expectStatus("ログイン中：@original");
  });

  it("アプリに戻ったときは直前の定期確認を破棄し、新しい選択を確認する", async () => {
    remember("@original");
    account = signedIn("@original");
    await openOnDesktop("Macintosh");
    let finishPrevious: (value: unknown) => void = vi.fn();
    account = new Promise((resolve) => {
      finishPrevious = resolve;
    });
    await vi.advanceTimersByTimeAsync(30_000);
    const previousRequest = requests().at(-1)?.requestId;
    account = signedIn(null, selectedKey);
    focusWindow();
    await vi.advanceTimersByTimeAsync(0);
    finishPrevious(signedIn());
    await vi.advanceTimersByTimeAsync(0);
    expectStatus("ログイン中（チャンネル取得不可）");
    expect(requests().at(-1)?.requestId).not.toBe(previousRequest);
    expect(requests().at(-1)?.includeHandle).toBe(false);
    expect(localStorage.getItem(cacheSetting)).toBe("null");
  });

  it("ログアウト後の起動では取得せず、打ち切った確認の遅い応答でも復元しない", async () => {
    remember("@original");
    let finishCheck: (value: unknown) => void = vi.fn();
    account = new Promise((resolve) => {
      finishCheck = resolve;
    });
    await openOnDesktop("Macintosh");
    expectStatus("アカウント確認中");
    await vi.advanceTimersByTimeAsync(15_000);
    expectStatus("アカウントを確認できません");
    expect(requests()).toHaveLength(1);

    account = { status: "signedOut" };
    focusWindow();
    await vi.advanceTimersByTimeAsync(0);
    finishCheck(signedIn("@late"));
    await vi.advanceTimersByTimeAsync(0);
    expectStatus("ログアウト中");
    expect(localStorage.getItem(cacheSetting)).toBe(JSON.stringify("signedOut"));
    account = signedIn("@ignored");
    await restartDesktop();
    expect(requests().at(-1)?.includeHandle).toBe(false);
    expectStatus("ログイン中（チャンネル取得不可）");
  });

  it("配信中のゲスト表示と専用セッションのログアウトを区別してハンドルを消す", async () => {
    remember("@original");
    account = signedIn("@original");
    await openOnDesktop("Macintosh");
    await connect();
    account = { status: "unavailable" };
    snapshot = {
      ...initialSnapshot,
      account: "",
      signedOut: true,
      identityKnown: false,
      canPost: false,
    };
    await vi.advanceTimersByTimeAsync(750);
    expectStatus("アカウントを確認できません");
    expect(JSON.parse(localStorage.getItem(cacheSetting)!).handle).toBe("@original");

    account = { status: "signedOut" };
    focusWindow();
    await vi.advanceTimersByTimeAsync(0);
    expectStatus("ログアウト中");
    expect(localStorage.getItem(cacheSetting)).toBe(JSON.stringify("signedOut"));
    account = signedIn();
    focusWindow();
    await vi.advanceTimersByTimeAsync(0);
    expectStatus("ログイン中（チャンネル取得不可）");
  });

  it("接続とチャンネル変更は照合だけを行い、別チャンネルの表示を再利用しない", async () => {
    remember("@original");
    account = signedIn("@original");
    await openOnDesktop("Macintosh");
    let finishConnect = () => {};
    const pendingConnect = new Promise<void>((resolve) => {
      finishConnect = resolve;
    });
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === "connect_chat") await pendingConnect;
      return desktopCommand(command, args);
    });
    find<HTMLInputElement>("#stream-url").value = streamUrl;
    find<HTMLFormElement>("#connection-form").dispatchEvent(
      new Event("submit", { cancelable: true }),
    );
    focusWindow();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(requests()).toHaveLength(1);
    expectStatus("ログイン中：@original");

    account = { status: "busy" };
    finishConnect();
    await vi.advanceTimersByTimeAsync(0);
    expectStatus("ログイン中：@original");
    account = signedIn();
    await vi.advanceTimersByTimeAsync(1000);
    expectStatus("ログイン中：@original");
    const previousRequest = requests().at(-1)?.requestId;

    snapshot = { ...initialSnapshot, account: "@selected", canPost: false };
    account = signedIn("@selected", selectedKey);
    await vi.advanceTimersByTimeAsync(750);
    expectStatus("ログイン中（チャンネル取得不可）");
    expect(localStorage.getItem(cacheSetting)).toBe("null");
    expect(requests().at(-1)?.requestId).not.toBe(previousRequest);
    expect(
      requests()
        .slice(1)
        .every((request) => request?.includeHandle === false),
    ).toBe(true);
    expect(find<HTMLButtonElement>("#send").disabled).toBe(true);
    expect(find<HTMLInputElement>("#automatic").disabled).toBe(true);

    await restartDesktop();
    expectStatus("ログイン中：@selected");
    expect(requests().at(-1)?.includeHandle).toBe(true);
  });

  it("接続・定期確認・切断では同じ選択を照合し、配信者名やキャッシュだけで投稿を許可しない", async () => {
    account = signedIn("@viewer");
    await openOnDesktop("Macintosh");
    expectStatus("ログイン中：@viewer");
    const loading = {
      ...initialSnapshot,
      ready: false,
      identityKnown: false,
      account: "",
      canPost: false,
    };
    snapshot = loading;
    account = signedIn(null, null, true);
    find<HTMLInputElement>("#stream-url").value = streamUrl;
    find<HTMLFormElement>("#connection-form").requestSubmit();
    await vi.advanceTimersByTimeAsync(0);
    expectStatus("ログイン中：@viewer");
    snapshot = {
      ...initialSnapshot,
      title: "@streamer の配信",
      account: "",
      accountPhoto: "viewer-photo",
      canPost: false,
    };
    await vi.advanceTimersByTimeAsync(750);
    expectStatus("ログイン中：@viewer");
    const withHandle = { ...snapshot, account: "@viewer" };
    // The chat adapter restarts observation before exposing a newly found handle.
    snapshot = loading;
    await vi.advanceTimersByTimeAsync(750);
    expectStatus("ログイン中：@viewer");
    expect(find<HTMLInputElement>("#automatic").disabled).toBe(true);
    snapshot = withHandle;
    await vi.advanceTimersByTimeAsync(750);
    expect(find("#target-title").textContent).toBe("@streamer の配信");
    expectStatus("ログイン中：@viewer");
    account = signedIn();
    await vi.advanceTimersByTimeAsync(31_000);
    expectStatus("ログイン中：@viewer");
    mocks.recognize("下書き");
    expect(find<HTMLButtonElement>("#send").disabled).toBe(true);
    expect(find<HTMLInputElement>("#automatic").disabled).toBe(true);

    account = { status: "checking" };
    find("#disconnect").click();
    await vi.advanceTimersByTimeAsync(0);
    expectStatus("ログイン中：@viewer");
    account = signedIn();
    await vi.advanceTimersByTimeAsync(1000);
    expectStatus("ログイン中：@viewer");
    expect(requests().filter((args) => args?.includeHandle)).toHaveLength(1);
    expect(mocks.invoke).not.toHaveBeenCalledWith("submit_comment", expect.anything());
    account = signedIn(null, null, true);
    await connect();
    await vi.advanceTimersByTimeAsync(12_000);
    expectStatus("ログイン中（チャンネル取得不可）");
  });

  it("接続で中断した初回のハンドル確認を再開し、遅れた応答を破棄する", async () => {
    remember();
    let resolveOld!: (value: unknown) => void;
    account = new Promise((resolve) => {
      resolveOld = resolve;
    });
    await openOnDesktop("Macintosh");
    account = signedIn("@viewer", selectedKey);
    await connect();
    resolveOld(signedIn("@old"));
    await vi.advanceTimersByTimeAsync(0);
    expectStatus("ログイン中：@viewer");
    expect(requests().map((args) => args?.includeHandle)).toEqual([true, true]);
  });
});

describe("ログイン状態に応じたライブチャットの読み上げ", () => {
  const guestSnapshot = {
    ...initialSnapshot,
    signedOut: true,
    identityKnown: false,
    canPost: false,
    account: "",
  };

  it("未ログインの新着を複数回のポーリングで読み、再接続時の既存コメントを除外する", async () => {
    const existing = {
      id: "existing",
      author: "視聴者",
      text: "既存コメント",
      firstSeenAt: Date.now(),
      own: false,
      ownershipKnown: false,
    };
    const first = { ...existing, id: "first", text: "最初の新着" };
    const second = { ...existing, id: "second", text: "次の新着" };
    snapshot = { ...guestSnapshot, messages: [existing] };
    await connect();
    expect(mocks.invoke).not.toHaveBeenCalledWith("speak_comment", expect.anything());
    snapshot = { ...snapshot, messages: [existing, first] };
    await vi.advanceTimersByTimeAsync(750);
    snapshot = { ...snapshot, messages: [existing, first, second] };
    await vi.advanceTimersByTimeAsync(750);

    find<HTMLButtonElement>("#disconnect").click();
    await vi.waitFor(() => expect(find("#connection-status").textContent).toBe("未接続"));
    snapshot = { ...snapshot, epoch: "second", messages: [second] };
    await connect();
    snapshot = { ...snapshot, messages: [existing, first, second] };
    await vi.advanceTimersByTimeAsync(750);
    expect(mocks.invoke.mock.calls.filter(([command]) => command === "speak_comment")).toEqual([
      ["speak_comment", { text: first.text, revision: 0, volume: 100 }],
      ["speak_comment", { text: second.text, revision: 0, volume: 100 }],
    ]);
  });

  it("ログイン状態の切り替えで読み上げを止め、本人確認が戻るまでのコメントを後追いしない", async () => {
    const guestMessage = {
      id: "guest",
      author: "視聴者",
      text: "未ログイン中の新着",
      firstSeenAt: Date.now(),
      own: false,
      ownershipKnown: false,
    };
    const unknown = { ...guestMessage, id: "unknown", text: "本人確認中のコメント" };
    const own = { ...unknown, id: "own", own: true, ownershipKnown: true };
    const viewer = { ...own, id: "viewer", own: false, text: "ログイン後の新着" };
    const invoke = mocks.invoke.getMockImplementation()!;
    let finishSpeech!: () => void;
    const speech = new Promise<void>((resolve) => {
      finishSpeech = resolve;
    });
    mocks.invoke.mockImplementation((command, args) =>
      command === "speak_comment" && args?.text === guestMessage.text
        ? speech
        : invoke(command, args),
    );
    snapshot = guestSnapshot;
    await connect();
    snapshot = { ...guestSnapshot, messages: [guestMessage] };
    await vi.advanceTimersByTimeAsync(750);

    snapshot = { ...guestSnapshot, signedOut: false, messages: [guestMessage, unknown] };
    await vi.advanceTimersByTimeAsync(750);
    expect(mocks.invoke).toHaveBeenCalledWith("cancel_speech", { revision: 1 });
    snapshot = {
      ...initialSnapshot,
      account: "",
      accountPhoto: "confirmed-avatar",
      messages: [guestMessage, unknown],
    };
    await vi.advanceTimersByTimeAsync(750);
    // The OS completes the canceled speech before starting the next comment.
    finishSpeech();
    snapshot = { ...snapshot, messages: [guestMessage, unknown, own, viewer] };
    await vi.advanceTimersByTimeAsync(750);
    expect(mocks.invoke.mock.calls.filter(([command]) => command === "speak_comment")).toEqual([
      ["speak_comment", { text: guestMessage.text, revision: 0, volume: 100 }],
      ["speak_comment", { text: viewer.text, revision: 1, volume: 100 }],
    ]);
  });
});

describe("Grok のクラウド認識と自動投稿", () => {
  const firstPart = "次の配信では";
  const lastPart = "青葉スタジオを紹介します。";
  const fullText = firstPart + lastPart;
  const responseTimeMs = 100;

  class OneSecondVad extends Vad {
    override readonly SPEECH_END_GRACE_MS = 1000;
  }

  it.each([
    { waitMs: 1000, pauseMs: 900, beforeEnd: [], afterEnd: [fullText] },
    { waitMs: 3000, pauseMs: 900, beforeEnd: [], afterEnd: [fullText] },
    { waitMs: 1000, pauseMs: 1200, beforeEnd: [firstPart], afterEnd: [firstPart, lastPart] },
    { waitMs: 3000, pauseMs: 1200, beforeEnd: [], afterEnd: [fullText] },
  ])(
    "無音待ち $waitMs ms と文中の間 $pauseMs ms で確定後の投稿を確認する",
    async ({ waitMs, pauseMs, beforeEnd, afterEnd }) => {
      confirmSend = true;
      await connect();
      await enableAutomatic();
      const fetchClient = vi.fn<typeof fetch>();
      for (const text of afterEnd) {
        fetchClient.mockImplementationOnce(async () => {
          await new Promise((resolve) => setTimeout(resolve, responseTimeMs));
          return Response.json({ text });
        });
      }
      const provider = new GrokSttProvider("test-key", "ja-JP", [], fetchClient);
      provider.onResult(mocks.recognize);
      const createProcessor = vi.spyOn(MockAudioContext.prototype, "createScriptProcessor");
      const pipeline = await createExternalPipeline(provider, {
        ...(waitMs === 1000 ? { VadClass: OneSecondVad } : {}),
      });

      try {
        const processor = createProcessor.mock.results[0];
        if (processor?.type !== "return") throw new Error("音声入力が初期化されていません");
        const play = async (frame: Float32Array<ArrayBuffer>, durationMs: number) => {
          for (let elapsed = 0; elapsed < durationMs; elapsed += 30) {
            processor.value.onaudioprocess?.({ inputBuffer: { getChannelData: () => frame } });
            await vi.advanceTimersByTimeAsync(Math.min(30, durationMs - elapsed));
          }
        };
        const voice = Float32Array.from(
          { length: 1440 },
          (_, index) => 0.2 * Math.sin((2 * Math.PI * index) / 48),
        );
        const silence = new Float32Array(1440);
        const postedTexts = () =>
          mocks.invoke.mock.calls
            .filter(([command, args]) => command === "submit_comment" && args?.automatic === true)
            .map(([, args]) => args?.text);

        await play(voice, 360);
        await play(silence, pauseMs);
        expect(fetchClient).toHaveBeenCalledTimes(beforeEnd.length);
        expect(postedTexts()).toEqual(beforeEnd);

        await play(voice, 360);
        await play(silence, waitMs - 1);
        expect(fetchClient).toHaveBeenCalledTimes(beforeEnd.length);
        await vi.advanceTimersByTimeAsync(1);
        expect(fetchClient).toHaveBeenCalledTimes(afterEnd.length);
        await vi.advanceTimersByTimeAsync(responseTimeMs - 1);
        expect(postedTexts()).toEqual(beforeEnd);
        await vi.advanceTimersByTimeAsync(1);
        expect(postedTexts()).toEqual(afterEnd);

        await play(silence, 3000);
        expect(fetchClient).toHaveBeenCalledTimes(afterEnd.length);
        expect(postedTexts()).toEqual(afterEnd);
      } finally {
        await pipeline.stop();
      }
    },
  );
});

describe("Voice Live Comment の投稿操作", () => {
  it("Gemini Liveの確定した追記だけを既存の自動投稿に渡す", async () => {
    confirmSend = true;
    await connect();
    await enableAutomatic();
    let final = (_event: LiveFinal) => undefined as void;
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === "gemini_live_open") {
        const channel = args?.events as { onmessage: typeof final } | undefined;
        if (!channel) throw new Error("Gemini Live の通知が初期化されていません");
        final = channel.onmessage;
        return;
      }
      return desktopCommand(command, args);
    });
    const createProcessor = vi.spyOn(MockAudioContext.prototype, "createScriptProcessor");
    const microphone = new MicrophoneInput();
    await microphone.start();
    const processor = createProcessor.mock.results[0];
    if (processor?.type !== "return") throw new Error("音声入力が初期化されていません");
    const audioProcessor = processor.value;
    const pipeline = await openGeminiLiveRecognition({
      openInput: async () => microphone,
      signal: new AbortController().signal,
      apiKey: "test-key",
      language: "ja-JP",
      onResult: mocks.recognize,
      onError: vi.fn(),
    });
    const voice = Float32Array.from(
      { length: 1440 },
      (_, index) => 0.2 * Math.sin((2 * Math.PI * index) / 48),
    );
    const frame = (data: Float32Array<ArrayBuffer>) => {
      audioProcessor.onaudioprocess?.({ inputBuffer: { getChannelData: () => data } });
    };
    const speak = async () => {
      for (let index = 0; index < 10; index++) {
        frame(voice);
        await vi.advanceTimersByTimeAsync(30);
      }
      frame(new Float32Array(1440));
      await vi.advanceTimersByTimeAsync(3000);
    };
    const posted = () =>
      mocks.invoke.mock.calls
        .filter(([command, args]) => command === "submit_comment" && args?.automatic === true)
        .map(([, args]) => args?.text);
    try {
      await speak();
      expect(posted()).toEqual([]);
      final({ type: "final", text: "右に行きます。", afterActivityEnd: true });
      await vi.advanceTimersByTimeAsync(0);

      await speak();
      final({ type: "final", text: "右に行きます。ヤグラに乗ります。", afterActivityEnd: true });
      await vi.advanceTimersByTimeAsync(0);

      await speak();
      final({ type: "final", text: "左に行きます。ヤグラに乗ります。", afterActivityEnd: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(posted()).toEqual(["右に行きます。", "ヤグラに乗ります。"]);
    } finally {
      await pipeline.stop();
      microphone.stop();
    }
  });

  it("初回起動では認識結果を下書きにして、編集した本文を手動で送信できる", async () => {
    confirmSend = true;
    const automatic = find<HTMLInputElement>("#automatic");
    expect(automatic.checked).toBe(false);
    expect(automatic.disabled).toBe(true);
    await connect();
    mocks.recognize("認識された文");
    const editor = find<HTMLTextAreaElement>("#comment");
    expect(editor.value).toBe("認識された文");
    expect(automatic.checked).toBe(false);
    expect(mocks.invoke).not.toHaveBeenCalledWith("set_automatic", expect.anything());
    expect(mocks.invoke).not.toHaveBeenCalledWith("submit_comment", expect.anything());

    editor.value = "修正した文";
    find<HTMLButtonElement>("#send").click();
    await vi.waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("submit_comment", {
        session: 1,
        text: "修正した文",
        attempted: expect.objectContaining({ onmessage: expect.any(Function) }),
        automatic: false,
        revision: 0,
        expectedEpoch: initialSnapshot.epoch,
      }),
    );
    await vi.waitFor(() => expect(editor.value).toBe(""));
  });

  it("手動送信の結果が不明なら編集した下書きを残す", async () => {
    await connect();
    mocks.recognize("認識された文");
    const editor = find<HTMLTextAreaElement>("#comment");
    editor.value = "修正した文";
    find<HTMLButtonElement>("#send").click();

    await vi.waitFor(() =>
      expect(find("#send-status").textContent).toBe("送信結果を確認できません。"),
    );
    expect(editor.value).toBe("修正した文");
  });

  it("通常時は自動投稿の状態をスイッチだけで示し、有効化の失敗は表示する", async () => {
    const toggle = find<HTMLInputElement>('#automatic[role="switch"]');
    const status = find("#automatic-status");
    expect(toggle.checked).toBe(false);
    expect(status.hidden).toBe(true);

    await connect();
    await enableAutomatic();
    expect(status.hidden).toBe(true);
    expect(status.textContent).toBe("");

    toggle.click();
    expect(toggle.checked).toBe(false);
    expect(status.hidden).toBe(true);

    const error = "自動投稿を有効にできませんでした。";
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === "set_automatic" && args?.enabled) throw new Error(error);
      return desktopCommand(command, args);
    });
    toggle.click();
    const notification = find("#send-status");
    await vi.waitFor(() => expect(notification.textContent).toBe(error));
    expect(notification.hidden).toBe(false);
    expect(toggle.checked).toBe(false);
    expect(status.hidden).toBe(true);
  });

  it("保存済みの ON は次回起動で投稿先を確認してから復元する", async () => {
    confirmSend = true;
    snapshot = { ...initialSnapshot, accountPhoto: "previous-photo" };
    await connect();
    await enableAutomatic();
    expect(localStorage.getItem("automatic-destination")).not.toContain(streamUrl);

    mocks.recognize("最初の起動の候補");
    await vi.advanceTimersByTimeAsync(0);
    expect(find("#send-status").hidden).toBe(true);
    expect(find("#send-status").textContent).toBe("");
    expect(mocks.invoke).toHaveBeenCalledWith("submit_comment", {
      session: 1,
      text: "最初の起動の候補",
      attempted: expect.objectContaining({ onmessage: expect.any(Function) }),
      automatic: true,
      revision: 1,
      expectedEpoch: initialSnapshot.epoch,
    });
    expect(find<HTMLTextAreaElement>("#comment").value).toBe("");

    await restartDesktop();
    expect(find<HTMLInputElement>("#stream-url").value).toBe("");
    expect(mocks.invoke).not.toHaveBeenCalledWith("connect_chat", expect.anything());
    expect(find<HTMLInputElement>("#automatic").checked).toBe(true);
    const status = find("#automatic-status");
    expect(status.hidden).toBe(false);
    expect(status.textContent).toBe("投稿先の確認待ち");
    snapshot = { ...initialSnapshot, canPost: false, identityKnown: false, account: "" };
    await connect();

    mocks.recognize("確認前の候補");
    expect(mocks.invoke).not.toHaveBeenCalledWith("set_automatic", expect.anything());
    expect(mocks.invoke).not.toHaveBeenCalledWith("submit_comment", expect.anything());

    snapshot = { ...initialSnapshot, account: "", accountPhoto: "new-photo" };
    await vi.advanceTimersByTimeAsync(1000);
    expect(find<HTMLInputElement>("#automatic").checked).toBe(true);
    expect(status.hidden).toBe(false);
    expect(mocks.invoke).not.toHaveBeenCalledWith("set_automatic", expect.anything());

    snapshot = { ...initialSnapshot, accountPhoto: "new-photo" };
    await vi.advanceTimersByTimeAsync(1000);
    expect(status.hidden).toBe(true);
    mocks.recognize("次回起動の候補");
    await vi.waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("submit_comment", {
        session: 1,
        text: "次回起動の候補",
        attempted: expect.objectContaining({ onmessage: expect.any(Function) }),
        automatic: true,
        revision: 1,
        expectedEpoch: initialSnapshot.epoch,
      }),
    );
    expect(find<HTMLTextAreaElement>("#comment").value).toBe("確認前の候補");
  });

  it.each([
    { previousState: "旧版の設定に自動投稿がない", switchOff: false },
    { previousState: "直前の起動で手動で OFF にした", switchOff: true },
  ])("$previousState 場合は再起動後も下書きにする", async ({ switchOff }) => {
    if (switchOff) {
      await connect();
      await enableAutomatic();
      find<HTMLInputElement>("#automatic").click();
    }

    await restartDesktop();
    await connect();
    mocks.recognize("次回起動の候補");
    expect(find<HTMLInputElement>("#automatic").checked).toBe(false);
    expect(find<HTMLTextAreaElement>("#comment").value).toBe("次回起動の候補");
    expect(mocks.invoke).not.toHaveBeenCalledWith("set_automatic", expect.anything());
    expect(mocks.invoke).not.toHaveBeenCalledWith("submit_comment", expect.anything());
  });

  it("以前保存された配信 URL を照合用ハッシュに移行する", async () => {
    localStorage.setItem("automatic-destination", JSON.stringify([streamUrl, "@me", ""]));
    await restartDesktop();
    await vi.waitFor(() => expect(find<HTMLInputElement>("#automatic").checked).toBe(true));
    expect(localStorage.getItem("automatic-destination")).toBe(
      JSON.stringify([fingerprint(streamUrl), "@me", ""]),
    );
    expect(find<HTMLInputElement>("#stream-url").value).toBe("");
    await connect();
    await vi.waitFor(() => expect(find("#automatic-status").hidden).toBe(true));
    expect(find<HTMLInputElement>("#automatic").checked).toBe(true);
  });

  it("保存済みの ON は接続前に OFF にできる", async () => {
    await connect();
    await enableAutomatic();
    await restartDesktop();
    find<HTMLInputElement>("#automatic").click();
    await connect();
    mocks.recognize("手動の候補");
    expect(find<HTMLInputElement>("#automatic").checked).toBe(false);
    expect(find<HTMLTextAreaElement>("#comment").value).toBe("手動の候補");
    expect(mocks.invoke).not.toHaveBeenCalledWith("submit_comment", expect.anything());
  });

  it("前回と別の配信に接続すると保存済みの ON を解除する", async () => {
    await connect();
    await enableAutomatic();
    await restartDesktop();
    await connect("https://www.youtube.com/watch?v=lmnopqrstuv");
    mocks.recognize("別の配信の候補");
    expect(find<HTMLInputElement>("#automatic").checked).toBe(false);
    expect(find<HTMLTextAreaElement>("#comment").value).toBe("別の配信の候補");
    expect(mocks.invoke).not.toHaveBeenCalledWith("set_automatic", expect.anything());
    expect(mocks.invoke).not.toHaveBeenCalledWith("submit_comment", expect.anything());

    await restartDesktop();
    expect(find<HTMLInputElement>("#automatic").checked).toBe(false);
  });

  it("同じ配信でも別のアカウントなら保存済みの ON を解除する", async () => {
    await connect();
    await enableAutomatic();
    await restartDesktop();
    snapshot = { ...snapshot, account: "@other" };
    await connect();
    mocks.recognize("別のアカウントの候補");
    expect(find<HTMLInputElement>("#automatic").checked).toBe(false);
    expect(find<HTMLTextAreaElement>("#comment").value).toBe("別のアカウントの候補");
    expect(mocks.invoke).not.toHaveBeenCalledWith("set_automatic", expect.anything());
  });

  it("同じプロフィール画像で本人確認できればハンドルが表示されなくても復元する", async () => {
    const accountPhoto = "abcdefghijklmnopqrstuvwxyz";
    snapshot = { ...initialSnapshot, accountPhoto };
    await connect();
    await enableAutomatic();
    await restartDesktop();
    snapshot = { ...initialSnapshot, account: "", accountPhoto };
    await connect();
    await vi.waitFor(() => expect(find("#automatic-status").hidden).toBe(true));
    expect(find<HTMLInputElement>("#automatic").checked).toBe(true);
  });

  it("投稿先を確認する前に音声認識が停止したら保存済みの ON を解除する", async () => {
    await connect();
    await enableAutomatic();
    await restartDesktop();
    mocks.recognitionState("listening");
    mocks.recognitionState("idle");
    await connect();
    expect(find<HTMLInputElement>("#automatic").checked).toBe(false);
    expect(mocks.invoke).not.toHaveBeenCalledWith("set_automatic", expect.anything());
  });

  it("投稿先の確認が失われた後に有効化の応答が届いても ON に戻らない", async () => {
    await connect();
    await enableAutomatic();
    await restartDesktop();
    enableRequest = new Promise((resolve) => window.setTimeout(resolve, 2000));
    await connect();
    expect(mocks.invoke).toHaveBeenCalledWith("set_automatic", {
      session: 1,
      revision: 1,
      enabled: true,
    });
    snapshot = { ...snapshot, epoch: "changed" };
    await vi.advanceTimersByTimeAsync(2000);
    mocks.recognize("切り替え後の候補");
    expect(find<HTMLInputElement>("#automatic").checked).toBe(false);
    expect(find<HTMLTextAreaElement>("#comment").value).toBe("切り替え後の候補");
    expect(mocks.invoke).not.toHaveBeenCalledWith("submit_comment", expect.anything());

    await restartDesktop();
    expect(find<HTMLInputElement>("#automatic").checked).toBe(false);
  });

  it("送信結果が不明なら自動投稿を解除して、後続候補も自動では送らない", async () => {
    await connect();
    await enableAutomatic();
    mocks.recognize("最初の文");
    mocks.recognize("次の文");

    await vi.waitFor(() => expect(find<HTMLInputElement>("#automatic").checked).toBe(false));
    expect(mocks.invoke).toHaveBeenCalledWith("set_automatic", {
      session: 1,
      enabled: false,
      revision: 2,
    });
    mocks.recognize("手動の候補");
    await vi.advanceTimersByTimeAsync(1000);
    expect(
      mocks.invoke.mock.calls.filter(([command]) => command === "submit_comment"),
    ).toHaveLength(1);
    expect(find<HTMLTextAreaElement>("#comment").value).toContain("手動の候補");
    await restartDesktop();
    expect(find<HTMLInputElement>("#automatic").checked).toBe(false);
  });

  it("接続先の確認世代が変わると自動投稿を解除する", async () => {
    await connect();
    await enableAutomatic();

    snapshot = { ...snapshot, epoch: "second" };
    await vi.advanceTimersByTimeAsync(1000);
    expect(find<HTMLInputElement>("#automatic").checked).toBe(false);
    expect(find("#automatic-status").hidden).toBe(true);
    expect(find("#send-status").hidden).toBe(false);
    expect(find("#send-status").textContent).toBe(
      "投稿先を確認できなくなったため、自動投稿を停止しました。",
    );
    mocks.recognize("再接続後の候補");
    expect(mocks.invoke).not.toHaveBeenCalledWith("submit_comment", expect.anything());
  });

  it("ログインが切れたら投稿を止め、ボタンを押すまでログイン用 Chrome を開かない", async () => {
    account = { status: "signedIn", handle: "@me", accountKey: "1".repeat(64) };
    await openOnDesktop("Macintosh");
    await connect();
    await enableAutomatic();

    const message = "設定の「Googleログイン」を押して専用 Chrome でログインしてください。";
    account = { status: "signedOut" };
    snapshot = {
      ...snapshot,
      signedOut: true,
      canPost: false,
      identityKnown: false,
      account: "",
      message,
    };
    await vi.advanceTimersByTimeAsync(1000);

    expect(find("#connection-status").textContent).toBe(message);
    expect(find<HTMLInputElement>("#automatic").checked).toBe(false);
    expect(find<HTMLInputElement>("#automatic").disabled).toBe(true);
    mocks.recognize("ログイン切れ後の候補");
    expect(find<HTMLButtonElement>("#send").disabled).toBe(true);
    expect(mocks.invoke).not.toHaveBeenCalledWith("submit_comment", expect.anything());
    expect(mocks.invoke).not.toHaveBeenCalledWith("open_login");

    find<HTMLButtonElement>("#open-settings").click();
    await vi.waitFor(() => expect(find<HTMLDialogElement>("#settings-dialog").open).toBe(true));
    find<HTMLButtonElement>("#settings-dialog #open-login").click();
    await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("open_login"));
  });
});

describe("認識中の表示と音声認識ログ", () => {
  function log() {
    return find<HTMLTextAreaElement>("#recognition-log");
  }

  it("認識エラーだけを8秒で消し、停止状態、マイクの案内、自動投稿の停止理由とログを残す", async () => {
    settings.recognition.showRecognitionLog = true;
    await openOnDesktop("Windows");
    await connect();
    await enableAutomatic();
    mocks.recognitionState("starting");
    mocks.microphoneState("permission-denied");
    mocks.recognitionState("idle");
    mocks.progress("failed");
    mocks.recognitionError(new Error("OSの設定から許可してください。"));
    const error = find("#recognition-error");
    const history = log().value;
    expect(history).toContain("音声認識エラー");
    expect(history).not.toContain("OSの設定");
    await vi.advanceTimersByTimeAsync(7999);
    expect(error.hidden).toBe(false);
    expect(error.textContent).toBe("OSの設定から許可してください。");
    await vi.advanceTimersByTimeAsync(1);
    expect(error.hidden).toBe(true);
    expect(error.textContent).toBe("");
    expect(log().value).toBe(history);
    expect(find("#microphone-status").textContent).toContain("許可されていません");
    expect(find("#recognition-status").dataset.active).toBe("false");
    expect(find("#toggle-recognition").textContent).toBe("認識を開始");
    expect(find("#send-status").textContent).toContain("自動投稿を停止");
    expect(find<HTMLInputElement>("#automatic").checked).toBe(false);
    expect(mocks.startRecognition).not.toHaveBeenCalled();
    expect(mocks.invoke).not.toHaveBeenCalledWith("submit_comment", expect.anything());
  });

  it.each(["接続失敗", "応答なし"])(
    "7秒後に別の発話が失敗したら「%s」をそこから8秒表示し、ログがオフなら記録しない",
    async (message) => {
      mocks.recognitionState("listening");
      mocks.progress("failed");
      mocks.recognitionError(new Error("接続失敗"));
      await vi.advanceTimersByTimeAsync(7000);
      mocks.progress("detected");
      mocks.progress("failed");
      mocks.recognitionError(new Error(message));
      const error = find("#recognition-error");
      expect(error.textContent).toBe(message);
      await vi.advanceTimersByTimeAsync(7999);
      expect(error.textContent).toBe(message);
      await vi.advanceTimersByTimeAsync(1);
      expect(error.hidden).toBe(true);
      expect(log().value).toBe("");
      expect(find("#recognition-status").textContent).toBe("認識中");
      expect(mocks.stopRecognition).not.toHaveBeenCalled();
    },
  );

  it("同じ認識処理の停止時に同じエラーが再通知されても表示を延長しない", async () => {
    mocks.recognitionState("listening");
    mocks.progress("failed");
    mocks.recognitionState("stopping");
    mocks.recognitionError(new Error("入力失敗"));
    await vi.advanceTimersByTimeAsync(7000);
    mocks.recognitionState("idle");
    mocks.recognitionError(new Error("入力失敗"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(find("#recognition-error").hidden).toBe(true);
  });

  it("認識の再試行で前のエラーを消し、同じ開始エラーも改めて8秒表示する", async () => {
    settings.recognition.grokKey = "test-key";
    settings.recognition.grokVerification = "authenticated";
    localStorage.setItem("provider", "grok");
    await openOnDesktop("Windows");
    mocks.startRecognition.mockRejectedValue(new Error("開始失敗"));
    const start = find("#toggle-recognition");
    const error = find("#recognition-error");
    start.click();
    await vi.advanceTimersByTimeAsync(7000);
    expect(error.textContent).toBe("開始失敗");
    start.click();
    expect(error.hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(7999);
    expect(error.textContent).toBe("開始失敗");
    await vi.advanceTimersByTimeAsync(1);
    expect(error.hidden).toBe(true);
    expect(mocks.startRecognition).toHaveBeenCalledTimes(2);
  });

  it("認識を手動で停止すると自動投稿を解除し、通常メッセージの領域を残さない", async () => {
    settings.recognition.grokKey = "test-key";
    settings.recognition.grokVerification = "authenticated";
    localStorage.setItem("provider", "grok");
    await openOnDesktop("Windows");
    await connect();
    await enableAutomatic();
    mocks.recognitionState("listening");
    mocks.progress("sent");
    find("#toggle-recognition").click();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.stopRecognition).toHaveBeenCalledOnce();
    expect(find<HTMLInputElement>("#automatic").checked).toBe(false);
    expect(mocks.invoke).toHaveBeenCalledWith(
      "set_automatic",
      expect.objectContaining({ enabled: false }),
    );
    expect(find("#send-status").hidden).toBe(true);
    expect(find("#send-status").textContent).toBe("");
    expect(find("#recognition-status").textContent).toBe("");
  });

  it("ログがオフでも音声の処理中と待機を区別し、遅れた応答で新しい処理を終えない", () => {
    const status = find("#recognition-status");
    mocks.recognitionState("listening");
    mocks.progress("detected");
    expect(status.textContent).toBe("認識中");
    for (const end of ["received", "empty", "failed", "timeout"] as const) {
      mocks.progress("sent");
      mocks.progress("late");
      mocks.progress("skipped");
      expect(status.textContent).toBe("認識中（文字起こし中）");
      mocks.progress(end);
      expect(status.textContent).toBe("認識中");
    }
    mocks.progress("local");
    expect(status.textContent).toBe("認識中（文字起こし中）");
    mocks.recognitionState("idle");
    expect(status.textContent).toBe("");
    expect(log().hidden).toBe(true);
    expect(log().value).toBe("");
  });

  it("設定画面だけでログを切り替え、再起動では表示設定だけを復元する", async () => {
    await openOnDesktop("Windows");
    expect(document.querySelector("#toggle-recognition-log")).toBeNull();
    expect(log().hidden).toBe(true);
    mocks.progress("detected");
    await openOptions();
    const toggle = find<HTMLInputElement>("#settings-dialog #showRecognitionLog");
    expect(toggle.checked).toBe(false);
    toggle.click();
    expect(log().hidden).toBe(false);
    expect(log().value).toBe("");
    await closeOptions();
    expect(log().hidden).toBe(false);
    expect(log().readOnly).toBe(true);
    expect(log().disabled).toBe(false);
    expect(log().previousElementSibling?.classList.contains("automatic")).toBe(true);
    mocks.recognitionState("listening");
    mocks.recognitionState("idle");
    expect(log().value).toMatch(/認識を開始\n\d\d:\d\d:\d\d 認識を停止$/u);
    await restartDesktop();
    expect(log().hidden).toBe(false);
    expect(log().value).toBe("");
    mocks.progress("local");
    expect(log().value).toContain("ローカル");
    await openOptions();
    find("#showRecognitionLog").click();
    expect(log().hidden).toBe(true);
    mocks.progress("sent");
    expect(log().value).toBe("");
    await closeOptions();
    await restartDesktop();
    expect(log().hidden).toBe(true);
    expect(log().value).toBe("");
  });

  it("認識中に設定でログを有効にすると、認識は再開し自動投稿はオフのままになる", async () => {
    settings.recognition.grokKey = "test-key";
    settings.recognition.grokVerification = "authenticated";
    localStorage.setItem("provider", "grok");
    await openOnDesktop("Windows");
    await connect();
    await enableAutomatic();
    mocks.recognitionState("listening");
    await openOptions();
    expect(mocks.stopRecognition).toHaveBeenCalledOnce();
    find("#showRecognitionLog").click();
    await closeOptions();
    await vi.waitFor(() => expect(mocks.startRecognition).toHaveBeenCalledOnce());
    expect(log().hidden).toBe(false);
    expect(find<HTMLInputElement>("#automatic").checked).toBe(false);
  });

  it("設定画面でログの表示設定を保存できなければメイン画面の表示も戻す", async () => {
    await openOnDesktop("Windows");
    await openOptions();
    const toggle = find<HTMLInputElement>("#showRecognitionLog");
    mocks.invoke.mockRejectedValueOnce(new Error("保存失敗"));
    toggle.click();
    expect(log().hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(toggle.checked).toBe(false);
    expect(log().hidden).toBe(true);
    expect(find("#recognition-settings-status").hidden).toBe(false);
  });

  it("結果の受信、下書きへの反映、手動送信と自動投稿の各段階を本文なしで記録する", async () => {
    settings.recognition.showRecognitionLog = true;
    settings.recognition.grokKey = "secret";
    await openOnDesktop("Macintosh");
    await connect();
    vi.setSystemTime(new Date(2026, 11, 15, 0, 3, 7));
    mocks.recognitionState("listening");
    mocks.progress("detected");
    mocks.progress("sent");
    mocks.progress("received");
    mocks.recognize("非公開の認識結果");
    const editor = find<HTMLTextAreaElement>("#comment");
    expect(editor.value).toBe("非公開の認識結果");
    editor.value = "手入力したコメント";
    editor.dispatchEvent(new Event("input"));
    let finish!: () => void;
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command !== "submit_comment") return desktopCommand(command, args);
      const channel = args?.attempted as { onmessage: () => void } | undefined;
      if (!channel) throw new Error("送信試行の通知先がありません");
      channel.onmessage();
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return { status: "sent", message: "投稿済み" };
    });
    find("#send").click();
    expect(log().value.split("\n")).toEqual([
      "00:03:07 認識を開始",
      "00:03:07 音声を検出",
      "00:03:07 音声をAPIへ送信",
      "00:03:07 文字起こし結果を受信",
      "00:03:07 認識結果欄に反映",
      "00:03:07 コメント送信なし（自動投稿オフ）",
      "00:03:07 コメント送信を試行（手動）",
    ]);
    expect(find("#send-status").hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(log().value).toMatch(/00:03:08 コメント送信成功（手動）$/u);
    expect(find("#send-status").hidden).toBe(true);
    mocks.invoke.mockImplementation(async (command, args) => desktopCommand(command, args));
    await enableAutomatic();
    mocks.progress("received");
    mocks.recognize("長".repeat(201));
    expect(log().value).toContain("送信なし（文字数超過）");
    confirmSend = true;
    mocks.recognize("送信する本文");
    await vi.advanceTimersByTimeAsync(0);
    expect(log().value).toContain("コメント送信成功（自動）");
    confirmSend = false;
    mocks.recognize("確認が必要な本文");
    await vi.advanceTimersByTimeAsync(0);
    expect(log().value).toMatch(
      /コメント送信を試行（自動）\n.*コメント送信結果不明（自動）\n.*認識結果欄に反映$/u,
    );
    expect(log().value).not.toMatch(/secret|非公開|手入力|本文|長長/u);
    expect(find("#send-status").hidden).toBe(false);
    expect(find("#send-status").textContent).toContain("確認できません");
    expect(find<HTMLInputElement>("#automatic").checked).toBe(false);
  });

  it.each(["blocked", "failed", "unknown"] as const)(
    "手動送信の %s を成功と記録せず警告を残す",
    async (outcome) => {
      settings.recognition.showRecognitionLog = true;
      await openOnDesktop("Windows");
      await connect();
      mocks.recognize("秘密の本文");
      mocks.invoke.mockImplementation(async (command, args) => {
        if (command !== "submit_comment") return desktopCommand(command, args);
        if (outcome === "failed") throw new Error("送信エラーの詳細");
        return { status: outcome, message: "確認が必要な詳細" };
      });
      find("#send").click();
      await vi.advanceTimersByTimeAsync(0);
      const expected = { blocked: "送信なし", failed: "送信失敗", unknown: "送信結果不明" };
      expect(log().value).toContain(expected[outcome] + "（手動）");
      expect(log().value.includes("試行")).toBe(outcome === "unknown");
      expect(log().value).not.toMatch(/秘密|詳細|送信成功/u);
      expect(find("#send-status").hidden).toBe(false);
      expect(find("#send-status").textContent).toContain("詳細");
      expect(find<HTMLTextAreaElement>("#comment").value).toBe("秘密の本文");
    },
  );
});
