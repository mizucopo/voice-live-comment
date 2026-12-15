import { Channel, invoke } from "@tauri-apps/api/core";
import { finishBeforeAbort, type OpenMicrophoneInput } from "./microphone-input.js";
import type { ReportProgress } from "./recognition-log.js";
import {
  calculateRms,
  DEFAULT_PCM_SAMPLE_RATE,
  DEFAULT_RECOGNITION_RESULT_WINDOW_MS,
  DEFAULT_RECOGNITION_TARGET_DURATION_MS,
  MIN_ACTIVE_RECOGNITION_VOLUME_THRESHOLD,
  RecognitionVolumeGate,
} from "./recognition-volume-gate.js";

export type AppleModelStatus =
  | { type: "unsupported"; reason: string }
  | { type: "downloadRequired" | "downloading" | "ready" | "failed" };

type AppleEvent =
  | { type: "ready" }
  | { type: "final"; text: string; from: number; to: number }
  | { type: "error"; message: string };

type AudioRange = { from: number; to: number };

type AppleRecognitionOptions = {
  openInput: OpenMicrophoneInput;
  readVolumeThreshold: () => number;
  signal: AbortSignal;
  onResult: (text: string) => void;
  onProgress?: ReportProgress | undefined;
  onError: (error: Error) => void;
};

const MAX_PCM_CHUNK_SAMPLES = 4096;
const MAX_QUEUED_FRAMES = 24;
const VOLUME_HISTORY_SECONDS = 60;

export function appleModelStatus(install = false): Promise<AppleModelStatus> {
  return invoke<AppleModelStatus>("apple_model", { install });
}

export async function openAppleRecognition({
  openInput,
  readVolumeThreshold,
  signal,
  onResult,
  onProgress,
  onError,
}: AppleRecognitionOptions): Promise<{ stop: () => Promise<void> }> {
  signal.throwIfAborted();
  let unsubscribe: (() => void) | undefined;
  const volumeGate = new RecognitionVolumeGate();
  let capturedSamples = 0;
  const audible: AudioRange[] = [];
  const bypassed: AudioRange[] = [];
  let waitingSince: number | undefined;
  let lastVoiceEnd = 0;
  let resultTimer: ReturnType<typeof setTimeout> | undefined;

  // SpeechAnalyzer receives a continuous stream, including silence. This deadline
  // affects only the indicator. A later final still goes through the volume gate.
  function trackSpeech(from: number, to: number): void {
    // A delayed final for an earlier utterance must not clear a newer one.
    if (
      waitingSince === undefined ||
      (from - lastVoiceEnd) * 1000 >= DEFAULT_RECOGNITION_TARGET_DURATION_MS
    ) {
      waitingSince = from;
      onProgress?.("detected");
      onProgress?.("local");
    }
    lastVoiceEnd = to;
    clearTimeout(resultTimer);
    resultTimer = setTimeout(() => {
      waitingSince = undefined;
      if (!signal.aborted) onProgress?.("timeout");
    }, DEFAULT_RECOGNITION_RESULT_WINDOW_MS);
  }

  let resolveReady!: () => void;
  let rejectReady!: (reason: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const cancelOpening = () => rejectReady(signal.reason);
  signal.addEventListener("abort", cancelOpening, { once: true });
  let started = false;
  const events = new Channel<AppleEvent>((event) => {
    if (signal.aborted) {
      if (event.type === "final") onProgress?.("late");
      return;
    }
    if (event.type === "ready") {
      started = true;
      resolveReady();
    } else if (event.type === "error") {
      const error = new Error(event.message);
      if (started) onError(error);
      else rejectReady(error);
    } else if (event.type === "final" && started) {
      if (waitingSince !== undefined && event.to > waitingSince) {
        clearTimeout(resultTimer);
        waitingSince = undefined;
      }
      onProgress?.(event.text.trim() ? "received" : "empty", waitingSince !== undefined);
      const overlaps = ({ from, to }: AudioRange) => from < event.to && to > event.from;
      if (!event.text.trim()) return;
      if (event.to > event.from && (audible.some(overlaps) || bypassed.some(overlaps))) {
        onResult(event.text);
      } else onProgress?.("filtered");
    }
  });

  let revision: number | undefined;
  const opening = invoke<number>("apple_start", { events }).then((id) => {
    revision = id;
  });
  const pending: number[][] = [];
  let draining = false;

  async function drain(): Promise<void> {
    if (draining || revision === undefined) return;
    draining = true;
    try {
      while (!signal.aborted && pending.length > 0) {
        const samples = pending.shift();
        await invoke("apple_feed", { revision, samples });
      }
    } catch (error) {
      if (!signal.aborted) onError(asError(error));
    } finally {
      draining = false;
    }
  }

  function processPcm(frame: Float32Array<ArrayBuffer>): void {
    if (signal.aborted || frame.length === 0) return;
    const chunks = Math.ceil(frame.length / MAX_PCM_CHUNK_SAMPLES);
    if (pending.length + chunks > MAX_QUEUED_FRAMES) {
      onError(new Error("Apple（ローカル）がマイク入力を処理できなくなりました。"));
      return;
    }

    // Result ranges share the contiguous PCM timeline that Swift submits to SpeechAnalyzer.
    const from = capturedSamples / DEFAULT_PCM_SAMPLE_RATE;
    capturedSamples += frame.length;
    const to = capturedSamples / DEFAULT_PCM_SAMPLE_RATE;
    volumeGate.setThreshold(readVolumeThreshold());
    const rms = calculateRms(frame);
    if (volumeGate.isDisabled) {
      // A delayed final must retain the bypass that applied when its audio arrived.
      const previous = bypassed.at(-1);
      if (previous?.to === from) previous.to = to;
      else bypassed.push({ from, to });
      if (rms >= MIN_ACTIVE_RECOGNITION_VOLUME_THRESHOLD) trackSpeech(from, to);
    } else if (volumeGate.processRms(rms, (to - from) * 1000, to * 1000)) {
      audible.push({ from, to });
      trackSpeech(from, to);
    }
    while (audible[0] && audible[0].to < to - VOLUME_HISTORY_SECONDS) audible.shift();

    for (let offset = 0; offset < frame.length; offset += MAX_PCM_CHUNK_SAMPLES) {
      const chunk = frame.subarray(offset, offset + MAX_PCM_CHUNK_SAMPLES);
      pending.push(
        Array.from(chunk, (sample) => Math.round(Math.max(-1, Math.min(1, sample)) * 32767)),
      );
    }
    void drain();
  }

  async function stop(): Promise<void> {
    clearTimeout(resultTimer);
    pending.length = 0;
    unsubscribe?.();
    if (revision !== undefined) await invoke("apple_stop", { revision });
  }

  try {
    await Promise.all([opening, ready]);
    signal.throwIfAborted();
    const input = await openInput(signal);
    signal.throwIfAborted();
    input.resetPreprocessing();
    unsubscribe = input.subscribe(processPcm);
    await finishBeforeAbort(input.resume(), signal);
    signal.throwIfAborted();
    return { stop };
  } catch (error) {
    await opening.catch(() => undefined);
    await stop().catch(() => undefined);
    throw asError(error);
  } finally {
    signal.removeEventListener("abort", cancelOpening);
  }
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
