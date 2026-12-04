import { describe, expect, it } from "vitest";
import { ChatReadout, type ChatMessage, type ChatSnapshot } from "../src/chat-readout.js";

function message(id: string, options: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id,
    author: "ソラ",
    text: `コメント ${id}`,
    firstSeenAt: Date.now(),
    own: false,
    ownershipKnown: true,
    ...options,
  };
}

function snapshot(messages: ChatMessage[], options: Partial<ChatSnapshot> = {}): ChatSnapshot {
  return {
    epoch: "1",
    title: "ライブ配信",
    ready: true,
    canPost: true,
    identityKnown: true,
    signedOut: false,
    account: "@me",
    accountPhoto: "",
    message: "",
    messages,
    ...options,
  };
}

describe("ライブチャットの読み上げ", () => {
  it("表示済みのコメントと自分の投稿も表示し、他の人の新着だけを到着順に読む", () => {
    const chat = new ChatReadout();
    const existing = message("1");
    const own = message("2", { own: true });
    const firstNew = message("3");
    const secondNew = message("4");
    const unknown = message("5", { ownershipKnown: false });
    expect(
      chat.observe(snapshot([existing]), "body").speech.map((candidate) => candidate.speech),
    ).toEqual([]);
    expect(
      chat
        .observe(snapshot([existing, own, firstNew, secondNew, unknown]), "body")
        .speech.map((candidate) => candidate.speech),
    ).toEqual([firstNew.text, secondNew.text]);
    expect(chat.visibleMessages()).toEqual([existing, own, firstNew, secondNew, unknown]);
  });

  it("名前付きとオフを適用し、オフの間のコメントを後追いしない", () => {
    const chat = new ChatReadout();
    chat.observe(snapshot([]), "off");
    const silent = message("1");
    const spoken = message("2");
    expect(
      chat.observe(snapshot([silent]), "off").speech.map((candidate) => candidate.speech),
    ).toEqual([]);
    expect(
      chat
        .observe(snapshot([silent, spoken]), "author-body")
        .speech.map((candidate) => candidate.speech),
    ).toEqual([`${spoken.author}。${spoken.text}`]);
    expect(
      chat.observe(snapshot([silent, spoken]), "body").speech.map((candidate) => candidate.speech),
    ).toEqual([]);
  });

  it("画像URLが後から届いても本文は読み上げ済みで、BAN用IDも保持する", () => {
    const chat = new ChatReadout();
    chat.observe(snapshot([]), "body");
    const first = message("first", { authorChannelId: "UC-channel" });
    expect(chat.observe(snapshot([first]), "body").speech).toMatchObject([{ body: first.text }]);

    const authorAvatarUrl = "https://yt3.ggpht.com/ytc/authorAvatar=s48";
    expect(chat.observe(snapshot([message("first", { authorAvatarUrl })]), "body")).toEqual({
      changed: false,
      avatarsChanged: true,
      speech: [],
    });
    expect(chat.visibleMessages()[0]).toMatchObject({
      authorChannelId: first.authorChannelId,
    });
    expect(chat.authorAvatarUrl(first.id)).toBe(authorAvatarUrl);

    expect(chat.observe(snapshot([first]), "body")).toEqual({
      changed: false,
      avatarsChanged: false,
      speech: [],
    });
    expect(chat.authorAvatarUrl(first.id)).toBe(authorAvatarUrl);
  });

  it("配信中に画像URLが増えても古いURLを解放し、BAN用IDを保持する", () => {
    const chat = new ChatReadout();
    const messages = Array.from({ length: 402 }, (_, index) =>
      message(String(index), {
        authorChannelId: `channel-${index}`,
        authorAvatarUrl: `https://yt3.ggpht.com/ytc/authorAvatar${index}=s32`,
      }),
    );
    chat.observe(snapshot(messages.slice(0, 300)), "off");
    chat.observe(snapshot(messages.slice(300)), "off");
    expect(chat.authorAvatarUrl("0")).toBeUndefined();
    expect(chat.authorAvatarUrl("1")).toBeUndefined();
    expect(chat.authorChannelId("0")).toBe("channel-0");
    expect(chat.authorAvatarUrl("401")).toBe(messages[401]?.authorAvatarUrl);
  });

  it("再読み込み、接続の失効、アカウント切り替え後は既存コメントを読まない", () => {
    const chat = new ChatReadout();
    const first = message("1");
    const second = message("2");
    const third = message("3");
    const fourth = message("4");
    const next = message("5");
    chat.observe(snapshot([first]), "body");
    expect(
      chat
        .observe(snapshot([first, second], { epoch: "2" }), "body")
        .speech.map((candidate) => candidate.speech),
    ).toEqual([]);
    chat.markUnverified();
    expect(
      chat
        .observe(snapshot([second, third], { epoch: "2" }), "body")
        .speech.map((candidate) => candidate.speech),
    ).toEqual([]);
    expect(
      chat
        .observe(snapshot([third, fourth], { epoch: "2", account: "@other" }), "body")
        .speech.map((candidate) => candidate.speech),
    ).toEqual([]);
    expect(
      chat
        .observe(snapshot([first, fourth, next], { epoch: "2", account: "@other" }), "body")
        .speech.map((candidate) => candidate.speech),
    ).toEqual([next.text]);
  });

  it("同じ配信に接続し直し、初回スナップショットの後に古いコメントが現れても読まない", () => {
    const seen = new Set<string>();
    const old = message("1");
    const first = new ChatReadout(seen);
    first.observe(snapshot([old]), "body");

    const reconnect = new ChatReadout(seen);
    reconnect.observe(snapshot([]), "body");
    const fresh = message("2");
    expect(
      reconnect.observe(snapshot([old, fresh]), "body").speech.map((candidate) => candidate.speech),
    ).toEqual([fresh.text]);
    expect(reconnect.visibleMessages()).toEqual([old, fresh]);
  });

  it("所有者の判定が後から届く場合も到着順に読む", () => {
    const chat = new ChatReadout();
    const first = message("1", { ownershipKnown: false });
    const second = message("2");
    chat.observe(snapshot([]), "body");
    expect(
      chat.observe(snapshot([first, second]), "body").speech.map((candidate) => candidate.speech),
    ).toEqual([]);
    const resolved = { ...first, ownershipKnown: true };
    expect(
      chat
        .observe(snapshot([resolved, second]), "body")
        .speech.map((candidate) => candidate.speech),
    ).toEqual([first.text, second.text]);
    expect(
      chat
        .observe(snapshot([resolved, second]), "body")
        .speech.map((candidate) => candidate.speech),
    ).toEqual([]);
  });
});
