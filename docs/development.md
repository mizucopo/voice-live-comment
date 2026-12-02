# 開発者向けガイド

[README へ戻る](../README.md)

## ビルドとテスト

Node.js 24、Rust stable、[Tauri の OS 別開発要件](https://v2.tauri.app/start/prerequisites/)を用意します。macOS ビルドには macOS 26 以降の SDK を含む Xcode または Command Line Tools を使用します。YouTube Live への接続を確認する場合は Google Chrome もインストールします。

```bash
npm ci
npm run check
npm run tauri -- dev
```

`npm run check` は TypeScript と Rust のフォーマット・Lint・型・テストと、Vite によるフロントエンドビルドを実行します。`dist/` は生成物です。`npm run tauri -- build` でローカルのアプリをビルドできます。

GitHub Actions では共通の Tauri 品質ゲートとネイティブ PR テストを実行します。Windows x64、Windows ARM64、macOS ARM64、Linux x86_64 で配布 ZIP を作成し、展開したアプリを起動します。Linux は Ubuntu 22.04 の Xvfb 上で起動を確認します。公開時は SemVer で採番し、`LICENSE.txt` を含む四つの ZIP を GitHub Releases に配布します。[ネイティブ PR 構成](native-pr-checks.md)と[配布手順](release.md)を参照してください。

## アプリアイコン

原本は [`src-tauri/icons/app-icon.svg`](../src-tauri/icons/app-icon.svg) です。原本を編集したら、リポジトリのルートで次のコマンドを実行し、配布に使う6ファイルを再生成します。

```bash
(
  set -eu
  icon_dir=$(mktemp -d)
  trap 'rm -rf "$icon_dir"' EXIT
  npm run tauri -- icon src-tauri/icons/app-icon.svg --output "$icon_dir"
  for icon in 32x32.png 128x128.png 128x128@2x.png icon.icns icon.ico icon.png; do
    cp "$icon_dir/$icon" src-tauri/icons/
  done
)
```

macOS はビルドした `.app` を Finder で表示して起動し、Finder と Dock の両方で新しいアイコンを確認します。Windows はビルドした `.exe` をエクスプローラーで表示して起動し、エクスプローラーとタスクバーの両方で確認します。

## 手動検証

Linux で検証する場合は、[README の起動手順](../README.md#linux-での起動)に沿って ZIP から起動します。マイク一覧の更新と入力レベル、eSpeak による新着コメントの読み上げ、専用 Chrome のログイン画面と配信への接続を確認します。接続確認には閲覧できるライブ配信を使い、自動投稿は OFF にしておきます。

Windows と macOS のアプリで、最小幅から起動時の幅を経て上限の 1,500 論理ピクセルまでウィンドウを広げ、最小幅まで戻します。上限で横方向のドラッグが止まり、最大化ボタンが無効になっていることを確認します。長い配信 URL、配信タイトル、コメントがある状態で、追加の幅がコメント表示に使われ、URL 入力、コメント一覧、投稿操作が重なったり横にはみ出したりしないことを確認します。

macOS では、メニューの最大化とフルスクリーンでも横幅が上限内に収まり、解除後に通常の幅へ戻せることを確認します。

投稿まで確認するときは、投稿が許可された検証用ライブ配信とテスト用の YouTube アカウントを使います。

1. Windows と macOS で、未ログインの状態から公開ライブに接続します。Chrome のウィンドウが表示されず、接続後の新着コメントが設定に従って読み上げられることを確認します。アプリには投稿用のログイン案内が表示され、投稿操作は無効です。
2. 「Googleログイン」を押すと専用 Chrome が表示されます。ログイン用 Chrome の起動中は配信に接続できないことを確認します。ログインを済ませて専用 Chrome を終了し、接続します。接続・再接続・アプリ再起動後の接続でウィンドウが表示されず、同じログイン状態で既存コメントが表示されることを確認します。既存コメントは読み上げ対象から外れます。
3. マイクを選択し、ボタンとショートカットで認識を開始・停止します。発話に応じた入力レベルと認識結果を確認します。認識結果を編集して手動送信し、ライブチャットに同じ内容が表示され、アプリでは自分の投稿になることを確認します。
4. 自動投稿を ON にして投稿先とアカウントを確認し、別の発話が 1 回だけ投稿されることを確認します。ON のままアプリを終了し、再起動して同じ配信に接続すると投稿先の確認後に ON に戻ることを確認します。OFF にしたあと、または別の配信に接続したあとに再起動し、新しい候補が下書きになることを確認します。
5. 別アカウントから複数件投稿し、3 種類の読み上げ設定を確認します。読み上げ中に話しても音声認識が続くこと、自分の投稿が読み上げられないこと、再接続後に同じ投稿を重複して読み上げないことを確認します。
6. 切断とアプリ終了のそれぞれで、通常接続用の Chrome プロセスが終了することを確認します。「Googleログイン」から開いた Chrome でログアウトして終了し、もう一度接続してログイン案内と投稿停止を確認します。

## 実装の入口

- `src/main.ts` が GUI と Tauri コマンドの境界です。音声の取得と STT は `src/desktop-recognition.ts` から呼び出します。
- `src-tauri/src/chrome.rs` が専用 Chrome と視聴タブを管理します。`src-tauri/src/youtube_chat.js` は視聴ページとチャットの DOM から配信先、アカウント、投稿結果を確認します。
- 共通の Tauri ビルド・配布と品質ゲートは `mizucopo/repo-template` の Copier 構成を使います。

### Apple（ローカル）の実機確認

1. macOS 26 以降の対応 Mac で配布用の `Voice Live Comment.app` を起動します。「Apple（ローカル）」を選び、日本語モデルの状態を確認します。未導入ならダウンロードし、準備完了まで認識を開始できないことを確認します。
2. マイクを選択し、日本語で話して、入力レベルと編集可能な確定結果を確認します。ボタンとショートカットで停止・再開し、停止後の結果がエディターに追加されないことを確認します。
3. モデル導入後、ネットワークを切断して同じマイクで再度認識します。配信には接続せず、認識結果をエディターで確認します。
4. 未導入の環境でダウンロードに失敗したとき、再試行が案内されることを確認します。旧 macOS では Apple を選択できない理由が表示され、Google Cloud STT と Grok STT は従来の操作で利用できます。
