import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReadoutCandidate } from "../src/chat-readout.js";
import { ReadoutQueue } from "../src/readout-queue.js";

function candidate(body: string, speech = body, age = 0): ReadoutCandidate {
  return { body, speech, receivedAt: Date.now() - age };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const longSpeech = "あ".repeat(70);

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("混雑時の読み上げキュー", () => {
  it("通常量と機能 OFF のときは到着順に読み上げ、採点しない", async () => {
    const speak = vi.fn(async (_text: string) => {});
    const score = vi.fn(async () => 2);
    const queue = new ReadoutQueue(speak, score, vi.fn());
    queue.reset(true);
    queue.enqueue([candidate("長いコメント", longSpeech)]);
    await vi.advanceTimersByTimeAsync(0);
    queue.enqueue([candidate("一つ目"), candidate("二つ目")]);
    await vi.advanceTimersByTimeAsync(0);
    expect(speak.mock.calls).toEqual([[longSpeech], ["一つ目"], ["二つ目"]]);
    queue.reset(false);
    queue.enqueue([candidate("長いコメント", longSpeech), candidate("次")]);
    await vi.advanceTimersByTimeAsync(0);
    expect(speak.mock.calls.slice(3)).toEqual([[longSpeech], ["次"]]);
    expect(score).not.toHaveBeenCalled();
  });

  it("混雑時は発話を続け、低得点・重複・期限切れを除いて得点順に読む", async () => {
    const current = deferred<void>();
    const scores = new Map<string, number>([
      ["最優先", 2],
      ["前", 1.5],
      ["後", 1.5],
    ]);
    const speak = vi.fn((text: string) =>
      text === longSpeech ? current.promise : Promise.resolve(),
    );
    const score = vi.fn(async (body: string) => scores.get(body));
    const status = vi.fn();
    const queue = new ReadoutQueue(speak, score, status);
    queue.reset(true);
    queue.enqueue([candidate("話しているコメント", longSpeech)]);
    queue.enqueue([
      candidate("古い", "古い", 20_000),
      candidate("前", "視聴者。前"),
      candidate("後"),
      candidate("最優先"),
      candidate(" 最優先 "),
      candidate("低得点"),
    ]);
    await vi.advanceTimersByTimeAsync(0);
    expect(speak.mock.calls).toEqual([[longSpeech]]);
    expect(status).toHaveBeenCalledWith(true, undefined);
    expect(score.mock.calls.flat().sort()).toEqual(["低得点", "前", "後", "最優先"].sort());

    current.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(speak.mock.calls).toEqual([[longSpeech], ["最優先"], ["視聴者。前"], ["後"]]);
    expect(status).toHaveBeenLastCalledWith(false, undefined);
    queue.enqueue([candidate("回復後の新着"), candidate("次の新着")]);
    await vi.advanceTimersByTimeAsync(0);
    expect(speak.mock.calls.slice(-2)).toEqual([["回復後の新着"], ["次の新着"]]);
    expect(score).toHaveBeenCalledTimes(4);
  });

  it("現在のバッチが揃うまで待ち、失敗した候補を通常読み上げに戻さない", async () => {
    const high = deferred<number>();
    const failed = deferred<number>();
    const speak = vi.fn(async (_text: string) => {});
    const score = vi.fn((body: string) => {
      if (body === "高得点") return high.promise;
      if (body === "障害") return failed.promise;
      return Promise.resolve(1);
    });
    const status = vi.fn();
    const queue = new ReadoutQueue(speak, score, status);
    queue.reset(true);
    queue.enqueue([candidate("中得点", longSpeech), candidate("障害"), candidate("高得点")]);
    failed.reject("timeout");
    await vi.advanceTimersByTimeAsync(0);
    expect(speak).not.toHaveBeenCalled();
    expect(status).toHaveBeenCalledWith(true, "timeout");
    high.resolve(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(speak.mock.calls).toEqual([["高得点"], [longSpeech]]);
    expect(status).toHaveBeenLastCalledWith(false, "timeout");
  });

  it("採点待ちの上限を守り、配信切り替え後は期限切れや旧応答を読まない", async () => {
    const requests: ReturnType<typeof deferred<number>>[] = [];
    const score = vi.fn((_body: string) => {
      const request = deferred<number>();
      requests.push(request);
      return request.promise;
    });
    const speak = vi.fn(async (_text: string) => {});
    const queue = new ReadoutQueue(speak, score, vi.fn());
    queue.reset(true);
    queue.enqueue(Array.from({ length: 12 }, (_, index) => candidate(`旧${index}`, longSpeech)));
    expect(score.mock.calls).toEqual([["旧11"], ["旧10"]]);
    queue.reset();
    queue.enqueue([candidate("新1", longSpeech), candidate("新2")]);
    expect(score).toHaveBeenCalledTimes(2);
    requests[0]?.resolve(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(score.mock.calls.slice(2)).toEqual([["新2"]]);
    requests[1]?.resolve(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(score.mock.calls.slice(2)).toEqual([["新2"], ["新1"]]);
    await vi.advanceTimersByTimeAsync(20_000);
    requests[2]?.resolve(2);
    requests[3]?.resolve(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(speak).not.toHaveBeenCalled();
  });

  it("一度に押し寄せた場合、直近の候補 8 件だけを採点する", async () => {
    const score = vi.fn(async (_body: string) => undefined);
    const queue = new ReadoutQueue(vi.fn(), score, vi.fn());
    queue.reset(true);
    queue.enqueue(Array.from({ length: 12 }, (_, index) => candidate(String(index), longSpeech)));
    await vi.advanceTimersByTimeAsync(0);
    expect(score.mock.calls.flat()).toEqual(["11", "10", "9", "8", "7", "6", "5", "4"]);
  });

  it("採点より速く新しいコメントが来ても、処理中の候補から読み上げられる", async () => {
    const score = vi.fn(async (body: string) => {
      await new Promise((resolve) => setTimeout(resolve, 500));
      return body === "7" ? 2 : undefined;
    });
    const speak = vi.fn(async (_text: string) => {});
    const queue = new ReadoutQueue(speak, score, vi.fn());
    queue.reset(true);
    queue.enqueue(Array.from({ length: 8 }, (_, index) => candidate(String(index), longSpeech)));
    for (let i = 0; i < 4; i++) {
      queue.enqueue(Array.from({ length: 10 }, (_, index) => candidate(`新${i}-${index}`)));
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(speak).toHaveBeenCalledExactlyOnceWith(longSpeech);
    expect(score).toHaveBeenCalledWith("7");
  });

  it("設定を保存しても、通常時の待ちは到着順に読み上げる", async () => {
    const current = deferred<void>();
    const speak = vi.fn((text: string) =>
      text === "発話中" ? current.promise : Promise.resolve(),
    );
    const score = vi.fn(async () => 2);
    const queue = new ReadoutQueue(speak, score, vi.fn());
    queue.reset(true);
    queue.enqueue([candidate("発話中"), candidate("設定前の新着")]);
    queue.configure(true);
    queue.enqueue([candidate("設定後の新着")]);
    current.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(speak.mock.calls).toEqual([["発話中"], ["設定前の新着"], ["設定後の新着"]]);
    expect(score).not.toHaveBeenCalled();
  });

  it("発話が見込みより長引いた場合は、次のコメントの実際の待ち時間で混雑を判定する", async () => {
    const current = deferred<void>();
    const score = vi.fn(async (_body: string) => undefined);
    const speak = vi.fn((_text: string) => current.promise);
    const queue = new ReadoutQueue(speak, score, vi.fn());
    queue.reset(true);
    queue.enqueue([candidate("発話中"), candidate("待っている新着")]);
    await vi.advanceTimersByTimeAsync(7_999);
    queue.enqueue([]);
    expect(score).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    queue.enqueue([]);
    expect(score).toHaveBeenCalledExactlyOnceWith("待っている新着");
    current.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(speak).toHaveBeenCalledExactlyOnceWith("発話中");
  });

  it("採点中・送信待ち・新着のBAN対象を取り除き、解除しても遅延結果を読まない", async () => {
    const channel = "UC_DEMO00000000000000001";
    const inFlight = deferred<number>();
    const other = deferred<number>();
    const speak = vi.fn(async (_text: string) => {});
    const score = vi.fn((body: string, _channel?: string) =>
      body === "送信済み" ? inFlight.promise : other.promise,
    );
    let banned = false;
    const queue = new ReadoutQueue(
      speak,
      score,
      vi.fn(),
      (entry) => banned && entry.authorChannelId === channel,
    );
    const target = (body: string, speech = body) => ({
      ...candidate(body, speech),
      authorChannelId: channel,
    });
    queue.reset(true);
    queue.enqueue([target("送信待ち", longSpeech), candidate("対象外"), target("送信済み")]);
    expect(score.mock.calls).toEqual([["送信済み", channel], ["対象外"]]);

    banned = true;
    queue.enqueue([target("BAN中の新着")]);
    banned = false;
    other.resolve(1);
    inFlight.resolve(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(score).toHaveBeenCalledTimes(2);
    expect(speak).toHaveBeenCalledExactlyOnceWith("対象外");
  });
});
