// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatAvatars } from "../src/chat-avatars.js";

const invoke = vi.hoisted(() =>
  vi.fn<(_command: string, _args: { url: string }) => Promise<ArrayBuffer | number[]>>(),
);
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const createObjectURL = vi.fn();
const revokeObjectURL = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  let nextUrl = 0;
  createObjectURL.mockImplementation(() => `blob:avatar-${nextUrl++}`);
  vi.stubGlobal(
    "URL",
    class extends URL {
      static override createObjectURL = createObjectURL;
      static override revokeObjectURL = revokeObjectURL;
    },
  );
  vi.stubGlobal("Image", function () {
    const image = document.createElement("img");
    image.decode = async () => undefined;
    return image;
  });
  invoke.mockResolvedValue(new ArrayBuffer(1));
});

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function avatars() {
  const list = document.createElement("ol");
  let height = 0;
  Object.defineProperty(list, "clientHeight", { get: () => height });
  const loader = new ChatAvatars(list);
  const rowHeight = 40;
  const slot = () => {
    const row = document.createElement("li");
    const rowTop = list.children.length * rowHeight;
    row.getBoundingClientRect = () => new DOMRect(0, rowTop - list.scrollTop, 200, rowHeight);
    const avatar = document.createElement("span");
    avatar.textContent = "ソ";
    row.append(avatar);
    list.append(row);
    return avatar;
  };
  const scrollTo = (start: number, rows: number) => {
    list.scrollTop = start * rowHeight;
    height = rows * rowHeight;
    list.dispatchEvent(new Event("scroll"));
  };
  return { loader, slot, scrollTo };
}

function url(index: number): string {
  return `https://yt3.ggpht.com/ytc/authorAvatar${index}=s48`;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

describe("チャットのプロフィール画像", () => {
  it("画面外の画像は取得せず、同じURLの進行中の取得とキャッシュを共有する", async () => {
    const { loader, slot, scrollTo } = avatars();
    const first = slot();
    const repeated = slot();
    const offscreen = slot();
    const pending = deferred<ArrayBuffer>();
    invoke.mockReturnValueOnce(pending.promise);
    loader.update(
      new Map([
        [first, url(0)],
        [repeated, url(0)],
        [offscreen, url(1)],
      ]),
    );

    expect(invoke).not.toHaveBeenCalled();
    scrollTo(0, 2);
    await vi.advanceTimersByTimeAsync(100);
    expect(invoke.mock.calls).toEqual([["load_chat_avatar", { url: url(0) }]]);
    expect(first.textContent).toBe("ソ");
    expect(first.querySelector("img")).toBeNull();

    pending.resolve(new ArrayBuffer(1));
    await vi.waitFor(() => expect(first.querySelector("img")?.src).toBe("blob:avatar-0"));
    expect(repeated.querySelector("img")?.src).toBe("blob:avatar-0");
    expect(offscreen.querySelector("img")).toBeNull();
    scrollTo(1, 1);
    await vi.advanceTimersByTimeAsync(100);
    scrollTo(0, 2);
    await vi.advanceTimersByTimeAsync(100);
    expect(first.querySelector("img")?.src).toBe("blob:avatar-0");
    const replacement = slot();
    scrollTo(3, 1);
    loader.update(new Map([[replacement, url(0)]]));
    expect(replacement.querySelector("img")?.src).toBe("blob:avatar-0");
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("同時取得を制限し、待機中に画面外になった行を飛ばし、失敗した行を再取得しない", async () => {
    const { loader, slot, scrollTo } = avatars();
    const slots = Array.from({ length: 5 }, slot);
    const pending = Array.from({ length: 3 }, () => deferred<ArrayBuffer>());
    for (const request of pending) invoke.mockReturnValueOnce(request.promise);
    loader.update(new Map(slots.map((avatar, index) => [avatar, url(index)])));
    scrollTo(0, 5);
    await vi.advanceTimersByTimeAsync(100);
    expect(invoke.mock.calls.map(([, args]) => args.url)).toEqual([url(0), url(1), url(2)]);

    const [first] = slots;
    if (!first) throw new Error("Missing avatar fixture");
    scrollTo(4, 1);
    pending[0]?.reject(new Error("Network request failed"));
    await vi.advanceTimersByTimeAsync(100);
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenNthCalledWith(4, "load_chat_avatar", { url: url(4) }),
    );
    scrollTo(0, 1);
    await vi.advanceTimersByTimeAsync(100);
    expect(invoke).toHaveBeenCalledTimes(4);
    expect(first.querySelector("img")).toBeNull();
    expect(first.textContent).toBe("ソ");
    for (const request of pending.slice(1)) request.resolve(new ArrayBuffer(1));
  });

  it("同じ行のURLが変わった場合は画像を差し替え、数値配列のIPC応答にも対応する", async () => {
    const { loader, slot, scrollTo } = avatars();
    const avatar = slot();
    loader.update(new Map([[avatar, url(0)]]));
    scrollTo(0, 1);
    await vi.advanceTimersByTimeAsync(100);
    await vi.waitFor(() => expect(avatar.querySelector("img")?.src).toBe("blob:avatar-0"));

    invoke.mockResolvedValueOnce([1, 2, 3]);
    loader.update(new Map([[avatar, url(1)]]));
    expect(avatar.querySelector("img")).toBeNull();
    await vi.advanceTimersByTimeAsync(100);
    await vi.waitFor(() => expect(avatar.querySelector("img")?.src).toBe("blob:avatar-1"));
    expect(createObjectURL).toHaveBeenLastCalledWith(expect.objectContaining({ size: 3 }));
  });

  it("操作メニューを閉じて新たに見えた行の画像を読み込む", async () => {
    const { loader, slot, scrollTo } = avatars();
    const first = slot();
    const second = slot();
    loader.update(new Map([[second, url(1)]]));
    scrollTo(0, 1);
    await vi.advanceTimersByTimeAsync(100);
    expect(invoke).not.toHaveBeenCalled();

    const firstRow = first.parentElement;
    const secondRow = second.parentElement;
    if (!firstRow || !secondRow) throw new Error("Missing chat row fixture");
    const actions = document.createElement("details");
    firstRow.append(actions);
    firstRow.getBoundingClientRect = () => new DOMRect(0, 0, 200, 30);
    secondRow.getBoundingClientRect = () => new DOMRect(0, 30, 200, 40);
    actions.dispatchEvent(new Event("toggle"));
    await vi.advanceTimersByTimeAsync(100);
    expect(invoke).toHaveBeenCalledExactlyOnceWith("load_chat_avatar", { url: url(1) });
  });

  it("使われていない古い画像を解放し、表示中のコメントの失敗を記憶する", async () => {
    const { loader, slot, scrollTo } = avatars();
    const slots = Array.from({ length: 67 }, slot);
    const [failed] = slots;
    if (!failed) throw new Error("Missing avatar fixture");
    invoke.mockRejectedValueOnce(new Error("Network request failed"));
    loader.update(new Map(slots.map((avatar, index) => [avatar, url(index)])));
    for (let index = 0; index < slots.length; index += 1) {
      scrollTo(index, 1);
      await vi.advanceTimersByTimeAsync(100);
    }
    scrollTo(slots.length, 1);
    await vi.advanceTimersByTimeAsync(100);
    expect(revokeObjectURL.mock.calls).toEqual([["blob:avatar-0"], ["blob:avatar-1"]]);
    scrollTo(0, 1);
    await vi.advanceTimersByTimeAsync(100);
    expect(invoke).toHaveBeenCalledTimes(slots.length);
    expect(failed.querySelector("img")).toBeNull();
  });
});
