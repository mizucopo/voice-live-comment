import { invoke } from "@tauri-apps/api/core";
import { createUpdateDialog } from "./lib/update-dialog.js";

type AppUpdate = {
  currentVersion: string;
  version: string;
  action: "openReleasePage" | "install";
  macosLaunchApproval: boolean;
};

function updateMessage(message: string): string {
  switch (message) {
    case "更新後に macOS が起動を止めた場合は、配布元を確認してから {appName} の起動を許可してください。":
      return "更新後に macOS が開発元を確認できず起動を保留しても、新版はインストール済みです。配布元を信頼できる場合のみ、「システム設定」→「プライバシーとセキュリティ」で {appName} の「このまま開く」を選んでください。";
    case "スキップするバージョンを保存できませんでした。":
      return message + "もう一度お試しください。";
    default:
      return message;
  }
}

export function initializeAppUpdateDialog(
  isBusy: () => boolean,
  finishPendingSettings: () => Promise<void>,
): () => void {
  let refresh: (() => void) | undefined;

  void invoke<AppUpdate | null>("check_app_update")
    .then((update) => {
      if (!update) return;
      const { currentVersion, version, action, macosLaunchApproval } = update;
      const openReleasePage = action === "openReleasePage";
      refresh = createUpdateDialog({
        currentVersion,
        version,
        macosLaunchApproval,
        isBusy,
        translate: updateMessage,
        onDismiss: () => {
          refresh = undefined;
        },
        onSkip: () => invoke<void>("skip_app_update", { version }),
        ...(openReleasePage && {
          primaryLabel: "リリースページを開く",
          formatError: () => "リリースページを開けませんでした。もう一度お試しください。",
        }),
        async onPrimary({ progress, interrupted }) {
          if (openReleasePage) {
            await invoke("open_app_release_page", { version });
            return "dismiss";
          }

          progress("アップデートを準備しています…");
          await finishPendingSettings();
          if (interrupted()) {
            progress(
              "作業が始まったため更新を保留しました。もう一度「更新して再起動」を選んでください。",
            );
            return;
          }

          progress("アップデートを取得しています…");
          const relaunchScheduled = await invoke<boolean>("install_app_update", { version });
          if (relaunchScheduled === false) {
            progress(
              "更新が完了しました。アプリを終了し、アプリケーションから開き直してください。",
            );
            return "closeOnly";
          }
          progress("再起動しています…");
          return "restarting";
        },
      });
    })
    .catch(() => undefined);

  return () => refresh?.();
}
