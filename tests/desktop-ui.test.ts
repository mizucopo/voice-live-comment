import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatSnapshot } from "../src/chat-readout.js";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn<(command: string, args?: Record<string, unknown>) => Promise<unknown>>(),
  recognize: (_text: string) => undefined as void,
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, isTauri: () => false }));
vi.mock("../src/desktop-recognition.js", () => ({
  DesktopRecognition: class {
    constructor(callbacks: { onResult: (text: string) => void }) {
      mocks.recognize = callbacks.onResult;
    }
  },
  listMicrophones: async () => [],
}));

const initialSnapshot: ChatSnapshot = {
  ready: true,
  canPost: true,
  identityKnown: true,
  epoch: "first",
  title: "テスト配信",
  account: "@me",
  message: "",
  messages: [],
};
let snapshot: ChatSnapshot;

function find<T extends HTMLElement>(selector: string): T {
  const target = document.querySelector<T>(selector);
  if (!target) throw new Error(`Missing ${selector}`);
  return target;
}

async function connect(): Promise<void> {
  find<HTMLInputElement>("#stream-url").value = "https://www.youtube.com/watch?v=abcdefghijk";
  find<HTMLFormElement>("#connection-form").dispatchEvent(
    new Event("submit", { cancelable: true }),
  );
  await vi.waitFor(() => expect(find<HTMLInputElement>("#automatic").disabled).toBe(false));
}

async function enableAutomatic(): Promise<void> {
  find<HTMLInputElement>("#automatic").click();
  await vi.waitFor(() => expect(find<HTMLInputElement>("#automatic").checked).toBe(true));
}

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  localStorage.clear();
  const html = readFileSync("index.html", "utf8");
  document.body.innerHTML = new DOMParser().parseFromString(html, "text/html").body.innerHTML;
  snapshot = initialSnapshot;
  mocks.invoke.mockImplementation(async (command) => {
    switch (command) {
      case "connect_chat":
        return { session: 1, target: "https://www.youtube.com/watch?v=abcdefghijk" };
      case "chat_snapshot":
        return snapshot;
      case "submit_comment":
        return { status: "unknown", message: "送信結果を確認できません。" };
      default:
        return undefined;
    }
  });
  await import("../src/main.js");
});

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe("Voice Live Comment の投稿操作", () => {
  it("初期状態の認識結果は送らず、編集した本文を明示操作で送信する", async () => {
    const automatic = find<HTMLInputElement>("#automatic");
    expect(automatic.checked).toBe(false);
    expect(automatic.disabled).toBe(true);
    await connect();
    mocks.recognize("認識された文");
    const editor = find<HTMLTextAreaElement>("#comment");
    expect(editor.value).toBe("認識された文");
    expect(mocks.invoke).not.toHaveBeenCalledWith("submit_comment", expect.anything());

    editor.value = "修正した文";
    find<HTMLButtonElement>("#send").click();
    await vi.waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("submit_comment", {
        session: 1,
        text: "修正した文",
        automatic: false,
        revision: 0,
        expectedEpoch: initialSnapshot.epoch,
      }),
    );
    expect(editor.value).toBe("修正した文");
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
  });

  it("接続先の確認世代が変わると自動投稿を解除する", async () => {
    await connect();
    await enableAutomatic();

    snapshot = { ...snapshot, epoch: "second" };
    await vi.advanceTimersByTimeAsync(1000);
    expect(find<HTMLInputElement>("#automatic").checked).toBe(false);
    mocks.recognize("再接続後の候補");
    expect(mocks.invoke).not.toHaveBeenCalledWith("submit_comment", expect.anything());
  });

  it("ログインが切れたら投稿を止め、ボタンを押すまでログイン用 Chrome を開かない", async () => {
    await connect();
    await enableAutomatic();

    const message = "投稿するには「Googleログイン」を押し、ログイン後に接続し直してください。";
    snapshot = { ...snapshot, canPost: false, identityKnown: false, account: "", message };
    await vi.advanceTimersByTimeAsync(1000);

    expect(find("#connection-status").textContent).toBe(message);
    expect(find<HTMLInputElement>("#automatic").checked).toBe(false);
    expect(find<HTMLInputElement>("#automatic").disabled).toBe(true);
    mocks.recognize("ログイン切れ後の候補");
    expect(find<HTMLButtonElement>("#send").disabled).toBe(true);
    expect(mocks.invoke).not.toHaveBeenCalledWith("submit_comment", expect.anything());
    expect(mocks.invoke).not.toHaveBeenCalledWith("open_login");

    find<HTMLButtonElement>("#open-login").click();
    await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("open_login"));
  });
});
