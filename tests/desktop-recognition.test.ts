import { afterEach, describe, expect, it, vi } from "vitest";
import { DesktopRecognition, type DesktopRecognitionSettings } from "../src/desktop-recognition.js";
import { Vad } from "../src/vad.js";
import { MockAudioContext, mockGetUserMedia } from "./setup.js";

const settings: DesktopRecognitionSettings = {
  provider: "grok",
  apiKey: "example-key",
  language: "ja-JP",
  deviceId: "selected-mic",
};

function createSession() {
  const callbacks = {
    onStateChange: vi.fn(),
    onLevel: vi.fn(),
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

  it("マイクを指定して連続認識し、停止後の認識結果を通知しない", async () => {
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

    await recognition.start(settings);

    expect(mockGetUserMedia).toHaveBeenCalledExactlyOnceWith({
      audio: {
        deviceId: { exact: "selected-mic" },
        echoCancellation: true,
        noiseSuppression: true,
      },
    });
    expect(recognition.state).toBe("listening");
    const processor = createProcessor.mock.results[0];
    if (processor?.type !== "return") throw new Error("音声入力が初期化されていません");
    const processFrame = (amplitude: number) => {
      const frame = new Float32Array(4096).fill(amplitude);
      processor.value.onaudioprocess?.({ inputBuffer: { getChannelData: () => frame } });
      vi.advanceTimersByTime(86);
    };
    const speak = async () => {
      for (let index = 0; index < 5; index++) processFrame(0.2);
      processFrame(0);
      await vi.advanceTimersByTimeAsync(3000);
    };

    await speak();
    expect(callbacks.onLevel.mock.calls.some(([level]) => Number(level) > 0.1)).toBe(true);
    expect(callbacks.onResult).toHaveBeenCalledExactlyOnceWith("こんにちは");
    expect(recognition.state).toBe("listening");

    await speak();
    expect(fetchClient).toHaveBeenCalledTimes(2);
    const pendingSignal = fetchClient.mock.calls[1]?.[1]?.signal;
    await recognition.stop();

    expect(pendingSignal?.aborted).toBe(true);
    expect(track.stop).toHaveBeenCalledOnce();
    expect(callbacks.onLevel).toHaveBeenLastCalledWith(0);
    expect(recognition.state).toBe("idle");

    respond(Response.json({ text: "停止後に返った文字" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(callbacks.onResult).toHaveBeenCalledExactlyOnceWith("こんにちは");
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
        const frame = new Float32Array(4096).fill(volume);
        processor.value.onaudioprocess?.({ inputBuffer: { getChannelData: () => frame } });
        vi.advanceTimersByTime(86);
      }
      await vi.advanceTimersByTimeAsync(3000);
    };

    await speak();
    await speak();
    expect(fetchClient).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fetchClient.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(callbacks.onError).toHaveBeenCalledExactlyOnceWith(
      new Error("音声認識サービスの応答がタイムアウトしました。"),
    );
    expect(callbacks.onResult).toHaveBeenCalledExactlyOnceWith("次の発話");
    expect(recognition.state).toBe("listening");
    await recognition.stop();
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
    grant();
    await vi.waitFor(() => expect(track.stop).toHaveBeenCalledOnce());
    expect(fetchClient).not.toHaveBeenCalled();
  });
});
