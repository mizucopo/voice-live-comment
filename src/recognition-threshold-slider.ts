import {
  formatRecognitionVolumeThreshold,
  MAX_RECOGNITION_VOLUME_THRESHOLD,
  normalizeRecognitionVolumeThreshold,
  RECOGNITION_VOLUME_THRESHOLD_STEP,
  thresholdFromDisplay,
} from "./recognition-volume-gate.js";

const METER_DISPLAY_GAIN = 100;
const METER_DISPLAY_SCALE = Math.log1p(METER_DISPLAY_GAIN);

export function meterLevel(rms: number): number {
  if (!Number.isFinite(rms) || rms <= 0) return 0;
  return Math.log1p(Math.min(rms, 1) * METER_DISPLAY_GAIN) / METER_DISPLAY_SCALE;
}

function thresholdAtLevel(level: number): number {
  return Math.expm1(level * METER_DISPLAY_SCALE) / METER_DISPLAY_GAIN;
}

function dragScale(width: number) {
  // Switch to one pixel per step where the slope of the log meter falls below
  // that spacing. Keep the meter itself unchanged so it still matches the audio.
  const step = RECOGNITION_VOLUME_THRESHOLD_STEP;
  const boundary = Math.max(0, (width * step) / METER_DISPLAY_SCALE - 1 / METER_DISPLAY_GAIN);
  const boundaryX = meterLevel(boundary) * width;
  return {
    position: (rms: number) =>
      rms <= boundary ? meterLevel(rms) * width : boundaryX + (rms - boundary) / step,
    threshold: (x: number) =>
      x <= boundaryX ? thresholdAtLevel(x / width) : boundary + (x - boundaryX) * step,
  };
}

export class RecognitionThresholdSlider {
  private drag: { pointerId: number; thresholdAt: (clientX: number) => number } | undefined;
  private saved = 0;
  private committed = 0;
  private revision = 0;
  private pending = Promise.resolve();

  constructor(
    private readonly input: HTMLInputElement,
    private readonly marker: HTMLElement,
    private readonly status: HTMLElement,
    private readonly save: (value: number) => Promise<unknown>,
  ) {
    this.saved = this.committed = this.value;
    this.render();
    input.addEventListener("input", () => this.render());
    input.addEventListener("change", () => {
      if (!this.drag) this.commit();
    });
    input.addEventListener("pointerdown", (event) => this.beginDrag(event));
    input.addEventListener("pointermove", (event) => this.moveDrag(event));
    input.addEventListener("pointerup", (event) => {
      if (event.pointerId !== this.drag?.pointerId) return;
      this.endDrag();
      this.commit();
    });
    for (const type of ["pointercancel", "lostpointercapture"]) {
      input.addEventListener(type, (event) => {
        if ((event as PointerEvent).pointerId === this.drag?.pointerId) this.cancelDrag();
      });
    }
  }

  get value(): number {
    return thresholdFromDisplay(this.input.valueAsNumber);
  }

  setValue(value: string): void {
    this.saved = this.committed = normalizeRecognitionVolumeThreshold(Number.parseFloat(value));
    this.showValue(this.saved);
    this.status.hidden = true;
  }

  finishPendingSave(): Promise<void> {
    this.cancelDrag();
    return this.pending;
  }

  private showValue(value: number): void {
    this.input.value = formatRecognitionVolumeThreshold(value);
    this.render();
  }

  private render(): void {
    const value = this.value;
    const text = value === 0 ? "0.00（無効）" : this.input.valueAsNumber.toFixed(2);
    this.input.setAttribute("aria-valuetext", text);
    this.marker.style.setProperty("--threshold-position", `${String(meterLevel(value) * 100)}%`);
    this.marker.dataset.value = text;
    this.marker.dataset.disabled = String(value === 0);
  }

  private beginDrag(event: PointerEvent): void {
    if (event.button !== 0 || this.drag) return;
    const { left, width } = this.input.getBoundingClientRect();
    if (width <= 0) return;
    event.preventDefault();
    this.input.focus({ preventScroll: true });
    this.input.setPointerCapture(event.pointerId);
    const x = event.clientX - left;
    const onThumb = Math.abs(x - meterLevel(this.value) * width) <= 8;
    const rms = onThumb ? this.value : thresholdAtLevel(x / width);
    const scale = dragScale(width);
    const start = scale.position(Math.min(MAX_RECOGNITION_VOLUME_THRESHOLD, Math.max(0, rms)));
    const origin = event.clientX;
    this.drag = {
      pointerId: event.pointerId,
      thresholdAt: (clientX) => scale.threshold(start + (clientX - origin)),
    };
    this.input.dataset.dragging = "true";
    this.moveDrag(event);
  }

  private moveDrag(event: PointerEvent): void {
    if (event.pointerId !== this.drag?.pointerId) return;
    const rms = this.drag.thresholdAt(event.clientX);
    const snapped =
      Math.round(rms / RECOGNITION_VOLUME_THRESHOLD_STEP) * RECOGNITION_VOLUME_THRESHOLD_STEP;
    this.showValue(snapped);
  }

  private endDrag(): void {
    const pointerId = this.drag?.pointerId;
    this.drag = undefined;
    delete this.input.dataset.dragging;
    if (pointerId !== undefined && this.input.hasPointerCapture(pointerId)) {
      this.input.releasePointerCapture(pointerId);
    }
  }

  private cancelDrag(): void {
    if (!this.drag) return;
    this.endDrag();
    this.showValue(this.committed);
  }

  private commit(): void {
    const value = this.value;
    if (value === this.committed) return;
    this.committed = value;
    const revision = ++this.revision;
    this.status.hidden = true;
    this.pending = this.pending.then(async () => {
      try {
        await this.save(value);
        this.saved = value;
      } catch {
        if (revision !== this.revision) return;
        this.committed = this.saved;
        if (!this.drag) this.showValue(this.saved);
        this.status.textContent = "認識音量しきい値を保存できませんでした。";
        this.status.hidden = false;
      }
    });
  }
}
