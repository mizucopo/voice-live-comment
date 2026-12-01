import { invoke } from "@tauri-apps/api/core";

export const DEFAULT_SCORE_ENDPOINT = "https://api.typesafe.ai/v1/systemone";
export const DEFAULT_SCORE_MODEL = "jev-latest";
export const DEFAULT_SCORE_CRITERIA = [
  "挨拶だけ、絵文字だけ、短い相づちや同じ反応の連投",
  "配信に関係するが、具体的な情報や感想が少ないコメント",
  "配信に関係する具体的な質問、攻略情報、役立つ補足や具体的な感想",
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

export function scoreSettingsError(settings: ScoreSettings): string | undefined {
  let url: URL | undefined;
  try {
    url = new URL(settings.endpoint);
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
  if (!settings.model || settings.model.length > 200) return "モデル名を入力してください。";
  if (
    settings.criteria.length < 2 ||
    settings.criteria.length > 10 ||
    settings.criteria.some((criterion) => criterion.length > 1000)
  ) {
    return "採点基準を低い順に 2〜10 行、1 行あたり 1000 文字以内で入力してください。";
  }
}

export async function scoreComment(
  settings: ScoreSettings,
  body: string,
): Promise<number | undefined> {
  if (settings.auth === "bearer" && !settings.apiKey) throw "authentication";
  const score = await invoke<number>("score_chat_comment", {
    endpointUrl: settings.endpoint,
    model: settings.model,
    criteria: settings.criteria,
    apiKey: settings.auth === "bearer" ? settings.apiKey : "",
    body,
  });
  return score >= (settings.criteria.length - 1) / 2 ? score : undefined;
}
