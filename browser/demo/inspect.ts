// SPDX-License-Identifier: Apache-2.0
// Browser Vision Admin/Debug Inspector controller (`demo/inspect.html`).
//
// Runs directly on `loadRelease` + `Pipeline` in the local dev page so it always holds the
// exact `Frame` pixels passed into `Pipeline.analyze(...)`, enabling bit-for-bit ONNX crop
// reconstruction, instant frozen-frame re-analysis when tuning allowlists/boosts/excludeRects,
// and interactive canvas inspection — with zero bloat added to `@cardvision/core` or extension
// bundles.

import { analysisSize } from "../src/capture.js";
import { BoardGraph, type BoardStepResult, boardTrackHintsFromStep, observationsFromAnalysis } from "../src/board-graph.js";
import type { Frame } from "../src/detector/detector.js";
import { loadRelease, loadSpatial, type LoadedRelease, ReleaseError } from "../src/load.js";
import type { AnalyzeOptions, FrameAnalysis } from "../src/pipeline.js";
import { PREPROCESSING } from "../src/preprocess.js";
import type { ExecutionProvider } from "../src/providers.js";
import { DEFAULT_ALLOWLIST_BOOST } from "../src/recognizer.js";
import type { NormalizedRect } from "../src/scanner.js";
import {
  buildFrameInspection,
  type FrameInspection,
  frameInspectionToJson,
  type InspectedBox,
  inspectedBoxToJson,
  parseAllowlistText,
  parseExcludeRectsText,
  pickBoxAtPoint,
  reconstructModelInputRgba,
} from "./inspector-core.js";
import {
  addressRequest,
  artUrls,
  byId,
  chosenBackend,
  findReleaseDocument,
  imagesForRelease,
  imagesFrom,
  localArt,
  type LocalImages,
  pickedFiles,
  RELEASE_DOCUMENT,
  releaseFilesFrom,
  SERVED_IMAGES_BASE,
  SERVED_RELEASE_URL,
  serverConfig,
} from "./page.js";
import { isVideoType, MARK, type Tone } from "./view.js";

type FilterKind = "all" | "named" | "rejected" | "dropped";

const releaseUrlInput = byId<HTMLInputElement>("release-url");
const backendSelect = byId<HTMLSelectElement>("backend");
const loadReleaseBtn = byId<HTMLButtonElement>("load-release");
const releaseFolderInput = byId<HTMLInputElement>("release-folder");
const imagesFolderInput = byId<HTMLInputElement>("images-folder");
const spatialUrlInput = byId<HTMLInputElement>("spatial-url");
const loadSpatialBtn = byId<HTMLButtonElement>("load-spatial");

const showRawToggle = byId<HTMLInputElement>("show-raw");
const showDroppedToggle = byId<HTMLInputElement>("show-dropped");
const showExcludesToggle = byId<HTMLInputElement>("show-excludes");
const rotatedOutlinesToggle = byId<HTMLInputElement>("rotated-outlines");
const boardGraphToggle = byId<HTMLInputElement>("board-graph-enabled");

const stateEl = byId<HTMLSpanElement>("state");
const stateMark = byId<HTMLSpanElement>("state-mark");
const stateText = byId<HTMLSpanElement>("state-text");
const statusNote = byId<HTMLSpanElement>("status-note");
const errorBanner = byId<HTMLParagraphElement>("error-banner");

const stageEl = byId<HTMLDivElement>("stage");
const dropzoneEl = byId<HTMLDivElement>("dropzone");
const mediaFileInput = byId<HTMLInputElement>("media-file");
const pictureEl = byId<HTMLDivElement>("picture");
const videoEl = byId<HTMLVideoElement>("video");
const imageEl = byId<HTMLImageElement>("image");
const overlayCanvas = byId<HTMLCanvasElement>("inspect-canvas");

const playbackBar = byId<HTMLDivElement>("playback-bar");
const playBtn = byId<HTMLButtonElement>("btn-play");
const stepBackBtn = byId<HTMLButtonElement>("btn-step-back");
const stepFwdBtn = byId<HTMLButtonElement>("btn-step-fwd");
const analyzeBtn = byId<HTMLButtonElement>("btn-analyze");
const liveWrap = byId<HTMLLabelElement>("live-wrap");
const liveToggle = byId<HTMLInputElement>("live-analyze");
const changeMediaBtn = byId<HTMLButtonElement>("btn-change-media");
const timeReadout = byId<HTMLSpanElement>("time-readout");
const metricsStrip = byId<HTMLDListElement>("metrics-strip");

const detailEmpty = byId<HTMLDivElement>("detail-empty");
const detailBody = byId<HTMLDivElement>("detail-body");
const selTitle = byId<HTMLHeadingElement>("sel-title");
const selBadges = byId<HTMLDivElement>("sel-badges");
const cropRawCanvas = byId<HTMLCanvasElement>("crop-raw");
const cropRawCaption = byId<HTMLElement>("crop-raw-caption");
const cropOnnxCanvas = byId<HTMLCanvasElement>("crop-onnx");
const cropOnnxCaption = byId<HTMLElement>("crop-onnx-caption");
const cropRefCard = byId<HTMLElement>("crop-ref-card");
const cropRefImg = byId<HTMLImageElement>("crop-ref-img");
const cropRefCaption = byId<HTMLElement>("crop-ref-caption");
const selKv = byId<HTMLDListElement>("sel-kv");
const selStageSection = byId<HTMLElement>("sel-stage-section");
const selStageHeading = byId<HTMLHeadingElement>("sel-stage-heading");
const selStageSummary = byId<HTMLParagraphElement>("sel-stage-summary");
const selStageRows = byId<HTMLTableSectionElement>("sel-stage-rows");
const selTopKSection = byId<HTMLElement>("sel-topk-section");
const selTopKRows = byId<HTMLTableSectionElement>("sel-topk-rows");

const copyBoxBtn = byId<HTMLButtonElement>("copy-box-json");
const copyBoxStatus = byId<HTMLSpanElement>("copy-box-status");
const copyFrameBtn = byId<HTMLButtonElement>("copy-frame-json");
const copyFrameStatus = byId<HTMLSpanElement>("copy-frame-status");

const allowlistInput = byId<HTMLTextAreaElement>("allowlist-input");
const allowlistModeSelect = byId<HTMLSelectElement>("allowlist-mode");
const allowlistBoostInput = byId<HTMLInputElement>("allowlist-boost");
const expandIdentitiesToggle = byId<HTMLInputElement>("expand-identities");
const excludesInput = byId<HTMLTextAreaElement>("excludes-input");
const excludeOverlapInput = byId<HTMLInputElement>("exclude-overlap");
const topKInput = byId<HTMLInputElement>("topk-count");
const tauInput = byId<HTMLInputElement>("tau-input");
const deltaInput = byId<HTMLInputElement>("delta-input");
const resetAcceptBtn = byId<HTMLButtonElement>("reset-accept");
const tracksEnabledToggle = byId<HTMLInputElement>("tracks-enabled");
const reanalyzeBtn = byId<HTMLButtonElement>("reanalyze-frame");
const tuningError = byId<HTMLParagraphElement>("tuning-error");

const boxesTbody = byId<HTMLTableSectionElement>("boxes-tbody");
const filterButtons = Array.from(document.querySelectorAll<HTMLButtonElement>(".filter-pill"));

const WASM_BASE = new URL("/lib/", location.href).href;
const STEP_SEC = 0.2;
const captureCanvas = document.createElement("canvas");
const captureCtx = captureCanvas.getContext("2d", { willReadFrequently: true });

let loaded: LoadedRelease | null = null;
let loadedSpatialLabel: string | null = null;
let servedImagesBase: string | null = null;
let localImages: LocalImages | null = null;
let localArtUrls = new Map<string, string>();
let artByCard = new Map<string, string>();

let mediaKind: "video" | "image" | null = null;
let mediaObjectUrl: string | null = null;
let lastFrame: Frame | null = null;
let lastFrameTimeSec = 0;
let lastAnalysis: FrameAnalysis | null = null;
let lastInspection: FrameInspection | null = null;
let lastBoardStep: BoardStepResult | null = null;
const boardGraph = new BoardGraph();
let lastExcludeRects: NormalizedRect[] = [];
let selectedIndex: number | null = null;
let activeFilter: FilterKind = "all";
let analyzing = false;
let liveTimer: number | null = null;

// Track last live-region message so VoiceOver announces repeated copies (Modern Web Guidance).
let lastCopiedMessage = "";
const copyTimers = new WeakMap<HTMLElement, number>();

function setStatus(tone: Tone, text: string, note = ""): void {
  stateEl.dataset.tone = tone;
  stateMark.textContent = MARK[tone];
  stateText.textContent = text;
  statusNote.textContent = note;
}

function setError(message: string | null): void {
  errorBanner.textContent = message ?? "";
  errorBanner.hidden = message === null;
}

function showCopyFeedback(statusEl: HTMLElement, ok: boolean): void {
  const prev = copyTimers.get(statusEl);
  if (prev !== undefined) window.clearTimeout(prev);
  let msg = ok ? "Copied" : "Copy failed";
  if (msg === lastCopiedMessage) msg += "\u00A0";
  lastCopiedMessage = msg;
  statusEl.textContent = "";
  statusEl.dataset.visible = "true";
  requestAnimationFrame(() => {
    statusEl.textContent = msg;
  });
  const id = window.setTimeout(() => {
    statusEl.dataset.visible = "false";
    statusEl.textContent = "";
  }, 2000);
  copyTimers.set(statusEl, id);
}

async function copyJson(payload: unknown, statusEl: HTMLElement): Promise<void> {
  try {
    await navigator.clipboard.writeText(JSON.stringify(payload, null, 2));
    showCopyFeedback(statusEl, true);
  } catch {
    showCopyFeedback(statusEl, false);
  }
}

function revokeLocalArt(forget: boolean): void {
  for (const url of localArtUrls.values()) URL.revokeObjectURL(url);
  localArtUrls = new Map();
  if (forget) localImages = null;
}

function artUrlFor(cardId: string | null): string | null {
  if (cardId === null) return null;
  const artPath = artByCard.get(cardId);
  if (!artPath) return null;
  if (localImages) {
    const found = localArt(localImages.images, artPath);
    if (!found) return null;
    let url = localArtUrls.get(found.path);
    if (!url) {
      url = URL.createObjectURL(found.file);
      localArtUrls.set(found.path, url);
    }
    return url;
  }
  if (servedImagesBase) {
    const urls = artUrls(servedImagesBase, artPath, location.href);
    return urls[0] ?? null;
  }
  return null;
}

function currentAcceptRule(): { tau: number; delta: number } {
  const fallback = loaded?.release.accept ?? { tau: 0.62, delta: 0.05 };
  const tau = Number(tauInput.value);
  const delta = Number(deltaInput.value);
  return {
    tau: Number.isFinite(tau) && tauInput.value.trim() !== "" ? tau : fallback.tau,
    delta: Number.isFinite(delta) && deltaInput.value.trim() !== "" ? delta : fallback.delta,
  };
}

function buildAnalyzeOptions(): { opts: AnalyzeOptions; excludeRects: NormalizedRect[]; error: string | null } {
  const allowParsed = parseAllowlistText(allowlistInput.value);
  if (allowParsed.error) return { opts: {}, excludeRects: [], error: allowParsed.error };
  const excludeParsed = parseExcludeRectsText(excludesInput.value);
  if (excludeParsed.error) return { opts: {}, excludeRects: [], error: excludeParsed.error };

  const mode = allowlistModeSelect.value;
  const boost = Number(allowlistBoostInput.value);
  const overlap = Number(excludeOverlapInput.value);
  const topK = Math.max(1, Math.min(20, Math.floor(Number(topKInput.value) || 5)));

  const opts: AnalyzeOptions = {
    topK,
    includeDroppedBoxes: true,
    rotatedOutlines: rotatedOutlinesToggle.checked,
    tracks: tracksEnabledToggle.checked,
  };

  if (mode !== "off" && allowParsed.ids.length > 0) {
    opts.allowlist = allowParsed.ids;
    opts.allowlistMode = mode === "filter" ? "filter" : "boost";
    opts.expandIdentityGroups = expandIdentitiesToggle.checked;
    if (opts.allowlistMode === "boost") {
      opts.allowlistBoost = Number.isFinite(boost) && boost >= 0 ? boost : DEFAULT_ALLOWLIST_BOOST;
    }
  }
  if (excludeParsed.rects.length > 0) {
    opts.excludeRects = excludeParsed.rects;
    opts.excludeOverlap = Number.isFinite(overlap) && overlap > 0 && overlap <= 1 ? overlap : 0.5;
  }
  return { opts, excludeRects: excludeParsed.rects, error: null };
}

async function openRelease(releaseUrl: string, files?: Record<string, Blob>): Promise<void> {
  setError(null);
  const previous = loaded;
  loaded = null;
  loadedSpatialLabel = null;
  if (previous) await previous.dispose().catch(() => undefined);

  const chosen = chosenBackend(backendSelect);
  const providers: ExecutionProvider[] | undefined = chosen ? [chosen] : undefined;
  setStatus("busy", files ? `Reading local release (${releaseUrl})…` : `Loading ${releaseUrl}…`);

  try {
    const result = await loadRelease(releaseUrl, {
      wasmPaths: WASM_BASE,
      ...(providers ? { providers } : {}),
      ...(files ? { files } : {}),
      onProgress: (p) => {
        if (p.phase === "preparing") setStatus("busy", "Preparing ONNX models…");
        else if (typeof p.bytes === "number") setStatus("busy", `Loading release (${(p.bytes / 1e6).toFixed(1)} MB)…`);
      },
    });
    loaded = result;
    artByCard = new Map();
    for (const c of result.cards) {
      if (c.art) artByCard.set(c.id, c.art);
    }
    tauInput.value = String(result.release.accept.tau);
    deltaInput.value = String(result.release.accept.delta);
    setStatus(
      "ready",
      `Loaded ${result.release.game} (${result.release.bank.cardCount} bank cards)`,
      `det=${result.backend.detector}, rec=${result.backend.recognizer}, contract=${result.release.recognizer.preprocessing}`,
    );
    if (mediaKind !== null) void analyzeCurrentFrame();
  } catch (error) {
    const reason = error instanceof ReleaseError ? error.reason : error instanceof Error ? error.message : String(error);
    setStatus("problem", "Release failed to load");
    setError(reason);
  }
}

async function attachSpatial(): Promise<void> {
  if (!loaded) {
    setError("Load a release before attaching a spatial stage.");
    return;
  }
  const url = spatialUrlInput.value.trim();
  if (!url) {
    loaded.pipeline.setSpatial(null);
    loadedSpatialLabel = null;
    setStatus("ready", `Loaded ${loaded.release.game} (${loaded.release.bank.cardCount} bank cards)`, "spatial stage detached");
    if (lastFrame) void reanalyzeFrozenFrame();
    return;
  }
  setError(null);
  setStatus("busy", `Loading spatial stage from ${url}…`);
  try {
    const { stage, mode } = await loadSpatial(loaded, url, { lazy: true });
    loaded.pipeline.setSpatial(stage);
    loadedSpatialLabel = `spatial (${mode})`;
    setStatus(
      "ready",
      `Loaded ${loaded.release.game} + ${loadedSpatialLabel}`,
      `det=${loaded.backend.detector}, rec=${loaded.backend.recognizer}`,
    );
    if (lastFrame) void reanalyzeFrozenFrame();
  } catch (error) {
    setStatus("problem", "Spatial stage failed to load");
    setError(error instanceof Error ? error.message : String(error));
  }
}

function captureCurrentSource(): { frame: Frame; tSec: number } | null {
  if (!loaded || mediaKind === null || !captureCtx) return null;
  const source = mediaKind === "video" ? videoEl : imageEl;
  const width = mediaKind === "video" ? videoEl.videoWidth : imageEl.naturalWidth;
  const height = mediaKind === "video" ? videoEl.videoHeight : imageEl.naturalHeight;
  if (!(width > 0 && height > 0)) return null;
  const target = analysisSize(width, height, loaded.release.runtime.analysisWidth);
  captureCanvas.width = target.width;
  captureCanvas.height = target.height;
  captureCtx.drawImage(source, 0, 0, target.width, target.height);
  const imageData = captureCtx.getImageData(0, 0, target.width, target.height);
  const frame: Frame = { data: imageData.data, width: target.width, height: target.height };
  const tSec = mediaKind === "video" ? videoEl.currentTime : 0;
  return { frame, tSec };
}

async function runAnalysisOnFrame(frame: Frame, tSec: number): Promise<void> {
  if (!loaded || analyzing) return;
  const built = buildAnalyzeOptions();
  tuningError.textContent = built.error ?? "";
  tuningError.hidden = built.error === null;
  if (built.error !== null) return;

  analyzing = true;
  try {
    const analysis = await loaded.pipeline.analyze(frame, tSec, built.opts);
    lastFrame = frame;
    lastFrameTimeSec = tSec;
    lastAnalysis = analysis;
    lastExcludeRects = built.excludeRects;
    lastBoardStep = boardGraphToggle.checked ? boardGraph.step(tSec, observationsFromAnalysis(analysis), frame) : null;
    rebuildInspectionAndRender();
  } catch (error) {
    setError(error instanceof Error ? error.message : String(error));
  } finally {
    analyzing = false;
  }
}

async function analyzeCurrentFrame(): Promise<void> {
  const captured = captureCurrentSource();
  if (!captured) return;
  await runAnalysisOnFrame(captured.frame, captured.tSec);
}

async function reanalyzeFrozenFrame(): Promise<void> {
  if (!lastFrame) {
    await analyzeCurrentFrame();
    return;
  }
  loaded?.pipeline.reset();
  boardGraph.reset();
  await runAnalysisOnFrame(lastFrame, lastFrameTimeSec);
}

function rebuildInspectionAndRender(): void {
  if (!lastAnalysis) return;
  const accept = currentAcceptRule();
  const boardTracks = boardGraphToggle.checked && lastBoardStep ? boardTrackHintsFromStep(lastBoardStep) : undefined;
  lastInspection = buildFrameInspection(lastAnalysis, accept, {
    tracksEnabled: tracksEnabledToggle.checked,
    ...(boardTracks ? { boardTracks } : {}),
  });
  if (selectedIndex !== null && selectedIndex >= lastInspection.boxes.length) {
    selectedIndex = lastInspection.boxes.length > 0 ? 0 : null;
  } else if (selectedIndex === null && lastInspection.boxes.length > 0) {
    selectedIndex = 0;
  }
  renderMetrics();
  renderOverlay();
  renderBoxesTable();
  renderSelectedDetail();
  updateTimeReadout();
}

function updateTimeReadout(): void {
  if (mediaKind === "video") {
    const dur = Number.isFinite(videoEl.duration) ? videoEl.duration.toFixed(2) : "?";
    timeReadout.textContent = `t = ${videoEl.currentTime.toFixed(2)}s / ${dur}s`;
  } else if (mediaKind === "image" && lastFrame) {
    timeReadout.textContent = `image · ${lastFrame.width}×${lastFrame.height}`;
  } else {
    timeReadout.textContent = "";
  }
}

function renderMetrics(): void {
  if (!lastInspection) {
    metricsStrip.hidden = true;
    return;
  }
  metricsStrip.hidden = false;
  const s = lastInspection.summary;
  const t = lastInspection.timings;
  const items: Array<[string, string]> = [
    ["Raw Boxes", String(s.totalRaw)],
    ["Named", String(s.named)],
    ["Rejected", String(s.rejected)],
    ["Dropped", `${s.dropped} (${s.droppedExcluded}E/${s.droppedSmall}S)`],
    ["Detector", `${t.detectorMs.toFixed(1)} ms`],
    ["Recognizer", `${t.recognizeMs.toFixed(1)} ms`],
    ["Total", `${t.analyzeMs.toFixed(1)} ms`],
    ["Embeddings", String(lastInspection.embeddings)],
  ];
  if (t.spatialMs !== undefined) items.push(["Spatial", `${t.spatialMs.toFixed(1)} ms`]);
  if (t.geometricMs !== undefined) items.push(["Geometric", `${t.geometricMs.toFixed(1)} ms`]);
  metricsStrip.replaceChildren(
    ...items.map(([label, value]) => {
      const div = document.createElement("div");
      div.className = "metric-chip";
      const dt = document.createElement("dt");
      dt.textContent = label;
      const dd = document.createElement("dd");
      dd.textContent = value;
      div.append(dt, dd);
      return div;
    }),
  );
}

function colorForBox(item: InspectedBox): { stroke: string; fill: string; dash: number[] } {
  if (item.sourceKind === "dropped") {
    return item.reason === "excluded_rect"
      ? { stroke: "#f472b6", fill: "rgba(244,114,182,0.12)", dash: [6, 4] }
      : { stroke: "#8b8b98", fill: "rgba(139,139,152,0.10)", dash: [3, 3] };
  }
  if (item.reason === "accepted") return { stroke: "#22c55e", fill: "rgba(34,197,94,0.12)", dash: [] };
  if (item.reason === "card_back" || item.reason === "non_face") return { stroke: "#64748b", fill: "rgba(100,116,139,0.10)", dash: [4, 4] };
  if (item.reason === "below_delta" || item.reason === "nms_suppressed") return { stroke: "#fbbf24", fill: "rgba(251,191,36,0.12)", dash: [] };
  return { stroke: "#f87171", fill: "rgba(248,113,113,0.12)", dash: [] };
}

function renderOverlay(): void {
  const rect = overlayCanvas.getBoundingClientRect();
  const dpr = Math.max(1, window.devicePixelRatio || 1);
  const w = Math.max(1, Math.round(rect.width * dpr));
  const h = Math.max(1, Math.round(rect.height * dpr));
  if (overlayCanvas.width !== w || overlayCanvas.height !== h) {
    overlayCanvas.width = w;
    overlayCanvas.height = h;
  }
  const ctx = overlayCanvas.getContext("2d");
  if (!ctx) return;
  ctx.clearRect(0, 0, w, h);
  if (!lastInspection) return;

  const fw = lastInspection.frame.width;
  const fh = lastInspection.frame.height;
  if (!(fw > 0 && fh > 0)) return;
  const sx = w / fw;
  const sy = h / fh;

  // Draw normalized excludeRects first so cards stay legible above them.
  if (showExcludesToggle.checked && lastExcludeRects.length > 0) {
    ctx.save();
    ctx.strokeStyle = "#f472b6";
    ctx.fillStyle = "rgba(244, 114, 182, 0.14)";
    ctx.lineWidth = 1.5 * dpr;
    ctx.setLineDash([8 * dpr, 5 * dpr]);
    for (const r of lastExcludeRects) {
      const rx = r.x * w;
      const ry = r.y * h;
      const rw = r.width * w;
      const rh = r.height * h;
      ctx.fillRect(rx, ry, rw, rh);
      ctx.strokeRect(rx, ry, rw, rh);
    }
    ctx.restore();
  }

  for (let i = 0; i < lastInspection.boxes.length; i++) {
    const item = lastInspection.boxes[i]!;
    if (item.sourceKind === "active" && !showRawToggle.checked && i !== selectedIndex) continue;
    if (item.sourceKind === "dropped" && !showDroppedToggle.checked && i !== selectedIndex) continue;

    const isSelected = i === selectedIndex;
    const style = colorForBox(item);
    const [bx, by, bw, bh] = item.box;
    const x = bx * sx;
    const y = by * sy;
    const rw = bw * sx;
    const rh = bh * sy;

    ctx.save();
    ctx.strokeStyle = isSelected ? "#c4b5fd" : style.stroke;
    ctx.fillStyle = isSelected ? "rgba(167, 139, 250, 0.18)" : style.fill;
    ctx.lineWidth = (isSelected ? 3 : 1.75) * dpr;
    ctx.setLineDash(style.dash.map((v) => v * dpr));
    ctx.fillRect(x, y, rw, rh);
    ctx.strokeRect(x, y, rw, rh);

    // Draw rotated outline cue when rotationDeg is available.
    if (rotatedOutlinesToggle.checked && item.rotationDeg !== null && Math.abs(item.rotationDeg) >= 1) {
      ctx.save();
      ctx.translate(x + rw / 2, y + rh / 2);
      ctx.rotate((item.rotationDeg * Math.PI) / 180);
      ctx.strokeStyle = "#a78bfa";
      ctx.lineWidth = 1.5 * dpr;
      ctx.setLineDash([4 * dpr, 3 * dpr]);
      ctx.strokeRect(-rw * 0.44, -rh * 0.44, rw * 0.88, rh * 0.88);
      ctx.restore();
    }

    // Crisp corner tag: #N + detector score + short name/reason
    ctx.setLineDash([]);
    const tag =
      item.reason === "accepted" && item.name
        ? `#${item.index} ${item.name}`
        : `#${item.index} ${item.reason} (${item.detectorScore.toFixed(2)})`;
    const fontSize = Math.round(11 * dpr);
    ctx.font = `600 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    const padX = 4 * dpr;
    const textW = Math.min(ctx.measureText(tag).width + padX * 2, Math.max(rw, 160 * dpr));
    const tagH = Math.round(16 * dpr);
    const tagY = y >= tagH ? y - tagH : y;
    ctx.fillStyle = isSelected ? "#4c1d95" : "rgba(7, 10, 16, 0.86)";
    ctx.fillRect(x, tagY, textW, tagH);
    ctx.fillStyle = isSelected ? "#ffffff" : style.stroke;
    ctx.textBaseline = "middle";
    ctx.fillText(tag, x + padX, tagY + tagH / 2, textW - padX * 2);
    ctx.restore();
  }
}

function toneForReason(reason: InspectedBox["reason"]): "ok" | "warn" | "err" | "accent" {
  if (reason === "accepted") return "ok";
  if (reason === "below_delta" || reason === "nms_suppressed" || reason === "not_confirmed" || reason === "moving_debounce") return "warn";
  if (reason === "card_back" || reason === "non_face" || reason === "too_small" || reason === "unverified") return "accent";
  return "err";
}

function drawRgbaToCanvas(canvas: HTMLCanvasElement, rgba: Uint8ClampedArray, width: number, height: number): void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  canvas.width = Math.max(1, width);
  canvas.height = Math.max(1, height);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (width > 0 && height > 0) {
    const imgData = new ImageData(new Uint8ClampedArray(rgba), width, height);
    ctx.putImageData(imgData, 0, 0);
  }
}

function renderSelectedDetail(): void {
  if (!lastInspection || selectedIndex === null || !lastInspection.boxes[selectedIndex]) {
    detailEmpty.hidden = false;
    detailBody.hidden = true;
    return;
  }
  const item = lastInspection.boxes[selectedIndex]!;
  detailEmpty.hidden = true;
  detailBody.hidden = false;

  const heading = item.name ?? (item.topName ? `Not named (nearest: ${item.topName})` : item.className);
  selTitle.textContent = `#${item.index} · ${heading}`;

  // Badges: reason + track state + orientation + stage
  const badges: Array<{ text: string; tone: "ok" | "warn" | "err" | "accent" }> = [
    { text: item.reason, tone: toneForReason(item.reason) },
    { text: `det ${item.detectorScore.toFixed(3)} · ${item.className}`, tone: "accent" },
    { text: `track: ${item.trackState}`, tone: item.trackState === "CONFIRMED" || item.trackState === "VISIBLE" ? "ok" : "warn" },
  ];
  if (item.look !== null) badges.push({ text: `look ${item.look * 90}°${item.retried ? " (retried)" : ""}`, tone: "accent" });
  if (item.rotationDeg !== null) badges.push({ text: `angle ${item.rotationDeg.toFixed(1)}°`, tone: "accent" });
  if (item.stage) badges.push({ text: `${item.stage.kind} stage`, tone: "accent" });

  selBadges.replaceChildren(
    ...badges.map((b) => {
      const span = document.createElement("span");
      span.className = "badge";
      span.dataset.tone = b.tone;
      span.textContent = b.text;
      return span;
    }),
  );

  // Exact crop reconstruction (Raw crop vs ONNX model input tensor!)
  const contractId = loaded?.release.recognizer.preprocessing ?? "full128";
  const contract = PREPROCESSING[contractId];
  if (lastFrame) {
    const recon = reconstructModelInputRgba(lastFrame, item.box, item.look ?? 0, contract);
    drawRgbaToCanvas(cropRawCanvas, recon.raw.rgba, recon.raw.width, recon.raw.height);
    cropRawCaption.textContent = `Raw crop (${recon.raw.width}×${recon.raw.height})`;
    drawRgbaToCanvas(cropOnnxCanvas, recon.modelInput.rgba, recon.modelInput.width, recon.modelInput.height);
    cropOnnxCaption.textContent = `ONNX ${contract.id} (${recon.modelInput.width}×${recon.modelInput.height}, ${(item.look ?? 0) * 90}°)`;
  }

  // Reference card art thumbnail when images are available
  const refId = item.cardId ?? item.topId;
  const refUrl = artUrlFor(refId);
  if (refUrl && refId) {
    cropRefCard.hidden = false;
    cropRefImg.src = refUrl;
    cropRefCaption.textContent = `Ref art (${refId})`;
  } else {
    cropRefCard.hidden = true;
    cropRefImg.removeAttribute("src");
  }

  // Structured KV metadata
  const [bx, by, bw, bh] = item.box;
  const kvs: Array<[string, string]> = [
    ["Decision", item.reasonLabel],
    ["Box (x, y, w, h)", `${bx.toFixed(1)}, ${by.toFixed(1)}, ${bw.toFixed(1)}, ${bh.toFixed(1)}`],
    ["Top ID", item.topId ?? "—"],
    ["Similarity / τ", item.similarity !== null ? `${item.similarity.toFixed(4)} / ${lastInspection.accept.tau.toFixed(2)}` : "—"],
    ["Margin / δ", item.margin !== null ? `${item.margin.toFixed(4)} / ${lastInspection.accept.delta.toFixed(2)}` : "—"],
    ["Track state", item.trackLabel],
  ];
  if (item.tilted) {
    kvs.push(["Tilted retry", `tilt=${item.tilted.tilt.toFixed(1)}°, scale=${item.tilted.scale ?? "none"}`]);
  }
  selKv.replaceChildren(
    ...kvs.map(([k, v]) => {
      const wrap = document.createElement("div");
      const dt = document.createElement("dt");
      dt.textContent = k;
      const dd = document.createElement("dd");
      dd.textContent = v;
      wrap.append(dt, dd);
      return wrap;
    }),
  );

  // Spatial / Geometric verification stage breakdown
  if (item.stage) {
    selStageSection.hidden = false;
    selStageHeading.textContent = item.stage.kind === "spatial" ? "Spatial patch verification" : "Geometric verification";
    selStageSummary.textContent = `Before stage: ${item.stage.beforeTopId} (sim ${item.stage.beforeSimilarity.toFixed(4)}, margin ${item.stage.beforeMargin.toFixed(4)}, accepted=${item.stage.beforeAccepted})`;
    selStageRows.replaceChildren(
      ...item.stage.candidates.map((c) => {
        const tr = document.createElement("tr");
        const tdId = document.createElement("td");
        tdId.innerHTML = "";
        const code = document.createElement("code");
        code.textContent = c.cardId;
        tdId.append(code);
        const tdCos = document.createElement("td");
        tdCos.className = "num";
        tdCos.textContent = c.cosine.toFixed(4);
        const tdEv = document.createElement("td");
        tdEv.className = "num";
        tdEv.textContent = `${c.evidence.toFixed(4)} (${c.inliers})`;
        const tdFused = document.createElement("td");
        tdFused.className = "num";
        const delta = c.fused - c.cosine;
        tdFused.textContent = `${c.fused.toFixed(4)} (${delta >= 0 ? "+" : ""}${delta.toFixed(4)})`;
        tr.append(tdId, tdCos, tdEv, tdFused);
        return tr;
      }),
    );
  } else {
    selStageSection.hidden = true;
  }

  // Top-5 bank matches table (with raw sim & allowlist boost delta!)
  if (item.topK.length > 0) {
    selTopKSection.hidden = false;
    selTopKRows.replaceChildren(
      ...item.topK.map((cand, rank) => {
        const tr = document.createElement("tr");
        const tdRank = document.createElement("td");
        tdRank.className = "num muted";
        tdRank.textContent = String(rank + 1);

        const tdCard = document.createElement("td");
        const strong = document.createElement("div");
        strong.className = "strong";
        strong.textContent = cand.name ?? cand.cardId;
        const code = document.createElement("code");
        code.className = "muted";
        code.textContent = cand.cardId;
        tdCard.append(strong, code);

        const rawSim = cand.rawSimilarity ?? cand.similarity;
        const tdRaw = document.createElement("td");
        tdRaw.className = "num";
        tdRaw.textContent = rawSim.toFixed(4);

        const tdBoost = document.createElement("td");
        tdBoost.className = cand.boostDelta !== undefined ? "num boost-pill" : "num muted";
        tdBoost.textContent = cand.boostDelta !== undefined ? `+${cand.boostDelta.toFixed(3)}` : "—";

        const tdScore = document.createElement("td");
        tdScore.className = "num";
        tdScore.textContent = cand.similarity.toFixed(4);

        const tdMargin = document.createElement("td");
        tdMargin.className = "num";
        tdMargin.textContent = cand.margin.toFixed(4);

        tr.append(tdRank, tdCard, tdRaw, tdBoost, tdScore, tdMargin);
        return tr;
      }),
    );
  } else {
    selTopKSection.hidden = true;
  }
}

function matchesFilter(item: InspectedBox): boolean {
  if (activeFilter === "all") return true;
  if (activeFilter === "named") return item.reason === "accepted";
  if (activeFilter === "dropped") return item.sourceKind === "dropped";
  return item.sourceKind === "active" && item.reason !== "accepted" && item.reason !== "card_back" && item.reason !== "non_face";
}

function renderBoxesTable(): void {
  if (!lastInspection) {
    boxesTbody.replaceChildren();
    return;
  }
  const visible = lastInspection.boxes
    .map((item, idx) => ({ item, idx }))
    .filter(({ item }) => matchesFilter(item));

  if (visible.length === 0) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 10;
    td.className = "muted";
    td.textContent = "No detections match this filter in the current frame.";
    tr.append(td);
    boxesTbody.replaceChildren(tr);
    return;
  }

  boxesTbody.replaceChildren(
    ...visible.map(({ item, idx }) => {
      const tr = document.createElement("tr");
      tr.className = "selectable";
      tr.tabIndex = 0;
      tr.setAttribute("aria-selected", idx === selectedIndex ? "true" : "false");
      tr.addEventListener("click", () => selectBox(idx));
      tr.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          selectBox(idx);
        } else if (e.key === "ArrowDown" && idx + 1 < lastInspection!.boxes.length) {
          e.preventDefault();
          selectBox(idx + 1);
        } else if (e.key === "ArrowUp" && idx > 0) {
          e.preventDefault();
          selectBox(idx - 1);
        }
      });

      const tdNum = document.createElement("td");
      tdNum.className = "num muted";
      tdNum.textContent = String(item.index);

      const tdReason = document.createElement("td");
      const badge = document.createElement("span");
      badge.className = "badge";
      badge.dataset.tone = toneForReason(item.reason);
      badge.textContent = item.reason;
      tdReason.append(badge);

      const tdCard = document.createElement("td");
      tdCard.textContent = item.name ?? (item.topName ? `nearest: ${item.topName}` : item.className);

      const tdDet = document.createElement("td");
      tdDet.className = "num";
      tdDet.textContent = item.detectorScore.toFixed(3);

      const tdAngle = document.createElement("td");
      tdAngle.className = "num hide-narrow muted";
      tdAngle.textContent = item.rotationDeg !== null ? `${item.rotationDeg.toFixed(1)}°` : "—";

      const tdSim = document.createElement("td");
      tdSim.className = "num";
      tdSim.textContent = item.similarity !== null ? item.similarity.toFixed(3) : "—";

      const tdMargin = document.createElement("td");
      tdMargin.className = "num";
      tdMargin.textContent = item.margin !== null ? item.margin.toFixed(3) : "—";

      const tdLook = document.createElement("td");
      tdLook.className = "hide-narrow muted";
      tdLook.textContent = item.look !== null ? `${item.look * 90}°` : "—";

      const tdStage = document.createElement("td");
      tdStage.className = "hide-narrow muted";
      tdStage.textContent = item.stage ? item.stage.kind : "—";

      const tdTrack = document.createElement("td");
      tdTrack.className = "hide-narrow muted";
      tdTrack.textContent = item.trackState;

      tr.append(tdNum, tdReason, tdCard, tdDet, tdAngle, tdSim, tdMargin, tdLook, tdStage, tdTrack);
      return tr;
    }),
  );
}

function selectBox(idx: number): void {
  selectedIndex = idx;
  renderOverlay();
  renderBoxesTable();
  renderSelectedDetail();
}

function openMediaBlob(blob: Blob, name: string): void {
  setError(null);
  stopLiveLoop();
  if (mediaObjectUrl) URL.revokeObjectURL(mediaObjectUrl);
  mediaObjectUrl = URL.createObjectURL(blob);
  const isVideo = isVideoType(blob.type, name);
  mediaKind = isVideo ? "video" : "image";
  lastFrame = null;
  lastAnalysis = null;
  lastInspection = null;
  lastBoardStep = null;
  boardGraph.reset();
  selectedIndex = null;

  stageEl.dataset.holds = "file";
  dropzoneEl.hidden = true;
  pictureEl.hidden = false;
  playbackBar.hidden = false;
  videoEl.hidden = !isVideo;
  imageEl.hidden = isVideo;
  playBtn.hidden = !isVideo;
  stepBackBtn.hidden = !isVideo;
  stepFwdBtn.hidden = !isVideo;
  liveWrap.hidden = !isVideo;

  if (isVideo) {
    imageEl.removeAttribute("src");
    videoEl.addEventListener(
      "loadeddata",
      () => {
        pictureEl.style.setProperty("--ratio", String(videoEl.videoWidth / Math.max(1, videoEl.videoHeight)));
        videoEl.pause();
        playBtn.textContent = "Play";
        updateTimeReadout();
        void analyzeCurrentFrame();
      },
      { once: true },
    );
    videoEl.src = mediaObjectUrl;
  } else {
    videoEl.pause();
    videoEl.removeAttribute("src");
    imageEl.addEventListener(
      "load",
      () => {
        pictureEl.style.setProperty("--ratio", String(imageEl.naturalWidth / Math.max(1, imageEl.naturalHeight)));
        updateTimeReadout();
        void analyzeCurrentFrame();
      },
      { once: true },
    );
    imageEl.src = mediaObjectUrl;
  }
}

function stopLiveLoop(): void {
  if (liveTimer !== null) {
    window.clearInterval(liveTimer);
    liveTimer = null;
  }
}

function syncLiveLoop(): void {
  stopLiveLoop();
  if (liveToggle.checked && mediaKind === "video" && !videoEl.paused) {
    liveTimer = window.setInterval(() => {
      if (!analyzing && !videoEl.paused) void analyzeCurrentFrame();
    }, 250);
  }
}

// --- Event wiring ------------------------------------------------------------

loadReleaseBtn.addEventListener("click", () => {
  const url = releaseUrlInput.value.trim();
  if (url) void openRelease(url);
});

loadSpatialBtn.addEventListener("click", () => void attachSpatial());

async function handleReleaseFolder(): Promise<void> {
  const files = pickedFiles(releaseFolderInput.files ?? []);
  releaseFolderInput.value = "";
  if (files.length === 0) return;
  const found = findReleaseDocument(files);
  if ("problem" in found) {
    setError(found.problem);
    return;
  }
  const text = await found.document.file.text();
  const taken = releaseFilesFrom(files, found, text);
  if ("problem" in taken) {
    setError(taken.problem);
    return;
  }
  const imgs = imagesForRelease(localImages, files, found.folder);
  if (imgs !== localImages) {
    revokeLocalArt(true);
    localImages = imgs;
  }
  releaseUrlInput.value = found.document.path;
  await openRelease(RELEASE_DOCUMENT, taken.files);
}

releaseFolderInput.addEventListener("change", () => {
  void handleReleaseFolder();
});

imagesFolderInput.addEventListener("change", () => {
  const files = pickedFiles(imagesFolderInput.files ?? []);
  imagesFolderInput.value = "";
  if (files.length === 0) return;
  revokeLocalArt(true);
  localImages = { ...imagesFrom(files), auto: false };
  renderSelectedDetail();
});

mediaFileInput.addEventListener("change", () => {
  const f = mediaFileInput.files?.[0];
  mediaFileInput.value = "";
  if (f) openMediaBlob(f, f.name);
});

changeMediaBtn.addEventListener("click", () => mediaFileInput.click());

stageEl.addEventListener("dragover", (e) => {
  e.preventDefault();
  stageEl.dataset.drop = "over";
});
stageEl.addEventListener("dragleave", () => {
  delete stageEl.dataset.drop;
});
stageEl.addEventListener("drop", (e) => {
  e.preventDefault();
  delete stageEl.dataset.drop;
  const f = e.dataTransfer?.files?.[0];
  if (f) openMediaBlob(f, f.name);
});

playBtn.addEventListener("click", () => {
  if (mediaKind !== "video") return;
  if (videoEl.paused) {
    void videoEl.play().catch(() => undefined);
    playBtn.textContent = "Pause";
    syncLiveLoop();
  } else {
    videoEl.pause();
    playBtn.textContent = "Play";
    stopLiveLoop();
    void analyzeCurrentFrame();
  }
});

videoEl.addEventListener("seeked", () => {
  updateTimeReadout();
  if (videoEl.paused) void analyzeCurrentFrame();
});

stepBackBtn.addEventListener("click", () => {
  if (mediaKind !== "video") return;
  videoEl.pause();
  playBtn.textContent = "Play";
  stopLiveLoop();
  videoEl.currentTime = Math.max(0, videoEl.currentTime - STEP_SEC);
});

stepFwdBtn.addEventListener("click", () => {
  if (mediaKind !== "video") return;
  videoEl.pause();
  playBtn.textContent = "Play";
  stopLiveLoop();
  const maxT = Number.isFinite(videoEl.duration) ? videoEl.duration : videoEl.currentTime + STEP_SEC;
  videoEl.currentTime = Math.min(maxT, videoEl.currentTime + STEP_SEC);
});

analyzeBtn.addEventListener("click", () => void analyzeCurrentFrame());
reanalyzeBtn.addEventListener("click", () => void reanalyzeFrozenFrame());
liveToggle.addEventListener("change", syncLiveLoop);

for (const toggle of [showRawToggle, showDroppedToggle, showExcludesToggle]) {
  toggle.addEventListener("change", renderOverlay);
}
rotatedOutlinesToggle.addEventListener("change", () => void reanalyzeFrozenFrame());
boardGraphToggle.addEventListener("change", () => {
  boardGraph.reset();
  lastBoardStep = null;
  void reanalyzeFrozenFrame();
});

for (const input of [tauInput, deltaInput]) {
  input.addEventListener("input", rebuildInspectionAndRender);
}
resetAcceptBtn.addEventListener("click", () => {
  if (!loaded) return;
  tauInput.value = String(loaded.release.accept.tau);
  deltaInput.value = String(loaded.release.accept.delta);
  rebuildInspectionAndRender();
});

overlayCanvas.addEventListener("click", (e) => {
  if (!lastInspection) return;
  const rect = overlayCanvas.getBoundingClientRect();
  if (!(rect.width > 0 && rect.height > 0)) return;
  const fx = ((e.clientX - rect.left) / rect.width) * lastInspection.frame.width;
  const fy = ((e.clientY - rect.top) / rect.height) * lastInspection.frame.height;
  const hit = pickBoxAtPoint(lastInspection.boxes, fx, fy);
  if (hit !== null) selectBox(hit);
});

for (const btn of filterButtons) {
  btn.addEventListener("click", () => {
    activeFilter = (btn.dataset.filter as FilterKind) ?? "all";
    for (const b of filterButtons) b.setAttribute("aria-pressed", b === btn ? "true" : "false");
    renderBoxesTable();
  });
}

copyBoxBtn.addEventListener("click", () => {
  if (!lastInspection || selectedIndex === null || !lastInspection.boxes[selectedIndex]) return;
  void copyJson(inspectedBoxToJson(lastInspection.boxes[selectedIndex]!), copyBoxStatus);
});

copyFrameBtn.addEventListener("click", () => {
  if (!lastInspection) return;
  void copyJson(frameInspectionToJson(lastInspection), copyFrameStatus);
});

window.addEventListener("resize", renderOverlay);

// --- Startup: auto-detect demo-server.mjs config -----------------------------
async function init(): Promise<void> {
  const config = await serverConfig();
  const asked = addressRequest(location.search, config, location.origin);
  if (config.images) servedImagesBase = SERVED_IMAGES_BASE;
  if (config.release) {
    releaseUrlInput.value = SERVED_RELEASE_URL;
    await openRelease(SERVED_RELEASE_URL);
  }
  if (asked.file) {
    try {
      const resp = await fetch(asked.file.url);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      openMediaBlob(await resp.blob(), asked.file.name);
    } catch (error) {
      setError(`Could not open ${asked.file.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

void init();
