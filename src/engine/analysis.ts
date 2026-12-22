/** Analysis primitives: STFT, harmonic salience, chroma, onsets and beats. */

import { ANALYSIS_HOP, ANALYSIS_NFFT, ANALYSIS_SR, midiToHz } from "./config";
import { FFT } from "./fft";

export const PITCHES = Int16Array.from({ length: 88 }, (_, index) => 21 + index);
export const PITCH_COUNT = PITCHES.length;

export interface Analysis {
  sr: number;
  hop: number;
  nFft: number;
  frames: number;
  bins: number;
  duration: number;
  frameDt: number;
  magnitude: Float32Array;
  salience: Float32Array;
  chroma: Float32Array;
  bassChroma: Float32Array;
  onsetEnv: Float32Array;
  onsetFrames: number[];
  tempo: number;
  beats: number[];
}

interface SparseRow {
  bins: Int32Array;
  weights: Float32Array;
}

function hannPeriodic(n: number): Float64Array {
  const window = new Float64Array(n);
  for (let i = 0; i < n; i += 1) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
  return window;
}

export function stftMagnitude(
  samples: Float32Array,
  sr: number,
  nFft: number = ANALYSIS_NFFT,
  hop: number = ANALYSIS_HOP,
): { magnitude: Float32Array; frames: number; bins: number } {
  const bins = (nFft >> 1) + 1;
  const frames = 1 + Math.floor(samples.length / hop);
  const padded = new Float32Array(samples.length + nFft);
  const pad = nFft >> 1;
  padded.set(samples, pad);

  const fft = new FFT(nFft);
  const window = hannPeriodic(nFft);
  const re = new Float64Array(nFft);
  const im = new Float64Array(nFft);
  const magnitude = new Float32Array(frames * bins);
  void sr;

  for (let frame = 0; frame < frames; frame += 1) {
    const start = frame * hop;
    for (let i = 0; i < nFft; i += 1) {
      re[i] = padded[start + i] * window[i];
      im[i] = 0;
    }
    fft.transform(re, im);
    const out = frame * bins;
    for (let bin = 0; bin < bins; bin += 1) {
      magnitude[out + bin] = Math.hypot(re[bin], im[bin]);
    }
  }
  return { magnitude, frames, bins };
}

export function buildHarmonicSparse(
  sr: number,
  nFft: number,
  pitches: Int16Array = PITCHES,
  harmonics = 8,
  sigmaSemitones = 0.45,
): SparseRow[] {
  const bins = (nFft >> 1) + 1;
  const nyquist = sr / 2;
  const rows: SparseRow[] = [];
  for (const pitch of pitches) {
    const f0 = midiToHz(pitch);
    const accumulated = new Map<number, number>();
    let weightSum = 0;
    for (let h = 1; h <= harmonics; h += 1) {
      const fh = f0 * h;
      if (fh >= nyquist * 0.98) break;
      const weight = h ** -0.75;
      const center = (fh * nFft) / sr;
      const sigma = Math.max(0.9, center * (2 ** (sigmaSemitones / 12) - 1));
      const lo = Math.max(0, Math.floor(center - 3 * sigma));
      const hi = Math.min(bins - 1, Math.ceil(center + 3 * sigma));
      for (let bin = lo; bin <= hi; bin += 1) {
        const value = weight * Math.exp(-0.5 * ((bin - center) / sigma) ** 2);
        accumulated.set(bin, (accumulated.get(bin) ?? 0) + value);
      }
      weightSum += weight;
    }
    const entries = [...accumulated.entries()].sort((a, b) => a[0] - b[0]);
    const sortedBins = Int32Array.from(entries, (entry) => entry[0]);
    const sortedWeights = Float32Array.from(entries, (entry) =>
      weightSum > 0 ? entry[1] / weightSum : 0,
    );
    rows.push({ bins: sortedBins, weights: sortedWeights });
  }
  return rows;
}

export function computeSalience(
  magnitude: Float32Array,
  frames: number,
  bins: number,
  rows: SparseRow[],
  pitchCount: number,
): Float32Array {
  const raw = new Float32Array(frames * pitchCount);
  for (let frame = 0; frame < frames; frame += 1) {
    const base = frame * bins;
    for (let p = 0; p < pitchCount; p += 1) {
      const row = rows[p];
      let sum = 0;
      for (let k = 0; k < row.bins.length; k += 1) {
        sum += row.weights[k] * magnitude[base + row.bins[k]];
      }
      raw[frame * pitchCount + p] = sum;
    }
  }

  // 3-frame median filter across time, as in the reference implementation.
  const filtered = new Float32Array(frames * pitchCount);
  for (let frame = 0; frame < frames; frame += 1) {
    const previous = Math.max(0, frame - 1) * pitchCount;
    const next = Math.min(frames - 1, frame + 1) * pitchCount;
    const currentBase = frame * pitchCount;
    const current = currentBase;
    for (let p = 0; p < pitchCount; p += 1) {
      const a = raw[previous + p];
      const b = raw[current + p];
      const c = raw[next + p];
      filtered[currentBase + p] = Math.max(Math.min(a, b), Math.min(Math.max(a, b), c));
    }
  }

  // Normalise each frame to its own maximum.
  for (let frame = 0; frame < frames; frame += 1) {
    const base = frame * pitchCount;
    let peak = 0;
    for (let p = 0; p < pitchCount; p += 1) peak = Math.max(peak, filtered[base + p]);
    if (peak > 0) {
      for (let p = 0; p < pitchCount; p += 1) filtered[base + p] /= peak;
    }
  }
  return filtered;
}

export function computeChroma(
  magnitude: Float32Array,
  frames: number,
  bins: number,
  sr: number,
  nFft: number,
): Float32Array {
  const chroma = new Float32Array(frames * 12);
  const binPitchClass = new Int8Array(bins).fill(-1);
  const binWeight = new Float32Array(bins);
  const fMin = 65.4; // C2
  const fMax = 5232.0; // ~C8
  for (let bin = 1; bin < bins; bin += 1) {
    const frequency = (bin * sr) / nFft;
    if (frequency < fMin || frequency > fMax) continue;
    const midi = 69 + 12 * Math.log2(frequency / 440);
    const pitchClass = ((Math.round(midi) % 12) + 12) % 12;
    binPitchClass[bin] = pitchClass;
    const cents = Math.abs(midi - Math.round(midi));
    binWeight[bin] = Math.exp(-0.5 * (cents / 0.35) ** 2);
  }

  for (let frame = 0; frame < frames; frame += 1) {
    const out = frame * 12;
    const base = frame * bins;
    for (let bin = 1; bin < bins; bin += 1) {
      const pc = binPitchClass[bin];
      if (pc < 0) continue;
      const value = magnitude[base + bin];
      chroma[out + pc] += value * value * binWeight[bin];
    }
    let norm = 0;
    for (let pc = 0; pc < 12; pc += 1) norm += chroma[out + pc] * chroma[out + pc];
    norm = Math.sqrt(norm);
    if (norm > 1e-9) {
      for (let pc = 0; pc < 12; pc += 1) chroma[out + pc] /= norm;
    }
  }
  return chroma;
}

export function computeBassChroma(
  salience: Float32Array,
  frames: number,
  pitches: Int16Array = PITCHES,
  low = 28,
  high = 55,
): Float32Array {
  const chroma = new Float32Array(frames * 12);
  const pitchCount = pitches.length;
  for (let frame = 0; frame < frames; frame += 1) {
    const base = frame * pitchCount;
    for (let p = 0; p < pitchCount; p += 1) {
      const pitch = pitches[p];
      if (pitch < low || pitch > high) continue;
      chroma[frame * 12 + (((pitch % 12) + 12) % 12)] += salience[base + p];
    }
    let norm = 0;
    for (let pc = 0; pc < 12; pc += 1) norm += chroma[frame * 12 + pc] ** 2;
    norm = Math.sqrt(norm);
    if (norm > 1e-9) {
      for (let pc = 0; pc < 12; pc += 1) chroma[frame * 12 + pc] /= norm;
    }
  }
  return chroma;
}

interface Band {
  lo: number;
  hi: number;
}

function makeBands(sr: number, nFft: number, count = 48): Band[] {
  const bins = (nFft >> 1) + 1;
  const nyquist = sr / 2;
  const minHz = 30;
  const maxHz = Math.min(8000, nyquist * 0.95);
  const bands: Band[] = [];
  for (let i = 0; i < count; i += 1) {
    const f0 = minHz * (maxHz / minHz) ** (i / count);
    const f1 = minHz * (maxHz / minHz) ** ((i + 1) / count);
    const lo = Math.max(1, Math.floor((f0 * nFft) / sr));
    const hi = Math.min(bins - 1, Math.max(lo, Math.floor((f1 * nFft) / sr)));
    bands.push({ lo, hi });
  }
  return bands;
}

export function computeOnsetEnvelope(
  magnitude: Float32Array,
  frames: number,
  bins: number,
  sr: number,
  nFft: number,
): Float32Array {
  const bands = makeBands(sr, nFft);
  const energy = new Float32Array(bands.length);
  const previous = new Float32Array(bands.length);
  const envelope = new Float32Array(frames);

  for (let frame = 0; frame < frames; frame += 1) {
    const base = frame * bins;
    let flux = 0;
    for (let b = 0; b < bands.length; b += 1) {
      const band = bands[b];
      let sum = 0;
      for (let bin = band.lo; bin <= band.hi; bin += 1) {
        const value = magnitude[base + bin];
        sum += value * value;
      }
      const logEnergy = Math.log1p(1000 * sum);
      const delta = frame === 0 ? 0 : Math.max(0, logEnergy - previous[b]);
      energy[b] = logEnergy;
      flux += delta;
    }
    previous.set(energy);
    envelope[frame] = flux;
  }

  let peak = 0;
  for (const value of envelope) peak = Math.max(peak, value);
  if (peak > 0) {
    for (let i = 0; i < frames; i += 1) envelope[i] /= peak;
  }
  // Frame 0 has no predecessor, so spectral flux would ignore a note that
  // starts at the very beginning. Give it a synthetic onset when signal exists.
  let frameZeroEnergy = 0;
  for (let bin = 0; bin < bins; bin += 1) {
    const value = magnitude[bin];
    frameZeroEnergy += value * value;
  }
  if (frameZeroEnergy > 1e-8) envelope[0] = Math.max(envelope[0], 0.5);
  return envelope;
}

export function detectOnsets(envelope: Float32Array): number[] {
  const frames = envelope.length;
  const onsets: number[] = [];
  const radius = 3;
  const averageRadius = 4;
  let last = -100;
  for (let t = 1; t < frames - 1; t += 1) {
    const value = envelope[t];
    if (value <= envelope[t - 1] || value < envelope[t + 1]) continue;
    if (t - last < 3) continue;
    let localMax = 0;
    for (let i = Math.max(0, t - radius); i <= Math.min(frames - 1, t + radius); i += 1) {
      localMax = Math.max(localMax, envelope[i]);
    }
    if (value < localMax) continue;
    let sum = 0;
    let count = 0;
    for (let i = Math.max(0, t - averageRadius); i <= Math.min(frames - 1, t + averageRadius); i += 1) {
      sum += envelope[i];
      count += 1;
    }
    const threshold = sum / Math.max(1, count) + 0.04;
    if (value < threshold) continue;
    onsets.push(t);
    last = t;
  }
  return onsets;
}

export function estimateTempo(envelope: Float32Array, frameRate: number): number {
  const frames = envelope.length;
  let mean = 0;
  for (const value of envelope) mean += value;
  mean /= Math.max(1, frames);
  const centered = new Float64Array(frames);
  for (let i = 0; i < frames; i += 1) centered[i] = envelope[i] - mean;

  const minLag = Math.max(2, Math.floor((60 * frameRate) / 200));
  const maxLag = Math.min(frames - 2, Math.ceil((60 * frameRate) / 60));
  if (maxLag <= minLag) return 120;

  const ac = new Float64Array(maxLag + 2);
  for (let lag = minLag - 1; lag <= maxLag + 1; lag += 1) {
    if (lag <= 0) continue;
    let sum = 0;
    for (let t = 0; t < frames - lag; t += 1) sum += centered[t] * centered[t + lag];
    ac[lag] = sum / Math.max(1, frames - lag);
  }

  let bestLag = minLag;
  let bestScore = -Infinity;
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    const bpm = (60 * frameRate) / lag;
    const prior = Math.exp(-0.5 * (Math.log2(bpm / 120) / 0.85) ** 2);
    const score = ac[lag] * prior;
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }
  if (!Number.isFinite(bestScore) || bestScore <= 0) return 120;

  const left = ac[bestLag - 1] || 0;
  const middle = ac[bestLag] || 0;
  const right = ac[bestLag + 1] || 0;
  const denominator = left - 2 * middle + right;
  const offset = Math.abs(denominator) > 1e-12 ? (0.5 * (left - right)) / denominator : 0;
  const refinedLag = bestLag + Math.max(-0.5, Math.min(0.5, offset));
  const bpm = (60 * frameRate) / refinedLag;
  return Math.max(40, Math.min(240, bpm));
}

export function trackBeats(
  envelope: Float32Array,
  frameRate: number,
  tempo: number,
): number[] {
  const frames = envelope.length;
  const period = (60 * frameRate) / Math.max(40, tempo);
  if (frames < 4 || period < 2) return [];
  const tightness = 100;
  const score = new Float64Array(frames);
  const back = new Int32Array(frames).fill(-1);
  const minLag = Math.max(1, Math.floor(period / 2));
  const maxLag = Math.min(frames - 1, Math.ceil(period * 2));

  for (let t = 0; t < frames; t += 1) {
    let best = -Infinity;
    let bestPrev = -1;
    for (let lag = minLag; lag <= maxLag; lag += 1) {
      const prev = t - lag;
      if (prev < 0) continue;
      const candidate = score[prev] - tightness * Math.log(lag / period) ** 2;
      if (candidate > best) {
        best = candidate;
        bestPrev = prev;
      }
    }
    if (best > 0) {
      score[t] = envelope[t] + best;
      back[t] = bestPrev;
    } else {
      score[t] = envelope[t];
    }
  }

  let start = 0;
  let bestFinal = -Infinity;
  const from = Math.max(0, frames - Math.ceil(period * 2));
  for (let t = from; t < frames; t += 1) {
    if (score[t] > bestFinal) {
      bestFinal = score[t];
      start = t;
    }
  }
  const beatFrames: number[] = [];
  let cursor = start;
  while (cursor >= 0 && beatFrames.length <= frames) {
    beatFrames.push(cursor);
    cursor = back[cursor];
  }
  beatFrames.reverse();
  return beatFrames.map((frame) => frame / frameRate);
}

export function analyse(samples: Float32Array, sr: number = ANALYSIS_SR): Analysis {
  const hop = ANALYSIS_HOP;
  const nFft = ANALYSIS_NFFT;
  const { magnitude, frames, bins } = stftMagnitude(samples, sr, nFft, hop);
  const rows = buildHarmonicSparse(sr, nFft, PITCHES);
  const salience = computeSalience(magnitude, frames, bins, rows, PITCH_COUNT);
  const chroma = computeChroma(magnitude, frames, bins, sr, nFft);
  const bassChroma = computeBassChroma(salience, frames, PITCHES);
  const onsetEnv = computeOnsetEnvelope(magnitude, frames, bins, sr, nFft);
  const onsetFrames = detectOnsets(onsetEnv);
  const frameRate = sr / hop;
  const tempo = estimateTempo(onsetEnv, frameRate);
  let beats = trackBeats(onsetEnv, frameRate, tempo);
  const duration = (frames * hop) / sr;
  if (beats.length < 4) {
    const step = 60 / Math.max(20, tempo);
    beats = [];
    for (let t = 0; t < duration; t += step) beats.push(t);
  }
  return {
    sr,
    hop,
    nFft,
    frames,
    bins,
    duration,
    frameDt: hop / sr,
    magnitude,
    salience,
    chroma,
    bassChroma,
    onsetEnv,
    onsetFrames,
    tempo,
    beats,
  };
}