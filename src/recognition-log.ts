import { formatLocalTime } from "./local-time.js";

const progressLabels = {
  detected: "音声を検出",
  sending: "音声のAPI送信を開始",
  sent: "音声をAPIへ送信",
  local: "ローカルで文字起こしを開始",
  received: "文字起こし結果を受信",
  empty: "文字起こし結果なし",
  filtered: "認識結果欄への反映なし（対象外）",
  late: "停止後の応答を受信（反映なし）",
  stale: "前の接続の応答を受信（反映なし）",
  early: "発話終了前の応答を受信（反映なし）",
  timeout: "文字起こしがタイムアウト",
  failed: "音声認識エラー",
  skipped: "音声送信なし（処理待ち上限）",
  noAudio: "音声送信なし（音声データなし）",
} as const;

export type RecognitionProgress = keyof typeof progressLabels;
export type ReportProgress = (event: RecognitionProgress, stillProcessing?: boolean) => void;

const actions = {
  ...progressLabels,
  started: "認識を開始",
  stopped: "認識を停止",
  draft: "認識結果欄に反映",
  automatic: "認識結果欄への反映なし（自動投稿へ）",
  disabled: "コメント送信なし（自動投稿オフ）",
  paused: "コメント送信なし（自動投稿停止）",
  tooLong: "コメント送信なし（文字数超過）",
} as const;
const postingActions = {
  attempt: "コメント送信を試行",
  sent: "コメント送信成功",
  unknown: "コメント送信結果不明",
  failed: "コメント送信失敗",
  blocked: "コメント送信なし",
} as const;

const MAX_LINES = 1000;

// Only fixed action names cross this boundary. Never accept transcripts or error messages.
export class RecognitionLog {
  private lines = 0;

  constructor(private readonly field: HTMLTextAreaElement) {}

  setEnabled(enabled: boolean): void {
    this.field.hidden = !enabled;
    if (!enabled) {
      this.field.value = "";
      this.lines = 0;
    }
  }

  record(action: keyof typeof actions): void {
    this.append(actions[action]);
  }

  posting(action: keyof typeof postingActions, automatic: boolean): void {
    this.append(`${postingActions[action]}（${automatic ? "自動" : "手動"}）`);
  }

  private append(label: string): void {
    const field = this.field;
    if (field.hidden) return;
    const { selectionStart, selectionEnd, selectionDirection, scrollTop, scrollLeft } = field;
    const follow =
      selectionStart === selectionEnd && field.scrollHeight - field.clientHeight - scrollTop <= 32;
    const trim = this.lines === MAX_LINES;
    const removed = trim ? field.value.indexOf("\n") + 1 : 0;
    const offset = trim && !follow ? parseFloat(getComputedStyle(field).lineHeight) || 0 : 0;
    const line = `${formatLocalTime(new Date())} ${label}`;
    field.value = this.lines ? `${field.value.slice(removed)}\n${line}` : line;
    if (!trim) this.lines++;
    if (!follow) {
      field.setSelectionRange(
        Math.max(0, selectionStart - removed),
        Math.max(0, selectionEnd - removed),
        selectionDirection,
      );
    }
    field.scrollLeft = scrollLeft;
    field.scrollTop = follow ? field.scrollHeight : Math.max(0, scrollTop - offset);
  }
}
