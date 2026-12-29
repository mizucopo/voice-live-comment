# OS 別の導入と更新

## 新規インストール

### Homebrew（Apple Silicon Mac）

[Homebrew](https://brew.sh/ja/) を用意し、ターミナルで次のコマンドを実行します。初回は 1 行目で Tap を追加します。

```sh
brew tap mizucopo/tap
brew install --cask mizucopo/tap/voice-live-comment
```

Homebrew に信頼の確認を求められた場合は、[配布元の Cask](https://github.com/mizucopo/homebrew-tap/blob/main/Casks/voice-live-comment.rb) を確認し、表示された `brew trust` の案内に従ってください。

Finder の「アプリケーション」フォルダーから `Voice Live Comment.app` を開き、README の基本操作に進みます。次回からは [Homebrew で更新](#homebrew-で更新する)できます。

### GitHub Releases の配布 ZIP

[最新版の Assets](https://github.com/mizucopo/voice-live-comment/releases/latest) から OS と CPU に合う配布 ZIP を取得します。Source code にはビルド済みアプリが含まれません。

| 環境                         | ZIP の末尾          | 展開後に開くファイル          |
| ---------------------------- | ------------------- | ----------------------------- |
| Windows Intel・AMD 64 ビット | `windows-x64.zip`   | `voice-live-comment.exe`      |
| Windows Arm 64 ビット        | `windows-arm64.zip` | `voice-live-comment.exe`      |
| Apple Silicon Mac            | `macos-arm64.zip`   | `Voice Live Comment.app`      |
| Linux x86_64                 | `linux-x86_64.zip`  | `voice-live-comment.AppImage` |

Windows では [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/) が必要です。macOS では展開したアプリを「アプリケーション」に移動します。Linux は下記の起動手順に従います。

### Mac で起動が保留されたとき

Mac 版はアドホック署名で、Apple の公証を受けていません。macOS が開発元を確認できずに起動を保留したときは、[配布元](https://github.com/mizucopo/voice-live-comment/releases)を信頼でき、改ざんがないと確認できた場合のみ、[Apple の案内](https://support.apple.com/ja-jp/102445)に従ってください。

「システム設定」→「プライバシーとセキュリティ」で Voice Live Comment の「このまま開く」を選びます。再度の警告でアプリ名を確かめて「開く」を選びます。Gatekeeper 全体の設定は変更しません。

## Linux での起動

AppImage は Ubuntu 22.04 x86_64 でビルドしています。デスクトップセッションで最新の WebKitGTK 4.1 と GTK 3 を用意します。Ubuntu 22.04 では、ZIP から取り出した AppImage を自分が書き込めるフォルダに置き、`voice-live-comment.AppImage` に名前を変えてから、そのフォルダで次の手順を実行します。[FUSE のエラーが出る場合](https://docs.appimage.org/user-guide/troubleshooting/fuse.html)は Ubuntu 22.04 では `libfuse2`、24.04 では `libfuse2t64` を追加してください。

```bash
sudo apt update
sudo apt install libwebkit2gtk-4.1-0 libgtk-3-0
chmod +x voice-live-comment.AppImage
./voice-live-comment.AppImage
```

- **マイク**　デスクトップのサウンド設定で入力デバイスを有効にします。PulseAudio または互換の音声サーバーを使う場合は `gstreamer1.0-pulseaudio` を用意します。アプリは起動時にデバイスを確認します。「マイク」の横にある「更新」で再取得できます。音声認識には選択したサービスの API キーが必要です。
- **読み上げ**　`sudo apt install espeak` で eSpeak を用意します。アプリは `PATH` 上の `espeak` を呼び出し、既定の音声で読み上げます。Ubuntu 標準の eSpeak には日本語音声がありません。
- **専用 Chrome**　[Google Chrome の 64 ビット DEB](https://www.google.com/chrome/) をインストールします。アプリは `/usr/bin/google-chrome` または `/opt/google/chrome/google-chrome` を使い、専用プロファイルで接続します。
- **認識の開始・停止**　アプリ内のボタンを使えます。X11 でグローバルショートカットを登録できた場合は `Ctrl + Shift + 9` も使えます。

## 更新

「リリースページを開く」や「更新して再起動」を使っていた版からの初回更新は、下記の移行ガイドに従って手動で行います。

### Homebrew で更新する

Homebrew でインストールした場合は、アプリを終了してからターミナルで次のコマンドを実行します。

```sh
brew update
brew upgrade --cask mizucopo/tap/voice-live-comment
```

### アプリから配布 ZIP を保存する

新しい版がある場合は、配信接続・音声認識・コメント送信などの作業が終わってから更新画面が開きます。手動で確認するには設定の末尾にあるバージョンを選びます。「ダウンロード」で ZIP を保存し、旧版を終了してから展開した新版を起動します。

![更新画面。左に「あとで」、右に「このバージョンはスキップ」と「ダウンロード」](images/voice-live-comment-update.png)

現行フロントエンドをオフラインで撮影した更新画面です。表示中の更新候補 9.9.9 はサンプルです。

## 関連文書

- [旧版からの移行ガイド](migration.md)
- [更新画面と配布 ZIP の保存](tauri-updater.md)
