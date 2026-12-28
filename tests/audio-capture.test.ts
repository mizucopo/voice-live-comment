import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { AudioCapture } from "../src/audio-capture.js";
import { MicrophoneInput } from "../src/microphone-input.js";
import { MockAudioContext, mockGetUserMedia } from "./setup.js";

// この単体テストでは、録音の形式とバッファ境界を一定のPCMで確認する。
vi.mock("../src/recognition-audio-filter.js", () => ({
  RecognitionAudioFilter: class {
    process(): void {}
  },
}));

describe("AudioCapture", () => {
  let capture: AudioCapture;
  let context: MockAudioContext;
  let processor: ReturnType<MockAudioContext["createScriptProcessor"]>;

  beforeEach(() => {
    vi.stubGlobal(
      "AudioContext",
      class extends MockAudioContext {
        override createScriptProcessor(
          ...args: Parameters<MockAudioContext["createScriptProcessor"]>
        ) {
          context = this;
          processor = super.createScriptProcessor(...args);
          return processor;
        }
      },
    );
    capture = new AudioCapture();
  });

  afterEach(async () => {
    await capture.stop();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  async function startPcmCapture(): Promise<void> {
    vi.useFakeTimers({ now: 0 });
    await capture.start();
    context.sampleRate = 16000;
  }

  function processPcmFrame(samples: Iterable<number>): void {
    processor.onaudioprocess?.({
      inputBuffer: { getChannelData: () => Float32Array.from(samples) },
    });
  }

  const pcmLeadingSilenceBytes = 16000 * 2;

  function expectLeadingPcmSilence(view: DataView): void {
    expect(view.getInt16(0, true)).toBe(0);
    expect(view.getInt16(pcmLeadingSilenceBytes - 2, true)).toBe(0);
  }

  it("start() で音声補正を無効にしてマイクを開く", async () => {
    await capture.start();
    expect(mockGetUserMedia).toHaveBeenCalledWith({
      audio: {
        echoCancellation: { exact: false },
        noiseSuppression: { exact: false },
        autoGainControl: { exact: false },
      },
    });
    expect(processor.onaudioprocess).toBeTypeOf("function");
  });

  it("録音結果を16kHzのPCM16 Blobで返す", async () => {
    await startPcmCapture();
    capture.startRecording();
    processPcmFrame([1, -1, 0.5]);
    const blob = capture.stopRecording();

    expect(blob.type).toBe("audio/l16;rate=16000");
    const view = new DataView(await blob.arrayBuffer());
    expectLeadingPcmSilence(view);
    expect(view.getInt16(pcmLeadingSilenceBytes, true)).toBe(32767);
    expect(view.getInt16(pcmLeadingSilenceBytes + 2, true)).toBe(-32768);
    expect(view.getInt16(pcmLeadingSilenceBytes + 4, true)).toBe(16383);
  });

  it.each([44100, 48000])(
    "%iHzの録音とVAD用PCMでフレーム間のサンプル数を保つ",
    async (inputRate) => {
      const frames: Float32Array[] = [];
      capture.onPcmData((frame) => frames.push(frame));
      await capture.start();
      context.sampleRate = inputRate;
      capture.startRecording();

      const input = Float32Array.from(
        { length: inputRate },
        (_, i) => 0.1 * Math.sin((2 * Math.PI * 1000 * i) / inputRate),
      );
      for (let offset = 0; offset < input.length; offset += 4096) {
        processPcmFrame(input.subarray(offset, offset + 4096));
      }

      expect(frames.reduce((count, frame) => count + frame.length, 0)).toBe(16000);
      expect(capture.stopRecording().size).toBe(pcmLeadingSilenceBytes + 32000);
      await capture.stop();
    },
  );

  it("即座に話し始めても発話冒頭の前に無音を含める", async () => {
    await startPcmCapture();
    capture.startRecording();
    processPcmFrame([0.7, 0.7, 0.7]);
    const blob = capture.stopRecording();

    const view = new DataView(await blob.arrayBuffer());
    expect(view.byteLength).toBe(pcmLeadingSilenceBytes + 6);
    expectLeadingPcmSilence(view);
    expect(view.getInt16(pcmLeadingSilenceBytes, true)).toBeGreaterThan(0);
  });

  it("長時間経過後も発話冒頭を録音に含める", async () => {
    await startPcmCapture();
    vi.setSystemTime(60 * 60 * 1000);
    processPcmFrame([0.7]);
    capture.startRecording();
    processPcmFrame([0.8]);

    const view = new DataView(await capture.stopRecording().arrayBuffer());
    expectLeadingPcmSilence(view);
    expect(view.byteLength).toBe(pcmLeadingSilenceBytes + 4);
    expect(view.getInt16(pcmLeadingSilenceBytes, true)).toBeGreaterThan(0);
    expect(view.getInt16(pcmLeadingSilenceBytes + 2, true)).toBeGreaterThan(0);
  });

  it.each([
    { options: {}, expected: [32767, 16383] },
    { options: { preRollMs: 5000 }, expected: [32767, 16383] },
    { options: { preRollMs: 200 }, expected: [16383] },
    { options: { preRollMs: 0 }, expected: [] },
  ])("発話前音声を指定した長さで最大3000msまで含める ($options)", async ({ options, expected }) => {
    await startPcmCapture();
    vi.setSystemTime(1000);
    processPcmFrame([-1]);
    vi.setSystemTime(1001);
    processPcmFrame([1]);
    vi.setSystemTime(3900);
    processPcmFrame([0.5]);

    vi.setSystemTime(4000);
    capture.startRecording(options);
    const buffer = await capture.stopRecording().arrayBuffer();
    expect(new Int16Array(buffer, pcmLeadingSilenceBytes)).toEqual(Int16Array.from(expected));
  });

  it("発話前音声の下限をまたぐフレームを含める", async () => {
    await startPcmCapture();
    vi.setSystemTime(1001);
    // 999msから1001msまでの2ms分を入力する。
    processPcmFrame(new Float32Array(32).fill(1));
    vi.setSystemTime(4000);
    capture.startRecording();

    const buffer = await capture.stopRecording().arrayBuffer();
    expect(new Int16Array(buffer, pcmLeadingSilenceBytes)).toEqual(new Int16Array(32).fill(32767));
  });

  it("markPreRollBoundary 以前の音声を次の発話前音声に含めない", async () => {
    await startPcmCapture();
    capture.startRecording();
    vi.setSystemTime(1000);
    processPcmFrame([-1]);
    capture.stopRecording();
    capture.markPreRollBoundary();
    vi.setSystemTime(1500);
    processPcmFrame([1]);
    capture.startRecording();
    processPcmFrame([0.5]);

    const buffer = await capture.stopRecording().arrayBuffer();
    expect(new Int16Array(buffer, pcmLeadingSilenceBytes)).toEqual(new Int16Array([32767, 16383]));
  });

  it.each([false, true])(
    "停止時と起動失敗時に自身が開いたマイクを解放する (失敗=$0)",
    async (fail) => {
      const stop = vi.fn();
      mockGetUserMedia.mockResolvedValueOnce({ getTracks: () => [{ stop }] });
      if (fail) {
        vi.spyOn(MicrophoneInput.prototype, "resume").mockRejectedValueOnce(new Error("resume"));
        await expect(capture.start()).rejects.toThrow("resume");
      } else {
        await capture.start();
        await capture.stop();
      }

      expect(stop).toHaveBeenCalledOnce();
      expect(processor.onaudioprocess).toBeNull();
      expect(processor.disconnect).toHaveBeenCalledOnce();
      expect(context.state).toBe("closed");
    },
  );

  it("起動失敗時に共有マイクの購読だけを解除する", async () => {
    const input = new MicrophoneInput();
    await input.start();
    try {
      vi.spyOn(input, "resume").mockRejectedValueOnce(new Error("resume"));
      capture = new AudioCapture({ openInput: async () => input });
      const onPcmData = vi.fn();
      capture.onPcmData(onPcmData);

      await expect(capture.start()).rejects.toThrow("resume");
      expect(context.state).toBe("running");
      expect(processor.onaudioprocess).toBeTypeOf("function");
      processPcmFrame([1, 1, 1]);
      expect(onPcmData).not.toHaveBeenCalled();
    } finally {
      input.stop();
    }
  });

  it("停止して再開した録音に前回の音声変換状態を混ぜない", async () => {
    const frames: Float32Array[] = [];
    capture.onPcmData((frame) => frames.push(frame));
    await capture.start();
    processPcmFrame(new Float32Array(4096).fill(0.5));
    await capture.stop();

    frames.length = 0;
    await capture.start();
    capture.startRecording();
    processPcmFrame(new Float32Array(600));

    expect(frames).toEqual([new Float32Array(200)]);
    const view = new DataView(await capture.stopRecording().arrayBuffer());
    expect(view.byteLength).toBe(pcmLeadingSilenceBytes + 400);
    expect(new Uint8Array(view.buffer).every((byte) => byte === 0)).toBe(true);
    await capture.stop();
  });

  it("16kHzへのリサンプリングが正しく動作する", () => {
    const inputLength = 4800; // 100ms at 48kHz
    const input = new Float32Array(inputLength);
    for (let i = 0; i < inputLength; i++) input[i] = Math.sin(i);

    const output = AudioCapture.resampleTo16k(input, 48000);
    expect(output.length).toBe(1600); // 100ms at 16kHz
  });

  it("16kHz変換で高周波成分が音声帯域に混入しない", () => {
    const input = Float32Array.from(
      { length: 4800 },
      (_, i) => 0.1 * Math.sin((2 * Math.PI * 12000 * i) / 48000),
    );

    const output = AudioCapture.resampleTo16k(input, 48000).subarray(160);
    const rms = Math.sqrt(output.reduce((sum, sample) => sum + sample * sample, 0) / output.length);

    expect(rms).toBeLessThan(0.001);
  });

  it("onPcmData コールバックが登録できる", () => {
    const cb = vi.fn();
    capture.onPcmData(cb);
    return startPcmCapture().then(() => {
      processPcmFrame([1, -1, 0.5]);
      expect(cb).toHaveBeenCalledExactlyOnceWith(new Float32Array([1, -1, 0.5]));
    });
  });
});
