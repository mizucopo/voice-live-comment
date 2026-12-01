import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatSnapshot } from "../src/chat-readout.js";
import type { RecognitionState } from "../src/desktop-recognition.js";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn<(command: string, args?: Record<string, unknown>) => Promise<unknown>>(),
  recognize: (_text: string) => undefined as void,
  recognitionState: (_state: RecognitionState) => undefined as void,
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, isTauri: () => false }));
vi.mock("../src/desktop-recognition.js", () => ({
  DesktopRecognition: class {
    constructor(callbacks: {
      onResult: (text: string) => void;
      onStateChange: (state: RecognitionState) => void;
    }) {
      mocks.recognize = callbacks.onResult;
      mocks.recognitionState = callbacks.onStateChange;
    }
  },
  listMicrophones: async () => [],
}));

const streamUrl = "https://www.youtube.com/watch?v=abcdefghijk";
const initialSnapshot: ChatSnapshot = {
  ready: true,
  canPost: true,
  identityKnown: true,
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
  find<HTMLInputElement>("#automatic").click();
  await vi.waitFor(() => expect(find("#automatic-status").dataset.active).toBe("true"));
}

async function openDesktop(): Promise<void> {
  vi.resetModules();
  const html = readFileSync("index.html", "utf8");
  document.body.innerHTML = new DOMParser().parseFromString(html, "text/html").body.innerHTML;
  await import("../src/main.js");
}

async function restartDesktop(): Promise<void> {
  vi.clearAllTimers();
  mocks.invoke.mockClear();
  await openDesktop();
}

beforeEach(async () => {
  vi.useFakeTimers();
  localStorage.clear();
  snapshot = initialSnapshot;
  confirmSend = false;
  enableRequest = undefined;
  mocks.invoke.mockImplementation(async (command, args) => {
    switch (command) {
      case "connect_chat":
        return { session: 1, target: args?.url };
      case "chat_snapshot":
        return snapshot;
      case "set_automatic":
        return args?.enabled ? enableRequest : undefined;
      case "submit_comment":
        return confirmSend
          ? { status: "sent", message: "送信しました。" }
          : { status: "unknown", message: "送信結果を確認できません。" };
      default:
        return undefined;
    }
  });
  await openDesktop();
});

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe("Voice Live Comment の配信接続", () => {
  it("接続開始から切断完了まで URL を読み取り専用にし、切断後は別の配信に接続できる", async () => {
    const urlInput = find<HTMLInputElement>("#stream-url");
    expect(urlInput.readOnly).toBe(false);

    const connecting = connect();
    expect(urlInput.readOnly).toBe(true);
    await connecting;
    expect(urlInput.readOnly).toBe(true);
    expect(urlInput.disabled).toBe(false);
    expect(urlInput.value).toBe(streamUrl);

    mocks.invoke.mockImplementationOnce(() => new Promise((resolve) => setTimeout(resolve, 100)));
    find<HTMLButtonElement>("#disconnect").click();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.invoke).toHaveBeenCalledWith("disconnect_chat", { session: 1 });
    expect(urlInput.readOnly).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(urlInput.readOnly).toBe(false);

    const nextUrl = "https://www.youtube.com/watch?v=lmnopqrstuv";
    await connect(nextUrl);
    expect(mocks.invoke).toHaveBeenCalledWith("connect_chat", { url: nextUrl });
    expect(urlInput.value).toBe(nextUrl);
    expect(urlInput.readOnly).toBe(true);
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
});

describe("Voice Live Comment の投稿操作", () => {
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

  it("保存済みの ON は次回起動で投稿先を確認してから復元する", async () => {
    confirmSend = true;
    snapshot = { ...initialSnapshot, accountPhoto: "previous-photo" };
    await connect();
    await enableAutomatic();

    mocks.recognize("最初の起動の候補");
    await vi.waitFor(() => expect(find("#send-status").textContent).toBe("送信しました。"));
    expect(mocks.invoke).toHaveBeenCalledWith("submit_comment", {
      session: 1,
      text: "最初の起動の候補",
      automatic: true,
      revision: 1,
      expectedEpoch: initialSnapshot.epoch,
    });
    expect(find<HTMLTextAreaElement>("#comment").value).toBe("");

    await restartDesktop();
    expect(find<HTMLInputElement>("#automatic").checked).toBe(true);
    expect(find("#automatic-status").dataset.active).toBe("false");
    snapshot = { ...initialSnapshot, canPost: false, identityKnown: false, account: "" };
    await connect();

    mocks.recognize("確認前の候補");
    expect(mocks.invoke).not.toHaveBeenCalledWith("set_automatic", expect.anything());
    expect(mocks.invoke).not.toHaveBeenCalledWith("submit_comment", expect.anything());

    snapshot = { ...initialSnapshot, account: "", accountPhoto: "new-photo" };
    await vi.advanceTimersByTimeAsync(1000);
    expect(find<HTMLInputElement>("#automatic").checked).toBe(true);
    expect(mocks.invoke).not.toHaveBeenCalledWith("set_automatic", expect.anything());

    snapshot = { ...initialSnapshot, accountPhoto: "new-photo" };
    await vi.advanceTimersByTimeAsync(1000);
    mocks.recognize("次回起動の候補");
    await vi.waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("submit_comment", {
        session: 1,
        text: "次回起動の候補",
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
    const language = find<HTMLInputElement>("#language");
    language.value = "en-US";
    language.dispatchEvent(new Event("change"));
    if (switchOff) {
      await connect();
      await enableAutomatic();
      find<HTMLInputElement>("#automatic").click();
    }

    await restartDesktop();
    expect(find<HTMLInputElement>("#language").value).toBe("en-US");
    await connect();
    mocks.recognize("次回起動の候補");
    expect(find<HTMLInputElement>("#automatic").checked).toBe(false);
    expect(find<HTMLTextAreaElement>("#comment").value).toBe("次回起動の候補");
    expect(mocks.invoke).not.toHaveBeenCalledWith("set_automatic", expect.anything());
    expect(mocks.invoke).not.toHaveBeenCalledWith("submit_comment", expect.anything());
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
    await vi.waitFor(() => expect(find("#automatic-status").dataset.active).toBe("true"));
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
