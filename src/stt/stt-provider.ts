export type SttResultCallback = (text: string) => void;
export type SttErrorCallback = (error: Error) => void;

export abstract class SttProvider {
  private readonly resultCallbacks: SttResultCallback[] = [];
  private readonly errorCallbacks: SttErrorCallback[] = [];

  abstract sendAudio(audioBlob: Blob): Promise<void>;

  onResult(callback: SttResultCallback): void {
    this.resultCallbacks.push(callback);
  }

  onError(callback: SttErrorCallback): void {
    this.errorCallbacks.push(callback);
  }

  emitResult(text: string): void {
    for (const cb of this.resultCallbacks) cb(text);
  }

  emitError(error: Error): void {
    for (const cb of this.errorCallbacks) cb(error);
  }
}
