(() => {
  if (
    window !== window.top ||
    window.location.origin !== "https://www.youtube.com" ||
    window.location.pathname !== "/feed/you"
  ) {
    return { status: "checking" };
  }

  const shown = (element) =>
    element?.getClientRects().length && !element.closest('[hidden], [aria-hidden="true"]');
  const masthead = document.querySelector("ytd-masthead");
  const avatar = masthead?.querySelector("#avatar-btn");
  const signedIn = window.ytcfg?.get?.("LOGGED_IN");
  if (
    signedIn === false &&
    !shown(avatar) &&
    shown(masthead?.querySelector('a[href*="/signin"], a[href^="https://accounts.google.com/"]'))
  ) {
    return { status: "signedOut" };
  }
  if (signedIn !== true) return { status: "checking" };

  if (!shown(avatar)) return { status: "signedIn", handle: null };
  const headers = [...document.querySelectorAll("ytd-active-account-header-renderer")].filter(
    shown,
  );
  if (headers.length === 1) {
    const value = headers[0].querySelector("#channel-handle")?.textContent?.trim() ?? "";
    const handle = /^@[\p{L}\p{M}\p{N}_.·-]+$/u.test(value) ? value : null;
    return { status: "signedIn", handle };
  }

  // Keep the menu open in this hidden tab. Never reuse a handle from an earlier page.
  const attempted = Symbol.for("voice-live-comment.account-menu-trigger");
  if (headers.length === 0 && window[attempted] !== avatar) {
    window[attempted] = avatar;
    if (avatar.getAttribute("aria-expanded") !== "true") avatar.click();
  }
  return { status: "signedIn", handle: null };
})();
