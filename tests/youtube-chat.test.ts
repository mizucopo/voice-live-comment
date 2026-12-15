// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChatReadout, type ChatSnapshot } from "../src/chat-readout.js";
import { ChatView } from "../src/chat-view.js";

const source = readFileSync("src-tauri/src/youtube_chat.js", "utf8");
const videoId = "rFZHOHl-L8A";
const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
const chatUrl = "https://www.youtube.com/live_chat?continuation=opaque";

type Result = Partial<ChatSnapshot> & { status?: string; before?: string[] };

type Bridge = (action: string, target: string, data?: object) => Result;

function row(id: string, author: string, text: string): string {
  return `<yt-live-chat-text-message-renderer id="${id}">
    <yt-live-chat-author-chip><span id="author-name">${author}</span></yt-live-chat-author-chip>
    <span id="timestamp">12:12 PM</span><span id="message">${text}</span>
  </yt-live-chat-text-message-renderer>`;
}

function superChatRow(id: string, author: string, amount: string, text?: string): string {
  return `<yt-live-chat-paid-message-renderer id="${id}">
    <div id="header">
      <div id="author-name">${author}</div><div id="purchase-amount">${amount}</div>
      <span id="timestamp">12:13 PM</span>
    </div>
    ${text === undefined ? "" : `<div id="message">${text}</div>`}
  </yt-live-chat-paid-message-renderer>`;
}

function fixture({ hideEmptySend = false } = {}) {
  document.body.innerHTML = `<ytd-watch-flexy video-id="${videoId}">
    <ytd-watch-metadata><h1>配信タイトル</h1></ytd-watch-metadata>
    <ytd-live-chat-frame><iframe id="chatframe"></iframe></ytd-live-chat-frame>
  </ytd-watch-flexy>`;
  const watch = document.querySelector("ytd-watch-flexy")!;
  const frame = document.querySelector("iframe")!;
  const chat = frame.contentDocument!;
  chat.body.innerHTML = `<yt-live-chat-app>
    <yt-live-chat-header-renderer><div id="view-selector">
      <button id="label" aria-expanded="false"><span id="label-text">チャット</span></button>
      <div id="menu">
        <a aria-selected="false"><div role="option"><div id="item-with-badge"><div class="item">トップチャット</div></div></div></a>
        <a aria-selected="true"><div role="option"><div id="item-with-badge"><div class="item">チャット</div></div></div></a>
      </div>
    </div></yt-live-chat-header-renderer>
    <yt-live-chat-item-list-renderer><div id="items">
      ${row("first", "@speaker", 'こんにちは<img alt="😀">')}
      ${row("own", "@my-channel", "自分の発言")}
      <yt-live-chat-paid-message-renderer id="paid">スーパーチャット</yt-live-chat-paid-message-renderer>
    </div></yt-live-chat-item-list-renderer>
    <yt-live-chat-renderer><div id="input-panel">
      <yt-live-chat-message-input-renderer>
        <yt-live-chat-message-input-prompt-header-renderer hidden></yt-live-chat-message-input-prompt-header-renderer>
        <span id="author-name">@my-channel</span>
        <yt-live-chat-text-input-field-renderer><div id="input" contenteditable="${hideEmptySend ? "" : "true"}"></div></yt-live-chat-text-input-field-renderer>
        <div id="message-buttons">
          <div id="send-button"><yt-button-renderer><yt-button-shape><button>送信</button></yt-button-shape></yt-button-renderer></div>
        </div>
      </yt-live-chat-message-input-renderer>
    </div></yt-live-chat-renderer>
  </yt-live-chat-app>`;
  const input = chat.querySelector("#input")!;
  const sendSlot = chat.querySelector<HTMLDivElement>("#send-button")!;
  const button = chat.querySelector<HTMLButtonElement>("#send-button button")!;
  const questionPrompt = chat.querySelector<HTMLElement>(
    "yt-live-chat-message-input-prompt-header-renderer",
  )!;
  const modeLabel = chat.querySelector("#label-text")!;
  const modeTrigger = chat.querySelector("#label")!;
  const topMode = chat.querySelectorAll("#menu > a")[0]!;
  const liveMode = chat.querySelectorAll("#menu > a")[1]!;
  const items = chat.querySelector("#items")!;
  const click = vi.fn();
  button.addEventListener("click", click);

  for (const visible of [
    watch,
    frame,
    input,
    button,
    questionPrompt,
    modeTrigger,
    sendSlot.parentElement!,
  ]) {
    Object.defineProperty(visible, "getClientRects", { value: () => ({ length: 1 }) });
  }
  if (hideEmptySend) {
    sendSlot.hidden = button.disabled = true;
    input.addEventListener("input", () => {
      sendSlot.hidden = button.disabled = !input.textContent;
    });
  }

  let iframeUrl = chatUrl;
  let pageUrl = watchUrl;
  let watchLoggedIn: unknown;
  let chatLoggedIn: unknown;
  let now = 0;
  let navigate: (event: { destination: { url: string } }) => void = () => undefined;
  const appWindow = {
    get location() {
      return new URL(pageUrl);
    },
    get top() {
      return this;
    },
    performance: { timeOrigin: 1 },
    ytcfg: { get: (key: string) => (key === "LOGGED_IN" ? watchLoggedIn : undefined) },
    navigation: {
      addEventListener(_type: string, listener: typeof navigate) {
        navigate = listener;
      },
    },
  };
  Object.defineProperty(chat, "URL", { get: () => iframeUrl });
  Object.defineProperty(frame.contentWindow, "ytcfg", {
    value: { get: (key: string) => (key === "LOGGED_IN" ? chatLoggedIn : undefined) },
  });
  const bridge = runInNewContext(source, {
    document,
    window: appWindow,
    URL,
    MutationObserver,
    Date: { now: () => now },
  }) as Bridge;
  bridge("guard", videoId);

  return {
    input,
    sendSlot,
    button,
    questionPrompt,
    items,
    click,
    composer: chat.querySelector("yt-live-chat-message-input-renderer")!,
    modeLabel,
    topMode,
    liveMode,
    setLogin(watchValue: unknown, frameValue: unknown) {
      watchLoggedIn = watchValue;
      chatLoggedIn = frameValue;
    },
    changeFrame(url: string) {
      iframeUrl = url;
    },
    navigate(url: string) {
      pageUrl = url;
      navigate({ destination: { url } });
    },
    advanceClock(ms: number) {
      now += ms;
    },
    call(action = "snapshot", data?: object) {
      return bridge(action, videoId, data);
    },
    ready() {
      bridge("snapshot", videoId);
      now += 800;
      return bridge("snapshot", videoId);
    },
  };
}

describe("the Chrome live chat bridge", () => {
  beforeEach(() => {
    document.body.replaceChildren();
  });

  it("reads ordinary chat in arrival order and identifies the current channel", async () => {
    const page = fixture();
    expect(page.call()).toMatchObject({ ready: false, title: "配信タイトル" });
    const snapshot = page.ready();
    expect(snapshot).toMatchObject({
      ready: true,
      canPost: true,
      title: "配信タイトル",
      account: "@my-channel",
      accountPhoto: "",
    });
    expect(snapshot.messages).toMatchObject([
      {
        id: "first",
        text: "こんにちは😀",
        own: false,
        ownershipKnown: true,
        timestamp: "12:12 PM",
      },
      { id: "own", text: "自分の発言", own: true, ownershipKnown: true },
    ]);
    page.items.insertAdjacentHTML("beforeend", row("later", "@viewer", "新着"));
    await Promise.resolve();
    page.items.querySelector("#later")?.remove();
    expect(page.call().messages?.map((message) => message.id)).toEqual(["first", "own", "later"]);
  });

  it("keeps Super Chat amounts separate from the body, including header-only rows", () => {
    const page = fixture();
    page.ready();
    page.items.insertAdjacentHTML(
      "beforeend",
      superChatRow("tip", "@viewer", "US$&nbsp;10.00", '応援<img alt="🎉">') +
        row("regular", "@speaker", "通常コメント") +
        superChatRow("header-only", "@my-channel", "￥100") +
        superChatRow("blank", "@viewer", "￥200", " ") +
        row("empty", "@viewer", "") +
        `<yt-live-chat-paid-sticker-renderer id="sticker">
          <div id="author-name">@viewer</div><div id="purchase-amount">￥300</div>
          <div id="message">ステッカー</div>
        </yt-live-chat-paid-sticker-renderer>`,
    );
    const tip = page.items.querySelector("#tip")!;
    const channelId = "UCabcdefghijklmnopqrstuv";
    Object.assign(tip, {
      data: { id: "tip", authorExternalChannelId: channelId, timestampUsec: "1796256252123456" },
    });
    Object.assign(page.items.querySelector("#blank")!, {
      data: { id: "blank", message: { runs: [{ text: " " }] } },
    });

    const messages = page.call().messages!.slice(2);
    expect(messages).toMatchObject([
      {
        id: "tip",
        author: "@viewer",
        authorChannelId: channelId,
        text: "応援🎉",
        superChatAmount: "US$\u00a010.00",
        timestamp: "12:13 PM",
        postedAt: 1_796_256_252_123,
        firstSeenAt: 800,
        own: false,
        ownershipKnown: true,
      },
      { id: "regular", text: "通常コメント" },
      { id: "header-only", text: "", superChatAmount: "￥100", own: true, ownershipKnown: true },
      { id: "blank", text: "", superChatAmount: "￥200" },
    ]);
    expect(messages[1]?.superChatAmount).toBeUndefined();
    page.advanceClock(50);
    tip.replaceWith(tip.cloneNode(true));
    const repeated = page.call().messages!.filter(({ id }) => id === "tip");
    expect(repeated).toMatchObject([{ firstSeenAt: 800, text: "応援🎉" }]);
  });

  it("uses only matching Super Chat data for missing labels and waits for a pending body", () => {
    const page = fixture();
    const chat = new ChatReadout();
    page.items.insertAdjacentHTML("beforeend", superChatRow("tip", "@viewer", "", "前の本文"));
    const tip = page.items.querySelector("#tip")!;
    tip.querySelector("#timestamp")!.remove();
    const data = {
      id: "previous",
      timestampText: { simpleText: "午後 1:00" },
      purchaseAmountText: { simpleText: "￥1,000" },
      message: { runs: [{ text: "新着" }] },
    };
    Object.assign(tip, { polymerController: { data } });
    const baseline = page.ready() as ChatSnapshot;
    expect(baseline.messages).toHaveLength(2);
    chat.observe(baseline, "body");
    tip.querySelector("#message")!.remove();
    data.id = "tip";
    expect(page.call().messages).toHaveLength(2);
    tip.insertAdjacentHTML("beforeend", '<div id="message">新着</div>');
    const rendered = page.call() as ChatSnapshot;
    expect(rendered.messages.at(-1)).toMatchObject({
      id: "tip",
      text: "新着",
      timestamp: "午後 1:00",
      superChatAmount: "￥1,000",
    });
    // The row was already on screen at connection time, before its contents were ready.
    expect(chat.observe(rendered, "body")).toMatchObject({ speech: [], superChats: [] });
    expect(chat.visibleMessages().at(-1)?.id).toBe("tip");
    tip.setAttribute("is-deleted", "");
    expect(page.call().messages).toHaveLength(2);
  });

  it("keeps an initially unlabelled Super Chat in the baseline when its ID arrives", () => {
    const page = fixture();
    const chat = new ChatReadout();
    page.items.insertAdjacentHTML("beforeend", superChatRow("", "@viewer", "￥500", "過去分"));
    chat.observe(page.ready() as ChatSnapshot, "body");
    const tip = page.items.lastElementChild!;
    tip.id = "old";
    expect(chat.observe(page.call() as ChatSnapshot, "body")).toMatchObject({
      speech: [],
      superChats: [],
    });
    expect(chat.visibleMessages().at(-1)?.text).toBe("過去分");
    tip.id = "fresh";
    tip.querySelector("#message")!.textContent = "新着";
    expect(chat.observe(page.call() as ChatSnapshot, "body")).toMatchObject({
      speech: [{ body: "新着" }],
      superChats: [{ id: "fresh" }],
    });
  });

  it("chimes once and reads a late Super Chat body once when renderer data is unavailable", () => {
    const page = fixture();
    const chat = new ChatReadout();
    chat.observe(page.ready() as ChatSnapshot, "body");
    page.items.insertAdjacentHTML("beforeend", superChatRow("tip", "@viewer", "￥500"));
    expect(chat.observe(page.call() as ChatSnapshot, "body")).toMatchObject({
      speech: [],
      superChats: [{ id: "tip" }],
    });
    page.advanceClock(750);
    page.items
      .querySelector("#tip")!
      .insertAdjacentHTML("beforeend", '<div id="message">応援</div>');
    expect(chat.observe(page.call() as ChatSnapshot, "body")).toMatchObject({
      speech: [{ body: "応援" }],
      superChats: [],
    });
    expect(chat.observe(page.call() as ChatSnapshot, "body")).toMatchObject({
      speech: [],
      superChats: [],
    });
  });

  it("reads an immutable author channel ID only from the current renderer data", () => {
    const page = fixture();
    const channelId = "UCabcdefghijklmnopqrstuv";
    const alternateId = "UCABCDEFGHIJKLMNOPQRSTUV";
    const first = page.items.querySelector("#first")!;
    const own = page.items.querySelector("#own")!;
    Object.assign(first, {
      polymerController: { data: { id: "first", authorExternalChannelId: channelId } },
    });
    Object.assign(own, { data: { id: "old-own", authorExternalChannelId: alternateId } });
    page.items.insertAdjacentHTML(
      "beforeend",
      row("spoof", alternateId, `<a href="/channel/${alternateId}">リンク</a>`),
    );
    const spoof = page.items.querySelector("#spoof")!;
    Object.assign(spoof, { data: { id: "spoof", authorExternalChannelId: "@speaker" } });

    expect(page.ready().messages).toMatchObject([
      { id: "first", authorChannelId: channelId },
      { id: "own", authorChannelId: undefined },
      { id: "spoof", authorChannelId: undefined },
    ]);
  });

  it("exposes small display URLs from the author's photo only", () => {
    const page = fixture();
    const token = "abcdefghijklmnopqrstuvwxyz";
    const addPhoto = (id: string, url: string) => {
      const photo = document.createElement("span");
      photo.id = "author-photo";
      const image = document.createElement("img");
      image.setAttribute("src", url);
      photo.append(image);
      page.items.querySelector(`#${id}`)?.prepend(photo);
    };
    addPhoto("first", `https://yt3.ggpht.com/ytc/${token}=s88-c?opaque=secret#fragment`);
    addPhoto("own", `//lh3.googleusercontent.com/a-/${token}`);
    page.items.insertAdjacentHTML(
      "beforeend",
      row("body-photo", "@viewer", `<img alt="本文" src="https://yt3.ggpht.com/${token}">`),
    );
    const blockedUrls = [
      `http://yt3.ggpht.com/${token}`,
      `https://yt3.ggpht.com.example.com/${token}`,
      `https://yt4.ggpht.com.example.com/${token}`,
      `https://private@yt3.ggpht.com/${token}`,
      `https://yt3.ggpht.com:444/${token}`,
      `https://yt3.googleusercontent.com/other/${token}`,
      `https://yt3.ggpht.com/${token.repeat(20)}`,
    ];
    for (const [index, url] of blockedUrls.entries()) {
      const id = `blocked-${index}`;
      page.items.insertAdjacentHTML("beforeend", row(id, "@viewer", "本文"));
      addPhoto(id, url);
    }

    const messages = page.ready().messages!;
    expect(messages.slice(0, 2)).toMatchObject([
      { authorAvatarUrl: `https://yt3.ggpht.com/ytc/${token}=s32`, own: false },
      { authorAvatarUrl: `https://lh3.googleusercontent.com/a-/${token}=s32`, own: true },
    ]);
    expect(messages.slice(2)).toHaveLength(blockedUrls.length + 1);
    expect(messages.slice(2).every((message) => message.authorAvatarUrl === undefined)).toBe(true);
  });

  it("does not associate a reused row's previous photo with the new BAN channel", () => {
    const page = fixture();
    const chat = new ChatReadout();
    const firstChannel = "UCabcdefghijklmnopqrstuv";
    const secondChannel = "UCABCDEFGHIJKLMNOPQRSTUV";
    const firstPhoto = "https://yt3.ggpht.com/ytc/abcdefghijklmnopqrstuvwxyz";
    const secondPhoto = "https://yt3.ggpht.com/ytc/ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    const first = page.items.querySelector("#first")!;
    first.insertAdjacentHTML("afterbegin", `<span id="author-photo"><img></span>`);
    const image = first.querySelector("img")!;
    let displayedPhoto = `${firstPhoto}=s48`;
    Object.defineProperty(image, "currentSrc", { get: () => displayedPhoto });
    Object.assign(first, {
      data: {
        id: "first",
        authorExternalChannelId: firstChannel,
        authorPhoto: { thumbnails: [{ url: firstPhoto }] },
      },
    });
    chat.observe(page.ready() as ChatSnapshot, "off");
    expect([...chat.banAvatarUrls("first", firstChannel)]).toEqual([`${firstPhoto}=s32`]);

    first.id = "reused";
    image.src = `${secondPhoto}=s48`;
    Object.assign(first, {
      data: {
        id: "reused",
        authorExternalChannelId: secondChannel,
        authorPhoto: { thumbnails: [{ url: secondPhoto }] },
      },
    });
    chat.observe(page.call() as ChatSnapshot, "off");
    expect(chat.authorAvatarUrl("reused")).toBe(`${firstPhoto}=s32`);
    expect([...chat.banAvatarUrls("reused", secondChannel)]).toEqual([]);

    displayedPhoto = image.src;
    chat.observe(page.call() as ChatSnapshot, "off");
    expect([...chat.banAvatarUrls("reused", secondChannel)]).toEqual([`${secondPhoto}=s32`]);
  });

  it("uses current renderer data for the absolute posting time", () => {
    const page = fixture();
    const first = page.items.querySelector("#first")!;
    const own = page.items.querySelector("#own")!;
    Object.assign(first, { data: { id: "first", timestampUsec: "1796256252123456" } });
    Object.assign(own, { data: { id: "old-own", timestampUsec: "1796256252123456" } });

    expect(page.ready().messages).toMatchObject([
      { id: "first", postedAt: 1_796_256_252_123, firstSeenAt: 800 },
      { id: "own", postedAt: undefined, timestamp: "12:12 PM" },
    ]);

    for (const timestampUsec of [
      "1796256252123456.7",
      "9007199254740993",
      "-1",
      "",
      1796256252123456,
    ]) {
      Object.assign(own, { data: { id: "own", timestampUsec } });
      expect(page.call().messages?.at(1)).toMatchObject({ postedAt: undefined });
    }
  });

  it("shows local posting times and distinguishes verified own rows without recoloring Super Chats", () => {
    const page = fixture();
    page.items.insertAdjacentHTML(
      "beforeend",
      row("unknown", "my-channel", "同じ表示名") +
        superChatRow("tip", "@speaker", "￥500") +
        superChatRow("own-tip", "@my-channel", "￥200"),
    );
    for (const id of ["first", "own", "tip", "own-tip"]) {
      const timestampUsec = String(new Date(2026, 11, 15, 0, 9, 12).getTime() * 1000);
      Object.assign(page.items.querySelector(`#${id}`)!, { data: { id, timestampUsec } });
    }
    const styles = document.createElement("style");
    styles.textContent = readFileSync("src/styles.css", "utf8");
    const list = document.createElement("ol");
    document.body.append(styles, list);
    new ChatView(list, vi.fn()).render(page.ready().messages!);
    const rows = Array.from(list.children);
    expect(rows.map((item) => item.querySelector(".timestamp")!.textContent)).toEqual([
      "00:09:12",
      "00:09:12",
      "12:12",
      "00:09:12",
      "00:09:12",
    ]);
    expect(rows.map((item) => item.querySelector(".author")!.textContent)).toEqual([
      "@speaker",
      "自分 · @my-channel",
      "my-channel",
      "@speaker",
      "自分 · @my-channel",
    ]);
    const colors = rows.map((item) => getComputedStyle(item).backgroundColor);
    expect(colors[1]).toBe("rgb(235, 242, 250)");
    expect(colors[0]).toBe(colors[2]);
    expect(colors[0]).not.toBe(colors[1]);
    expect(colors.slice(3)).toEqual(["rgb(255, 245, 188)", "rgb(255, 245, 188)"]);
    expect(rows[4]!.querySelector(".super-chat-amount")!.textContent).toBe("￥200");
  });

  it("keeps the available clock precision when the renderer has no absolute time", () => {
    const page = fixture();
    const first = page.items.querySelector("#first")!;
    first.querySelector("#timestamp")!.remove();
    Object.assign(first, { data: { id: "first", timestampText: { simpleText: "午後 1:02" } } });
    page.items.querySelector("#own #timestamp")!.textContent = "12:03 AM";
    page.items.insertAdjacentHTML("beforeend", superChatRow("tip", "@speaker", "￥500"));
    page.items.querySelector("#tip #timestamp")!.textContent = "2:09:12 PM";
    const list = document.createElement("ol");
    const view = new ChatView(list, vi.fn());
    view.render(page.ready().messages!);
    expect(Array.from(list.querySelectorAll(".timestamp"), (time) => time.textContent)).toEqual([
      "13:02",
      "00:03",
      "14:09:12",
    ]);
    page.items.querySelector("#own #timestamp")!.remove();
    view.render(page.call().messages!);
    expect(list.querySelector('[data-message-id="own"] .timestamp[hidden]')?.textContent).toBe("");
  });

  it("retains when a chat row first appeared even if its content became readable later", async () => {
    const page = fixture();
    const initial = page.ready() as ChatSnapshot;
    const chat = new ChatReadout();
    chat.observe(initial, "body");

    page.items.insertAdjacentHTML("beforeend", row("before", "@viewer", ""));
    await Promise.resolve();
    page.advanceClock(25);
    chat.skipReadoutThrough(825);

    page.advanceClock(10);
    page.items.querySelector("#before #message")!.textContent = "設定中の新着";
    page.items.insertAdjacentHTML("beforeend", row("after", "@viewer", "閉じた後の新着"));
    const update = page.call() as ChatSnapshot;
    expect(update.messages.slice(-2)).toMatchObject([
      { id: "before", firstSeenAt: 800 },
      { id: "after", firstSeenAt: 835 },
    ]);
    expect(chat.observe(update, "body").speech.map(({ body }) => body)).toEqual(["閉じた後の新着"]);
    expect(chat.visibleMessages().map(({ id }) => id)).toContain("before");

    page.advanceClock(10);
    const reused = page.items.querySelector("#first")!;
    reused.id = "reused";
    reused.querySelector("#message")!.textContent = "再利用された行の新着";
    const next = page.call() as ChatSnapshot;
    expect(next.messages.at(-1)).toMatchObject({ id: "reused", firstSeenAt: 845 });
    expect(chat.observe(next, "body").speech.map(({ body }) => body)).toEqual([
      "再利用された行の新着",
    ]);
  });

  it.each([
    { top: "トップチャット", live: "チャット" },
    { top: "Chat destacado", live: "Chat en directo" },
  ])("waits for $live instead of reading $top", ({ top, live }) => {
    const page = fixture();
    page.topMode.querySelector(".item")!.textContent = top;
    page.liveMode.querySelector(".item")!.textContent = live;
    page.modeLabel.textContent = top;
    page.topMode.setAttribute("aria-selected", "true");
    page.liveMode.setAttribute("aria-selected", "false");
    const pickMode = vi.fn(() => {
      page.modeLabel.textContent = live;
      page.topMode.setAttribute("aria-selected", "false");
      page.liveMode.setAttribute("aria-selected", "true");
    });
    page.liveMode.querySelector('[role="option"]')?.addEventListener("click", pickMode);
    expect(page.call()).toMatchObject({ ready: false, messages: [] });
    expect(pickMode).toHaveBeenCalledOnce();
    expect(page.ready()).toMatchObject({ ready: true, canPost: true });

    page.modeLabel.textContent = top;
    expect(page.call()).toMatchObject({ ready: false, canPost: false, messages: [] });
  });

  it("does not guess the Live Chat option when the localized menu has extra choices", () => {
    const page = fixture();
    page.topMode.querySelector(".item")!.textContent = "Chat destacado";
    page.liveMode.querySelector(".item")!.textContent = "Chat en directo";
    page.modeLabel.textContent = "Chat destacado";
    page.topMode.setAttribute("aria-selected", "true");
    page.liveMode.setAttribute("aria-selected", "false");
    page.liveMode.insertAdjacentHTML(
      "afterend",
      '<a aria-selected="false"><div role="option"><div id="item-with-badge"><div class="item">Sólo miembros</div></div></div></a>',
    );
    const pickMode = vi.fn();
    page.liveMode.querySelector('[role="option"]')?.addEventListener("click", pickMode);
    expect(page.ready()).toMatchObject({ ready: false, canPost: false, messages: [] });
    expect(pickMode).not.toHaveBeenCalled();
  });

  it("prompts for login and blocks posting after the account is lost", () => {
    const page = fixture();
    const signedIn = page.ready();
    page.composer.remove();
    expect(page.ready()).toMatchObject({
      ready: true,
      canPost: false,
      signedOut: false,
      message: expect.stringContaining("Googleログイン"),
      messages: [
        { own: false, ownershipKnown: false },
        { own: false, ownershipKnown: false },
      ],
    });
    expect(
      page.call("prepare", { epoch: signedIn.epoch, text: "投稿内容", token: "1" }).status,
    ).toBe("blocked");
    expect(page.click).not.toHaveBeenCalled();
  });

  it("explains an unavailable chat and offers the login action on a sign-in redirect", () => {
    const page = fixture();
    document.querySelector("iframe#chatframe")?.remove();
    expect(page.call()).toMatchObject({
      ready: false,
      canPost: false,
      title: "",
      message: expect.stringContaining("ライブチャットを確認できません"),
    });

    page.navigate("https://www.youtube.com/signin");
    expect(page.call()).toMatchObject({
      ready: false,
      canPost: false,
      message: expect.stringContaining("投稿するには設定の「Googleログイン」"),
    });
  });

  it("displays public avatars for guests, reads new chat without an avatar, and blocks posting", () => {
    const page = fixture();
    page.composer.remove();
    page.setLogin(false, false);
    const token = "abcdefghijklmnopqrstuvwxyz";
    page.items
      .querySelector("#first")
      ?.insertAdjacentHTML(
        "afterbegin",
        `<yt-img-shadow id="author-photo"><img src="https://yt4.ggpht.com/${token}=s64-c"></yt-img-shadow>`,
      );
    const baseline = page.ready();
    expect(baseline).toMatchObject({
      ready: true,
      signedOut: true,
      identityKnown: false,
      canPost: false,
      message: expect.stringContaining("未ログインで閲覧中。投稿するには"),
    });
    expect(baseline.messages?.[0]).toMatchObject({
      authorAvatarUrl: `https://yt4.ggpht.com/${token}=s32`,
      own: false,
      ownershipKnown: false,
    });
    const readout = new ChatReadout();
    expect(readout.observe(baseline as ChatSnapshot, "body").speech).toEqual([]);

    page.items.insertAdjacentHTML("beforeend", row("new-guest-row", "視聴者", "未ログインで新着"));
    const update = page.call();
    expect(update.messages?.at(-1)).toMatchObject({
      authorAvatarUrl: undefined,
      own: false,
      ownershipKnown: false,
    });
    expect(readout.observe(update as ChatSnapshot, "body").speech).toMatchObject([
      { speech: "未ログインで新着" },
    ]);
    expect(
      page.call("prepare", { epoch: baseline.epoch, text: "投稿内容", token: "1" }).status,
    ).toBe("blocked");
    expect(page.click).not.toHaveBeenCalled();
  });

  it.each([
    [true, false],
    [false, true],
    [false, undefined],
    [undefined, false],
    ["false", "false"],
  ])("does not infer guest access from watch=%s and chat=%s", (watch, chat) => {
    const page = fixture();
    page.composer.remove();
    page.setLogin(watch, chat);
    expect(page.ready()).toMatchObject({ ready: true, identityKnown: false, signedOut: false });
  });

  it("does not report guest access when a signed-in composer is still visible", () => {
    const page = fixture();
    page.composer.querySelector("#author-name")?.remove();
    page.setLogin(false, false);
    expect(page.ready()).toMatchObject({
      ready: true,
      canPost: false,
      identityKnown: false,
      signedOut: false,
    });
  });

  it("compares handles before photos and suspends posting if the account is changing", () => {
    const page = fixture();
    const avatar = "https://yt3.ggpht.com/ytc/abcdefghijklmnopqrstuvwxyz";
    page.composer.insertAdjacentHTML(
      "afterbegin",
      `<yt-img-shadow id="avatar"><img src="${avatar}=s32"></yt-img-shadow>`,
    );
    page.items
      .querySelector("#first")
      ?.insertAdjacentHTML(
        "afterbegin",
        `<span id="author-photo"><img src="${avatar}=s24"></span>`,
      );
    document.body.insertAdjacentHTML(
      "afterbegin",
      `<ytd-masthead><button id="avatar-btn"><img src="${avatar}=s88"></button></ytd-masthead>`,
    );
    const snapshot = page.ready();
    expect(snapshot.messages?.[0]).toMatchObject({ own: false, ownershipKnown: true });
    expect(snapshot.canPost).toBe(true);

    page.composer.querySelector("#author-name")?.remove();
    const photoOnly = page.ready();
    expect(photoOnly).toMatchObject({
      account: "",
      accountPhoto: "abcdefghijklmnopqrstuvwxyz",
      canPost: true,
    });
    const data = { epoch: photoOnly.epoch, text: "投稿内容", token: "1" };
    expect(page.call("prepare", data).status).toBe("prepared");

    document.querySelector("#avatar-btn img")?.setAttribute("src", `${avatar}-different=s88`);
    expect(page.call("send", data).status).toBe("blocked");
    expect(page.ready()).toMatchObject({ ready: true, canPost: false, accountPhoto: "" });
    expect(page.call("prepare", data).status).toBe("blocked");
    expect(page.click).not.toHaveBeenCalled();
  });

  it("identifies display-name comments when the composer avatar is available without a masthead avatar", () => {
    const page = fixture();
    const ownPhoto = "https://yt3.ggpht.com/ytc/abcdefghijklmnopqrstuvwxyz";
    const viewerPhoto = "https://yt4.ggpht.com/ytc/zyxwvutsrqponmlkjihgfedcba";
    page.composer.insertAdjacentHTML(
      "afterbegin",
      `<span id="author-photo"><img src="${ownPhoto}=s32"></span>`,
    );
    const baseline = page.ready();
    expect(baseline).toMatchObject({ canPost: true, accountPhoto: "" });
    const readout = new ChatReadout();
    expect(readout.observe(baseline as ChatSnapshot, "body").speech).toEqual([]);

    page.items.insertAdjacentHTML(
      "beforeend",
      row("new-viewer", "視聴者", "新着コメント") + row("new-own", "自分", "自分の新着"),
    );
    for (const [id, photo] of [
      ["new-viewer", viewerPhoto],
      ["new-own", ownPhoto],
    ]) {
      page.items
        .querySelector(`#${id}`)
        ?.insertAdjacentHTML(
          "afterbegin",
          `<span id="author-photo"><img src="${photo}=s24"></span>`,
        );
    }

    const update = page.call();
    expect(update).toMatchObject({
      epoch: baseline.epoch,
      canPost: true,
      accountPhoto: "",
      messages: expect.arrayContaining([
        expect.objectContaining({
          id: "new-viewer",
          own: false,
          ownershipKnown: true,
          authorAvatarUrl: `${viewerPhoto}=s32`,
        }),
        expect.objectContaining({ id: "new-own", own: true, ownershipKnown: true }),
      ]),
    });
    expect(readout.observe(update as ChatSnapshot, "body").speech).toMatchObject([
      { body: "新着コメント", speech: "新着コメント" },
    ]);
  });

  it("verifies the account before the draft makes the composer avatar load", () => {
    const page = fixture({ hideEmptySend: true });
    const photo = "abcdefghijklmnopqrstuvwxyz";
    const avatar = `https://yt3.ggpht.com/ytc/${photo}`;
    page.composer.querySelector("#author-name")!.textContent = "表示名";
    page.composer.insertAdjacentHTML(
      "afterbegin",
      '<yt-img-shadow id="avatar" hidden><img></yt-img-shadow>',
    );
    Object.assign(page.composer, {
      polymerController: { data: { authorPhoto: { thumbnails: [{ url: `${avatar}=s32` }] } } },
    });
    document.body.insertAdjacentHTML(
      "afterbegin",
      `<ytd-masthead><button id="avatar-btn"><img src="${avatar}=s88"></button></ytd-masthead>`,
    );

    const snapshot = page.ready();
    expect(snapshot).toMatchObject({ accountPhoto: photo, canPost: true });
    const data = { epoch: snapshot.epoch, text: "投稿内容", token: "1" };
    expect(page.call("prepare", data).status).toBe("prepared");
    page.composer.querySelector("#avatar img")?.setAttribute("src", `${avatar}=s32`);
    expect(page.call("send", data).status).toBe("submitted");
    expect(page.click).toHaveBeenCalledOnce();
  });

  it("blocks a different iframe video and does not resume a stale watch DOM after navigation", () => {
    const page = fixture();
    const data = { epoch: page.ready().epoch, text: "投稿内容", token: "1" };
    page.changeFrame("https://www.youtube.com/live_chat?v=jfKfPfyJRdk");
    expect(page.call("prepare", data).status).toBe("blocked");
    page.changeFrame("https://www.youtube.com/live_chat_replay?v=rFZHOHl-L8A");
    expect(page.call()).toMatchObject({ ready: false, title: "", messages: [] });
    page.changeFrame(chatUrl);
    page.navigate("https://www.youtube.com/watch?v=jfKfPfyJRdk");
    page.navigate(watchUrl);
    expect(page.ready()).toMatchObject({ ready: false, canPost: false });
    expect(page.click).not.toHaveBeenCalled();
  });

  it("clicks send at most once and preserves edits it did not make", () => {
    const page = fixture();
    const data = { epoch: page.ready().epoch, text: "投稿内容", token: "1" };
    expect(page.call("prepare", data).status).toBe("prepared");
    expect(page.input.textContent).toBe("投稿内容");
    expect(page.call("send", data)).toMatchObject({
      status: "submitted",
      before: ["first", "own"],
    });
    expect(page.call("send", data).status).toBe("blocked");
    expect(page.click).toHaveBeenCalledOnce();

    page.input.textContent = "別の下書き";
    expect(page.call("prepare", { ...data, token: "2" }).status).toBe("blocked");
    expect(page.input.textContent).toBe("別の下書き");
    page.input.textContent = "";
    expect(page.call("prepare", { ...data, token: "3" }).status).toBe("prepared");
    page.input.textContent = "編集中";
    expect(page.call("send", { ...data, token: "3" }).status).toBe("blocked");
    page.call("cancel", { token: "3" });
    expect(page.input.textContent).toBe("編集中");
    expect(page.click).toHaveBeenCalledOnce();
  });

  it.each(["一般公開", "チャンネル登録者のみ"])(
    "%sのライブで空欄時に非表示の送信ボタンを使える",
    (mode) => {
      const page = fixture({ hideEmptySend: true });
      if (mode === "チャンネル登録者のみ") {
        page.items.insertAdjacentHTML(
          "beforeend",
          `<yt-live-chat-viewer-engagement-message-renderer>${mode}モード</yt-live-chat-viewer-engagement-message-renderer>`,
        );
      }
      const snapshot = page.ready();
      expect(snapshot).toMatchObject({ ready: true, canPost: true });
      expect(page.sendSlot.hidden).toBe(true);

      const data = { epoch: snapshot.epoch, text: "投稿内容", token: "1" };
      page.button.addEventListener("click", () => {
        page.items.insertAdjacentHTML("beforeend", row("sent", "@my-channel", data.text));
      });
      expect(page.call("prepare", data).status).toBe("prepared");
      expect(page.input.textContent).toBe(data.text);
      expect(page.sendSlot.hidden).toBe(false);
      expect(page.call("send", data)).toMatchObject({
        status: "submitted",
        before: ["first", "own"],
      });
      expect(page.call("send", data).status).toBe("blocked");
      expect(page.click).toHaveBeenCalledOnce();
      const after = page.call();
      expect(after.epoch).toBe(data.epoch);
      expect(after.messages?.at(-1)).toMatchObject({ id: "sent", text: data.text, own: true });
    },
  );

  it("requires the Send button to remain visible and enabled after preparing the draft", () => {
    const page = fixture();
    page.button.disabled = true;
    const snapshot = page.ready();
    expect(snapshot.canPost).toBe(true);
    const data = { epoch: snapshot.epoch, text: "投稿内容", token: "1" };

    expect(page.call("prepare", data).status).toBe("prepared");
    expect(page.call("send", data).status).toBe("blocked");
    page.button.disabled = false;
    page.sendSlot.hidden = true;
    expect(page.call("send", data).status).toBe("blocked");
    page.call("cancel", data);
    expect(page.input.textContent).toBe("");
    expect(page.click).not.toHaveBeenCalled();
  });

  it("blocks posting while YouTube enforces a slow-mode countdown", () => {
    const page = fixture({ hideEmptySend: true });
    page.sendSlot.setAttribute("countdown-active", "");
    expect(page.ready()).toMatchObject({ ready: true, canPost: false });

    page.sendSlot.removeAttribute("countdown-active");
    const snapshot = page.call();
    expect(snapshot.canPost).toBe(true);
    const data = { epoch: snapshot.epoch, text: "投稿内容", token: "1" };
    expect(page.call("prepare", data).status).toBe("prepared");
    page.sendSlot.setAttribute("countdown-active", "");
    expect(page.call("send", data).status).toBe("blocked");
    expect(page.click).not.toHaveBeenCalled();
  });

  it("reads subscriber-only chat when YouTube replaces the composer with a restriction", () => {
    const page = fixture({ hideEmptySend: true });
    const snapshot = page.ready();
    const data = { epoch: snapshot.epoch, text: "投稿内容", token: "1" };
    expect(page.call("prepare", data).status).toBe("prepared");

    page.composer.insertAdjacentHTML(
      "beforebegin",
      "<yt-live-chat-restricted-participation-renderer>チャンネル登録者のみモード</yt-live-chat-restricted-participation-renderer>",
    );
    page.items.after(page.composer);
    expect(page.call("send", data).status).toBe("blocked");
    const restricted = page.ready();
    expect(restricted).toMatchObject({
      ready: true,
      canPost: false,
      messages: [{ id: "first" }, { id: "own" }],
    });
    expect(page.call("prepare", { ...data, epoch: restricted.epoch }).status).toBe("blocked");
    expect(page.click).not.toHaveBeenCalled();
  });

  it("blocks a prepared draft when a restriction makes the editor inert and still reads chat", () => {
    const page = fixture();
    const snapshot = page.ready();
    const data = { epoch: snapshot.epoch, text: "投稿内容", token: "1" };
    expect(page.call("prepare", data).status).toBe("prepared");

    page.composer.setAttribute("inert", "");
    expect(page.call("send", data).status).toBe("blocked");
    expect(page.call()).toMatchObject({ ready: true, canPost: false, messages: snapshot.messages });
    expect(page.click).not.toHaveBeenCalled();
  });

  it("stops posting when YouTube switches the main composer to a live Q&A prompt", () => {
    const page = fixture({ hideEmptySend: true });
    const snapshot = page.ready();
    const data = { epoch: snapshot.epoch, text: "投稿内容", token: "1" };
    expect(page.call("prepare", data).status).toBe("prepared");

    page.questionPrompt.hidden = false;
    expect(page.call("send", data).status).toBe("blocked");
    page.call("cancel", data);
    expect(page.call()).toMatchObject({ ready: true, canPost: false });
    expect(page.call("prepare", { ...data, token: "2" }).status).toBe("blocked");
    expect(page.click).not.toHaveBeenCalled();
  });

  it.each([
    [true, false],
    [false, true],
  ])(
    "blocks a prepared draft when a login state changes to watch=%s and chat=%s",
    (watch, chat) => {
      const page = fixture();
      page.setLogin(true, true);
      const snapshot = page.ready();
      const data = { epoch: snapshot.epoch, text: "投稿内容", token: "1" };
      expect(page.call("prepare", data).status).toBe("prepared");

      page.setLogin(watch, chat);
      expect(page.call("send", data).status).toBe("blocked");
      expect(page.call()).toMatchObject({ canPost: false, signedOut: false });
      expect(page.click).not.toHaveBeenCalled();
    },
  );
});
