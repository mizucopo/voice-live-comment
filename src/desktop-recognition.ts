import { openAppleRecognition } from "./apple-recognition.js";
import { createExternalPipeline } from "./external-pipeline.js";
import { calculateRms } from "./recognition-volume-gate.js";
import { GoogleSttProvider } from "./stt/google-stt-provider.js";
import { GrokSttProvider } from "./stt/grok-stt-provider.js";

export type RecognitionState = "idle" | "starting" | "listening" | "stopping";

export type DesktopRecognitionSettings = {
  provider: "google" | "grok" | "apple";
  apiKey: string;
  language: string;
  deviceId: string;
  boostPhrases?: string[];
  recognitionVolumeThreshold?: number;
};

type RecognitionCallbacks = {
  onStateChange: (state: RecognitionState) => void;
  onLevel: (level: number) => void;
  onResult: (text: string) => void;
  onError: (error: Error) => void;
};

type RecognitionPipeline = { stop: () => Promise<void> };

type RecognitionSession = {
  controller: AbortController;
  opening: Promise<RecognitionPipeline | null>;
  closing?: Promise<void>;
};

export async function listMicrophones({ requestAccess = false } = {}): Promise<
  { id: string; label: string }[]
> {
  const mediaDevices = navigator.mediaDevices;
  if (typeof mediaDevices === "undefined")
    throw new Error("この環境ではマイクにアクセスできません。");

  const stream = requestAccess ? await mediaDevices.getUserMedia({ audio: true }) : null;
  try {
    return (await mediaDevices.enumerateDevices())
      .filter(
        (device) =>
          device.kind === "audioinput" && device.deviceId !== "" && device.deviceId !== "default",
      )
      .map((device, index) => ({
        id: device.deviceId,
        label: device.label || `マイク ${String(index + 1)}`,
      }));
  } finally {
    for (const track of stream?.getTracks() ?? []) track.stop();
  }
}

function microphoneError(error: unknown): Error {
  switch (error instanceof Error ? error.name : "") {
    case "NotAllowedError":
      return new Error("マイクへのアクセスが許可されていません。OSの設定から許可してください。");
    case "NotFoundError":
    case "OverconstrainedError":
      return new Error("選択したマイクを利用できません。マイクを選び直してください。");
    default:
      return error instanceof Error ? error : new Error(String(error));
  }
}

const REQUEST_TIMEOUT_MS = 20_000;

function fetchSpeech(fetchClient: typeof fetch, session: AbortSignal): typeof fetch {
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
        const response = await fetchClient(url, { ...options, signal: request.signal });
        const body = response.body ? await response.arrayBuffer() : null;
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

  constructor(
    private readonly callbacks: RecognitionCallbacks,
    private readonly fetchClient: typeof fetch = fetch,
  ) {}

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
      const service = settings.provider === "google" ? "Google Cloud" : "xAI";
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
        this.callbacks.onLevel(0);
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

    const { provider: name, deviceId, recognitionVolumeThreshold } = settings;
    const onLevel = (level: number) => {
      if (!signal.aborted) this.callbacks.onLevel(level);
    };
    const onInputEnded = () => {
      if (signal.aborted) return;
      void this.stop();
      this.callbacks.onError(new Error("マイクとの接続が切れました。"));
    };

    try {
      const pipeline =
        name === "apple"
          ? await openAppleRecognition({
              deviceId,
              threshold: recognitionVolumeThreshold,
              signal,
              onLevel,
              onResult: (text) => this.callbacks.onResult(text),
              onError: (error) => {
                void this.stop().catch((stopError: unknown) => {
                  this.callbacks.onError(microphoneError(stopError));
                });
                this.callbacks.onError(error);
              },
              onInputEnded,
            })
          : await this.openCloud(settings, signal, onLevel, onInputEnded);
      if (!signal.aborted) this.setState("listening");
      return pipeline;
    } catch (error) {
      if (!signal.aborted) {
        this.session = null;
        this.callbacks.onLevel(0);
        this.setState("idle");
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
      deviceId,
      recognitionVolumeThreshold,
    }: DesktopRecognitionSettings,
    signal: AbortSignal,
    onLevel: (level: number) => void,
    onInputEnded: () => void,
  ): Promise<RecognitionPipeline> {
    const fetchClient = fetchSpeech(this.fetchClient, signal);
    const provider =
      name === "google"
        ? new GoogleSttProvider(apiKey, language, fetchClient, signal)
        : new GrokSttProvider(apiKey, language, boostPhrases, fetchClient, signal);
    provider.onResult((text) => {
      if (!signal.aborted) this.callbacks.onResult(text);
    });
    provider.onError((error) => {
      if (!signal.aborted)
        this.callbacks.onError(new Error(error.message.replaceAll(apiKey, "[APIキー]")));
    });
    return createExternalPipeline(provider, {
      deviceId,
      signal,
      ...(recognitionVolumeThreshold === undefined ? {} : { recognitionVolumeThreshold }),
      onPcmFrame: (frame) => onLevel(calculateRms(frame)),
      onInputEnded,
    });
  }
}
