export const DEFAULT_RECOGNITION_VOLUME_THRESHOLD = 0.05;
export const DISABLED_RECOGNITION_VOLUME_THRESHOLD = 0;
export const MIN_RECOGNITION_VOLUME_THRESHOLD = 0;
// With filtering off, speech tracking still needs a boundary for silence.
export const UNGATED_SPEECH_THRESHOLD = 0.01;
export const MAX_RECOGNITION_VOLUME_THRESHOLD = 0.2;
export const RECOGNITION_VOLUME_THRESHOLD_STEP = 0.001;
const THRESHOLD_DISPLAY_SCALE = 10;
export const DEFAULT_RECOGNITION_TARGET_DURATION_MS = 200;
export const DEFAULT_RECOGNITION_RESULT_WINDOW_MS = 3000;
export const DEFAULT_PCM_SAMPLE_RATE = 16000;

export function normalizeRecognitionVolumeThreshold(value: unknown): number {
  const numberValue = Number(value);
  if (!Number.isFinite(numberValue)) {
    return DEFAULT_RECOGNITION_VOLUME_THRESHOLD;
  }

  if (numberValue <= DISABLED_RECOGNITION_VOLUME_THRESHOLD) {
    return DISABLED_RECOGNITION_VOLUME_THRESHOLD;
  }

  const clamped = Math.min(
    MAX_RECOGNITION_VOLUME_THRESHOLD,
    Math.max(RECOGNITION_VOLUME_THRESHOLD_STEP, numberValue),
  );

  return Math.round((clamped + Number.EPSILON) * 1000) / 1000;
}

export function isRecognitionVolumeGateDisabled(value: unknown): boolean {
  return normalizeRecognitionVolumeThreshold(value) === DISABLED_RECOGNITION_VOLUME_THRESHOLD;
}

export function formatRecognitionVolumeThreshold(value: unknown): string {
  return (normalizeRecognitionVolumeThreshold(value) * THRESHOLD_DISPLAY_SCALE).toFixed(2);
}

export function thresholdFromDisplay(value: number): number {
  return normalizeRecognitionVolumeThreshold(value / THRESHOLD_DISPLAY_SCALE);
}

export function calculateRms(pcmData: ArrayLike<number> | null | undefined): number {
  if (!pcmData || pcmData.length === 0) return 0;

  let sum = 0;
  for (let index = 0; index < pcmData.length; index++) {
    const sample = pcmData[index] ?? Number.NaN;
    sum += sample * sample;
  }
  return Math.sqrt(sum / pcmData.length);
}

export function calculateFrameDurationMs(
  pcmData: ArrayLike<number> | null | undefined,
  sampleRate = DEFAULT_PCM_SAMPLE_RATE,
): number {
  if (!pcmData || pcmData.length === 0 || !Number.isFinite(sampleRate) || sampleRate <= 0) {
    return 0;
  }

  return (pcmData.length / sampleRate) * 1000;
}

type RecognitionVolumeGateOptions = {
  recognitionVolumeThreshold?: number;
  recognitionTargetDurationMs?: number;
  now?: () => number;
};

type ProcessFrameOptions = {
  sampleRate?: number;
  now?: number;
};

export class RecognitionVolumeGate {
  readonly targetDurationMs: number;
  private readonly now: () => number;
  private currentThreshold: number;
  private aboveThresholdMs: number;
  private lastTargetSpeechAtMs: number | null;

  constructor({
    recognitionVolumeThreshold = DEFAULT_RECOGNITION_VOLUME_THRESHOLD,
    recognitionTargetDurationMs = DEFAULT_RECOGNITION_TARGET_DURATION_MS,
    now = () => Date.now(),
  }: RecognitionVolumeGateOptions = {}) {
    this.currentThreshold = normalizeRecognitionVolumeThreshold(recognitionVolumeThreshold);
    this.targetDurationMs = recognitionTargetDurationMs;
    this.now = now;
    this.aboveThresholdMs = 0;
    this.lastTargetSpeechAtMs = null;
  }

  get threshold(): number {
    return this.currentThreshold;
  }

  get isDisabled(): boolean {
    return this.threshold === DISABLED_RECOGNITION_VOLUME_THRESHOLD;
  }

  setThreshold(value: number): void {
    const threshold = normalizeRecognitionVolumeThreshold(value);
    if (threshold === this.currentThreshold) return;
    this.currentThreshold = threshold;
    // A partial streak measured against the previous threshold cannot qualify future frames.
    this.aboveThresholdMs = 0;
  }

  processFrame(
    pcmData: ArrayLike<number>,
    { sampleRate = DEFAULT_PCM_SAMPLE_RATE, now = this.now() }: ProcessFrameOptions = {},
  ): boolean {
    return this.processRms(
      calculateRms(pcmData),
      calculateFrameDurationMs(pcmData, sampleRate),
      now,
    );
  }

  processRms(rms: number, durationMs: number, now = this.now()): boolean {
    if (this.isDisabled) {
      this.lastTargetSpeechAtMs = now;
      return true;
    }

    if (rms >= this.threshold) {
      this.aboveThresholdMs += Math.max(0, durationMs);
      if (this.aboveThresholdMs >= this.targetDurationMs) {
        this.lastTargetSpeechAtMs = now;
        return true;
      }
      return false;
    }

    this.aboveThresholdMs = 0;
    return false;
  }

  hasRecentTargetSpeech(
    windowMs = DEFAULT_RECOGNITION_RESULT_WINDOW_MS,
    now = this.now(),
  ): boolean {
    if (this.isDisabled) {
      return true;
    }

    return this.lastTargetSpeechAtMs !== null && now - this.lastTargetSpeechAtMs <= windowMs;
  }

  consumeRecentTargetSpeech(
    windowMs = DEFAULT_RECOGNITION_RESULT_WINDOW_MS,
    now = this.now(),
  ): boolean {
    if (this.isDisabled) {
      return true;
    }

    const hasRecentTargetSpeech = this.hasRecentTargetSpeech(windowMs, now);
    this.reset();
    return hasRecentTargetSpeech;
  }

  reset(): void {
    this.aboveThresholdMs = 0;
    this.lastTargetSpeechAtMs = null;
  }
}
