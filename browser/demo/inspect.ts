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
  clampStageTransform,
  containedMediaRect,
  type FrameInspection,
  frameInspectionToJson,
  type InspectedBox,
  inspectedBoxToJson,
  type LabelDensity,
  labelForBox,
  MAX_STAGE_ZOOM,
  MIN_STAGE_ZOOM,
  parseAllowlistText,
  parseExcludeRectsText,
  pickBoxAtPoint,
  reconstructModelInputRgba,
  type StageTransform,
  zoomAroundPoint,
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
const hoverPreviewToggle = byId<HTMLInputElement>("hover-preview-enabled");
const labelDensitySelect = byId<HTMLSelectElement>("label-density");

const stateEl = byId<HTMLSpanElement>("state");
const stateMark = byId<HTMLSpanElement>("state-mark");
const stateText = byId<HTMLSpanElement>("state-text");
const statusNote = byId<HTMLSpanElement>("status-note");
const errorBanner = byId<HTMLParagraphElement>("error-banner");

const workbenchEl = byId<HTMLElement>("workbench");
const stageEl = byId<HTMLDivElement>("stage");
const dropzoneEl = byId<HTMLDivElement>("dropzone");
const mediaFileInput = byId<HTMLInputElement>("media-file");
const pictureEl = byId<HTMLDivElement>("picture");
const videoEl = byId<HTMLVideoElement>("video");
const imageEl = byId<HTMLImageElement>("image");
const overlayCanvas = byId<HTMLCanvasElement>("inspect-canvas");
const hoverPreviewEl = byId<HTMLDivElement>("hover-preview");
const hoverPreviewImg = byId<HTMLImageElement>("hover-preview-img");
const hoverPreviewTitle = byId<HTMLDivElement>("hover-preview-title");
const hoverPreviewBadges = byId<HTMLDivElement>("hover-preview-badges");
const hoverPreviewStats = byId<HTMLDivElement>("hover-preview-stats");

const playbackBar = byId<HTMLDivElement>("playback-bar");
const playBtn = byId<HTMLButtonElement>("btn-play");
const stepBackBtn = byId<HTMLButtonElement>("btn-step-back");
const stepFwdBtn = byId<HTMLButtonElement>("btn-step-fwd");
const analyzeBtn = byId<HTMLButtonElement>("btn-analyze");
const liveWrap = byId<HTMLLabelElement>("live-wrap");
const liveToggle = byId<HTMLInputElement>("live-analyze");
const reuseCropsToggle = byId<HTMLInputElement>("reuse-crops");
const viewToolbarEl = byId<HTMLDivElement>("view-toolbar");
const zoomOutBtn = byId<HTMLButtonElement>("btn-zoom-out");
const zoomResetBtn = byId<HTMLButtonElement>("btn-zoom-reset");
const zoomInBtn = byId<HTMLButtonElement>("btn-zoom-in");
const dockSideBtn = byId<HTMLButtonElement>("btn-dock-side");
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
let hoveredIndex: number | null = null;
let activeFilter: FilterKind = "all";
let analyzing = false;
let liveTimer: number | null = null;
let lastUsedCropCache = false;
let stageTransform: StageTransform = { zoom: 1, panX: 0, panY: 0 };
let dragState: { pointerId: number; startX: number; startY: number; origPanX: number; origPanY: number; moved: boolean } | null = null;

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

function buildAnalyzeOptions(mode: "fresh" | "incremental"): {
  opts: AnalyzeOptions;
  excludeRects: NormalizedRect[];
  usedCropCache: boolean;
  error: string | null;
} {
  const allowParsed = parseAllowlistText(allowlistInput.value);
  if (allowParsed.error) return { opts: {}, excludeRects: [], usedCropCache: false, error: allowParsed.error };
  const excludeParsed = parseExcludeRectsText(excludesInput.value);
  if (excludeParsed.error) return { opts: {}, excludeRects: [], usedCropCache: false, error: excludeParsed.error };

  const allowMode = allowlistModeSelect.value;
  const boost = Number(allowlistBoostInput.value);
  const overlap = Number(excludeOverlapInput.value);
  const topK = Math.max(1, Math.min(20, Math.floor(Number(topKInput.value) || 5)));
  const useCache = mode === "incremental" && reuseCropsToggle.checked;
  const isLivePlaying = useCache && liveToggle.checked && mediaKind === "video" && !videoEl.paused;

  const opts: AnalyzeOptions = {
    topK,
    includeDroppedBoxes: true,
    rotatedOutlines: rotatedOutlinesToggle.checked,
    tracks: tracksEnabledToggle.checked,
    ...(useCache ? { reuseCropDiff: true } : {}),
    ...(isLivePlaying ? { tileMadThreshold: 2.5 } : {}),
  };

  if (allowMode !== "off" && allowParsed.ids.length > 0) {
    opts.allowlist = allowParsed.ids;
    opts.allowlistMode = allowMode === "filter" ? "filter" : "boost";
    opts.expandIdentityGroups = expandIdentitiesToggle.checked;
    if (opts.allowlistMode === "boost") {
      opts.allowlistBoost = Number.isFinite(boost) && boost >= 0 ? boost : DEFAULT_ALLOWLIST_BOOST;
    }
  }
  if (excludeParsed.rects.length > 0) {
    opts.excludeRects = excludeParsed.rects;
    opts.excludeOverlap = Number.isFinite(overlap) && overlap > 0 && overlap <= 1 ? overlap : 0.5;
  }
  return { opts, excludeRects: excludeParsed.rects, usedCropCache: useCache, error: null };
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
    const fallbackNote =
      chosen === null && (result.backend.detector === "wasm" || result.backend.recognizer === "wasm")
        ? "WebAssembly (CPU fallback — WebGPU unavailable)"
        : `det=${result.backend.detector}, rec=${result.backend.recognizer}`;
    setStatus(
      "ready",
      `Loaded ${result.release.game} (${result.release.bank.cardCount} bank cards)`,
      `${fallbackNote}, contract=${result.release.recognizer.preprocessing}`,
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

function applyStageTransform(next: StageTransform): void {
  const vw = stageEl.clientWidth;
  const vh = stageEl.clientHeight;
  stageTransform = clampStageTransform(next, vw, vh);
  const z = stageTransform.zoom;
  pictureEl.style.transform =
    z > 1 ? `translate(${stageTransform.panX.toFixed(1)}px, ${stageTransform.panY.toFixed(1)}px) scale(${z})` : "";
  stageEl.dataset.zoomed = z > 1 ? "true" : "false";
  zoomResetBtn.textContent = `${Math.round(z * 100)}%`;
  renderOverlay();
  renderHoverPreview();
}

function stepStageZoom(factor: number): void {
  const vw = stageEl.clientWidth;
  const vh = stageEl.clientHeight;
  applyStageTransform(zoomAroundPoint(stageTransform, stageTransform.zoom * factor, vw / 2, vh / 2, vw, vh));
}

function toggleDockSideLayout(): void {
  const isSide = workbenchEl.dataset.layout === "side";
  workbenchEl.dataset.layout = isSide ? "wide" : "side";
  dockSideBtn.setAttribute("aria-pressed", isSide ? "false" : "true");
  requestAnimationFrame(() => applyStageTransform(stageTransform));
}

async function runAnalysisOnFrame(frame: Frame, tSec: number, mode: "fresh" | "incremental" = "incremental"): Promise<void> {
  if (!loaded || analyzing) return;
  const built = buildAnalyzeOptions(mode);
  tuningError.textContent = built.error ?? "";
  tuningError.hidden = built.error === null;
  if (built.error !== null) return;

  analyzing = true;
  try {
    const analysis = await loaded.pipeline.analyze(frame, tSec, built.opts);
    lastFrame = frame;
    lastFrameTimeSec = tSec;
    lastAnalysis = analysis;
    lastUsedCropCache = built.usedCropCache;
    lastExcludeRects = built.excludeRects;
    if (boardGraphToggle.checked) {
      const idMap = loaded.stageInputs.identities;
      const identityOf = (id: string): string => idMap.get(id) ?? id;
      const obs = observationsFromAnalysis(analysis, identityOf);
      const allowIds = built.opts.allowlist ? [...built.opts.allowlist] : [];
      if (built.opts.allowlistMode === "boost" && allowIds.length > 0) {
        // Pipeline.analyze already added `allowlistBoost` to boosted `face.topK[*].similarity` while
        // preserving `rawSimilarity`; feed unboosted similarities into BoardGraph so `setDecklistPrior`
        // applies the decklist boost cleanly once instead of double-boosting.
        const deckIds = allowIds.map(identityOf);
        boardGraph.setDecklistPrior(deckIds, { boost: built.opts.allowlistBoost ?? DEFAULT_ALLOWLIST_BOOST });
        const rawObs = obs.map((o, i) => {
          const face = analysis.boxes[i]?.face;
          if (!face?.topK || face.topK.length === 0) return o;
          const rawCands = face.topK
            .map((c) => ({
              identity: identityOf(c.cardId),
              cardId: c.cardId,
              name: c.name,
              similarity: c.rawSimilarity ?? c.similarity,
            }))
            .sort((a, b) => b.similarity - a.similarity || (a.identity < b.identity ? -1 : a.identity > b.identity ? 1 : 0));
          const top1 = rawCands[0]!;
          let rival = top1.similarity - (o.margin ?? 0);
          for (let j = 1; j < rawCands.length; j++) {
            if (rawCands[j]!.identity !== top1.identity) {
              rival = rawCands[j]!.similarity;
              break;
            }
          }
          return { ...o, topCandidates: rawCands, top1Sim: top1.similarity, margin: top1.similarity - rival };
        });
        lastBoardStep = boardGraph.step(tSec, rawObs, frame);
      } else {
        boardGraph.setDecklistPrior(null);
        lastBoardStep = boardGraph.step(tSec, obs, frame);
      }
    } else {
      lastBoardStep = null;
    }
    rebuildInspectionAndRender();
  } catch (error) {
    setError(error instanceof Error ? error.message : String(error));
  } finally {
    analyzing = false;
  }
}

async function analyzeCurrentFrame(mode: "fresh" | "incremental" = "incremental"): Promise<void> {
  const captured = captureCurrentSource();
  if (!captured) return;
  await runAnalysisOnFrame(captured.frame, captured.tSec, mode);
}

async function reanalyzeFrozenFrame(): Promise<void> {
  if (!lastFrame) {
    await analyzeCurrentFrame("fresh");
    return;
  }
  loaded?.pipeline.reset();
  boardGraph.reset();
  await runAnalysisOnFrame(lastFrame, lastFrameTimeSec, "fresh");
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
  if (hoveredIndex !== null && hoveredIndex >= lastInspection.boxes.length) {
    hoveredIndex = null;
  }
  renderMetrics();
  renderOverlay();
  renderHoverPreview();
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
  const embLabel = lastInspection.staticSkipped
    ? `${lastInspection.embeddings} (static)`
    : lastUsedCropCache
      ? `${lastInspection.embeddings} (cached)`
      : String(lastInspection.embeddings);
  const items: Array<[string, string]> = [
    ["Raw Boxes", String(s.totalRaw)],
    ["Named", String(s.named)],
    ["Rejected", String(s.rejected)],
    ...(s.hands > 0 ? [["Hands", String(s.hands)] as [string, string]] : []),
    ["Dropped", `${s.dropped} (${s.droppedExcluded}E/${s.droppedSmall}S)`],
    ...(boardGraphToggle.checked && lastBoardStep
      ? [
          [
            "BoardGraph",
            `${lastBoardStep.tracks.filter((tr) => tr.state === "VISIBLE").length}V / ${
              lastBoardStep.tracks.filter((tr) => tr.state === "OCCLUDED_BY" && tr.occludedBy.includes("HAND")).length
            }H / ${lastBoardStep.tracks.filter((tr) => tr.state === "MOVING").length}M`,
          ] as [string, string],
        ]
      : []),
    ["Detector", `${t.detectorMs.toFixed(1)} ms`],
    ["Recognizer", `${t.recognizeMs.toFixed(1)} ms`],
    ["Total", `${t.analyzeMs.toFixed(1)} ms`],
    ["Embeddings", embLabel],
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
      ? { stroke: "#FF6B9D", fill: "rgba(255,107,157,0.10)", dash: [6, 4] }
      : { stroke: "#A4A0B3", fill: "rgba(164,160,179,0.08)", dash: [3, 3] };
  }
  if (item.className === "hand" || item.cls === 2) {
    return { stroke: "#FF6B9D", fill: "rgba(255,107,157,0.14)", dash: [9, 6] };
  }
  if (item.reason === "accepted") {
    if (item.rotationDeg !== null && Math.abs(item.rotationDeg) >= 20) {
      return { stroke: "#5CE1E6", fill: "rgba(92,225,230,0.10)", dash: [] };
    }
    return { stroke: "#C4B5FD", fill: "rgba(196,181,253,0.10)", dash: [] };
  }
  if (item.reason === "card_back" || item.reason === "non_face") {
    return { stroke: "#686276", fill: "rgba(104,98,118,0.10)", dash: [4, 4] };
  }
  if (item.reason === "below_delta" || item.reason === "nms_suppressed") {
    return { stroke: "#5CE1E6", fill: "rgba(92,225,230,0.10)", dash: [4, 3] };
  }
  return { stroke: "#FF6B9D", fill: "rgba(255,107,157,0.10)", dash: [] };
}

function renderOverlay(): void {
  const baseW = pictureEl.clientWidth || overlayCanvas.clientWidth;
  const baseH = pictureEl.clientHeight || overlayCanvas.clientHeight;
  const dpr = Math.max(1, window.devicePixelRatio || 1);
  const renderScale = Math.min(dpr * Math.min(stageTransform.zoom, 2.5), 4);
  const w = Math.max(1, Math.round(baseW * renderScale));
  const h = Math.max(1, Math.round(baseH * renderScale));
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
  const content = containedMediaRect(w, h, fw, fh);
  const sx = content.width / fw;
  const sy = content.height / fh;
  // Scale stroke & label sizes inversely with zoom so zoomed inspection stays razor-sharp without giant labels.
  const uiScale = renderScale / Math.max(1, stageTransform.zoom);
  const density = (labelDensitySelect.value as LabelDensity) || "compact";

  // Draw normalized excludeRects first so cards stay legible above them.
  if (showExcludesToggle.checked && lastExcludeRects.length > 0) {
    ctx.save();
    ctx.strokeStyle = "#FF6B9D";
    ctx.fillStyle = "rgba(255, 107, 157, 0.12)";
    ctx.lineWidth = 1.5 * uiScale;
    ctx.setLineDash([8 * uiScale, 5 * uiScale]);
    for (const r of lastExcludeRects) {
      const rx = content.x + r.x * content.width;
      const ry = content.y + r.y * content.height;
      const rw = r.width * content.width;
      const rh = r.height * content.height;
      ctx.fillRect(rx, ry, rw, rh);
      ctx.strokeRect(rx, ry, rw, rh);
    }
    ctx.restore();
  }

  // Draw regular boxes first, then hovered box, then selected box last so active labels are never obscured.
  const order: number[] = [];
  for (let i = 0; i < lastInspection.boxes.length; i++) {
    if (i !== hoveredIndex && i !== selectedIndex) order.push(i);
  }
  if (hoveredIndex !== null && hoveredIndex !== selectedIndex && hoveredIndex < lastInspection.boxes.length) {
    order.push(hoveredIndex);
  }
  if (selectedIndex !== null && selectedIndex < lastInspection.boxes.length) {
    order.push(selectedIndex);
  }

  const CASING = "rgba(8, 7, 12, 0.78)";
  for (const i of order) {
    const item = lastInspection.boxes[i]!;
    const isSelected = i === selectedIndex;
    const isHovered = i === hoveredIndex;
    if (item.sourceKind === "active" && !showRawToggle.checked && !isSelected && !isHovered) continue;
    if (item.sourceKind === "dropped" && !showDroppedToggle.checked && !isSelected && !isHovered) continue;

    const style = colorForBox(item);
    const [bx, by, bw, bh] = item.box;
    const x = content.x + bx * sx;
    const y = content.y + by * sy;
    const rw = bw * sx;
    const rh = bh * sy;
    const sigWidth = (isHovered ? 2.4 : 2.0) * uiScale;
    const dash = style.dash.map((v) => v * uiScale);

    ctx.save();
    ctx.lineJoin = "round";
    if (item.quad !== null) {
      const pts: Array<[number, number]> = [
        [content.x + item.quad[0]![0] * sx, content.y + item.quad[0]![1] * sy],
        [content.x + item.quad[1]![0] * sx, content.y + item.quad[1]![1] * sy],
        [content.x + item.quad[2]![0] * sx, content.y + item.quad[2]![1] * sy],
        [content.x + item.quad[3]![0] * sx, content.y + item.quad[3]![1] * sy],
      ];
      const traceQuad = (): void => {
        ctx.beginPath();
        ctx.moveTo(pts[0]![0], pts[0]![1]);
        ctx.lineTo(pts[1]![0], pts[1]![1]);
        ctx.lineTo(pts[2]![0], pts[2]![1]);
        ctx.lineTo(pts[3]![0], pts[3]![1]);
        ctx.closePath();
      };

      // 1. State tint + 2.2x dark casing under-stroke so overlays hold contrast on bright art.
      traceQuad();
      ctx.fillStyle = style.fill;
      ctx.fill();
      ctx.setLineDash([]);
      ctx.strokeStyle = CASING;
      ctx.lineWidth = sigWidth * 2.2;
      ctx.stroke();

      // 2. Semantic signal stroke (selection NEVER recolors the tracking state).
      traceQuad();
      ctx.strokeStyle = style.stroke;
      ctx.lineWidth = sigWidth;
      ctx.setLineDash(dash);
      ctx.stroke();

      // 3. 2.2x heavy card-top edge (corner 0 -> corner 1) for orientation legibility.
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(pts[0]![0], pts[0]![1]);
      ctx.lineTo(pts[1]![0], pts[1]![1]);
      ctx.strokeStyle = style.stroke;
      ctx.lineWidth = sigWidth * 2.2;
      ctx.lineCap = "round";
      ctx.stroke();

      // 4. Four corner nodes (filled with state hue, ringed in dark stage ink).
      const nodeR = Math.max(2.4, 3.2 * uiScale);
      for (const [qx, qy] of pts) {
        ctx.beginPath();
        ctx.arc(qx, qy, nodeR, 0, Math.PI * 2);
        ctx.fillStyle = style.stroke;
        ctx.fill();
        ctx.strokeStyle = "#0E0D14";
        ctx.lineWidth = Math.max(1, 1.4 * uiScale);
        ctx.stroke();
      }

      // 5. Outer white ring for selection (3px) or hover (1.5px) — state color remains untouched.
      if (isSelected || isHovered) {
        const cx = (pts[0]![0] + pts[1]![0] + pts[2]![0] + pts[3]![0]) / 4;
        const cy = (pts[0]![1] + pts[1]![1] + pts[2]![1] + pts[3]![1]) / 4;
        const pad = (isSelected ? 5 : 3.5) * uiScale;
        ctx.beginPath();
        for (let qi = 0; qi < 4; qi++) {
          const dx = pts[qi]![0] - cx;
          const dy = pts[qi]![1] - cy;
          const len = Math.hypot(dx, dy) || 1;
          const ox = pts[qi]![0] + (dx / len) * pad;
          const oy = pts[qi]![1] + (dy / len) * pad;
          if (qi === 0) ctx.moveTo(ox, oy);
          else ctx.lineTo(ox, oy);
        }
        ctx.closePath();
        ctx.strokeStyle = isSelected ? "#FFFFFF" : "rgba(247, 244, 250, 0.72)";
        ctx.lineWidth = (isSelected ? 3 : 1.5) * uiScale;
        ctx.stroke();
      }
    } else {
      ctx.fillStyle = style.fill;
      ctx.fillRect(x, y, rw, rh);
      ctx.setLineDash([]);
      ctx.strokeStyle = CASING;
      ctx.lineWidth = sigWidth * 2.2;
      ctx.strokeRect(x, y, rw, rh);

      ctx.strokeStyle = style.stroke;
      ctx.lineWidth = sigWidth;
      ctx.setLineDash(dash);
      ctx.strokeRect(x, y, rw, rh);

      // 2.2x top-edge bar.
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + rw, y);
      ctx.strokeStyle = style.stroke;
      ctx.lineWidth = sigWidth * 2.2;
      ctx.stroke();

      if (isSelected || isHovered) {
        const pad = (isSelected ? 4 : 3) * uiScale;
        ctx.strokeStyle = isSelected ? "#FFFFFF" : "rgba(247, 244, 250, 0.72)";
        ctx.lineWidth = (isSelected ? 3 : 1.5) * uiScale;
        ctx.strokeRect(x - pad, y - pad, rw + pad * 2, rh + pad * 2);
      }

      // Draw rotated outline cue when rotationDeg is available on AABB detectors.
      if (rotatedOutlinesToggle.checked && item.rotationDeg !== null && Math.abs(item.rotationDeg) >= 1) {
        ctx.save();
        ctx.translate(x + rw / 2, y + rh / 2);
        ctx.rotate((item.rotationDeg * Math.PI) / 180);
        ctx.strokeStyle = "#5CE1E6";
        ctx.lineWidth = 1.6 * uiScale;
        ctx.setLineDash([4 * uiScale, 3 * uiScale]);
        ctx.strokeRect(-rw * 0.44, -rh * 0.44, rw * 0.88, rh * 0.88);
        ctx.restore();
      }
    }

    const tag = labelForBox(item, density, { isSelected, isHovered });
    if (tag !== null) {
      ctx.setLineDash([]);
      const fontSize = Math.max(9, Math.round(11 * uiScale));
      ctx.font = `600 ${fontSize}px "Martian Mono", ui-monospace, SFMono-Regular, Menlo, monospace`;
      const padX = 5 * uiScale;
      const maxTagW = isSelected || isHovered ? Math.max(rw, 260 * uiScale) : Math.max(rw, 160 * uiScale);
      const textW = Math.min(ctx.measureText(tag).width + padX * 2, maxTagW);
      const tagH = Math.round(18 * uiScale);
      const tagX = Math.max(content.x, Math.min(x, content.x + content.width - textW));
      const tagY = y >= content.y + tagH + 3 * uiScale ? y - tagH - 3 * uiScale : y;
      ctx.fillStyle = "#0E0D14";
      ctx.fillRect(tagX, tagY, textW, tagH);
      ctx.strokeStyle = isSelected ? "#FFFFFF" : style.stroke;
      ctx.lineWidth = (isSelected ? 1.5 : 1) * uiScale;
      ctx.strokeRect(tagX, tagY, textW, tagH);
      ctx.fillStyle = "#F7F4FA";
      ctx.textBaseline = "middle";
      ctx.fillText(tag, tagX + padX, tagY + tagH / 2, textW - padX * 2);
    }
    ctx.restore();
  }
}

function renderHoverPreview(): void {
  if (!hoverPreviewToggle.checked || !lastInspection || hoveredIndex === null || dragState?.moved) {
    hoverPreviewEl.hidden = true;
    return;
  }
  const item = lastInspection.boxes[hoveredIndex];
  if (!item) {
    hoverPreviewEl.hidden = true;
    return;
  }

  const refId = item.cardId ?? item.topId;
  const refUrl = artUrlFor(refId);
  if (refUrl) {
    hoverPreviewImg.hidden = false;
    if (hoverPreviewImg.src !== refUrl) hoverPreviewImg.src = refUrl;
  } else {
    hoverPreviewImg.hidden = true;
    hoverPreviewImg.removeAttribute("src");
  }

  const heading = item.name ?? (item.topName ? `Nearest: ${item.topName}` : item.className);
  hoverPreviewTitle.textContent = `#${item.index} · ${heading}`;

  const badges: Array<{ text: string; tone: "ok" | "warn" | "err" | "accent" }> = [
    { text: item.reason, tone: toneForReason(item.reason) },
  ];
  if (refId) badges.push({ text: refId, tone: "accent" });
  if (boardGraphToggle.checked && item.trackState !== "OFF") {
    badges.push({
      text: item.trackState,
      tone: item.trackState === "VISIBLE" || item.trackState === "CONFIRMED" ? "ok" : "warn",
    });
  }
  hoverPreviewBadges.replaceChildren(
    ...badges.map((b) => {
      const span = document.createElement("span");
      span.className = "badge";
      span.dataset.tone = b.tone;
      span.textContent = b.text;
      return span;
    }),
  );

  const parts: string[] = [];
  if (item.similarity !== null) parts.push(`sim ${item.similarity.toFixed(3)}`);
  if (item.margin !== null) parts.push(`Δ ${item.margin.toFixed(3)}`);
  parts.push(`det ${item.detectorScore.toFixed(2)}`);
  if (item.look !== null) parts.push(`${item.look * 90}°`);
  if (item.stage) parts.push(item.stage.kind);
  hoverPreviewStats.textContent = parts.join(" · ");

  hoverPreviewEl.hidden = false;

  // Position cleanly beside the hovered box inside #stage (flipping left if near right edge).
  const stageRect = stageEl.getBoundingClientRect();
  const canvasRect = overlayCanvas.getBoundingClientRect();
  const fw = lastInspection.frame.width;
  const fh = lastInspection.frame.height;
  if (!(stageRect.width > 0 && stageRect.height > 0 && canvasRect.width > 0 && canvasRect.height > 0 && fw > 0 && fh > 0)) {
    return;
  }
  const content = containedMediaRect(canvasRect.width, canvasRect.height, fw, fh);
  const [bx, by, bw, bh] = item.box;
  const boxLeft = canvasRect.left - stageRect.left + content.x + (bx / fw) * content.width;
  const boxTop = canvasRect.top - stageRect.top + content.y + (by / fh) * content.height;
  const boxRight = boxLeft + (bw / fw) * content.width;
  const boxCenterY = boxTop + ((bh / fh) * content.height) / 2;

  const previewW = hoverPreviewEl.offsetWidth || 224;
  const previewH = hoverPreviewEl.offsetHeight || 340;
  const gap = 12;
  let left = boxRight + gap;
  if (left + previewW > stageRect.width - 8) {
    left = boxLeft - previewW - gap;
  }
  left = Math.max(8, Math.min(left, stageRect.width - previewW - 8));
  const top = Math.max(8, Math.min(boxCenterY - previewH / 2, stageRect.height - previewH - 8));
  hoverPreviewEl.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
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
    {
      text: item.trackState === "OCCLUDED_BY" && item.occludedBy ? `track: OCCLUDED_BY (${item.occludedBy})` : `track: ${item.trackState}`,
      tone: item.trackState === "CONFIRMED" || item.trackState === "VISIBLE" ? "ok" : "warn",
    },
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
    const recon = reconstructModelInputRgba(lastFrame, item.box, item.look ?? 0, contract, item.quad);
    drawRgbaToCanvas(cropRawCanvas, recon.raw.rgba, recon.raw.width, recon.raw.height);
    cropRawCaption.textContent = `Raw crop (${recon.raw.width}×${recon.raw.height})`;
    drawRgbaToCanvas(cropOnnxCanvas, recon.modelInput.rgba, recon.modelInput.width, recon.modelInput.height);
    const warpTag = item.quad ? " quad-warp" : "";
    cropOnnxCaption.textContent = `ONNX ${contract.id}${warpTag} (${recon.modelInput.width}×${recon.modelInput.height}, ${(item.look ?? 0) * 90}°)`;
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
  if (item.quad) {
    kvs.push(["Quad corners", item.quad.map(([qx, qy]) => `(${qx.toFixed(0)},${qy.toFixed(0)})`).join(" ")]);
  }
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
  loaded?.pipeline.reset();
  boardGraph.reset();
  selectedIndex = null;
  hoveredIndex = null;
  applyStageTransform({ zoom: 1, panX: 0, panY: 0 });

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
        void analyzeCurrentFrame("fresh");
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
        void analyzeCurrentFrame("fresh");
      },
      { once: true },
    );
    imageEl.src = mediaObjectUrl;
  }
}

function stopLiveLoop(): void {
  if (liveTimer !== null) {
    window.clearTimeout(liveTimer);
    liveTimer = null;
  }
}

function scheduleNextLiveTick(): void {
  stopLiveLoop();
  if (!(liveToggle.checked && mediaKind === "video" && !videoEl.paused)) return;
  liveTimer = window.setTimeout(() => {
    liveTimer = null;
    if (!(liveToggle.checked && mediaKind === "video" && !videoEl.paused)) return;
    void analyzeCurrentFrame("incremental").finally(() => {
      scheduleNextLiveTick();
    });
  }, 60);
}

function syncLiveLoop(): void {
  stopLiveLoop();
  if (liveToggle.checked && mediaKind === "video" && !videoEl.paused) {
    scheduleNextLiveTick();
  }
}

// --- Event wiring ------------------------------------------------------------

loadReleaseBtn.addEventListener("click", () => {
  const url = releaseUrlInput.value.trim();
  if (url) void openRelease(url);
});
releaseUrlInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.isComposing) {
    const url = releaseUrlInput.value.trim();
    if (url) void openRelease(url);
  }
});

loadSpatialBtn.addEventListener("click", () => void attachSpatial());
spatialUrlInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.isComposing) void attachSpatial();
});

async function tryAutoAttachLocalSpatial(files: readonly { path: string; file: Blob }[], folder: string): Promise<void> {
  if (!loaded || loaded.stageInputs.spatialShape === null) return;
  const settingsEntry = files.find((f) => f.path === `${folder}spatial.json`);
  if (!settingsEntry) return;
  try {
    const rawText = await settingsEntry.file.text();
    const parsed = JSON.parse(rawText) as { index?: { path?: unknown } };
    const indexPath = typeof parsed?.index?.path === "string" ? parsed.index.path.trim() : "";
    if (!indexPath || indexPath.includes("..") || indexPath.startsWith("/")) return;
    const binEntry = files.find((f) => f.path === `${folder}${indexPath}`);
    if (!binEntry) return;
    const spatialFiles: Record<string, Blob> = {
      "spatial.json": settingsEntry.file,
      [indexPath]: binEntry.file,
    };
    const { stage } = await loadSpatial(loaded, "spatial.json", { files: spatialFiles, lazy: false });
    loaded.pipeline.setSpatial(stage);
    loadedSpatialLabel = "spatial (local)";
    spatialUrlInput.value = `${folder}spatial.json`;
    setStatus(
      "ready",
      `Loaded ${loaded.release.game} + ${loadedSpatialLabel}`,
      `det=${loaded.backend.detector}, rec=${loaded.backend.recognizer}`,
    );
  } catch {
    // Non-fatal: keep cosine-only recognition when local spatial.json does not match.
  }
}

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
  await tryAutoAttachLocalSpatial(files, found.folder);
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

analyzeBtn.addEventListener("click", () => void analyzeCurrentFrame("fresh"));
reanalyzeBtn.addEventListener("click", () => void reanalyzeFrozenFrame());
liveToggle.addEventListener("change", syncLiveLoop);
reuseCropsToggle.addEventListener("change", () => {
  if (!reuseCropsToggle.checked) loaded?.pipeline.reset();
});

zoomInBtn.addEventListener("click", () => stepStageZoom(1.35));
zoomOutBtn.addEventListener("click", () => stepStageZoom(1 / 1.35));
zoomResetBtn.addEventListener("click", () => applyStageTransform({ zoom: 1, panX: 0, panY: 0 }));
dockSideBtn.addEventListener("click", toggleDockSideLayout);
labelDensitySelect.addEventListener("change", renderOverlay);
hoverPreviewToggle.addEventListener("change", renderHoverPreview);

// Roving-tabindex fallback for browsers without native `focusgroup` (Modern Web Guidance toolbar pattern).
if (!("focusGroup" in HTMLElement.prototype)) {
  const items = Array.from(viewToolbarEl.querySelectorAll<HTMLButtonElement>("button"));
  items.forEach((b, i) => {
    b.tabIndex = i === 0 ? 0 : -1;
  });
  viewToolbarEl.addEventListener("focusin", (e) => {
    const target = e.target as HTMLElement | null;
    if (target && items.includes(target as HTMLButtonElement)) {
      items.forEach((b) => {
        b.tabIndex = b === target ? 0 : -1;
      });
    }
  });
  viewToolbarEl.addEventListener("keydown", (e) => {
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    if (idx < 0) return;
    const rtl = getComputedStyle(viewToolbarEl).direction === "rtl";
    let next: number | null = null;
    if (e.key === "ArrowRight") next = (idx + (rtl ? -1 : 1) + items.length) % items.length;
    else if (e.key === "ArrowLeft") next = (idx + (rtl ? 1 : -1) + items.length) % items.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = items.length - 1;
    if (next !== null) {
      e.preventDefault();
      items[next]!.focus();
    }
  });
}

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

function boxHitAtClientPoint(clientX: number, clientY: number): number | null {
  if (!lastInspection) return null;
  const rect = overlayCanvas.getBoundingClientRect();
  const fw = lastInspection.frame.width;
  const fh = lastInspection.frame.height;
  if (!(rect.width > 0 && rect.height > 0 && fw > 0 && fh > 0)) return null;
  const content = containedMediaRect(rect.width, rect.height, fw, fh);
  if (!(content.width > 0 && content.height > 0)) return null;
  const fx = ((clientX - rect.left - content.x) / content.width) * fw;
  const fy = ((clientY - rect.top - content.y) / content.height) * fh;
  if (fx < 0 || fy < 0 || fx > fw || fy > fh) return null;
  return pickBoxAtPoint(lastInspection.boxes, fx, fy);
}

overlayCanvas.addEventListener("pointerdown", (e) => {
  if (e.button !== 0 || stageTransform.zoom <= MIN_STAGE_ZOOM) return;
  dragState = {
    pointerId: e.pointerId,
    startX: e.clientX,
    startY: e.clientY,
    origPanX: stageTransform.panX,
    origPanY: stageTransform.panY,
    moved: false,
  };
  overlayCanvas.setPointerCapture(e.pointerId);
});

overlayCanvas.addEventListener("pointermove", (e) => {
  if (dragState && dragState.pointerId === e.pointerId) {
    const dx = e.clientX - dragState.startX;
    const dy = e.clientY - dragState.startY;
    if (!dragState.moved && Math.hypot(dx, dy) >= 5) {
      dragState.moved = true;
      stageEl.dataset.dragging = "true";
    }
    if (dragState.moved) {
      applyStageTransform({
        zoom: stageTransform.zoom,
        panX: dragState.origPanX + dx,
        panY: dragState.origPanY + dy,
      });
    }
    return;
  }
  const hit = boxHitAtClientPoint(e.clientX, e.clientY);
  if (hit !== hoveredIndex) {
    hoveredIndex = hit;
    renderOverlay();
    renderHoverPreview();
  }
});

overlayCanvas.addEventListener("pointerup", (e) => {
  if (dragState && dragState.pointerId === e.pointerId) {
    const wasDrag = dragState.moved;
    dragState = null;
    delete stageEl.dataset.dragging;
    if (overlayCanvas.hasPointerCapture(e.pointerId)) overlayCanvas.releasePointerCapture(e.pointerId);
    if (wasDrag) {
      renderHoverPreview();
      return;
    }
  }
  if (e.button !== 0) return;
  const hit = boxHitAtClientPoint(e.clientX, e.clientY);
  if (hit !== null) selectBox(hit);
});

overlayCanvas.addEventListener("pointercancel", (e) => {
  if (dragState && dragState.pointerId === e.pointerId) {
    dragState = null;
    delete stageEl.dataset.dragging;
    renderHoverPreview();
  }
});

overlayCanvas.addEventListener("pointerleave", () => {
  if (hoveredIndex !== null) {
    hoveredIndex = null;
    renderOverlay();
    renderHoverPreview();
  }
});

overlayCanvas.addEventListener("dblclick", (e) => {
  const rect = stageEl.getBoundingClientRect();
  if (!(rect.width > 0 && rect.height > 0)) return;
  if (stageTransform.zoom > 1.05) {
    applyStageTransform({ zoom: 1, panX: 0, panY: 0 });
  } else {
    applyStageTransform(zoomAroundPoint(stageTransform, 2.25, e.clientX - rect.left, e.clientY - rect.top, rect.width, rect.height));
  }
});

stageEl.addEventListener(
  "wheel",
  (e) => {
    if (mediaKind === null) return;
    if (!(e.ctrlKey || e.metaKey || stageTransform.zoom > 1)) return;
    e.preventDefault();
    const rect = stageEl.getBoundingClientRect();
    const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
    const target = Math.max(MIN_STAGE_ZOOM, Math.min(MAX_STAGE_ZOOM, stageTransform.zoom * factor));
    applyStageTransform(zoomAroundPoint(stageTransform, target, e.clientX - rect.left, e.clientY - rect.top, rect.width, rect.height));
  },
  { passive: false },
);

window.addEventListener("keydown", (e) => {
  const tag = (e.target as HTMLElement | null)?.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (e.target as HTMLElement | null)?.isContentEditable) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === "+" || e.key === "=") {
    e.preventDefault();
    stepStageZoom(1.35);
  } else if (e.key === "-") {
    e.preventDefault();
    stepStageZoom(1 / 1.35);
  } else if (e.key === "0") {
    e.preventDefault();
    applyStageTransform({ zoom: 1, panX: 0, panY: 0 });
  } else if (e.key === "d" || e.key === "D") {
    e.preventDefault();
    toggleDockSideLayout();
  } else if (e.key === "[" && mediaKind === "video") {
    e.preventDefault();
    stepBackBtn.click();
  } else if (e.key === "]" && mediaKind === "video") {
    e.preventDefault();
    stepFwdBtn.click();
  } else if (e.key === " " && mediaKind === "video" && tag !== "BUTTON") {
    e.preventDefault();
    playBtn.click();
  }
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

window.addEventListener("resize", () => applyStageTransform(stageTransform));

interface HostedInspectPreset {
  label: string;
  releaseUrl: string;
  imagesBase?: string;
  sampleFile?: string;
  sampleName?: string;
}

function readHostedPresets(): HostedInspectPreset[] {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="tabletopcv-inspect-presets"]');
  if (!meta) return [];
  try {
    const parsed: unknown = JSON.parse(meta.content);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is HostedInspectPreset =>
        item !== null &&
        typeof item === "object" &&
        typeof (item as HostedInspectPreset).label === "string" &&
        typeof (item as HostedInspectPreset).releaseUrl === "string",
    );
  } catch {
    return [];
  }
}

async function applyHostedPreset(preset: HostedInspectPreset): Promise<void> {
  revokeLocalArt(true);
  servedImagesBase = preset.imagesBase ?? null;
  releaseUrlInput.value = preset.releaseUrl;
  await openRelease(preset.releaseUrl);
  if (preset.sampleFile && loaded) {
    try {
      const resp = await fetch(preset.sampleFile);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      openMediaBlob(await resp.blob(), preset.sampleName ?? "example.png");
    } catch (error) {
      setError(`Could not open ${preset.sampleName ?? preset.sampleFile}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

function mountHostedPresets(presets: readonly HostedInspectPreset[]): void {
  if (presets.length === 0) return;
  const toolbar = document.querySelector(".inspector-toolbar");
  if (!toolbar) return;
  const row = document.createElement("div");
  row.className = "toolbar-row";
  const label = document.createElement("span");
  label.className = "quiet";
  label.textContent = "Quick load:";
  row.append(label);
  for (const preset of presets) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "button small";
    btn.textContent = preset.label;
    btn.addEventListener("click", () => void applyHostedPreset(preset));
    row.append(btn);
  }
  const hint = document.createElement("span");
  hint.className = "quiet";
  hint.textContent = "Or choose your own local release folder above — nothing is uploaded.";
  row.append(hint);
  toolbar.prepend(row);
}

// --- Startup: auto-detect demo-server.mjs config or hosted presets -----------
async function init(): Promise<void> {
  const presets = readHostedPresets();
  if (presets.length > 0) {
    mountHostedPresets(presets);
    // Load the first bundled preset (Toy practice board) so the inspector opens ready to explore.
    await applyHostedPreset(presets[0]!);
    return;
  }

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
