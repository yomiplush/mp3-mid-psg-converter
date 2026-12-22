/** Audio -> note score transcription (melody first, three-voice friendly). */

import { analyse as runAnalysis, PITCHES, type Analysis } from "./analysis";
import { noteName } from "./config";
import { estimateChords } from "./chords";
import { extractPercussion } from "./percussion";
import {
  bridgeShortGaps,
  refineNotePitches,
  snapToGrid,
  snapToOnsets,
  trackToNotes,
  viterbiPitch,
} from "./pitch";
import { makeNote, normalizeScore, roleNotes, tempoFromBeats, type Note, type Score } from "./score";

export interface TranscribeOptions {
  melodyEngine?: "salience" | "auto" | "pyin";
  useChords?: boolean;
  usePercussion?: boolean;
  melodyMinDuration?: number;
  bassMinDuration?: number;
  chordMinScore?: number;
  bassLow?: number;
  bassHigh?: number;
  melodyLow?: number;
  melodyHigh?: number;
}

export interface TranscribeStats {
  melodyNotes: number;
  harmonyNotes: number;
  bassNotes: number;
  percussionNotes: number;
  melodyCoverage: number;
  tempo: number;
  melodyEngine: string;
  melodyRange?: [string, string];
}

export interface TranscribeResult {
  score: Score;
  analysis: Analysis;
  stats: TranscribeStats;
  melodyEngine: string;
}

export function transcribe(
  samples: Float32Array,
  sr: number,
  options: TranscribeOptions = {},
  progress?: (message: string) => void,
): TranscribeResult {
  const {
    useChords = true,
    usePercussion = true,
    melodyMinDuration = 0.06,
    bassMinDuration = 0.12,
    chordMinScore = 0.5,
    bassLow = 28,
    bassHigh = 55,
  } = options;

  const report = (message: string) => progress?.(message);
  report("analysing spectrum and beats");
  const analysis = runAnalysis(samples, sr);
  const duration = analysis.duration;
  const frameDt = analysis.frameDt;

  report("tracking melody (harmonic salience)");
  const melodyTrack = viterbiPitch(analysis.salience, analysis.frames, PITCHES, {
    lowPitch: 55,
    highPitch: 96,
    frameDt,
    intervalPenalty: 0.38,
    octavePenalty: 1.1,
    restPenalty: 2.4,
    restLevel: 0.15,
    registerBias: 0.35,
  });
  const melodyNotes = trackToNotes(melodyTrack, frameDt, {
    role: "melody",
    minDuration: melodyMinDuration,
    maxGap: 0.05,
    minConfidence: 0.04,
    velocityScale: 84,
  });
  const melodyCoverage =
    melodyNotes.reduce((sum, note) => sum + (note.end - note.start), 0) / Math.max(duration, 1e-6);

  report("tracking bass");
  const bassTrack = viterbiPitch(analysis.salience, analysis.frames, PITCHES, {
    lowPitch: bassLow,
    highPitch: bassHigh,
    frameDt,
    intervalPenalty: 0.55,
    octavePenalty: 1.0,
    restPenalty: 2.1,
    restLevel: 0.15,
    registerBias: -0.1,
  });
  const bassNotes = trackToNotes(bassTrack, frameDt, {
    role: "bass",
    minDuration: bassMinDuration,
    maxGap: 0.07,
    minConfidence: 0.03,
    velocityScale: 80,
  }).map((note) => makeNote({ ...note, role: "bass" }));
  refineNotePitches(samples, sr, bassNotes, { lowPitch: bassLow, highPitch: bassHigh });
  const onsetTimes = analysis.onsetFrames.map((frame) => frame * frameDt);
  snapToOnsets(bassNotes, onsetTimes, 0.14);
  snapToGrid(bassNotes, analysis.beats, 0.15);
  bridgeShortGaps(bassNotes);

  const harmonyNotes: Note[] = [];
  if (useChords) {
    report("estimating chords");
    const chords = estimateChords(
      analysis.chroma,
      analysis.bassChroma,
      bassNotes,
      analysis.beats,
      duration,
      frameDt,
    );
    for (const chord of chords) {
      if (chord.root < 0 || chord.score < chordMinScore) continue;
      if (chord.end - chord.start < 0.12) continue;
      for (const pitch of chord.pitches.slice(0, 3)) {
        harmonyNotes.push(
          makeNote({
            pitch,
            start: chord.start,
            end: chord.end,
            velocity: Math.round(58 + 30 * Math.min(1, chord.score)),
            role: "harmony",
            confidence: Math.min(1, chord.score),
            source: "auto",
          }),
        );
      }
    }
  }

  let percussionNotes: Note[] = [];
  if (usePercussion) {
    report("detecting percussion");
    percussionNotes = extractPercussion(
      analysis.magnitude,
      analysis.frames,
      analysis.bins,
      sr,
      analysis.nFft,
      analysis.hop,
      analysis.onsetFrames,
      duration,
    );
  }

  const warnings: string[] = [];
  if (!melodyNotes.length) {
    warnings.push("no melody notes were detected; try a louder or more monophonic section");
  }
  if (!harmonyNotes.length) warnings.push("no stable chord accompaniment was found");
  if (!bassNotes.length) warnings.push("no bass line was found");
  if (melodyCoverage < 0.2) warnings.push("melody coverage is partial; the mix may be dense");

  const score = normalizeScore({
    notes: [...melodyNotes, ...harmonyNotes, ...bassNotes, ...percussionNotes],
    tempo: tempoFromBeats(analysis.beats, analysis.tempo || 120),
    beats: analysis.beats,
    duration,
    title: "",
    warnings,
    source: {
      kind: "audio",
      melodyEngine: "salience",
      sr,
      hop: analysis.hop,
      nFft: analysis.nFft,
    },
  });

  const melody = roleNotes(score, "melody");
  const stats: TranscribeStats = {
    melodyNotes: melody.length,
    harmonyNotes: roleNotes(score, "harmony").length,
    bassNotes: roleNotes(score, "bass").length,
    percussionNotes: roleNotes(score, "percussion").length,
    melodyCoverage: Math.round(melodyCoverage * 1000) / 1000,
    tempo: Math.round(score.tempo * 100) / 100,
    melodyEngine: "salience",
  };
  if (melody.length) {
    const pitches = melody.map((note) => note.pitch);
    stats.melodyRange = [noteName(Math.min(...pitches)), noteName(Math.max(...pitches))];
  }
  return { score, analysis, stats, melodyEngine: "salience" };
}