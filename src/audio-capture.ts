import { AudioResampler } from "./audio-resampler.js";
import {
  finishBeforeAbort,
  MicrophoneInput,
  type OpenMicrophoneInput,
} from "./microphone-input.js";

const PRE_ROLL_MS = 3000;
const PCM_SAMPLE_RATE = 16000;
// Grokに送るraw PCMが最初の発話サンプルから始まらないようにする。
const PCM_LEADING_SILENCE_MS = 1000;
const PCM_LEADING_SILENCE_SAMPLES = Math.round((PCM_SAMPLE_RATE * PCM_LEADING_SILENCE_MS) / 1000);

export type AudioCaptureOptions = {
  deviceId?: string;
  openInput?: OpenMicrophoneInput;
};

type PcmChunk = {
  data: Float32Array<ArrayBuffer>;
  capturedFromMs: number;
  capturedToMs: number;
};

// マイクの16kHzモノラル音声をFloat32でVADに渡し、録音区間はPCM16で返す。
export class AudioCapture {
  private readonly openInput: OpenMicrophoneInput;
  private readonly ownedInput?: MicrophoneInput;
  private unsubscribe: (() => void) | undefined;
  private readonly pcmCallbacks: ((frame: Float32Array<ArrayBuffer>) => void)[];
  private isRecording = false;
  private recordingPcmChunks: Float32Array<ArrayBuffer>[] = [];
  private allPcmChunks: PcmChunk[] = [];
  private preRollBoundaryMs = 0;
  private recordingPreRollStartMs = 0;
  private lastPcmCapturedToMs = 0;

  constructor({ deviceId, openInput }: AudioCaptureOptions = {}) {
    if (openInput) {
      this.openInput = openInput;
    } else {
      const input = new MicrophoneInput();
      this.ownedInput = input;
      this.openInput = async (signal) => {
        await finishBeforeAbort(input.start(deviceId, signal), signal);
        return input;
      };
    }
    this.pcmCallbacks = [];
  }

  onPcmData(callback: (frame: Float32Array<ArrayBuffer>) => void): void {
    this.pcmCallbacks.push(callback);
  }

  async start(signal?: AbortSignal): Promise<void> {
    try {
      const input = await this.openInput(signal);
      signal?.throwIfAborted();
      this.resetChunkState(Date.now());
      input.resetPreprocessing();
      this.unsubscribe = input.subscribe((frame) => {
        if (signal?.aborted) return;
        this.handlePcmData(frame);
        for (const callback of this.pcmCallbacks) callback(frame);
      });
      await finishBeforeAbort(input.resume(), signal);
    } catch (error) {
      await this.stop().catch(() => undefined);
      throw error;
    }
  }

  startRecording({ preRollMs = PRE_ROLL_MS }: { preRollMs?: number } = {}): void {
    const startedAtMs = Date.now();
    const boundedPreRollMs = Math.max(0, Math.min(PRE_ROLL_MS, preRollMs));
    this.recordingPreRollStartMs = Math.max(startedAtMs - boundedPreRollMs, this.preRollBoundaryMs);
    const prePcmChunks = this.allPcmChunks
      .filter(
        (chunk) => this.chunkOverlapsRecordingStart(chunk) && chunk.capturedFromMs <= startedAtMs,
      )
      .map(({ data }) => data);
    this.recordingPcmChunks = [new Float32Array(PCM_LEADING_SILENCE_SAMPLES), ...prePcmChunks];
    this.isRecording = true;
  }

  markPreRollBoundary(): void {
    const boundaryMs = Date.now();
    this.preRollBoundaryMs = boundaryMs;
    this.allPcmChunks = this.allPcmChunks.filter(({ capturedToMs }) => capturedToMs > boundaryMs);
  }

  stopRecording(): Blob {
    this.isRecording = false;
    const blob = AudioCapture.float32FramesToPcm16Blob(this.recordingPcmChunks);
    this.recordingPcmChunks = [];
    return blob;
  }

  private resetChunkState(startedAtMs = 0): void {
    this.isRecording = false;
    this.recordingPcmChunks = [];
    this.allPcmChunks = [];
    this.preRollBoundaryMs = 0;
    this.recordingPreRollStartMs = 0;
    this.lastPcmCapturedToMs = startedAtMs;
  }

  private handlePcmData(frame: Float32Array): void {
    const data = new Float32Array(frame);
    const durationMs = (data.length / PCM_SAMPLE_RATE) * 1000;
    const capturedToMs = Math.max(this.lastPcmCapturedToMs + durationMs, Date.now());
    const capturedFromMs = capturedToMs - durationMs;
    const chunk = { data, capturedFromMs, capturedToMs };

    this.lastPcmCapturedToMs = capturedToMs;
    this.allPcmChunks.push(chunk);
    this.trimBufferedPcmChunks();

    if (this.isRecording && this.chunkOverlapsRecordingStart(chunk)) {
      this.recordingPcmChunks.push(data);
    }
  }

  private chunkOverlapsRecordingStart(chunk: PcmChunk): boolean {
    return chunk.capturedToMs > this.recordingPreRollStartMs;
  }

  private trimBufferedPcmChunks(): void {
    const lowerBoundMs = Math.max(this.preRollBoundaryMs, this.lastPcmCapturedToMs - PRE_ROLL_MS);
    this.allPcmChunks = this.allPcmChunks.filter(({ capturedToMs }) => capturedToMs > lowerBoundMs);
  }

  stop(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.resetChunkState();
    this.ownedInput?.stop();
    return Promise.resolve();
  }

  static resampleTo16k(data: Float32Array, inputRate: number): Float32Array<ArrayBuffer> {
    return new AudioResampler(inputRate).process(data);
  }

  static float32FramesToPcm16Blob(frames: readonly Float32Array[]): Blob {
    return new Blob([AudioCapture.float32FramesToPcm16(frames)], { type: "audio/l16;rate=16000" });
  }

  static float32FramesToPcm16(frames: readonly Float32Array[]): ArrayBuffer {
    const totalLength = frames.reduce((sum, frame) => sum + frame.length, 0);
    const buffer = new ArrayBuffer(totalLength * 2);
    const view = new DataView(buffer);
    let offset = 0;

    for (const frame of frames) {
      for (const sample of frame) {
        const clamped = Math.max(-1, Math.min(1, sample));
        const value = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
        view.setInt16(offset, value, true);
        offset += 2;
      }
    }

    return buffer;
  }
}
