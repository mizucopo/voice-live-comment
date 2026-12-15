import { recognizeGrokSpeech } from "./grok-stt-service.js";
import { SttProvider } from "./stt-provider.js";
import { SttTimeoutError } from "./stt-api-error.js";
import type { ReportProgress } from "../recognition-log.js";

export class GrokSttProvider extends SttProvider {
  constructor(
    private readonly apiKey: string,
    private readonly language: string,
    private readonly boostPhrases: string[] = [],
    private readonly fetchClient: typeof fetch = fetch,
    private readonly signal?: AbortSignal,
    private readonly onProgress?: ReportProgress,
  ) {
    super();
    this.recordingFormat = "pcm16";
  }

  override start(): Promise<void> {
    this.emitStart();
    return Promise.resolve();
  }

  override stop(): Promise<void> {
    return Promise.resolve();
  }

  override async sendAudio(audioBlob: Blob): Promise<void> {
    try {
      const text = await recognizeGrokSpeech(
        {
          apiKey: this.apiKey,
          audio: audioBlob,
          language: this.language,
          boostPhrases: this.boostPhrases,
        },
        this.fetchClient,
        this.signal,
        this.onProgress,
      );
      if (text) this.emitResult(text);
    } catch (error) {
      if (!this.signal?.aborted) {
        this.onProgress?.(error instanceof SttTimeoutError ? "timeout" : "failed");
        this.emitError(error instanceof Error ? error : new Error(String(error)));
      }
    }
  }
}
