import { describe, expect, it } from "vitest";
import {
  arrange,
  arrangementToScore,
  mixerValue,
  verifyArrangement,
  type Arrangement,
} from "../src/engine/arrange";
import {
  MIX_NOISE_C,
  MIX_PORT_DIR,
  MIX_TONE_C,
  PERIOD_MAX,
  PERIOD_MIN,
  getPreset,
  midiToHz,
  tonePeriod,
} from "../src/engine/config";
import { readMidi, writeScoreMidi } from "../src/engine/midi";
import { render } from "../src/engine/render";
import { makeNote, normalizeScore, type Note, type Score } from "../src/engine/score";

function scoreWith(notes: Note[], duration = 1.5, tempo = 120): Score {
  const beats: number[] = [];
  for (let i = 0; i * 0.5 <= duration + 0.5; i += 1) beats.push(i * 0.5);
  return normalizeScore({
    notes,
    tempo,
    beats,
    duration,
    title: "",
    warnings: [],
    source: {},
  });
}

function maxPolyphony(arrangement: Arrangement): number {
  const counts = new Int32Array(arrangement.frameCount);
  for (const note of arrangement.notes) {
    for (let frame = note.startFrame; frame < note.endFrame; frame += 1) counts[frame] += 1;
  }
  return Math.max(0, ...counts);
}

describe("arrangement", () => {
  it("keeps three monophonic channels and valid frames", () => {
    const score = scoreWith([
      makeNote({ pitch: 72, start: 0, end: 0.4, role: "melody" }),
      makeNote({ pitch: 74, start: 0.2, end: 0.6, role: "melody" }),
      makeNote({ pitch: 36, start: 0, end: 0.5, role: "bass" }),
      makeNote({ pitch: 40, start: 0.25, end: 0.8, role: "bass" }),
      makeNote({ pitch: 60, start: 0, end: 1, role: "harmony" }),
      makeNote({ pitch: 64, start: 0, end: 1, role: "harmony" }),
      makeNote({ pitch: 67, start: 0, end: 1, role: "harmony" }),
    ]);
    const arrangement = arrange(score);
    expect(maxPolyphony(arrangement)).toBeLessThanOrEqual(3);
    for (const note of arrangement.notes) {
      expect(note.endFrame - note.startFrame).toBeGreaterThanOrEqual(1);
      expect(note.startFrame).toBeGreaterThanOrEqual(0);
      expect(note.endFrame).toBeLessThanOrEqual(arrangement.frameCount);
    }
    for (const state of arrangement.frames) {
      for (const period of state.tonePeriod) {
        expect(period).toBeGreaterThanOrEqual(PERIOD_MIN);
        expect(period).toBeLessThanOrEqual(PERIOD_MAX);
      }
    }
  });

  it("mutes the tail and protects the I/O port bits", () => {
    const arrangement = arrange(scoreWith([makeNote({ pitch: 69, start: 0, end: 1, role: "melody" })]));
    for (const state of arrangement.frames.slice(-2)) {
      expect(state.volume).toEqual([0, 0, 0]);
      expect(state.mixer).toBe(MIX_PORT_DIR);
    }
  });

  it("uses period 254 for A4", () => {
    const arrangement = arrange(scoreWith([makeNote({ pitch: 69, start: 0, end: 1, role: "melody" })]));
    const periods = arrangement.frames
      .filter((state) => state.volume[0] > 0)
      .map((state) => state.tonePeriod[0]);
    expect(periods).toContain(254);
  });

  it("lets a fixed note win over the normal melody", () => {
    const arrangement = arrange(
      scoreWith([
        makeNote({ pitch: 72, start: 0, end: 1, role: "melody" }),
        makeNote({ pitch: 76, start: 0.5, end: 0.8, role: "fixed" }),
      ]),
    );
    const melody = arrangement.notes.filter((note) => note.channel === 0);
    expect(melody.map((note) => note.pitch).sort((a, b) => a - b)).toEqual([72, 76]);
    const fixed = melody.find((note) => note.pitch === 76)!;
    const normal = melody.find((note) => note.pitch === 72)!;
    expect(normal.endFrame).toBeLessThanOrEqual(fixed.startFrame);
  });

  it("applies vibrato to long melody notes", () => {
    const arrangement = arrange(scoreWith([makeNote({ pitch: 69, start: 0, end: 1.4, role: "melody" })]));
    const periods = new Set(
      arrangement.frames.slice(0, 80).filter((state) => state.volume[0] > 0).map((state) => state.tonePeriod[0]),
    );
    expect(periods.size).toBeGreaterThan(1);
  });

  it("arpeggiates harmony in two-frame steps", () => {
    const arrangement = arrange(
      scoreWith([
        makeNote({ pitch: 60, start: 0, end: 1, role: "harmony" }),
        makeNote({ pitch: 64, start: 0, end: 1, role: "harmony" }),
        makeNote({ pitch: 67, start: 0, end: 1, role: "harmony" }),
      ]),
    );
    const periods = new Set(
      arrangement.frames.slice(0, 12).filter((state) => state.volume[1] > 0).map((state) => state.tonePeriod[1]),
    );
    expect(periods.size).toBeGreaterThanOrEqual(2);
    expect(periods.size).toBeLessThanOrEqual(3);
  });

  it("boosts bass attacks", () => {
    const arrangement = arrange(scoreWith([makeNote({ pitch: 36, start: 0, end: 0.8, role: "bass" })]));
    expect(arrangement.frames[0].volume[2]).toBeGreaterThan(arrangement.frames[20].volume[2]);
  });

  it("uses a free bass slot for noise", () => {
    const arrangement = arrange(
      scoreWith([
        makeNote({ pitch: 36, start: 0, end: 0.3, role: "bass" }),
        makeNote({ pitch: 38, start: 0.6, end: 0.65, role: "percussion" }),
      ]),
    );
    expect(arrangement.noiseHits).toHaveLength(1);
    const hit = arrangement.noiseHits[0];
    expect(hit.stolen).toBe(false);
    expect(arrangement.frames[hit.startFrame].mixer & MIX_NOISE_C).toBeTruthy();
    expect(arrangement.frames[hit.startFrame].volume[2]).toBe(hit.volume);
    expect(arrangement.frames[hit.endFrame].mixer & MIX_NOISE_C).toBeFalsy();
  });

  it("borrows a sustained bass note and restores it", () => {
    const arrangement = arrange(
      scoreWith([
        makeNote({ pitch: 36, start: 0, end: 1, role: "bass" }),
        makeNote({ pitch: 60, start: 0, end: 1, role: "harmony" }),
        makeNote({ pitch: 64, start: 0, end: 1, role: "harmony" }),
        makeNote({ pitch: 38, start: 0.4, end: 0.45, role: "percussion" }),
      ]),
    );
    expect(arrangement.noiseHits).toHaveLength(1);
    const hit = arrangement.noiseHits[0];
    expect(hit.stolen).toBe(true);
    expect(arrangement.frames[hit.startFrame].mixer & MIX_NOISE_C).toBeTruthy();
    const restored = arrangement.frames[hit.endFrame];
    expect(restored.mixer & MIX_TONE_C).toBeTruthy();
    expect(restored.volume[2]).toBeGreaterThan(0);
  });

  it("prefers snare over hat for the shared noise period", () => {
    const arrangement = arrange(
      scoreWith([
        makeNote({ pitch: 36, start: 0, end: 0.3, role: "bass" }),
        makeNote({ pitch: 42, start: 0.6, end: 0.62, role: "percussion" }),
        makeNote({ pitch: 38, start: 0.6, end: 0.62, role: "percussion" }),
      ]),
    );
    expect(arrangement.noiseHits).toHaveLength(1);
    expect(arrangement.noiseHits[0].sourcePitch).toBe(38);
    expect(arrangement.noiseHits[0].period).toBe(getPreset("msx").noiseSnarePeriod);
  });

  it("can disable noise scheduling", () => {
    const arrangement = arrange(
      scoreWith([
        makeNote({ pitch: 36, start: 0, end: 0.3, role: "bass" }),
        makeNote({ pitch: 38, start: 0.6, end: 0.65, role: "percussion" }),
      ]),
      null,
      false,
    );
    expect(arrangement.noiseHits).toEqual([]);
  });

  it("passes all acceptance checks", () => {
    const arrangement = arrange(
      scoreWith([
        makeNote({ pitch: 69, start: 0, end: 0.9, role: "melody" }),
        makeNote({ pitch: 36, start: 0, end: 0.9, role: "bass" }),
        makeNote({ pitch: 60, start: 0, end: 0.9, role: "harmony" }),
        makeNote({ pitch: 64, start: 0, end: 0.9, role: "harmony" }),
      ]),
    );
    const checks = verifyArrangement(arrangement);
    expect(checks.a4Period).toBe(254);
    expect(checks.maxNotesPerFrameOk).toBe(true);
    expect(checks.periodRangeOk).toBe(true);
    expect(checks.tailMuteOk).toBe(true);
    expect(checks.sharedNoiseNoOverlap).toBe(true);
    expect(checks.sharedNoisePeriodStable).toBe(true);
  });

  it("exports the arranged score back to MIDI", () => {
    const arrangement = arrange(
      scoreWith([
        makeNote({ pitch: 69, start: 0, end: 0.5, role: "melody" }),
        makeNote({ pitch: 36, start: 0, end: 0.5, role: "bass" }),
      ]),
    );
    const bytes = writeScoreMidi(arrangementToScore(arrangement));
    const parsed = readMidi(bytes);
    expect(parsed.notes.length).toBeGreaterThan(0);
    expect(parsed.notes.some((note) => note.role === "melody")).toBe(true);
  });

  it("keeps mixer bits when a noise channel takes over", () => {
    const value = mixerValue([true, false, false], [false, false, true]);
    expect(value & 0xc0).toBe(0xc0);
    expect(value & MIX_NOISE_C).toBeTruthy();
    expect(value & MIX_TONE_C).toBeFalsy();
  });
});

describe("PSG renderer", () => {
  const score = scoreWith([makeNote({ pitch: 69, start: 0, end: 1, role: "melody" })], 1.2);
  const arrangement = arrange(score);

  it("matches the frame grid length", () => {
    const samples = render(arrangement);
    expect(samples.length).toBe(Math.round((arrangement.frameCount / 60) * 48000));
    expect(samples).toBeInstanceOf(Float32Array);
  });

  it("sounds at 440 Hz for A4", () => {
    const samples = render(arrangement);
    const start = Math.floor(0.15 * 48000);
    const end = Math.floor(0.85 * 48000);
    const chunk = samples.slice(start, end);
    let maxMagnitude = 0;
    let bestBin = 0;
    // Use a simple DFT over the expected frequency range to avoid a large FFT in the test.
    for (let bin = 400; bin <= 480; bin += 1) {
      let real = 0;
      let imaginary = 0;
      for (let i = 0; i < chunk.length; i += 1) {
        const angle = (2 * Math.PI * bin * i) / 48000;
        real += chunk[i] * Math.cos(angle);
        imaginary -= chunk[i] * Math.sin(angle);
      }
      const magnitude = Math.hypot(real, imaginary);
      if (magnitude > maxMagnitude) {
        maxMagnitude = magnitude;
        bestBin = bin;
      }
    }
    expect(bestBin).toBeGreaterThanOrEqual(438);
    expect(bestBin).toBeLessThanOrEqual(442);
  });

  it("normalises, mutes the tail, and has no DC offset", () => {
    const samples = render(arrangement);
    let peak = 0;
    let sum = 0;
    for (const value of samples) {
      peak = Math.max(peak, Math.abs(value));
      sum += value;
    }
    expect(peak).toBeLessThanOrEqual(0.9);
    let tailPeak = 0;
    for (const value of samples.slice(-400)) tailPeak = Math.max(tailPeak, Math.abs(value));
    expect(tailPeak).toBeLessThan(0.02);
    expect(Math.abs(sum / samples.length)).toBeLessThan(0.01);
    expect(midiToHz(69)).toBeCloseTo(440, 6);
    expect(tonePeriod(69)).toBe(254);
  });

  it("repeats the loop region", () => {
    const once = render(arrangement);
    const three = render(arrangement, { loops: 2 });
    const loopFrames = arrangement.loopEnd - arrangement.loopStart;
    const expected = ((arrangement.frameCount + 2 * loopFrames) / 60) * 48000;
    expect(Math.abs(three.length - expected)).toBeLessThan(2);
    expect(three.length).toBeGreaterThan(once.length);
    let tailPeak = 0;
    for (const value of three.slice(-400)) tailPeak = Math.max(tailPeak, Math.abs(value));
    expect(tailPeak).toBeLessThan(0.02);
  });
});