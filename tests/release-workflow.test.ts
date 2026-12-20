import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

function inspectRelease(command: "version" | "classification" | "assets", input?: unknown) {
  return spawnSync(
    "python3",
    [
      "-I",
      "-B",
      "-c",
      `
import importlib.util
import json
from pathlib import Path
import sys

spec = importlib.util.spec_from_file_location("release_control", ".github/scripts/release.py")
control = importlib.util.module_from_spec(spec)
spec.loader.exec_module(control)
policy = json.loads(Path(".github/release.json").read_text())

if sys.argv[1] == "version":
    class SourceTree:
        def blob(self, tree, path, allow_missing=False):
            data = Path(path).read_bytes()
            if sys.argv[2] == "mismatch" and path == "src-tauri/tauri.conf.json":
                conf = json.loads(data)
                conf["version"] = "65535.0.0"
                return json.dumps(conf).encode()
            return data

    version = control.read_version(SourceTree(), "working-tree", policy)
    print(json.dumps({"version": version, "tag": control.publication(policy, version)["release_tag"]}))
elif sys.argv[1] == "assets":
    from tempfile import TemporaryDirectory

    version = json.loads(Path("src-tauri/tauri.conf.json").read_text())["version"]
    publication = control.publication(policy, version)
    with TemporaryDirectory() as tmp:
        event = Path(tmp) / "event.json"
        event.write_text(json.dumps({"repository": {"full_name": "mizucopo/voice-live-comment"}}))
        trailers = control.tauri_tag_trailers(publication, version, "1", "a" * 40, event)
    receipt = json.loads(trailers.split(": ", 1)[1])
    receipt["tag"] = publication["release_tag"]
    _, required, _ = control.tauri_release_state(receipt, [])
    print(json.dumps({"version": version, "required": required}))
else:
    print(json.dumps(control.classification(json.load(sys.stdin))))
`,
      command,
      command === "version" && input ? "mismatch" : "",
    ],
    { encoding: "utf8", input: command === "classification" ? JSON.stringify(input) : "" },
  );
}

describe("Tauri のリリース設定", () => {
  it("安定版の配布検証は全4環境の製品 ZIP を要求する", () => {
    const result = inspectRelease("assets");
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const { version, required } = JSON.parse(result.stdout) as {
      version: string;
      required: string[];
    };
    const prefix = `voice-live-comment-${version}`;
    expect(required.sort()).toEqual([
      `${prefix}-linux-x86_64.zip`,
      `${prefix}-macos-arm64.zip`,
      `${prefix}-windows-arm64.zip`,
      `${prefix}-windows-x64.zip`,
    ]);
  });

  it("3 つのバージョンソースを照合し、番号を配布タグに使う", () => {
    const result = inspectRelease("version");
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout) as { tag: string; version: string };
    expect(output.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(output.tag).toBe(output.version);
  });

  it("アプリとパッケージのバージョンが不一致ならタグを出さない", () => {
    const result = inspectRelease("version", true);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Declared version sources disagree");
    expect(result.stdout).toBe("");
  });

  it.each(["patch", "minor", "major"])("単一の分類と理由を受け付ける (%s)", (level) => {
    const result = inspectRelease("classification", {
      number: 144,
      labels: [{ name: "dependencies" }, { name: `release:${level}` }],
      body: "配布形式を変更するため。",
    });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toBe(level);
  });

  it("分類ラベルがない PR はリリースしない", () => {
    const result = inspectRelease("classification", {
      number: 144,
      labels: [{ name: "documentation" }],
      body: "",
    });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toBeNull();
  });

  it.each([
    { labels: ["release:none"], body: "非公開にする" },
    { labels: ["release:patch", "release:minor"], body: "分類が重複" },
    { labels: ["release:patch"], body: "" },
    { labels: ["release:patch"], body: "<!-- 分類理由のテンプレート -->" },
  ])("無効な分類や空の理由を拒否する", ({ labels, body }) => {
    const result = inspectRelease("classification", {
      number: 144,
      labels: labels.map((name) => ({ name })),
      body,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("PR #144 needs");
    expect(result.stdout).toBe("");
  });
});
