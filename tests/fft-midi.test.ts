import { describe, expect, it } from "vitest";
import { FFT } from "../src/engine/fft";
import { readMidi, writeScoreMidi } from "../src/engine/midi";
import { makeNote, type Score } from "../src/engine/score";

describe("FFT", () => {
  it("finds a pure tone at the expected bin", () => {
    const n = 1024;
    const sampleRate = 8000;
    const frequency = 125; // bin 16 exactly
    const fft = new FFT(n);
    const re = new Float64Array(n);
    const im = new Float64Array(n);
    for (let i = 0; i < n; i += 1) re[i] = Math.sin((2 * Math.PI * frequency * i) / sampleRate);
    fft.transform(re, im);
    let best = 0;
    let bestMagnitude = 0;
    for (let bin = 1; bin < n / 2; bin += 1) {
      const magnitude = Math.hypot(re[bin], im[bin]);
      if (magnitude > bestMagnitude) {
        bestMagnitude = magnitude;
        best = bin;
      }
    }
    expect(best).toBe(16);
  });
});

function sampleScore(): Score {
  return {
    notes: [
      makeNote({ pitch: 69, start: 0, end: 0.5, role: "melody" }),
      makeNote({ pitch: 72, start: 0.5, end: 1, role: "melody" }),
      makeNote({ pitch: 60, start: 0, end: 1, role: "harmony" }),
      makeNote({ pitch: 64, start: 0, end: 1, role: "harmony" }),
      makeNote({ pitch: 36, start: 0, end: 1, role: "bass" }),
    ],
    tempo: 120,
    beats: [0, 0.5, 1],
    duration: 1,
    title: "roundtrip",
    warnings: [],
    source: {},
  };
}

describe("MIDI", () => {
  it("round-trips notes and roles", () => {
    const path = writeScoreMidi(sampleScore());
    const parsed = readMidi(path);
    expect(parsed.notes.length).toBeGreaterThanOrEqual(5);
    const melody = parsed.notes.filter((note) => note.role === "melody");
    const bass = parsed.notes.filter((note) => note.role === "bass");
    expect(melody.map((note) => note.pitch)).toEqual([69, 72]);
    expect(bass.map((note) => note.pitch)).toEqual([36]);
    for (const note of parsed.notes) expect(note.end).toBeGreaterThan(note.start);
    expect(melody[1].start).toBeCloseTo(0.5, 2);
  });
});