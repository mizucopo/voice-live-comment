import { afterEach, expect, it, vi } from "vitest";
import { DesktopRecognition } from "../src/desktop-recognition.js";
import { MockAudioContext, mockGetUserMedia } from "./setup.js";

type Events = { notify: (event: unknown) => void };
const mocks = vi.hoisted(() => ({
  invoke: vi.fn<(command: string, args?: Record<string, unknown>) => Promise<unknown>>(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
  Channel: class {
    constructor(readonly notify: (event: unknown) => void) {}
  },
}));

const settings = {
  provider: "apple",
  apiKey: "",
  language: "ja-JP",
  deviceId: "selected-mic",
} as const;

afterEach(() => vi.restoreAllMocks());

it("uses the selected microphone without a key and forwards only audible final results", async () => {
  const processor = new MockAudioContext().createScriptProcessor(4096, 1, 1);
  vi.spyOn(MockAudioContext.prototype, "createScriptProcessor").mockReturnValue(processor);
  const stopTrack = vi.fn();
  const track = { addEventListener: vi.fn(), stop: stopTrack };
  mockGetUserMedia.mockResolvedValue({ getTracks: () => [track], getAudioTracks: () => [track] });
  let channel: Events | undefined;
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === "apple_start") {
      channel = args?.events as Events;
      channel.notify({ type: "ready" });
      return 41;
    }
    return undefined;
  });
  const onResult = vi.fn();
  const onProgress = vi.fn();
  const onError = vi.fn();
  const cloud = vi.fn<typeof fetch>();
  const recognition = new DesktopRecognition(
    {
      onResult,
      onProgress,
      onError,
      onStateChange: vi.fn(),
      onLevel: vi.fn(),
      onMicrophoneState: vi.fn(),
    },
    cloud,
  );

  let threshold = 0.05;
  await recognition.start({ ...settings, readVolumeThreshold: () => threshold });
  expect(recognition.state).toBe("listening");
  expect(mockGetUserMedia).toHaveBeenCalledWith({
    audio: {
      deviceId: { exact: "selected-mic" },
      echoCancellation: { exact: false },
      noiseSuppression: { exact: false },
      autoGainControl: { exact: false },
    },
  });
  const emitFrame = (amplitude: number, length = 4096) => {
    processor.onaudioprocess?.({
      inputBuffer: {
        getChannelData: () =>
          Float32Array.from({ length }, (_, i) => amplitude * Math.sin((2 * Math.PI * i) / 64)),
      },
    });
  };
  emitFrame(0.001);
  expect(onProgress).not.toHaveBeenCalled();
  threshold = 0;
  channel?.notify({ type: "final", text: "小さい声", from: 0, to: 0.08 });
  expect(onResult).not.toHaveBeenCalled();
  expect(onProgress.mock.calls).toEqual([["received", false], ["filtered"]]);
  onProgress.mockClear();
  threshold = 0.05;
  emitFrame(0.4);
  emitFrame(0.4);
  emitFrame(0.4);
  channel?.notify({ type: "partial", text: "暫定結果", from: 0.08, to: 0.34 });
  channel?.notify({ type: "final", text: "確定結果", from: 0.08, to: 0.34 });
  expect(onResult.mock.calls).toEqual([["確定結果"]]);
  expect(onProgress.mock.calls).toEqual([["detected"], ["local"], ["received", false]]);

  threshold = 0.2;
  emitFrame(0.18);
  emitFrame(0.18);
  emitFrame(0.18);
  threshold = 0.05;
  channel?.notify({ type: "final", text: "変更前の小さい声", from: 0.35, to: 0.59 });
  expect(onResult).toHaveBeenCalledTimes(1);
  emitFrame(0.18);
  emitFrame(0.18);
  emitFrame(0.18);
  threshold = 0.2;
  channel?.notify({ type: "final", text: "低いしきい値での発話", from: 0.6, to: 0.84 });
  threshold = 0;
  emitFrame(0.001);
  threshold = 0.2;
  channel?.notify({ type: "final", text: "無効の間の発話", from: 0.86, to: 0.93 });
  expect(onResult.mock.calls).toEqual([["確定結果"], ["低いしきい値での発話"], ["無効の間の発話"]]);
  for (let block = 0; block < 45; block++) {
    emitFrame(0.001, 65536);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  channel?.notify({ type: "final", text: "遅れて届いた無効の間の発話", from: 0.88, to: 0.92 });
  expect(onResult).toHaveBeenLastCalledWith("遅れて届いた無効の間の発話");
  expect(mocks.invoke).toHaveBeenCalledWith("apple_feed", {
    revision: 41,
    samples: expect.any(Array),
  });
  expect(cloud).not.toHaveBeenCalled();

  const first = channel;
  const numberOfFeeds = mocks.invoke.mock.calls.filter(
    ([command]) => command === "apple_feed",
  ).length;
  await recognition.stop();
  expect(stopTrack).not.toHaveBeenCalled();
  expect(mocks.invoke).toHaveBeenCalledWith("apple_stop", { revision: 41 });
  emitFrame(0.4);
  expect(mocks.invoke.mock.calls.filter(([command]) => command === "apple_feed")).toHaveLength(
    numberOfFeeds,
  );
  await recognition.start(settings);
  expect(mockGetUserMedia).toHaveBeenCalledOnce();
  first?.notify({ type: "final", text: "停止後の結果", from: 0.08, to: 0.34 });
  expect(onProgress).toHaveBeenLastCalledWith("late");
  expect(onProgress).not.toHaveBeenCalledWith("sent");
  expect(onResult).toHaveBeenCalledTimes(4);
  expect(onError).not.toHaveBeenCalled();
  await recognition.close();
});

it("stops a native session even if the IPC response arrives after a stop request", async () => {
  let reply: ((id: number) => void) | undefined;
  mocks.invoke.mockImplementation(async (command) => {
    if (command === "apple_start")
      return new Promise<number>((resolve) => {
        reply = resolve;
      });
    return undefined;
  });
  const onError = vi.fn();
  const recognition = new DesktopRecognition({
    onResult: vi.fn(),
    onError,
    onStateChange: vi.fn(),
    onLevel: vi.fn(),
    onMicrophoneState: vi.fn(),
  });
  const opening = recognition.start(settings);
  await vi.waitFor(() => expect(reply).toBeDefined());
  const closing = recognition.stop();
  reply?.(7);
  await Promise.all([opening, closing]);
  expect(mocks.invoke).toHaveBeenCalledWith("apple_stop", { revision: 7 });
  expect(mockGetUserMedia).not.toHaveBeenCalled();
  expect(recognition.state).toBe("idle");
  expect(onError).not.toHaveBeenCalled();
});

it("sends an upsampled Web Audio frame as bounded ordered PCM chunks", async () => {
  const context = new MockAudioContext();
  context.sampleRate = 8000;
  const processor = context.createScriptProcessor(4096, 1, 1);
  vi.spyOn(context, "createScriptProcessor").mockReturnValue(processor);
  const audioContext = vi.spyOn(globalThis, "AudioContext").mockImplementation(function () {
    return context as unknown as AudioContext;
  });
  const track = { addEventListener: vi.fn(), stop: vi.fn() };
  mockGetUserMedia.mockResolvedValue({ getTracks: () => [track], getAudioTracks: () => [track] });
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === "apple_start") {
      const events = args?.events as Events | undefined;
      events?.notify({ type: "ready" });
      return 9;
    }
    return undefined;
  });
  const recognition = new DesktopRecognition({
    onResult: vi.fn(),
    onError: vi.fn(),
    onStateChange: vi.fn(),
    onLevel: vi.fn(),
    onMicrophoneState: vi.fn(),
  });
  await recognition.start(settings);
  processor.onaudioprocess?.({
    inputBuffer: { getChannelData: () => new Float32Array(4096).fill(0.4) },
  });
  await vi.waitFor(() => {
    const feeds = mocks.invoke.mock.calls.filter(([command]) => command === "apple_feed");
    expect(
      feeds.map(([, args]) => (Array.isArray(args?.samples) ? args.samples.length : 0)),
    ).toEqual([4096, 4096]);
  });
  await recognition.close();
  audioContext.mockRestore();
});

it("ローカルの無音を送信と数えず、確定結果の待機が終わった後も遅延結果を取り込む", async () => {
  vi.useFakeTimers();
  const processor = new MockAudioContext().createScriptProcessor(4096, 1, 1);
  vi.spyOn(MockAudioContext.prototype, "createScriptProcessor").mockReturnValue(processor);
  const track = { addEventListener: vi.fn(), stop: vi.fn() };
  mockGetUserMedia.mockResolvedValue({ getTracks: () => [track], getAudioTracks: () => [track] });
  let channel!: Events;
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === "apple_start") {
      channel = args?.events as Events;
      channel.notify({ type: "ready" });
      return 1;
    }
  });
  const onResult = vi.fn();
  const onProgress = vi.fn();
  const recognition = new DesktopRecognition({
    onProgress,
    onResult,
    onStateChange: vi.fn(),
    onError: vi.fn(),
    onLevel: vi.fn(),
    onMicrophoneState: vi.fn(),
  });
  const frame = (volume: number) =>
    processor.onaudioprocess?.({
      inputBuffer: {
        getChannelData: () =>
          Float32Array.from({ length: 4096 }, (_, i) => volume * Math.sin((2 * Math.PI * i) / 64)),
      },
    });
  try {
    await recognition.start({ ...settings, readVolumeThreshold: () => 0 });
    frame(0);
    frame(0);
    expect(onProgress).not.toHaveBeenCalled();
    frame(0.3);
    frame(0.3);
    await vi.advanceTimersByTimeAsync(3000);
    expect(onProgress.mock.calls).toEqual([["detected"], ["local"], ["timeout"]]);
    channel.notify({ type: "final", text: "遅延結果", from: 0.2, to: 0.3 });
    expect(onResult).toHaveBeenCalledExactlyOnceWith("遅延結果");
    frame(0.3);
    channel.notify({ type: "final", text: "", from: 0.31, to: 0.42 });
    await vi.advanceTimersByTimeAsync(3000);
    expect(onProgress).toHaveBeenLastCalledWith("empty", false);
    expect(onResult).toHaveBeenCalledOnce();
    frame(0.3);
    for (let i = 0; i < 6; i++) frame(0);
    frame(0.3);
    channel.notify({ type: "final", text: "直前の発話", from: 0.43, to: 0.51 });
    expect(onProgress).toHaveBeenLastCalledWith("received", true);
    await vi.advanceTimersByTimeAsync(3000);
    expect(onProgress).toHaveBeenLastCalledWith("timeout");
    expect(recognition.state).toBe("listening");
  } finally {
    await recognition.close();
    vi.useRealTimers();
  }
});
