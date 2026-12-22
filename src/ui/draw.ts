/** Canvas drawing for waveform selection and piano rolls. */

export interface MiniNote {
  pitch: number;
  start: number;
  end: number;
  role?: string;
}

export interface WaveformModel {
  peaks: number[][];
  duration: number;
  start: number;
  length: number;
  notes?: MiniNote[];
}

export interface RollNote {
  pitch: number;
  start?: number;
  end?: number;
  startFrame?: number;
  endFrame?: number;
  role?: string;
  channel?: number;
}

export interface RollModel {
  notes: RollNote[];
  duration: number;
  beats: number[];
  mode: "original" | "arranged";
  frameRate?: number;
  noiseHits?: Array<{ startFrame: number; endFrame: number }>;
}

const ROLE_COLORS: Record<string, string> = {
  melody: "#ff5ea8",
  fixed: "#ffffff",
  harmony: "#ffcf5a",
  bass: "#58d6ff",
  percussion: "#9aa8c2",
};

const CHANNEL_COLORS = ["#ff5ea8", "#ffcf5a", "#58d6ff"];

const MONO_FONT = '10px "SFMono-Regular", Consolas, monospace';

export function waveformPeaks(samples: Float32Array, bucketCount = 900): number[][] {
  if (!samples.length) return [];
  const buckets = Math.max(16, Math.min(bucketCount, samples.length));
  const peaks: number[][] = [];
  for (let i = 0; i < buckets; i += 1) {
    const start = Math.floor((i * samples.length) / buckets);
    const end = Math.floor(((i + 1) * samples.length) / buckets);
    let low = 0;
    let high = 0;
    if (end > start) {
      low = samples[start];
      high = samples[start];
      for (let j = start + 1; j < end; j += 1) {
        const value = samples[j];
        if (value < low) low = value;
        if (value > high) high = value;
      }
    }
    peaks.push([
      Math.round(Math.max(-1, Math.min(1, low)) * 10000) / 10000,
      Math.round(Math.max(-1, Math.min(1, high)) * 10000) / 10000,
    ]);
  }
  return peaks;
}

function fitCanvas(canvas: HTMLCanvasElement): {
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
} | null {
  const rect = canvas.getBoundingClientRect();
  if (rect.width < 10) return null;
  const width = Math.max(240, rect.width);
  const height = canvas.clientHeight || 180;
  const dpr = window.devicePixelRatio || 1;
  const pixelWidth = Math.round(width * dpr);
  const pixelHeight = Math.round(height * dpr);
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  return { ctx, width, height };
}

function roundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + width, y, x + width, y + height, r);
  ctx.arcTo(x + width, y + height, x, y + height, r);
  ctx.arcTo(x, y + height, x, y, r);
  ctx.arcTo(x, y, x + width, y, r);
  ctx.closePath();
}

function niceTimeStep(total: number, width = 900): number {
  const candidates = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
  const maxLabels = Math.max(2, Math.floor(width / 64));
  const target = total / maxLabels;
  return candidates.find((candidate) => candidate >= target) ?? 600;
}

function fmtClock(seconds: number): string {
  const value = Math.max(0, Number(seconds) || 0);
  const minutes = Math.floor(value / 60);
  const rest = value - minutes * 60;
  return `${minutes}:${rest.toFixed(1).padStart(4, "0")}`;
}

function drawTimeGrid(
  ctx: CanvasRenderingContext2D,
  total: number,
  left: number,
  top: number,
  width: number,
  height: number,
): void {
  const step = niceTimeStep(total, width);
  ctx.font = MONO_FONT;
  ctx.textBaseline = "top";
  for (let t = 0; t <= total + 1e-6; t += step) {
    const x = left + (t / total) * width;
    ctx.strokeStyle = "rgba(140, 165, 205, 0.12)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(Math.round(x) + 0.5, top);
    ctx.lineTo(Math.round(x) + 0.5, top + height);
    ctx.stroke();
    ctx.fillStyle = "rgba(145, 164, 196, 0.8)";
    let align: CanvasTextAlign = "center";
    let labelX = x;
    if (t <= 1e-6) {
      align = "left";
      labelX = left;
    } else if (t + step > total + 1e-6) {
      align = "right";
      labelX = left + width;
    }
    ctx.textAlign = align;
    ctx.fillText(fmtClock(t), labelX, top + height + 5);
  }
}

function drawMiniNotes(
  ctx: CanvasRenderingContext2D,
  notes: MiniNote[],
  total: number,
  box: { left: number; top: number; width: number; height: number },
): void {
  if (!notes.length) return;
  let low = Math.min(...notes.map((note) => note.pitch)) - 2;
  let high = Math.max(...notes.map((note) => note.pitch)) + 2;
  low = Math.max(21, low);
  high = Math.min(108, high);
  const span = Math.max(1, high - low);
  const yOf = (pitch: number) => box.top + ((high - pitch) / span) * box.height;
  for (const note of notes) {
    const x0 = box.left + (note.start / total) * box.width;
    const x1 = box.left + (Math.min(total, Math.max(note.end, note.start + 0.02)) / total) * box.width;
    const y = yOf(note.pitch);
    const h = Math.max(1.5, box.height / span);
    ctx.fillStyle = ROLE_COLORS[note.role ?? "melody"] ?? "#91a4c4";
    ctx.globalAlpha = 0.85;
    ctx.fillRect(x0, y - h / 2, Math.max(1.5, x1 - x0), h);
  }
  ctx.globalAlpha = 1;
}

export function drawWaveform(canvas: HTMLCanvasElement, model: WaveformModel): void {
  const fitted = fitCanvas(canvas);
  if (!fitted) return;
  const { ctx, width, height } = fitted;
  const total = Math.max(0.001, model.duration);
  const left = 8;
  const right = 8;
  const top = 12;
  const bottom = 6;
  const plotWidth = width - left - right;
  const plotHeight = height - top - bottom - 18;

  drawTimeGrid(ctx, total, left, top, plotWidth, plotHeight);

  if (model.peaks.length) {
    const peaks = model.peaks;
    const middle = top + plotHeight / 2;
    const selectionStart = model.start;
    const selectionEnd = model.start + model.length;
    const bucketSeconds = total / peaks.length;
    for (let i = 0; i < peaks.length; i += 1) {
      const t0 = i * bucketSeconds;
      const t1 = (i + 1) * bucketSeconds;
      const x = left + ((i + 0.5) / peaks.length) * plotWidth;
      const [lowPeak, highPeak] = peaks[i];
      const y0 = middle - highPeak * plotHeight * 0.46;
      const y1 = middle - lowPeak * plotHeight * 0.46;
      const selected = t1 > selectionStart && t0 < selectionEnd;
      ctx.strokeStyle = selected ? "rgba(89, 227, 255, 0.92)" : "rgba(130, 156, 196, 0.4)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, y0);
      ctx.lineTo(x, Math.max(y0 + 1, y1));
      ctx.stroke();
    }
  } else if (model.notes && model.notes.length) {
    drawMiniNotes(ctx, model.notes, total, { left, top, width: plotWidth, height: plotHeight });
  } else {
    ctx.fillStyle = "rgba(145, 164, 196, 0.75)";
    ctx.font = "12px sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("波形を表示できません（範囲は数値で指定）", left + plotWidth / 2, top + plotHeight / 2);
  }

  const xs = left + (model.start / total) * plotWidth;
  const xe = left + (Math.min(total, model.start + model.length) / total) * plotWidth;
  ctx.fillStyle = "rgba(89, 227, 255, 0.09)";
  ctx.fillRect(xs, top, Math.max(1, xe - xs), plotHeight);
  ctx.strokeStyle = "#59e3ff";
  ctx.lineWidth = 1.5;
  ctx.strokeRect(Math.round(xs) + 0.5, top + 0.5, Math.max(1, xe - xs - 1), plotHeight - 1);
  ctx.fillStyle = "#59e3ff";
  ctx.fillRect(Math.max(left - 3, xs - 2), top + plotHeight / 2 - 18, 4, 36);
  ctx.fillRect(Math.min(left + plotWidth - 1, xe - 2), top + plotHeight / 2 - 18, 4, 36);

  ctx.font = MONO_FONT;
  ctx.fillStyle = "#a9eaff";
  ctx.textBaseline = "bottom";
  if (xe - xs < 130) {
    ctx.textAlign = "center";
    ctx.fillText(
      `${model.length.toFixed(1)}秒`,
      Math.max(left + 24, Math.min(left + plotWidth - 24, (xs + xe) / 2)),
      top - 2,
    );
  } else {
    ctx.textAlign = "left";
    ctx.fillText(fmtClock(model.start), Math.max(left, Math.min(left + plotWidth - 40, xs + 5)), top - 2);
    ctx.textAlign = "right";
    ctx.fillText(
      fmtClock(model.start + model.length),
      Math.max(left + 40, Math.min(left + plotWidth, xe - 5)),
      top - 2,
    );
  }
}

export function drawRoll(canvas: HTMLCanvasElement, model: RollModel): void {
  const fitted = fitCanvas(canvas);
  if (!fitted) return;
  const { ctx, width, height } = fitted;
  const left = 44;
  const right = 12;
  const top = 14;
  const bottom = 24;
  const plotWidth = width - left - right;
  const plotHeight = height - top - bottom;
  const total = Math.max(0.1, model.duration);
  const frameRate = model.frameRate ?? 60;

  const percussion =
    model.mode === "original" ? model.notes.filter((note) => note.role === "percussion") : [];
  const pitched =
    model.mode === "original" ? model.notes.filter((note) => note.role !== "percussion") : model.notes;
  if (!pitched.length) {
    ctx.fillStyle = "rgba(145, 164, 196, 0.8)";
    ctx.font = "13px sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("音符がありません", width / 2, height / 2);
    return;
  }

  let low = Math.min(...pitched.map((note) => note.pitch)) - 2;
  let high = Math.max(...pitched.map((note) => note.pitch)) + 2;
  low = Math.max(21, low);
  high = Math.min(108, high);
  const span = Math.max(1, high - low);
  const yOf = (pitch: number) => top + ((high - pitch) / span) * plotHeight;

  ctx.font = MONO_FONT;
  ctx.textBaseline = "middle";
  for (let pitch = Math.ceil(low / 12) * 12; pitch <= high; pitch += 12) {
    const y = yOf(pitch);
    ctx.strokeStyle = "rgba(140, 165, 205, 0.13)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(left, Math.round(y) + 0.5);
    ctx.lineTo(left + plotWidth, Math.round(y) + 0.5);
    ctx.stroke();
    ctx.fillStyle = "rgba(145, 164, 196, 0.75)";
    ctx.textAlign = "right";
    ctx.fillText(`C${pitch / 12 - 1}`, left - 8, y);
  }

  if (model.beats.length) {
    const stride = Math.max(1, Math.ceil(model.beats.length / 260));
    model.beats.forEach((beat, index) => {
      if (index % stride !== 0) return;
      const x = left + (beat / total) * plotWidth;
      if (x < left - 1 || x > left + plotWidth + 1) return;
      const strong = index % 4 === 0;
      ctx.strokeStyle = strong ? "rgba(143, 123, 255, 0.22)" : "rgba(140, 165, 205, 0.10)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(Math.round(x) + 0.5, top);
      ctx.lineTo(Math.round(x) + 0.5, top + plotHeight);
      ctx.stroke();
    });
  }

  ctx.textAlign = "right";
  ctx.textBaseline = "top";
  ctx.fillStyle = "rgba(145, 164, 196, 0.75)";
  ctx.font = MONO_FONT;
  const step = niceTimeStep(total, plotWidth);
  for (let t = 0; t <= total + 1e-6; t += step) {
    const x = left + (t / total) * plotWidth;
    ctx.fillText(fmtClock(t), Math.max(left + 14, Math.min(left + plotWidth, x)), top + plotHeight + 6);
  }

  for (const note of pitched) {
    let x0: number;
    let x1: number;
    let color: string;
    if (note.channel !== undefined) {
      x0 = left + ((note.startFrame ?? 0) / frameRate / total) * plotWidth;
      x1 = left + ((note.endFrame ?? 0) / frameRate / total) * plotWidth;
      color = CHANNEL_COLORS[note.channel] ?? "#91a4c4";
    } else {
      x0 = left + ((note.start ?? 0) / total) * plotWidth;
      x1 = left + (Math.min(total, Math.max(note.end ?? 0, (note.start ?? 0) + 0.02)) / total) * plotWidth;
      color = ROLE_COLORS[note.role ?? "melody"] ?? "#91a4c4";
    }
    const y = yOf(note.pitch);
    const rowHeight = Math.max(2.5, Math.min(9, (plotHeight / span) * 0.82));
    ctx.fillStyle = color;
    ctx.globalAlpha = note.role === "percussion" ? 0.55 : 0.9;
    roundedRect(ctx, x0, y - rowHeight / 2, Math.max(1.5, x1 - x0 - 0.5), rowHeight, 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;

  for (const hit of model.noiseHits ?? []) {
    const x0 = left + (hit.startFrame / frameRate / total) * plotWidth;
    const x1 = left + (hit.endFrame / frameRate / total) * plotWidth;
    ctx.fillStyle = "rgba(154, 168, 194, 0.85)";
    ctx.fillRect(x0, top + plotHeight - 6, Math.max(1.5, x1 - x0), 5);
  }
  for (const hit of percussion) {
    const x0 = left + ((hit.start ?? 0) / total) * plotWidth;
    const x1 = left + (Math.min(total, Math.max(hit.end ?? 0, (hit.start ?? 0) + 0.02)) / total) * plotWidth;
    ctx.fillStyle = "rgba(154, 168, 194, 0.7)";
    ctx.fillRect(x0, top + plotHeight - 6, Math.max(1.5, x1 - x0), 5);
  }
}