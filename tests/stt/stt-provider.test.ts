import { describe, it, expect, vi } from "vitest";
import { SttProvider } from "../../src/stt/stt-provider.js";

class ConcreteProvider extends SttProvider {
  override readonly sendAudio = vi.fn<SttProvider["sendAudio"]>();
}

describe("SttProvider", () => {
  it("onResult / onError コールバックを登録できる", () => {
    const provider = new ConcreteProvider();
    const onResult = vi.fn();
    const onError = vi.fn();
    provider.onResult(onResult);
    provider.onError(onError);
    provider.emitResult("hello");
    provider.emitError(new Error("test"));
    expect(onResult).toHaveBeenCalledWith("hello");
    expect(onError).toHaveBeenCalledWith(expect.any(Error));
  });
});
