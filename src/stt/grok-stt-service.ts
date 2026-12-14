import { SttHttpError, sttRequestError } from "./stt-api-error.js";
import type { ReportProgress } from "../recognition-log.js";

const GROK_STT_ENDPOINT = "https://api.x.ai/v1/stt";
const GROK_STT_MAX_RETRIES = 2;
const SUPPORTED_FORMAT_LANGUAGES = new Set<string>([
  "ar",
  "cs",
  "da",
  "de",
  "en",
  "es",
  "fa",
  "fil",
  "fr",
  "hi",
  "id",
  "it",
  "ja",
  "ko",
  "mk",
  "ms",
  "nl",
  "pl",
  "pt",
  "ro",
  "ru",
  "sv",
  "th",
  "tr",
  "vi",
]);
const DETECTED_LANGUAGE_CODES = new Map<string, string>([
  ["arabic", "ar"],
  ["czech", "cs"],
  ["danish", "da"],
  ["dutch", "nl"],
  ["english", "en"],
  ["farsi", "fa"],
  ["filipino", "fil"],
  ["french", "fr"],
  ["german", "de"],
  ["hindi", "hi"],
  ["indonesian", "id"],
  ["italian", "it"],
  ["japanese", "ja"],
  ["korean", "ko"],
  ["macedonian", "mk"],
  ["malay", "ms"],
  ["mandarin", "zh"],
  ["mandarin chinese", "zh"],
  ["chinese", "zh"],
  ["persian", "fa"],
  ["polish", "pl"],
  ["portuguese", "pt"],
  ["romanian", "ro"],
  ["russian", "ru"],
  ["spanish", "es"],
  ["swedish", "sv"],
  ["thai", "th"],
  ["turkish", "tr"],
  ["vietnamese", "vi"],
]);
const EMPTY_LANGUAGE_FOREIGN_TRANSCRIPT_PATTERNS = new Map<string, RegExp[]>([
  [
    "ja",
    [
      /^[啊呀哦呃嗯哎诶唉喂嘛]+[!?.。、，,\s]*$/u,
      /^(?:你好|您好|谢谢|謝謝|谢谢你|謝謝你|再见|再見)[!?.。、，,\s]*$/u,
    ],
  ],
  ["zh", [/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u]],
]);
const JAPANESE_CHARACTERS = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const JAPANESE_OR_LATIN_LETTER =
  /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Latin}]/u;

type GrokWord = Record<string, unknown>;

type GrokSttRequest = {
  apiKey: string;
  audio: Blob;
  language: string;
  boostPhrases?: string[];
};

type GrokSttApiResponse = {
  text?: string;
  language?: string;
  words?: GrokWord[];
};

function normalizeLanguageCode(language: unknown): string {
  return (typeof language === "string" ? language : "").trim().split("-")[0]?.toLowerCase() ?? "";
}

function normalizeGrokLanguage(language: unknown): string {
  const code = normalizeLanguageCode(language);
  return SUPPORTED_FORMAT_LANGUAGES.has(code) ? code : "";
}

function normalizeDetectedLanguage(language: unknown): string {
  const normalized = (typeof language === "string" ? language : "").trim().toLowerCase();
  if (!normalized) return "";
  const code = normalized.split("-")[0] ?? "";
  if (code === "und") return "";
  if (/^[a-z]{2,3}$/.test(code)) return code;
  return DETECTED_LANGUAGE_CODES.get(normalized) ?? "";
}

function isShortTranscript(text: unknown, words: GrokWord[] = []): boolean {
  const tokens =
    (typeof text === "string" ? text : "").normalize("NFKC").match(/[\p{Letter}\p{Number}]+/gu) ??
    [];
  const lexicalLength = tokens.join("").length;
  if (lexicalLength <= 4) return true;
  if (tokens.length <= 1 && lexicalLength <= 12) return true;
  return Array.isArray(words) && words.length > 0 && words.length <= 1 && lexicalLength <= 12;
}

function shouldSuppressForeignTranscript({
  text,
  requestedLanguage,
  detectedLanguage,
  words,
}: {
  text: unknown;
  requestedLanguage: unknown;
  detectedLanguage: unknown;
  words: GrokWord[];
}): boolean {
  const requested = normalizeLanguageCode(requestedLanguage);
  const detected = normalizeDetectedLanguage(detectedLanguage);
  if (!text || !requested) return false;
  if (detected) {
    return requested !== detected;
  }

  const normalizedText = typeof text === "string" ? text.normalize("NFKC") : "";
  // 漢字だけの短文や英字の固有名詞は言語を断定できないため保持する。
  // 日本語を含む文章も、引用や製品名の文字だけで除外しない。
  if (requested === "ja" && !JAPANESE_CHARACTERS.test(normalizedText)) {
    const letters = normalizedText.match(/\p{Letter}/gu) ?? [];
    if (letters.some((letter) => !JAPANESE_OR_LATIN_LETTER.test(letter))) return true;
  }

  if (!isShortTranscript(text, words)) return false;

  const patterns = EMPTY_LANGUAGE_FOREIGN_TRANSCRIPT_PATTERNS.get(requested) ?? [];
  return patterns.some((pattern) => pattern.test(normalizedText));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createGrokSttRequestBody({
  audio,
  language,
  boostPhrases = [],
}: GrokSttRequest): FormData {
  const formData = new FormData();
  const normalizedLanguage = normalizeGrokLanguage(language);

  if (normalizedLanguage) {
    formData.append("format", "true");
    formData.append("language", normalizedLanguage);
  }

  formData.append("audio_format", "pcm");
  formData.append("sample_rate", "16000");
  formData.append("filler_words", "false");

  for (const phrase of boostPhrases) {
    formData.append("keyterm", phrase);
  }

  formData.append("file", audio, "audio.pcm");
  return formData;
}

export async function recognizeGrokSpeech(
  request: GrokSttRequest,
  fetchClient: typeof fetch = fetch,
  signal?: AbortSignal,
  onProgress?: ReportProgress,
): Promise<string> {
  if (!request.apiKey) {
    throw new Error("xAI APIキーが設定されていません。設定画面で入力してください。");
  }

  try {
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) return "";
      const response = await fetchClient(GROK_STT_ENDPOINT, {
        method: "POST",
        headers: { Authorization: `Bearer ${request.apiKey}` },
        body: createGrokSttRequestBody(request),
        ...(signal === undefined ? {} : { signal }),
      });

      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        if (response.status === 429 && attempt < GROK_STT_MAX_RETRIES) {
          await delay(Math.pow(2, attempt) * 1000);
          continue;
        }
        throw new SttHttpError("Grok", response.status);
      }

      const data = (await response.json()) as GrokSttApiResponse;
      if (signal?.aborted) {
        onProgress?.("late");
        return "";
      }
      const text = data.text ?? "";
      onProgress?.(text.trim() ? "received" : "empty");
      if (
        shouldSuppressForeignTranscript({
          text,
          requestedLanguage: request.language,
          detectedLanguage: data.language,
          words: data.words ?? [],
        })
      ) {
        onProgress?.("filtered");
        return "";
      }
      return text;
    }
  } catch (error) {
    throw sttRequestError("Grok", error);
  }
}
