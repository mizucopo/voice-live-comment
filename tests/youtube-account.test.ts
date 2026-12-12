// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://www.youtube.com/feed/you"}

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const source = readFileSync("src-tauri/src/youtube_account.js", "utf8");
const accountUrl = "https://www.youtube.com/feed/you";
const channelId = `UC${"1".repeat(22)}`;
const otherChannelId = `UC${"2".repeat(22)}`;

function signedIn(handle: string | null, identity: string | null = null, channelPending = false) {
  return { status: "signedIn", handle, identity, channelPending };
}

const pendingChannel = signedIn(null, null, true);

function accountPage(url = accountUrl, topLevel = true) {
  const window = {
    location: new URL(url),
    top: null as object | null,
    ytcfg: { get: (key: string) => config.get(key) },
    ytInitialData: { responseContext: { mainAppWebResponseContext: { datasyncId: "" } } },
  };
  const config = new Map<string, boolean | string | undefined>();
  if (topLevel) window.top = window;
  let now = 0;
  document.body.innerHTML = "<ytd-masthead></ytd-masthead>";
  const masthead = document.querySelector("ytd-masthead")!;
  function show(parent: Element, html: string): HTMLElement {
    parent.insertAdjacentHTML("beforeend", html);
    const visible = parent.lastElementChild as HTMLElement;
    for (const element of [visible, ...visible.querySelectorAll("*")]) {
      Object.defineProperty(element, "getClientRects", { value: () => ({ length: 1 }) });
    }
    return visible;
  }
  const menu = () =>
    show(document.body, "<ytd-multi-page-menu-renderer></ytd-multi-page-menu-renderer>");
  return {
    avatar: () => show(masthead, '<button id="avatar-btn"></button>'),
    signIn: () => show(masthead, '<a href="https://accounts.google.com/ServiceLogin">Sign in</a>'),
    menu,
    show,
    header: (handle: string, parent: Element = menu()) =>
      show(
        parent,
        `<ytd-active-account-header-renderer><span id="channel-handle">${handle}</span></ytd-active-account-header-renderer>`,
      ),
    loggedIn: (value: boolean | undefined) => config.set("LOGGED_IN", value),
    account: (value?: string) => config.set("DATASYNC_ID", value),
    pageAccount: (value: string) => {
      window.ytInitialData.responseContext.mainAppWebResponseContext.datasyncId = value;
    },
    tick: (milliseconds: number) => {
      now += milliseconds;
    },
    read: (includeHandle = true): unknown =>
      runInNewContext(source, {
        includeHandle,
        document,
        window,
        URL,
        performance: { now: () => now },
      }),
  };
}

describe("専用 Chrome の表示用アカウント確認", () => {
  it("サインイン表示と明示的なログアウトの両方が揃うまで確認中にする", () => {
    const page = accountPage();
    page.loggedIn(false);
    expect(page.read()).toEqual({ status: "checking" });
    page.signIn();
    page.loggedIn(undefined);
    expect(page.read()).toEqual({ status: "checking" });
    page.loggedIn(false);
    expect(page.read()).toEqual({ status: "signedOut" });
    page.avatar();
    expect(page.read()).toEqual({ status: "checking" });
  });

  it("ログインと無関係なリンクではログアウトと確定しない", () => {
    const page = accountPage();
    page.loggedIn(false);
    const link = page.signIn();
    for (const href of [
      "https://example.test/signin",
      "https://accounts.google.com/Logout",
      "signin",
      "./signin",
      "/signin-help",
      "/watch?next=/signin",
    ]) {
      link.setAttribute("href", href);
      expect(page.read()).toEqual({ status: "checking" });
    }
    link.setAttribute("href", "/signin?next=%2Ffeed%2Fyou");
    expect(page.read()).toEqual({ status: "signedOut" });
  });

  it("メニューが描画されなければ上限まで間隔をあけて開き直す", () => {
    const page = accountPage();
    page.loggedIn(true);
    const clicked = vi.fn();
    page.avatar().addEventListener("click", clicked);

    expect(page.read()).toEqual(pendingChannel);
    expect(page.read()).toEqual(pendingChannel);
    expect(clicked).toHaveBeenCalledTimes(1);
    const menu = page.menu();
    page.tick(1500);
    expect(page.read()).toEqual(pendingChannel);
    expect(clicked).toHaveBeenCalledTimes(1);
    menu.hidden = true;
    for (let poll = 0; poll < 6; poll += 1) {
      page.tick(1500);
      expect(page.read()).toEqual(pendingChannel);
    }
    expect(clicked).toHaveBeenCalledTimes(3);
  });

  it("選択中のメニューヘッダーだけを読み、同じアバターでも古いハンドルを再利用しない", () => {
    const page = accountPage();
    page.loggedIn(true);
    page.avatar();
    const menu = page.menu();
    page.show(
      menu,
      '<ytd-account-item-renderer><span id="channel-handle">@別チャンネル</span></ytd-account-item-renderer>',
    );
    page.header("@別の場所", document.body);
    expect(page.read()).toEqual(pendingChannel);
    const previous = page.header("@最初", menu);
    expect(page.read()).toEqual(signedIn("@最初"));
    page.header("@次の·チャンネル", menu);
    expect(page.read()).toEqual(signedIn(null));
    previous.hidden = true;
    expect(page.read()).toEqual(signedIn("@次の·チャンネル"));
    menu.hidden = true;
    expect(page.read()).toEqual(pendingChannel);
  });

  it("選択チャンネルのデータを読み、描画中の古いハンドルが残っていれば保留する", () => {
    const page = accountPage();
    page.loggedIn(true);
    page.avatar();
    const header = page.header("");
    const data: { channelHandle?: { simpleText: string } } = {
      channelHandle: { simpleText: "@最初" },
    };
    Object.assign(header, { polymerController: { data } });
    expect(page.read()).toEqual(signedIn("@最初"));
    header.querySelector("#channel-handle")!.textContent = "@最初";
    data.channelHandle = { simpleText: "@次のチャンネル" };
    expect(page.read()).toEqual(signedIn(null));
    delete data.channelHandle;
    expect(page.read()).toEqual(signedIn(null));
    data.channelHandle = { simpleText: "@次のチャンネル" };
    header.querySelector("#channel-handle")!.textContent = "@次のチャンネル";
    expect(page.read()).toEqual(signedIn("@次のチャンネル"));
  });

  it("選択チャンネルのリンクから同一オリジンの正しいハンドルだけを読む", () => {
    const page = accountPage(`${accountUrl}?hl=ja`);
    page.loggedIn(true);
    page.avatar();
    const header = page.header("");
    page.show(
      header,
      '<span id="manage-account"><a href="/@%E8%A6%96%E8%81%B4%E8%80%85">チャンネルを表示</a></span>',
    );
    const link = header.querySelector("a")!;
    expect(page.read()).toEqual(signedIn("@視聴者"));
    for (const href of [
      "https://example.net/@example",
      "https://[invalid",
      "/@%E8broken",
      "/channel/UCexample",
      "/@example/videos",
      "/@viewer@example.net",
    ]) {
      link.setAttribute("href", href);
      expect(page.read()).toEqual(signedIn(null));
    }
    link.setAttribute("href", "/channel/UCexample");
    const navigationEndpoint = {
      browseEndpoint: { canonicalBaseUrl: "/@視聴者" },
      commandMetadata: { webCommandMetadata: { url: "/channel/UCexample" } },
    };
    Object.assign(header, { data: { manageAccountTitle: { runs: [{ navigationEndpoint }] } } });
    expect(page.read()).toEqual(signedIn("@視聴者"));
    navigationEndpoint.commandMetadata.webCommandMetadata.url = "/@other";
    expect(page.read()).toEqual(signedIn(null));
  });

  it("メールアドレスや別ページをアカウント表示に使わない", () => {
    const page = accountPage();
    page.loggedIn(true);
    page.avatar();
    page.header("viewer@example.net");
    expect(page.read()).toEqual(signedIn(null));

    for (const url of [
      "https://consent.youtube.com/",
      "https://www.youtube.com/watch?v=abcdefghijk",
    ]) {
      const otherPage = accountPage(url);
      otherPage.loggedIn(false);
      otherPage.signIn();
      expect(otherPage.read()).toEqual({ status: "checking" });
    }
    const iframe = accountPage(accountUrl, false);
    iframe.loggedIn(false);
    iframe.signIn();
    expect(iframe.read()).toEqual({ status: "checking" });
  });

  it("通常の確認ではハンドルを読まず、選択中のチャンネルとアカウントを照合する", () => {
    const page = accountPage();
    page.loggedIn(true);
    page.account("101||");
    page.avatar();
    const header = page.header("@選択中");
    const readHandle = vi.fn(() => ({ simpleText: "@選択中" }));
    const navigationEndpoint = { browseEndpoint: { browseId: channelId } };
    Object.assign(header, {
      data: {
        manageAccountTitle: { runs: [{ navigationEndpoint }] },
        get channelHandle() {
          return readHandle();
        },
      },
    });

    expect(page.read(false)).toEqual(signedIn(null, `${channelId}/101||`));
    expect(readHandle).not.toHaveBeenCalled();
    expect(page.read()).toEqual(signedIn("@選択中", `${channelId}/101||`));
    page.account("101||202");
    expect(page.read(false)).toEqual(signedIn(null, `${channelId}/101||202`));

    const staleLink = page.show(
      header,
      `<span id="manage-account"><a href="/channel/${otherChannelId}">チャンネルを表示</a></span>`,
    );
    expect(page.read(false)).toEqual(signedIn(null));
    expect(page.read()).toEqual(signedIn(null));
    staleLink.remove();
    navigationEndpoint.browseEndpoint.browseId = otherChannelId;
    expect(page.read(false)).toEqual(signedIn(null, `${otherChannelId}/101||202`));
    page.account("viewer@example.com");
    expect(page.read(false)).toEqual(signedIn(null));
    page.account();
    page.pageAccount("101||202");
    expect(page.read(false)).toEqual(signedIn(null, `${otherChannelId}/101||202`));
    page.account("101||303");
    expect(page.read(false)).toEqual(signedIn(null));
  });

  it("アカウント切り替え候補や別オリジンのリンクでキャッシュを照合しない", () => {
    const page = accountPage();
    page.loggedIn(true);
    page.account("101||");
    page.avatar();
    const menu = page.menu();
    const header = page.header("", menu);
    page.show(
      menu,
      `<ytd-account-item-renderer><a href="/channel/${otherChannelId}">別チャンネル</a></ytd-account-item-renderer>`,
    );
    const manage = page.show(
      header,
      `<span id="manage-account"><a href="https://example.net/channel/${channelId}">チャンネルを表示</a></span>`,
    );
    expect(page.read(false)).toEqual(signedIn(null));
    manage.querySelector("a")!.setAttribute("href", `/channel/${channelId}`);
    expect(page.read(false)).toEqual(signedIn(null, `${channelId}/101||`));
    page.header("@別チャンネル", menu);
    expect(page.read(false)).toEqual(signedIn(null));
  });
});
