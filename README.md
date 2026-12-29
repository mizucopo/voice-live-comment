# Voice Live Comment

YouTube Live の視聴者向けのデスクトップアプリです。ライブチャットを表示・読み上げし、マイクで話した内容を編集してコメントとして投稿できます。読み上げ中もマイク入力を続けられます。

![Voice Live Comment のメイン画面。上部に配信 URL と接続、左にライブチャット、右にマイクと認識結果、右上に設定の歯車](docs/images/voice-live-comment-main.png)

現行フロントエンドを、配信とチャットをサンプルに差し替えたオフライン検証で撮影した画面です。

## インストール

[GitHub Releases の最新版](https://github.com/mizucopo/voice-live-comment/releases/latest)の Assets から、お使いの環境に合う配布 ZIP を選びます。

| 環境                         | ZIP の末尾          | 起動方法                                                                         |
| ---------------------------- | ------------------- | -------------------------------------------------------------------------------- |
| Windows Intel・AMD 64 ビット | `windows-x64.zip`   | 展開して `voice-live-comment.exe` を開く。Microsoft Edge WebView2 Runtime が必要 |
| Windows Arm 64 ビット        | `windows-arm64.zip` | 展開して `voice-live-comment.exe` を開く。Microsoft Edge WebView2 Runtime が必要 |
| Apple Silicon Mac            | `macos-arm64.zip`   | 展開した `Voice Live Comment.app` を「アプリケーション」に移動して開く           |
| Linux x86_64                 | `linux-x86_64.zip`  | 展開した AppImage に実行権限を付けて開く。WebKitGTK 4.1 と GTK 3 が必要          |

Apple Silicon Mac は [Homebrew](https://brew.sh/ja/) でも導入できます。

```sh
brew tap mizucopo/tap
brew install --cask mizucopo/tap/voice-live-comment
```

Linux の実行コマンド、macOS で起動が保留されたときの手順、更新方法は、文書の「OS 別の導入と更新」にあります。旧方式からの初回更新は手動です。

## 基本操作

1. ライブチャットの閲覧・投稿には [Google Chrome](https://www.google.com/chrome/) を用意します。メイン画面の上部に YouTube Live の配信 URL を貼り付けて「接続」を押すと、左側にチャットが表示されます。公開ライブの閲覧と読み上げはログインなしで試せます。
2. 音声認識を使う場合は、マイクの使用を許可し、「マイク」で入力機器を選びます。話したときに「マイク入力」のメーターが動くことを確認します。
3. 右上の歯車から「音声認識の詳細設定」を開き、認識エンジンを選びます。Gemini Transcribe Live 1 と Grok STT には API キーと「API設定」での疎通テストが必要で、利用料金が発生する場合があります。macOS 26 以降の対応 Mac では「Apple（ローカル）」を利用できます。
4. 設定を閉じて「認識を開始」を押し、話した内容が「認識結果」に入ることを確認します。投稿する場合は、設定の「YouTube アカウント」から Google にログインし、投稿先と本文を確認して「コメントを送信」を押します。「自動投稿」は初回起動時には OFF です。

## 文書

- [OS 別の導入と更新](docs/installation.md)
- [配信・音声コメント・読み上げの使い方](docs/usage.md)
- [開発環境・アプリの仕組み・品質検証](docs/development.md)
- [エージェントの作業指針](AGENTS.md)
- [MIT ライセンス](LICENSE.txt)
