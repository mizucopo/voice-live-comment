/* global includeHandle */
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
  const signInLink = (link) => {
    if (!shown(link)) return false;
    try {
      const url = new URL(link.getAttribute("href"), origin);
      if (url.username || url.password) return false;
      if (url.origin === origin) return url.pathname === "/signin";
      return (
        url.origin === "https://accounts.google.com" &&
        (url.pathname === "/ServiceLogin" || /^\/(?:v\d+\/)?signin(?:\/|$)/u.test(url.pathname))
      );
    } catch {
      return false;
    }
  };
  if (
    signedIn === false &&
    !shown(avatar) &&
    [...(masthead?.querySelectorAll("a[href]") ?? [])].some(signInLink)
  ) {
    return { status: "signedOut" };
  }
  if (signedIn !== true) return { status: "checking" };

  const signedInWithoutChannel = {
    status: "signedIn",
    handle: null,
    identity: null,
    channelPending: false,
  };
  const channelPending = { ...signedInWithoutChannel, channelPending: true };
  if (!shown(avatar)) return channelPending;

  const readHandle = (value) => {
    const text = typeof value === "string" ? value.trim() : "";
    return /^@[\p{L}\p{M}\p{N}_.·-]+$/u.test(text) ? text : null;
  };
  const youtubePath = (value) => {
    if (typeof value !== "string") return null;
    try {
      const url = new URL(value, origin);
      if (url.origin !== origin || url.username || url.password) return null;
      return decodeURIComponent(url.pathname);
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
    const runs = (formatted) => (Array.isArray(formatted?.runs) ? formatted.runs : []);
    const endpoints = runs(data?.manageAccountTitle).map((run) => run?.navigationEndpoint);
    const dataPaths = endpoints.flatMap((endpoint) => [
      youtubePath(endpoint?.commandMetadata?.webCommandMetadata?.url),
      youtubePath(endpoint?.browseEndpoint?.canonicalBaseUrl),
    ]);
    const visiblePaths = [...header.querySelectorAll("#manage-account a[href]")]
      .filter(shown)
      .map((link) => youtubePath(link.getAttribute("href")));
    const channelIdFromPath = (path) => path?.match(/^\/channel\/([^/]+)$/u)?.[1];
    const dataIds = [
      ...endpoints.map((endpoint) => endpoint?.browseEndpoint?.browseId),
      ...dataPaths.map(channelIdFromPath),
    ];
    const visibleIds = visiblePaths.map(channelIdFromPath);
    const isChannelId = (value) =>
      typeof value === "string" && /^UC[A-Za-z0-9_-]{22}$/u.test(value);
    const channelIds = [...dataIds, ...visibleIds].filter(isChannelId);
    const channelId = (data ? dataIds : visibleIds).find(isChannelId);
    if (channelId && !channelIds.every((value) => value === channelId)) {
      return signedInWithoutChannel;
    }

    // This page's data-sync identifier ties the active channel to the signed-in account.
    const configId = window.ytcfg?.get?.("DATASYNC_ID");
    const pageId = window.ytInitialData?.responseContext?.mainAppWebResponseContext?.datasyncId;
    if (configId && pageId && configId !== pageId) return signedInWithoutChannel;
    const dataSyncId = configId || pageId;
    const identity =
      channelId && typeof dataSyncId === "string" && /^\d+\|\|\d*$/u.test(dataSyncId)
        ? `${channelId}/${dataSyncId}`
        : null;
    if (!includeHandle) return { ...signedInWithoutChannel, identity };

    const visibleHandle = header.querySelector("#channel-handle");
    const text = shown(visibleHandle) ? readHandle(visibleHandle.textContent) : null;
    const dataHandle = readHandle(
      data?.channelHandle?.simpleText ??
        runs(data?.channelHandle)
          .map((run) => run?.text)
          .join(""),
    );
    const fromData = [dataHandle, ...dataPaths.map((path) => readHandle(path?.slice(1)))].filter(
      Boolean,
    );
    const fromDom = [text, ...visiblePaths.map((path) => readHandle(path?.slice(1)))].filter(
      Boolean,
    );
    // A stale rendered value can linger when the active header's data changes.
    const handle = (data ? fromData : fromDom)[0] ?? null;
    const consistent = [...fromData, ...fromDom].every(
      (value) => value.toLowerCase() === handle?.toLowerCase(),
    );
    return { ...signedInWithoutChannel, handle: consistent ? handle : null, identity };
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
  return headers.length === 0 ? channelPending : signedInWithoutChannel;
})();
