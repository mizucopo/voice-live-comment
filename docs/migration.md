# 旧版からの移行ガイド

[Chrome 拡張機能版](#chrome-拡張機能版からデスクトップアプリへ) · [Windows](#windows) · [Linux の旧 ZIP 版](#linux-の旧-zip-版から-appimage-へ) · [macOS・Linux の署名鍵](#macos-と-linux-の更新署名鍵の切り替え) · [音声認識と採点](#音声認識と採点の再設定)

移行後は [README のアップデート手順](../README.md#アップデート)で更新できます。公開済みの旧版は [GitHub Releases](https://github.com/mizucopo/voice-live-comment/releases) の各リリースページから取得できます。

## Chrome 拡張機能版からデスクトップアプリへ

1. 使用中の API キーと必要な認識設定を確認し、Chrome の拡張機能一覧から旧版を削除します。
2. [デスクトップアプリをインストール](../README.md#インストール)し、「API設定」にキーを入力し直します。必要な[音声認識の設定](settings.md#音声認識)もアプリに入力し直してください。

## Windows

### 5.0.0 より前の ZIP 版からの更新

5.0.0 より前の ZIP 版には「リリースページを開く」が表示されないため、GitHub Releases から直接 ZIP をダウンロードします。

1. **4.1.0 より前の版から更新する場合**は、使う API キーをパスワード管理アプリなどから再入力できることを確認します。
2. Voice Live Comment を終了し、[最新版の Windows 用 ZIP](https://github.com/mizucopo/voice-live-comment/releases/latest) を新しいフォルダに展開して `voice-live-comment.exe` を起動します。
3. **4.1.0 より前の版から更新した場合**は、「API設定」で必要なキーを入力し直し、使う API ごとに[疎通テスト](settings.md#api-の疎通テストと保存)を実行します。

4.1.0 から、資格情報マネージャーに API キーを用途別に保存します。新版は旧版がまとめて保存した項目を読み取らず、削除もしません。旧版にしか保存していないキーは未設定になります。

**4.1.0 より前の版に戻す場合**も、切り替える前にキーを再入力できることを確認してアプリを終了します。旧版は新版のキーを読み取れず、新版で変更・削除したキーも以前の値で残っている場合があります。旧版の利用前に設定を確認し、不要なキーは削除してください。必要なキーは入れ直して疎通テストを実行します。

### 旧インストーラー版から ZIP 版へ

旧インストーラー版からはアプリ内で更新できません。最初の 1 回は手動で切り替えます。

1. 旧版を終了し、[最新版](https://github.com/mizucopo/voice-live-comment/releases/latest)からお使いの PC に合う Windows 用 ZIP をダウンロードします。
2. 旧版のインストール先とは別のフォルダに展開し、同じ Windows ユーザーで新しい `voice-live-comment.exe` を開きます。
3. 設定と専用 Chrome のログイン状態を確認し、ショートカットのリンク先を新しい実行ファイルに変更します。

旧版をアンインストールする場合は、**アプリのデータを削除するオプションを選ばないでください**。

## Linux の旧 ZIP 版から AppImage へ

1. 旧版を終了し、[最新版](https://github.com/mizucopo/voice-live-comment/releases/latest)から Linux x86_64 用の AppImage をダウンロードします。
2. 旧 ZIP を展開した場所とは別の、書き込み可能なフォルダに AppImage を保存します。
3. [Linux での起動手順](../README.md#linux-での起動)に従って実行権限を付け、旧版と同じユーザーで起動して設定を確認します。以降はこの AppImage を使います。

## macOS と Linux の更新署名鍵の切り替え

macOS ARM64 の ZIP 版・Homebrew 版、Linux x86_64 の AppImage で **5.3.0 以前**をお使いの方が対象です。

Homebrew で 3.16.1 より前の版をお使いの場合は、初回だけアプリを終了し、`brew update` の後に `brew upgrade --cask voice-live-comment` を実行して対応版へ更新します。

### 移行版が案内された場合

[移行版 5.3.1](https://github.com/mizucopo/voice-live-comment/releases/tag/5.3.1) が表示されたら「更新して再起動」を選びます。5.3.1 を経由すると、新しい署名鍵で配布される版をアプリ内で検証できます。

### 手動で更新する場合

移行版 5.3.1 を飛ばして新しい版の署名を検証できない場合や、アプリ内更新に対応していない旧版をお使いの場合は、アプリを終了してから手動で更新します。

- **macOS の ZIP 版**は[最新版の ZIP](https://github.com/mizucopo/voice-live-comment/releases/latest) を展開し、[インストール手順](../README.md#インストール)に従ってアプリを入れ替えます。
- **macOS の Homebrew 版**は `brew upgrade --cask voice-live-comment` を実行します。
- **Linux** は[最新版の AppImage](https://github.com/mizucopo/voice-live-comment/releases/latest) を保存し、[Linux での起動手順](../README.md#linux-での起動)に従って起動します。

## 音声認識と採点の再設定

- **Gemini Decision 1 を選んでいた場合**は、更新後に自動で Gemini Decision 2 に切り替わります。API キー、採点基準、絞り込みのオン・オフとしきい値はそのままです。同じコメントでも得点や読み上げ順が変わることがあります。
- **旧 Google Cloud STT を選んでいた場合**は、Gemini の API キーで Gemini Transcribe Live 1 の疎通テストを実行し、「音声認識の詳細設定」で音声認識エンジンを選び直してください。
- **TypeSafe / OpenJev を使っていた場合、またはエンジンの選択が保存されていない場合**は、採点基準を引き継ぎ、Gemini Decision 2 を候補として表示します。以前の疎通結果が残っていても絞り込みは OFF になります。次の手順で再設定するまで配信コメントは採点に送りません。
  1. 「API設定」の「採点API」で Gemini Decision 2 または GPT-6 Luna Decisions を選びます。Gemini の共用キーは「音声認識API」、OpenAI のキーは「採点API」で登録します。
  2. 選んだエンジンのプラグボタンで疎通テストを実行します。両方を使う場合は、エンジンごとにテストしてください。
  3. 合格後、「読み上げ設定」で「混雑時のみスコアで絞る」を ON にします。
- **すでに Gemini または GPT を選択していた場合**は、キー、疎通結果、絞り込みの設定を引き継ぎます。
- **旧版に戻す場合**に備えて、独自の接続先・モデル・認証方式は更新前に控えてください。新版では旧エンジンの接続設定を保存せず、旧キーを使用しません。旧版に戻したら、必要に応じて接続設定とキーを再入力してください。
