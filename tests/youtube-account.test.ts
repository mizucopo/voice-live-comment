import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const source = readFileSync("src-tauri/src/youtube_account.js", "utf8");
const accountUrl = "https://www.youtube.com/feed/you";

function accountPage(url = accountUrl) {
  const window = {
    location: new URL(url),
    get top() {
      return this;
    },
    ytcfg: { get: vi.fn<(key: string) => boolean | undefined>() },
  };
  document.body.innerHTML = "<ytd-masthead></ytd-masthead>";
  const masthead = document.querySelector("ytd-masthead")!;
  function show(parent: Element, html: string): HTMLElement {
    parent.insertAdjacentHTML("beforeend", html);
    const visible = parent.lastElementChild as HTMLElement;
    Object.defineProperty(visible, "getClientRects", { value: () => ({ length: 1 }) });
    return visible;
  }
  return {
    avatar: () => show(masthead, '<button id="avatar-btn"></button>'),
    signIn: () => show(masthead, '<a href="https://accounts.google.com/ServiceLogin">Sign in</a>'),
    header: (handle: string) =>
      show(
        document.body,
        `<ytd-active-account-header-renderer><span id="channel-handle">${handle}</span></ytd-active-account-header-renderer>`,
      ),
    loggedIn: (value: boolean | undefined) => window.ytcfg.get.mockReturnValue(value),
    read: (): unknown => runInNewContext(source, { document, window, Symbol }),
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

  it("同じアバターでも選択中のヘッダーを読み、古いハンドルを再利用しない", () => {
    const page = accountPage();
    page.loggedIn(true);
    const clicked = vi.fn();
    page.avatar().addEventListener("click", clicked);

    expect(page.read()).toEqual({ status: "signedIn", handle: null });
    expect(page.read()).toEqual({ status: "signedIn", handle: null });
    expect(clicked).toHaveBeenCalledTimes(1);
    const previous = page.header("@最初");
    expect(page.read()).toEqual({ status: "signedIn", handle: "@最初" });
    previous.hidden = true;
    expect(page.read()).toEqual({ status: "signedIn", handle: null });
    page.header("@次の·チャンネル");
    expect(page.read()).toEqual({ status: "signedIn", handle: "@次の·チャンネル" });
  });

  it("メールアドレスや別ページをアカウント表示に使わない", () => {
    const page = accountPage();
    page.loggedIn(true);
    page.avatar();
    page.header("viewer@example.net");
    expect(page.read()).toEqual({ status: "signedIn", handle: null });

    for (const url of [
      "https://consent.youtube.com/",
      "https://www.youtube.com/watch?v=abcdefghijk",
    ]) {
      const otherPage = accountPage(url);
      otherPage.loggedIn(false);
      otherPage.signIn();
      expect(otherPage.read()).toEqual({ status: "checking" });
    }
  });
});
