import { invoke } from "@tauri-apps/api/core";

export const DEFAULT_SCORE_ENDPOINT = "https://api.typesafe.ai/v1/systemone";
export const DEFAULT_SCORE_MODEL = "jev-latest";
export const DEFAULT_SCORE_CRITERIA = [
  "荒らし・宣伝・連投、配信に無関係な発言、攻撃的な内容や個人情報を含む投稿。",
  "挨拶・絵文字・短い相づちだけ、または配信に関係していても内容をほとんど伝えない反応。",
  "配信中の場面について、何にどう感じたかが伝わる具体的な感想や観察。",
  "配信者が答えやすい具体的な質問、理解を助ける補足、役立つヒント。",
  "今の場面で特に役立つ要点や見落としの指摘、配信者や視聴者の会話を前に進める具体的な質問・情報。",
].join("\n");

export type ScoreSettings = {
  endpoint: string;
  model: string;
  criteria: string[];
  apiKey: string;
  auth: "bearer" | "none";
};

export function parseScoreCriteria(input: string): string[] {
  return input
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

export function scoreEndpointError(endpoint: string): string | undefined {
  let url: URL | undefined;
  try {
    url = new URL(endpoint);
  } catch {
    // Report invalid URLs through the settings form.
  }
  const loopback = url && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    !url ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
    url.username ||
    url.password ||
    url.href.includes("#")
  ) {
    return "HTTPS の採点 API URL を入力してください。端末内の接続先には HTTP も使えます。";
  }
}

export function scoreSettingsError(settings: ScoreSettings): string | undefined {
  const endpointError = scoreEndpointError(settings.endpoint);
  if (endpointError) return endpointError;
  if (!settings.model || settings.model.length > 200) return "モデル名を入力してください。";
  if (
    settings.criteria.length < 2 ||
    settings.criteria.length > 10 ||
    settings.criteria.some((criterion) => criterion.length > 1000)
  ) {
    return "採点基準を低い順に 2〜10 行、1 行あたり 1000 文字以内で入力してください。";
  }
}

export async function scoreComment(body: string): Promise<number | undefined> {
  return (await invoke<number | null>("score_chat_comment", { body })) ?? undefined;
}
