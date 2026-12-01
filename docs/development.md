# 開発者向けガイド

[README へ戻る](../README.md)

## ビルドとテスト

Node.js 24、Rust stable、[Tauri の OS 別開発要件](https://v2.tauri.app/start/prerequisites/)を用意します。YouTube Live への接続を確認する場合は Google Chrome もインストールします。

```bash
npm ci
npm run check
npm run tauri -- dev
```

`npm run check` は TypeScript と Rust のフォーマット・Lint・型・テストと、Vite によるフロントエンドビルドを実行します。`dist/` は生成物です。`npm run tauri -- build` でローカルのアプリをビルドできます。

GitHub Actions では共通の Tauri 品質ゲートとネイティブ PR テストを実行します。公開時は SemVer で採番し、Windows x64、Windows ARM64、macOS ARM64 の ZIP を GitHub Releases に配布します。各 ZIP に `LICENSE.txt` が含まれます。[ネイティブ PR 構成](native-pr-checks.md)と[配布手順](release.md)を参照してください。

## 手動検証

投稿まで確認するときは、投稿が許可された検証用ライブ配信とテスト用の YouTube アカウントを使います。

1. Windows と macOS で、未ログインの状態から配信に接続します。Chrome のウィンドウが表示されず、アプリにログイン案内が表示され、投稿できないことを確認します。
2. 「Googleログイン」を押すと専用 Chrome が表示されます。ログイン用 Chrome の起動中は配信に接続できないことを確認します。ログインを済ませて専用 Chrome を終了し、接続します。接続・再接続・アプリ再起動後の接続でウィンドウが表示されず、同じログイン状態で既存コメントが表示されることを確認します。既存コメントは読み上げ対象から外れます。
3. マイクを選択し、ボタンとショートカットで認識を開始・停止します。発話に応じた入力レベルと認識結果を確認します。認識結果を編集して手動送信し、ライブチャットに同じ内容が表示され、アプリでは自分の投稿になることを確認します。
4. 自動投稿を ON にして投稿先とアカウントを確認し、別の発話が 1 回だけ投稿されることを確認します。ON のままアプリを終了し、再起動して同じ配信に接続すると投稿先の確認後に ON に戻ることを確認します。OFF にしたあと、または別の配信に接続したあとに再起動し、新しい候補が下書きになることを確認します。
5. 別アカウントから複数件投稿し、3 種類の読み上げ設定を確認します。読み上げ中に話しても音声認識が続くこと、自分の投稿が読み上げられないこと、再接続後に同じ投稿を重複して読み上げないことを確認します。
6. 切断とアプリ終了のそれぞれで、通常接続用の Chrome プロセスが終了することを確認します。「Googleログイン」から開いた Chrome でログアウトして終了し、もう一度接続してログイン案内と投稿停止を確認します。

## 実装の入口

- `src/main.ts` が GUI と Tauri コマンドの境界です。音声の取得と STT は `src/desktop-recognition.ts` から呼び出します。
- `src-tauri/src/chrome.rs` が専用 Chrome と視聴タブを管理します。`src-tauri/src/youtube_chat.js` は視聴ページとチャットの DOM から配信先、アカウント、投稿結果を確認します。
- 共通の Tauri ビルド・配布と品質ゲートは `mizucopo/repo-template` の Copier 構成を使います。
