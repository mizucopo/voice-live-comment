/* global document, window, MutationObserver */
(() => {
  const origin = "https://www.youtube.com";
  const stateKey = Symbol.for("voice-live-comment.chat");
  const topLabels = new Set(["Top chat", "Top Chat", "トップチャット"]);
  const liveLabels = new Set([
    "Live chat",
    "Live Chat",
    "All chat",
    "All Chat",
    "チャット",
    "ライブチャット",
  ]);
  const maxMessages = 400;
  const displayAvatarHosts = new Set([
    "yt3.ggpht.com",
    "yt4.ggpht.com",
    "yt3.googleusercontent.com",
    "lh3.googleusercontent.com",
  ]);
  const loginMessage =
    "投稿するには設定の「Googleログイン」を押して専用 Chrome でログインしてください。";

  function matchesWatchUrl(url, videoId) {
    return (
      url.origin === origin &&
      url.pathname === "/watch" &&
      url.searchParams.getAll("v").join("/") === videoId
    );
  }

  function shown(element) {
    return Boolean(
      element &&
      element.getClientRects().length &&
      !element.closest('[hidden], [aria-hidden="true"]'),
    );
  }

  function sendControlAvailable(button, input) {
    if (button?.closest("#send-button[countdown-active], [inert]")) return false;
    if (shown(button)) return true;
    // YouTube hides the Send container until its composer has text.
    const hidden = button?.closest('[hidden], [aria-hidden="true"]');
    return (
      hidden?.matches('div#send-button[hidden]:not([aria-hidden="true"])') &&
      !input.textContent.trim() &&
      shown(hidden.parentElement)
    );
  }

  function label(element) {
    return element?.textContent?.trim() ?? "";
  }

  function readHandle(element) {
    const value = label(element);
    return /^@[^\s@]+$/u.test(value) ? value : "";
  }

  function avatarUrl(image, thumbnail) {
    const value = thumbnail || image?.currentSrc || image?.getAttribute("src");
    return typeof value === "string" && value ? URL.parse(value, origin) : null;
  }

  function avatarKey(url) {
    if (
      url?.protocol !== "https:" ||
      !/^(yt\d+\.(?:ggpht|googleusercontent)\.com|lh\d+\.googleusercontent\.com)$/u.test(
        url.hostname,
      )
    ) {
      return "";
    }
    // The same avatar is rendered at different sizes and served by multiple CDN hosts.
    return /^\/(?:(?:ytc|a|a-)\/)?([\w-]{24,})(?:=|$)/u.exec(url.pathname)?.[1] ?? "";
  }

  function displayAvatarUrl(url, photo) {
    if (
      !photo ||
      url?.protocol !== "https:" ||
      !displayAvatarHosts.has(url.hostname) ||
      url.username ||
      url.password ||
      url.port
    ) {
      return undefined;
    }
    // Request a fixed small rendition and drop the row URL's parameters.
    const canonical = `${url.origin}${url.pathname.split("=", 1)[0]}=s32`;
    return canonical.length <= 512 ? canonical : undefined;
  }

  function activeAccount(state, composer, canProbe) {
    // YouTube can defer loading the composer avatar until the draft has text.
    const data = composer?.polymerController?.data ?? composer?.data;
    const composerPhoto = avatarKey(
      avatarUrl(
        composer?.querySelector("#avatar img, #author-photo img"),
        data?.authorPhoto?.thumbnails?.[0]?.url,
      ),
    );
    const author = readHandle(composer?.querySelector("#author-name"));
    const trigger = document.querySelector("ytd-masthead #avatar-btn");
    const mastheadPhoto = avatarKey(avatarUrl(trigger?.querySelector("img")));
    // Confirm a photo-only identity against the signed-in account, and withhold posting
    // during transitions where the chat composer and the page show different accounts.
    const photo = composerPhoto && composerPhoto === mastheadPhoto ? composerPhoto : "";
    if (composerPhoto && mastheadPhoto && !photo)
      return { handle: "", photo: "", readoutPhoto: "" };
    // A verified composer handle can anchor its own avatar for readout when the
    // page header has not exposed an avatar. Keep the posting identity unchanged.
    if (author) return { handle: author, photo, readoutPhoto: photo || composerPhoto };
    if (!mastheadPhoto) return { handle: "", photo: "", readoutPhoto: "" };

    // The account menu exposes the unique handle when the composer shows only an avatar.
    const header = document.querySelector("ytd-active-account-header-renderer");
    const menuHandle = shown(header) ? readHandle(header.querySelector("#channel-handle")) : "";
    const menuPhoto = avatarKey(avatarUrl(header?.querySelector("#avatar img, #avatar-image img")));
    if (menuHandle && (!menuPhoto || menuPhoto === mastheadPhoto)) {
      state.accountHandles.set(mastheadPhoto, menuHandle);
      if (state.openedForHandle === mastheadPhoto) {
        trigger.click();
        state.openedForHandle = "";
      }
    } else if (
      canProbe &&
      shown(trigger) &&
      trigger.getAttribute("aria-expanded") !== "true" &&
      !state.accountHandles.has(mastheadPhoto)
    ) {
      state.accountHandles.set(mastheadPhoto, "");
      state.openedForHandle = mastheadPhoto;
      trigger.click();
    }

    return {
      handle: !composer || photo ? state.accountHandles.get(mastheadPhoto) || "" : "",
      photo,
      readoutPhoto: photo,
    };
  }

  function chatMode(app) {
    const menu = app.querySelector("yt-live-chat-header-renderer #view-selector");
    const active = menu?.querySelector("#label-text");
    const title = label(active);
    const options = [...(menu?.querySelectorAll('#menu > a, #menu > [role="option"]') ?? [])].map(
      (option) => ({
        name: label(option.querySelector("#item-with-badge .item")),
        selected: option.getAttribute("aria-selected"),
        control: option.querySelector(':scope > [role="option"]'),
      }),
    );
    const selected = options.filter((option) => option.selected === "true");
    const current = selected.length === 1 && selected[0].name === title ? selected[0] : null;
    const namedLive = options.filter((option) => liveLabels.has(option.name));
    const known = (name) => topLabels.has(name) || liveLabels.has(name);
    // YouTube lists Top Chat before Live Chat in the two-view menu. Only use this
    // order when neither label is recognized and both options are unambiguous.
    const localizedPair =
      !known(title) &&
      options.length === 2 &&
      options[0].name !== options[1].name &&
      options.every(
        (option) =>
          option.name &&
          !known(option.name) &&
          (option.selected === "true" || option.selected === "false") &&
          option.control &&
          !option.control.closest('[disabled], [aria-disabled="true"]'),
      );
    const allMessages = localizedPair ? options[1] : namedLive.length === 1 ? namedLive[0] : null;
    return {
      menu,
      active,
      switchToLive:
        current &&
        (topLabels.has(title) || (localizedPair && current === options[0])) &&
        allMessages?.control,
      live: Boolean(current && current === allMessages),
    };
  }

  function readPostedAt(timestampUsec) {
    if (typeof timestampUsec !== "string" || !/^\d+$/u.test(timestampUsec)) return undefined;
    const microseconds = Number(timestampUsec);
    return Number.isSafeInteger(microseconds) && microseconds > 0
      ? Math.floor(microseconds / 1000)
      : undefined;
  }

  function simpleText(field) {
    return typeof field?.simpleText === "string" ? field.simpleText.trim() : "";
  }

  function hasMessageBody(message) {
    if (simpleText(message)) return true;
    return (
      Array.isArray(message?.runs) &&
      message.runs.some((run) => run?.emoji || (typeof run?.text === "string" && run.text.trim()))
    );
  }

  function readMessage(row, account, isSuperChat) {
    const id = row.id;
    const authorElement = row.querySelector(
      isSuperChat ? "#author-name" : "yt-live-chat-author-chip #author-name",
    );
    const author = label(authorElement);
    if (!id || !author || row.hasAttribute("is-deleted")) return null;

    // The renderer can be reused. Only take metadata from data for this message.
    const rendererData = row.polymerController?.data ?? row.data;
    const data = rendererData?.id === id ? rendererData : undefined;
    const superChatAmount = isSuperChat
      ? label(row.querySelector("#purchase-amount")) || simpleText(data?.purchaseAmountText)
      : undefined;
    if (isSuperChat && !superChatAmount) return null;

    const content = row.querySelector("#message")?.cloneNode(true);
    for (const image of content?.querySelectorAll("img") ?? []) {
      image.replaceWith(image.getAttribute("alt") || "");
    }
    const text = label(content);
    // Don't mark a Super Chat as seen while YouTube is still rendering its body.
    if (!text && (!isSuperChat || hasMessageBody(data?.message))) return null;

    const rawChannelId = data?.authorExternalChannelId;
    const channelId =
      typeof rawChannelId === "string" && /^UC[A-Za-z0-9_-]{22}$/u.test(rawChannelId)
        ? rawChannelId
        : undefined;
    const handle = readHandle(authorElement);
    const avatar = avatarUrl(row.querySelector("#author-photo img"));
    const photo = avatarKey(avatar);
    const authorAvatarUrl = displayAvatarUrl(avatar, photo);
    const thumbnails = data?.authorPhoto?.thumbnails;
    // During row reuse, the image can still show the previous message's photo.
    const authorAvatarMatchesChannel =
      channelId &&
      authorAvatarUrl &&
      Array.isArray(thumbnails) &&
      thumbnails.some(
        (thumbnail) =>
          typeof thumbnail?.url === "string" &&
          avatarKey(URL.parse(thumbnail.url, origin)) === photo,
      );
    const knownHandles = Boolean(account.handle && handle);
    const knownPhotos = Boolean(account.readoutPhoto && photo);
    const own = knownHandles
      ? handle.toLowerCase() === account.handle.toLowerCase()
      : knownPhotos && photo === account.readoutPhoto;
    const ownershipKnown = knownHandles || knownPhotos;
    return {
      id,
      author,
      authorChannelId: channelId,
      authorAvatarUrl,
      authorAvatarMatchesChannel: authorAvatarMatchesChannel || undefined,
      text,
      superChatAmount,
      timestamp:
        label(row.querySelector("#timestamp")) ||
        (isSuperChat ? simpleText(data?.timestampText) : ""),
      postedAt: readPostedAt(data?.timestampUsec),
      own,
      ownershipKnown,
    };
  }

  function collect(observation) {
    const now = Date.now();
    for (const row of observation.items.children) {
      const isSuperChat = row.localName === "yt-live-chat-paid-message-renderer";
      if (!isSuperChat && row.localName !== "yt-live-chat-text-message-renderer") continue;
      let seen = observation.firstSeen.get(row);
      if (!seen || (row.id && seen.id && row.id !== seen.id)) {
        seen = { id: row.id, time: now, initial: !observation.snapshotTaken };
        observation.firstSeen.set(row, seen);
      }
      // YouTube can attach the message ID after the initial snapshot.
      if (isSuperChat && seen.initial && row.id) observation.existingSuperChatIds.add(row.id);
      if (row.id) seen.id = row.id;
      const message = readMessage(row, observation.account, isSuperChat);
      if (message) {
        const firstSeenAt = observation.messages.get(message.id)?.firstSeenAt ?? seen.time;
        observation.messages.set(message.id, { ...message, firstSeenAt });
      } else if (row.hasAttribute("is-deleted")) {
        observation.messages.delete(row.id);
      }
    }
    while (observation.messages.size > maxMessages) {
      observation.messages.delete(observation.messages.keys().next().value);
    }
  }

  function resetObservation(state) {
    state.observation?.observer.disconnect();
    state.observation = null;
  }

  function observe(state, app, mode, items, account) {
    if (!state.observation) {
      const observation = {
        items,
        account,
        messages: new Map(),
        firstSeen: new WeakMap(),
        snapshotTaken: false,
        existingSuperChatIds: new Set(),
        observer: null,
        readyAfter: Date.now() + 700,
      };
      observation.observer = new MutationObserver(() => {
        if (!chatMode(app).live || !items.isConnected) {
          resetObservation(state);
        } else {
          collect(observation);
        }
      });
      observation.observer.observe(items, { childList: true });
      observation.observer.observe(mode.active, {
        childList: true,
        characterData: true,
        subtree: true,
      });
      state.generation += 1;
      state.observation = observation;
    }
    return state.observation;
  }

  function fireInput(input, text, inputType) {
    input.textContent = text;
    const view = input.ownerDocument.defaultView;
    input.dispatchEvent(new view.InputEvent("input", { bubbles: true, data: text, inputType }));
    input.dispatchEvent(new view.Event("change", { bubbles: true }));
  }

  function clearDraft(state, token) {
    const draft = state.draft;
    if (draft?.token === token) {
      state.draft = null;
      if (draft.input.isConnected && draft.input.textContent === draft.text) {
        fireInput(draft.input, "", "deleteContentBackward");
      }
    }
  }

  function outcome(status, message) {
    return { status, message };
  }

  return function liveChatBridge(action, videoId, data) {
    if (window.top !== window || window.location.origin !== origin) return null;
    const state = (window[stateKey] ??= {
      accountHandles: new Map(),
      openedForHandle: "",
      wrongRoute: false,
      switchAttempt: null,
      observation: null,
      draft: null,
      generation: 0,
    });
    if (action === "guard") {
      window.navigation?.addEventListener("navigate", (event) => {
        if (!matchesWatchUrl(new URL(event.destination.url), videoId)) {
          state.wrongRoute = true;
          resetObservation(state);
        }
      });
      return null;
    }
    if (action === "cancel") {
      clearDraft(state, data.token);
      return null;
    }

    const snapshot = {
      ready: false,
      canPost: false,
      identityKnown: false,
      signedOut: false,
      title: "",
      account: "",
      accountPhoto: "",
      epoch: "",
      message: "",
      messages: [],
    };
    function unavailable(message) {
      resetObservation(state);
      if (action !== "snapshot") return outcome("blocked", message);
      return { ...snapshot, message };
    }

    const watchUrl = new URL(window.location.href);
    if (watchUrl.pathname === "/signin") return unavailable(loginMessage);
    if (state.wrongRoute || !matchesWatchUrl(watchUrl, videoId)) {
      return unavailable(
        "接続先の配信ページを確認できません。配信 URL を確認し、接続し直してください。",
      );
    }

    const watchPage = [...document.querySelectorAll("ytd-watch-flexy[video-id]")].find(
      (page) => page.getAttribute("video-id") === videoId && shown(page),
    );
    const frame = watchPage?.querySelector("ytd-live-chat-frame iframe#chatframe");
    const chatDocument = frame?.contentDocument;
    if (!shown(frame) || !chatDocument) {
      return unavailable(
        "ライブチャットを確認できません。配信 URL を確認し、接続し直してください。",
      );
    }

    // YouTube usually uses an opaque continuation URL. The iframe must be inside the
    // verified watch renderer, and may never be replay or name a different video.
    const chatUrl = new URL(chatDocument.URL);
    const ids = chatUrl.searchParams.getAll("v");
    if (
      chatUrl.origin !== origin ||
      chatUrl.pathname !== "/live_chat" ||
      (ids.length && ids.join("/") !== videoId)
    ) {
      return unavailable("接続先のライブチャットを確認できません。");
    }

    const app = chatDocument.querySelector("yt-live-chat-app");
    if (!app) return unavailable("ライブチャットを読み込んでいます。");
    const mode = chatMode(app);
    if (!mode.live) {
      if (action === "snapshot" && state.switchAttempt !== chatDocument && mode.switchToLive) {
        const button = mode.menu.querySelector("#label");
        if (shown(button) && !mode.switchToLive.closest('[disabled], [aria-disabled="true"]')) {
          state.switchAttempt = chatDocument;
          if (button.getAttribute("aria-expanded") !== "true") button.click();
          mode.switchToLive.click();
        }
      }
      return unavailable(
        "ライブチャットへの切り替えを確認しています。接続できない場合は接続し直してください。",
      );
    }

    const items = app.querySelector("yt-live-chat-item-list-renderer #items");
    if (!items) return unavailable("ライブチャットを読み込んでいます。");
    snapshot.title =
      label(watchPage.querySelector("ytd-watch-metadata h1")) ||
      document.title.replace(/ - YouTube$/u, "");
    const composer = app.querySelector(
      "yt-live-chat-renderer #input-panel > yt-live-chat-message-input-renderer",
    );
    const input = composer?.querySelector(
      'yt-live-chat-text-input-field-renderer #input:is([contenteditable=""], [contenteditable="true"])',
    );
    const button = composer?.querySelector(
      "#send-button button, button#send-button, tp-yt-paper-icon-button#send-button",
    );
    // Live Q&A reuses the composer for questions instead of chat messages.
    const questionPrompt = composer?.querySelector(
      "yt-live-chat-message-input-prompt-header-renderer",
    );
    const watchSignedOut = window.ytcfg?.get?.("LOGGED_IN") === false;
    const chatSignedOut = frame.contentWindow.ytcfg?.get?.("LOGGED_IN") === false;
    const account = activeAccount(state, composer, action === "snapshot");
    if (
      state.observation &&
      (state.observation.items !== items ||
        state.observation.account.handle !== account.handle ||
        state.observation.account.photo !== account.photo ||
        state.observation.account.readoutPhoto !== account.readoutPhoto)
    )
      resetObservation(state);
    const observation = observe(state, app, mode, items, account);
    if (Date.now() < observation.readyAfter) {
      const message = "接続時のライブチャットを読み込んでいます。";
      return action === "snapshot" ? { ...snapshot, message } : outcome("blocked", message);
    }

    snapshot.ready = true;
    snapshot.identityKnown = Boolean(account.handle || account.photo);
    snapshot.account = account.handle;
    snapshot.accountPhoto = account.photo;
    snapshot.canPost = Boolean(
      snapshot.identityKnown &&
      !watchSignedOut &&
      !chatSignedOut &&
      !shown(questionPrompt) &&
      shown(input) &&
      !input.closest('[disabled], [aria-disabled="true"], [aria-readonly="true"], [inert]') &&
      sendControlAvailable(button, input),
    );
    snapshot.epoch = `${window.performance.timeOrigin}:${frame.contentWindow.performance.timeOrigin}:${state.generation}`;
    if (action === "snapshot") {
      // A missing identity also occurs during account changes and while the composer loads.
      snapshot.signedOut =
        !snapshot.identityKnown &&
        watchSignedOut &&
        chatSignedOut &&
        !shown(input) &&
        !shown(document.querySelector("ytd-masthead #avatar-btn"));
      collect(observation);
      observation.snapshotTaken = true;
      snapshot.existingSuperChatIds = [...observation.existingSuperChatIds];
      snapshot.messages = [...observation.messages.values()];
      if (snapshot.signedOut) snapshot.message = `未ログインで閲覧中。${loginMessage}`;
      else if (!snapshot.identityKnown) snapshot.message = loginMessage;
      else if (!snapshot.canPost) snapshot.message = "このライブチャットには現在投稿できません。";
      return snapshot;
    }

    if (!snapshot.canPost || snapshot.epoch !== data.epoch) {
      return outcome(
        "blocked",
        "投稿先、ライブチャットの状態、または YouTube のアカウントが変わりました。",
      );
    }
    if (action === "prepare") {
      if (input.textContent.trim())
        return outcome("blocked", "チャット入力欄に下書きがあります。配信に接続し直してください。");
      state.draft = { token: data.token, input, text: data.text };
      fireInput(input, data.text, "insertText");
      return outcome("prepared", "");
    }
    if (
      state.draft?.token !== data.token ||
      state.draft.input !== input ||
      input.textContent !== data.text
    ) {
      return outcome("blocked", "チャットの入力欄が変更されたため送信を止めました。");
    }
    if (!shown(button) || button.closest('[disabled], [aria-disabled="true"]')) {
      return outcome("blocked", "チャットの送信ボタンを使用できません。");
    }

    collect(observation);
    const before = [...observation.messages.keys()];
    state.draft = null;
    button.click();
    return { ...outcome("submitted", ""), before };
  };
})();
