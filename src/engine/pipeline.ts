/** End-to-end browser pipeline: score -> MIDI -> arrangement -> audio. */

import {
  OUT_SR,
  VERSION,
  getPreset,
  midiToHz,
  type Preset,
} from "./config";
import {
  arrange,
  arrangementStats,
  arrangementToScore,
  loopRestoreState,
  presetToJSON,
  registerEvents,
  verifyArrangement,
  type Arrangement,
} from "./arrange";
import { writeScoreMidi } from "./midi";
import type { Score } from "./score";
import { render } from "./render";
import { transcribe, type TranscribeOptions, type TranscribeStats } from "./transcribe";
import { checkRender } from "./verify";
import { encodeWav } from "./wav";

export type ProgressFn = (stage: string, fraction: number, message: string) => void;

export interface ConvertOptions {
  start?: number;
  duration?: number;
  preset?: string;
  title?: string;
  mp3?: boolean;
  ogg?: boolean;
  loops?: number;
  includePercussion?: boolean;
  melodyOctaveShift?: number | null;
  bassOctaveShift?: number | null;
  harmonyOctaveShift?: number | null;
  source?: Record<string, unknown>;
  transcribe?: TranscribeOptions;
}

export interface ConversionResult {
  project: Record<string, unknown>;
  originalMidi: Uint8Array;
  arrangedMidi: Uint8Array;
  previewWav: Uint8Array;
  /** Float32 mono at 48 kHz; the worker uses it to encode MP3/OGG. */
  audio: Float32Array;
  stats: Record<string, unknown>;
}

function round(value: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function applyPreset(options: ConvertOptions): Preset {
  const preset = getPreset(options.preset ?? "msx");
  if (typeof options.melodyOctaveShift === "number") preset.melodyOctaveShift = options.melodyOctaveShift;
  if (typeof options.bassOctaveShift === "number") preset.bassOctaveShift = options.bassOctaveShift;
  if (typeof options.harmonyOctaveShift === "number") preset.harmonyOctaveShift = options.harmonyOctaveShift;
  return preset;
}

function serializeScore(score: Score): Record<string, unknown> {
  return {
    tempo: round(score.tempo, 3),
    beats: score.beats.map((beat) => round(beat, 4)),
    duration: round(score.duration, 4),
    title: score.title,
    source: { ...score.source },
    warnings: [...score.warnings],
    notes: score.notes.map((note) => ({
      pitch: note.pitch,
      start: round(note.start, 4),
      end: round(note.end, 4),
      velocity: note.velocity,
      role: note.role,
      confidence: round(note.confidence, 3),
      source: note.source,
    })),
  };
}

function serializeLoopRestore(restore: Record<string, unknown>): Record<string, unknown> {
  return {
    frame: restore.frame,
    tone_period: restore.tonePeriod,
    volume: restore.volume,
    noise_period: restore.noisePeriod,
    mixer: restore.mixer,
    sample: restore.sample,
  };
}

function serializeArrangement(
  arrangement: Arrangement,
  includeRegisters = true,
): Record<string, unknown> {
  return {
    preset: presetToJSON(arrangement.preset),
    frame_count: arrangement.frameCount,
    duration: round(arrangement.frameCount / arrangement.preset.frameRate, 4),
    loop: { start_frame: arrangement.loopStart, end_frame: arrangement.loopEnd },
    ...(includeRegisters ? { register_events: registerEvents(arrangement) } : {}),
    notes: arrangement.notes.map((note) => ({
      channel: note.channel,
      pitch: note.pitch,
      start_frame: note.startFrame,
      end_frame: note.endFrame,
      volume: note.volume,
      role: note.role,
      fixed: note.fixed,
    })),
    noise_hits: arrangement.noiseHits.map((hit) => ({
      start_frame: hit.startFrame,
      end_frame: hit.endFrame,
      period: hit.period,
      volume: hit.volume,
      source_pitch: hit.sourcePitch,
      channel: hit.channel,
      stolen: hit.stolen,
    })),
    warnings: [...arrangement.warnings],
  };
}

function serializeChecks(
  arrangement: Arrangement,
  renderCheck: ReturnType<typeof checkRender>,
): Record<string, unknown> {
  const checks = verifyArrangement(arrangement);
  return {
    a4_period: checks.a4Period,
    a4_period_expected: checks.a4PeriodExpected,
    max_notes_per_frame: checks.maxNotesPerFrame,
    max_notes_per_frame_ok: checks.maxNotesPerFrameOk,
    period_range_ok: checks.periodRangeOk,
    tail_mute_ok: checks.tailMuteOk,
    frame_rate: checks.frameRate,
    frame_seconds: round(Number(checks.frameSeconds), 6),
    frames: checks.frames,
    duration: round(Number(checks.duration), 4),
    notes: checks.notes,
    noise_hits: checks.noiseHits,
    shared_noise_no_overlap: checks.sharedNoiseNoOverlap,
    shared_noise_period_stable: checks.sharedNoisePeriodStable,
    loop_restore: serializeLoopRestore(checks.loopRestore as Record<string, unknown>),
    render: renderCheck,
    a4_hz: round(midiToHz(69), 3),
  };
}

const OUTPUT_FILES: Record<string, string> = {
  original_mid: "original.mid",
  arranged_mid: "arranged.psg.mid",
  preview_wav: "preview.wav",
  preview_mp3: "preview.mp3",
  game_ogg: "game.ogg",
  project: "project.json",
};

function buildProject(
  score: Score,
  arrangement: Arrangement,
  options: ConvertOptions,
  outputNames: string[],
  checks: Record<string, unknown>,
  stats: Record<string, unknown>,
): Record<string, unknown> {
  const warnings: string[] = [];
  for (const message of [...score.warnings, ...arrangement.warnings]) {
    if (!warnings.includes(message)) warnings.push(message);
  }
  const frameRate = arrangement.preset.frameRate;
  return {
    schema: "mp3psg/project",
    schema_version: 1,
    generated_at: new Date().toISOString(),
    engine: {
      name: "mp3psg-web",
      version: VERSION,
      melody_engine: "salience",
    },
    title: score.title,
    source: { ...(options.source ?? { kind: "audio" }) },
    tempo: round(score.tempo, 3),
    beats: score.beats.map((beat) => round(beat, 4)),
    score: serializeScore(score),
    arrangement: serializeArrangement(arrangement),
    render: {
      sample_rate: OUT_SR,
      frame_rate: frameRate,
      frames: arrangement.frameCount,
      samples: Math.round((arrangement.frameCount / frameRate) * OUT_SR),
      loop: serializeLoopRestore(loopRestoreState(arrangement)),
    },
    outputs: Object.fromEntries(outputNames.map((name) => [name, OUTPUT_FILES[name] ?? name])),
    checks,
    options: {
      start: options.start ?? 0,
      duration: options.duration ?? 0,
      preset: arrangement.preset.name,
      mp3: options.mp3 ?? true,
      ogg: options.ogg ?? true,
      loops: options.loops ?? 0,
      include_percussion: options.includePercussion ?? true,
      melody_octave_shift: options.melodyOctaveShift ?? null,
      bass_octave_shift: options.bassOctaveShift ?? null,
      harmony_octave_shift: options.harmonyOctaveShift ?? null,
    },
    stats,
    warnings,
  };
}

function finish(
  score: Score,
  options: ConvertOptions,
  progress: ProgressFn,
  transcriptionStats: TranscribeStats | null,
  started: number,
): ConversionResult {
  const preset = applyPreset(options);
  const title = options.title?.trim() || score.title || "mp3psg";
  score.title = title;

  progress("midi", 0.55, "writing original.mid");
  const originalMidi = writeScoreMidi(score);

  progress("arrange", 0.63, "arranging three AY-3-8910 voices");
  const arrangement = arrange(score, preset, options.includePercussion ?? true);
  const arrangedMidi = writeScoreMidi(arrangementToScore(arrangement));

  progress("render", 0.72, "rendering PSG audio");
  const audio = render(arrangement, { loops: options.loops ?? 0 });
  progress("render", 0.9, "writing preview.wav");
  const previewWav = encodeWav(audio, OUT_SR);
  const renderCheck = checkRender(audio, arrangement, OUT_SR, options.loops ?? 0);
  const checks = serializeChecks(arrangement, renderCheck);

  const outputNames = ["original_mid", "arranged_mid", "preview_wav"];
  if (options.mp3 ?? true) outputNames.push("preview_mp3");
  if (options.ogg ?? true) outputNames.push("game_ogg");
  outputNames.push("project");

  const rawArrangement = arrangementStats(arrangement);
  const stats: Record<string, unknown> = {
    elapsed_seconds: round((performance.now() - started) / 1000, 2),
    transcription: transcriptionStats
      ? {
          melody_notes: transcriptionStats.melodyNotes,
          harmony_notes: transcriptionStats.harmonyNotes,
          bass_notes: transcriptionStats.bassNotes,
          percussion_notes: transcriptionStats.percussionNotes,
          melody_coverage: transcriptionStats.melodyCoverage,
          tempo: transcriptionStats.tempo,
          melody_engine: transcriptionStats.melodyEngine,
          melody_range: transcriptionStats.melodyRange ?? null,
        }
      : null,
    arrangement: {
      frames: rawArrangement.frames,
      duration: rawArrangement.duration,
      preset: rawArrangement.preset,
      clock: rawArrangement.clock,
      frame_rate: rawArrangement.frameRate,
      notes: rawArrangement.notes,
      noise_hits: rawArrangement.noiseHits,
      loop: rawArrangement.loop,
      warnings: rawArrangement.warnings,
    },
    render: renderCheck,
  };
  const project = buildProject(score, arrangement, options, outputNames, checks, stats);

  return {
    project,
    originalMidi,
    arrangedMidi,
    previewWav,
    audio,
    stats,
  };
}

export function convertAudio(
  samples: Float32Array,
  sampleRate: number,
  options: ConvertOptions,
  progress: ProgressFn,
): ConversionResult {
  const started = performance.now();
  let count = 0;
  const result = transcribe(
    samples,
    sampleRate,
    options.transcribe ?? {},
    (message) => {
      count += 1;
      progress("transcribe", Math.min(0.5, 0.08 + count * 0.055), message);
    },
  );
  const score = result.score;
  score.title = options.title ?? score.title;
  score.duration = samples.length / sampleRate;
  score.source = {
    ...score.source,
    kind: "audio",
    preview_seconds: round(samples.length / sampleRate, 3),
  };
  return finish(score, options, progress, result.stats, started);
}

export function convertScore(
  score: Score,
  options: ConvertOptions,
  progress: ProgressFn,
): ConversionResult {
  const started = performance.now();
  score.title = options.title ?? score.title;
  score.source = { ...score.source, kind: "midi" };
  progress("arrange", 0.5, "MIDI input: skipping transcription");
  return finish(score, options, progress, null, started);
}