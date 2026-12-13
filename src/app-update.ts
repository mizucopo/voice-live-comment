import { invoke } from "@tauri-apps/api/core";

type AppUpdate = {
  currentVersion: string;
  version: string;
  action: "openReleasePage" | "install";
  macosLaunchApproval: boolean;
};

export function initializeAppUpdateDialog(
  dialog: HTMLDialogElement,
  canOfferUpdate: () => boolean,
  finishPendingSettings: () => Promise<void>,
): () => void {
  const currentVersion = dialog.querySelector<HTMLElement>("#app-update-current-version")!;
  const newVersion = dialog.querySelector<HTMLElement>("#app-update-new-version")!;
  const approvalNotice = dialog.querySelector<HTMLElement>("#app-update-launch-approval")!;
  const feedback = dialog.querySelector<HTMLElement>("#app-update-feedback")!;
  const close = dialog.querySelector<HTMLButtonElement>("#app-update-close")!;
  const later = dialog.querySelector<HTMLButtonElement>("#app-update-later")!;
  const skip = dialog.querySelector<HTMLButtonElement>("#app-update-skip")!;
  const primary = dialog.querySelector<HTMLButtonElement>("#app-update-primary")!;

  let update: AppUpdate | null = null;
  let offered = false;
  let working = false;

  function offer(): void {
    if (!update || offered || !dialog.isConnected || !canOfferUpdate()) return;
    currentVersion.textContent = update.currentVersion;
    newVersion.textContent = update.version;
    if (update.action === "openReleasePage") primary.textContent = "リリースページを開く";
    showFeedback("");
    offered = true;
    dialog.showModal();
  }

  function showFeedback(message: string, error = false): void {
    approvalNotice.hidden = error || !update?.macosLaunchApproval;
    feedback.dataset.error = String(error);
    feedback.textContent = message;
    feedback.hidden = !message;
  }

  function setWorking(value: boolean): void {
    working = value;
    close.disabled = later.disabled = skip.disabled = primary.disabled = value;
  }

  function dismiss(): void {
    if (!working) dialog.close();
  }

  close.addEventListener("click", dismiss);
  later.addEventListener("click", dismiss);
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    dismiss();
  });

  async function dismissOnSuccess(
    command: "skip_app_update" | "open_app_release_page",
    errorMessage: string,
  ): Promise<void> {
    if (!update || !dialog.open || working) return;
    setWorking(true);
    showFeedback("");
    try {
      await invoke(command, { version: update.version });
      dialog.close();
    } catch {
      showFeedback(errorMessage, true);
    } finally {
      setWorking(false);
    }
  }

  skip.addEventListener("click", () =>
    dismissOnSuccess(
      "skip_app_update",
      "スキップするバージョンを保存できませんでした。もう一度お試しください。",
    ),
  );

  primary.addEventListener("click", async () => {
    if (update?.action === "openReleasePage") {
      return dismissOnSuccess(
        "open_app_release_page",
        "リリースページを開けませんでした。もう一度お試しください。",
      );
    }
    if (!update || !dialog.open || working) return;
    if (!canOfferUpdate()) {
      showFeedback("配信接続、音声認識、コメントの送信が終わってから更新してください。", true);
      return;
    }
    setWorking(true);
    showFeedback("アップデートを準備しています…");
    try {
      await finishPendingSettings();
      showFeedback("アップデートを取得しています…");
      const relaunchScheduled = await invoke<boolean>("install_app_update", {
        version: update.version,
      });
      if (relaunchScheduled === false) {
        showFeedback(
          "更新が完了しました。アプリを終了し、アプリケーションから開き直してください。",
        );
        setWorking(false);
        primary.disabled = skip.disabled = true;
        close.focus();
        return;
      }
      showFeedback("再起動しています…");
    } catch (error) {
      showFeedback(
        typeof error === "string" ? error : "アップデートを適用できませんでした。",
        true,
      );
      setWorking(false);
      primary.focus();
    }
  });

  void invoke<AppUpdate | null>("check_app_update")
    .then((available) => {
      update = available;
      offer();
    })
    .catch(() => undefined);

  return offer;
}
