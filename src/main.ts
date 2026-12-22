import "./style.css";
import { ANALYSIS_SR, MAX_INPUT_SECONDS } from "./engine/config";
import { readMidi } from "./engine/midi";
import { endTime, sliceScore, type Note, type Score } from "./engine/score";
import { drawRoll, drawWaveform, waveformPeaks } from "./ui/draw";

const MAX_BYTES = 100 * 1024 * 1024;
const SUPPORTED = new Set([
  ".mp3",
  ".wav",
  ".flac",
  ".ogg",
  ".m4a",
  ".aac",
  ".opus",
  ".aif",
  ".aiff",
  ".mid",
  ".midi",
]);

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`missing element #${id}`);
  return element as T;
}

const els = {
  fileInput: byId<HTMLInputElement>("file-input"),
  dropzone: byId<HTMLLabelElement>("dropzone"),
  uploadStatus: byId<HTMLParagraphElement>("upload-status"),
  fileMeta: byId<HTMLDivElement>("file-meta"),
  metaName: byId<HTMLElement>("meta-name"),
  metaDuration: byId<HTMLElement>("meta-duration"),
  metaKind: byId<HTMLElement>("meta-kind"),
  resetButton: byId<HTMLButtonElement>("reset-button"),
  rangeSection: byId<HTMLElement>("range-section"),
  waveform: byId<HTMLCanvasElement>("waveform"),
  rangeHint: byId<HTMLParagraphElement>("range-hint"),
  startInput: byId<HTMLInputElement>("start-input"),
  durationInput: byId<HTMLInputElement>("duration-input"),
  presetSelect: byId<HTMLSelectElement>("preset-select"),
  melodyOctave: byId<HTMLSelectElement>("melody-octave"),
  harmonyOctave: byId<HTMLSelectElement>("harmony-octave"),
  bassOctave: byId<HTMLSelectElement>("bass-octave"),
  sourceAudioWrap: byId<HTMLDivElement>("source-audio-wrap"),
  audioSource: byId<HTMLAudioElement>("audio-source"),
  mp3Check: byId<HTMLInputElement>("mp3-check"),
  oggCheck: byId<HTMLInputElement>("ogg-check"),
  convertButton: byId<HTMLButtonElement>("convert-button"),
  progressSection: byId<HTMLElement>("progress-section"),
  progressTitle: byId<HTMLHeadingElement>("progress-title"),
  cancelButton: byId<HTMLButtonElement>("cancel-button"),
  progressPercent: byId<HTMLSpanElement>("progress-percent"),
  progressBar: byId<HTMLDivElement>("progress-bar-outer"),
  progressFill: byId<HTMLDivElement>("progress-fill"),
  progressMessage: byId<HTMLParagraphElement>("progress-message"),
  errorBox: byId<HTMLDivElement>("error-box"),
  results: byId<HTMLElement>("results"),
  resultsSubtitle: byId<HTMLParagraphElement>("results-subtitle"),
  rollOriginal: byId<HTMLCanvasElement>("roll-original"),
  rollArranged: byId<HTMLCanvasElement>("roll-arranged"),
  audioPreview: byId<HTMLAudioElement>("audio-preview"),
  downloadsOriginal: byId<HTMLDivElement>("downloads-original"),
  downloadsArranged: byId<HTMLDivElement>("downloads-arranged"),
  downloadsPsg: byId<HTMLDivElement>("downloads-psg"),
  arrangementSummary: byId<HTMLDivElement>("arrangement-summary"),
  checksList: byId<HTMLDivElement>("checks-list"),
  reportBody: byId<HTMLDivElement>("report-body"),
};

interface LoadedAudio {
  kind: "audio";
  file: File;
  url: string;
  samples: Float32Array;
  sampleRate: number;
  duration: number;
  peaks: number[][];
}

interface LoadedMidi {
  kind: "midi";
  file: File;
  score: Score;
  duration: number;
  notes: Note[];
}

type Loaded = LoadedAudio | LoadedMidi;

interface ResultBuffers {
  originalMidi: Uint8Array;
  arrangedMidi: Uint8Array;
  previewWav: Uint8Array;
  previewMp3?: Uint8Array;
  gameOgg?: Uint8Array;
}

interface ResultView {
  project: Record<string, any>;
  stats: Record<string, any>;
  buffers: ResultBuffers;
  urls: Record<string, string>;
  audioUrl: string;
}

interface DragState {
  mode: "new" | "start" | "end" | "move";
  origin: number;
  start: number;
  duration: number;
}

const state = {
  loaded: null as Loaded | null,
  start: 0,
  duration: 30,
  drag: null as DragState | null,
  worker: null as Worker | null,
  converting: false,
  conversionId: "",
  result: null as ResultView | null,
  activeTab: "original",
  loadToken: 0,
  resizeTimer: 0,
};

const STAGE_LABELS: Record<string, string> = {
  queued: "準備中",
  transcribe: "採譜",
  midi: "MIDI書き出し",
  arrange: "3声編曲",
  render: "PSG合成",
  encode: "エンコード",
  done: "完了",
};

const MESSAGE_LABELS: Record<string, string> = {
  "analysing spectrum and beats": "スペクトルと拍を解析しています",
  "tracking melody (harmonic salience)": "主旋律を追跡しています",
  "tracking bass": "ベースを追跡しています",
  "estimating chords": "伴奏のコードを推定しています",
  "detecting percussion": "打楽器を検出しています",
  "writing original.mid": "original.mid を書き出しています",
  "arranging three AY-3-8910 voices": "AY-3-8910 の3声に編曲しています",
  "rendering PSG audio": "PSG の音を合成しています",
  "writing preview.wav": "preview.wav を書き出しています",
  "encoding preview.mp3": "preview.mp3 をエンコードしています",
  "encoding game.ogg": "game.ogg をエンコードしています",
  "conversion complete": "完了しました",
  "MIDI input: skipping transcription": "MIDI入力のため採譜を省略します",
};

function fileStem(name: string): string {
  return name.replace(/\.[^./\\]+$/, "") || "mp3psg";
}

function extensionOf(name: string): string {
  const match = /\.([^.]+)$/.exec(name.toLowerCase());
  return match ? `.${match[1]}` : "";
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

function fmtSeconds(seconds: number): string {
  const value = Number(seconds) || 0;
  if (value >= 60) {
    const minutes = Math.floor(value / 60);
    const rest = value - minutes * 60;
    return `${minutes}:${rest.toFixed(1).padStart(4, "0")}`;
  }
  return `${value.toFixed(1)}秒`;
}

function fmtClock(seconds: number): string {
  const value = Math.max(0, Number(seconds) || 0);
  const minutes = Math.floor(value / 60);
  const rest = value - minutes * 60;
  return `${minutes}:${rest.toFixed(1).padStart(4, "0")}`;
}

function round(value: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function setUploadStatus(message: string, isError = false): void {
  els.uploadStatus.textContent = message;
  els.uploadStatus.classList.toggle("error", isError);
}

function createElement<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = "",
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// ---------------------------------------------------------------------------
// loading
// ---------------------------------------------------------------------------
function resampleLinear(samples: Float32Array, sourceRate: number, targetRate: number): Float32Array {
  if (sourceRate === targetRate) return samples;
  const ratio = sourceRate / targetRate;
  const length = Math.floor(samples.length / ratio);
  const output = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    const position = i * ratio;
    const index = Math.floor(position);
    const fraction = position - index;
    const a = samples[index] ?? 0;
    const b = samples[Math.min(samples.length - 1, index + 1)] ?? a;
    output[i] = a + (b - a) * fraction;
  }
  return output;
}

async function decodeAudioFile(file: File): Promise<{
  samples: Float32Array;
  sampleRate: number;
  duration: number;
  peaks: number[][];
  warning?: string;
}> {
  if (file.size > MAX_BYTES) throw new Error(`ファイルが大きすぎます（上限 ${MAX_BYTES / 1048576} MiB）`);
  const arrayBuffer = await file.arrayBuffer();
  let audioBuffer: AudioBuffer;
  try {
    const context = new OfflineAudioContext(1, 1, ANALYSIS_SR);
    audioBuffer = await context.decodeAudioData(arrayBuffer);
  } catch {
    try {
      const fallback = new OfflineAudioContext(1, 1, 44100);
      audioBuffer = await fallback.decodeAudioData(arrayBuffer);
    } catch {
      throw new Error("この音声をデコードできませんでした。対応形式か確認してください。");
    }
  }
  const sourceRate = audioBuffer.sampleRate;
  const channels = audioBuffer.numberOfChannels;
  if (!channels || !audioBuffer.length) throw new Error("音声データが空です");
  const maxSamples = Math.floor(MAX_INPUT_SECONDS * sourceRate);
  let warning: string | undefined;
  let length = audioBuffer.length;
  if (length > maxSamples) {
    length = maxSamples;
    warning = `先頭 ${MAX_INPUT_SECONDS} 秒までを使用します`;
  }
  const mono = new Float32Array(length);
  for (let channel = 0; channel < channels; channel += 1) {
    const data = audioBuffer.getChannelData(channel);
    for (let i = 0; i < length; i += 1) mono[i] += data[i] / channels;
  }
  let samples: Float32Array = mono;
  let sampleRate = sourceRate;
  if (sourceRate !== ANALYSIS_SR) {
    samples = resampleLinear(mono, sourceRate, ANALYSIS_SR);
    sampleRate = ANALYSIS_SR;
  }
  if (!samples.length) throw new Error("音声データが空です");
  let silent = true;
  for (let i = 0; i < samples.length; i += 64) {
    if (samples[i] !== 0) {
      silent = false;
      break;
    }
  }
  if (silent) throw new Error("無音の音声です");
  return {
    samples,
    sampleRate,
    duration: samples.length / sampleRate,
    peaks: waveformPeaks(samples, 900),
    warning,
  };
}

async function loadMidiFile(file: File): Promise<LoadedMidi> {
  if (file.size > MAX_BYTES) throw new Error(`ファイルが大きすぎます（上限 ${MAX_BYTES / 1048576} MiB）`);
  const bytes = new Uint8Array(await file.arrayBuffer());
  let score: Score;
  try {
    score = readMidi(bytes);
  } catch (error) {
    throw new Error(`MIDIを読み込めませんでした: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!score.notes.length) throw new Error("MIDIに音符がありません");
  const duration = Math.min(endTime(score), MAX_INPUT_SECONDS);
  if (duration < 0.25) throw new Error("MIDIが短すぎます");
  score.title = fileStem(file.name);
  return { kind: "midi", file, score, duration, notes: score.notes };
}

function applyLoaded(loaded: Loaded): void {
  els.fileMeta.hidden = false;
  els.metaName.textContent = loaded.file.name;
  els.metaDuration.textContent = fmtSeconds(loaded.duration);
  els.metaKind.textContent = loaded.kind === "midi" ? "MIDI（採譜を省略）" : "音声";
  state.start = 0;
  state.duration = Math.min(30, loaded.duration);
  els.startInput.max = Math.max(0, loaded.duration - 0.25).toFixed(1);
  els.durationInput.max = Math.min(600, loaded.duration).toFixed(1);
  if (loaded.kind === "audio") {
    els.sourceAudioWrap.hidden = false;
    els.audioSource.src = loaded.url;
    els.rangeHint.textContent = "波形をドラッグして範囲を指定。端で長さを調整でき、Shift+ドラッグで移動できます。";
  } else {
    els.sourceAudioWrap.hidden = true;
    els.audioSource.removeAttribute("src");
    els.audioSource.load();
    els.rangeHint.textContent = "MIDI入力です。変換範囲は秒で指定してください。";
  }
  syncInputs();
  els.rangeSection.hidden = false;
  renderWaveform();
  els.rangeSection.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

async function handleFile(file: File): Promise<void> {
  if (state.converting) {
    setUploadStatus("変換が終わるまでお待ちください", true);
    return;
  }
  const token = ++state.loadToken;
  resetLoaded();
  const extension = extensionOf(file.name);
  if (!SUPPORTED.has(extension)) {
    setUploadStatus(`対応していない形式です（${extension || "拡張子なし"}）`, true);
    return;
  }
  setUploadStatus("ファイルを読み込んでいます…");
  try {
    let loaded: Loaded;
    if (extension === ".mid" || extension === ".midi") {
      loaded = await loadMidiFile(file);
    } else {
      const decoded = await decodeAudioFile(file);
      const url = URL.createObjectURL(file);
      loaded = {
        kind: "audio",
        file,
        url,
        samples: decoded.samples,
        sampleRate: decoded.sampleRate,
        duration: decoded.duration,
        peaks: decoded.peaks,
      };
      if (token !== state.loadToken) {
        URL.revokeObjectURL(url);
        return;
      }
      state.loaded = loaded;
      applyLoaded(loaded);
      setUploadStatus(decoded.warning ?? "");
      return;
    }
    if (token !== state.loadToken) return;
    state.loaded = loaded;
    applyLoaded(loaded);
    setUploadStatus("");
  } catch (error) {
    if (token !== state.loadToken) return;
    setUploadStatus(error instanceof Error ? error.message : String(error), true);
  }
}

function syncInputs(): void {
  els.startInput.value = state.start.toFixed(1);
  els.durationInput.value = state.duration.toFixed(1);
}

function setRange(start: number, duration: number): void {
  if (!state.loaded) return;
  const total = state.loaded.duration;
  let nextDuration = clamp(duration, 0.25, Math.min(600, total));
  const nextStart = clamp(start, 0, Math.max(0, total - 0.25));
  if (nextStart + nextDuration > total) nextDuration = Math.max(0.25, total - nextStart);
  state.start = nextStart;
  state.duration = nextDuration;
  syncInputs();
  renderWaveform();
}

function renderWaveform(): void {
  if (!state.loaded) return;
  drawWaveform(els.waveform, {
    peaks: state.loaded.kind === "audio" ? state.loaded.peaks : [],
    duration: state.loaded.duration,
    start: state.start,
    length: state.duration,
    notes: state.loaded.kind === "midi" ? state.loaded.notes : undefined,
  });
}

// ---------------------------------------------------------------------------
// worker / conversion
// ---------------------------------------------------------------------------
function stopWorker(): void {
  if (state.worker) {
    state.worker.terminate();
    state.worker = null;
  }
  state.converting = false;
  els.convertButton.disabled = false;
}

function clearError(): void {
  els.errorBox.hidden = true;
  els.errorBox.textContent = "";
}

function showError(message: string): void {
  els.errorBox.hidden = false;
  els.errorBox.textContent = message;
  els.progressTitle.textContent = "変換できませんでした";
}

function updateProgress(stage: string, fraction: number, message: string): void {
  const percent = Math.round(clamp(fraction, 0, 1) * 100);
  els.progressFill.style.width = `${percent}%`;
  els.progressBar.setAttribute("aria-valuenow", String(percent));
  els.progressPercent.textContent = `${percent}%`;
  const label = STAGE_LABELS[stage] ?? stage;
  const translated = MESSAGE_LABELS[message] ?? message;
  els.progressMessage.textContent = message ? `${label} — ${translated}` : label;
}

function collectOptions(): Record<string, unknown> | null {
  const loaded = state.loaded;
  if (!loaded) return null;
  const octave = (element: HTMLSelectElement): number | null => {
    const value = Number(element.value);
    return Number.isFinite(value) ? value : 0;
  };
  return {
    start: round(state.start),
    duration: round(state.duration),
    preset: els.presetSelect.value,
    title: fileStem(loaded.file.name),
    mp3: els.mp3Check.checked,
    ogg: els.oggCheck.checked,
    loops: 0,
    includePercussion: true,
    melodyOctaveShift: octave(els.melodyOctave),
    bassOctaveShift: octave(els.bassOctave),
    harmonyOctaveShift: octave(els.harmonyOctave),
  };
}

function startConversion(): void {
  const loaded = state.loaded;
  if (!loaded || state.converting) return;
  if (els.convertButton.disabled) return;
  clearResult();
  clearError();
  clearResultUrls();
  state.result = null;
  state.converting = true;
  els.convertButton.disabled = true;
  els.progressSection.hidden = false;
  els.progressTitle.textContent = "変換中";
  updateProgress("queued", 0.02, "変換を準備しています");
  els.progressSection.scrollIntoView({ behavior: "smooth", block: "nearest" });

  const id = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
  state.conversionId = id;
  const options = collectOptions();
  if (!options) return;
  const worker = new Worker(new URL("./engine/worker.ts", import.meta.url), { type: "module" });
  state.worker = worker;

  worker.onmessage = (event: MessageEvent<any>) => {
    const message = event.data;
    if (!message || message.id !== id) return;
    if (message.type === "progress") {
      updateProgress(message.stage, message.fraction, message.message);
    } else if (message.type === "result") {
      stopWorker();
      showResults(message, options);
    } else if (message.type === "error") {
      stopWorker();
      showError(message.message || "変換に失敗しました");
    }
  };
  worker.onerror = (event) => {
    stopWorker();
    showError(event.message || "処理中にエラーが発生しました");
  };

  try {
    if (loaded.kind === "audio") {
      const startSample = Math.round(state.start * loaded.sampleRate);
      const endSample = Math.min(
        loaded.samples.length,
        startSample + Math.round(state.duration * loaded.sampleRate),
      );
      if (endSample <= startSample) throw new Error("選択範囲に音声がありません");
      const samples = loaded.samples.slice(startSample, endSample);
      const input = {
        type: "convert",
        id,
        input: { kind: "audio", samples, sampleRate: loaded.sampleRate },
        options: {
          ...options,
          source: {
            kind: "audio",
            file: loaded.file.name,
            offset: round(state.start),
            preview_seconds: round(samples.length / loaded.sampleRate),
            analysis_sample_rate: loaded.sampleRate,
          },
        },
      };
      worker.postMessage(input, [samples.buffer]);
    } else {
      const sliced = sliceScore(loaded.score, state.start, state.duration);
      if (!sliced.notes.length) throw new Error("選択範囲に音符がありません");
      const input = {
        type: "convert",
        id,
        input: { kind: "midi", score: sliced },
        options: {
          ...options,
          source: {
            kind: "midi",
            file: loaded.file.name,
            offset: round(state.start),
            duration: round(state.duration),
          },
        },
      };
      worker.postMessage(input);
    }
  } catch (error) {
    stopWorker();
    showError(error instanceof Error ? error.message : String(error));
  }
}

// ---------------------------------------------------------------------------
// results
// ---------------------------------------------------------------------------
function blobUrl(bytes: Uint8Array, type: string): string {
  return URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type }));
}

function clearResultUrls(): void {
  if (!state.result) return;
  for (const url of Object.values(state.result.urls)) URL.revokeObjectURL(url);
  URL.revokeObjectURL(state.result.audioUrl);
}

function clearResult(): void {
  clearResultUrls();
  state.result = null;
  els.results.hidden = true;
  [els.downloadsOriginal, els.downloadsArranged, els.downloadsPsg].forEach((element) => {
    element.replaceChildren();
  });
  els.arrangementSummary.replaceChildren();
  els.checksList.replaceChildren();
  els.reportBody.replaceChildren();
  els.audioPreview.removeAttribute("src");
  els.audioPreview.load();
  state.activeTab = "original";
  selectTab("original");
}

function addDownload(container: HTMLElement, label: string, url: string, filename: string): void {
  const link = document.createElement("a");
  link.className = "download";
  link.href = url;
  link.textContent = label;
  link.setAttribute("download", filename);
  container.appendChild(link);
}

function showResults(message: any, options: Record<string, unknown>): void {
  const project = message.project as Record<string, any>;
  const buffers: ResultBuffers = {
    originalMidi: message.originalMidi,
    arrangedMidi: message.arrangedMidi,
    previewWav: message.previewWav,
    previewMp3: message.previewMp3,
    gameOgg: message.gameOgg,
  };
  const urls: Record<string, string> = {
    original_mid: blobUrl(buffers.originalMidi, "audio/midi"),
    arranged_mid: blobUrl(buffers.arrangedMidi, "audio/midi"),
    preview_wav: blobUrl(buffers.previewWav, "audio/wav"),
    project: URL.createObjectURL(
      new Blob([JSON.stringify(project, null, 1)], { type: "application/json" }),
    ),
  };
  if (buffers.previewMp3) urls.preview_mp3 = blobUrl(buffers.previewMp3, "audio/mpeg");
  if (buffers.gameOgg) urls.game_ogg = blobUrl(buffers.gameOgg, "audio/ogg");
  const audioUrl = urls.preview_wav;
  state.result = { project, stats: message.stats ?? project.stats ?? {}, buffers, urls, audioUrl };

  els.results.hidden = false;
  els.progressSection.hidden = true;
  els.errorBox.hidden = true;
  const title = project.title || options.title || "mp3psg";
  const duration = project.score?.duration ?? 0;
  const tempo = Number(project.tempo ?? 0);
  els.resultsSubtitle.textContent = `${title} ・ ${fmtSeconds(duration)} ・ ${tempo.toFixed(1)} BPM`;
  els.audioPreview.src = audioUrl;

  addDownload(els.downloadsOriginal, "original.mid を保存", urls.original_mid, "original.mid");
  addDownload(els.downloadsArranged, "arranged.psg.mid を保存", urls.arranged_mid, "arranged.psg.mid");
  addDownload(els.downloadsPsg, "preview.wav を保存", urls.preview_wav, "preview.wav");
  if (urls.preview_mp3) addDownload(els.downloadsPsg, "preview.mp3 を保存", urls.preview_mp3, "preview.mp3");
  if (urls.game_ogg) addDownload(els.downloadsPsg, "game.ogg を保存", urls.game_ogg, "game.ogg");

  renderSummary();
  renderChecks();
  renderReport();
  selectTab("original");
  els.results.scrollIntoView({ behavior: "smooth", block: "start" });
  updateProgress("done", 1, "");
}

function addStat(container: HTMLElement, label: string, value: string | number): void {
  const card = createElement("div", "stat");
  card.appendChild(createElement("span", "stat-label", label));
  card.appendChild(createElement("span", "stat-value", String(value)));
  container.appendChild(card);
}

function renderSummary(): void {
  const project = state.result?.project;
  if (!project) return;
  const arrangement = project.arrangement ?? {};
  const notes: any[] = arrangement.notes ?? [];
  const counts = [0, 0, 0];
  for (const note of notes) counts[note.channel] = (counts[note.channel] ?? 0) + 1;
  els.arrangementSummary.replaceChildren();
  addStat(els.arrangementSummary, "A 主旋律", counts[0]);
  addStat(els.arrangementSummary, "B 伴奏", counts[1]);
  addStat(els.arrangementSummary, "C ベース", counts[2]);
  addStat(els.arrangementSummary, "ノイズ", (arrangement.noise_hits ?? []).length);
  addStat(els.arrangementSummary, "フレーム", arrangement.frame_count ?? 0);
  addStat(els.arrangementSummary, "長さ", fmtSeconds(arrangement.duration ?? 0));
}

function checkItems(): Array<[string, boolean, string]> {
  const checks = state.result?.project.checks ?? {};
  const render = checks.render ?? {};
  return [
    ["A4 のトーン周期", checks.a4_period === 254, `周期 ${checks.a4_period}（期待 254）`],
    ["同時発音数", Boolean(checks.max_notes_per_frame_ok), `最大 ${checks.max_notes_per_frame} 音 / 3`],
    ["周期レンジ", Boolean(checks.period_range_ok), "1〜4095"],
    ["曲末の消音", Boolean(checks.tail_mute_ok), "最後の2フレームをミュート"],
    ["WAVの長さ", Boolean(render.length_ok), `${render.actual_seconds}s（期待 ${render.expected_seconds}s）`],
    ["末尾の鳴り残り", Boolean(render.tail_mute_ok), `ピーク ${render.tail_peak}`],
    ["共有ノイズの重複なし", Boolean(checks.shared_noise_no_overlap), "1フレーム1周期"],
    ["ノイズ周期の安定", Boolean(checks.shared_noise_period_stable), "ヒット中は同じ周期"],
  ];
}

function renderChecks(): void {
  els.checksList.replaceChildren();
  for (const [label, ok, detail] of checkItems()) {
    const row = createElement("div", "check-row");
    row.appendChild(createElement("span", "", `${label} — ${detail}`));
    row.appendChild(createElement("span", `badge ${ok ? "ok" : "fail"}`, ok ? "OK" : "FAIL"));
    els.checksList.appendChild(row);
  }
}

function addReportRow(container: HTMLElement, key: string, value: string): void {
  const row = createElement("div", "report-row");
  row.appendChild(createElement("span", "key", key));
  row.appendChild(createElement("span", "value", value));
  container.appendChild(row);
}

function addReportSection(container: HTMLElement, title: string, rows: Array<[string, string]>): void {
  const section = createElement("section", "report-section");
  section.appendChild(createElement("h3", "", title));
  const list = createElement("div", "report-rows");
  for (const [key, value] of rows) addReportRow(list, key, value);
  section.appendChild(list);
  container.appendChild(section);
}

function renderReport(): void {
  const result = state.result;
  const project = result?.project;
  if (!result || !project) return;
  const score = project.score ?? {};
  const arrangement = project.arrangement ?? {};
  const stats = result.stats ?? {};
  const transcription = stats.transcription ?? {};
  els.reportBody.replaceChildren();

  addReportSection(els.reportBody, "基本情報", [
    ["タイトル", String(project.title ?? "—")],
    ["テンポ", `${Number(project.tempo ?? 0).toFixed(2)} BPM`],
    ["拍数", String((project.beats ?? []).length)],
    ["変換範囲", `${fmtClock(project.options?.start ?? 0)} 〜 ${fmtClock((project.options?.start ?? 0) + (project.options?.duration ?? 0))}`],
    ["プリセット", String(arrangement.preset?.name ?? "—")],
    ["クロック", `${arrangement.preset?.clock ?? "—"} Hz`],
    ["更新周期", `${arrangement.preset?.frame_rate ?? 60} Hz`],
    ["フレーム数", String(arrangement.frame_count ?? 0)],
    ["ループ", `開始 ${arrangement.loop?.start_frame ?? 0} / 終了 ${arrangement.loop?.end_frame ?? "—"}`],
  ]);

  addReportSection(els.reportBody, "採譜", [
    ["主旋律", String(transcription.melody_notes ?? "—")],
    ["伴奏", String(transcription.harmony_notes ?? "—")],
    ["ベース", String(transcription.bass_notes ?? "—")],
    ["打楽器", String(transcription.percussion_notes ?? "—")],
    ["主旋律の方式", String(transcription.melody_engine ?? "salience")],
    ["主旋律の音域", Array.isArray(transcription.melody_range) ? transcription.melody_range.join(" 〜 ") : "—"],
    ["処理時間", `${stats.elapsed_seconds ?? "—"} 秒`],
    ["エンジン", `${project.engine?.name ?? "mp3psg-web"} ${project.engine?.version ?? ""}`],
  ]);

  addReportSection(
    els.reportBody,
    "検証",
    checkItems().map(([label, ok, detail]) => [label, `${ok ? "OK" : "FAIL"} — ${detail}`] as [string, string]),
  );

  const warnings: string[] = project.warnings ?? [];
  const warningSection = createElement("section", "report-section");
  warningSection.appendChild(createElement("h3", "", "警告"));
  if (warnings.length) {
    const list = createElement("ul", "report-warnings");
    for (const warning of warnings) list.appendChild(createElement("li", "", warning));
    warningSection.appendChild(list);
  } else {
    warningSection.appendChild(createElement("p", "report-empty", "警告はありません。"));
  }
  els.reportBody.appendChild(warningSection);

  const downloadSection = createElement("section", "report-section");
  downloadSection.appendChild(createElement("h3", "", "プロジェクト"));
  const row = createElement("div", "download-row");
  addDownload(row, "project.json を保存", result.urls.project, "project.json");
  downloadSection.appendChild(row);
  els.reportBody.appendChild(downloadSection);

  const extra = createElement("section", "report-section");
  extra.appendChild(createElement("h3", "", "メモ"));
  extra.appendChild(
    createElement(
      "p",
      "report-empty",
      `score.notes: ${(score.notes ?? []).length} / arrangement.notes: ${(arrangement.notes ?? []).length}。音源はブラウザ外へ送信されていません。`,
    ),
  );
  els.reportBody.appendChild(extra);
}

// ---------------------------------------------------------------------------
// tabs / roll drawing
// ---------------------------------------------------------------------------
const tabButtons = Array.from(document.querySelectorAll<HTMLButtonElement>(".tab"));

function selectTab(name: string): void {
  state.activeTab = name;
  for (const button of tabButtons) {
    const on = button.id === `tab-btn-${name}`;
    button.setAttribute("aria-selected", on ? "true" : "false");
    button.tabIndex = on ? 0 : -1;
    const panel = document.getElementById(button.getAttribute("aria-controls") ?? "");
    if (panel) panel.hidden = !on;
  }
  window.requestAnimationFrame(() => {
    if (name === "original") drawRollOriginal();
    if (name === "arranged") drawRollArranged();
  });
}

function drawRollOriginal(): void {
  const project = state.result?.project;
  if (!project) return;
  drawRoll(els.rollOriginal, {
    notes: project.score?.notes ?? [],
    duration: project.score?.duration ?? 1,
    beats: project.beats ?? [],
    mode: "original",
  });
}

function drawRollArranged(): void {
  const project = state.result?.project;
  if (!project) return;
  const arrangement = project.arrangement ?? {};
  const notes = (arrangement.notes ?? []).map((note: any) => ({
    pitch: note.pitch,
    startFrame: note.start_frame,
    endFrame: note.end_frame,
    channel: note.channel,
  }));
  const noiseHits = (arrangement.noise_hits ?? []).map((hit: any) => ({
    startFrame: hit.start_frame,
    endFrame: hit.end_frame,
  }));
  drawRoll(els.rollArranged, {
    notes,
    duration: arrangement.duration ?? 1,
    beats: project.beats ?? [],
    mode: "arranged",
    frameRate: arrangement.preset?.frame_rate ?? 60,
    noiseHits,
  });
}

for (const button of tabButtons) {
  button.addEventListener("click", () => selectTab(button.id.replace("tab-btn-", "")));
  button.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const index = tabButtons.indexOf(button);
    const next =
      tabButtons[(index + (event.key === "ArrowRight" ? 1 : -1) + tabButtons.length) % tabButtons.length];
    next.focus();
    next.click();
  });
}

// ---------------------------------------------------------------------------
// waveform interaction
// ---------------------------------------------------------------------------
function timeAtPointer(event: PointerEvent): number {
  const rect = els.waveform.getBoundingClientRect();
  const total = state.loaded?.duration ?? 0;
  return clamp(((event.clientX - rect.left) / rect.width) * total, 0, total);
}

els.waveform.addEventListener("pointerdown", (event) => {
  if (!state.loaded) return;
  els.waveform.setPointerCapture(event.pointerId);
  const total = state.loaded.duration;
  const t = timeAtPointer(event);
  const selectionStart = state.start;
  const selectionEnd = state.start + state.duration;
  const rect = els.waveform.getBoundingClientRect();
  const edge = (9 / Math.max(1, rect.width)) * total;
  let mode: DragState["mode"] = "new";
  if (Math.abs(t - selectionStart) <= edge) mode = "start";
  else if (Math.abs(t - selectionEnd) <= edge) mode = "end";
  else if (event.shiftKey && t > selectionStart && t < selectionEnd) mode = "move";
  state.drag = { mode, origin: t, start: selectionStart, duration: state.duration };
  if (mode === "new") setRange(t, Math.min(state.duration, Math.max(0.25, total - t)));
  event.preventDefault();
});

els.waveform.addEventListener("pointermove", (event) => {
  if (!state.drag) return;
  const t = timeAtPointer(event);
  const drag = state.drag;
  if (drag.mode === "move") {
    setRange(drag.start + (t - drag.origin), drag.duration);
  } else if (drag.mode === "start") {
    const end = drag.start + drag.duration;
    const start = Math.min(t, end - 0.25);
    setRange(start, end - start);
  } else if (drag.mode === "end") {
    setRange(drag.start, Math.max(0.25, t - drag.start));
  } else {
    const start = Math.min(drag.origin, t);
    const end = Math.max(drag.origin, t);
    setRange(start, Math.max(0.25, end - start));
  }
  event.preventDefault();
});

function endDrag(): void {
  state.drag = null;
}

els.waveform.addEventListener("pointerup", endDrag);
els.waveform.addEventListener("pointercancel", endDrag);
els.waveform.addEventListener("keydown", (event) => {
  if (!state.loaded) return;
  const total = state.loaded.duration;
  let handled = true;
  if (event.key === "ArrowLeft") setRange(state.start - (event.shiftKey ? 5 : 0.5), state.duration);
  else if (event.key === "ArrowRight") setRange(state.start + (event.shiftKey ? 5 : 0.5), state.duration);
  else if (event.key === "Home") setRange(0, state.duration);
  else if (event.key === "End") setRange(Math.max(0, total - state.duration), state.duration);
  else handled = false;
  if (handled) event.preventDefault();
});

els.startInput.addEventListener("change", () => {
  const value = Number(els.startInput.value);
  if (Number.isFinite(value)) setRange(value, state.duration);
  else syncInputs();
});
els.durationInput.addEventListener("change", () => {
  const value = Number(els.durationInput.value);
  if (Number.isFinite(value)) setRange(state.start, value);
  else syncInputs();
});

els.fileInput.addEventListener("change", (event) => {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (file) void handleFile(file);
});

for (const name of ["dragenter", "dragover"] as const) {
  els.dropzone.addEventListener(name, (event) => {
    event.preventDefault();
    els.dropzone.classList.add("dragging");
  });
}
for (const name of ["dragleave", "dragend"] as const) {
  els.dropzone.addEventListener(name, () => els.dropzone.classList.remove("dragging"));
}
els.dropzone.addEventListener("drop", (event) => {
  event.preventDefault();
  els.dropzone.classList.remove("dragging");
  const file = event.dataTransfer?.files?.[0];
  if (file) void handleFile(file);
});
window.addEventListener("dragover", (event) => event.preventDefault());
window.addEventListener("drop", (event) => event.preventDefault());

function resetLoaded(): void {
  if (state.loaded?.kind === "audio") URL.revokeObjectURL(state.loaded.url);
  state.loaded = null;
  state.start = 0;
  state.duration = 30;
  state.drag = null;
  els.fileMeta.hidden = true;
  els.rangeSection.hidden = true;
  els.sourceAudioWrap.hidden = true;
  els.audioSource.removeAttribute("src");
  els.audioSource.load();
  clearResult();
  setUploadStatus("");
}

function resetAll(): void {
  if (state.converting) {
    setUploadStatus("変換が終わるまでお待ちください", true);
    return;
  }
  state.loadToken += 1;
  els.fileInput.value = "";
  resetLoaded();
  els.progressSection.hidden = true;
  clearError();
  els.progressTitle.textContent = "変換中";
  updateProgress("queued", 0, "");
}

els.resetButton.addEventListener("click", resetAll);

els.convertButton.addEventListener("click", startConversion);

els.cancelButton.addEventListener("click", () => {
  if (!state.converting) return;
  stopWorker();
  els.progressSection.hidden = true;
  setUploadStatus("変換を中止しました");
});

// ---------------------------------------------------------------------------
// lifecycle
// ---------------------------------------------------------------------------
window.addEventListener("resize", () => {
  window.clearTimeout(state.resizeTimer);
  state.resizeTimer = window.setTimeout(() => {
    if (state.loaded && !els.rangeSection.hidden) renderWaveform();
    if (state.result && !els.results.hidden) {
      if (state.activeTab === "original") drawRollOriginal();
      if (state.activeTab === "arranged") drawRollArranged();
    }
  }, 120);
});

window.addEventListener("beforeunload", () => {
  if (state.worker) state.worker.terminate();
  clearResultUrls();
  if (state.loaded?.kind === "audio") URL.revokeObjectURL(state.loaded.url);
});

selectTab("original");
