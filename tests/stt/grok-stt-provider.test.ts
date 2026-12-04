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

  it("PCM音声をフィラー除外の指定付きでGrok STTに送り、認識結果を通知する", async () => {
    const text = "スプラトゥーン3では、あの攻撃をガードしない。";
    mockFetch.mockResolvedValue(Response.json({ text, language: "ja" }));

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
    expect(body.getAll("filler_words")).toEqual(["false"]);
    expect(body.getAll("keyterm")).toEqual(["配信名", "コメント"]);
    expect(Array.from(body.keys()).at(-1)).toBe("file");
    const file = body.get("file");
    if (!(file instanceof File)) throw new Error("音声ファイルが送信されていません");
    expect(file.type).toBe("audio/l16;rate=16000");
    expect(file.size).toBe(audioBlob.size);
    expect(onResult).toHaveBeenCalledWith(text);
  });

  it("APIキー未設定でsendAudio呼び出し時にエラー", async () => {
    provider = new GrokSttProvider("", "ja-JP", [], mockFetch);
    const onError = vi.fn<(error: Error) => void>();
    provider.onError(onError);

    await provider.sendAudio(new Blob(["fake-audio"], { type: "audio/webm" }));

    expect(onError).toHaveBeenCalledWith(expect.any(Error));
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("Grok STT APIの応答本文と理由句を表示せずにステータスを通知する", async () => {
    mockFetch.mockResolvedValue(
      new Response("Rejected Authorization: Bearer test-xai-key", {
        status: 401,
        statusText: "Rejected test-xai-key",
      }),
    );

    const onError = vi.fn<(error: Error) => void>();
    provider.onError(onError);

    await provider.sendAudio(new Blob(["fake-audio"], { type: "audio/webm" }));

    expect(onError).toHaveBeenCalledExactlyOnceWith(new Error("Grok STT API error 401"));
  });

  it("通信例外の内容を表示しない", async () => {
    mockFetch.mockRejectedValue(new TypeError("Connection failed with test-xai-key"));
    const onError = vi.fn<(error: Error) => void>();
    provider.onError(onError);

    await provider.sendAudio(new Blob(["fake-audio"], { type: "audio/webm" }));

    expect(onError).toHaveBeenCalledExactlyOnceWith(
      new Error("Grok STT API に接続できませんでした。"),
    );
  });

  it("start / stop はno-op（外部APIはsendAudioのみ使用）", async () => {
    await expect(provider.start()).resolves.toBeUndefined();
    await expect(provider.stop()).resolves.toBeUndefined();
  });
});
