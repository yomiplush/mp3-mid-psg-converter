/** Minimal Standard MIDI File (SMF) reader/writer. */

import {
  GM_BASS,
  GM_DRUMS_CHANNEL,
  GM_HARMONY,
  GM_MELODY,
  MIDI_TICKS_PER_BEAT,
  type Role,
} from "./config";
import {
  beatGrid,
  makeNote,
  normalizeScore,
  tempoFromBeats,
  type Note,
  type Score,
} from "./score";

export interface MidiTrack {
  name: string;
  channel: number;
  notes: Note[];
  program: number | null;
}

function clamp(value: number, low: number, high: number): number {
  return value < low ? low : value > high ? high : value;
}

function upperBound(array: number[], value: number): number {
  let low = 0;
  let high = array.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (array[middle] <= value) low = middle + 1;
    else high = middle;
  }
  return low;
}

export class TempoMap {
  readonly beats: number[];
  readonly ticksPerBeat: number;
  readonly bpm: number;

  constructor(beats: number[], ticksPerBeat = MIDI_TICKS_PER_BEAT, bpm = 120) {
    const sorted = beats.filter((beat) => Number.isFinite(beat) && beat >= 0).sort((a, b) => a - b);
    if (!sorted.length) sorted.push(0);
    if (sorted[0] > 0.05) sorted.unshift(0);
    this.beats = sorted;
    this.ticksPerBeat = ticksPerBeat;
    this.bpm = bpm;
  }

  tempoUs(index: number): number {
    const n = this.beats.length;
    if (n < 2) return Math.round(60_000_000 / Math.max(20, this.bpm));
    const gap = index < n - 1 ? this.beats[index + 1] - this.beats[index] : this.beats[n - 1] - this.beats[n - 2];
    let bpm = gap > 1e-4 ? 60 / gap : Math.max(20, this.bpm);
    bpm = Math.min(300, Math.max(20, bpm));
    return Math.round(60_000_000 / bpm);
  }

  tickAt(seconds: number): number {
    const t = Math.max(0, seconds);
    if (this.beats.length < 2) {
      const step = 60 / Math.max(20, this.bpm);
      return Math.round((t / step) * this.ticksPerBeat);
    }
    let i = upperBound(this.beats, t) - 1;
    i = clamp(i, 0, this.beats.length - 2);
    const gap = this.beats[i + 1] - this.beats[i];
    const fraction = gap <= 1e-9 ? 0 : (t - this.beats[i]) / gap;
    return Math.round((i + fraction) * this.ticksPerBeat);
  }

  tempoEvents(): Array<[number, number]> {
    const events: Array<[number, number]> = [];
    let lastMs: number | null = null;
    const count = Math.max(1, this.beats.length - 1);
    for (let i = 0; i < count; i += 1) {
      const us = this.tempoUs(i);
      const ms = Math.round(us / 1000);
      if (lastMs !== ms) {
        events.push([i * this.ticksPerBeat, us]);
        lastMs = ms;
      }
    }
    if (!events.length) events.push([0, Math.round(60_000_000 / Math.max(20, this.bpm))]);
    return events;
  }
}

function vlq(value: number): number[] {
  if (value < 0) throw new Error("VLQ cannot encode negative values");
  const out = [value & 0x7f];
  let remaining = Math.floor(value / 128);
  while (remaining > 0) {
    out.push((remaining & 0x7f) | 0x80);
    remaining = Math.floor(remaining / 128);
  }
  out.reverse();
  return out;
}

function meta(eventType: number, payload: number[]): number[] {
  return [0xff, eventType, ...vlq(payload.length), ...payload];
}

interface TrackEvent {
  tick: number;
  order: number;
  data: number[];
}

function trackChunk(events: TrackEvent[]): Uint8Array {
  events.sort((a, b) => a.tick - b.tick || a.order - b.order);
  const body: number[] = [];
  let lastTick = 0;
  for (const event of events) {
    body.push(...vlq(Math.max(0, event.tick - lastTick)), ...event.data);
    lastTick = event.tick;
  }
  body.push(...vlq(0), 0xff, 0x2f, 0x00);
  const chunk = new Uint8Array(8 + body.length);
  chunk.set([0x4d, 0x54, 0x72, 0x6b], 0);
  new DataView(chunk.buffer).setUint32(4, body.length, false);
  chunk.set(body, 8);
  return chunk;
}

export interface WriteMidiOptions {
  tempoBpm?: number;
  beats?: number[];
  title?: string;
  ticksPerBeat?: number;
}

export function writeMidi(tracks: MidiTrack[], options: WriteMidiOptions = {}): Uint8Array {
  const {
    tempoBpm = 120,
    beats = [],
    title = "mp3psg",
    ticksPerBeat = MIDI_TICKS_PER_BEAT,
  } = options;
  const tempo = new TempoMap(beats.length ? beats : [0], ticksPerBeat, tempoBpm);
  const encoder = new TextEncoder();

  const conductor: TrackEvent[] = [
    { tick: 0, order: 0, data: meta(0x03, [...encoder.encode(title || "mp3psg")]) },
    { tick: 0, order: 0, data: meta(0x58, [4, 2, 24, 8]) },
  ];
  for (const [tick, us] of tempo.tempoEvents()) {
    conductor.push({
      tick,
      order: 1,
      data: meta(0x51, [(us >> 16) & 0xff, (us >> 8) & 0xff, us & 0xff]),
    });
  }
  const chunks: Uint8Array[] = [trackChunk(conductor)];

  for (const spec of tracks) {
    const channel = spec.channel & 0x0f;
    const events: TrackEvent[] = [
      { tick: 0, order: 0, data: meta(0x03, [...encoder.encode(spec.name)]) },
    ];
    if (spec.program !== null) {
      events.push({
        tick: 0,
        order: 1,
        data: [0xc0 | channel, spec.program & 0x7f],
      });
    }
    for (const note of spec.notes) {
      const tickOn = tempo.tickAt(note.start);
      const tickOff = Math.max(tickOn + 1, tempo.tickAt(note.end));
      const pitch = clamp(Math.round(note.pitch), 0, 127);
      const velocity = clamp(Math.round(note.velocity), 1, 127);
      events.push({ tick: tickOff, order: 1, data: [0x80 | channel, pitch, 0] });
      events.push({ tick: tickOn, order: 2, data: [0x90 | channel, pitch, velocity] });
    }
    chunks.push(trackChunk(events));
  }

  const totalLength = 14 + chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const output = new Uint8Array(totalLength);
  output.set([0x4d, 0x54, 0x68, 0x64], 0);
  const view = new DataView(output.buffer);
  view.setUint32(4, 6, false);
  view.setUint16(8, 1, false);
  view.setUint16(10, chunks.length, false);
  view.setUint16(12, ticksPerBeat, false);
  let offset = 14;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
}

export function scoreToTracks(score: Score): MidiTrack[] {
  const melody = score.notes.filter((note) => note.role === "melody" || note.role === "fixed");
  const bass = score.notes.filter((note) => note.role === "bass");
  const harmony = score.notes.filter((note) => note.role === "harmony");
  const drums = score.notes.filter((note) => note.role === "percussion");
  const tracks: MidiTrack[] = [
    { name: "Melody", channel: 0, notes: melody, program: GM_MELODY },
    { name: "Harmony", channel: 1, notes: harmony, program: GM_HARMONY },
    { name: "Bass", channel: 2, notes: bass, program: GM_BASS },
  ];
  if (drums.length) {
    tracks.push({ name: "Drums", channel: GM_DRUMS_CHANNEL, notes: drums, program: null });
  }
  return tracks;
}

export function writeScoreMidi(score: Score, useBeatMap = true): Uint8Array {
  return writeMidi(scoreToTracks(score), {
    tempoBpm: score.tempo,
    beats: useBeatMap ? beatGrid(score) : [0],
    title: score.title || "mp3psg transcription",
  });
}

// ---------------------------------------------------------------------------
// reader
// ---------------------------------------------------------------------------
class MidiError extends Error {}

interface RawEvent {
  tick: number;
  status: number;
  data: number[];
}

interface RawTrack {
  name: string;
  events: RawEvent[];
}

function readVlq(bytes: Uint8Array, state: { pos: number }): number {
  let value = 0;
  for (let i = 0; i < 4; i += 1) {
    if (state.pos >= bytes.length) throw new MidiError("truncated variable-length quantity");
    const byte = bytes[state.pos];
    state.pos += 1;
    value = (value << 7) | (byte & 0x7f);
    if (!(byte & 0x80)) return value;
  }
  throw new MidiError("invalid variable-length quantity");
}

function parseTrack(bytes: Uint8Array): RawTrack {
  const track: RawTrack = { name: "", events: [] };
  const state = { pos: 0 };
  let tick = 0;
  let running: number | null = null;
  const decoder = new TextDecoder();
  while (state.pos < bytes.length) {
    const delta = readVlq(bytes, state);
    tick += delta;
    if (state.pos >= bytes.length) break;
    let status = bytes[state.pos];
    if (status & 0x80) {
      state.pos += 1;
      if (status < 0xf0) running = status;
    } else if (running !== null) {
      status = running;
    } else {
      throw new MidiError("running status without previous status byte");
    }

    if (status === 0xff) {
      if (state.pos >= bytes.length) break;
      const type = bytes[state.pos];
      state.pos += 1;
      const length = readVlq(bytes, state);
      const payload = bytes.slice(state.pos, state.pos + length);
      state.pos += length;
      if (type === 0x03) {
        track.name = decoder.decode(payload);
      }
      track.events.push({ tick, status, data: [type, ...payload] });
      continue;
    }
    if (status === 0xf0 || status === 0xf7) {
      const length = readVlq(bytes, state);
      state.pos += length;
      continue;
    }
    if (status === 0xf1 || status === 0xf3) {
      state.pos += 1;
      continue;
    }
    if (status === 0xf2) {
      state.pos += 2;
      continue;
    }
    const kind = status & 0xf0;
    const channel = status & 0x0f;
    if ([0x80, 0x90, 0xa0, 0xb0, 0xe0].includes(kind)) {
      const payload = [bytes[state.pos] ?? 0, bytes[state.pos + 1] ?? 0];
      state.pos += 2;
      track.events.push({ tick, status, data: [channel, ...payload] });
    } else if (kind === 0xc0 || kind === 0xd0) {
      const payload = [bytes[state.pos] ?? 0];
      state.pos += 1;
      track.events.push({ tick, status, data: [channel, ...payload] });
    } else {
      throw new MidiError(`unsupported status byte 0x${status.toString(16)}`);
    }
  }
  return track;
}

interface ExtractedNote {
  onTick: number;
  offTick: number;
  pitch: number;
  velocity: number;
  channel: number;
}

function extractNotes(track: RawTrack): ExtractedNote[] {
  const out: ExtractedNote[] = [];
  const pending = new Map<string, Array<[number, number]>>();
  for (const event of track.events) {
    if (event.status >= 0xf0) continue;
    const kind = event.status & 0xf0;
    if (kind !== 0x80 && kind !== 0x90) continue;
    const channel = event.data[0] & 0x0f;
    const pitch = event.data[1] & 0x7f;
    const velocity = event.data.length > 2 ? event.data[2] & 0x7f : 0;
    if (kind === 0x90 && velocity > 0) {
      const key = `${channel}:${pitch}`;
      const stack = pending.get(key) ?? [];
      stack.push([event.tick, velocity]);
      pending.set(key, stack);
    } else {
      const key = `${channel}:${pitch}`;
      const stack = pending.get(key);
      if (!stack || !stack.length) continue;
      const [onTick, onVelocity] = stack.pop()!;
      const offTick = event.tick > onTick ? event.tick : onTick + 1;
      out.push({ onTick, offTick, pitch, velocity: onVelocity, channel });
    }
  }
  return out;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function assignRole(name: string, pitchMedian: number, medians: number[]): Role {
  const lowered = name.toLowerCase();
  if (lowered.includes("drum") || lowered.includes("perc")) return "percussion";
  if (lowered.includes("bass")) return "bass";
  if (
    lowered.includes("melod") ||
    lowered.includes("lead") ||
    lowered.includes("vocal") ||
    lowered.includes("solo")
  ) {
    return "melody";
  }
  if (
    lowered.includes("harm") ||
    lowered.includes("chord") ||
    lowered.includes("accomp") ||
    lowered.includes("pad")
  ) {
    return "harmony";
  }
  if (medians.length === 1) return "melody";
  if (pitchMedian <= Math.min(...medians) + 1e-6) return "bass";
  if (pitchMedian >= Math.max(...medians) - 1e-6) return "melody";
  return "harmony";
}

export function readMidi(input: Uint8Array | ArrayBuffer): Score {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 14 || String.fromCharCode(...bytes.slice(0, 4)) !== "MThd") {
    throw new MidiError("not a standard MIDI file (missing MThd)");
  }
  const headerLength = view.getUint32(4, false);
  const ntrks = view.getUint16(10, false);
  const division = view.getUint16(12, false);
  if (division === 0 || division & 0x8000) {
    throw new MidiError("SMPTE / zero time division is not supported");
  }
  let pos = 8 + headerLength;
  const tracks: RawTrack[] = [];
  for (let i = 0; i < ntrks; i += 1) {
    if (pos + 8 > bytes.length) throw new MidiError("missing MTrk chunk");
    if (String.fromCharCode(...bytes.slice(pos, pos + 4)) !== "MTrk") {
      throw new MidiError("missing MTrk chunk");
    }
    const length = view.getUint32(pos + 4, false);
    const body = bytes.slice(pos + 8, pos + 8 + length);
    tracks.push(parseTrack(body));
    pos += 8 + length;
  }

  const changes: Array<[number, number]> = [];
  for (const track of tracks) {
    for (const event of track.events) {
      if (event.status === 0xff && event.data[0] === 0x51 && event.data.length >= 4) {
        const us = (event.data[1] << 16) | (event.data[2] << 8) | event.data[3];
        if (us > 0) changes.push([event.tick, us]);
      }
    }
  }
  changes.sort((a, b) => a[0] - b[0]);
  const deduped: Array<[number, number]> = [];
  for (const [tick, us] of changes) {
    if (deduped.length && deduped[deduped.length - 1][0] === tick) deduped[deduped.length - 1] = [tick, us];
    else deduped.push([tick, us]);
  }
  if (!deduped.length || deduped[0][0] !== 0) deduped.unshift([0, 500_000]);

  const tickToSeconds = (tick: number): number => {
    let seconds = 0;
    let lastTick = 0;
    let us = deduped[0][1];
    for (const [changeTick, changeUs] of deduped) {
      if (changeTick <= lastTick) {
        us = changeUs;
        continue;
      }
      if (changeTick >= tick) break;
      seconds += ((changeTick - lastTick) * us) / 1e6 / division;
      lastTick = changeTick;
      us = changeUs;
    }
    seconds += (Math.max(0, tick - lastTick) * us) / 1e6 / division;
    return seconds;
  };

  interface Group {
    name: string;
    channel: number;
    items: ExtractedNote[];
  }
  const groups: Group[] = [];
  for (const track of tracks) {
    const raw = extractNotes(track);
    if (!raw.length) continue;
    const byChannel = new Map<number, ExtractedNote[]>();
    for (const item of raw) {
      const list = byChannel.get(item.channel) ?? [];
      list.push(item);
      byChannel.set(item.channel, list);
    }
    for (const [channel, items] of byChannel) {
      groups.push({ name: track.name, channel, items });
    }
  }

  const pitched = groups.filter((group) => group.channel !== GM_DRUMS_CHANNEL);
  const medians = pitched.map((group) => median(group.items.map((item) => item.pitch)));

  let melody: Note[] = [];
  let harmony: Note[] = [];
  let bass: Note[] = [];
  const drums: Note[] = [];
  for (const group of groups) {
    const pitchMedian = median(group.items.map((item) => item.pitch));
    if (group.channel === GM_DRUMS_CHANNEL) {
      for (const item of group.items) {
        const start = tickToSeconds(item.onTick);
        const end = Math.max(start + 0.01, tickToSeconds(item.offTick));
        drums.push(makeNote({ ...item, pitch: item.pitch, start, end, velocity: item.velocity, role: "percussion", confidence: 1, source: "midi" }));
      }
      continue;
    }
    const role = assignRole(group.name, pitchMedian, medians);
    for (const item of group.items) {
      const start = tickToSeconds(item.onTick);
      const end = Math.max(start + 0.01, tickToSeconds(item.offTick));
      const note = makeNote({
        pitch: item.pitch,
        start,
        end,
        velocity: item.velocity,
        role,
        confidence: 1,
        source: "midi",
      });
      if (role === "bass") bass.push(note);
      else if (role === "melody") melody.push(note);
      else harmony.push(note);
    }
  }

  if (melody.length && !bass.length && !harmony.length) {
    const low = melody.filter((note) => note.pitch < 48);
    if (low.length && low.length >= Math.max(3, 0.2 * melody.length)) {
      for (const note of low) note.role = "bass";
      bass = low;
      melody = melody.filter((note) => note.pitch >= 48);
    }
  }

  const notes = [...melody, ...harmony, ...bass, ...drums].sort(
    (a, b) => a.start - b.start || a.pitch - b.pitch,
  );
  let maxTick = 0;
  for (const track of tracks) for (const event of track.events) maxTick = Math.max(maxTick, event.tick);
  const beats: number[] = [];
  for (let tick = 0; tick <= maxTick && beats.length < 20000; tick += division) {
    beats.push(Math.round(tickToSeconds(tick) * 1e6) / 1e6);
  }
  const tempo = tempoFromBeats(beats, 120);
  const warnings: string[] = [];
  if (!notes.length) warnings.push("MIDI contained no notes");
  const duration = notes.reduce((end, note) => Math.max(end, note.end), 0);

  return normalizeScore({
    notes,
    tempo,
    beats,
    duration,
    title: "",
    warnings,
    source: { kind: "midi" },
  });
}