import { AudioCapture } from "./audio-capture.js";
import { Vad } from "./vad.js";
import {
  DEFAULT_RECOGNITION_TARGET_DURATION_MS,
  DEFAULT_RECOGNITION_VOLUME_THRESHOLD,
  calculateFrameDurationMs,
} from "./recognition-volume-gate.js";
import type { AudioCaptureOptions, RecordingFormat } from "./audio-capture.js";
import type { SttProvider } from "./stt/stt-provider.js";
import type { ReportProgress } from "./recognition-log.js";

const MAX_SEGMENT_DURATION_MS = 30_000;
const MAX_PENDING_SEGMENTS = 4;

export type AudioCapturePort = {
  onPcmData: (callback: (frame: Float32Array<ArrayBuffer>) => void) => void;
  startRecording: (options?: { preRollMs?: number }) => void;
  stopRecording: () => Blob;
  markPreRollBoundary?: () => void;
  start: (signal?: AbortSignal) => Promise<void>;
  stop: () => Promise<void>;
};

export type VadPort = {
  RECOGNITION_TARGET_DURATION_MS?: number;
  init: () => Promise<void>;
  onSpeechStart: (callback: () => void) => void;
  onSpeechEnd: (callback: () => void) => void;
  processFrame: (frame: Float32Array<ArrayBuffer>, threshold?: number) => void;
  destroy: () => void;
};

export type ExternalPipelineOptions = {
  AudioCaptureClass?: new (
    options: AudioCaptureOptions & { recordingFormat: RecordingFormat },
  ) => AudioCapturePort;
  VadClass?: new (options: { recognitionVolumeThreshold: number }) => VadPort;
  recognitionVolumeThreshold?: number;
  readVolumeThreshold?: () => number;
  signal?: AbortSignal;
  onProgress?: ReportProgress | undefined;
  openInput?: AudioCaptureOptions["openInput"];
};

export async function createExternalPipeline(
  provider: SttProvider,
  {
    AudioCaptureClass = AudioCapture,
    VadClass = Vad,
    recognitionVolumeThreshold = DEFAULT_RECOGNITION_VOLUME_THRESHOLD,
    readVolumeThreshold,
    signal,
    onProgress,
    openInput,
  }: ExternalPipelineOptions = {},
): Promise<{ stop: () => Promise<void> }> {
  const audioCapture = new AudioCaptureClass({
    recordingFormat: provider.recordingFormat,
    ...(openInput ? { openInput } : {}),
  });
  const vad = new VadClass({ recognitionVolumeThreshold });
  const recognitionTargetDurationMs =
    vad.RECOGNITION_TARGET_DURATION_MS ?? DEFAULT_RECOGNITION_TARGET_DURATION_MS;
  let isStopped = false;
  let segmentDurationMs: number | null = null;
  let pendingSegments = 0;
  let lastRequest = Promise.resolve();

  function submitRecording(): void {
    const blob = audioCapture.stopRecording();
    audioCapture.markPreRollBoundary?.();
    segmentDurationMs = null;
    if (blob.size === 0) {
      onProgress?.("noAudio");
      return;
    }
    if (pendingSegments >= MAX_PENDING_SEGMENTS) {
      onProgress?.("skipped");
      provider.emitError(
        new Error("音声認識の処理が追いつかなかったため、今回の発話をスキップしました。"),
      );
      return;
    }

    const request =
      pendingSegments === 0
        ? provider.sendAudio(blob)
        : lastRequest.then(() => (isStopped ? undefined : provider.sendAudio(blob)));
    pendingSegments++;
    lastRequest = request
      .catch((error: unknown) => {
        if (!isStopped)
          provider.emitError(error instanceof Error ? error : new Error(String(error)));
      })
      .finally(() => {
        pendingSegments--;
      });
  }

  try {
    await vad.init();
    signal?.throwIfAborted();

    audioCapture.onPcmData((frame) => {
      if (isStopped || signal?.aborted) return;
      if (segmentDurationMs !== null) {
        segmentDurationMs += calculateFrameDurationMs(frame);
        if (segmentDurationMs >= MAX_SEGMENT_DURATION_MS) {
          submitRecording();
          audioCapture.startRecording({ preRollMs: 0 });
          segmentDurationMs = 0;
        }
      }
      vad.processFrame(frame, readVolumeThreshold?.());
    });
    vad.onSpeechStart(() => {
      if (!isStopped && !signal?.aborted) {
        onProgress?.("detected");
        audioCapture.startRecording({ preRollMs: recognitionTargetDurationMs });
        segmentDurationMs = recognitionTargetDurationMs;
      }
    });
    vad.onSpeechEnd(() => {
      if (isStopped || signal?.aborted) return;

      submitRecording();
    });

    await audioCapture.start(signal);
    signal?.throwIfAborted();
  } catch (error) {
    isStopped = true;
    vad.destroy();
    try {
      await audioCapture.stop();
    } catch {
      // Cleanup remains best-effort.
    }
    throw error;
  }

  return {
    async stop() {
      isStopped = true;
      vad.destroy();
      try {
        await audioCapture.stop();
      } catch {
        // Cleanup remains best-effort.
      }
    },
  };
}
