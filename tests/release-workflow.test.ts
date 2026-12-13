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
    from unittest.mock import patch

    spec = importlib.util.spec_from_file_location("updater", ".github/scripts/tauri-updater.py")
    updater = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(updater)
    version = json.loads(Path("src-tauri/tauri.conf.json").read_text())["version"]
    publication = control.publication(policy, version)
    release = updater.ReleaseUpdater(
        {"generated_version": version, "publication": publication}, "voice-live-comment-" + version,
    )
    # Use the signature filename to identify each pair without needing a release signing key.
    with patch.object(updater, "verify_signature", side_effect=lambda package, signature, *_: signature.name):
        print(json.dumps({"zips": release.zips, "manifest": release.manifest(Path("."))}))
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
  it("Windows と macOS の ZIP を残し、更新先には Linux の AppImage と macOS のアーカイブだけを載せる", () => {
    const result = inspectRelease("assets");
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const { zips, manifest } = JSON.parse(result.stdout) as {
      zips: string[];
      manifest: { version: string; platforms: unknown };
    };
    const prefix = `voice-live-comment-${manifest.version}`;
    const download = `https://github.com/mizucopo/voice-live-comment/releases/download/${manifest.version}`;
    expect(zips.sort()).toEqual([
      `${prefix}-macos-arm64.zip`,
      `${prefix}-windows-arm64.zip`,
      `${prefix}-windows-x64.zip`,
    ]);
    expect(manifest.platforms).toEqual({
      "linux-x86_64": {
        url: `${download}/${prefix}-linux-x86_64.AppImage`,
        signature: `${prefix}-linux-x86_64.AppImage.sig`,
      },
      "darwin-aarch64": {
        url: `${download}/${prefix}-darwin-aarch64.app.tar.gz`,
        signature: `${prefix}-darwin-aarch64.app.tar.gz.sig`,
      },
    });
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
