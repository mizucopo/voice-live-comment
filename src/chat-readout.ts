export type ChatMessage = {
  id: string;
  author: string;
  authorChannelId?: string;
  postedAt?: number;
  text: string;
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
const OWNERSHIP_GRACE_MS = 2_500;

export class ChatReadout {
  private readonly messages = new Map<string, ChatMessage>();
  private readonly pending = new Map<string, { message: ChatMessage; receivedAt: number }>();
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

  private discard(messageId: string): void {
    this.excluded.add(messageId);
    this.messages.delete(messageId);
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
    this.pending.clear();
  }

  observe(
    snapshot: ChatSnapshot,
    mode: SpeechMode,
  ): { changed: boolean; speech: ReadoutCandidate[] } {
    if (!snapshot.ready) {
      this.markUnverified();
      return { changed: false, speech: [] };
    }

    const canRead = snapshot.signedOut || snapshot.identityKnown;
    // Establish a fresh baseline after reconnecting or changing the login state or account.
    const newMessagesCanBeRead =
      this.initialized &&
      this.epoch === snapshot.epoch &&
      canRead &&
      this.signedOut === snapshot.signedOut &&
      this.account === snapshot.account &&
      mode !== "off";
    if (!newMessagesCanBeRead) this.pending.clear();
    const now = Date.now();
    let changed = false;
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
      if (
        !previous ||
        previous.own !== message.own ||
        previous.text !== message.text ||
        previous.author !== message.author ||
        previous.authorChannelId !== message.authorChannelId ||
        previous.postedAt !== message.postedAt
      ) {
        this.messages.set(message.id, message);
        changed = true;
      }
      const pending = this.pending.get(message.id);
      if (pending) pending.message = message;
      else if (newMessagesCanBeRead && !previouslySeen && message.firstSeenAt > this.readAfter) {
        this.pending.set(message.id, { message, receivedAt: now });
      }
    }

    // Avatars can arrive on a later poll. Wait briefly for ownership without changing arrival order.
    const speech: ReadoutCandidate[] = [];
    for (const { message, receivedAt } of this.pending.values()) {
      const ownershipKnown = snapshot.signedOut || message.ownershipKnown;
      if (!ownershipKnown && now - receivedAt < OWNERSHIP_GRACE_MS) break;
      this.pending.delete(message.id);
      if (ownershipKnown && !message.own) {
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
    return { changed, speech };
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
