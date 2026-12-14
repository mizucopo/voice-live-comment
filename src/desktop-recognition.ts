import { openAppleRecognition } from "./apple-recognition.js";
import { createExternalPipeline } from "./external-pipeline.js";
import { openGeminiLiveRecognition } from "./gemini-live-recognition.js";
import { MicrophoneMonitor, isPermissionDenied } from "./microphone-monitor.js";
import type { OpenMicrophoneInput } from "./microphone-input.js";
import type { MicrophoneLevels, MicrophoneState } from "./microphone-monitor.js";
import { DEFAULT_RECOGNITION_VOLUME_THRESHOLD } from "./recognition-volume-gate.js";
import { GrokSttProvider } from "./stt/grok-stt-provider.js";
import type { ReportProgress } from "./recognition-log.js";

export type { MicrophoneLevels, MicrophoneState } from "./microphone-monitor.js";

export type RecognitionState = "idle" | "starting" | "listening" | "stopping";

export type DesktopRecognitionSettings = {
  provider: "gemini-live" | "grok" | "apple";
  apiKey: string;
  language: string;
  deviceId: string;
  boostPhrases?: string[];
  readVolumeThreshold?: () => number;
};

type RecognitionCallbacks = {
  onStateChange: (state: RecognitionState) => void;
  onLevel: (levels: MicrophoneLevels) => void;
  onMicrophoneState: (state: MicrophoneState) => void;
  onResult: (text: string) => void;
  onProgress?: ReportProgress;
  onError: (error: Error) => void;
};

type RecognitionPipeline = { stop: () => Promise<void> };

type RecognitionSession = {
  controller: AbortController;
  opening: Promise<RecognitionPipeline | null>;
  closing?: Promise<void>;
};

function microphoneError(error: unknown): Error {
  if (isPermissionDenied(error)) {
    return new Error("マイクの使用が許可されていません。OSの設定から許可してください。");
  }
  switch (error instanceof Error ? error.name : "") {
    case "NotFoundError":
    case "OverconstrainedError":
      return new Error("選択したマイクを利用できません。マイクを選び直してください。");
    default:
      return error instanceof Error ? error : new Error(String(error));
  }
}

const REQUEST_TIMEOUT_MS = 20_000;

function fetchSpeech(
  fetchClient: typeof fetch,
  session: AbortSignal,
  onProgress?: ReportProgress,
): typeof fetch {
  return async (url, options) => {
    session.throwIfAborted();
    const request = new AbortController();
    const stopRequest = () => request.abort(session.reason);
    let rejectOnAbort: () => void = () => undefined;
    const aborted = new Promise<never>((_, reject) => {
      rejectOnAbort = () => reject(request.signal.reason as Error);
      request.signal.addEventListener("abort", rejectOnAbort, { once: true });
    });
    const deadline = setTimeout(
      () => request.abort(new DOMException("", "TimeoutError")),
      REQUEST_TIMEOUT_MS,
    );
    session.addEventListener("abort", stopRequest, { once: true });
    try {
      const responseWithBody = async () => {
        const pending = fetchClient(url, { ...options, signal: request.signal });
        onProgress?.("sending");
        const response = await pending;
        // The HTTP plugin can reject during request preparation, before dispatch.
        if (!request.signal.aborted) onProgress?.("sent");
        const body = response.body ? await response.arrayBuffer() : null;
        if (session.aborted) onProgress?.("late");
        return new Response(body, response);
      };
      return await Promise.race([responseWithBody(), aborted]);
    } finally {
      clearTimeout(deadline);
      session.removeEventListener("abort", stopRequest);
      request.signal.removeEventListener("abort", rejectOnAbort);
    }
  };
}

export class DesktopRecognition {
  private currentState: RecognitionState = "idle";
  private session: RecognitionSession | null = null;
  private readonly microphone: MicrophoneMonitor;

  constructor(
    private readonly callbacks: RecognitionCallbacks,
    private readonly fetchClient: typeof fetch = fetch,
  ) {
    this.microphone = new MicrophoneMonitor(callbacks.onLevel, callbacks.onMicrophoneState, () => {
      if (this.session && !this.session.controller.signal.aborted) {
        void this.stop().catch(() => undefined);
        this.callbacks.onProgress?.("failed");
        this.callbacks.onError(new Error("マイクとの接続が切れました。"));
      }
    });
  }

  refreshMicrophones(preferredDeviceId: string): ReturnType<MicrophoneMonitor["refresh"]> {
    return this.microphone.refresh(preferredDeviceId);
  }

  selectMicrophone(deviceId: string): Promise<void> {
    if (this.session) return Promise.resolve();
    return this.microphone.select(deviceId);
  }

  close(): Promise<void> {
    this.microphone.close();
    return this.stop();
  }

  get state(): RecognitionState {
    return this.currentState;
  }

  private setState(state: RecognitionState): void {
    this.currentState = state;
    this.callbacks.onStateChange(state);
  }

  async start(settings: DesktopRecognitionSettings): Promise<void> {
    if (this.session) return;

    const apiKey = settings.apiKey.trim();
    if (settings.provider !== "apple" && !apiKey) {
      const service = settings.provider === "gemini-live" ? "Gemini" : "xAI";
      this.callbacks.onProgress?.("failed");
      this.callbacks.onError(new Error(`${service}のAPIキーを入力してください。`));
      return;
    }

    const controller = new AbortController();
    const opening = Promise.resolve().then(() =>
      this.open({ ...settings, apiKey }, controller.signal),
    );
    this.session = { controller, opening };
    this.setState("starting");
    await opening;
  }

  stop(): Promise<void> {
    const session = this.session;
    if (!session) return Promise.resolve();
    if (session.closing) return session.closing;

    session.controller.abort();
    session.closing = session.opening.then(async (pipeline) => {
      try {
        await pipeline?.stop();
      } finally {
        this.session = null;
        this.setState("idle");
      }
    });
    this.setState("stopping");
    return session.closing;
  }

  private async open(
    settings: DesktopRecognitionSettings,
    signal: AbortSignal,
  ): Promise<RecognitionPipeline | null> {
    if (signal.aborted) return null;

    const { provider: name, deviceId, readVolumeThreshold } = settings;
    const openInput: OpenMicrophoneInput = () => this.microphone.getInput(deviceId, signal);

    try {
      await this.microphone.waitForSelection(signal);
      signal.throwIfAborted();
      const pipeline =
        name === "apple"
          ? await openAppleRecognition({
              openInput,
              readVolumeThreshold:
                readVolumeThreshold ?? (() => DEFAULT_RECOGNITION_VOLUME_THRESHOLD),
              signal,
              onProgress: this.callbacks.onProgress,
              onResult: (text) => this.callbacks.onResult(text),
              onError: (error) => {
                this.callbacks.onProgress?.("failed");
                void this.stop().catch((stopError: unknown) => {
                  this.callbacks.onError(microphoneError(stopError));
                });
                this.callbacks.onError(error);
              },
            })
          : await this.openCloud(settings, signal, openInput);
      if (!signal.aborted) this.setState("listening");
      return pipeline;
    } catch (error) {
      if (!signal.aborted) {
        this.session = null;
        this.setState("idle");
        this.callbacks.onProgress?.("failed");
        this.callbacks.onError(microphoneError(error));
      }
      return null;
    }
  }

  private openCloud(
    {
      provider: name,
      apiKey,
      language,
      boostPhrases,
      readVolumeThreshold,
    }: DesktopRecognitionSettings,
    signal: AbortSignal,
    openInput: OpenMicrophoneInput,
  ): Promise<RecognitionPipeline> {
    const { onProgress } = this.callbacks;
    const onResult = (text: string) => {
      if (!signal.aborted) this.callbacks.onResult(text);
    };
    const onError = (error: Error) => {
      if (!signal.aborted)
        this.callbacks.onError(new Error(error.message.replaceAll(apiKey, "[APIキー]")));
    };
    if (name === "gemini-live") {
      return openGeminiLiveRecognition({
        apiKey,
        language,
        openInput,
        signal,
        readVolumeThreshold,
        onProgress,
        onResult,
        onError,
      });
    }
    const fetchClient = fetchSpeech(this.fetchClient, signal, onProgress);
    const provider = new GrokSttProvider(
      apiKey,
      language,
      boostPhrases,
      fetchClient,
      signal,
      onProgress,
    );
    provider.onResult(onResult);
    provider.onError(onError);
    return createExternalPipeline(provider, {
      openInput,
      signal,
      onProgress,
      ...(readVolumeThreshold ? { readVolumeThreshold } : {}),
    });
  }
}
