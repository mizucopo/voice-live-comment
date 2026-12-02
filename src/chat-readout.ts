export type ChatMessage = {
  id: string;
  author: string;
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
export type ReadoutCandidate = { body: string; speech: string; receivedAt: number };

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

  constructor(private readonly seen = new Set<string>()) {}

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
    for (const message of snapshot.messages) {
      const previouslySeen = this.seen.has(message.id);
      this.seen.add(message.id);
      const previous = this.messages.get(message.id);
      if (!previous || previous.own !== message.own || previous.text !== message.text) {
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

  visibleMessages(): ChatMessage[] {
    return Array.from(this.messages.values()).slice(-MAX_DISPLAYED_MESSAGES);
  }
}
