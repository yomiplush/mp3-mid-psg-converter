/** Shared constants and presets for the MP3 -> MIDI -> AY-3-8910 pipeline. */

export type Role = "melody" | "bass" | "harmony" | "percussion" | "fixed";

export const VERSION = "1.0.0";
export const SCHEMA = "mp3psg/project";
export const SCHEMA_VERSION = 1;

export const AY_CLOCK = 1_789_773;
export const FRAME_RATE = 60;
export const OUT_SR = 48_000;
export const INTERNAL_OVERSAMPLE = 8;
export const PERIOD_MIN = 1;
export const PERIOD_MAX = 4095;

export const ANALYSIS_SR = 22_050;
export const ANALYSIS_HOP = 256;
export const ANALYSIS_NFFT = 2048;

export const DEFAULT_PREVIEW_SECONDS = 30;
export const MAX_INPUT_SECONDS = 600;

/** AY output levels 0..15 (0 = mute, 1..15 = ~2 dB logarithmic steps). */
export const VOLUME_TABLE: number[] = [
  0,
  ...Array.from({ length: 15 }, (_, index) => Number((1.41 ** (index + 1 - 15)).toFixed(6))),
];

export const MIX_TONE_A = 0x01;
export const MIX_TONE_B = 0x02;
export const MIX_TONE_C = 0x04;
export const MIX_NOISE_A = 0x08;
export const MIX_NOISE_B = 0x10;
export const MIX_NOISE_C = 0x20;
export const MIX_PORT_DIR = 0xc0;

export const REG_TONE_A_FINE = 0;
export const REG_TONE_A_COARSE = 1;
export const REG_TONE_B_FINE = 2;
export const REG_TONE_B_COARSE = 3;
export const REG_TONE_C_FINE = 4;
export const REG_TONE_C_COARSE = 5;
export const REG_NOISE = 6;
export const REG_MIXER = 7;
export const REG_VOL_A = 8;
export const REG_VOL_B = 9;
export const REG_VOL_C = 10;
export const REG_ENV_FINE = 11;
export const REG_ENV_COARSE = 12;
export const REG_ENV_SHAPE = 13;

export const GM_MELODY = 80;
export const GM_HARMONY = 0;
export const GM_BASS = 38;
export const GM_DRUMS_CHANNEL = 9;
export const MIDI_TICKS_PER_BEAT = 480;

export interface Preset {
  name: string;
  clock: number;
  frameRate: number;
  vibratoHz: number;
  vibratoDepthSemis: number;
  vibratoDelayFrames: number;
  arpSwitchFrames: number;
  bassAttackFrames: number;
  bassBoost: number;
  melodyVolume: number;
  harmonyVolume: number;
  bassVolume: number;
  maxHarmonyNotes: number;
  noiseMinGapFrames: number;
  noiseSnarePeriod: number;
  noiseHatPeriod: number;
  noiseKickPeriod: number;
  melodyOctaveShift: number;
  bassOctaveShift: number;
  harmonyOctaveShift: number;
  volumeCurve: "log" | "linear";
}

function makePreset(overrides: Partial<Preset> = {}): Preset {
  return {
    name: "msx",
    clock: AY_CLOCK,
    frameRate: FRAME_RATE,
    vibratoHz: 5.5,
    vibratoDepthSemis: 0.14,
    vibratoDelayFrames: 12,
    arpSwitchFrames: 2,
    bassAttackFrames: 2,
    bassBoost: 2,
    melodyVolume: 13,
    harmonyVolume: 10,
    bassVolume: 13,
    maxHarmonyNotes: 3,
    noiseMinGapFrames: 6,
    noiseSnarePeriod: 10,
    noiseHatPeriod: 5,
    noiseKickPeriod: 24,
    melodyOctaveShift: 0,
    bassOctaveShift: 0,
    harmonyOctaveShift: 0,
    volumeCurve: "log",
    ...overrides,
  };
}

export const PRESETS: Record<string, Preset> = {
  msx: makePreset(),
  "msx-high": makePreset({ name: "msx-high", melodyOctaveShift: 12 }),
  "msx-soft": makePreset({
    name: "msx-soft",
    melodyVolume: 12,
    harmonyVolume: 9,
    bassVolume: 12,
    noiseMinGapFrames: 10,
  }),
};

export function getPreset(name: string): Preset {
  const preset = PRESETS[name];
  if (!preset) throw new Error(`unknown preset ${name}`);
  return { ...preset };
}

export function midiToHz(pitch: number): number {
  return 440 * 2 ** ((pitch - 69) / 12);
}

export function hzToMidi(hz: number): number {
  return 69 + 12 * Math.log2(hz / 440);
}

/** AY tone divider for a MIDI pitch: f = clock / (16 * period). */
export function tonePeriod(pitch: number, clock: number = AY_CLOCK): number {
  const period = Math.round(clock / (16 * midiToHz(pitch)));
  return Math.max(PERIOD_MIN, Math.min(PERIOD_MAX, period));
}

export interface ClampedPitch {
  pitch: number;
  period: number;
  octaveShift: number;
}

/** Adjust a pitch by octaves until its period fits the AY range. */
export function clampPeriod(pitch: number, clock: number = AY_CLOCK): ClampedPitch {
  let p = Math.max(0, Math.min(127, Math.round(pitch)));
  let shift = 0;
  while (p < 12) {
    p += 12;
    shift += 12;
  }
  while (p > 120) {
    p -= 12;
    shift -= 12;
  }
  for (let i = 0; i < 12; i += 1) {
    const period = Math.round(clock / (16 * midiToHz(p)));
    if (period > PERIOD_MAX && p + 12 <= 127) {
      p += 12;
      shift += 12;
      continue;
    }
    if (period < PERIOD_MIN && p - 12 >= 0) {
      p -= 12;
      shift -= 12;
      continue;
    }
    break;
  }
  const period = Math.max(PERIOD_MIN, Math.min(PERIOD_MAX, Math.round(clock / (16 * midiToHz(p)))));
  return { pitch: p, period, octaveShift: shift };
}

export function noteName(pitch: number): string {
  const names = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
  return `${names[((pitch % 12) + 12) % 12]}${Math.floor(pitch / 12) - 1}`;
}

export function roleLabel(role: string): string {
  switch (role) {
    case "melody":
      return "主旋律";
    case "bass":
      return "ベース";
    case "harmony":
      return "伴奏";
    case "percussion":
      return "打楽器";
    case "fixed":
      return "固定音";
    default:
      return role;
  }
}