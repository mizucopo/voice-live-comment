import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest";
import { GrokSttProvider } from "../../src/stt/grok-stt-provider.js";

describe("GrokSttProvider", () => {
  let provider: GrokSttProvider;
  let mockFetch: Mock<typeof fetch>;

  beforeEach(() => {
    mockFetch = vi.fn();
    provider = new GrokSttProvider("test-xai-key", "ja-JP", ["配信名", "コメント"], mockFetch);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("Grok STTにPCM音声・言語・ワードブーストを送り、結果を通知する", async () => {
    mockFetch.mockResolvedValue(Response.json({ text: "こんにちは" }));

    const onResult = vi.fn();
    provider.onResult(onResult);

    const audioBlob = new Blob(["fake-audio"], { type: "audio/l16;rate=16000" });
    await provider.sendAudio(audioBlob);

    expect(mockFetch).toHaveBeenCalledExactlyOnceWith(
      "https://api.x.ai/v1/stt",
      expect.objectContaining({
        method: "POST",
        headers: { Authorization: "Bearer test-xai-key" },
      }),
    );
    const body = mockFetch.mock.calls[0]?.[1]?.body;
    if (!(body instanceof FormData)) throw new Error("multipartリクエストが送信されていません");
    expect(provider.recordingFormat).toBe("pcm16");
    expect(body.get("language")).toBe("ja");
    expect(body.get("audio_format")).toBe("pcm");
    expect(body.get("sample_rate")).toBe("16000");
    expect(body.getAll("keyterm")).toEqual(["配信名", "コメント"]);
    const file = body.get("file");
    if (!(file instanceof File)) throw new Error("音声ファイルが送信されていません");
    expect(file.type).toBe("audio/l16;rate=16000");
    expect(file.size).toBe(audioBlob.size);
    expect(onResult).toHaveBeenCalledWith("こんにちは");
  });

  it("APIキー未設定でsendAudio呼び出し時にエラー", async () => {
    provider = new GrokSttProvider("", "ja-JP", [], mockFetch);
    const onError = vi.fn<(error: Error) => void>();
    provider.onError(onError);

    await provider.sendAudio(new Blob(["fake-audio"], { type: "audio/webm" }));

    expect(onError).toHaveBeenCalledWith(expect.any(Error));
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("Grok STT APIが返したエラーでonErrorを呼び出す", async () => {
    mockFetch.mockResolvedValue(new Response("unsupported audio", { status: 400 }));

    const onError = vi.fn<(error: Error) => void>();
    provider.onError(onError);

    await provider.sendAudio(new Blob(["fake-audio"], { type: "audio/webm" }));

    const error = onError.mock.calls.at(0)?.at(0);
    expect(error?.message).toContain("unsupported audio");
  });

  it("start / stop はno-op（外部APIはsendAudioのみ使用）", async () => {
    await expect(provider.start()).resolves.toBeUndefined();
    await expect(provider.stop()).resolves.toBeUndefined();
  });
});
