import { describe, it, expect } from "vitest";
import { parseDictionaryRules, applyDictionary } from "../../src/utils/text.js";

describe("parseDictionaryRules", () => {
  it("正しい形式のルールをパースする", () => {
    const text = "とーきょー→東京\nぶろっこりー→ブロッコリー";
    const rules = parseDictionaryRules(text);
    expect(rules).toEqual([
      { from: "とーきょー", to: "東京" },
      { from: "ぶろっこりー", to: "ブロッコリー" },
    ]);
  });

  it("空行を無視する", () => {
    const text = "とーきょー→東京\n\nぶろっこりー→ブロッコリー\n";
    const rules = parseDictionaryRules(text);
    expect(rules).toEqual([
      { from: "とーきょー", to: "東京" },
      { from: "ぶろっこりー", to: "ブロッコリー" },
    ]);
  });

  it("コメント行（#始まり）を無視する", () => {
    const text = "# コメント\nとーきょー→東京";
    const rules = parseDictionaryRules(text);
    expect(rules).toEqual([{ from: "とーきょー", to: "東京" }]);
  });

  it("fromが空のルールを無視する", () => {
    const text = "→東京\nとーきょー→東京";
    const rules = parseDictionaryRules(text);
    expect(rules).toEqual([{ from: "とーきょー", to: "東京" }]);
  });

  it("矢印がない行を無視する", () => {
    const text = "無効な行\nとーきょー→東京";
    const rules = parseDictionaryRules(text);
    expect(rules).toEqual([{ from: "とーきょー", to: "東京" }]);
  });

  it("空文字は空配列を返す", () => {
    expect(parseDictionaryRules("")).toEqual([]);
    expect(parseDictionaryRules("   ")).toEqual([]);
  });

  it("null/undefinedは空配列を返す", () => {
    expect(parseDictionaryRules(null)).toEqual([]);
    expect(parseDictionaryRules(undefined)).toEqual([]);
  });

  it("矢印の前後の空白をtrimする", () => {
    const text = "とーきょー → 東京\nぶろっこりー  →  ブロッコリー";
    const rules = parseDictionaryRules(text);
    expect(rules).toEqual([
      { from: "とーきょー", to: "東京" },
      { from: "ぶろっこりー", to: "ブロッコリー" },
    ]);
  });
});

describe("applyDictionary", () => {
  it("ルールに従って置換する", () => {
    const rules = [
      { from: "とーきょー", to: "東京" },
      { from: "ぶろっこりー", to: "ブロッコリー" },
    ];
    expect(applyDictionary("とーきょーのぶろっこりー", rules)).toBe("東京のブロッコリー");
  });

  it("ルールが空の場合は元のテキストを返す", () => {
    expect(applyDictionary("こんにちは", [])).toBe("こんにちは");
  });

  it("同じパターンが複数あっても全て置換する", () => {
    const rules = [{ from: "aa", to: "bb" }];
    expect(applyDictionary("aaとaa", rules)).toBe("bbとbb");
  });

  it("rulesがnullの場合は元のテキストを返す", () => {
    expect(applyDictionary("こんにちは", null)).toBe("こんにちは");
  });

  it("rulesがundefinedの場合は元のテキストを返す", () => {
    expect(applyDictionary("こんにちは", undefined)).toBe("こんにちは");
  });
});
