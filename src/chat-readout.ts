export type ChatMessage = {
  id: string;
  author: string;
  authorChannelId?: string;
  authorAvatarUrl?: string;
  authorAvatarMatchesChannel?: boolean;
  postedAt?: number;
  text: string;
  superChatAmount?: string;
  own: boolean;
  ownershipKnown: boolean;
  timestamp?: string;
  firstSeenAt: number;
};

export type ChatSnapshot = {
  ready: boolean;
  canPost: boolean;
  title: string;
  identityKnown: boolean;
  signedOut: boolean;
  epoch: string;
  account: string;
  accountPhoto: string;
  message: string;
  messages: ChatMessage[];
  existingSuperChatIds?: string[];
};

export type SpeechMode = "body" | "author-body" | "off";
export type ReadoutCandidate = {
  body: string;
  speech: string;
  receivedAt: number;
  authorChannelId?: string;
  messageId?: string;
};

const MAX_DISPLAYED_MESSAGES = 250;
const MAX_AVATAR_URLS = 400;
const RENDER_GRACE_MS = 2_500;

export class ChatReadout {
  private readonly messages = new Map<
    string,
    Omit<ChatMessage, "authorAvatarUrl" | "authorAvatarMatchesChannel">
  >();
  private readonly avatars = new Map<string, { url: string; channelId: string | undefined }>();
  private readonly pending = new Map<
    string,
    { message: ChatMessage; receivedAt: number; readAloud: boolean; chime: boolean }
  >();
  private epoch: string | undefined;
  private initialized = false;
  private signedOut = false;
  private account = "";
  private readAfter = -Infinity;

  constructor(
    private readonly seen = new Set<string>(),
    private readonly excluded = new Set<string>(),
    private readonly exclude: (message: ChatMessage) => boolean = () => false,
  ) {}

  isExcluded(messageId: string): boolean {
    return this.excluded.has(messageId);
  }

  authorChannelId(messageId: string): string | undefined {
    return this.messages.get(messageId)?.authorChannelId;
  }

  authorAvatarUrl(messageId: string): string | undefined {
    return this.avatars.get(messageId)?.url;
  }

  *banAvatarUrls(messageId: string, channelId: string): Iterable<string> {
    const selected = this.avatars.get(messageId);
    if (selected?.channelId === channelId) yield selected.url;
    for (const [id, avatar] of this.avatars) {
      if (id !== messageId && avatar.channelId === channelId) yield avatar.url;
    }
  }

  private discard(messageId: string): void {
    this.excluded.add(messageId);
    this.messages.delete(messageId);
    this.avatars.delete(messageId);
    this.pending.delete(messageId);
  }

  discardExcluded(): boolean {
    let changed = false;
    for (const message of this.messages.values()) {
      if (this.exclude(message)) {
        this.discard(message.id);
        changed = true;
      }
    }
    return changed;
  }

  markUnverified(): void {
    this.initialized = false;
    this.pending.clear();
  }

  skipReadoutThrough(time: number): void {
    this.readAfter = time;
    this.mutePendingSpeech();
  }

  private mutePendingSpeech(): void {
    // Even with speech off, a Super Chat may still be waiting for ownership verification.
    for (const [id, pending] of this.pending) {
      if (pending.chime) pending.readAloud = false;
      else this.pending.delete(id);
    }
  }

  observe(
    snapshot: ChatSnapshot,
    mode: SpeechMode,
  ): {
    changed: boolean;
    avatarsChanged: boolean;
    speech: ReadoutCandidate[];
    superChats: ChatMessage[];
  } {
    if (!snapshot.ready) {
      this.markUnverified();
      return { changed: false, avatarsChanged: false, speech: [], superChats: [] };
    }

    const canRead = snapshot.signedOut || snapshot.identityKnown;
    // Establish a fresh baseline after reconnecting or changing the login state or account.
    const canNotify =
      this.initialized &&
      this.epoch === snapshot.epoch &&
      canRead &&
      this.signedOut === snapshot.signedOut &&
      this.account === snapshot.account;
    if (!canNotify) this.pending.clear();
    else if (mode === "off") this.mutePendingSpeech();
    for (const id of snapshot.existingSuperChatIds ?? []) this.seen.add(id);
    const now = Date.now();
    let changed = false;
    let avatarsChanged = false;
    for (const incoming of snapshot.messages) {
      const previous = this.messages.get(incoming.id);
      const message =
        !incoming.authorChannelId && previous?.authorChannelId
          ? { ...incoming, authorChannelId: previous.authorChannelId }
          : incoming;
      const previouslySeen = this.seen.has(message.id);
      this.seen.add(message.id);
      if (this.isExcluded(message.id) || this.exclude(message)) {
        this.discard(message.id);
        changed ||= previous !== undefined;
        continue;
      }
      const avatarUrl = message.authorAvatarUrl;
      const previousAvatar = this.avatars.get(message.id);
      const url = avatarUrl ?? previousAvatar?.url;
      if (url) {
        let channelId =
          avatarUrl && incoming.authorAvatarMatchesChannel ? incoming.authorChannelId : undefined;
        if (previousAvatar?.url === url && previousAvatar.channelId === message.authorChannelId) {
          channelId ??= previousAvatar.channelId;
        }
        if (previousAvatar?.url !== url || previousAvatar.channelId !== channelId) {
          this.avatars.set(message.id, { url, channelId });
          avatarsChanged ||= previousAvatar?.url !== url;
        }
      }
      if (
        !previous ||
        previous.own !== message.own ||
        previous.text !== message.text ||
        previous.superChatAmount !== message.superChatAmount ||
        previous.timestamp !== message.timestamp ||
        previous.author !== message.author ||
        previous.authorChannelId !== message.authorChannelId ||
        previous.postedAt !== message.postedAt
      ) {
        if (avatarUrl) {
          const {
            authorAvatarUrl: _avatarUrl,
            authorAvatarMatchesChannel: _avatarMatchesChannel,
            ...withoutAvatar
          } = message;
          this.messages.set(message.id, withoutAvatar);
        } else {
          this.messages.set(message.id, message);
        }
        changed = true;
      }
      const pending = this.pending.get(message.id);
      if (pending) pending.message = message;
      else if (canNotify && !previouslySeen) {
        const readAloud = mode !== "off" && message.firstSeenAt > this.readAfter;
        const chime = Boolean(message.superChatAmount);
        if (readAloud || chime) {
          this.pending.set(message.id, { message, receivedAt: now, readAloud, chime });
        }
      }
    }
    // Display metadata stays bounded independently of the message and BAN history.
    for (const id of this.avatars.keys()) {
      if (this.avatars.size <= MAX_AVATAR_URLS) break;
      this.avatars.delete(id);
    }

    // Avatars can arrive on a later poll. Wait briefly for ownership without changing arrival order.
    const speech: ReadoutCandidate[] = [];
    const superChats: ChatMessage[] = [];
    for (const pending of this.pending.values()) {
      const { message, receivedAt, readAloud } = pending;
      const ownershipKnown = snapshot.signedOut || message.ownershipKnown;
      const rendering = now - receivedAt < RENDER_GRACE_MS;
      if (!ownershipKnown && rendering) break;
      if (!ownershipKnown || message.own) {
        this.pending.delete(message.id);
        continue;
      }
      if (pending.chime) {
        superChats.push(message);
        pending.chime = false;
      }
      // The amount can precede the body. Don't hold up later comments or repeat the sound.
      const hasBody = Boolean(message.text.trim());
      if (readAloud && !hasBody && rendering) continue;
      this.pending.delete(message.id);
      if (readAloud && hasBody) {
        speech.push({
          messageId: message.id,
          ...(message.authorChannelId ? { authorChannelId: message.authorChannelId } : {}),
          body: message.text,
          speech: mode === "author-body" ? `${message.author}。${message.text}` : message.text,
          receivedAt,
        });
      }
    }

    this.initialized = canRead;
    this.epoch = snapshot.epoch;
    this.signedOut = snapshot.signedOut;
    this.account = snapshot.account;
    return { changed, avatarsChanged, speech, superChats };
  }

  visibleMessages(hiddenChannel?: string, openMessageId?: string): ChatMessage[] {
    const messages = Array.from(this.messages.values());
    const visible = (
      hiddenChannel
        ? messages.filter((message) => message.authorChannelId !== hiddenChannel)
        : messages
    ).slice(-MAX_DISPLAYED_MESSAGES);
    const openMessage = openMessageId ? this.messages.get(openMessageId) : undefined;
    if (
      openMessage &&
      (!hiddenChannel || openMessage.authorChannelId !== hiddenChannel) &&
      !visible.includes(openMessage)
    ) {
      visible.unshift(openMessage);
    }
    return visible;
  }
}
