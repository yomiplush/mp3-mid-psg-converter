/** Score model shared by transcription, MIDI import/export and arrangement. */

import type { Role } from "./config";

export interface Note {
  pitch: number;
  start: number;
  end: number;
  velocity: number;
  role: Role;
  confidence: number;
  source: string;
}

export interface Score {
  notes: Note[];
  tempo: number;
  beats: number[];
  duration: number;
  title: string;
  warnings: string[];
  source: Record<string, unknown>;
}

const ROLE_ALIASES: Record<string, Role> = {
  melody: "melody",
  lead: "melody",
  vocal: "melody",
  bass: "bass",
  harmony: "harmony",
  chord: "harmony",
  accomp: "harmony",
  accompaniment: "harmony",
  percussion: "percussion",
  drums: "percussion",
  fixed: "fixed",
};

export function coerceRole(value: string): Role {
  return ROLE_ALIASES[value] ?? "melody";
}

function clamp(value: number, low: number, high: number): number {
  return value < low ? low : value > high ? high : value;
}

export function makeNote(input: {
  pitch: number;
  start: number;
  end: number;
  velocity?: number;
  role?: Role | string;
  confidence?: number;
  source?: string;
}): Note {
  const start = Math.max(0, Number(input.start));
  return {
    pitch: clamp(Math.round(input.pitch), 0, 127),
    start,
    end: Math.max(start + 0.005, Number(input.end)),
    velocity: clamp(Math.round(input.velocity ?? 88), 1, 127),
    role: coerceRole(String(input.role ?? "melody")),
    confidence: clamp(Number(input.confidence ?? 1), 0, 1),
    source: String(input.source ?? "auto"),
  };
}

export function noteDuration(note: Note): number {
  return note.end - note.start;
}

export function endTime(score: Score): number {
  let end = score.duration;
  for (const note of score.notes) end = Math.max(end, note.end);
  return end;
}

export function roleNotes(score: Score, role: Role): Note[] {
  return score.notes.filter((note) => note.role === role);
}

export function countByRole(score: Score): Record<Role, number> {
  const counts: Record<Role, number> = {
    melody: 0,
    bass: 0,
    harmony: 0,
    percussion: 0,
    fixed: 0,
  };
  for (const note of score.notes) counts[note.role] += 1;
  return counts;
}

/**
 * Resolve same-voice overlaps. Melody/fixed/bass are monophonic voices; the
 * later-starting note wins (ending is processed before the next start).
 */
export function normalizeScore(input: Score): Score {
  const notes = input.notes.map((note) => makeNote(note));
  notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch || a.end - b.end);

  const grouped = new Map<Role, Note[]>();
  for (const note of notes) {
    const group = grouped.get(note.role);
    if (group) group.push(note);
    else grouped.set(note.role, [note]);
  }

  const cleaned: Note[] = [];
  let dropped = 0;
  for (const [role, group] of grouped) {
    if (role === "percussion" || role === "harmony") {
      cleaned.push(...group);
      continue;
    }
    group.sort((a, b) => a.start - b.start || b.pitch - a.pitch);
    const kept: Note[] = [];
    for (const note of group) {
      const previous = kept[kept.length - 1];
      if (previous && note.start < previous.end) {
        if (note.start - previous.start < 0.03) {
          if (note.confidence <= previous.confidence) {
            dropped += 1;
            continue;
          }
          kept.pop();
          dropped += 1;
        } else {
          previous.end = Math.max(previous.start + 0.005, note.start);
        }
      }
      kept.push(note);
    }
    cleaned.push(...kept);
  }

  cleaned.sort((a, b) => a.start - b.start || a.pitch - b.pitch || a.end - b.end);
  const beats = input.beats.filter((beat) => beat >= 0).sort((a, b) => a - b);
  let duration = input.duration;
  for (const note of cleaned) duration = Math.max(duration, note.end);

  const warnings = [...input.warnings];
  if (dropped) warnings.push(`same-voice overlaps resolved: ${dropped} note(s)`);

  return {
    notes: cleaned,
    tempo: Number(input.tempo) || 120,
    beats,
    duration,
    title: input.title,
    warnings,
    source: { ...input.source },
  };
}

export function beatGrid(score: Score): number[] {
  const limit = endTime(score) + 0.5;
  const beats = score.beats.filter((beat) => beat >= 0 && beat <= limit).sort((a, b) => a - b);
  if (beats.length >= 2) return beats;
  const tempo = Math.max(20, Number(score.tempo) || 120);
  const step = 60 / tempo;
  const generated: number[] = [];
  for (let t = 0; t < endTime(score) + 1e-6; t += step) generated.push(t);
  return generated;
}

export function tempoFromBeats(beats: number[], fallback = 120): number {
  if (beats.length < 2) return fallback;
  const gaps: number[] = [];
  for (let i = 1; i < beats.length; i += 1) {
    const gap = beats[i] - beats[i - 1];
    if (gap > 0.05 && gap < 2) gaps.push(gap);
  }
  if (!gaps.length) return fallback;
  gaps.sort((a, b) => a - b);
  const median = gaps[Math.floor(gaps.length / 2)];
  return clamp(60 / median, 30, 300);
}

export function sliceScore(score: Score, start: number, duration: number): Score {
  const from = Math.max(0, start);
  const to = from + Math.max(0.1, duration);
  const notes: Note[] = [];
  for (const note of score.notes) {
    const s = Math.max(from, note.start);
    const e = Math.min(to, note.end);
    if (e - s < 0.02) continue;
    notes.push(
      makeNote({
        ...note,
        start: s - from,
        end: e - from,
      }),
    );
  }
  const beats = score.beats.filter((beat) => beat >= from - 0.05 && beat <= to).map((beat) => beat - from);
  if (beats.length && beats[0] > 0.1) beats.unshift(0);
  return {
    notes,
    tempo: score.tempo,
    beats,
    duration: Math.max(0, Math.min(to, endTime(score)) - from),
    title: score.title,
    warnings: [...score.warnings],
    source: { ...score.source },
  };
}

export function beatDuration(score: Score): number {
  const beats = beatGrid(score);
  if (beats.length < 2) return 60 / Math.max(20, score.tempo || 120);
  const gaps = beats.slice(1).map((beat, index) => beat - beats[index]).sort((a, b) => a - b);
  return gaps[Math.floor(gaps.length / 2)];
}