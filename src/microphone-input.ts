/* eslint-disable @typescript-eslint/no-deprecated -- 音声処理には既存のScriptProcessorNodeを使用する。 */

import { AudioResampler } from "./audio-resampler.js";
import { RecognitionAudioFilter } from "./recognition-audio-filter.js";

export type OpenMicrophoneInput = (signal?: AbortSignal) => Promise<MicrophoneInput>;

type PcmListener = (frame: Float32Array<ArrayBuffer>, input: Float32Array) => void;

export async function finishBeforeAbort<T>(task: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return task;
  let cancel: () => void = () => undefined;
  const aborted = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
  });
  try {
    return await Promise.race([task, aborted]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

function stopTracks(stream: MediaStream | null): void {
  for (const track of stream?.getTracks() ?? []) track.stop();
}

export class MicrophoneInput {
  private readonly listeners = new Set<PcmListener>();
  private stream: MediaStream | null = null;
  private audioContext: AudioContext | null = null;
  private scriptProcessor: ScriptProcessorNode | null = null;
  private resampler: AudioResampler | null = null;
  private filter = new RecognitionAudioFilter();

  get mediaStream(): MediaStream | null {
    return this.stream;
  }

  async start(deviceId?: string, signal?: AbortSignal, onEnded?: () => void): Promise<void> {
    signal?.throwIfAborted();
    const mediaDevices = navigator.mediaDevices;
    if (!mediaDevices) throw new Error("この環境ではマイクにアクセスできません。");

    const audio = {
      ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
      echoCancellation: { exact: false },
      noiseSuppression: { exact: false },
      autoGainControl: { exact: false },
    };
    const stream = await mediaDevices.getUserMedia({ audio });
    this.stream = stream;

    try {
      signal?.throwIfAborted();
      if (onEnded) {
        for (const track of stream.getAudioTracks()) {
          track.addEventListener("ended", onEnded, { once: true });
        }
      }
      const context = new AudioContext();
      this.audioContext = context;
      this.resetPreprocessing();
      const processor = context.createScriptProcessor(4096, 1, 1);
      this.scriptProcessor = processor;
      processor.onaudioprocess = ({ inputBuffer }) => {
        const input = inputBuffer.getChannelData(0);
        if (this.resampler?.inputRate !== context.sampleRate) {
          this.resampler = new AudioResampler(context.sampleRate);
        }
        const frame = this.resampler.process(input);
        this.filter.process(frame);
        for (const listener of this.listeners) listener(frame, input);
      };

      context.createMediaStreamSource(stream).connect(processor);
      // ScriptProcessorはdestinationに接続しないと駆動しない。出力は無音にする。
      const silentGain = context.createGain();
      silentGain.gain.value = 0;
      processor.connect(silentGain);
      silentGain.connect(context.destination);
    } catch (error) {
      this.stop();
      throw error;
    }
  }

  resume(): Promise<void> {
    if (this.audioContext?.state === "suspended") return this.audioContext.resume();
    return Promise.resolve();
  }

  resetPreprocessing(): void {
    this.resampler = null;
    this.filter = new RecognitionAudioFilter();
  }

  subscribe(listener: PcmListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  stop(): void {
    const stream = this.stream;
    this.stream = null;
    stopTracks(stream);
    this.listeners.clear();
    this.resetPreprocessing();

    if (this.scriptProcessor) {
      this.scriptProcessor.onaudioprocess = null;
      this.scriptProcessor.disconnect();
      this.scriptProcessor = null;
    }
    const context = this.audioContext;
    this.audioContext = null;
    if (context && context.state !== "closed") {
      // WebKitではcloseの完了待ちが残ることがある。マイクは先に解放済み。
      void context.close().catch(() => undefined);
    }
  }
}
