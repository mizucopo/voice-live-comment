import type { BannedUser } from "./app-settings.js";
import type { ChatMessage } from "./chat-readout.js";
import { formatLocalTime } from "./local-time.js";

type OpenBanDialog = (user: BannedUser, messageId: string, comment: string) => void;

function chatTime({ postedAt, timestamp }: ChatMessage): string {
  if (postedAt !== undefined) return formatLocalTime(new Date(postedAt));

  // YouTube's localized clock label may only have minute precision.
  const match = /^(?:(午前|午後)\s*)?(\d{1,2}):([0-5]\d(?::[0-5]\d)?)(?:\s*(am|pm))?$/iu.exec(
    timestamp ?? "",
  );
  if (!match) return "";
  const [, prefix, hours, rest, suffix] = match;
  let hour = Number(hours);
  if (prefix || suffix) {
    if ((prefix && suffix) || hour > 12 || (suffix && hour === 0)) return "";
    hour = (hour % 12) + (prefix === "午後" || suffix?.toLowerCase() === "pm" ? 12 : 0);
  }
  return hour < 24 ? `${String(hour).padStart(2, "0")}:${rest}` : "";
}

function createRow(list: HTMLOListElement, initial: ChatMessage, openBanDialog: OpenBanDialog) {
  const element = document.createElement("li");
  element.className = "chat-row";
  element.dataset.messageId = initial.id;

  const avatar = document.createElement("span");
  avatar.className = "avatar";
  avatar.ariaHidden = "true";

  const content = document.createElement("div");
  const heading = document.createElement("div");
  heading.className = "chat-heading";
  const byline = document.createElement("span");
  const author = document.createElement("span");
  author.className = "author";
  const time = document.createElement("span");
  time.className = "timestamp";
  const amount = document.createElement("strong");
  amount.className = "super-chat-amount";
  const body = document.createElement("p");
  byline.append(author, time);
  heading.append(byline, amount);
  content.append(heading, body);

  const actions = document.createElement("details");
  actions.className = "chat-actions";
  const trigger = document.createElement("summary");
  trigger.textContent = "⋯";
  trigger.addEventListener("click", () => {
    for (const other of list.querySelectorAll<HTMLDetailsElement>("details[open]")) {
      if (other !== actions) other.open = false;
    }
  });
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "このユーザーをBAN";
  let message = initial;
  button.addEventListener("click", () => {
    if (message.authorChannelId) {
      openBanDialog(
        { channelId: message.authorChannelId, name: message.author },
        message.id,
        message.text,
      );
    }
  });
  actions.append(trigger, button);
  element.append(avatar, content, actions);

  function update(next: ChatMessage): void {
    message = next;
    element.dataset.own = String(next.own);
    element.classList.toggle("super-chat", Boolean(next.superChatAmount));
    avatar.textContent = next.own ? "自" : (Array.from(next.author)[0] ?? "―");
    author.textContent = next.own ? `自分 · ${next.author}` : next.author;
    time.textContent = chatTime(next);
    time.hidden = !time.textContent;
    amount.textContent = next.superChatAmount ?? "";
    amount.hidden = !next.superChatAmount;
    body.textContent = next.text;
    trigger.ariaLabel = `${next.author}のコメント操作`;
    button.disabled = !next.authorChannelId;
    button.title = next.authorChannelId ? "" : "チャンネルIDを取得できないためBANできません。";
  }

  update(initial);
  return {
    element,
    update(next: ChatMessage) {
      if (message !== next) update(next);
    },
  };
}

export class ChatView {
  private readonly rows = new Map<string, ReturnType<typeof createRow>>();
  private pausedViewport: { position: number; remainder: number } | undefined;

  constructor(
    private readonly list: HTMLOListElement,
    private readonly openBanDialog: OpenBanDialog,
  ) {
    list.addEventListener("scroll", () => {
      if (this.pausedViewport?.position !== list.scrollTop) this.pausedViewport = undefined;
    });
  }

  openMessageId(): string | undefined {
    return this.list.querySelector(".chat-actions[open]")?.closest<HTMLLIElement>(".chat-row")
      ?.dataset.messageId;
  }

  private findAnchor(nextIds: ReadonlySet<string>) {
    const rows = Array.from(this.list.querySelectorAll<HTMLLIElement>(".chat-row"));
    const viewportTop = this.list.getBoundingClientRect().top + this.list.clientTop;
    const firstVisible = rows.findIndex((row) => row.getBoundingClientRect().bottom > viewportTop);
    if (firstVisible === -1) return;

    // Prefer the first visible row, then the nearest survivor in the old order.
    for (let distance = 0; distance < rows.length; distance += 1) {
      const next = rows[firstVisible + distance];
      const previous = distance > 0 ? rows[firstVisible - distance] : undefined;
      for (const row of [next, previous]) {
        if (row && nextIds.has(row.dataset.messageId ?? "")) {
          return { row, top: row.getBoundingClientRect().top };
        }
      }
    }
  }

  render(messages: ChatMessage[]): void {
    const { list } = this;
    const scrollTop = list.scrollTop;
    // A render can bring a paused viewport to the bottom by removing rows.
    const paused = this.pausedViewport?.position === scrollTop ? this.pausedViewport : undefined;
    const following = !paused && list.scrollHeight - list.clientHeight - scrollTop <= 1;
    this.pausedViewport = undefined;
    const nextIds = new Set(messages.map((message) => message.id));
    const anchor = following ? undefined : this.findAnchor(nextIds);

    for (const [id, row] of this.rows) {
      if (nextIds.has(id)) continue;
      row.element.remove();
      this.rows.delete(id);
    }

    let previous: HTMLLIElement | undefined;
    for (const message of messages) {
      let row = this.rows.get(message.id);
      if (row) {
        row.update(message);
      } else {
        row = createRow(list, message, this.openBanDialog);
        this.rows.set(message.id, row);
      }
      const next = previous ? previous.nextElementSibling : list.firstElementChild;
      if (row.element !== next) list.insertBefore(row.element, next);
      previous = row.element;
    }

    if (following) {
      list.scrollTop = list.scrollHeight;
    } else if (anchor) {
      const desired =
        list.scrollTop +
        anchor.row.getBoundingClientRect().top -
        anchor.top +
        (paused?.remainder ?? 0);
      const target = Math.max(0, Math.min(desired, list.scrollHeight - list.clientHeight));
      list.scrollTop = target;
      // WebViews may round scrollTop writes. Carry the lost fraction until the user scrolls.
      this.pausedViewport = { position: list.scrollTop, remainder: target - list.scrollTop };
    } else {
      list.scrollTop = 0;
    }
  }
}
