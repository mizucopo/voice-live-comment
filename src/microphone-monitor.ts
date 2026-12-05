import { finishBeforeAbort, MicrophoneInput } from "./microphone-input.js";
import { calculateRms } from "./recognition-volume-gate.js";

export type MicrophoneState = "opening" | "active" | "unavailable" | "permission-denied";
export type MicrophoneLevels = { microphone: number; recognition: number };
type Microphone = { id: string; label: string };

const ZERO_LEVELS: MicrophoneLevels = { microphone: 0, recognition: 0 };

export class MicrophoneMonitor {
  private readonly lifetime = new AbortController();
  private current: { deviceId: string; input: MicrophoneInput } | undefined;
  private queue: Promise<void> = Promise.resolve();
  private selection: string | undefined;

  constructor(
    private readonly onLevel: (levels: MicrophoneLevels) => void,
    private readonly onState: (state: MicrophoneState) => void,
    private readonly onEnded: () => void,
  ) {}

  refresh(preferredDeviceId: string): Promise<{ microphones: Microphone[]; deviceId: string }> {
    return this.enqueue(async () => {
      const hadInput = Boolean(this.current);
      let visible: Microphone[] = [];
      if (!this.current) {
        // 有効な選択肢が既に見えていれば、既定マイクの取得を省く。
        visible = await this.list().catch(() => []);
        const deviceId = visible.find(({ id }) => id === preferredDeviceId)?.id ?? "";
        const granted = await this.open(deviceId).catch(() => null);
        if (!granted) return { microphones: visible, deviceId };
      }
      const microphones = await this.list().catch((error: unknown) => {
        if (visible.length) return visible;
        throw error;
      });
      const deviceId = microphones.some(({ id }) => id === preferredDeviceId)
        ? preferredDeviceId
        : "";
      await this.open(deviceId, hadInput && deviceId === "").catch(() => undefined);
      return { microphones, deviceId };
    });
  }

  select(deviceId: string): Promise<void> {
    return this.enqueue(async () => {
      await this.open(deviceId).catch(() => undefined);
    });
  }

  waitForSelection(signal: AbortSignal): Promise<void> {
    return finishBeforeAbort(this.queue, signal);
  }

  getInput(deviceId: string, signal?: AbortSignal): Promise<MicrophoneInput> {
    const input = this.enqueue(async () => {
      signal?.throwIfAborted();
      // 一覧の更新中に認識を開始した場合は、更新後に選ばれたマイクを使う。
      return this.open(this.selection ?? deviceId);
    });
    return finishBeforeAbort(input, signal);
  }

  async close(): Promise<void> {
    this.lifetime.abort();
    const input = this.current?.input;
    this.current = undefined;
    await input?.stop();
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async list(): Promise<Microphone[]> {
    return (await navigator.mediaDevices.enumerateDevices())
      .filter(
        (device) =>
          device.kind === "audioinput" && device.deviceId !== "" && device.deviceId !== "default",
      )
      .map((device, index) => ({
        id: device.deviceId,
        label: device.label || `マイク ${String(index + 1)}`,
      }));
  }

  private async open(deviceId: string, reloadDefault = false): Promise<MicrophoneInput> {
    const { signal } = this.lifetime;
    signal.throwIfAborted();
    this.selection = deviceId;
    if (!reloadDefault && this.current?.deviceId === deviceId) return this.current.input;

    const previous = this.current?.input;
    this.current = undefined;
    this.onLevel(ZERO_LEVELS);
    this.onState("opening");
    await previous?.stop();
    const input = new MicrophoneInput();
    const disconnected = () => {
      if (this.current?.input !== input) return;
      this.current = undefined;
      this.onLevel(ZERO_LEVELS);
      this.onState("unavailable");
      void input.stop();
      this.onEnded();
    };
    try {
      await input.start(deviceId, signal, disconnected);
      signal.throwIfAborted();
      this.current = { input, deviceId };
      input.subscribe((frame, incoming) => {
        this.onLevel({ microphone: calculateRms(incoming), recognition: calculateRms(frame) });
      });
      this.onState("active");
      void input.resume().catch(() => undefined);
      return input;
    } catch (error) {
      await input.stop();
      if (!signal.aborted) {
        this.onState(isPermissionDenied(error) ? "permission-denied" : "unavailable");
      }
      throw error;
    }
  }
}

export function isPermissionDenied(error: unknown): boolean {
  return (
    (error instanceof DOMException || error instanceof Error) &&
    (error.name === "NotAllowedError" || error.name === "SecurityError")
  );
}
