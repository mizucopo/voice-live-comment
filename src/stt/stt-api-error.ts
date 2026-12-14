export class SttHttpError extends Error {
  constructor(provider: string, status: number) {
    super(`${provider} STT API error ${String(status)}`);
  }
}

export class SttTimeoutError extends Error {}

export function sttRequestError(provider: string, error: unknown): Error {
  if (error instanceof SttHttpError) return error;
  if (error instanceof DOMException && error.name === "TimeoutError") {
    return new SttTimeoutError("音声認識サービスの応答がタイムアウトしました。");
  }
  if (error instanceof SyntaxError) {
    return new Error(`${provider} STT API の応答を読み取れませんでした。`);
  }
  return new Error(`${provider} STT API に接続できませんでした。`);
}
