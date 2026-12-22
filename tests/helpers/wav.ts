export interface WavData {
  samples: Float32Array;
  sampleRate: number;
  channels: number;
}

export function readWav(buffer: ArrayBuffer): WavData {
  const view = new DataView(buffer);
  const text = (offset: number, length: number) =>
    String.fromCharCode(...new Uint8Array(buffer, offset, length));
  if (text(0, 4) !== "RIFF" || text(8, 4) !== "WAVE") throw new Error("not a WAV file");
  let offset = 12;
  let channels = 0;
  let sampleRate = 0;
  let bits = 0;
  let dataOffset = 0;
  let dataLength = 0;
  while (offset + 8 <= buffer.byteLength) {
    const id = text(offset, 4);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === "fmt ") {
      channels = view.getUint16(body + 2, true);
      sampleRate = view.getUint32(body + 4, true);
      bits = view.getUint16(body + 14, true);
    } else if (id === "data") {
      dataOffset = body;
      dataLength = size;
      break;
    }
    offset = body + size + (size % 2);
  }
  if (!dataOffset) throw new Error("missing data chunk");
  const bytesPerSample = bits / 8;
  const frames = Math.floor(dataLength / (bytesPerSample * channels));
  const samples = new Float32Array(frames);
  for (let frame = 0; frame < frames; frame += 1) {
    let sum = 0;
    for (let channel = 0; channel < channels; channel += 1) {
      const position = dataOffset + (frame * channels + channel) * bytesPerSample;
      if (bits === 16) sum += view.getInt16(position, true) / 32768;
      else if (bits === 24) {
        const value = view.getUint8(position) | (view.getUint8(position + 1) << 8) | (view.getInt8(position + 2) << 16);
        sum += value / 8388608;
      } else if (bits === 32) sum += view.getInt32(position, true) / 2147483648;
      else throw new Error(`unsupported bit depth ${bits}`);
    }
    samples[frame] = sum / channels;
  }
  return { samples, sampleRate, channels };
}
