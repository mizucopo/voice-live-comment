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

  it.each([
    {
      provider: "google" as const,
      response: (text: string) => ({ results: [{ alternatives: [{ transcript: text }] }] }),
    },
    { provider: "grok" as const, response: (text: string) => ({ text }) },
  ])("$provider で稼働中のしきい値を変更する", async ({ provider, response }) => {
    vi.useFakeTimers();
    const { recognition, callbacks, fetchClient, track } = createSession();
    const createProcessor = vi.spyOn(MockAudioContext.prototype, "createScriptProcessor");
    fetchClient.mockResolvedValueOnce(Response.json(response("こんにちは")));
    let respond: (response: Response) => void = () => undefined;
    fetchClient.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          respond = resolve;
        }),
    );

    let threshold = 0.2;
    await recognition.selectMicrophone(settings.deviceId);
    await recognition.start({ ...settings, provider, readVolumeThreshold: () => threshold });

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
    threshold = 0.05;
    await speak();
    expect(callbacks.onLevel.mock.calls.some(([levels]) => levels.recognition > 0.1)).toBe(true);
    expect(callbacks.onResult).toHaveBeenCalledExactlyOnceWith("こんにちは");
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

    respond(Response.json(response("停止後に返った文字")));
    await vi.advanceTimersByTimeAsync(0);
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
    await speak();
    expect(fetchClient).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fetchClient.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(callbacks.onError).toHaveBeenCalledExactlyOnceWith(
      new Error("音声認識サービスの応答がタイムアウトしました。"),
    );
    expect(callbacks.onResult).toHaveBeenCalledExactlyOnceWith("次の発話");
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
