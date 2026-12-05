(() => {
  const origin = "https://www.youtube.com";
  if (
    window !== window.top ||
    window.location.origin !== origin ||
    window.location.pathname !== "/feed/you"
  ) {
    return { status: "checking" };
  }

  const shown = (element) =>
    element?.getClientRects().length &&
    !element.closest('[hidden], [aria-hidden="true"], [inert]') &&
    element.checkVisibility?.({ visibilityProperty: true }) !== false;
  const masthead = document.querySelector("ytd-masthead");
  const avatar = masthead?.querySelector("#avatar-btn");
  const signedIn = window.ytcfg?.get?.("LOGGED_IN");
  if (
    signedIn === false &&
    !shown(avatar) &&
    [
      ...(masthead?.querySelectorAll(
        'a[href*="/signin"], a[href^="https://accounts.google.com/"]',
      ) ?? []),
    ].some(shown)
  ) {
    return { status: "signedOut" };
  }
  if (signedIn !== true) return { status: "checking" };

  if (!shown(avatar)) return { status: "signedIn", handle: null };

  const readHandle = (value) => {
    const text = typeof value === "string" ? value.trim() : "";
    return /^@[\p{L}\p{M}\p{N}_.·-]+$/u.test(text) ? text : null;
  };
  const handleFromUrl = (value) => {
    if (typeof value !== "string") return null;
    try {
      const url = new URL(value, origin);
      if (url.origin !== origin || url.username || url.password) return null;
      return readHandle(decodeURIComponent(url.pathname.slice(1)));
    } catch {
      return null;
    }
  };
  const menuSelector = "ytd-multi-page-menu-renderer";
  const headers = [
    ...document.querySelectorAll(`${menuSelector} ytd-active-account-header-renderer`),
  ].filter(shown);
  if (headers.length === 1) {
    // The menu header refers to the active channel. Account switcher rows refer to other channels.
    const header = headers[0];
    const data = header.polymerController?.data ?? header.data;
    const visibleHandle = header.querySelector("#channel-handle");
    const text = shown(visibleHandle) ? readHandle(visibleHandle.textContent) : null;
    const runs = (formatted) => (Array.isArray(formatted?.runs) ? formatted.runs : []);
    const dataHandle = readHandle(
      data?.channelHandle?.simpleText ??
        runs(data?.channelHandle)
          .map((run) => run?.text)
          .join(""),
    );
    const dataLinks = runs(data?.manageAccountTitle).flatMap((run) => {
      const endpoint = run?.navigationEndpoint;
      return [
        handleFromUrl(endpoint?.commandMetadata?.webCommandMetadata?.url),
        handleFromUrl(endpoint?.browseEndpoint?.canonicalBaseUrl),
      ];
    });
    const visibleLinks = [...header.querySelectorAll("#manage-account a[href]")]
      .filter(shown)
      .map((link) => handleFromUrl(link.getAttribute("href")));
    const fromData = [dataHandle, ...dataLinks].filter(Boolean);
    const fromDom = [text, ...visibleLinks].filter(Boolean);
    // A stale rendered value can linger when the active header's data changes.
    const handle = (data ? fromData : fromDom)[0] ?? null;
    const consistent = [...fromData, ...fromDom].every(
      (value) => value.toLowerCase() === handle?.toLowerCase(),
    );
    return { status: "signedIn", handle: consistent ? handle : null };
  }

  // A new page starts a new probe. Space out a limited number of clicks while YouTube loads the
  // menu so a premature click during hydration can be retried without toggling an open menu.
  const key = Symbol.for("voice-live-comment.account-menu-trigger");
  const attempt = (window[key] ??= { clicks: 0, nextClick: 0 });
  const now = performance.now();
  if (
    headers.length === 0 &&
    avatar.getAttribute("aria-expanded") !== "true" &&
    attempt.clicks < 3 &&
    now >= attempt.nextClick &&
    ![...document.querySelectorAll(menuSelector)].some(shown)
  ) {
    attempt.clicks += 1;
    attempt.nextClick = now + 1500;
    avatar.click();
  }
  return { status: "signedIn", handle: null };
})();
