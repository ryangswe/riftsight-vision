// SPDX-License-Identifier: Apache-2.0
// What the analysis worker does with each request, apart from the worker's globals so that it
// can be tested: worker.ts gives it the real loaders and `postMessage`.
//
// The worker loads one release when told to, then answers each frame it is sent with what the
// pipeline found. The geometric stage loads after the release (with the `load` request, or later
// on its own `load-stage` request), while frames are already analyzed without it, and joins
// between two frames. It stays off where WebGPU is missing and when any part fails to load; it
// is turned off for the rest of the session when it fails
// during a frame (that frame is answered without it), when its GPU device is lost, and when the
// watchdog trips. The tilted retry comes with the release when its document turns it on, and is
// turned off for the session in the same two ways: a failure during a frame, or its own watchdog
// (the release's `budgetMs` of a frame, on two frames in a row).

import { type GeometricStage, GeometricWatchdog } from "./geometric/stage.js";
import type { LoadedRelease, LoadOptions } from "./load.js";
import { ReleaseError } from "./load.js";
import {
  ANALYSIS_FAILED,
  BUSY_ERROR,
  type FrameEnvelope,
  type FrameResult,
  type GeometricStatus,
  type ReleaseStatus,
  type SpatialStatus,
  type WorkerReply,
  type WorkerRequest,
} from "./messages.js";
import type { FrameAnalysis } from "./pipeline.js";
import type { SpatialStage } from "./spatial/stage.js";

/** The pixels of a frame, as the pipeline takes them. */
export interface FramePixels {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

/** A WebGPU device, as far as the worker uses it: to learn of its loss. */
export interface VoteDevice {
  readonly lost: Promise<{ reason: string; message: string }>;
}

export interface WorkerHostDeps<D extends VoteDevice = GPUDevice> {
  post(reply: WorkerReply): void;
  loadRelease(url: string, options: LoadOptions): Promise<LoadedRelease>;
  /** The folder of ONNX Runtime's `.wasm` files (or explicit `{ mjs, wasm }` URL map) when the request does not say. */
  wasmPaths: string | { mjs?: string; wasm?: string };
  /** A WebGPU device for the vote, or null when this browser has none. */
  voteDevice(): Promise<D | null>;
  /** Open the stage on `device`. The stage owns the device: disposing of it frees both. */
  openStage(
    loaded: LoadedRelease,
    settingsUrl: string,
    device: D,
    manifestSha256: string | undefined,
  ): Promise<{ stage: GeometricStage; bytes: number; note: string | null }>;
  /** Open the zero-OpenCV spatial stage (`spatial.bin` or `spatial.json`). Optional for tests that
   *  never ask for a spatial stage. Requires no WebGPU device and no OpenCV.js. */
  openSpatial?(
    loaded: LoadedRelease,
    spatialUrl: string,
    opts: { settingsSha256?: string; indexSha256?: string; lazy?: boolean; files?: Record<string, Blob> },
  ): Promise<{ stage: SpatialStage; bytes: number; mode: "range" | "eager" }>;
  /** Free a device the stage never took (its load failed). */
  releaseDevice(device: D): void;
  /** The frame's pixels, or null when they cannot be read. */
  readBitmap(bitmap: ImageBitmap): FramePixels | null;
  now?: () => number;
  watchdog?: GeometricWatchdog;
  /** Watchdog for the spatial stage (default: 200 ms on 2 consecutive frames). */
  spatialWatchdog?: GeometricWatchdog;
  /** The tilted retry's watchdog; by default one over the release's `budgetMs`. */
  tiltedWatchdog?: GeometricWatchdog;
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The request handler of one worker. */
export function createWorkerHost<D extends VoteDevice>(deps: WorkerHostDeps<D>): { handle(request: WorkerRequest): Promise<void> } {
  const now = deps.now ?? (() => performance.now());
  const watchdog = deps.watchdog ?? new GeometricWatchdog();
  const spatialWatchdog = deps.spatialWatchdog ?? new GeometricWatchdog();
  let loaded: LoadedRelease | null = null;
  let loadedFiles: Record<string, Blob> | undefined;
  let loadStarted = false;
  /** True while a frame is being analyzed. A session keeps one frame in flight, but after giving
   *  up on a slow one it may send the next; that frame is answered at once with an error, so
   *  that two analyses never interleave in the pipeline's state. */
  let busy = false;
  /** The request number of the newest frame that was analyzed (not reused): what `reuseOf` may name. */
  let lastAnalyzedRequestId: number | null = null;
  /** A geometric stage that has loaded and waits for the end of the frame in flight. */
  let pendingStage: GeometricStage | null = null;
  /** Once off for the session, the stage never comes back. */
  let geometricOff = false;
  /** A stage was asked for (by `load` or `load-stage`): it is loaded at most once. */
  let stageAsked = false;
  /** Whether the watchdog may turn the stage off (the load request's `geometricWatchdog`). */
  let watchdogOn = true;
  /** Zero-OpenCV spatial stage pending / off / asked / watchdog flags. */
  let pendingSpatial: SpatialStage | null = null;
  let spatialOff = false;
  let spatialAsked = false;
  let spatialWatchdogOn = true;
  /** The tilted retry's watchdog, once a release that turns it on has loaded; whether it may
   *  turn the retry off; and whether the retry is off for the session. */
  let tiltedWatchdog: GeometricWatchdog | null = null;
  let tiltedWatchdogOn = true;
  let tiltedOff = false;

  function turnTiltedOff(reason: string): void {
    if (tiltedOff) return;
    tiltedOff = true;
    loaded?.pipeline.setTiltedRetry(null);
    deps.post({ kind: "tilted-status", state: "off", reason });
  }

  function geometricStatus(state: GeometricStatus["state"], reason: string | null = null, bytes: number | null = null, note: string | null = null): void {
    deps.post({ kind: "geometric-status", state, reason, bytes, ...(note !== null ? { note } : {}) });
  }

  function spatialStatus(state: SpatialStatus["state"], reason: string | null = null, bytes: number | null = null, mode: "range" | "eager" | null = null): void {
    deps.post({ kind: "spatial-status", state, reason, bytes, ...(mode !== null ? { mode } : {}) });
  }

  /** Set a loaded stage on the pipeline now if no frame is in flight, else after it; remove it
   *  for good once the stage is off. */
  function settleStage(): void {
    if (busy || !loaded) return;
    if (geometricOff) {
      const current = loaded.pipeline.geometricStage;
      if (current) {
        loaded.pipeline.setGeometric(null);
        current.dispose();
      }
      pendingStage?.dispose();
      pendingStage = null;
    } else if (pendingStage !== null) {
      loaded.pipeline.setGeometric(pendingStage);
      pendingStage = null;
    }
    if (spatialOff) {
      if (loaded.pipeline.spatialStage) loaded.pipeline.setSpatial(null);
      pendingSpatial = null;
    } else if (pendingSpatial !== null) {
      loaded.pipeline.setSpatial(pendingSpatial);
      pendingSpatial = null;
    }
  }

  /** Turn the stage off for the rest of the session, once. */
  function turnOff(reason: string): void {
    if (geometricOff) return;
    geometricOff = true;
    settleStage();
    geometricStatus("off", reason);
  }

  function turnSpatialOff(reason: string): void {
    if (spatialOff) return;
    spatialOff = true;
    settleStage();
    spatialStatus("off", reason);
  }

  async function loadSpatialStage(
    result: LoadedRelease,
    url: string,
    settingsSha256: string | undefined,
    indexSha256: string | undefined,
    lazy: boolean | undefined,
  ): Promise<void> {
    spatialStatus("loading");
    if (!deps.openSpatial) {
      spatialOff = true;
      spatialStatus("off", "unsupported");
      return;
    }
    try {
      const { stage, bytes, mode } = await deps.openSpatial(result, url, {
        ...(settingsSha256 !== undefined ? { settingsSha256 } : {}),
        ...(indexSha256 !== undefined ? { indexSha256 } : {}),
        ...(lazy !== undefined ? { lazy } : {}),
        ...(loadedFiles !== undefined ? { files: loadedFiles } : {}),
      });
      if (spatialOff) return;
      pendingSpatial = stage;
      settleStage();
      spatialStatus("ready", null, bytes, mode);
    } catch (error) {
      if (!spatialOff) {
        spatialOff = true;
        spatialStatus("off", `load-failed: ${message(error)}`);
      }
    }
  }

  async function loadStage(result: LoadedRelease, url: string, manifestSha256: string | undefined, debug = false): Promise<void> {
    geometricStatus("loading");
    let device: D | null = null;
    let owned = false;
    try {
      device = await deps.voteDevice();
      if (device === null) {
        geometricOff = true;
        geometricStatus("off", "no-webgpu");
        return;
      }
      void device.lost.then((info) => {
        // A device destroyed on purpose (the stage disposed of) is not a loss.
        if (info.reason !== "destroyed") turnOff(`device-lost: ${info.message || info.reason}`);
      });
      const { stage, bytes, note } = await deps.openStage(result, url, device, manifestSha256);
      owned = true;
      if (geometricOff) {
        stage.dispose();
        return;
      }
      // The debug record (geometric/debug.ts) is a scoring run's; it decides nothing.
      stage.debug = debug;
      pendingStage = stage;
      settleStage();
      geometricStatus("ready", null, bytes, note);
    } catch (error) {
      if (device !== null && !owned) deps.releaseDevice(device);
      if (!geometricOff) {
        geometricOff = true;
        geometricStatus("off", `load-failed: ${message(error)}`);
      }
    }
  }

  /** After each analyzed frame: a stage that failed during it is off for the session; the
   *  watchdog turns it off when its share of a frame is too long twice in a row. */
  function watch(analysis: FrameAnalysis): void {
    if (!loaded) return;
    watchTilted(analysis);
    watchSpatial(analysis);
    const failure = loaded.pipeline.takeGeometricFailure();
    if (failure) {
      failure.stage.dispose();
      turnOff(`runtime: ${message(failure.error)}`);
      return;
    }
    const ms = analysis.timings.geometricMs;
    if (ms === undefined || !watchdogOn) return;
    if (watchdog.observe(ms)) {
      turnOff(`watchdog: the stage took over ${watchdog.limitMs} ms of a frame on ${watchdog.frames} frames in a row`);
    }
  }

  function watchSpatial(analysis: FrameAnalysis): void {
    if (!loaded || spatialOff) return;
    const failure = loaded.pipeline.takeSpatialFailure();
    if (failure) {
      turnSpatialOff(`runtime: ${message(failure.error)}`);
      return;
    }
    const ms = analysis.timings.spatialMs;
    if (ms === undefined || !spatialWatchdogOn) return;
    if (spatialWatchdog.observe(ms)) {
      turnSpatialOff(`watchdog: the spatial stage took over ${spatialWatchdog.limitMs} ms of a frame on ${spatialWatchdog.frames} frames in a row`);
    }
  }

  /** The tilted retry after each frame: off for the session when it failed during the frame, or
   *  when its share of a frame is over the budget twice in a row. */
  function watchTilted(analysis: FrameAnalysis): void {
    if (!loaded || tiltedOff) return;
    const failure = loaded.pipeline.takeTiltedFailure();
    if (failure) {
      turnTiltedOff(`runtime: ${message(failure.error)}`);
      return;
    }
    const ms = analysis.timings.tiltedMs;
    if (ms === undefined || !tiltedWatchdogOn || tiltedWatchdog === null) return;
    if (tiltedWatchdog.observe(ms)) {
      turnTiltedOff(`watchdog: the tilted retry took over ${tiltedWatchdog.limitMs} ms of a frame on ${tiltedWatchdog.frames} frames in a row`);
    }
  }

  function failed(error: string): ReleaseStatus {
    return { kind: "release-status", ok: false, error, release: null, cards: [] };
  }

  function load(request: Extract<WorkerRequest, { kind: "load" }>): Promise<void> {
    if (loadStarted) return Promise.resolve();
    loadStarted = true;
    loadedFiles = request.files;
    watchdogOn = request.geometricWatchdog !== false;
    spatialWatchdogOn = request.spatialWatchdog !== false;
    tiltedWatchdogOn = request.tiltedWatchdog !== false;
    const wasmPaths = request.wasmPaths ?? deps.wasmPaths;
    return deps
      .loadRelease(request.releaseUrl, {
        wasmPaths,
        ...(request.providers ? { providers: request.providers } : {}),
        ...(request.files ? { files: request.files } : {}),
        onProgress: (progress) => deps.post({ kind: "release-progress", phase: progress.phase, bytes: progress.phase === "downloading" ? progress.bytes : null }),
      })
      .then(async (result) => {
        loaded = result;
        const r = result.release;
        if (r.tiltedRetry) tiltedWatchdog = deps.tiltedWatchdog ?? new GeometricWatchdog(r.tiltedRetry.budgetMs);
        deps.post({
          kind: "release-status",
          ok: true,
          error: null,
          release: {
            id: r.id,
            game: r.game,
            locale: r.locale,
            detector: { version: r.detector.version, ep: result.backend.detector },
            recognizer: { version: r.recognizer.version, ep: result.backend.recognizer },
            bankCards: r.bank.cardCount,
            catalogCards: r.catalog.cardCount,
            identityLevel: r.identity.level,
            decode: { ...r.detector.settings.decode, minCropPx: r.detector.settings.minCropPx },
            accept: { ...r.accept },
            hoverSelection: r.hover.selection,
            hoverMaxAgeMs: r.hover.maxAgeMs,
            analysisWidth: r.runtime.analysisWidth,
            ortWeb: r.runtime.ortWeb,
            ...(result.timings ? { loadTimings: result.timings } : {}),
            tiltedRetry: r.tiltedRetry ? { ...r.tiltedRetry, scales: [...r.tiltedRetry.scales] } : null,
          },
          cards: result.cards,
        });
        if (request.geometricUrl !== undefined) {
          stageAsked = true;
          await loadStage(result, request.geometricUrl, request.geometricManifestSha256, request.geometricDebug === true);
        }
        if (request.spatialUrl !== undefined) {
          spatialAsked = true;
          await loadSpatialStage(result, request.spatialUrl, request.spatialSettingsSha256, request.spatialIndexSha256, request.spatialLazy);
        }
      })
      .catch((error: unknown) => {
        if (loaded) return;
        deps.post(failed(error instanceof ReleaseError ? error.reason : `unexpected error while loading (${String(error)})`));
      });
  }

  /** The stage on a release already loaded without one. A frame in flight is not touched: the
   *  stage waits for its end (`settleStage`). */
  async function laterStage(request: Extract<WorkerRequest, { kind: "load-stage" }>): Promise<void> {
    if (!loaded || stageAsked || geometricOff) return;
    stageAsked = true;
    await loadStage(loaded, request.geometricUrl, request.geometricManifestSha256, request.geometricDebug === true);
  }

  async function laterSpatial(request: Extract<WorkerRequest, { kind: "load-spatial" }>): Promise<void> {
    if (!loaded || spatialAsked || spatialOff) return;
    spatialAsked = true;
    await loadSpatialStage(loaded, request.spatialUrl, request.spatialSettingsSha256, request.spatialIndexSha256, request.spatialLazy);
  }

  function frameResult(
    analysis: FrameAnalysis | null,
    meta: { envelope: FrameEnvelope; error?: string; videoTimeSec: number; width: number; height: number; t0: number },
  ): FrameResult {
    const { envelope, error, videoTimeSec, width, height, t0 } = meta;
    return {
      kind: "frame-result",
      envelope,
      ...(error !== undefined ? { error } : {}),
      videoTimeSec,
      width,
      height,
      workerMs: +(now() - t0).toFixed(2),
      analysis,
    };
  }

  async function frame(request: Extract<WorkerRequest, { kind: "frame" }>): Promise<void> {
    const {
      bitmap,
      videoTimeSec,
      envelope,
      tilted,
      focus,
      geometricScope,
      rotatedOutlines,
      reuseOf,
      focusOnly,
      ambientMode,
      tracks,
      tileMadThreshold,
      discontinuityForwardSec,
      allowlist,
      expandIdentityGroups,
      allowlistMode,
      allowlistBoost,
      topK,
      excludeRects,
      excludeOverlap,
      includeDroppedBoxes,
    } = request;
    const t0 = now();
    const { width, height } = bitmap;
    // Every frame gets an answer: the session waits for one before it sends the next.
    const fail = (error: string): void => deps.post(frameResult(null, { envelope, error, videoTimeSec, width, height, t0 }));
    if (busy) {
      bitmap.close();
      fail(BUSY_ERROR);
      return;
    }
    busy = true;
    try {
      if (!loaded) {
        fail("no-release");
        return;
      }
      if (reuseOf !== undefined && reuseOf === lastAnalyzedRequestId) {
        // A repeat of the newest analyzed frame: its detections go to the tracker and the gate
        // again, if the pipeline can vouch that nothing changed an answer since.
        const reused = loaded.pipeline.reuse(videoTimeSec);
        if (reused) {
          deps.post(frameResult(reused, { envelope, videoTimeSec, width, height, t0 }));
          return;
        }
      }
      const image = deps.readBitmap(bitmap);
      if (!image) {
        fail("no-2d-context");
        return;
      }
      const analysis = await loaded.pipeline.analyze({ data: image.data, width: image.width, height: image.height }, videoTimeSec, {
        ...(tilted !== undefined ? { tilted } : {}),
        ...(focus !== undefined ? { focus } : {}),
        ...(geometricScope === "focus" ? { geometricScope } : {}),
        ...(rotatedOutlines === true ? { rotatedOutlines } : {}),
        ...(focusOnly !== undefined ? { focusOnly } : {}),
        ...(ambientMode !== undefined ? { ambientMode } : {}),
        ...(tracks !== undefined ? { tracks } : {}),
        ...(tileMadThreshold !== undefined ? { tileMadThreshold } : {}),
        ...(discontinuityForwardSec !== undefined ? { discontinuityForwardSec } : {}),
        ...(allowlist !== undefined ? { allowlist } : {}),
        ...(expandIdentityGroups !== undefined ? { expandIdentityGroups } : {}),
        ...(allowlistMode !== undefined ? { allowlistMode } : {}),
        ...(allowlistBoost !== undefined ? { allowlistBoost } : {}),
        ...(topK !== undefined ? { topK } : {}),
        ...(excludeRects !== undefined ? { excludeRects } : {}),
        ...(excludeOverlap !== undefined ? { excludeOverlap } : {}),
        ...(includeDroppedBoxes === true ? { includeDroppedBoxes } : {}),
      });
      lastAnalyzedRequestId = envelope.requestId;
      watch(analysis);
      deps.post(frameResult(analysis, { envelope, videoTimeSec, width: image.width, height: image.height, t0 }));
    } catch (error) {
      lastAnalyzedRequestId = null;
      fail(`${ANALYSIS_FAILED}: ${String(error)}`);
    } finally {
      bitmap.close();
      busy = false;
      settleStage();
    }
  }

  async function hoverCached(request: Extract<WorkerRequest, { kind: "hover-cached" }>): Promise<void> {
    const {
      videoTimeSec,
      envelope,
      focus,
      tilted,
      geometricScope,
      rotatedOutlines,
      ambientMode,
      tracks,
      allowlist,
      expandIdentityGroups,
      allowlistMode,
      allowlistBoost,
      topK,
      includeDroppedBoxes,
    } = request;
    const t0 = now();
    const fail = (error: string): void => deps.post(frameResult(null, { envelope, error, videoTimeSec, width: 0, height: 0, t0 }));
    if (busy) {
      fail(BUSY_ERROR);
      return;
    }
    busy = true;
    try {
      if (!loaded) {
        fail("no-release");
        return;
      }
      const analysis = await loaded.pipeline.hoverCached(focus, {
        ...(tilted !== undefined ? { tilted } : {}),
        ...(geometricScope === "focus" ? { geometricScope } : {}),
        ...(rotatedOutlines === true ? { rotatedOutlines } : {}),
        ...(ambientMode !== undefined ? { ambientMode } : {}),
        ...(tracks !== undefined ? { tracks } : {}),
        ...(allowlist !== undefined ? { allowlist } : {}),
        ...(expandIdentityGroups !== undefined ? { expandIdentityGroups } : {}),
        ...(allowlistMode !== undefined ? { allowlistMode } : {}),
        ...(allowlistBoost !== undefined ? { allowlistBoost } : {}),
        ...(topK !== undefined ? { topK } : {}),
        ...(includeDroppedBoxes === true ? { includeDroppedBoxes } : {}),
      });
      if (!analysis) {
        fail("no-cached-frame");
        return;
      }
      watch(analysis);
      deps.post(frameResult(analysis, { envelope, videoTimeSec, width: analysis.frame.width, height: analysis.frame.height, t0 }));
    } catch (error) {
      fail(`${ANALYSIS_FAILED}: ${String(error)}`);
    } finally {
      busy = false;
      settleStage();
    }
  }

  async function ambientStep(request: Extract<WorkerRequest, { kind: "ambient-step" }>): Promise<void> {
    const { videoTimeSec, envelope, maxFaces } = request;
    const t0 = now();
    const fail = (error: string): void => deps.post(frameResult(null, { envelope, error, videoTimeSec, width: 0, height: 0, t0 }));
    if (busy) {
      fail(BUSY_ERROR);
      return;
    }
    busy = true;
    try {
      if (!loaded) {
        fail("no-release");
        return;
      }
      const analysis = await loaded.pipeline.stepAmbientIdle(maxFaces);
      if (!analysis) {
        fail("no-pending-ambient");
        return;
      }
      deps.post(frameResult(analysis, { envelope, videoTimeSec, width: analysis.frame.width, height: analysis.frame.height, t0 }));
    } catch (error) {
      fail(`${ANALYSIS_FAILED}: ${String(error)}`);
    } finally {
      busy = false;
      settleStage();
    }
  }

  return {
    async handle(request: WorkerRequest): Promise<void> {
      if (request.kind === "ping") deps.post({ kind: "pong" });
      else if (request.kind === "load") await load(request);
      else if (request.kind === "load-stage") await laterStage(request);
      else if (request.kind === "load-spatial") await laterSpatial(request);
      else if (request.kind === "frame") await frame(request);
      else if (request.kind === "hover-cached") await hoverCached(request);
      else if (request.kind === "ambient-step") await ambientStep(request);
    },
  };
}
