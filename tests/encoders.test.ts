import { describe, expect, it } from "vitest";
import { createMp3Encoder, createOggEncoder } from "wasm-media-encoders";

function sine(seconds: number, frequency = 440, sampleRate = 48000): Float32Array {
  const samples = new Float32Array(Math.floor(seconds * sampleRate));
  for (let i = 0; i < samples.length; i += 1) {
    samples[i] = 0.25 * Math.sin((2 * Math.PI * frequency * i) / sampleRate);
  }
  return samples;
}

function encode(
  encoder: { encode(channels: Float32Array[]): Uint8Array; finalize(): Uint8Array },
  samples: Float32Array,
): Uint8Array {
  const parts: Uint8Array[] = [];
  for (let offset = 0; offset < samples.length; offset += 48000) {
    const encoded = encoder.encode([samples.subarray(offset, offset + 48000)]);
    if (encoded.length) parts.push(encoded.slice());
  }
  const tail = encoder.finalize();
  if (tail.length) parts.push(tail.slice());
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const output = new Uint8Array(total);
  let position = 0;
  for (const part of parts) {
    output.set(part, position);
    position += part.length;
  }
  return output;
}

describe("WASM audio encoders", () => {
  it("encodes MP3", async () => {
    const encoder = await createMp3Encoder();
    encoder.configure({ channels: 1, sampleRate: 48000, bitrate: 192 });
    const bytes = encode(encoder, sine(0.5));
    expect(bytes.length).toBeGreaterThan(500);
    const isId3 = bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33;
    const isFrame = bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0;
    expect(isId3 || isFrame).toBe(true);
  });

  it("encodes Ogg Vorbis", async () => {
    const encoder = await createOggEncoder();
    encoder.configure({ channels: 1, sampleRate: 48000, vbrQuality: 5 });
    const bytes = encode(encoder, sine(0.5));
    expect(bytes.length).toBeGreaterThan(500);
    expect(String.fromCharCode(...bytes.slice(0, 4))).toBe("OggS");
  });
});