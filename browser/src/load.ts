// SPDX-License-Identifier: Apache-2.0
// Load a release and analyze frames with it, in the thread that calls: a page, a worker, or
// Node. A session (session.ts) does the same inside a worker and adds the scheduling.

import { analysisSize, type AnalysisWidth } from "./capture.js";
import type { Frame } from "./detector/detector.js";
import { Detector } from "./detector/detector.js";
import { Embedder } from "./embedder.js";
import { type FrameEvidenceV1, toFrameEvidence } from "./frame-evidence.js";
import { configureOrt, ortWebVersion, type SessionSetup, takeSessionFailures } from "./ort.js";
import type { Cv } from "./geometric/features.js";
import { type GeometricStage, openGeometricStage, type StageIndex, type StageVoter, voteIdentities } from "./geometric/stage.js";
import { isSpatialIndex, parseSpatialIndex, spatialBankMismatch, type SpatialCardStore, spatialShapeMismatch } from "./spatial/index.js";
import { LazyRangeSpatialIndex } from "./spatial/range-index.js";
import { DEFAULT_SPATIAL_CONFIG, parseSpatialConfig, spatialConfigProblems, type SpatialConfig, SpatialStage } from "./spatial/stage.js";
import { readResponseBytes } from "./response-bytes.js";
import type { AnalyzeOptions, FrameAnalysis, Pipeline } from "./pipeline.js";
import { RELEASE_FILES_BASE, releaseFileKey } from "./messages.js";
import type { ExecutionProvider } from "./providers.js";
import {
  buildReleasePipeline,
  type CatalogCard,
  defaultReleaseDeps,
  loadReleaseData,
  type ReleaseDeps,
  type ReleaseModelFactories,
  type VisionRelease,
} from "./release.js";

/** A release could not be loaded. `reason` says why; nothing was loaded. */
export class ReleaseError extends Error {
  constructor(readonly reason: string) {
    super(`the release could not be loaded: ${reason}`);
    this.name = "ReleaseError";
  }
}

export interface LoadOptions {
  /** URL of the folder that holds ONNX Runtime's `.wasm` files, or an explicit `{ mjs, wasm }`
   *  URL map (letting hosts with per-file size caps serve the `.mjs` glue same-origin and load
   *  the `.wasm` binary from object storage / R2). Leave out under Node. */
  wasmPaths?: string | { mjs?: string; wasm?: string };
  /** The execution providers to try, in order, in place of the release's own list. */
  providers?: readonly ExecutionProvider[];
  /** How bytes are fetched and hashed, in place of `fetch` and the Web Crypto API. */
  deps?: Partial<ReleaseDeps>;
  /** The release's files, by path relative to the release document's folder, in place of a
   *  server: `releaseUrl` is then the document's path among them (`release.json`), and nothing is
   *  fetched (`filesFetch`). Each file is checked against the size and SHA-256 the document pins,
   *  as a fetched one is. */
  files?: Record<string, Blob>;
  /** Told where the load is: downloading the files the release pins (`bytes`, their sum, once the
   *  release document is read), then preparing the models (starting the ONNX Runtime sessions).
   *  Advisory: what it throws is ignored, and the load goes on. A load that fails before the
   *  models are prepared says no "preparing". */
  onProgress?: (progress: LoadProgress) => void;
}

/** Where a load is, for a caller that shows it: downloading the release's files, whose sizes
 *  add up to `bytes` (null until the release document is read), or preparing the models. */
export type LoadProgress = { phase: "downloading"; bytes: number | null } | { phase: "preparing" };

/** How long one model took to become ready, in whole ms. */
export interface ModelLoadTimings {
  /** Creating its session on the execution provider that worked. ONNX Runtime starts a backend
   *  (and WebGPU its device) on the first session created on it: the recognizer is prepared
   *  first, so that time is in its `createMs`, or in its `failedProvidersMs` when a provider
   *  tried before failed. */
  createMs: number;
  /** Its first run, a warm-up on a blank input: it pays one-off allocation and, on WebGPU,
   *  shader compilation, so it can take many times longer than the runs after it. */
  firstRunMs: number;
  /** Providers tried before the one that worked, which failed: their sessions, runs and
   *  release. When ONNX Runtime's backend started on one of them, that time is here. */
  failedProvidersMs: number;
  /** All of it: the failed providers, then the create and first run. Each part is rounded on
   *  its own, so they add up to it to within 1 ms. */
  totalMs: number;
}

/** Where a load's time went, in whole ms, for a product that wants to see why the first card
 *  is slow on some machine. Measured, never used to decide anything. */
export interface LoadTimings {
  /** The thread's clock when the load began. In a worker it counts from the worker's start, so
   *  it holds loading the worker's script and ONNX Runtime's module. */
  startedAtMs: number;
  /** Fetching and reading the release document, then fetching every file it pins and checking
   *  their sizes and SHA-256. With `options.files` nothing is fetched (a remote release's files were downloaded
   *  before, and timed by whoever chose it): only the checks. */
  filesMs: number;
  /** Reading the files once checked: decoding the bank, parsing the catalog and the identity
   *  groups, and checking that they belong together. Plain script: its CPU cost shows here. */
  readMs: number;
  recognizer: ModelLoadTimings;
  detector: ModelLoadTimings;
  /** The whole load, from `startedAtMs`. A little more than its parts: it also holds the short
   *  steps between them, such as building the pipeline once both models are ready. */
  totalMs: number;
}

/** A release that loaded whole: its document, its catalog and a pipeline ready for frames. */
export interface LoadedRelease {
  release: VisionRelease;
  pipeline: Pipeline;
  /** The execution provider each model runs on. */
  backend: { detector: ExecutionProvider; recognizer: ExecutionProvider };
  /** The catalog's cards, and card id to name. */
  cards: CatalogCard[];
  names: Map<string, string>;
  /** What a geometric or spatial stage must serve: the bank's SHA-256 and card ids, card id to
   *  identity key for the vote, and the recognizer's `[C, H, W]` spatial output shape (if any). */
  stageInputs: {
    bankSha256: string;
    bankIds: string[];
    identities: Map<string, string>;
    spatialShape?: readonly [number, number, number] | null;
  };
  /** Where the load's time went. Set by `loadRelease`; optional so that a stand-in made
   *  elsewhere need not state it. */
  timings?: LoadTimings;
  /** Free the models. */
  dispose(): Promise<void>;
}

/**
 * A `fetchFn` that answers from a release's files and never from a network: an address under
 * `RELEASE_FILES_BASE` gets the bytes of the file at that path relative to the release document's
 * folder, and any other address, or a path that is not among the files, is refused with the path
 * in words. What it answers is then checked like anything fetched.
 */
export function filesFetch(files: Record<string, Blob>): ReleaseDeps["fetchFn"] {
  return async (url: string) => {
    if (!url.startsWith(RELEASE_FILES_BASE)) throw new Error(`${url} is not one of the release's files`);
    const path = releaseFileKey(url.slice(RELEASE_FILES_BASE.length));
    const file = Object.hasOwn(files, path) ? files[path] : undefined;
    if (file === undefined) throw new Error(`no file ${path} among the release's files`);
    return { ok: true, status: 200, arrayBuffer: () => file.arrayBuffer() };
  };
}

/** Whole milliseconds, for a report. */
const ms = (value: number): number => Math.round(value);

/** The model factories of one load, which note how long each model took to become ready. */
function timedFactories(noted: { recognizer?: ModelLoadTimings; detector?: ModelLoadTimings }): ReleaseModelFactories {
  const timed = (setup: SessionSetup, started: number): ModelLoadTimings => {
    const total = performance.now() - started;
    return {
      createMs: ms(setup.createMs),
      firstRunMs: ms(setup.firstRunMs),
      failedProvidersMs: ms(Math.max(0, total - setup.createMs - setup.firstRunMs)),
      totalMs: ms(total),
    };
  };
  return {
    embedder: async (bytes, settings, providers) => {
      const started = performance.now();
      const model = await Embedder.create(bytes, settings, providers);
      if (model) noted.recognizer = timed(model.setup, started);
      return model;
    },
    detector: async (bytes, settings, providers) => {
      const started = performance.now();
      const model = await Detector.create(bytes, settings, providers);
      if (model) noted.detector = timed(model.setup, started);
      return model;
    },
  };
}

/**
 * Load the release whose document is at `releaseUrl`: fetch it and every file it pins, check
 * each against its size and SHA-256 and against the others, and start both models. The
 * document's paths are relative to it. With `options.files` the same is read from those files
 * instead, and nothing is fetched. All-or-nothing: any failure rejects with a `ReleaseError` and
 * nothing stays loaded.
 */
export async function loadRelease(releaseUrl: string | URL, options: LoadOptions = {}): Promise<LoadedRelease> {
  const base = options.files ? RELEASE_FILES_BASE : typeof location !== "undefined" ? location.href : undefined;
  const url = new URL(releaseUrl, base).href;
  const progress = (said: LoadProgress): void => {
    try {
      options.onProgress?.(said);
    } catch {
      // Advisory: a caller's display cannot stop the load.
    }
  };
  const started = performance.now();
  progress({ phase: "downloading", bytes: null });
  const deps: ReleaseDeps = { ...defaultReleaseDeps, ...options.deps, ...(options.files ? { fetchFn: filesFetch(options.files) } : {}) };
  let fetchedAt: number | null = null;
  const loaded = await loadReleaseData(url, deps, {
    ortWeb: ortWebVersion(),
    onFetched: () => {
      fetchedAt = performance.now();
    },
    ...(options.onProgress ? { onDocument: (bytes: number) => progress({ phase: "downloading", bytes }) } : {}),
  });
  if (!loaded.ok) throw new ReleaseError(loaded.reason);
  const readAt = performance.now();
  // Set once the files were fetched and checked, which a load that got here did.
  const filesMs = (fetchedAt ?? readAt) - started;
  const readMs = readAt - (fetchedAt ?? readAt);
  progress({ phase: "preparing" });
  const { data } = loaded;
  configureOrt({ wasmThreads: data.release.runtime.wasmThreads, ...(options.wasmPaths !== undefined ? { wasmPaths: options.wasmPaths } : {}) });
  takeSessionFailures();
  const noted: { recognizer?: ModelLoadTimings; detector?: ModelLoadTimings } = {};
  const built = await buildReleasePipeline(data, timedFactories(noted), options.providers ?? data.release.runtime.executionProviders);
  if ("error" in built) {
    const causes = takeSessionFailures();
    throw new ReleaseError(causes.length > 0 ? `${built.error} (${causes.join("; ")})` : built.error);
  }
  return {
    release: data.release,
    pipeline: built.pipeline,
    backend: { detector: built.detector.ep, recognizer: built.embedder.ep },
    cards: data.cards,
    names: data.names,
    stageInputs: {
      bankSha256: data.release.bank.sha256,
      bankIds: [...new Set(data.bank.ids)],
      identities: voteIdentities(data.cards, data.release.identity.level, data.identityGroups),
      spatialShape: built.embedder instanceof Embedder ? built.embedder.spatialShape : null,
    },
    ...(noted.recognizer && noted.detector
      ? { timings: { startedAtMs: ms(started), filesMs: ms(filesMs), readMs: ms(readMs), recognizer: noted.recognizer, detector: noted.detector, totalMs: ms(performance.now() - started) } }
      : {}),
    dispose: async () => {
      await built.embedder.release?.();
      await built.detector.release?.();
    },
  };
}

/**
 * Analyze one frame with a loaded release. `frame` is RGBA pixels already at analysis size
 * (an `ImageData` fits; `analysisSize` in capture.ts gives the size for a picture). Frames of
 * one video are expected in order, one call at a time; pass `videoTimeSec` so that a seek
 * resets what is carried between frames.
 */
export function analyzeFrame(loaded: LoadedRelease, frame: Frame, videoTimeSec?: number, options?: AnalyzeOptions): Promise<FrameAnalysis> {
  return loaded.pipeline.analyze(frame, videoTimeSec, options);
}

/** Input accepted by `recognizeImage`: raw RGBA `Frame`/`ImageData` (Node, Worker, Browser)
 *  or any browser drawable image/video/canvas/bitmap source. */
export type RecognizeImageSource =
  | Frame
  | HTMLImageElement
  | HTMLVideoElement
  | ImageBitmap
  | HTMLCanvasElement
  | OffscreenCanvas;

/** Stateless single-image options for `recognizeImage` (temporal tracking is always disabled). */
export type RecognizeImageOptions = Omit<AnalyzeOptions, "tracks" | "reuseCropDiff" | "discontinuityForwardSec">;

function isRawFrame(source: RecognizeImageSource): source is Frame {
  return (
    typeof source === "object" &&
    source !== null &&
    "data" in source &&
    "width" in source &&
    "height" in source &&
    (source.data instanceof Uint8ClampedArray || source.data instanceof Uint8Array)
  );
}

function drawableSize(source: Exclude<RecognizeImageSource, Frame>): { width: number; height: number } {
  if (typeof HTMLVideoElement !== "undefined" && source instanceof HTMLVideoElement) {
    return { width: source.videoWidth, height: source.videoHeight };
  }
  if (typeof HTMLImageElement !== "undefined" && source instanceof HTMLImageElement) {
    return { width: source.naturalWidth, height: source.naturalHeight };
  }
  return { width: source.width, height: source.height };
}

function sourceToFrame(source: RecognizeImageSource, analysisWidth?: AnalysisWidth): Frame {
  if (isRawFrame(source)) {
    if (!(source.width > 0 && source.height > 0)) {
      throw new RangeError(`recognizeImage source frame must have positive dimensions (got ${source.width}x${source.height})`);
    }
    if (source.data.length !== source.width * source.height * 4) {
      throw new RangeError(`recognizeImage source frame RGBA buffer length ${source.data.length} != ${source.width * source.height * 4}`);
    }
    return source;
  }
  const native = drawableSize(source);
  if (!(native.width > 0 && native.height > 0)) {
    throw new RangeError(`recognizeImage source has zero dimensions (${native.width}x${native.height})`);
  }
  const target = analysisSize(native.width, native.height, analysisWidth);
  if (typeof OffscreenCanvas !== "undefined") {
    const canvas = new OffscreenCanvas(target.width, target.height);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("recognizeImage could not acquire a 2D OffscreenCanvas context");
    ctx.drawImage(source, 0, 0, target.width, target.height);
    const img = ctx.getImageData(0, 0, target.width, target.height);
    return { data: img.data, width: img.width, height: img.height };
  }
  if (typeof document !== "undefined") {
    const canvas = document.createElement("canvas");
    canvas.width = target.width;
    canvas.height = target.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("recognizeImage could not acquire a 2D canvas context");
    ctx.drawImage(source, 0, 0, target.width, target.height);
    const img = ctx.getImageData(0, 0, target.width, target.height);
    return { data: img.data, width: img.width, height: img.height };
  }
  throw new Error("recognizeImage needs a raw RGBA Frame in environments without Canvas");
}

/**
 * Stateless single-image recognition returning canonical `FrameEvidenceV1` (with `releaseId` /
 * `recognizerId` metadata and zero temporal tracking states). Accepts a raw RGBA `Frame` or any
 * browser image/video/canvas/bitmap source and scales drawable inputs to `analysisWidth`.
 */
export async function recognizeImage(
  loaded: Pick<LoadedRelease, "release" | "pipeline">,
  source: RecognizeImageSource,
  options?: RecognizeImageOptions,
): Promise<FrameEvidenceV1> {
  const frame = sourceToFrame(source, loaded.release.runtime.analysisWidth);
  const analysis = await loaded.pipeline.analyze(frame, 0, {
    ...options,
    tracks: false,
    reuseCropDiff: false,
  });
  return toFrameEvidence(analysis, 0, null, {
    releaseId: loaded.release.id,
    recognizerId: loaded.release.recognizer.version,
  });
}

/** The loaders of a geometric stage's three parts. */
export interface GeometricLoaders {
  loadIndex(manifestUrl: string, opts: { bankSha256: string; bankIds: string[] }): Promise<StageIndex>;
  loadCv(): Promise<Cv>;
  makeVoter(desc: Uint8Array): Promise<StageVoter>;
  fetchText?: (url: string) => Promise<string>;
}

/**
 * Open the geometric stage whose settings document is at `settingsUrl` for a loaded release:
 * its packed index must serve the release's bank. It is not set on the pipeline: the caller
 * does that between frames (`Pipeline.setGeometric`). Rejects with the reason it cannot run.
 * `note` warns when the index was taken by another OpenCV version than the one loaded.
 */
export async function loadGeometric(
  loaded: Pick<LoadedRelease, "stageInputs">,
  settingsUrl: string | URL,
  loaders: GeometricLoaders,
): Promise<{ stage: GeometricStage; bytes: number; note: string | null }> {
  const base = typeof location !== "undefined" ? location.href : undefined;
  const url = new URL(settingsUrl, base).href;
  const fetchText =
    loaders.fetchText ??
    (async (u: string) => {
      const response = await fetch(u);
      if (!response.ok) throw new Error(`${u}: HTTP ${response.status}`);
      return response.text();
    });
  return openGeometricStage(url, { ...loaders, fetchText, ...loaded.stageInputs });
}

export interface SpatialLoadOptions {
  /** Use HTTP 206 Range slicing for `spatial.bin` (default: true for HTTP(S) URLs, false when `files` is used). */
  lazy?: boolean;
  /** Expected SHA-256 of the `spatial.bin` file (verified on eager fetches and 200 OK Range fallbacks). */
  indexSha256?: string;
  /** Expected SHA-256 of the `spatial.json` settings document (when `spatialUrl` points to JSON). */
  settingsSha256?: string;
  /** Local files map (matching `LoadOptions.files`) for offline / bundled spatial loading. */
  files?: Record<string, Blob>;
  fetchFn?: typeof fetch;
  sha256Hex?: (bytes: ArrayBuffer) => Promise<string>;
}

async function defaultLoadSha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Open a zero-OpenCV `SpatialStage` from either a `spatial.json` settings document or a direct
 * `spatial.bin` URL for a loaded release. Verifies bank binding (`bankSha256` and card IDs) and
 * recognizer spatial output shape `[C, H, W]`, failing closed on any mismatch.
 */
export async function loadSpatial(
  loaded: Pick<LoadedRelease, "stageInputs">,
  spatialUrl: string | URL,
  options: SpatialLoadOptions = {},
): Promise<{ stage: SpatialStage; bytes: number; mode: "range" | "eager" }> {
  const shape = loaded.stageInputs.spatialShape;
  if (shape === null) {
    throw new Error("recognizer model does not expose a spatial output tensor");
  }
  const base = options.files ? RELEASE_FILES_BASE : typeof location !== "undefined" ? location.href : undefined;
  const url = new URL(spatialUrl, base).href;
  const sha256Hex = options.sha256Hex ?? defaultLoadSha256Hex;
  const fetchFn: typeof fetch =
    options.fetchFn ??
    (options.files
      ? (async (input: RequestInfo | URL) => {
          const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const res = await filesFetch(options.files!)(href);
          const buf = await res.arrayBuffer();
          return new Response(buf, { status: 200 });
        }) as typeof fetch
      : (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));

  let config: SpatialConfig = DEFAULT_SPATIAL_CONFIG;
  let indexUrl = url;
  let expectedIndexSha256 = options.indexSha256;
  const looksBinary = /\.bin(?:[?#]|$)/i.test(url);
  if (looksBinary && options.settingsSha256 !== undefined) {
    throw new Error("spatial settings SHA-256 requires a settings document, not a binary index");
  }

  if (!looksBinary) {
    const res = await fetchFn(url, { credentials: "omit", referrerPolicy: "no-referrer" });
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    const buf = await readResponseBytes(res);
    const bytes = new Uint8Array(buf);
    if (isSpatialIndex(bytes)) {
      if (options.settingsSha256 !== undefined) {
        throw new Error("spatial settings SHA-256 mismatch: expected JSON settings document, got binary index");
      }
      if (expectedIndexSha256 !== undefined) {
        const actual = await sha256Hex(buf);
        if (actual !== expectedIndexSha256) throw new Error("spatial index SHA-256 mismatch");
      }
      const parsed = parseSpatialIndex(bytes);
      const mismatch = spatialBankMismatch(parsed, loaded.stageInputs.bankSha256, loaded.stageInputs.bankIds);
      if (mismatch) throw new Error(mismatch);
      if (shape) {
        const shapeProblem = spatialShapeMismatch(parsed, shape);
        if (shapeProblem) throw new Error(shapeProblem);
      }
      return { stage: new SpatialStage(parsed, config), bytes: bytes.byteLength, mode: "eager" };
    }
    if (options.settingsSha256 !== undefined) {
      const actual = await sha256Hex(buf);
      if (actual !== options.settingsSha256) throw new Error("spatial settings SHA-256 mismatch");
    }
    const raw: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    config = parseSpatialConfig(raw);
    const problems = spatialConfigProblems(raw);
    if (problems.length > 0) console.warn(`spatial settings not used as written: ${problems.join("; ")} (${url})`);
    const indexBlock = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>).index : null;
    if (typeof indexBlock !== "object" || indexBlock === null || Array.isArray(indexBlock) || typeof (indexBlock as Record<string, unknown>).path !== "string") {
      throw new Error("spatial settings document has no index.path");
    }
    indexUrl = new URL((indexBlock as Record<string, unknown>).path as string, url).href;
    if (expectedIndexSha256 === undefined && typeof (indexBlock as Record<string, unknown>).sha256 === "string") {
      expectedIndexSha256 = (indexBlock as Record<string, unknown>).sha256 as string;
    }
  }

  const useLazy = options.lazy ?? !options.files;
  let store: SpatialCardStore;
  let mode: "range" | "eager";
  let bytes: number;
  if (useLazy) {
    const lazy = await LazyRangeSpatialIndex.open(indexUrl, {
      fetchFn,
      sha256Hex,
      ...(expectedIndexSha256 !== undefined ? { expectedSha256: expectedIndexSha256 } : {}),
      bankSha256: loaded.stageInputs.bankSha256,
      bankIds: loaded.stageInputs.bankIds,
    });
    store = lazy;
    mode = lazy.mode;
    bytes = lazy.fetchedBytes;
  } else {
    const res = await fetchFn(indexUrl, { credentials: "omit", referrerPolicy: "no-referrer" });
    if (!res.ok) throw new Error(`${indexUrl}: HTTP ${res.status}`);
    const buf = await readResponseBytes(res);
    if (expectedIndexSha256 !== undefined) {
      const actual = await sha256Hex(buf);
      if (actual !== expectedIndexSha256) throw new Error("spatial index SHA-256 mismatch");
    }
    const parsed = parseSpatialIndex(new Uint8Array(buf));
    const mismatch = spatialBankMismatch(parsed, loaded.stageInputs.bankSha256, loaded.stageInputs.bankIds);
    if (mismatch) throw new Error(mismatch);
    store = {
      ...parsed,
      cardPayload(position: number): Uint8Array | null {
        if (!Number.isInteger(position) || position < 0 || position >= parsed.cardIds.length) return null;
        const start = position * parsed.stride;
        return parsed.payload.subarray(start, start + parsed.stride);
      },
    };
    mode = "eager";
    bytes = buf.byteLength;
  }

  if (shape) {
    const shapeProblem = spatialShapeMismatch(store, shape);
    if (shapeProblem) throw new Error(shapeProblem);
  }
  return { stage: new SpatialStage(store, config), bytes, mode };
}
