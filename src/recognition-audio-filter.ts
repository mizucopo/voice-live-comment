import { calculateRms, DEFAULT_PCM_SAMPLE_RATE } from "./recognition-volume-gate.js";

const HIGH_PASS_CUTOFF_HZ = 75;
const HIGH_PASS_DECAY = Math.exp((-2 * Math.PI * HIGH_PASS_CUTOFF_HZ) / DEFAULT_PCM_SAMPLE_RATE);
const NOISE_EXPANSION_LIMIT_RMS = 0.008;
const MIN_NOISE_GAIN = 0.25;
const GAIN_RAMP_SAMPLES = DEFAULT_PCM_SAMPLE_RATE * 0.005;

export class RecognitionAudioFilter {
  private previousInput = 0;
  private previousOutput = 0;
  private gain = 1;

  process(frame: Float32Array): void {
    // Remove DC and low-frequency rumble before estimating the noise level.
    for (let index = 0; index < frame.length; index++) {
      const input = frame[index] ?? 0;
      const output = HIGH_PASS_DECAY * (this.previousOutput + input - this.previousInput);
      frame[index] = output;
      this.previousInput = input;
      this.previousOutput = output;
    }
    if (!frame.length) return;

    // Downward expansion attenuates quiet noise without zeroing out measured samples.
    const target = Math.min(
      1,
      Math.max(MIN_NOISE_GAIN, calculateRms(frame) / NOISE_EXPANSION_LIMIT_RMS),
    );
    const ramp = Math.min(GAIN_RAMP_SAMPLES, frame.length);
    const step = (target - this.gain) / ramp;
    for (let index = 0; index < ramp; index++) {
      this.gain += step;
      frame[index] = (frame[index] ?? 0) * this.gain;
    }
    for (let index = ramp; index < frame.length; index++) {
      frame[index] = (frame[index] ?? 0) * target;
    }
    this.gain = target;
  }
}
