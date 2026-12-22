/** AY-3-8910 waveform renderer: period counters, shared LFSR, 8x oversampling. */

import { INTERNAL_OVERSAMPLE, OUT_SR, VOLUME_TABLE } from "./config";
import type { Arrangement, FrameState } from "./arrange";

const LFSR_LENGTH = 131071;

let cachedNoise: Float32Array | null = null;

function noiseBits(): Float32Array {
  if (cachedNoise) return cachedNoise;
  const bits = new Float32Array(LFSR_LENGTH);
  let state = 1;
  for (let i = 0; i < LFSR_LENGTH; i += 1) {
    bits[i] = state & 1 ? 1 : -1;
    const feedback = ((state ^ (state >> 3)) & 1) << 16;
    state = (state >> 1) | feedback;
  }
  cachedNoise = bits;
  return bits;
}

function volumeAmplitude(volume: number, curve: "log" | "linear"): number {
  if (curve === "linear") return Math.max(0, Math.min(15, volume)) / 15;
  return VOLUME_TABLE[Math.max(0, Math.min(15, volume))];
}

function framesForRender(arrangement: Arrangement, loops: number): FrameState[] {
  const frames = arrangement.frames;
  if (loops <= 0) return frames;
  const start = Math.max(0, Math.min(arrangement.loopStart, frames.length - 1));
  const end = Math.max(start + 1, Math.min(arrangement.loopEnd, frames.length));
  const body = frames.slice(0, end);
  const loopBody = frames.slice(start, end);
  const result: FrameState[] = [...body];
  for (let i = 0; i < loops; i += 1) result.push(...loopBody);
  result.push(...frames.slice(end));
  return result;
}

interface Lowpass {
  taps: Float32Array;
}

function designLowpass(cutoffHz: number, sampleRate: number, taps = 63): Lowpass {
  const coefficients = new Float32Array(taps);
  const fc = cutoffHz / sampleRate;
  const middle = (taps - 1) / 2;
  let sum = 0;
  for (let n = 0; n < taps; n += 1) {
    const x = n - middle;
    const sinc = x === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * x) / (Math.PI * x);
    const window = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / (taps - 1));
    coefficients[n] = sinc * window;
    sum += coefficients[n];
  }
  if (sum !== 0) {
    for (let n = 0; n < taps; n += 1) coefficients[n] /= sum;
  }
  return { taps: coefficients };
}

function applyHighpass(input: Float32Array, sampleRate: number, cutoffHz: number): void {
  if (input.length < 8) return;
  const w0 = (2 * Math.PI * cutoffHz) / sampleRate;
  const alpha = Math.sin(w0) / (2 * Math.SQRT1_2);
  const cos = Math.cos(w0);
  const b0 = (1 + cos) / 2;
  const b1 = -(1 + cos);
  const b2 = (1 + cos) / 2;
  const a0 = 1 + alpha;
  const a1 = -2 * cos;
  const a2 = 1 - alpha;
  const nb0 = b0 / a0;
  const nb1 = b1 / a0;
  const nb2 = b2 / a0;
  const na1 = a1 / a0;
  const na2 = a2 / a0;
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < input.length; i += 1) {
    const x = input[i];
    const y = nb0 * x + nb1 * x1 + nb2 * x2 - na1 * y1 - na2 * y2;
    x2 = x1;
    x1 = x;
    y2 = y1;
    y1 = y;
    input[i] = y;
  }
}

export interface RenderOptions {
  sr?: number;
  oversample?: number;
  loops?: number;
  normalize?: boolean;
  highpassHz?: number;
}

export function render(
  arrangement: Arrangement,
  options: RenderOptions = {},
): Float32Array {
  const {
    sr = OUT_SR,
    oversample = INTERNAL_OVERSAMPLE,
    loops = 0,
    normalize = true,
    highpassHz = 20,
  } = options;
  const frames = framesForRender(arrangement, loops);
  if (!frames.length) return new Float32Array(0);

  const preset = arrangement.preset;
  const internalSr = sr * oversample;
  const frameRate = preset.frameRate;
  const internalSamplesPerFrame = Math.round(internalSr / frameRate);
  const outputSamplesPerFrame = Math.round(sr / frameRate);
  const totalOutputSamples = frames.length * outputSamplesPerFrame;
  const output = new Float32Array(totalOutputSamples);

  const lfsr = noiseBits();
  const phases = new Float64Array(3);
  let noiseAcc = 0;
  const clock = preset.clock;

  const internal = new Float32Array(internalSamplesPerFrame);
  const filter = designLowpass(0.45 * sr, internalSr, 63);
  const taps = filter.taps;
  const tapCount = taps.length;
  const history = new Float32Array(tapCount - 1);
  const block = new Float32Array(tapCount - 1 + internalSamplesPerFrame);

  for (let frameIndex = 0; frameIndex < frames.length; frameIndex += 1) {
    const state = frames[frameIndex];
    const volumes = state.volume;
    const mixer = state.mixer;
    let noiseEnabled = false;
    for (let channel = 0; channel < 3; channel += 1) {
      if (volumes[channel] > 0 && ((mixer >> (channel + 3)) & 1) !== 0) noiseEnabled = true;
    }
    const noiseStep = (clock / (16 * Math.max(1, state.noisePeriod))) / internalSr;
    const noisePositions: Int32Array | null = noiseEnabled
      ? new Int32Array(internalSamplesPerFrame)
      : null;
    if (noisePositions) {
      for (let i = 0; i < internalSamplesPerFrame; i += 1) {
        noisePositions[i] = Math.floor(noiseAcc + noiseStep * (i + 1)) % LFSR_LENGTH;
      }
    }
    noiseAcc = (noiseAcc + noiseStep * internalSamplesPerFrame) % LFSR_LENGTH;

    const amplitudes: number[] = [0, 0, 0];
    const incs: number[] = [0, 0, 0];
    for (let channel = 0; channel < 3; channel += 1) {
      if (volumes[channel] > 0) amplitudes[channel] = volumeAmplitude(volumes[channel], preset.volumeCurve);
      const period = Math.max(1, state.tonePeriod[channel]);
      incs[channel] = clock / (16 * period) / internalSr;
    }

    for (let i = 0; i < internalSamplesPerFrame; i += 1) {
      let sample = 0;
      for (let channel = 0; channel < 3; channel += 1) {
        let phase = phases[channel] + incs[channel];
        if (phase >= 1) phase -= 1;
        phases[channel] = phase;
        if (volumes[channel] <= 0) continue;
        const amp = amplitudes[channel];
        if ((mixer >> channel) & 1) sample += phase < 0.5 ? amp : -amp;
        if (noisePositions && ((mixer >> (channel + 3)) & 1)) {
          sample += lfsr[noisePositions[i]] * amp;
        }
      }
      internal[i] = sample;
    }

    block.set(history, 0);
    block.set(internal, tapCount - 1);
    const outStart = frameIndex * outputSamplesPerFrame;
    for (let out = 0; out < outputSamplesPerFrame; out += 1) {
      const center = out * oversample + (tapCount - 1);
      let value = 0;
      for (let k = 0; k < tapCount; k += 1) value += taps[k] * block[center - k];
      output[outStart + out] = value;
    }
    history.set(block.subarray(block.length - (tapCount - 1)));
  }

  if (highpassHz > 0) applyHighpass(output, sr, highpassHz);
  if (normalize) {
    let peak = 0;
    for (const value of output) {
      const magnitude = Math.abs(value);
      if (magnitude > peak) peak = magnitude;
    }
    if (peak > 1e-6) {
      const gain = 0.89 / peak;
      for (let i = 0; i < output.length; i += 1) output[i] *= gain;
    }
  }
  for (let i = 0; i < output.length; i += 1) {
    output[i] = Math.max(-1, Math.min(1, output[i]));
  }
  return output;
}

export function renderSeconds(arrangement: Arrangement, loops = 0): number {
  const loopFrames = arrangement.loopEnd - arrangement.loopStart;
  return (arrangement.frameCount + loops * loopFrames) / arrangement.preset.frameRate;
}
