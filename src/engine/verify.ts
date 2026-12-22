/** Acceptance checks from the design document. */

import { OUT_SR } from "./config";
import type { Arrangement } from "./arrange";

export interface RenderCheck {
  expected_seconds: number;
  actual_seconds: number;
  length_ok: boolean;
  tail_peak: number;
  tail_mute_ok: boolean;
  peak: number;
  non_silent: boolean;
}

export function checkRender(
  samples: Float32Array,
  arrangement: Arrangement,
  sr: number = OUT_SR,
  loops = 0,
): RenderCheck {
  const frameRate = arrangement.preset.frameRate;
  const expected =
    loops > 0
      ? (arrangement.frameCount + loops * (arrangement.loopEnd - arrangement.loopStart)) / frameRate
      : arrangement.frameCount / frameRate;
  const actual = samples.length / sr;
  const tailLength = Math.round(sr / frameRate);
  const tail = samples.slice(Math.max(0, samples.length - tailLength));
  let tailPeak = 0;
  for (const value of tail) tailPeak = Math.max(tailPeak, Math.abs(value));
  let peak = 0;
  for (const value of samples) peak = Math.max(peak, Math.abs(value));
  return {
    expected_seconds: Number(expected.toFixed(4)),
    actual_seconds: Number(actual.toFixed(4)),
    length_ok: Math.abs(expected - actual) <= 1 / frameRate + 1e-6,
    tail_peak: Number(tailPeak.toFixed(5)),
    tail_mute_ok: tailPeak < 0.02,
    peak: Number(peak.toFixed(4)),
    non_silent: peak > 0.01,
  };
}