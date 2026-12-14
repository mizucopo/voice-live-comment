import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DesktopRecognition,
  type DesktopRecognitionSettings,
  type MicrophoneLevels,
} from "../src/desktop-recognition.js";
import { Vad } from "../src/vad.js";
import { MockAudioContext, mockGetUserMedia } from "./setup.js";

const settings: DesktopRecognitionSettings = {
  provider: "grok",
  apiKey: "example-key",
  language: "ja-JP",
  deviceId: "selected-mic",
};

function voiceFrame(amplitude: number): Float32Array<ArrayBuffer> {
  return Float32Array.from(
    { length: 4096 },
    (_, index) => amplitude * Math.sin((2 * Math.PI * index) / 64),
  );
}

function createSession() {
  const callbacks = {
    onStateChange: vi.fn(),
    onProgress: vi.fn(),
    onLevel: vi.fn<(levels: MicrophoneLevels) => void>(),
    onMicrophoneState: vi.fn(),
    onResult: vi.fn(),
    onError: vi.fn(),
  };
  const fetchClient = vi.fn<typeof fetch>();
  const track = Object.assign(new EventTarget(), { stop: vi.fn() });
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] };
  mockGetUserMedia.mockResolvedValue(stream);
  return {
    recognition: new DesktopRecognition(callbacks, fetchClient),
    callbacks,
    fetchClient,
    track,
    stream,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("DesktopRecognition", () => {
  it("初期化中に停止した場合はマイクを開かない", async () => {
    const { recognition } = createSession();
    let finishInitialization: () => void = () => undefined;
    const vadReady = new Promise<void>((resolve) => {
      finishInitialization = resolve;
    });
    const initialize = vi.spyOn(Vad.prototype, "init").mockReturnValue(vadReady);
    const starting = recognition.start(settings);
    await vi.waitFor(() => expect(initialize).toHaveBeenCalledOnce());
    const stopping = recognition.stop();
    finishInitialization();
    await Promise.all([starting, stopping]);
    expect(mockGetUserMedia).not.toHaveBeenCalled();
    expect(recognition.state).toBe("idle");
  });

  it("Grok で稼働中のしきい値を変更する", async () => {
    vi.useFakeTimers();
    const { recognition, callbacks, fetchClient, track } = createSession();
    const createProcessor = vi.spyOn(MockAudioContext.prototype, "createScriptProcessor");
    fetchClient.mockResolvedValueOnce(Response.json({ text: "こんにちは" }));
    let respond: (response: Response) => void = () => undefined;
    fetchClient.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          respond = resolve;
        }),
    );

    let threshold = 0.2;
    await recognition.selectMicrophone(settings.deviceId);
    await recognition.start({ ...settings, readVolumeThreshold: () => threshold });

    expect(mockGetUserMedia).toHaveBeenCalledExactlyOnceWith({
      audio: {
        deviceId: { exact: "selected-mic" },
        echoCancellation: { exact: false },
        noiseSuppression: { exact: false },
        autoGainControl: { exact: false },
      },
    });
    expect(recognition.state).toBe("listening");
    const processor = createProcessor.mock.results[0];
    if (processor?.type !== "return") throw new Error("音声入力が初期化されていません");
    const processFrame = (amplitude: number) => {
      const frame = voiceFrame(amplitude);
      processor.value.onaudioprocess?.({ inputBuffer: { getChannelData: () => frame } });
      vi.advanceTimersByTime(86);
    };
    const speak = async () => {
      for (let index = 0; index < 5; index++) processFrame(0.2);
      for (let index = 0; index < 3; index++) processFrame(0);
      await vi.advanceTimersByTimeAsync(3000);
    };

    await speak();
    expect(fetchClient).not.toHaveBeenCalled();
    expect(callbacks.onProgress).not.toHaveBeenCalled();
    threshold = 0.05;
    await speak();
    expect(callbacks.onLevel.mock.calls.some(([levels]) => levels.recognition > 0.1)).toBe(true);
    expect(callbacks.onResult).toHaveBeenCalledExactlyOnceWith("こんにちは");
    expect(callbacks.onProgress.mock.calls).toEqual([
      ["detected"],
      ["sending"],
      ["sent"],
      ["received"],
    ]);
    expect(recognition.state).toBe("listening");

    threshold = 0.2;
    await speak();
    expect(fetchClient).toHaveBeenCalledTimes(1);
    threshold = 0;
    await speak();
    expect(fetchClient).toHaveBeenCalledTimes(2);
    expect(mockGetUserMedia).toHaveBeenCalledOnce();
    const pendingSignal = fetchClient.mock.calls[1]?.[1]?.signal;
    await recognition.stop();

    expect(pendingSignal?.aborted).toBe(true);
    expect(track.stop).not.toHaveBeenCalled();
    expect(recognition.state).toBe("idle");

    respond(Response.json({ text: "停止後に返った文字" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(callbacks.onProgress).toHaveBeenLastCalledWith("late");
    expect(callbacks.onResult).toHaveBeenCalledExactlyOnceWith("こんにちは");
    const cachedLevels = callbacks.onLevel.mock.calls.length;
    await speak();
    expect(
      callbacks.onLevel.mock.calls.slice(cachedLevels).some(([levels]) => levels.recognition > 0.1),
    ).toBe(true);
    expect(fetchClient).toHaveBeenCalledTimes(2);
    await recognition.close();
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it("応答本体の受信が止まっても次の発話を認識する", async () => {
    vi.useFakeTimers();
    const { recognition, callbacks, fetchClient } = createSession();
    const createProcessor = vi.spyOn(MockAudioContext.prototype, "createScriptProcessor");
    fetchClient
      .mockResolvedValueOnce(new Response(new ReadableStream()))
      .mockResolvedValueOnce(Response.json({ text: "次の発話" }));

    await recognition.start(settings);
    const processor = createProcessor.mock.results[0];
    if (processor?.type !== "return") throw new Error("音声入力が初期化されていません");
    const speak = async () => {
      for (const volume of [0.2, 0.2, 0.2, 0.2, 0.2, 0]) {
        const frame = voiceFrame(volume);
        processor.value.onaudioprocess?.({ inputBuffer: { getChannelData: () => frame } });
        vi.advanceTimersByTime(86);
      }
      await vi.advanceTimersByTimeAsync(3000);
    };

    await speak();
    expect(callbacks.onProgress.mock.calls).toEqual([["detected"], ["sending"], ["sent"]]);
    await speak();
    expect(fetchClient).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fetchClient.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(callbacks.onError).toHaveBeenCalledExactlyOnceWith(
      new Error("音声認識サービスの応答がタイムアウトしました。"),
    );
    expect(callbacks.onResult).toHaveBeenCalledExactlyOnceWith("次の発話");
    expect(callbacks.onProgress.mock.calls.slice(-4)).toEqual([
      ["timeout"],
      ["sending"],
      ["sent"],
      ["received"],
    ]);
    callbacks.onProgress.mockClear();
    fetchClient.mockRejectedValueOnce(new Error("準備失敗 example-key"));
    await speak();
    expect(callbacks.onProgress.mock.calls).toEqual([["detected"], ["sending"], ["failed"]]);
    callbacks.onProgress.mockClear();
    fetchClient.mockResolvedValueOnce(Response.json({ text: "" }));
    await speak();
    expect(callbacks.onProgress.mock.calls).toEqual([
      ["detected"],
      ["sending"],
      ["sent"],
      ["empty"],
    ]);
    expect(recognition.state).toBe("listening");
    await recognition.close();
  });

  it("キーなしの音量確認で、同じ入力から処理前と認識用のRMSを測る", async () => {
    const { recognition, callbacks, fetchClient } = createSession();
    const createProcessor = vi.spyOn(MockAudioContext.prototype, "createScriptProcessor");
    await recognition.selectMicrophone(settings.deviceId);
    await recognition.start({ ...settings, apiKey: "" });

    const processor = createProcessor.mock.results[0];
    if (processor?.type !== "return") throw new Error("音声入力が初期化されていません");
    const highFrequency = Float32Array.from(
      { length: 4096 },
      (_, i) => 0.02 * Math.sin((2 * Math.PI * 12000 * i) / 48000),
    );
    const emit = (samples: Float32Array) =>
      processor.value.onaudioprocess?.({ inputBuffer: { getChannelData: () => samples } });

    emit(highFrequency);
    emit(highFrequency);
    const levels = callbacks.onLevel.mock.lastCall?.[0];
    expect(levels?.microphone).toBeGreaterThan(0.01);
    expect(levels?.recognition).toBeLessThan(0.001);
    emit(voiceFrame(0.02));
    expect(callbacks.onLevel.mock.lastCall?.[0].recognition).toBeGreaterThan(0.01);
    expect(recognition.state).toBe("idle");
    expect(mockGetUserMedia).toHaveBeenCalledOnce();
    expect(fetchClient).not.toHaveBeenCalled();
    await recognition.close();
  });

  it("一覧の取得許可をやり直せて、切断を無音と区別しマイクを重複して開かない", async () => {
    const { recognition, callbacks, track, stream, fetchClient } = createSession();
    const devices = [
      { kind: "audioinput", deviceId: "default", label: "Default" },
      { kind: "audioinput", deviceId: "selected-mic", label: "External" },
      { kind: "audioinput", deviceId: "other-mic", label: "Built-in" },
      { kind: "audiooutput", deviceId: "speaker", label: "Speaker" },
    ];
    const enumerate = vi.fn().mockResolvedValue(devices);
    const restore = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: mockGetUserMedia, enumerateDevices: enumerate },
    });
    try {
      enumerate.mockResolvedValueOnce([]);
      mockGetUserMedia.mockRejectedValueOnce(new DOMException("", "NotAllowedError"));
      await expect(recognition.refreshMicrophones("selected-mic")).resolves.toEqual({
        microphones: [],
        deviceId: "",
      });
      expect(callbacks.onMicrophoneState).toHaveBeenLastCalledWith("permission-denied");

      await expect(recognition.refreshMicrophones("selected-mic")).resolves.toEqual({
        microphones: [
          { id: "selected-mic", label: "External" },
          { id: "other-mic", label: "Built-in" },
        ],
        deviceId: "selected-mic",
      });
      expect(callbacks.onMicrophoneState).toHaveBeenLastCalledWith("active");
      expect(mockGetUserMedia).toHaveBeenCalledTimes(2);
      enumerate.mockRejectedValueOnce(new DOMException("", "NotReadableError"));
      await expect(recognition.refreshMicrophones("selected-mic")).rejects.toMatchObject({
        name: "NotReadableError",
      });
      expect(callbacks.onMicrophoneState).toHaveBeenLastCalledWith("active");

      const newTrack = Object.assign(new EventTarget(), { stop: vi.fn() });
      mockGetUserMedia.mockImplementationOnce(async () => {
        expect(track.stop).toHaveBeenCalledOnce();
        return { ...stream, getAudioTracks: () => [newTrack], getTracks: () => [newTrack] };
      });
      await recognition.selectMicrophone("other-mic");
      expect(mockGetUserMedia).toHaveBeenLastCalledWith({
        audio: expect.objectContaining({ deviceId: { exact: "other-mic" } }),
      });
      newTrack.dispatchEvent(new Event("ended"));
      expect(callbacks.onMicrophoneState).toHaveBeenLastCalledWith("unavailable");
      expect(newTrack.stop).toHaveBeenCalledOnce();
      expect(callbacks.onLevel).toHaveBeenLastCalledWith({ microphone: 0, recognition: 0 });

      mockGetUserMedia.mockRejectedValueOnce(new DOMException("", "NotReadableError"));
      const busy = await recognition.refreshMicrophones("selected-mic");
      expect(busy).toEqual({
        microphones: [
          { id: "selected-mic", label: "External" },
          { id: "other-mic", label: "Built-in" },
        ],
        deviceId: "selected-mic",
      });
      expect(callbacks.onMicrophoneState).toHaveBeenLastCalledWith("unavailable");

      const missing = await recognition.refreshMicrophones("saved-but-missing");
      expect(missing.deviceId).toBe("");
      expect(callbacks.onMicrophoneState).toHaveBeenLastCalledWith("active");
      expect(recognition.state).toBe("idle");
      expect(fetchClient).not.toHaveBeenCalled();
      await recognition.close();
    } finally {
      if (restore) Object.defineProperty(navigator, "mediaDevices", restore);
    }
  });

  it("前のAudioContextの終了が遅れても、ストリームを止めて新しいマイクを開く", async () => {
    const { recognition, callbacks, track, stream } = createSession();
    const closeContext = vi.spyOn(MockAudioContext.prototype, "close");
    closeContext.mockImplementationOnce(() => new Promise(() => undefined));
    const next = Object.assign(new EventTarget(), { stop: vi.fn() });

    await recognition.selectMicrophone("selected-mic");
    mockGetUserMedia.mockImplementationOnce(async () => {
      expect(track.stop).toHaveBeenCalledOnce();
      return { ...stream, getAudioTracks: () => [next], getTracks: () => [next] };
    });
    await recognition.selectMicrophone("second-mic");

    expect(closeContext).toHaveBeenCalledOnce();
    expect(callbacks.onMicrophoneState).toHaveBeenLastCalledWith("active");
    expect(mockGetUserMedia).toHaveBeenLastCalledWith({
      audio: expect.objectContaining({ deviceId: { exact: "second-mic" } }),
    });
    await recognition.close();
    expect(next.stop).toHaveBeenCalledOnce();
  });

  it("起動時の一覧取得が済んでから認識を準備し、そのマイクを共有する", async () => {
    const { recognition, stream, track } = createSession();
    let grant: () => void = () => undefined;
    mockGetUserMedia.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          grant = () => resolve(stream);
        }),
    );
    const initialize = vi.spyOn(Vad.prototype, "init");
    const refreshing = recognition.refreshMicrophones("");
    const starting = recognition.start({ ...settings, deviceId: "" });
    await vi.waitFor(() => expect(mockGetUserMedia).toHaveBeenCalledOnce());
    expect(initialize).not.toHaveBeenCalled();
    grant();
    await Promise.all([refreshing, starting]);
    expect(recognition.state).toBe("listening");
    expect(mockGetUserMedia).toHaveBeenCalledOnce();
    track.dispatchEvent(new Event("ended"));
    await vi.waitFor(() => expect(recognition.state).toBe("idle"));
    await recognition.close();
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it("マイクの使用許可待ち中でも停止でき、後から利用可能になった入力は解放する", async () => {
    const { recognition, callbacks, fetchClient, track, stream } = createSession();
    let grant: () => void = () => undefined;
    mockGetUserMedia.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          grant = () => {
            resolve(stream);
          };
        }),
    );

    const starting = recognition.start(settings);
    await vi.waitFor(() => {
      expect(mockGetUserMedia).toHaveBeenCalledOnce();
    });
    const stopping = recognition.stop();
    expect(recognition.state).toBe("stopping");

    await Promise.all([starting, stopping]);

    expect(recognition.state).toBe("idle");
    expect(callbacks.onStateChange).not.toHaveBeenCalledWith("listening");
    await recognition.close();
    grant();
    await vi.waitFor(() => expect(track.stop).toHaveBeenCalledOnce());
    expect(fetchClient).not.toHaveBeenCalled();
  });
});

type LiveEvent =
  | { type: "final"; text: string; afterActivityEnd: boolean }
  | { type: "turnComplete"; afterActivityEnd: boolean }
  | { type: "closed" }
  | { type: "goAway"; timeLeftMs: number };

const liveInvoke = vi.hoisted(() =>
  vi.fn<(command: string, args: Record<string, unknown>) => Promise<"notSent" | void>>(),
);
vi.mock("@tauri-apps/api/core", () => ({
  invoke: liveInvoke,
  Channel: class {
    constructor(readonly onmessage: (event: LiveEvent) => void) {}
  },
}));

async function startLive(readVolumeThreshold?: () => number) {
  vi.useFakeTimers();
  const sessions: { id: string; emit: (event: LiveEvent) => void }[] = [];
  const sent: { id: string; type: string; bytes: number }[] = [];
  const closed: string[] = [];
  let beforeSend = (_type: string) => undefined as "notSent" | void;
  liveInvoke.mockImplementation(async (command, args) => {
    const id = String(args.sessionId);
    switch (command) {
      case "gemini_live_open": {
        const channel = args.events as { onmessage: (event: LiveEvent) => void };
        sessions.push({ id, emit: channel.onmessage });
        break;
      }
      case "gemini_live_send": {
        const { type, data } = args.input as { type: string; data?: string };
        if (beforeSend(type) === "notSent") return "notSent";
        sent.push({ id, type, bytes: data ? atob(data).length : 0 });
        break;
      }
      case "gemini_live_close":
        closed.push(id);
        break;
      default:
        throw new Error(`Unexpected native command ${command}`);
    }
  });
  const { recognition, callbacks, fetchClient } = createSession();
  const createProcessor = vi.spyOn(MockAudioContext.prototype, "createScriptProcessor");
  await recognition.start({
    ...settings,
    provider: "gemini-live",
    ...(readVolumeThreshold ? { readVolumeThreshold } : {}),
  });
  const processor = createProcessor.mock.results[0];
  if (processor?.type !== "return") throw new Error("音声入力が初期化されていません");
  const audioProcessor = processor.value;
  async function play(volume: number, frames: number): Promise<void> {
    const frame = voiceFrame(volume);
    for (let index = 0; index < frames; index++) {
      audioProcessor.onaudioprocess?.({ inputBuffer: { getChannelData: () => frame } });
      await vi.advanceTimersByTimeAsync(86);
    }
  }
  async function end(): Promise<void> {
    await play(0, 1);
    await vi.advanceTimersByTimeAsync(2914);
  }
  async function final(
    text: string,
    index = sessions.length - 1,
    afterActivityEnd = true,
  ): Promise<void> {
    const session = sessions[index];
    if (!session) throw new Error("Gemini Live のテスト接続がありません");
    session.emit({ type: "final", text, afterActivityEnd });
    await vi.advanceTimersByTimeAsync(0);
  }
  const types = () => sent.map(({ type }) => type);
  const rawBytes = () => sent.reduce((total, { bytes }) => total + bytes, 0);
  return {
    recognition,
    callbacks,
    fetchClient,
    sessions,
    sent,
    closed,
    play,
    end,
    final,
    types,
    rawBytes,
    interruptSend: (intercept: (type: string) => "notSent" | void) => {
      beforeSend = intercept;
    },
  };
}

describe("Gemini Transcribe Live 1", () => {
  it("しきい値と3秒の無音待ちを維持し、発話中だけPCMを送って確定した追記を渡す", async () => {
    let threshold = 0.2;
    const live = await startLive(() => threshold);
    await live.play(0, 40);
    await live.play(0.2, 6);
    await live.end();
    expect(live.sessions).toHaveLength(0);
    expect(live.callbacks.onProgress).not.toHaveBeenCalled();

    threshold = 0.05;
    await live.play(0.2, 5);
    expect(live.types()[0]).toBe("activityStart");
    expect(live.types()).toContain("audio");
    expect(live.callbacks.onProgress.mock.calls).toEqual([["detected"], ["sent"]]);
    const voicedBytes = live.rawBytes();
    await live.play(0, 20);
    expect(live.rawBytes()).toBe(voicedBytes);
    expect(live.types()).not.toContain("activityEnd");
    expect(live.callbacks.onResult).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1280);
    expect(live.types().at(-1)).toBe("activityEnd");
    expect(live.rawBytes()).toBe(voicedBytes);

    await live.final("ヤグラに乗ります。");
    await live.final("ヤグラに乗ります。");
    expect(live.callbacks.onProgress.mock.calls).toEqual([["detected"], ["sent"], ["received"]]);
    await live.play(0, 40);
    expect(live.rawBytes()).toBe(voicedBytes);

    await live.play(0.2, 5);
    await live.end();
    await live.final("ヤグラに乗ります。");
    await vi.advanceTimersByTimeAsync(4000);
    await live.final("ヤグラに乗ります。ボトルガイザーを使います。");
    expect(live.sessions).toHaveLength(1);
    expect(live.callbacks.onResult.mock.calls).toEqual([
      ["ヤグラに乗ります。"],
      ["ボトルガイザーを使います。"],
    ]);
    expect(live.fetchClient).not.toHaveBeenCalled();
    await live.recognition.close();
  });

  it("前文の修正、途中の確定、空の結果を投稿候補にせず次の接続に持ち越さない", async () => {
    const live = await startLive();
    const say = async () => {
      await live.play(0.2, 5);
      await live.end();
    };
    await say();
    await live.final("右の坂に行きます。");
    await say();
    await live.final("左の坂に行きます。ナメロウ金属です。");
    await live.play(0.2, 5);
    await live.final("区間終了前の文。", 1, false);
    expect(live.callbacks.onProgress).toHaveBeenLastCalledWith("early");
    await live.end();
    await live.final("区間終了前の文。続き。");
    await say();
    await live.final("");
    await say();
    await live.final("次は左に行きます。");

    expect(live.callbacks.onResult.mock.calls).toEqual([
      ["右の坂に行きます。"],
      ["次は左に行きます。"],
    ]);
    expect(live.sessions).toHaveLength(4);
    await live.recognition.close();
  });

  it("完了通知が文字起こしより先に届く場合と、追記がない場合を処理する", async () => {
    const live = await startLive();
    const say = async () => {
      await live.play(0.2, 5);
      await live.end();
    };
    await say();
    live.sessions[0]?.emit({ type: "turnComplete", afterActivityEnd: true });
    await vi.advanceTimersByTimeAsync(700);
    await live.final("ボトルガイザーを使います。");
    expect(live.callbacks.onResult).toHaveBeenCalledOnce();

    await say();
    await live.final("ボトルガイザーを使います。");
    live.sessions[0]?.emit({ type: "turnComplete", afterActivityEnd: true });
    await vi.advanceTimersByTimeAsync(3000);
    expect(live.closed).toEqual([live.sessions[0]?.id]);
    expect(live.callbacks.onProgress).toHaveBeenLastCalledWith("empty");
    expect(live.callbacks.onResult).toHaveBeenCalledOnce();

    await say();
    await live.final("次はヤグラに乗ります。");
    expect(live.callbacks.onResult.mock.calls).toEqual([
      ["ボトルガイザーを使います。"],
      ["次はヤグラに乗ります。"],
    ]);
    expect(live.callbacks.onError).not.toHaveBeenCalled();
    await live.recognition.close();
  });

  it("接続上限前に発話を挟んで張り直し、10分をまたいでも発話を重複送信しない", async () => {
    const live = await startLive();
    const say = async () => {
      await live.play(0.2, 5);
      await live.end();
    };
    await say();
    await live.final("前の発話。");
    const first = live.sessions[0]?.id;
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    await say();
    const second = live.sessions[1]?.id;
    await live.final("前の接続からの遅延応答。", 0);
    expect(live.callbacks.onProgress).toHaveBeenLastCalledWith("stale");
    await live.final("張り直し後の発話。");
    await vi.advanceTimersByTimeAsync(60_000);
    await say();
    await live.final("張り直し後の発話。10分を過ぎました。");

    const ends = live.sent.filter(({ type }) => type === "activityEnd");
    expect(ends.map(({ id }) => id)).toEqual([first, second, second]);
    expect(live.closed).toEqual([first]);
    expect(live.callbacks.onResult.mock.calls).toEqual([
      ["前の発話。"],
      ["張り直し後の発話。"],
      ["10分を過ぎました。"],
    ]);
    await live.recognition.close();
  });

  it("通信断では送信済みの発話を再送せず、待機中の次の発話だけを新しい接続に送る", async () => {
    const live = await startLive();
    await live.play(0.2, 5);
    await live.end();
    await live.play(0.3, 5);
    await live.end();
    expect(live.types().filter((type) => type === "activityStart")).toHaveLength(1);

    live.sessions[0]?.emit({ type: "closed" });
    await vi.advanceTimersByTimeAsync(0);
    await live.final("結果不明だった発話。", 0);
    await live.final("再開後の発話。");
    expect(live.sent.filter(({ type }) => type === "activityStart").map(({ id }) => id)).toEqual(
      live.sessions.map(({ id }) => id),
    );
    expect(live.callbacks.onError).toHaveBeenCalledOnce();
    expect(live.callbacks.onResult).toHaveBeenCalledExactlyOnceWith("再開後の発話。");

    await live.play(0.2, 5);
    await live.end();
    await live.recognition.stop();
    await live.final("認識停止後の遅延応答。");
    expect(live.callbacks.onResult).toHaveBeenCalledOnce();
    await live.recognition.close();
  });

  it("PCMを送る前に切断した場合は同じ発話を新しい接続で処理する", async () => {
    const live = await startLive();
    live.interruptSend((type) => {
      if (type !== "activityStart") return;
      live.interruptSend(() => undefined);
      throw new Error("socket closed");
    });
    await live.play(0.2, 5);
    await live.end();
    await live.final("送信前の接続切れから復帰しました。");
    expect(live.sessions).toHaveLength(2);
    expect(live.sent.every(({ id }) => id === live.sessions[1]?.id)).toBe(true);
    expect(live.callbacks.onResult).toHaveBeenCalledExactlyOnceWith(
      "送信前の接続切れから復帰しました。",
    );
    expect(live.callbacks.onError).not.toHaveBeenCalled();
    await live.recognition.close();
  });

  it("接続・開始のみでは送信と数えず、PCM送信後の応答待ちだけをタイムアウトにする", async () => {
    const live = await startLive();
    live.interruptSend(() => "notSent");
    await live.play(0.2, 6);
    await live.end();
    expect(live.callbacks.onProgress.mock.calls).toEqual([["detected"], ["failed"]]);
    live.interruptSend(() => undefined);
    await live.play(0.2, 6);
    await live.end();
    expect(live.callbacks.onProgress).toHaveBeenLastCalledWith("sent");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(live.callbacks.onProgress).toHaveBeenLastCalledWith("timeout");
    await live.recognition.stop();
    await live.final("遅れた確定結果");
    expect(live.callbacks.onProgress).toHaveBeenLastCalledWith("late");
    expect(live.callbacks.onResult).not.toHaveBeenCalled();
    await live.recognition.close();
  });

  it("開始通知の直後に最初のPCMが未送信と判明した場合はそのフレームから再送する", async () => {
    const live = await startLive();
    live.interruptSend((type) => {
      if (type !== "audio") return;
      live.interruptSend(() => undefined);
      live.sessions[0]?.emit({ type: "closed" });
      return "notSent";
    });
    await live.play(0.2, 5);
    await live.end();
    await live.final("最初のフレームも復帰しました。");
    const firstSend = liveInvoke.mock.calls.find(
      ([command, args]) =>
        command === "gemini_live_send" && (args.input as { type: string }).type === "audio",
    )?.[1].input;
    const secondSession = live.sessions[1]?.id;
    expect(firstSend).toBeDefined();
    expect(liveInvoke.mock.calls).toContainEqual([
      "gemini_live_send",
      { sessionId: secondSession, input: firstSend },
    ]);
    expect(
      live.sent.filter(({ id }) => id === live.sessions[0]?.id).map(({ type }) => type),
    ).toEqual(["activityStart"]);
    expect(live.callbacks.onResult).toHaveBeenCalledExactlyOnceWith(
      "最初のフレームも復帰しました。",
    );
    expect(live.callbacks.onError).not.toHaveBeenCalled();
    await live.recognition.close();
  });

  it("GoAwayを受けても送信中の発話を確定まで待ち、次の発話から新しい接続を使う", async () => {
    const live = await startLive();
    await live.play(0.2, 5);
    live.sessions[0]?.emit({ type: "goAway", timeLeftMs: 7000 });
    await live.end();
    await live.final("張り直し前の確定。");
    await live.play(0.2, 5);
    await live.end();
    await live.final("張り直し後の確定。");

    expect(live.closed).toEqual([live.sessions[0]?.id]);
    expect(live.callbacks.onResult.mock.calls).toEqual([
      ["張り直し前の確定。"],
      ["張り直し後の確定。"],
    ]);
    expect(live.callbacks.onError).not.toHaveBeenCalled();
    await live.recognition.close();
  });
});
