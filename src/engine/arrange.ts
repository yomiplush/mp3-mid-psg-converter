/** Score -> three-voice AY-3-8910 arrangement on a 60 Hz frame grid. */

import {
  AY_CLOCK,
  MIX_NOISE_A,
  MIX_NOISE_B,
  MIX_NOISE_C,
  MIX_PORT_DIR,
  MIX_TONE_A,
  MIX_TONE_B,
  MIX_TONE_C,
  OUT_SR,
  PERIOD_MAX,
  PERIOD_MIN,
  clampPeriod,
  getPreset,
  tonePeriod,
  type Preset,
  type Role,
} from "./config";
import { endTime, makeNote, type Note, type Score } from "./score";

export interface PsgNote {
  channel: number;
  pitch: number;
  startFrame: number;
  endFrame: number;
  volume: number;
  role: Role;
  fixed: boolean;
}

export interface NoiseHit {
  startFrame: number;
  endFrame: number;
  period: number;
  volume: number;
  sourcePitch: number;
  channel: number;
  stolen: boolean;
}

export interface FrameState {
  tonePeriod: [number, number, number];
  volume: [number, number, number];
  noisePeriod: number;
  mixer: number;
}

export interface Arrangement {
  preset: Preset;
  frameCount: number;
  frames: FrameState[];
  notes: PsgNote[];
  noiseHits: NoiseHit[];
  warnings: string[];
  tempo: number;
  beats: number[];
  title: string;
  loopStart: number;
  loopEnd: number;
  sourceDuration: number;
}

const KICK = 36;
const SNARE = 38;
const HAT = 42;
const NOISE_PRIORITY: Record<number, number> = { [SNARE]: 3, [KICK]: 2, [HAT]: 1 };
const CHANNEL_ROLES: Role[] = ["melody", "harmony", "bass"];

export function volumeFor(base: number, velocity: number, fixed = false): number {
  const scaled = base * (0.68 + 0.32 * Math.max(0, Math.min(127, Math.round(velocity))) / 127);
  let value = Math.round(scaled);
  if (fixed) value = Math.max(value, base);
  return Math.max(1, Math.min(15, value));
}

export function safePitch(pitch: number, clock: number): number {
  return clampPeriod(pitch, clock).pitch;
}

export function frameOf(seconds: number, frameRate: number, frameCount: number, end = false): number {
  let raw = Math.round(Math.max(0, seconds) * frameRate);
  if (end) raw = Math.max(raw, 1);
  return Math.max(0, Math.min(raw, frameCount));
}

interface VoiceConfig {
  channel: number;
  frameRate: number;
  frameCount: number;
  clock: number;
  baseVolume: number;
  label: string;
  warnings: string[];
}

function resolveVoice(notes: Note[], config: VoiceConfig): PsgNote[] {
  const { channel, frameRate, frameCount, clock, baseVolume, label, warnings } = config;
  const sorted = [...notes].sort((a, b) => {
    const fixedA = a.role === "fixed" || a.source === "fixed" ? 0 : 1;
    const fixedB = b.role === "fixed" || b.source === "fixed" ? 0 : 1;
    return a.start - b.start || fixedA - fixedB || b.pitch - a.pitch;
  });
  const accepted: PsgNote[] = [];
  let dropped = 0;
  let shortened = 0;
  for (const note of sorted) {
    const start = frameOf(note.start, frameRate, frameCount);
    let end = Math.max(start + 1, frameOf(note.end, frameRate, frameCount, true));
    if (start >= frameCount - 2) {
      dropped += 1;
      continue;
    }
    end = Math.min(end, frameCount - 1);
    const fixed = note.role === "fixed" || note.source === "fixed";
    const candidate: PsgNote = {
      channel,
      pitch: safePitch(note.pitch, clock),
      startFrame: start,
      endFrame: end,
      volume: volumeFor(baseVolume, note.velocity, fixed),
      role: note.role,
      fixed,
    };
    let skip = false;
    while (accepted.length && candidate.startFrame < accepted[accepted.length - 1].endFrame) {
      const previous = accepted[accepted.length - 1];
      if (candidate.fixed && !previous.fixed) {
        if (candidate.startFrame > previous.startFrame) {
          previous.endFrame = candidate.startFrame;
          shortened += 1;
          break;
        }
        accepted.pop();
        dropped += 1;
        continue;
      }
      if (previous.fixed && !candidate.fixed) {
        dropped += 1;
        skip = true;
        break;
      }
      if (previous.fixed && candidate.fixed) {
        warnings.push(`${label}: fixed notes overlap at ${note.start.toFixed(2)}s; kept the earlier note`);
        dropped += 1;
        skip = true;
        break;
      }
      if (candidate.startFrame > previous.startFrame) {
        previous.endFrame = candidate.startFrame;
        shortened += 1;
        break;
      }
      accepted.pop();
      dropped += 1;
    }
    if (!skip) accepted.push(candidate);
  }
  if (dropped) warnings.push(`${label}: ${dropped} note(s) dropped where the monophonic voice overlapped`);
  if (shortened) warnings.push(`${label}: ${shortened} note(s) shortened at voice changes`);
  return accepted;
}

function fillHarmony(
  notes: Note[],
  bPitch: Int16Array,
  bVolume: Uint8Array,
  config: {
    frameRate: number;
    frameCount: number;
    preset: Preset;
  },
): PsgNote[] {
  const { frameRate, frameCount, preset } = config;
  const buckets: Array<Array<[number, number]>> = Array.from({ length: frameCount }, () => []);
  for (const note of notes) {
    const start = frameOf(note.start, frameRate, frameCount);
    let end = Math.max(start + 1, frameOf(note.end, frameRate, frameCount, true));
    end = Math.min(end, frameCount - 2);
    if (start >= end) continue;
    const pitch = safePitch(note.pitch, preset.clock);
    const volume = volumeFor(preset.harmonyVolume, note.velocity);
    for (let frame = start; frame < end; frame += 1) buckets[frame].push([pitch, volume]);
  }

  const switchFrames = Math.max(1, preset.arpSwitchFrames);
  const runs: PsgNote[] = [];
  let current: PsgNote | null = null;
  let previousKey: string | null = null;
  let cycle = 0;
  for (let frame = 0; frame < frameCount; frame += 1) {
    const items = buckets[frame].sort((a, b) => a[0] - b[0]);
    const deduped: Array<[number, number]> = [];
    for (const [pitch, volume] of items) {
      const last = deduped[deduped.length - 1];
      if (last && last[0] === pitch) last[1] = Math.max(last[1], volume);
      else deduped.push([pitch, volume]);
    }
    if (deduped.length > preset.maxHarmonyNotes) deduped.length = preset.maxHarmonyNotes;
    if (!deduped.length) {
      previousKey = null;
      current = null;
      continue;
    }
    const key = deduped.map((item) => item[0]).join(",");
    if (key !== previousKey) {
      previousKey = key;
      cycle = 0;
    }
    const [pitch, volume] = deduped[(Math.floor(cycle / switchFrames) % deduped.length)];
    cycle += 1;
    bPitch[frame] = pitch;
    bVolume[frame] = volume;
    if (current && current.pitch === pitch && current.endFrame === frame && current.volume === volume) {
      current.endFrame = frame + 1;
    } else {
      current = {
        channel: 1,
        pitch,
        startFrame: frame,
        endFrame: frame + 1,
        volume,
        role: "harmony",
        fixed: false,
      };
      runs.push(current);
    }
  }
  return runs;
}

function planNoise(
  percussion: Note[],
  bVolume: Uint8Array,
  cVolume: Uint8Array,
  cPitch: Int16Array,
  config: {
    frameRate: number;
    frameCount: number;
    preset: Preset;
    warnings: string[];
  },
): {
  hits: NoiseHit[];
  noiseChannel: Int8Array;
  noiseVolume: Uint8Array;
} {
  const { frameRate, frameCount, preset, warnings } = config;
  const noiseChannel = new Int8Array(frameCount).fill(-1);
  const noiseVolume = new Uint8Array(frameCount);
  const hits: NoiseHit[] = [];
  let busy = 0;
  let dropped = 0;
  let stolen = 0;

  const canStealC = (start: number): boolean => {
    if (start < 3 || start + 3 >= frameCount) return false;
    if (cVolume[start] === 0) return false;
    if (cPitch[start] !== cPitch[start - 1] || cPitch[start] !== cPitch[start - 2]) return false;
    return cVolume[start] > 0 && cVolume[start + 1] > 0 && cVolume[start + 2] > 0;
  };

  for (const event of [...percussion].sort((a, b) => a.start - b.start)) {
    const start = frameOf(event.start, frameRate, frameCount);
    if (start >= frameCount - 3) continue;
    let duration: number;
    let period: number;
    let priority: number;
    if (event.pitch === SNARE) {
      duration = 2;
      period = preset.noiseSnarePeriod;
      priority = NOISE_PRIORITY[SNARE];
    } else if (event.pitch === KICK) {
      duration = 2;
      period = preset.noiseKickPeriod;
      priority = NOISE_PRIORITY[KICK];
    } else {
      duration = 1;
      period = preset.noiseHatPeriod;
      priority = NOISE_PRIORITY[HAT];
    }
    const end = Math.min(frameCount - 2, start + duration);
    if (end <= start) continue;

    let cBusy = false;
    let bBusy = false;
    for (let frame = start; frame <= end; frame += 1) {
      if (cVolume[frame] > 0) cBusy = true;
      if (bVolume[frame] > 0) bBusy = true;
    }
    let channel: number;
    let steal = false;
    if (!cBusy) {
      channel = 2;
    } else if (!bBusy) {
      channel = 1;
    } else if (canStealC(start)) {
      channel = 2;
      steal = true;
    } else {
      busy += 1;
      continue;
    }

    const clashes = hits.filter((hit) => hit.startFrame < end && start < hit.endFrame);
    if (clashes.length) {
      let strongest = clashes[0];
      for (const hit of clashes) {
        if ((NOISE_PRIORITY[hit.sourcePitch] ?? 1) > (NOISE_PRIORITY[strongest.sourcePitch] ?? 1)) {
          strongest = hit;
        }
      }
      if (priority <= (NOISE_PRIORITY[strongest.sourcePitch] ?? 1)) {
        dropped += 1;
        continue;
      }
      for (const hit of clashes) {
        noiseChannel.fill(-1, hit.startFrame, hit.endFrame);
        noiseVolume.fill(0, hit.startFrame, hit.endFrame);
        const index = hits.indexOf(hit);
        if (index >= 0) hits.splice(index, 1);
      }
    }

    if (hits.length) {
      let previous = hits[0];
      for (const hit of hits) if (hit.endFrame > previous.endFrame) previous = hit;
      const gap = start - previous.endFrame;
      if (
        gap < preset.noiseMinGapFrames &&
        priority <= (NOISE_PRIORITY[previous.sourcePitch] ?? 1)
      ) {
        dropped += 1;
        continue;
      }
    }

    const volume = Math.max(8, Math.min(15, Math.round(event.velocity / 8)));
    noiseChannel.fill(channel, start, end);
    noiseVolume.fill(volume, start, end);
    if (steal) stolen += 1;
    hits.push({
      startFrame: start,
      endFrame: end,
      period,
      volume,
      sourcePitch: event.pitch,
      channel,
      stolen: steal,
    });
  }
  if (busy) warnings.push(`noise: ${busy} hit(s) skipped because B and C were sounding`);
  if (dropped) warnings.push(`noise: ${dropped} hit(s) dropped by shared-period priority`);
  if (stolen) warnings.push(`noise: ${stolen} hit(s) borrowed 2 frames from sustained bass`);
  return { hits, noiseChannel, noiseVolume };
}

function copyWithOctaveShift(notes: Note[], semitones: number): Note[] {
  if (!semitones) return notes;
  return notes.map((note) => makeNote({ ...note, pitch: note.pitch + semitones }));
}

export function mixerValue(
  tone: [boolean, boolean, boolean],
  noise: [boolean, boolean, boolean] = [false, false, false],
): number {
  let value = MIX_PORT_DIR;
  if (tone[0]) value |= MIX_TONE_A;
  if (tone[1]) value |= MIX_TONE_B;
  if (tone[2]) value |= MIX_TONE_C;
  if (noise[0]) value = (value & ~MIX_TONE_A) | MIX_NOISE_A;
  if (noise[1]) value = (value & ~MIX_TONE_B) | MIX_NOISE_B;
  if (noise[2]) value = (value & ~MIX_TONE_C) | MIX_NOISE_C;
  return value;
}

export function arrange(
  score: Score,
  presetInput: Preset | string | null = null,
  includePercussion = true,
): Arrangement {
  const preset = typeof presetInput === "string"
    ? getPreset(presetInput)
    : presetInput
      ? { ...presetInput }
      : getPreset("msx");
  const frameRate = preset.frameRate;
  const clock = preset.clock;
  const warnings: string[] = [];
  const end = Math.max(endTime(score), score.duration || 0);
  const frameCount = Math.max(4, Math.ceil((end + 0.03) * frameRate) + 3);

  const melodySource = copyWithOctaveShift(
    score.notes.filter((note) => note.role === "melody" || note.role === "fixed"),
    preset.melodyOctaveShift,
  );
  const bassSource = copyWithOctaveShift(
    score.notes.filter((note) => note.role === "bass"),
    preset.bassOctaveShift,
  );
  const harmonySource = copyWithOctaveShift(
    score.notes.filter((note) => note.role === "harmony"),
    preset.harmonyOctaveShift,
  );
  const percussionSource = score.notes.filter((note) => note.role === "percussion");

  const aNotes = resolveVoice(melodySource, {
    channel: 0,
    frameRate,
    frameCount,
    clock,
    baseVolume: preset.melodyVolume,
    label: "A (melody)",
    warnings,
  });
  const cNotes = resolveVoice(bassSource, {
    channel: 2,
    frameRate,
    frameCount,
    clock,
    baseVolume: preset.bassVolume,
    label: "C (bass)",
    warnings,
  });

  const aPitch = new Int16Array(frameCount).fill(-1);
  const bPitch = new Int16Array(frameCount).fill(-1);
  const cPitch = new Int16Array(frameCount).fill(-1);
  const aVolume = new Uint8Array(frameCount);
  const bVolume = new Uint8Array(frameCount);
  const cVolume = new Uint8Array(frameCount);
  for (const note of aNotes) {
    aPitch.fill(note.pitch, note.startFrame, note.endFrame);
    aVolume.fill(note.volume, note.startFrame, note.endFrame);
  }
  for (const note of cNotes) {
    cPitch.fill(note.pitch, note.startFrame, note.endFrame);
    cVolume.fill(note.volume, note.startFrame, note.endFrame);
    const boostEnd = Math.min(note.endFrame, note.startFrame + preset.bassAttackFrames);
    for (let frame = note.startFrame; frame < boostEnd; frame += 1) {
      cVolume[frame] = Math.min(15, note.volume + preset.bassBoost);
    }
  }
  const bNotes = fillHarmony(harmonySource, bPitch, bVolume, { frameRate, frameCount, preset });

  const aPitchFloat = Float32Array.from(aPitch);
  for (const note of aNotes) {
    if (note.fixed) continue;
    if (note.endFrame - note.startFrame < preset.vibratoDelayFrames + 6) continue;
    const delay = preset.vibratoDelayFrames;
    for (let frame = note.startFrame + delay; frame < note.endFrame; frame += 1) {
      const ramp = Math.min(1, (frame - note.startFrame - delay) / 4);
      const phase =
        (2 * Math.PI * preset.vibratoHz * (frame - note.startFrame - delay)) / frameRate;
      aPitchFloat[frame] = note.pitch + preset.vibratoDepthSemis * ramp * Math.sin(phase);
    }
  }

  let hits: NoiseHit[] = [];
  let noiseChannel: Int8Array = new Int8Array(frameCount).fill(-1);
  let noiseVolume: Uint8Array = new Uint8Array(frameCount);
  if (includePercussion && percussionSource.length) {
    const planned = planNoise(percussionSource, bVolume, cVolume, cPitch, {
      frameRate,
      frameCount,
      preset,
      warnings,
    });
    hits = planned.hits;
    noiseChannel = planned.noiseChannel;
    noiseVolume = planned.noiseVolume;
    if (!hits.length) warnings.push("noise: no free B/C slot for the detected percussion");
  }

  const periodsByFrame = new Uint8Array(frameCount);
  for (const hit of hits) {
    periodsByFrame.fill(hit.period, hit.startFrame, hit.endFrame);
  }
  let currentPeriod = preset.noiseHatPeriod;
  for (let frame = 0; frame < frameCount; frame += 1) {
    if (periodsByFrame[frame] !== 0) currentPeriod = periodsByFrame[frame];
    periodsByFrame[frame] = currentPeriod;
  }

  const frames: FrameState[] = [];
  const lastPeriod = [1, 1, 1];
  for (let frame = 0; frame < frameCount; frame += 1) {
    const pitches: Array<number | null> = [
      aVolume[frame] > 0 ? aPitchFloat[frame] : null,
      bVolume[frame] > 0 ? bPitch[frame] : null,
      cVolume[frame] > 0 ? cPitch[frame] : null,
    ];
    let volumes: [number, number, number] = [aVolume[frame], bVolume[frame], cVolume[frame]];
    let tone: [boolean, boolean, boolean] = [volumes[0] > 0, volumes[1] > 0, volumes[2] > 0];
    let noise: [boolean, boolean, boolean] = [false, false, false];
    if (noiseChannel[frame] >= 0) {
      const channel = noiseChannel[frame];
      volumes[channel] = noiseVolume[frame];
      tone[channel] = false;
      noise[channel] = true;
      pitches[channel] = null;
    }
    if (frame >= frameCount - 2) {
      volumes = [0, 0, 0];
      tone = [false, false, false];
      noise = [false, false, false];
    }
    const periods: [number, number, number] = [lastPeriod[0], lastPeriod[1], lastPeriod[2]];
    for (let channel = 0; channel < 3; channel += 1) {
      const pitch = pitches[channel];
      if (pitch !== null) {
        periods[channel] = tonePeriod(pitch, clock);
        lastPeriod[channel] = periods[channel];
      } else if (frame < frameCount - 2) {
        periods[channel] = lastPeriod[channel];
      }
    }
    frames.push({
      tonePeriod: periods,
      volume: volumes,
      noisePeriod: periodsByFrame[frame],
      mixer: mixerValue(tone, noise),
    });
  }

  const notes = [...aNotes, ...bNotes, ...cNotes].sort(
    (a, b) => a.startFrame - b.startFrame || a.channel - b.channel,
  );
  const loopEnd = Math.max(1, frameCount - 2);
  if (!notes.length) warnings.push("no playable notes; the arrangement is silent");
  if (!aNotes.length) warnings.push("A channel has no melody notes");

  return {
    preset,
    frameCount,
    frames,
    notes,
    noiseHits: hits,
    warnings,
    tempo: score.tempo,
    beats: [...score.beats],
    title: score.title,
    loopStart: 0,
    loopEnd,
    sourceDuration: end,
  };
}

export function psgNoteToNote(note: PsgNote, frameRate: number): Note {
  return makeNote({
    pitch: note.pitch,
    start: note.startFrame / frameRate,
    end: Math.max(note.startFrame + 1, note.endFrame) / frameRate,
    velocity: Math.max(1, Math.min(127, Math.round(note.volume * 8.5))),
    role: CHANNEL_ROLES[note.channel] ?? "melody",
    confidence: 1,
    source: "psg",
  });
}

export function arrangementToScore(arrangement: Arrangement): Score {
  const notes = arrangement.notes.map((note) => psgNoteToNote(note, arrangement.preset.frameRate));
  for (const hit of arrangement.noiseHits) {
    notes.push(
      makeNote({
        pitch: hit.sourcePitch,
        start: hit.startFrame / arrangement.preset.frameRate,
        end: Math.max(hit.startFrame + 1, hit.endFrame) / arrangement.preset.frameRate,
        velocity: Math.max(1, Math.min(127, hit.volume * 8)),
        role: "percussion",
        confidence: 1,
        source: "psg-noise",
      }),
    );
  }
  notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
  return {
    notes,
    tempo: arrangement.tempo,
    beats: [...arrangement.beats],
    duration: arrangement.frameCount / arrangement.preset.frameRate,
    title: arrangement.title,
    warnings: [...arrangement.warnings],
    source: { kind: "psg", preset: arrangement.preset.name },
  };
}

export function arrangementStats(arrangement: Arrangement): Record<string, unknown> {
  const counts = [0, 0, 0];
  for (const note of arrangement.notes) counts[note.channel] = (counts[note.channel] ?? 0) + 1;
  return {
    frames: arrangement.frameCount,
    duration: Math.round((arrangement.frameCount / arrangement.preset.frameRate) * 1000) / 1000,
    preset: arrangement.preset.name,
    clock: arrangement.preset.clock,
    frameRate: arrangement.preset.frameRate,
    notes: { A: counts[0], B: counts[1], C: counts[2] },
    noiseHits: arrangement.noiseHits.length,
    loop: { start: arrangement.loopStart, end: arrangement.loopEnd },
    warnings: [...arrangement.warnings],
  };
}

export function loopRestoreState(arrangement: Arrangement): Record<string, unknown> {
  const state = arrangement.frames[arrangement.loopStart] ?? {
    tonePeriod: [1, 1, 1],
    volume: [0, 0, 0],
    noisePeriod: 5,
    mixer: MIX_PORT_DIR,
  };
  return {
    frame: arrangement.loopStart,
    tonePeriod: [...state.tonePeriod],
    volume: [...state.volume],
    noisePeriod: state.noisePeriod,
    mixer: state.mixer,
    sample: Math.round((arrangement.loopStart / arrangement.preset.frameRate) * OUT_SR),
  };
}

export function registerEvents(arrangement: Arrangement): number[][] {
  const events: number[][] = [
    [0, 11, 0],
    [0, 12, 0],
    [0, 13, 0],
  ];
  const previous = new Map<number, number>();
  const regsFor = (state: FrameState): number[] => {
    const [a, b, c] = state.tonePeriod;
    const [va, vb, vc] = state.volume;
    return [
      a & 0xff,
      (a >> 8) & 0x0f,
      b & 0xff,
      (b >> 8) & 0x0f,
      c & 0xff,
      (c >> 8) & 0x0f,
      state.noisePeriod & 0x1f,
      state.mixer & 0xff,
      va & 0x1f,
      vb & 0x1f,
      vc & 0x1f,
    ];
  };
  for (let frame = 0; frame < arrangement.frames.length; frame += 1) {
    const values = regsFor(arrangement.frames[frame]);
    for (let reg = 0; reg < values.length; reg += 1) {
      if (previous.get(reg) !== values[reg]) {
        events.push([frame, reg, values[reg]]);
        previous.set(reg, values[reg]);
      }
    }
  }
  return events;
}

export function presetToJSON(preset: Preset): Record<string, unknown> {
  return {
    name: preset.name,
    clock: preset.clock,
    frame_rate: preset.frameRate,
    vibrato_hz: preset.vibratoHz,
    vibrato_depth_semis: preset.vibratoDepthSemis,
    vibrato_delay_frames: preset.vibratoDelayFrames,
    arp_switch_frames: preset.arpSwitchFrames,
    bass_attack_frames: preset.bassAttackFrames,
    bass_boost: preset.bassBoost,
    melody_volume: preset.melodyVolume,
    harmony_volume: preset.harmonyVolume,
    bass_volume: preset.bassVolume,
    max_harmony_notes: preset.maxHarmonyNotes,
    noise_min_gap_frames: preset.noiseMinGapFrames,
    noise_snare_period: preset.noiseSnarePeriod,
    noise_hat_period: preset.noiseHatPeriod,
    noise_kick_period: preset.noiseKickPeriod,
    melody_octave_shift: preset.melodyOctaveShift,
    bass_octave_shift: preset.bassOctaveShift,
    harmony_octave_shift: preset.harmonyOctaveShift,
    volume_curve: preset.volumeCurve,
  };
}

export function verifyArrangement(arrangement: Arrangement): Record<string, unknown> {
  const frames = arrangement.frames;
  const frameCount = frames.length;
  const active = new Int32Array(frameCount);
  for (const note of arrangement.notes) {
    const start = Math.max(0, Math.min(frameCount, note.startFrame));
    const end = Math.max(start, Math.min(frameCount, note.endFrame));
    for (let frame = start; frame < end; frame += 1) active[frame] += 1;
  }
  const noiseFrames = new Int32Array(frameCount);
  let periodsStable = true;
  for (const hit of arrangement.noiseHits) {
    const start = Math.max(0, Math.min(frameCount, hit.startFrame));
    const end = Math.max(start, Math.min(frameCount, hit.endFrame));
    for (let frame = start; frame < end; frame += 1) noiseFrames[frame] += 1;
    const period = start < frameCount ? frames[start].noisePeriod : null;
    for (let frame = start; frame < end; frame += 1) {
      if (frames[frame].noisePeriod !== period) periodsStable = false;
    }
  }
  let periodsOk = true;
  for (const frame of frames) {
    for (const period of frame.tonePeriod) {
      if (period < PERIOD_MIN || period > PERIOD_MAX) periodsOk = false;
    }
  }
  let maxActive = 0;
  let maxNoise = 0;
  for (let frame = 0; frame < frameCount; frame += 1) {
    maxActive = Math.max(maxActive, active[frame]);
    maxNoise = Math.max(maxNoise, noiseFrames[frame]);
  }
  return {
    a4Period: tonePeriod(69, AY_CLOCK),
    a4PeriodExpected: 254,
    maxNotesPerFrame: maxActive,
    maxNotesPerFrameOk: maxActive <= 3,
    periodRangeOk: periodsOk,
    tailMuteOk: frames.slice(-2).every((frame) => frame.volume.every((value) => value === 0)),
    frameRate: arrangement.preset.frameRate,
    frameSeconds: 1 / arrangement.preset.frameRate,
    frames: frameCount,
    duration: frameCount / arrangement.preset.frameRate,
    notes: {
      A: arrangement.notes.filter((note) => note.channel === 0).length,
      B: arrangement.notes.filter((note) => note.channel === 1).length,
      C: arrangement.notes.filter((note) => note.channel === 2).length,
    },
    noiseHits: arrangement.noiseHits.length,
    sharedNoiseNoOverlap: maxNoise <= 1,
    sharedNoisePeriodStable: periodsStable,
    loopRestore: loopRestoreState(arrangement),
  };
}