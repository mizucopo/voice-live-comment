import { listen } from "@tauri-apps/api/event";

const LIGHT_MS = 200;
const GAP_MS = 160;

export function initializeScoreLamp(lamp: HTMLElement): void {
  let pending = 0;
  let timer: number | undefined;

  function blinkNext(): void {
    if (pending === 0) {
      timer = undefined;
      return;
    }
    pending--;
    lamp.dataset.lit = "true";
    timer = window.setTimeout(() => {
      lamp.dataset.lit = "false";
      // Keep the gap even if the next request arrives just after the light goes out.
      timer = window.setTimeout(blinkNext, GAP_MS);
    }, LIGHT_MS);
  }

  const listener = listen(
    "score-request-sent",
    () => {
      pending++;
      if (timer === undefined) blinkNext();
    },
    { target: "main" },
  ).catch(() => undefined);
  window.addEventListener(
    "pagehide",
    () => {
      void listener.then((unlisten) => unlisten?.()).catch(() => undefined);
      window.clearTimeout(timer);
      lamp.dataset.lit = "false";
    },
    { once: true },
  );
}
