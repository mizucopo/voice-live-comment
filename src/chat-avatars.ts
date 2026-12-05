import { invoke } from "@tauri-apps/api/core";

const MAX_LOADING_AVATARS = 3;
const MAX_RECENT_AVATARS = 64;
const AVATAR_VISIBILITY_DELAY_MS = 100;
const BAN_AVATAR_SIZE = 32;

export class ChatAvatars {
  private slots = new Map<Element, string>();
  private readonly loading = new Set<string>();
  private readonly recent = new Map<string, HTMLImageElement | null>();
  private readonly failed = new Set<string>();
  private loadTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly list: HTMLOListElement) {
    list.addEventListener("scroll", () => this.schedule(), { passive: true });
    list.addEventListener("toggle", () => this.schedule(), true);
    if (typeof ResizeObserver === "function") {
      new ResizeObserver(() => this.schedule()).observe(list);
    }
  }

  captureForBan(urls: Iterable<string>): number[] | undefined {
    for (const url of urls) {
      const image = this.recent.get(url);
      if (!image) continue;
      try {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = BAN_AVATAR_SIZE;
        const context = canvas.getContext("2d");
        if (!context) return;
        const size = Math.min(image.naturalWidth, image.naturalHeight);
        context.drawImage(
          image,
          (image.naturalWidth - size) / 2,
          (image.naturalHeight - size) / 2,
          size,
          size,
          0,
          0,
          BAN_AVATAR_SIZE,
          BAN_AVATAR_SIZE,
        );
        const pngPrefix = "data:image/png;base64,";
        const png = canvas.toDataURL("image/png");
        if (png.startsWith(pngPrefix)) {
          return Array.from(atob(png.slice(pngPrefix.length)), (byte) => byte.charCodeAt(0));
        }
      } catch {
        // The BAN can be saved even if the cached image cannot be copied.
      }
    }
  }

  update(slots: Map<Element, string>): void {
    for (const [slot, url] of this.slots) {
      if (slots.get(slot) !== url) {
        slot.firstElementChild?.remove();
      }
    }
    this.slots = slots;
    if (this.failed.size > 0) {
      const displayed = new Set(slots.values());
      for (const url of this.failed) {
        if (!displayed.has(url)) this.failed.delete(url);
      }
    }
    // Reuse decoded images when the renderer replaces a row. Fresh downloads can wait.
    if (this.recent.size > 0) this.showVisible(false);
    this.schedule();
  }

  private schedule(): void {
    clearTimeout(this.loadTimer);
    if (this.slots.size === 0 && this.recent.size === 0) {
      this.loadTimer = undefined;
      return;
    }
    // Skip images in rows that only pass through the viewport during a scroll.
    this.loadTimer = setTimeout(() => {
      this.loadTimer = undefined;
      this.showVisible(true);
    }, AVATAR_VISIBILITY_DELAY_MS);
  }

  private visibleSlots(): Map<Element, string> {
    const visible = new Map<Element, string>();
    const { clientHeight, clientTop, children } = this.list;
    if (clientHeight === 0 || this.slots.size === 0) return visible;
    const top = this.list.getBoundingClientRect().top + clientTop;
    const bottom = top + clientHeight;
    // The rows are in vertical order. Find the first row below the top edge.
    let start = 0;
    let end = children.length;
    while (start < end) {
      const middle = Math.floor((start + end) / 2);
      if ((children[middle]?.getBoundingClientRect().bottom ?? top) <= top) start = middle + 1;
      else end = middle;
    }
    for (let index = start; index < children.length; index += 1) {
      const row = children[index];
      if (!row || row.getBoundingClientRect().top >= bottom) break;
      const slot = row.firstElementChild;
      const url = slot && this.slots.get(slot);
      if (slot && url) visible.set(slot, url);
    }
    return visible;
  }

  private showVisible(canLoad: boolean): void {
    const visible = this.visibleSlots();
    const visibleUrls = new Set<string>();
    for (const [slot, url] of visible) {
      visibleUrls.add(url);
      const cached = this.recent.get(url);
      if (cached !== undefined) {
        this.recent.delete(url);
        this.recent.set(url, cached);
        if (cached && !slot.firstElementChild) {
          const image = new Image();
          image.alt = "";
          image.decoding = "async";
          image.src = cached.src;
          slot.append(image);
        }
      } else if (
        canLoad &&
        this.loading.size < MAX_LOADING_AVATARS &&
        !this.loading.has(url) &&
        !this.failed.has(url)
      ) {
        void this.load(url);
      }
    }
    // Keep the images currently in use and at most this many additional recent results.
    let remaining = this.recent.size;
    for (const url of visibleUrls) {
      if (this.recent.has(url)) remaining -= 1;
    }
    for (const [url, image] of this.recent) {
      if (remaining <= MAX_RECENT_AVATARS) break;
      if (visibleUrls.has(url)) continue;
      if (image) {
        for (const [slot, slotUrl] of this.slots) {
          if (slotUrl === url) slot.firstElementChild?.remove();
        }
        URL.revokeObjectURL(image.src);
      }
      this.recent.delete(url);
      remaining -= 1;
    }
  }

  private async load(url: string): Promise<void> {
    this.loading.add(url);
    let objectUrl: string | null = null;
    let decoded: HTMLImageElement | null = null;
    try {
      const bytes = await invoke<ArrayBuffer | number[]>("load_chat_avatar", { url });
      // Tauri's postMessage fallback transfers raw IPC responses as number arrays.
      const data = Array.isArray(bytes) ? Uint8Array.from(bytes) : bytes;
      objectUrl = URL.createObjectURL(new Blob([data]));
      const image = new Image();
      image.src = objectUrl;
      await image.decode();
      decoded = image;
    } catch {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      // A still-displayed row keeps its fallback even after its cache entry is evicted.
      if (Array.from(this.slots.values()).includes(url)) this.failed.add(url);
    }
    this.loading.delete(url);
    this.recent.set(url, decoded);
    if (this.loadTimer === undefined) this.showVisible(true);
  }
}
