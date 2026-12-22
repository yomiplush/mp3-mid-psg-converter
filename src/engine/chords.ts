/** Chord estimation from chroma with a bass-root prior and Viterbi smoothing. */

import type { Note } from "./score";

export interface Chord {
  start: number;
  end: number;
  root: number;
  quality: string;
  pitches: number[];
  score: number;
}

const CHORD_INTERVALS: Record<string, number[]> = {
  maj: [0, 4, 7],
  min: [0, 3, 7],
  dim: [0, 3, 6],
  sus4: [0, 5, 7],
};

const QUALITY_ORDER = ["maj", "min", "dim", "sus4"];

function normalize(vector: Float32Array | Float64Array): number {
  let sum = 0;
  for (const value of vector) sum += value * value;
  return Math.sqrt(sum);
}

function nearestPitch(pitchClass: number, target: number, low = 45, high = 84): number {
  const base = Math.round(target);
  const candidates: number[] = [];
  for (let octave = -2; octave <= 2; octave += 1) {
    const value = pitchClass + 12 * (Math.floor(base / 12) + octave);
    if (value >= low && value <= high) candidates.push(value);
  }
  if (!candidates.length) return Math.min(high, Math.max(low, pitchClass + 60));
  return candidates.reduce((best, value) =>
    Math.abs(value - target) < Math.abs(best - target) ? value : best,
  );
}

export interface ChordOptions {
  minSegment?: number;
  changePenalty?: number;
  beatsPerSegment?: number;
  rootPrior?: number;
  rootBonus?: number;
}

export function estimateChords(
  chroma: Float32Array,
  bassChroma: Float32Array,
  bassNotes: Note[],
  beats: number[],
  duration: number,
  frameDt: number,
  options: ChordOptions = {},
): Chord[] {
  const {
    minSegment = 0.18,
    changePenalty = 0.055,
    beatsPerSegment = 4,
    rootPrior = 0.08,
    rootBonus = 0.28,
  } = options;
  if (!chroma.length || frameDt <= 0) return [];
  const frames = Math.floor(chroma.length / 12);

  const beatStarts = beats.filter((beat) => beat >= 0 && beat < duration);
  const step = Math.max(1, Math.floor(beatsPerSegment));
  const starts = [0, ...beatStarts.filter((_, index) => index % step === 0)];
  const uniqueStarts = [...new Set(starts.map((value) => Math.round(value * 1e4) / 1e4))].sort(
    (a, b) => a - b,
  );
  const segments: Array<[number, number]> = [];
  for (let i = 0; i < uniqueStarts.length; i += 1) {
    const start = uniqueStarts[i];
    const end = i + 1 < uniqueStarts.length ? uniqueStarts[i + 1] : duration;
    if (end - start >= minSegment) segments.push([start, end]);
  }
  if (!segments.length) segments.push([0, duration]);

  interface Template {
    root: number;
    quality: string;
    vector: Float64Array;
  }
  const templates: Template[] = [];
  for (let root = 0; root < 12; root += 1) {
    for (const quality of QUALITY_ORDER) {
      const vector = new Float64Array(12);
      for (const interval of CHORD_INTERVALS[quality]) vector[(root + interval) % 12] = 1;
      vector[root] += 0.35;
      const norm = normalize(vector) || 1;
      for (let pc = 0; pc < 12; pc += 1) vector[pc] /= norm;
      templates.push({ root, quality, vector });
    }
  }
  const nTemplates = templates.length;

  interface SegmentEvidence {
    start: number;
    end: number;
    chroma: Float64Array | null;
    bass: Float64Array | null;
    hint: number | null;
  }

  const evidence: SegmentEvidence[] = [];
  for (const [start, end] of segments) {
    const i0 = Math.max(0, Math.min(frames - 1, Math.floor(start / frameDt)));
    const i1 = Math.max(i0 + 1, Math.min(frames, Math.floor(end / frameDt)));
    const chunk = new Float64Array(12);
    const bass = new Float64Array(12);
    for (let frame = i0; frame < i1; frame += 1) {
      for (let pc = 0; pc < 12; pc += 1) {
        chunk[pc] += chroma[frame * 12 + pc];
        bass[pc] += bassChroma[frame * 12 + pc];
      }
    }
    const chunkNorm = normalize(chunk);
    const bassNorm = normalize(bass);
    for (let pc = 0; pc < 12; pc += 1) {
      if (chunkNorm > 0) chunk[pc] /= chunkNorm;
      if (bassNorm > 0) bass[pc] /= bassNorm || 1;
    }
    let hint: number | null = null;
    if (bassNotes.length) {
      const weights = new Map<number, number>();
      for (const note of bassNotes) {
        const overlap = Math.min(end, note.end) - Math.max(start, note.start);
        if (overlap <= 0) continue;
        const pc = ((note.pitch % 12) + 12) % 12;
        weights.set(pc, (weights.get(pc) ?? 0) + overlap);
      }
      let bestWeight = 0;
      for (const [pc, weight] of weights) {
        if (weight > bestWeight) {
          bestWeight = weight;
          hint = pc;
        }
      }
    }
    evidence.push({
      start,
      end,
      chroma: chunkNorm < 1e-3 ? null : chunk,
      bass: bassNorm > 1e-6 ? bass : null,
      hint,
    });
  }

  const chords: Chord[] = [];
  let run: SegmentEvidence[] = [];

  const flushRun = (): void => {
    if (!run.length) return;
    const scores = run.map((segment) => {
      const row = new Float64Array(nTemplates);
      const chromaVector = segment.chroma ?? new Float64Array(12);
      for (let index = 0; index < nTemplates; index += 1) {
        const template = templates[index];
        let score = 0;
        for (let pc = 0; pc < 12; pc += 1) score += chromaVector[pc] * template.vector[pc];
        row[index] = score;
        if (segment.bass) {
          score += rootPrior * segment.bass[template.root];
          for (const interval of CHORD_INTERVALS[template.quality]) {
            score += 0.06 * segment.bass[(template.root + interval) % 12];
          }
          row[index] = score;
        }
        if (segment.hint !== null) {
          if (template.root === segment.hint) row[index] += rootBonus;
          else if (
            CHORD_INTERVALS[template.quality].some(
              (interval) => (template.root + interval) % 12 === segment.hint,
            )
          ) {
            row[index] += 0.05;
          }
        }
      }
      return row;
    });

    const nSeg = run.length;
    let cost = Float64Array.from(scores[0]);
    const back = new Int16Array(nSeg * nTemplates);
    for (let t = 1; t < nSeg; t += 1) {
      const previous = cost;
      let bestPrev = 0;
      let bestValue = previous[0];
      for (let c = 1; c < nTemplates; c += 1) {
        if (previous[c] > bestValue) {
          bestValue = previous[c];
          bestPrev = c;
        }
      }
      const next = new Float64Array(nTemplates);
      for (let c = 0; c < nTemplates; c += 1) {
        const stay = previous[c];
        const switchCost = bestValue - changePenalty;
        if (stay >= switchCost) {
          back[t * nTemplates + c] = c;
          next[c] = scores[t][c] + stay;
        } else {
          back[t * nTemplates + c] = bestPrev;
          next[c] = scores[t][c] + switchCost;
        }
      }
      cost = next;
    }

    let state = 0;
    let bestFinal = cost[0];
    for (let c = 1; c < nTemplates; c += 1) {
      if (cost[c] > bestFinal) {
        bestFinal = cost[c];
        state = c;
      }
    }
    const path = new Int16Array(nSeg);
    for (let t = nSeg - 1; t >= 0; t -= 1) {
      path[t] = state;
      if (t > 0) state = back[t * nTemplates + state];
    }

    for (let index = 0; index < nSeg; index += 1) {
      const template = templates[path[index]];
      const segment = run[index];
      const previousChord = chords[chords.length - 1];
      if (
        previousChord &&
        previousChord.root === template.root &&
        previousChord.quality === template.quality &&
        Math.abs(previousChord.end - segment.start) < 1e-6
      ) {
        previousChord.end = segment.end;
      } else {
        chords.push({
          start: segment.start,
          end: segment.end,
          root: template.root,
          quality: template.quality,
          pitches: [],
          score: scores[index][path[index]],
        });
      }
    }
    run = [];
  };

  for (const segment of evidence) {
    if (!segment.chroma) {
      flushRun();
      chords.push({
        start: segment.start,
        end: segment.end,
        root: -1,
        quality: "none",
        pitches: [],
        score: 0,
      });
    } else {
      run.push(segment);
    }
  }
  flushRun();

  let previousVoicing: number[] | null = null;
  for (const chord of chords) {
    if (chord.root < 0) {
      previousVoicing = null;
      continue;
    }
    const intervals = CHORD_INTERVALS[chord.quality] ?? CHORD_INTERVALS.maj;
    const tones = intervals.map((interval) => (chord.root + interval) % 12);
    const targets = previousVoicing ?? [55, 60, 64];
    const voicing: number[] = [];
    for (let i = 0; i < Math.min(3, tones.length); i += 1) {
      const target = targets[Math.min(i, targets.length - 1)];
      voicing.push(nearestPitch(tones[i], target));
    }
    const unique = [...new Set(voicing)].sort((a, b) => a - b);
    while (unique.length < 2) {
      const last = unique.length ? unique[unique.length - 1] : 60;
      unique.push(last + 12);
    }
    chord.pitches = unique;
    previousVoicing = unique.slice();
  }
  return chords;
}