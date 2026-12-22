/** Percussion onset classification (kick / snare / hat) from band ratios. */

import { makeNote, type Note } from "./score";

function percentile(values: Float32Array, fraction: number): number {
  if (!values.length) return 0;
  const sorted = Float32Array.from(values).sort();
  const index = Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * fraction)));
  return sorted[index];
}

export function extractPercussion(
  magnitude: Float32Array,
  frames: number,
  bins: number,
  sr: number,
  nFft: number,
  hop: number,
  onsetFrames: number[],
  duration: number,
): Note[] {
  if (frames === 0 || bins === 0 || onsetFrames.length === 0) return [];
  const lowFlags = new Uint8Array(bins);
  const highFlags = new Uint8Array(bins);
  for (let bin = 0; bin < bins; bin += 1) {
    const frequency = (bin * sr) / nFft;
    lowFlags[bin] = frequency < 180 ? 1 : 0;
    highFlags[bin] = frequency >= 2000 ? 1 : 0;
  }
  const totalPower = new Float64Array(frames);
  const lowPower = new Float64Array(frames);
  const highPower = new Float64Array(frames);
  for (let frame = 0; frame < frames; frame += 1) {
    const base = frame * bins;
    let total = 0;
    let low = 0;
    let high = 0;
    for (let bin = 0; bin < bins; bin += 1) {
      const value = magnitude[base + bin];
      const power = value * value;
      total += power;
      if (lowFlags[bin]) low += power;
      if (highFlags[bin]) high += power;
    }
    totalPower[frame] = total;
    lowPower[frame] = low;
    highPower[frame] = high;
  }
  const flux = new Float32Array(frames);
  let previous = 0;
  for (let frame = 0; frame < frames; frame += 1) {
    flux[frame] = Math.max(0, totalPower[frame] - previous);
    previous = totalPower[frame];
  }
  const fluxScale = Math.max(1e-9, percentile(flux, 0.95));
  const lowRatio = new Float64Array(frames);
  const highRatio = new Float64Array(frames);
  for (let frame = 0; frame < frames; frame += 1) {
    const total = Math.max(totalPower[frame], 1e-9);
    lowRatio[frame] = lowPower[frame] / total;
    highRatio[frame] = highPower[frame] / total;
  }

  const notes: Note[] = [];
  let lastTime = -1;
  for (const rawFrame of onsetFrames) {
    const frame = Math.max(0, Math.min(frames - 1, rawFrame));
    const t = (frame * hop) / sr;
    if (t > duration) break;
    if (t - lastTime < 0.085) continue;
    const strength = flux[frame] / fluxScale;
    if (strength < 0.02) continue;
    let pitch = 38;
    if (lowRatio[frame] > 0.5) pitch = 36;
    else if (highRatio[frame] > 0.34) pitch = 42;
    const velocity = Math.round(Math.min(127, Math.max(30, 45 + 70 * strength)));
    const length = pitch !== 36 ? 0.055 : 0.075;
    notes.push(
      makeNote({
        pitch,
        start: Math.max(0, t),
        end: duration ? Math.min(duration, t + length) : t + length,
        velocity,
        role: "percussion",
        confidence: 0.6,
        source: "auto",
      }),
    );
    lastTime = t;
  }
  return notes;
}