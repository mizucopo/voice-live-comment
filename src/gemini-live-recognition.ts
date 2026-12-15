import { Channel, invoke } from "@tauri-apps/api/core";
import { AudioCapture } from "./audio-capture.js";
import { finishBeforeAbort, type OpenMicrophoneInput } from "./microphone-input.js";
import { DEFAULT_PCM_SAMPLE_RATE, calculateFrameDurationMs } from "./recognition-volume-gate.js";
import { Vad } from "./vad.js";
import type { ReportProgress } from "./recognition-log.js";

type LiveEvent =
  | { type: "final"; text: string; afterActivityEnd: boolean }
  | { type: "turnComplete"; afterActivityEnd: boolean }
  | { type: "goAway"; timeLeftMs: number | null }
  | { type: "closed"; message: string };

type LiveInput = { type: "activityStart" | "activityEnd" } | { type: "audio"; data: string };
type Delivery = "sent" | "notSent";

type Frame = Float32Array<ArrayBuffer>;

type Turn = {
  frames: Frame[];
  ended: boolean;
  retried: boolean;
};

type Connection = {
  id: string;
  rotateAt: number;
  expiresAt: number;
  expiry: ReturnType<typeof setTimeout> | undefined;
  transcript: string;
};

type ActiveTurn = {
  turn: Turn;
  audioAttempted: boolean;
  phase: "streaming" | "ending" | "awaitingFinal";
  unexpectedFinal: boolean;
  finalText?: string;
  finalTimeout?: ReturnType<typeof setTimeout>;
  timedOut?: boolean;
  noNewTextTimeout?: ReturnType<typeof setTimeout>;
};

const SESSION_LIMIT_MS = 10 * 60_000;
const ROTATE_BEFORE_LIMIT_MS = 60_000;
const MAX_TURN_MS = 30_000;
const FINAL_TIMEOUT_MS = 15_000;
const NO_NEW_TEXT_WAIT_MS = 3000;
const MAX_QUEUED_TURNS = 4;

type RecognitionOptions = {
  apiKey: string;
  language: string;
  signal: AbortSignal;
  openInput: OpenMicrophoneInput;
  readVolumeThreshold?: (() => number) | undefined;
  onResult: (text: string) => void;
  onProgress?: ReportProgress | undefined;
  onError: (error: Error) => void;
};

function appendedTranscript(previous: string, current: string): string {
  if (!current.startsWith(previous)) return "";
  const suffix = current.slice(previous.length);
  // A prefix ending in the middle of a word can also match an edit to that word.
  if (previous && !/[\p{P}\s]$/u.test(previous) && !/^\s/u.test(suffix)) return "";
  return /[\p{L}\p{N}\p{S}]/u.test(suffix) ? suffix.trim() : "";
}

class LiveSession {
  private readonly queue: Turn[] = [];
  private connection: Connection | undefined;
  private active: ActiveTurn | undefined;
  private work: Promise<void> | undefined;
  private closing = Promise.resolve();
  private stopped = false;

  constructor(private readonly options: RecognitionOptions) {}

  startTurn(frames: Frame[]): Turn | undefined {
    if (this.queue.length >= MAX_QUEUED_TURNS) {
      this.options.onProgress?.("skipped");
      this.options.onError(
        new Error("音声認識の処理が追いつかなかったため、今回の発話をスキップしました。"),
      );
      return;
    }
    const turn = { frames, ended: false, retried: false };
    this.queue.push(turn);
    this.schedule();
    return turn;
  }

  addFrames(turn: Turn | undefined, frames: Frame[]): void {
    if (!turn || !this.queue.includes(turn)) return;
    turn.frames.push(...frames);
    this.schedule();
  }

  endTurn(turn: Turn | undefined): void {
    if (!turn || !this.queue.includes(turn)) return;
    turn.ended = true;
    this.schedule();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.connection) this.disconnect(this.connection);
    this.active = undefined;
    this.queue.length = 0;
    await Promise.all([this.work, this.closing]);
  }

  private schedule(): void {
    if (this.stopped || this.options.signal.aborted || this.work) return;
    this.work = Promise.resolve()
      .then(() => this.pump())
      .finally(() => {
        this.work = undefined;
        const turn = this.queue[0];
        const active = this.active;
        if (!turn) return;
        if (
          !this.connection ||
          !active ||
          turn.frames.length ||
          active.finalText !== undefined ||
          (turn.ended && active.phase === "streaming")
        )
          this.schedule();
      });
  }

  private async pump(): Promise<void> {
    const turn = this.queue[0];
    if (!turn || this.stopped || this.options.signal.aborted) return;

    if (this.active && !this.connection) {
      const interrupted = this.active;
      if (interrupted.audioAttempted) {
        this.removeActive(interrupted);
        this.options.onProgress?.(interrupted.timedOut ? "timeout" : "failed");
        this.options.onError(
          new Error("Gemini Live の発話結果を確定できませんでした。次の発話から再接続します。"),
        );
      } else {
        this.active = undefined;
        this.retryUnsent(turn);
      }
      return;
    }

    if (!this.active) {
      const existing = this.connection;
      if (existing && performance.now() >= existing.rotateAt) this.disconnect(existing);
      await this.closing;
      if (this.stopped || this.options.signal.aborted) return;
      if (!this.connection && !(await this.connect())) {
        if (this.stopped || this.options.signal.aborted) return;
        this.retryUnsent(turn);
        return;
      }
    }

    const connection = this.connection;
    if (!connection || this.stopped || this.options.signal.aborted) return;
    try {
      if (!this.active) {
        this.active = {
          turn,
          audioAttempted: false,
          phase: "streaming",
          unexpectedFinal: false,
        };
        if ((await this.send(connection, { type: "activityStart" })) === "notSent") {
          this.disconnect(connection);
          return;
        }
      }
      const active = this.active;
      if (!active || this.connection !== connection) return;
      while (this.connection === connection && turn.frames.length > 0) {
        const frame = turn.frames[0];
        if (!frame) break;
        const pcm = AudioCapture.float32FramesToPcm16([frame]);
        const data = btoa(String.fromCharCode(...new Uint8Array(pcm)));
        const previousAudioAttempt = active.audioAttempted;
        active.audioAttempted = true;
        if ((await this.send(connection, { type: "audio", data })) === "notSent") {
          active.audioAttempted = previousAudioAttempt;
          this.disconnect(connection);
          return;
        }
        if (!previousAudioAttempt && !this.options.signal.aborted)
          this.options.onProgress?.("sent");
        turn.frames.shift();
      }
      if (this.connection !== connection || !turn.ended) return;
      if (active.phase === "streaming") {
        active.phase = "ending";
        if ((await this.send(connection, { type: "activityEnd" })) === "notSent") {
          this.disconnect(connection);
          return;
        }
        if (this.connection !== connection) return;
        active.phase = "awaitingFinal";
        active.finalTimeout = setTimeout(() => {
          active.timedOut = true;
          this.disconnect(connection);
        }, FINAL_TIMEOUT_MS);
      }
      if (active.finalText !== undefined) this.finishTurn(connection, active);
    } catch {
      this.disconnect(connection);
    }
  }

  private async connect(): Promise<boolean> {
    const now = performance.now();
    const connection: Connection = {
      id: crypto.randomUUID(),
      rotateAt: now + SESSION_LIMIT_MS - ROTATE_BEFORE_LIMIT_MS,
      expiresAt: now + SESSION_LIMIT_MS,
      expiry: undefined,
      transcript: "",
    };
    this.connection = connection;
    this.setExpiry(connection);
    const events = new Channel<LiveEvent>((event) => this.handleEvent(connection, event));
    try {
      await invoke("gemini_live_open", {
        sessionId: connection.id,
        apiKey: this.options.apiKey,
        language: this.options.language,
        events,
      });
      return this.connection === connection;
    } catch {
      this.disconnect(connection);
      return false;
    } finally {
      if (this.connection !== connection) await this.close(connection);
    }
  }

  private send(connection: Connection, input: LiveInput): Promise<Delivery> {
    this.options.signal.throwIfAborted();
    return invoke("gemini_live_send", { sessionId: connection.id, input });
  }

  private close(connection: Connection): Promise<void> {
    return invoke<void>("gemini_live_close", { sessionId: connection.id }).catch(() => undefined);
  }

  private retryUnsent(turn: Turn): void {
    if (turn.retried) {
      this.queue.shift();
      turn.frames.length = 0;
      this.options.onProgress?.("failed");
      this.options.onError(
        new Error("Gemini Live に接続できなかったため、今回の発話をスキップしました。"),
      );
    }
    turn.retried = true;
  }

  private disconnect(connection: Connection): void {
    if (this.connection !== connection) return;
    this.connection = undefined;
    clearTimeout(connection.expiry);
    this.closing = this.close(connection);
    clearTimeout(this.active?.finalTimeout);
    clearTimeout(this.active?.noNewTextTimeout);
    this.schedule();
  }

  private setExpiry(connection: Connection): void {
    clearTimeout(connection.expiry);
    connection.expiry = setTimeout(
      () => this.disconnect(connection),
      Math.max(0, connection.expiresAt - performance.now()),
    );
  }

  private handleEvent(connection: Connection, event: LiveEvent): void {
    if (this.options.signal.aborted) {
      if (event.type === "final") this.options.onProgress?.("late");
      return;
    }
    if (this.connection !== connection) {
      if (event.type === "final") this.options.onProgress?.("stale");
      return;
    }
    if (event.type === "closed") {
      this.disconnect(connection);
      return;
    }
    if (event.type === "goAway") {
      connection.rotateAt = performance.now();
      connection.expiresAt = Math.min(
        connection.expiresAt,
        connection.rotateAt + (event.timeLeftMs ?? 5000),
      );
      this.setExpiry(connection);
      if (!this.active) this.disconnect(connection);
      return;
    }

    const active = this.active;
    if (event.type === "turnComplete") {
      // Completion signals and the final transcript can arrive in either order.
      if (
        active &&
        active.phase !== "streaming" &&
        event.afterActivityEnd &&
        !active.noNewTextTimeout &&
        active.finalText === undefined
      ) {
        active.noNewTextTimeout = setTimeout(() => {
          active.finalText ??= "";
          this.schedule();
        }, NO_NEW_TEXT_WAIT_MS);
      }
      return;
    }

    // A repeat of the previous snapshot does not prove that this turn finished.
    if (event.text && event.text === connection.transcript) return;

    if (!active) {
      this.options.onProgress?.("stale");
      this.disconnect(connection);
    } else if (active.phase === "streaming" || !event.afterActivityEnd) {
      this.options.onProgress?.("early");
      active.unexpectedFinal = true;
    } else {
      clearTimeout(active.noNewTextTimeout);
      if (active.finalText !== undefined && active.finalText !== event.text)
        active.unexpectedFinal = true;
      active.finalText = event.text;
      this.schedule();
    }
  }

  private removeActive(active: ActiveTurn): void {
    clearTimeout(active.finalTimeout);
    clearTimeout(active.noNewTextTimeout);
    this.active = undefined;
    this.queue.shift();
    active.turn.frames.length = 0;
  }

  private finishTurn(connection: Connection, active: ActiveTurn): void {
    const text = active.finalText ?? "";
    const added = active.unexpectedFinal ? "" : appendedTranscript(connection.transcript, text);
    this.removeActive(active);
    this.options.onProgress?.(text ? "received" : "empty");
    if (!added) {
      if (text) this.options.onProgress?.("filtered");
      // Start with a fresh transcript after an edit, empty result, or ambiguous boundary.
      this.disconnect(connection);
      return;
    }
    connection.transcript = text;
    this.options.onResult(added);
  }
}

export async function openGeminiLiveRecognition(
  options: RecognitionOptions,
): Promise<{ stop: () => Promise<void> }> {
  const { openInput, signal, readVolumeThreshold } = options;
  const microphone = await openInput(signal);
  signal.throwIfAborted();
  microphone.resetPreprocessing();
  const vad = new Vad();
  const session = new LiveSession(options);
  const preRollSamples = (vad.RECOGNITION_TARGET_DURATION_MS * DEFAULT_PCM_SAMPLE_RATE) / 1000;
  let preRoll: Frame[] = [];
  let bufferedSamples = 0;
  let silentTail: Frame[] = [];
  let speaking = false;
  let turn: Turn | undefined;
  let durationMs = 0;

  vad.onSpeechStart(() => {
    options.onProgress?.("detected");
    speaking = true;
    durationMs = (bufferedSamples / DEFAULT_PCM_SAMPLE_RATE) * 1000;
    turn = session.startTurn(preRoll);
    preRoll = [];
    bufferedSamples = 0;
  });
  vad.onSpeechEnd(() => {
    speaking = false;
    session.endTurn(turn);
    turn = undefined;
    silentTail = [];
  });

  const unsubscribe = microphone.subscribe((frame) => {
    if (signal.aborted || !frame.length) return;
    const wasSpeaking = speaking;
    if (!wasSpeaking) {
      preRoll.push(frame);
      bufferedSamples += frame.length;
      while (preRoll.length > 1) {
        const first = preRoll[0];
        if (!first || bufferedSamples - first.length < preRollSamples) break;
        bufferedSamples -= first.length;
        preRoll.shift();
      }
    }
    const audible = vad.processFrame(frame, readVolumeThreshold?.());
    if (!wasSpeaking) return;
    durationMs += calculateFrameDurationMs(frame);
    if (!audible) {
      silentTail.push(frame);
      return;
    }
    if (durationMs >= MAX_TURN_MS) {
      session.endTurn(turn);
      turn = session.startTurn([frame]);
      durationMs = calculateFrameDurationMs(frame);
    } else {
      session.addFrames(turn, [...silentTail, frame]);
    }
    silentTail = [];
  });

  function stop(): Promise<void> {
    unsubscribe();
    vad.destroy();
    signal.removeEventListener("abort", abort);
    return session.stop();
  }

  const abort = () => void stop();
  signal.addEventListener("abort", abort, { once: true });
  try {
    await finishBeforeAbort(microphone.resume(), signal);
    signal.throwIfAborted();
  } catch (error) {
    await stop();
    throw error;
  }
  return { stop };
}
