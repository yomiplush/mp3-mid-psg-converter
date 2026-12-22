import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { estimateChords } from "../src/engine/chords";
import { convertAudio } from "../src/engine/pipeline";
import { readMidi } from "../src/engine/midi";
import { roleNotes } from "../src/engine/score";
import { transcribe } from "../src/engine/transcribe";
import { readWav } from "./helpers/wav";

const fixture = (name: string) =>
  fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

function loadFixture() {
  const buffer = readFileSync(fixture("demo-22050.wav"));
  return readWav(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength));
}

function matchNotes(
  truth: Array<{ pitch: number; start: number }>,
  predicted: Array<{ pitch: number; start: number; end: number }>,
  tolerance = 0.09,
): { precision: number; recall: number; matched: number } {
  const used = new Set<number>();
  let matched = 0;
  for (const item of truth) {
    let best = -1;
    let bestDelta = Infinity;
    for (let index = 0; index < predicted.length; index += 1) {
      if (used.has(index)) continue;
      const delta = Math.abs(predicted[index].start - item.start);
      const pitchDistance = Math.abs(predicted[index].pitch - item.pitch);
      if (delta <= tolerance && (pitchDistance === 0 || pitchDistance === 12) && delta < bestDelta) {
        best = index;
        bestDelta = delta;
      }
    }
    if (best >= 0) {
      used.add(best);
      matched += 1;
    }
  }
  return {
    matched,
    precision: matched / Math.max(1, predicted.length),
    recall: matched / Math.max(1, truth.length),
  };
}

const wav = loadFixture();

describe("demo transcription", () => {
  it("tracks melody, harmony, bass and percussion", () => {
    const result = transcribe(wav.samples, wav.sampleRate);
    expect(result.stats.melodyNotes).toBe(59);
    expect(result.stats.harmonyNotes).toBe(45);
    expect(result.stats.bassNotes).toBe(60);
    expect(result.stats.percussionNotes).toBe(44);
    expect(result.stats.melodyRange).toEqual(["E4", "G5"]);
    expect(result.analysis.tempo).toBeGreaterThan(119);
    expect(result.analysis.tempo).toBeLessThan(122);
    const melody = roleNotes(result.score, "melody");
    expect(melody.slice(0, 8).map((note) => note.pitch)).toEqual([64, 67, 72, 67, 69, 72, 76, 72]);
  }, 120_000);

  it("matches the ground truth notes", () => {
    const truth = JSON.parse(readFileSync(fixture("demo.truth.json"), "utf-8"));
    const truthNotes = (role: string) =>
      (truth[role] as Array<{ pitch: number; start: number }>).filter((note) => note.start < 30);
    const result = transcribe(wav.samples, wav.sampleRate);
    const melody = matchNotes(truthNotes("melody"), roleNotes(result.score, "melody"));
    const bass = matchNotes(truthNotes("bass"), roleNotes(result.score, "bass"));
    expect(melody.precision).toBeGreaterThan(0.9);
    expect(melody.recall).toBeGreaterThan(0.9);
    expect(bass.precision).toBeGreaterThan(0.9);
    expect(bass.recall).toBeGreaterThan(0.9);
  }, 120_000);

  it("estimates the C / Am / F / G bar progression", () => {
    const result = transcribe(wav.samples, wav.sampleRate);
    const chords = estimateChords(
      result.analysis.chroma,
      result.analysis.bassChroma,
      roleNotes(result.score, "bass"),
      result.analysis.beats,
      result.analysis.duration,
      result.analysis.frameDt,
    );
    expect(chords.length).toBeGreaterThanOrEqual(8);
    expect(chords.slice(0, 8).map((chord) => chord.root)).toEqual([0, 9, 5, 7, 0, 9, 5, 7]);
    expect(chords.slice(0, 4).map((chord) => chord.quality)).toEqual(["maj", "min", "maj", "maj"]);
  }, 120_000);

  it("runs the complete conversion and exports valid files", () => {
    const result = convertAudio(
      wav.samples,
      wav.sampleRate,
      {
        title: "demo",
        start: 0,
        duration: 30,
        mp3: false,
        ogg: false,
        source: { kind: "audio", preview_seconds: 30 },
      },
      () => {},
    );
    const checks = result.project.checks as Record<string, any>;
    expect(checks.a4_period).toBe(254);
    expect(checks.max_notes_per_frame_ok).toBe(true);
    expect(checks.period_range_ok).toBe(true);
    expect(checks.tail_mute_ok).toBe(true);
    expect(checks.render.length_ok).toBe(true);
    expect(checks.render.tail_mute_ok).toBe(true);
    expect(checks.shared_noise_no_overlap).toBe(true);
    expect(checks.shared_noise_period_stable).toBe(true);
    expect(result.project.title).toBe("demo");
    expect(result.project.engine).toMatchObject({ name: "mp3psg-web" });

    const parsed = readMidi(result.originalMidi);
    expect(parsed.notes.length).toBeGreaterThan(50);
    const arranged = readMidi(result.arrangedMidi);
    expect(arranged.notes.length).toBeGreaterThan(100);

    expect(String.fromCharCode(...result.previewWav.slice(0, 4))).toBe("RIFF");
    expect(result.audio.length).toBe(Math.round(30.083333 * 48000));
    expect(result.stats.transcription).toMatchObject({ melody_notes: 59, bass_notes: 60 });
  }, 180_000);
});