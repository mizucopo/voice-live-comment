import { invoke } from "@tauri-apps/api/core";
import {
  DEFAULT_SCORE_CRITERIA,
  DEFAULT_SCORE_ENDPOINT,
  DEFAULT_SCORE_MODEL,
} from "./jev-score.js";
import { DEFAULT_RECOGNITION_VOLUME_THRESHOLD } from "./recognition-volume-gate.js";

export type Verification = "authenticated" | "connected";
export type ScoreEngine = "typesafe" | "gemini" | "openai";

export type RecognitionSettings = {
  language: string;
  threshold: string;
  wordBoost: string;
  dictionary: string;
  showRecognitionLog: boolean;
  geminiKey: string;
  grokKey: string;
};

export type RecognitionUpdate = Omit<RecognitionSettings, "geminiKey" | "grokKey"> &
  Partial<Pick<RecognitionSettings, "geminiKey" | "grokKey">>;

export type ScoreConfig = {
  engine: ScoreEngine;
  endpoint: string;
  model: string;
  auth: "bearer" | "none";
  apiKey: string;
  criteria: string;
};

export type ScoreUpdate = Omit<ScoreConfig, "apiKey"> & { apiKey?: string };

export type BannedUser = {
  channelId: string;
  name: string;
  hasAvatar?: boolean;
  commentPreview?: string;
};
export type BanSettings = {
  bannedUsers: BannedUser[];
  unbannedAt: Record<string, number>;
};

export type Settings = BanSettings & {
  recognition: RecognitionSettings & {
    geminiLiveVerification: Verification | null;
    grokVerification: Verification | null;
  };
  score: ScoreConfig & { enabled: boolean; verification: Verification | null };
  credentialError: boolean;
  recognitionActive: boolean;
};

export type TestConfig =
  | { service: "gemini-live" | "grok" | "gemini" | "openai"; apiKey: string }
  | {
      service: "score";
      endpoint: string;
      model: string;
      auth: ScoreConfig["auth"];
      apiKey: string;
    };

export type TestResult =
  | Verification
  | "connection_failed"
  | "authentication_failed"
  | "invalid_settings"
  | "rate_limited"
  | "timeout";

const legacyFields = {
  language: "language",
  threshold: "threshold",
  wordBoost: "word-boost",
  dictionary: "dictionary",
  scoreEndpoint: "score-endpoint",
  scoreModel: "score-model",
  scoreAuth: "score-auth",
  scoreCriteria: "score-criteria",
};

export function defaultSettings(): Settings {
  return {
    recognition: {
      language: "ja-JP",
      threshold: String(DEFAULT_RECOGNITION_VOLUME_THRESHOLD),
      wordBoost: "",
      dictionary: "",
      showRecognitionLog: false,
      geminiKey: "",
      grokKey: "",
      geminiLiveVerification: null,
      grokVerification: null,
    },
    score: {
      engine: "typesafe",
      endpoint: DEFAULT_SCORE_ENDPOINT,
      model: DEFAULT_SCORE_MODEL,
      auth: "bearer",
      apiKey: "",
      criteria: DEFAULT_SCORE_CRITERIA,
      enabled: false,
      verification: null,
    },
    bannedUsers: [],
    unbannedAt: {},
    credentialError: false,
    recognitionActive: false,
  };
}

export async function loadSettings(migrate = false): Promise<Settings> {
  if (!migrate) return invoke<Settings>("load_settings");
  const legacy = Object.fromEntries(
    Object.entries(legacyFields).map(([field, key]) => [field, localStorage.getItem(key)]),
  );
  if (legacy.scoreAuth !== "bearer" && legacy.scoreAuth !== "none") legacy.scoreAuth = null;
  const settings = await invoke<Settings>("load_settings", { legacy });
  for (const key of [...Object.values(legacyFields), "score-enabled"]) localStorage.removeItem(key);
  return settings;
}

export function saveRecognitionSettings(
  settings: RecognitionUpdate,
  saveKeys: boolean,
): Promise<Settings> {
  return invoke("save_recognition_settings", { settings, saveKeys });
}

export function saveScoreSettings(settings: ScoreUpdate): Promise<Settings> {
  return invoke("save_score_settings", { settings });
}

export function selectScoreEngine(engine: ScoreEngine): Promise<Settings> {
  return invoke("select_score_engine", { engine });
}

export function setScoreEnabled(enabled: boolean): Promise<Settings> {
  return invoke("set_score_enabled", { enabled });
}

export function resetScoreCriteria(): Promise<Settings> {
  return invoke("reset_score_criteria");
}

export function banUser(user: BannedUser, comment: string, avatar?: number[]): Promise<Settings> {
  return invoke("ban_user", avatar ? { user, comment, avatar } : { user, comment });
}

export function loadBannedUserAvatar(channelId: string): Promise<ArrayBuffer | number[]> {
  return invoke("load_banned_user_avatar", { channelId });
}

export function unbanUser(channelId: string): Promise<Settings> {
  return invoke("unban_user", { channelId });
}

export function testApi(config: TestConfig): Promise<{ result: TestResult; testId: number }> {
  return invoke("test_api", { config });
}

export function acceptApiTest(config: TestConfig, testId: number): Promise<Settings> {
  return invoke("accept_api_test", { config, testId });
}

export function discardApiTest(service: TestConfig["service"]): Promise<void> {
  return invoke("discard_api_test", { service });
}
