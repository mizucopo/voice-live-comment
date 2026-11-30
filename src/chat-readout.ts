export type ChatMessage = {
  id: string;
  author: string;
  text: string;
  own: boolean;
  ownershipKnown: boolean;
  timestamp?: string;
};

export type ChatSnapshot = {
  ready: boolean;
  canPost: boolean;
  title: string;
  identityKnown: boolean;
  epoch: string;
  account: string;
  postingAccount: string;
  message: string;
  messages: ChatMessage[];
};

export type SpeechMode = "body" | "author-body" | "off";

const MAX_DISPLAYED_MESSAGES = 250;
const OWNERSHIP_GRACE_MS = 2_500;

export class ChatReadout {
  private readonly messages = new Map<string, ChatMessage>();
  private readonly pending = new Map<string, { message: ChatMessage; expiresAt: number }>();
  private epoch: string | undefined;
  private initialized = false;
  private identityKnown = false;
  private account = "";

  constructor(private readonly seen = new Set<string>()) {}

  markUnverified(): void {
    this.initialized = false;
    this.pending.clear();
  }

  observe(snapshot: ChatSnapshot, mode: SpeechMode): { changed: boolean; speech: string[] } {
    if (!snapshot.ready) {
      this.markUnverified();
      return { changed: false, speech: [] };
    }

    // Loading a document or learning which user is signed in starts a fresh baseline.
    const newMessagesCanBeRead =
      this.initialized &&
      this.epoch === snapshot.epoch &&
      this.identityKnown &&
      snapshot.identityKnown &&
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
      else if (newMessagesCanBeRead && !previouslySeen) {
        this.pending.set(message.id, { message, expiresAt: now + OWNERSHIP_GRACE_MS });
      }
    }

    // Avatars can arrive on a later poll. Wait briefly for ownership without changing arrival order.
    const speech: string[] = [];
    for (const { message, expiresAt } of this.pending.values()) {
      if (!message.ownershipKnown && now < expiresAt) break;
      this.pending.delete(message.id);
      if (message.ownershipKnown && !message.own) {
        speech.push(mode === "author-body" ? `${message.author}。${message.text}` : message.text);
      }
    }

    this.initialized = true;
    this.epoch = snapshot.epoch;
    this.identityKnown = snapshot.identityKnown;
    this.account = snapshot.account;
    return { changed, speech };
  }

  visibleMessages(): ChatMessage[] {
    return Array.from(this.messages.values()).slice(-MAX_DISPLAYED_MESSAGES);
  }
}
