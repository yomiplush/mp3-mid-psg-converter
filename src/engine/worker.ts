/// <reference lib="webworker" />

import { createMp3Encoder, createOggEncoder } from "wasm-media-encoders";
import { OUT_SR } from "./config";
import { convertAudio, convertScore, type ConvertOptions, type ConversionResult } from "./pipeline";
import type { Score } from "./score";

interface ConvertRequest {
  type: "convert";
  id: string;
  input:
    | { kind: "audio"; samples: Float32Array; sampleRate: number }
    | { kind: "midi"; score: Score };
  options: ConvertOptions;
}

type WorkerRequest = ConvertRequest;

interface WorkerScope {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
}

const scope = self as unknown as WorkerScope;

function concatParts(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const output = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

async function encodeMp3(samples: Float32Array, sampleRate: number): Promise<Uint8Array> {
  const encoder = await createMp3Encoder();
  encoder.configure({ channels: 1, sampleRate, bitrate: 192 });
  return encodeWith(encoder, samples);
}

async function encodeOgg(samples: Float32Array, sampleRate: number): Promise<Uint8Array> {
  const encoder = await createOggEncoder();
  encoder.configure({ channels: 1, sampleRate, vbrQuality: 5 });
  return encodeWith(encoder, samples);
}

interface Encoder {
  encode(channels: Float32Array[]): Uint8Array;
  finalize(): Uint8Array;
}

function encodeWith(encoder: Encoder, samples: Float32Array): Uint8Array {
  const chunkSize = 48_000;
  const parts: Uint8Array[] = [];
  for (let offset = 0; offset < samples.length; offset += chunkSize) {
    const chunk = samples.subarray(offset, Math.min(samples.length, offset + chunkSize));
    const encoded = encoder.encode([chunk]);
    if (encoded.length) parts.push(encoded.slice());
  }
  const tail = encoder.finalize();
  if (tail.length) parts.push(tail.slice());
  return concatParts(parts);
}

function transferables(result: ConversionResult): Transferable[] {
  const buffers = new Set<ArrayBuffer>();
  const add = (bytes: Uint8Array) => {
    if (bytes.buffer instanceof ArrayBuffer) buffers.add(bytes.buffer);
  };
  add(result.originalMidi);
  add(result.arrangedMidi);
  add(result.previewWav);
  return [...buffers];
}

async function handle(request: ConvertRequest): Promise<void> {
  const progress = (stage: string, fraction: number, message: string): void => {
    scope.postMessage({ type: "progress", id: request.id, stage, fraction, message });
  };

  let result: ConversionResult;
  try {
    if (request.input.kind === "audio") {
      result = convertAudio(
        request.input.samples,
        request.input.sampleRate,
        request.options,
        progress,
      );
    } else {
      result = convertScore(request.input.score, request.options, progress);
    }
    const previewMp3 = request.options.mp3 ?? true
      ? await (async () => {
          progress("encode", 0.93, "encoding preview.mp3");
          return encodeMp3(result.audio, OUT_SR);
        })()
      : undefined;
    const gameOgg = request.options.ogg ?? true
      ? await (async () => {
          progress("encode", 0.97, "encoding game.ogg");
          return encodeOgg(result.audio, OUT_SR);
        })()
      : undefined;

    const response = {
      type: "result",
      id: request.id,
      project: result.project,
      stats: result.stats,
      originalMidi: result.originalMidi,
      arrangedMidi: result.arrangedMidi,
      previewWav: result.previewWav,
      previewMp3,
      gameOgg,
    };
    const transfers = transferables(result);
    for (const extra of [previewMp3, gameOgg]) {
      if (extra && extra.buffer instanceof ArrayBuffer) transfers.push(extra.buffer);
    }
    progress("done", 1, "conversion complete");
    scope.postMessage(response, [...new Set(transfers)]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    scope.postMessage({ type: "error", id: request.id, message });
  }
}

scope.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const request = event.data;
  if (!request || request.type !== "convert") return;
  void handle(request);
};