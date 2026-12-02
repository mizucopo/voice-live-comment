import type { ReadoutCandidate } from "./chat-readout.js";

const CONGESTED_MS = 8_000;
const RECOVERED_MS = 3_000;
const MAX_AGE_MS = 20_000;
const MAX_WAITING = 8;
const MAX_REQUESTS = 2;

type Entry = ReadoutCandidate & { duration: number; scheduled?: boolean; score?: number };
type Batch = { waiting: Entry[]; running: number; failed: boolean };

function bodyKey(body: string): string {
  return body.normalize("NFKC").trim().toLowerCase().replace(/\s+/gu, " ");
}

export class ReadoutQueue {
  private entries: Entry[] = [];
  private readonly recent = new Map<string, number>();
  private activeUntil: number | undefined;
  private filtering = false;
  private congested = false;
  private batch: Batch | undefined;
  private requests = 0;
  private error: unknown;

  constructor(
    private readonly speak: (text: string) => Promise<void>,
    private readonly score: (body: string, authorChannelId?: string) => Promise<number | undefined>,
    private readonly report: (congested: boolean, error: unknown) => void,
    private readonly excluded: (candidate: ReadoutCandidate) => boolean = () => false,
  ) {}

  get speaking(): boolean {
    return this.activeUntil !== undefined;
  }

  reset(filtering = this.filtering): void {
    this.entries = [];
    this.configure(filtering);
  }

  configure(filtering: boolean): void {
    this.entries = this.congested ? [] : this.entries.filter((entry) => !entry.scheduled);
    this.recent.clear();
    this.batch = undefined;
    this.filtering = filtering;
    this.congested = false;
    this.error = undefined;
    this.advance();
  }

  enqueue(candidates: ReadoutCandidate[]): void {
    const entries = candidates
      .filter((candidate) => !this.excluded(candidate))
      .map((candidate) => ({
        ...candidate,
        duration: Math.max(900, 400 + candidate.speech.length * 145),
      }));
    if (this.congested) this.admit(entries, Date.now());
    else this.entries.push(...entries);
    this.advance();
  }

  private admit(entries: Entry[], now: number): void {
    this.expire(now);
    const known = new Set([
      ...this.recent.keys(),
      ...this.entries.map((entry) => bodyKey(entry.body)),
    ]);
    for (const entry of entries) {
      const key = bodyKey(entry.body);
      if (!key || (!entry.scheduled && known.has(key)) || now - entry.receivedAt >= MAX_AGE_MS) {
        continue;
      }
      known.add(key);
      this.entries.push(entry);
    }
    // Keep the current batch and its results available even if more comments arrive while it runs.
    let overflow = this.entries.length - MAX_WAITING;
    if (overflow > 0) {
      this.entries = this.entries.filter((entry) => {
        if (overflow === 0 || entry.scheduled) return true;
        overflow--;
        return false;
      });
    }
  }

  private expire(now: number): void {
    this.entries = this.entries.filter((entry) => now - entry.receivedAt < MAX_AGE_MS);
    this.expireRecent(now);
  }

  private waitTime(now: number): number {
    const remaining = Math.max(0, (this.activeUntil ?? now) - now);
    return this.entries.reduce((time, entry) => time + entry.duration, remaining);
  }

  private advance(): void {
    this.entries = this.entries.filter((entry) => !this.excluded(entry));
    const now = Date.now();
    if (this.congested) this.expire(now);
    else if (this.filtering) {
      this.entries = this.entries.filter(
        (entry) => entry.score === undefined || now - entry.receivedAt < MAX_AGE_MS,
      );
      const oldest = this.entries.find((entry) => entry.score === undefined);
      const latest = this.entries.at(-1);
      // The time already spent waiting also captures OS speech that runs past its estimate.
      if (
        oldest &&
        latest &&
        Math.max(now - oldest.receivedAt, this.waitTime(now) - latest.duration) >= CONGESTED_MS
      ) {
        this.congested = true;
        const waiting = this.entries;
        this.entries = [];
        this.admit(waiting, now);
      }
    }
    if (!this.batch && !this.speaking) {
      // A complete batch can be ranked together even if individual requests finish out of order.
      let next = this.congested ? undefined : this.entries[0];
      for (const entry of this.entries) {
        if (entry.score !== undefined && (next?.score === undefined || entry.score > next.score)) {
          next = entry;
        }
      }
      if (next) {
        this.entries.splice(this.entries.indexOf(next), 1);
        this.activeUntil = now + next.duration;
        if (this.filtering) {
          this.expireRecent(now);
          this.recent.set(bodyKey(next.body), now);
        }
        void this.speak(next.speech).finally(() => {
          this.activeUntil = undefined;
          this.advance();
        });
      }
    }
    if (this.congested) {
      const waiting = this.entries.filter((entry) => entry.score === undefined);
      if (!this.batch && waiting.length > 0 && this.requests < MAX_REQUESTS) {
        for (const entry of waiting) entry.scheduled = true;
        this.batch = { waiting: waiting.reverse(), running: 0, failed: false };
      }
      if (this.batch) this.scoreBatch(this.batch);
      else if (waiting.length === 0 && this.waitTime(now) <= RECOVERED_MS) this.congested = false;
    }
    this.report(this.congested, this.error);
  }

  private expireRecent(now: number): void {
    for (const [key, time] of this.recent) {
      if (now - time >= MAX_AGE_MS) this.recent.delete(key);
    }
  }

  private scoreBatch(batch: Batch): void {
    while (this.requests < MAX_REQUESTS) {
      const entry = batch.waiting.shift();
      if (!entry) break;
      if (this.excluded(entry) || !this.entries.includes(entry)) continue;
      this.recent.set(bodyKey(entry.body), Date.now());
      batch.running++;
      this.requests++;
      void this.scoreEntry(batch, entry);
    }
    if (batch.running === 0 && batch.waiting.length === 0) {
      this.batch = undefined;
      if (!batch.failed) this.error = undefined;
      this.advance();
    }
  }

  private async scoreEntry(batch: Batch, entry: Entry): Promise<void> {
    let score: number | undefined;
    let error: unknown;
    try {
      score = await (entry.authorChannelId
        ? this.score(entry.body, entry.authorChannelId)
        : this.score(entry.body));
    } catch (reason) {
      error = reason;
    }
    this.requests--;
    batch.running--;
    if (this.batch === batch) {
      this.expire(Date.now());
      const index = this.entries.indexOf(entry);
      if (index >= 0 && !this.excluded(entry)) {
        if (score === undefined) this.entries.splice(index, 1);
        else entry.score = score;
        if (error !== undefined && !batch.failed) {
          batch.failed = true;
          this.error = error;
        }
      }
    }
    this.advance();
  }
}
