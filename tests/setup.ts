import { beforeEach, vi } from "vitest";

// AudioContext モック
export class MockAudioContext {
  sampleRate: number;
  state: AudioContextState;

  constructor() {
    this.sampleRate = 48000;
    this.state = "running";
  }
  createMediaStreamSource(stream: MediaStream): {
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
  } {
    void stream;
    return {
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
  }
  createScriptProcessor(
    bufferSize: number,
    numInput: number,
    numOutput: number,
  ): {
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    onaudioprocess: ((event: unknown) => void) | null;
    bufferSize: number;
    numberOfInputs: number;
    numberOfOutputs: number;
  } {
    const processor = {
      connect: vi.fn(),
      disconnect: vi.fn(),
      onaudioprocess: null,
      bufferSize,
      numberOfInputs: numInput,
      numberOfOutputs: numOutput,
    };
    return processor;
  }
  createGain(): {
    gain: { value: number };
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
  } {
    return {
      gain: { value: 1 },
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
  }
  close(): Promise<void> {
    this.state = "closed";
    return Promise.resolve();
  }
}

Object.defineProperty(globalThis, "AudioContext", {
  configurable: true,
  value: MockAudioContext,
  writable: true,
});
Object.defineProperty(globalThis, "webkitAudioContext", {
  configurable: true,
  value: MockAudioContext,
  writable: true,
});

// navigator.mediaDevices.getUserMedia モック
export const mockStream = {
  getTracks: vi.fn().mockReturnValue([{ stop: vi.fn() }]),
} as unknown as MediaStream;

export const mockGetUserMedia = vi.fn().mockResolvedValue(mockStream);
Object.defineProperty(globalThis.navigator, "mediaDevices", {
  configurable: true,
  value: { getUserMedia: mockGetUserMedia, enumerateDevices: async () => [] },
});

// テスト間でモックをリセット
beforeEach(() => {
  vi.clearAllMocks();

  mockGetUserMedia.mockResolvedValue(mockStream);
});
