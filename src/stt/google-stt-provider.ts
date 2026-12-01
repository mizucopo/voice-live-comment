import { SttProvider } from "./stt-provider.js";

type GoogleRecognitionResponse = {
  results?: {
    alternatives?: { transcript?: string }[];
  }[];
};

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export class GoogleSttProvider extends SttProvider {
  constructor(
    private readonly apiKey: string,
    private readonly language: string,
    private readonly fetchClient: typeof fetch = fetch,
    private readonly signal?: AbortSignal,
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
    if (!this.apiKey) {
      this.emitError(
        new Error("Google Cloud APIキーが設定されていません。設定画面で入力してください。"),
      );
      return;
    }

    try {
      const bytes = new Uint8Array(await audioBlob.arrayBuffer());
      let binary = "";
      for (const byte of bytes) binary += String.fromCharCode(byte);
      const maxRetries = 2;
      const body = JSON.stringify({
        audio: { content: btoa(binary) },
        config: {
          encoding: "LINEAR16",
          sampleRateHertz: 16000,
          languageCode: this.language,
        },
      });

      for (let attempt = 0; ; attempt++) {
        if (this.signal?.aborted) return;
        const response = await this.fetchClient(
          "https://speech.googleapis.com/v1/speech:recognize",
          {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-goog-api-key": this.apiKey },
            body,
            ...(this.signal === undefined ? {} : { signal: this.signal }),
          },
        );

        if (!response.ok) {
          // Retry only the HTTP status, never numbers in an error message or body.
          if (response.status === 429 && attempt < maxRetries) {
            await response.body?.cancel().catch(() => undefined);
            await new Promise((resolve) => setTimeout(resolve, Math.pow(2, attempt) * 1000));
            continue;
          }
          const errorBody = await response.text().catch(() => "");
          throw new Error(
            `Google STT API error ${String(response.status)}: ${errorBody || response.statusText}`,
          );
        }

        const data = (await response.json()) as GoogleRecognitionResponse;
        if (data.results && data.results.length > 0) {
          const text = data.results
            .map((result) => result.alternatives?.[0]?.transcript ?? "")
            .filter((transcript) => transcript)
            .join("");
          if (text) {
            this.emitResult(text);
          }
        }
        return;
      }
    } catch (error) {
      if (!this.signal?.aborted) this.emitError(asError(error));
    }
  }
}
