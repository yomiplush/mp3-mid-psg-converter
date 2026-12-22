/** Pitch tracking, note segmentation and low-note refinement. */

import { midiToHz, type Role } from "./config";
import { FFT } from "./fft";
import { makeNote, type Note } from "./score";

export interface PitchTrack {
  midi: Float32Array;
  confidence: Float32Array;
  times: Float32Array;
}

export interface ViterbiOptions {
  lowPitch: number;
  highPitch: number;
  frameDt: number;
  intervalPenalty?: number;
  octavePenalty?: number;
  restPenalty?: number;
  floor?: number;
  restLevel?: number;
  registerBias?: number;
}

function lowerBound(array: ArrayLike<number>, value: number): number {
  let low = 0;
  let high = array.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (array[middle] < value) low = middle + 1;
    else high = middle;
  }
  return low;
}

function upperBound(array: ArrayLike<number>, value: number): number {
  let low = 0;
  let high = array.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (array[middle] <= value) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Viterbi pitch tracker with a rest state over a salience matrix. */
export function viterbiPitch(
  salience: Float32Array,
  frames: number,
  pitches: Int16Array,
  options: ViterbiOptions,
): PitchTrack {
  const {
    lowPitch,
    highPitch,
    frameDt,
    intervalPenalty = 0.42,
    octavePenalty = 1.4,
    restPenalty = 2.6,
    floor = 0.02,
    restLevel = 0.15,
    registerBias = 0,
  } = options;

  const pitchCount = pitches.length;
  const lo = lowerBound(pitches, lowPitch);
  const hi = upperBound(pitches, highPitch);
  const nStates = Math.max(0, hi - lo);
  const rest = nStates;
  const stateCount = nStates + 1;
  const midi = new Float32Array(frames);
  const confidence = new Float32Array(frames);
  const times = new Float32Array(frames);
  if (nStates === 0 || frames === 0) return { midi, confidence, times };

  const transpose = new Float64Array(nStates * nStates);
  const pitchesSlice: number[] = [];
  let meanPitch = 0;
  for (let i = 0; i < nStates; i += 1) {
    pitchesSlice.push(pitches[lo + i]);
    meanPitch += pitches[lo + i];
  }
  meanPitch /= nStates;
  for (let i = 0; i < nStates; i += 1) {
    for (let j = 0; j < nStates; j += 1) {
      const distance = Math.abs(pitches[lo + i] - pitches[lo + j]);
      transpose[i * nStates + j] = intervalPenalty * distance + (distance >= 12 ? octavePenalty : 0);
    }
  }
  const bias = pitchesSlice.map((pitch) => (registerBias * (pitch - meanPitch)) / 12);
  const restEmission = Math.log(restLevel);

  const costPrev = new Float64Array(stateCount);
  const costCur = new Float64Array(stateCount);
  const back = new Int16Array(frames * stateCount);
  const emit = new Float64Array(nStates);

  const fillEmission = (frame: number): void => {
    const base = frame * pitchCount;
    for (let i = 0; i < nStates; i += 1) {
      const value = Math.min(1, Math.max(0, salience[base + lo + i]));
      emit[i] = Math.log(value + floor) + bias[i];
    }
  };

  fillEmission(0);
  for (let i = 0; i < nStates; i += 1) costPrev[i] = emit[i];
  costPrev[rest] = restEmission;

  for (let frame = 1; frame < frames; frame += 1) {
    fillEmission(frame);
    const rowOffset = frame * stateCount;
    for (let i = 0; i < nStates; i += 1) {
      let best = -Infinity;
      let bestPrev = -1;
      for (let j = 0; j < nStates; j += 1) {
        const candidate = costPrev[j] - transpose[j * nStates + i];
        if (candidate > best) {
          best = candidate;
          bestPrev = j;
        }
      }
      const fromRest = costPrev[rest] - restPenalty;
      if (fromRest > best) {
        best = fromRest;
        bestPrev = rest;
      }
      costCur[i] = best + emit[i];
      back[rowOffset + i] = bestPrev;
    }

    let bestNote = -Infinity;
    let bestNoteIndex = rest;
    for (let j = 0; j < nStates; j += 1) {
      const candidate = costPrev[j] - restPenalty;
      if (candidate > bestNote) {
        bestNote = candidate;
        bestNoteIndex = j;
      }
    }
    const stayRest = costPrev[rest];
    if (bestNote > stayRest) {
      costCur[rest] = bestNote + restEmission;
      back[rowOffset + rest] = bestNoteIndex;
    } else {
      costCur[rest] = stayRest + restEmission;
      back[rowOffset + rest] = rest;
    }

    costPrev.set(costCur);
  }

  let state = 0;
  let bestFinal = -Infinity;
  for (let s = 0; s < stateCount; s += 1) {
    if (costPrev[s] > bestFinal) {
      bestFinal = costPrev[s];
      state = s;
    }
  }
  const path = new Int16Array(frames);
  for (let frame = frames - 1; frame >= 0; frame -= 1) {
    path[frame] = state;
    state = back[frame * stateCount + state];
    if (frame === 0) break;
  }
  for (let frame = 0; frame < frames; frame += 1) {
    const current = path[frame];
    if (current !== rest) {
      const pitch = pitches[lo + current];
      midi[frame] = pitch;
      confidence[frame] = salience[frame * pitchCount + lo + current];
    }
    times[frame] = frame * frameDt;
  }
  return { midi, confidence, times };
}

export interface NoteTrackingOptions {
  role: Role;
  minDuration?: number;
  maxGap?: number;
  minConfidence?: number;
  velocityScale?: number;
}

export function trackToNotes(
  track: PitchTrack,
  frameDtFallback: number,
  options: NoteTrackingOptions,
): Note[] {
  const { role, minDuration = 0.06, maxGap = 0.055, minConfidence = 0, velocityScale = 88 } = options;
  const count = track.midi.length;
  if (count === 0) return [];
  let frameDt = frameDtFallback;
  if (count > 1) frameDt = Math.max(1e-5, track.times[1] - track.times[0]);
  const notes: Note[] = [];
  let i = 0;
  while (i < count) {
    const pitch = track.midi[i];
    if (pitch <= 0 || track.confidence[i] < minConfidence) {
      i += 1;
      continue;
    }
    let j = i + 1;
    while (
      j < count &&
      track.confidence[j] >= minConfidence &&
      Math.abs(track.midi[j] - pitch) < 0.5
    ) {
      j += 1;
    }
    const start = track.times[i];
    const end = track.times[j - 1] + frameDt;
    let confidence = 0;
    let confidenceSum = 0;
    for (let k = i; k < j; k += 1) confidenceSum += track.confidence[k];
    confidence = confidenceSum / (j - i);
    const pitchInt = Math.round(pitch);
    const velocity = Math.min(127, Math.max(30, velocityScale + 25 * confidence));

    const previous = notes[notes.length - 1];
    if (previous && previous.pitch === pitchInt && start - previous.end <= maxGap) {
      previous.end = Math.max(previous.end, end);
      previous.velocity = Math.max(previous.velocity, velocity);
      i = j;
      continue;
    }
    if (end - start >= minDuration) {
      notes.push(
        makeNote({
          pitch: pitchInt,
          start,
          end,
          velocity,
          role,
          confidence: Math.round(Math.max(0.05, Math.min(1, confidence)) * 1000) / 1000,
          source: "auto",
        }),
      );
    }
    i = j;
  }
  return mergeGaps(notes, maxGap);
}

function mergeGaps(notes: Note[], maxGap: number): Note[] {
  const merged: Note[] = [];
  for (const note of notes) {
    const previous = merged[merged.length - 1];
    if (previous && previous.pitch === note.pitch && note.start - previous.end <= maxGap) {
      previous.end = Math.max(previous.end, note.end);
      previous.confidence = Math.max(previous.confidence, note.confidence);
      continue;
    }
    merged.push(note);
  }
  return merged;
}

function harmonicScore(
  spectrum: Float64Array,
  sr: number,
  nFft: number,
  pitch: number,
  harmonics = 6,
): number {
  const f0 = midiToHz(pitch);
  const nyquist = sr / 2;
  let total = 0;
  for (let h = 1; h <= harmonics; h += 1) {
    const f = f0 * h;
    if (f >= nyquist * 0.98) break;
    const index = Math.round((f * nFft) / sr);
    let peak = 0;
    for (let k = Math.max(0, index - 2); k <= Math.min(index + 2, spectrum.length - 1); k += 1) {
      peak = Math.max(peak, spectrum[k]);
    }
    total += peak / h ** 0.7;
  }
  return total;
}

export interface RefineOptions {
  maxShift?: number;
  minDuration?: number;
  requiredGain?: number;
  nFft?: number;
  lowPitch?: number;
  highPitch?: number;
}

/** Re-estimate each note's pitch from a zero-padded local spectrum. */
export function refineNotePitches(
  samples: Float32Array,
  sr: number,
  notes: Note[],
  options: RefineOptions = {},
): Note[] {
  const {
    maxShift = 2,
    minDuration = 0.08,
    requiredGain = 1.15,
    nFft = 32768,
    lowPitch = 24,
    highPitch = 60,
  } = options;
  if (!notes.length || !samples.length) return notes;
  const fft = new FFT(nFft);
  const re = new Float64Array(nFft);
  const im = new Float64Array(nFft);
  const bins = (nFft >> 1) + 1;

  for (const note of notes) {
    if (note.end - note.start < minDuration) continue;
    const start = Math.floor(Math.max(0, (note.start + 0.015) * sr));
    const end = Math.floor(Math.min(samples.length, Math.min(note.end, note.start + 0.3) * sr));
    if (end - start < 512) continue;
    const length = end - start;
    for (let i = 0; i < nFft; i += 1) {
      if (i < length) {
        const window = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (length - 1));
        re[i] = samples[start + i] * window;
      } else {
        re[i] = 0;
      }
      im[i] = 0;
    }
    fft.transform(re, im);
    const spectrum = new Float64Array(bins);
    for (let bin = 0; bin < bins; bin += 1) spectrum[bin] = Math.hypot(re[bin], im[bin]);

    const base = harmonicScore(spectrum, sr, nFft, note.pitch);
    if (base <= 0) continue;
    let bestPitch = note.pitch;
    let bestScore = base;
    for (
      let candidate = Math.max(lowPitch, note.pitch - maxShift);
      candidate <= Math.min(highPitch, note.pitch + maxShift);
      candidate += 1
    ) {
      if (candidate === note.pitch) continue;
      const score = harmonicScore(spectrum, sr, nFft, candidate);
      if (score > bestScore * requiredGain) {
        bestScore = score;
        bestPitch = candidate;
      }
    }
    if (bestPitch !== note.pitch) note.pitch = bestPitch;
  }
  return notes;
}

/** Close very short gaps between consecutive monophonic notes. */
export function bridgeShortGaps(
  notes: Note[],
  maxGap = 0.25,
  maxDuration = 0.4,
): Note[] {
  const sorted = [...notes].sort((a, b) => a.start - b.start);
  for (let i = 1; i < sorted.length; i += 1) {
    const previous = sorted[i - 1];
    const note = sorted[i];
    const gap = note.start - previous.end;
    if (gap > 0 && gap <= maxGap && note.end - note.start <= maxDuration) {
      note.start = previous.end;
    }
  }
  return sorted;
}

/** Snap note starts to nearby detected onsets (fixes tracker lag). */
export function snapToOnsets(notes: Note[], onsetTimes: number[], window = 0.1): Note[] {
  if (!notes.length || !onsetTimes.length) return notes;
  const sorted = [...onsetTimes].sort((a, b) => a - b);
  for (const note of notes) {
    let low = 0;
    let high = sorted.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (sorted[middle] < note.start) low = middle + 1;
      else high = middle;
    }
    let bestDistance = Infinity;
    let target = NaN;
    for (const index of [low - 1, low]) {
      if (index < 0 || index >= sorted.length) continue;
      const delta = sorted[index] - note.start;
      if (Math.abs(delta) <= window && Math.abs(delta) < bestDistance) {
        bestDistance = Math.abs(delta);
        target = sorted[index];
      }
    }
    if (Number.isFinite(target) && target < note.end - 0.03) {
      note.start = Math.max(0, target);
    }
  }
  return notes;
}

/** Pull notes onto a nearby beat when the tracker lagged or rushed. */
export function snapToGrid(notes: Note[], grid: number[], window = 0.12): Note[] {
  if (!notes.length || !grid.length) return notes;
  const sorted = [...grid].sort((a, b) => a - b);
  for (const note of notes) {
    let low = 0;
    let high = sorted.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (sorted[middle] < note.start) low = middle + 1;
      else high = middle;
    }
    let bestDistance = Infinity;
    let target = NaN;
    for (const index of [low - 1, low]) {
      if (index < 0 || index >= sorted.length) continue;
      const delta = sorted[index] - note.start;
      if (delta !== 0 && Math.abs(delta) <= window && Math.abs(delta) < bestDistance) {
        bestDistance = Math.abs(delta);
        target = sorted[index];
      }
    }
    if (Number.isFinite(target) && target >= 0 && target < note.end - 0.03) {
      note.start = target;
    }
  }
  return notes;
}