// @vitest-environment jsdom

import { expect, it } from "vitest";
import { RecognitionLog } from "../src/recognition-log.js";

it("上限を超えても残っている行の閲覧位置と選択範囲を保ち、末尾に戻れば追従する", () => {
  const field = document.createElement("textarea");
  field.style.lineHeight = "20px";
  Object.defineProperties(field, {
    clientHeight: { value: 100 },
    scrollHeight: { get: () => field.value.split("\n").length * 20 },
  });
  document.body.append(field);
  const log = new RecognitionLog(field);
  log.setEnabled(true);
  log.record("started");
  log.record("sent");
  log.record("received");
  for (let i = 3; i < 1000; i++) log.record("detected");
  expect(field.scrollTop).toBe(field.scrollHeight);
  field.scrollTop = 45;
  const start = field.value.indexOf("文字起こし");
  field.setSelectionRange(start, start + 5, "backward");
  for (let i = 1; i <= 2; i++) {
    log.record("local");
    expect(field.value.split("\n")).toHaveLength(1000);
    expect(field.scrollTop).toBe(45 - i * 20);
    expect(field.value.slice(field.selectionStart, field.selectionEnd)).toBe("文字起こし");
    expect(field.selectionDirection).toBe("backward");
  }
  expect(field.value).not.toMatch(/認識を開始|APIへ送信/u);
  expect(field.value).toMatch(/^\d{2}:\d{2}:\d{2} 文字起こし結果を受信/u);
  field.setSelectionRange(0, 0);
  field.scrollTop = 100;
  log.record("timeout");
  expect(field.scrollTop).toBe(80);
  field.scrollTop = field.scrollHeight - field.clientHeight;
  field.setSelectionRange(field.value.length - 3, field.value.length);
  log.record("empty");
  expect(field.scrollTop).toBe(19880);
  field.setSelectionRange(0, 0);
  field.scrollTop = field.scrollHeight - field.clientHeight;
  log.record("stopped");
  expect(field.scrollTop).toBe(field.scrollHeight);
  expect(field.value.split("\n")).toHaveLength(1000);
  expect(field.value).toMatch(/認識を停止$/u);
  log.setEnabled(false);
  log.record("started");
  log.setEnabled(true);
  expect(field.value).toBe("");
  field.remove();
});
