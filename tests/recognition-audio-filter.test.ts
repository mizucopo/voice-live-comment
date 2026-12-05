import { describe, expect, it } from "vitest";
import { RecognitionAudioFilter } from "../src/recognition-audio-filter.js";
import { calculateRms, DEFAULT_PCM_SAMPLE_RATE } from "../src/recognition-volume-gate.js";

function tone(frequency: number, amplitude: number): Float32Array<ArrayBuffer> {
  return Float32Array.from(
    { length: DEFAULT_PCM_SAMPLE_RATE },
    (_, index) => amplitude * Math.sin((2 * Math.PI * frequency * index) / DEFAULT_PCM_SAMPLE_RATE),
  );
}

describe("RecognitionAudioFilter", () => {
  it("音声帯域を保ちながら低周波と小さなノイズを減衰させる", () => {
    const voice = tone(1000, 0.2);
    const rumble = tone(20, 0.2);
    const quiet = tone(1000, 0.002);
    const voiceRms = calculateRms(voice);
    const quietRms = calculateRms(quiet);
    for (const frame of [voice, rumble, quiet]) new RecognitionAudioFilter().process(frame);

    expect(calculateRms(voice)).toBeGreaterThan(voiceRms * 0.9);
    expect(calculateRms(rumble)).toBeLessThan(voiceRms * 0.3);
    expect(calculateRms(quiet)).toBeLessThan(quietRms * 0.35);
    expect(calculateRms(quiet)).toBeGreaterThan(0);
  });

  it("発話の後に無音の入力が続くとゼロ付近へ戻る", () => {
    const filter = new RecognitionAudioFilter();
    filter.process(tone(1000, 0.2));
    const silence = new Float32Array(1600);
    filter.process(silence);
    expect(calculateRms(silence.subarray(800))).toBeLessThan(0.000001);
  });
});
