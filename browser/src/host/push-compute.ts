// SPDX-License-Identifier: Apache-2.0
// Push Host v2: the compute realm.
//
// Accepts a nonce-bound private `MessagePort` from the content script via `acceptPushPortHost`
// (no `location.ancestorOrigins` dependency — works identically in Chromium and Firefox), runs
// release selection + capability guards, boots the analysis worker, and bridges PushWorkerReq
// (`identify`, `hover-cached`, `ambient-step`) directly to `worker-host.ts` without a 250ms
// polling loop or a duplicate session-core state machine.

import { MAX_FRAME_SIDE, type ShownCard } from "../compute-messages.js";
import type { ComputeFrameEnv } from "../compute-frame.js";
import { hoverAt } from "../hover-at.js";
import type { LayerCard } from "../hover-geometry.js";
import type { FrameEnvelope, WorkerReply, WorkerRequest } from "../messages.js";
import type { AmbientMode, FrameAnalysis } from "../pipeline.js";
import type { AmbientCard, PushBox, PushHoverCard, PushWorkerReq, PushWorkerRes } from "../push-hover.js";
import type { LoadRequest, ReleaseDecision, RemoteReleaseChoice } from "../remote/choose.js";
import { isTrackableRefusal, refusalRecorded } from "../remote/pointer.js";
import { neighborBoxes } from "../session-core.js";
import { plainLoad, type ReleaseInEffect, type WorkerLike } from "../worker-session.js";
import type { ProductConfig } from "./config.js";
import {
  acceptPushPortHost,
  type PushComputeRuntime,
  type PushComputeWindow,
  type PushPortHost,
  type PushPortLike,
} from "./push-port.js";

export interface PushHostComputeEnv {
  config: ProductConfig;
  /** Compute iframe window (does not read `location.ancestorOrigins`). */
  win: PushComputeWindow;
  /** Extension runtime messaging hook for the out-of-band bind nonce. */
  runtime: PushComputeRuntime;
  createWorker(): WorkerLike;
  /** Called once, after an allowed parent origin authenticates via the nonce handshake. */
  loadRequest: () => LoadRequest | Promise<LoadRequest>;
  release?: Pick<ComputeFrameEnv, "chooseRelease" | "recordSkip" | "recordFailure" | "onRemoteReady" | "onDecision" | "onGeometricStatus" | "onSpatialStatus">;
  /** Read-only observers (`onShown` fires synchronously before posting each answer). */
  observe?: Pick<ComputeFrameEnv, "onShown" | "onAnalysis">;
  /** Replaceable for tests; `hoverAt` by default. */
  hoverAt?: typeof hoverAt;
}

export interface PushHostCompute {
  readonly bound: boolean;
  readonly parentOrigin: string | null;
  readonly release: ReleaseInEffect;
  stop(): void;
}

type RemoteChoice = Extract<RemoteReleaseChoice, { source: "remote" }>;

interface PendingRequest {
  kind: PushWorkerReq["kind"];
  seq: number;
  frameId: number;
  point: { x: number; y: number } | null;
  ambientMode: AmbientMode;
}

const DEFAULT_ANALYSIS_WIDTH = { min: 720, max: 1920 } as const;

function clampAnalysisWidth(range?: { min: number; max: number }): { min: number; max: number } {
  if (!range || !Number.isFinite(range.min) || !Number.isFinite(range.max) || range.min <= 0 || range.max < range.min) {
    return { ...DEFAULT_ANALYSIS_WIDTH };
  }
  const max = Math.min(Math.round(range.max), MAX_FRAME_SIDE);
  const min = Math.min(Math.round(range.min), max);
  return { min, max };
}

function turnedOutline(card: LayerCard | null): Pick<PushHoverCard, "rotation" | "localWidth" | "localHeight"> {
  if (!card || !Number.isFinite(card.rotation) || card.rotation === 0) return {};
  const { rotation, localWidth, localHeight } = card;
  return rotation > -45 && rotation <= 45 && localWidth > 0 && localWidth <= 1 && localHeight > 0 && localHeight <= 1
    ? { rotation, localWidth, localHeight }
    : {};
}

function splitGeometric(request: LoadRequest): { load: LoadRequest; stage: Extract<WorkerRequest, { kind: "load-stage" }> } | null {
  const { geometricUrl, geometricManifestSha256, geometricDebug, ...load } = request;
  if (geometricUrl === undefined) return null;
  return {
    load,
    stage: {
      kind: "load-stage",
      geometricUrl,
      ...(geometricManifestSha256 !== undefined ? { geometricManifestSha256 } : {}),
      ...(geometricDebug !== undefined ? { geometricDebug } : {}),
    },
  };
}

function splitSpatial(request: LoadRequest): { load: LoadRequest; stage: Extract<WorkerRequest, { kind: "load-spatial" }> } | null {
  const { spatialUrl, spatialSettingsSha256, spatialIndexSha256, spatialLazy, ...load } = request;
  if (spatialUrl === undefined) return null;
  return {
    load,
    stage: {
      kind: "load-spatial",
      spatialUrl,
      ...(spatialSettingsSha256 !== undefined ? { spatialSettingsSha256 } : {}),
      ...(spatialIndexSha256 !== undefined ? { spatialIndexSha256 } : {}),
      ...(spatialLazy !== undefined ? { spatialLazy } : {}),
    },
  };
}

function closeIfBitmap(value: unknown): void {
  if (typeof value === "object" && value !== null && typeof (value as { close?: unknown }).close === "function") {
    if ((typeof ImageBitmap !== "undefined" && value instanceof ImageBitmap) || "width" in value) {
      (value as { close(): void }).close();
    }
  }
}

function validBitmapSize(bitmap: unknown): { width: number; height: number } | null {
  if (typeof bitmap !== "object" || bitmap === null) return null;
  const { width, height } = bitmap as { width?: unknown; height?: unknown };
  if (
    typeof width !== "number" ||
    typeof height !== "number" ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width > MAX_FRAME_SIDE ||
    height > MAX_FRAME_SIDE
  ) {
    return null;
  }
  return { width, height };
}

function parsePoint(raw: unknown): { x: number; y: number } | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { x, y } = raw as { x?: unknown; y?: unknown };
  if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (x < 0 || x > 1 || y < 0 || y > 1) return null;
  return { x, y };
}

function parseAmbientMode(raw: unknown): AmbientMode {
  return raw === "boxes" || raw === "recognized-idle" ? raw : "off";
}

function parsePushReq(data: unknown): PushWorkerReq | null {
  if (typeof data !== "object" || data === null) return null;
  const m = data as Record<string, unknown>;
  const seq = m.seq;
  const frameId = m.frameId;
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq <= 0) return null;
  if (typeof frameId !== "number" || !Number.isFinite(frameId)) return null;
  if (m.kind === "identify") {
    const point = parsePoint(m.point);
    if (!point) return null;
    return { kind: "identify", seq, frameId, point, ambientMode: parseAmbientMode(m.ambientMode), bitmap: m.bitmap };
  }
  if (m.kind === "hover-cached") {
    const point = parsePoint(m.point);
    if (!point) return null;
    return { kind: "hover-cached", seq, frameId, point };
  }
  if (m.kind === "ambient-step") {
    const maxFaces = typeof m.maxFaces === "number" && Number.isInteger(m.maxFaces) && m.maxFaces > 0 ? m.maxFaces : 4;
    return { kind: "ambient-step", seq, frameId, maxFaces };
  }
  return null;
}

function toShownCard(card: PushHoverCard): ShownCard {
  return {
    cardId: card.cardId,
    name: card.name,
    ...(card.releaseId !== undefined ? { releaseId: card.releaseId } : {}),
    box: { ...card.box },
    others: card.others.map((b) => ({ ...b })),
    ...(card.rotation !== undefined && card.localWidth !== undefined && card.localHeight !== undefined
      ? { rotation: card.rotation, localWidth: card.localWidth, localHeight: card.localHeight }
      : {}),
    ...(card.held ? { held: true as const } : {}),
  };
}

function extractAmbientBoxes(analysis: FrameAnalysis): PushBox[] {
  const { width, height } = analysis.frame;
  if (!(width > 0 && height > 0)) return [];
  const clamp = (n: number): number => (n < 0 ? 0 : n > 1 ? 1 : n);
  const out: PushBox[] = [];
  for (const b of analysis.boxes ?? []) {
    if (b.face === null) continue;
    const [x, y, w, h] = b.box;
    out.push({ x: clamp(x / width), y: clamp(y / height), width: clamp(w / width), height: clamp(h / height) });
  }
  return out;
}

function extractAmbientCards(analysis: FrameAnalysis): AmbientCard[] {
  const out: AmbientCard[] = [];
  for (const c of analysis.hover?.cards ?? []) {
    if (c.cardId === null || c.name === null || !c.bounds) continue;
    out.push({
      cardId: c.cardId,
      name: c.name,
      box: { x: c.bounds.x, y: c.bounds.y, width: c.bounds.width, height: c.bounds.height },
    });
  }
  return out;
}

/**
 * Start the Push Host v2 compute realm inside the hidden extension iframe.
 * Waits for a nonce-authenticated private `MessagePort` from an allowed parent origin, loads the
 * release (with optional remote selection & fallback), and serves push worker requests.
 */
export function startPushHostCompute(env: PushHostComputeEnv): PushHostCompute {
  const { config, win, runtime } = env;
  const hitTest = env.hoverAt ?? hoverAt;

  let stopped = false;
  let boundOrigin: string | null = null;
  let port: PushPortLike | null = null;
  let worker: WorkerLike | null = null;
  let bundledRequest: LoadRequest | null = null;
  let trying: RemoteChoice | null = null;
  let sawPreparing = false;
  let workerReady = false;
  let nextRequestId = 1;
  let lastFrameSize: { width: number; height: number } | null = null;
  let lastAmbientMode: AmbientMode = "off";
  let stageWaiting: Extract<WorkerRequest, { kind: "load-stage" }> | null = null;
  let spatialWaiting: Extract<WorkerRequest, { kind: "load-spatial" }> | null = null;
  const pendingRequests = new Map<number, PendingRequest>();

  const release: ReleaseInEffect = {
    source: env.release?.chooseRelease ? "choosing" : "bundled",
    id: null,
    reason: null,
    table: null,
  };

  const decision = (d: Pick<ReleaseDecision, "source" | "reason" | "pointer"> & Partial<ReleaseDecision>): void => {
    env.release?.onDecision?.({ reused: 0, downloaded: 0, ms: 0, ...d });
  };

  const postToClient = (res: PushWorkerRes): void => {
    if (stopped || !port) return;
    try {
      port.postMessage(res);
    } catch {
      // Port closed by content script.
    }
  };

  const failSession = (reason: string): void => {
    worker?.terminate();
    worker = null;
    workerReady = false;
    trying = null;
    stageWaiting = null;
    spatialWaiting = null;
    pendingRequests.clear();
    postToClient({ kind: "crashed", reason });
  };

  const sendLazyStages = (): void => {
    if (!worker || !workerReady || stopped) return;
    if (stageWaiting) {
      const geo = stageWaiting;
      stageWaiting = null;
      worker.postMessage(geo);
    }
    if (spatialWaiting) {
      const sp = spatialWaiting;
      spatialWaiting = null;
      worker.postMessage(sp);
    }
  };

  const fallBackToBundled = (reason: string): void => {
    const t = trying;
    trying = null;
    worker?.terminate();
    worker = null;
    workerReady = false;
    release.source = "bundled";
    release.id = null;
    release.reason = reason;
    release.table = null;
    if (t) decision({ source: "bundled", reason, pointer: t.pointer.id, reused: t.reused, downloaded: t.downloaded, ms: t.ms });
    const fallback = t?.fallback ?? bundledRequest;
    if (!fallback) {
      failSession(reason);
      return;
    }
    startWorker(fallback);
  };

  const onWorkerReply = (reply: WorkerReply): void => {
    if (stopped) return;
    switch (reply.kind) {
      case "release-progress":
        if (trying && reply.phase === "preparing") sawPreparing = true;
        return;
      case "geometric-status":
        env.release?.onGeometricStatus?.(reply);
        return;
      case "spatial-status":
        env.release?.onSpatialStatus?.(reply);
        return;
      case "release-status": {
        if (workerReady) return;
        if (trying) {
          const t = trying;
          if (reply.ok && reply.release?.id === t.pointer.id) {
            trying = null;
            release.source = "remote";
            release.id = t.pointer.id;
            release.reason = "ok";
            release.table = t.facts;
            env.release?.onRemoteReady?.(t.pointer);
            decision({ source: "remote", reason: "ok", pointer: t.pointer.id, reused: t.reused, downloaded: t.downloaded, ms: t.ms });
          } else if (reply.ok) {
            env.release?.recordSkip?.(t.pointer, "id-mismatch");
            fallBackToBundled("id-mismatch");
            return;
          } else {
            const why = reply.error ?? "no reason given";
            if (refusalRecorded(why, sawPreparing, { requiresWebGpu: t.pointer.requiresWebGpu === true })) {
              env.release?.recordSkip?.(t.pointer, `runtime:${why.slice(0, 120)}`);
            } else if (sawPreparing && isTrackableRefusal(why)) {
              env.release?.recordFailure?.(t.pointer, why);
            }
            fallBackToBundled(`runtime:${why}`);
            return;
          }
        }
        if (!reply.ok) {
          failSession(reply.error ?? "release failed to load");
          return;
        }
        workerReady = true;
        const analysisWidth = clampAnalysisWidth(reply.release?.analysisWidth);
        postToClient({ kind: "ready", analysisWidth });
        return;
      }
      case "frame-result": {
        const req = pendingRequests.get(reply.envelope.requestId);
        if (!req) return;
        pendingRequests.delete(reply.envelope.requestId);
        const analysis = reply.analysis;
        if (analysis) {
          env.observe?.onAnalysis?.(analysis);
        }
        if (req.kind === "ambient-step") {
          const ambientCards = analysis ? extractAmbientCards(analysis) : [];
          const pendingAmbient = analysis?.pendingAmbient ?? 0;
          postToClient({
            kind: "ambient-answer",
            seq: req.seq,
            frameId: req.frameId,
            ambientCards,
            pendingAmbient,
          });
          return;
        }
        if (!analysis || !req.point || !(analysis.frame.width > 0 && analysis.frame.height > 0)) {
          env.observe?.onShown?.(null, { ...release });
          postToClient({ kind: "answer", seq: req.seq, frameId: req.frameId, card: null, boxAtPoint: false });
          return;
        }
        const px = req.point.x * analysis.frame.width;
        const py = req.point.y * analysis.frame.height;
        const outcome = hitTest(analysis, px, py);
        const boxAtPoint = outcome.card !== null;
        let card: PushHoverCard | null = null;
        if (outcome.card && outcome.cardId !== null && outcome.name !== null) {
          const box: PushBox = {
            x: outcome.card.bounds.x,
            y: outcome.card.bounds.y,
            width: outcome.card.bounds.width,
            height: outcome.card.bounds.height,
          };
          card = {
            cardId: outcome.cardId,
            name: outcome.name,
            ...(release.source === "remote" && release.id !== null ? { releaseId: release.id } : {}),
            box,
            others: neighborBoxes(analysis, box),
            ...turnedOutline(outcome.card),
          };
        }
        env.observe?.onShown?.(card ? toShownCard(card) : null, { ...release });
        const ambientBoxes = req.ambientMode !== "off" ? extractAmbientBoxes(analysis) : undefined;
        const ambientCards = req.ambientMode === "recognized-idle" ? extractAmbientCards(analysis) : undefined;
        const pendingAmbient = req.ambientMode === "recognized-idle" ? (analysis.pendingAmbient ?? 0) : undefined;
        postToClient({
          kind: "answer",
          seq: req.seq,
          frameId: req.frameId,
          card,
          boxAtPoint,
          ...(ambientBoxes !== undefined ? { ambientBoxes } : {}),
          ...(ambientCards !== undefined ? { ambientCards } : {}),
          ...(pendingAmbient !== undefined ? { pendingAmbient } : {}),
        });
        return;
      }
      default:
        return;
    }
  };

  const onWorkerError = (event: ErrorEvent): void => {
    if (stopped) return;
    const reason = event.message || "worker error";
    if (trying) {
      fallBackToBundled(`runtime:the worker did not start (${reason})`);
      return;
    }
    failSession(reason);
  };

  const startWorker = (request: LoadRequest): void => {
    if (stopped) return;
    stageWaiting = null;
    spatialWaiting = null;
    workerReady = false;
    let toSend = request;
    const geo = splitGeometric(toSend);
    if (geo) {
      toSend = geo.load;
      stageWaiting = geo.stage;
    }
    const sp = splitSpatial(toSend);
    if (sp) {
      toSend = sp.load;
      spatialWaiting = sp.stage;
    }
    let w: WorkerLike;
    try {
      w = env.createWorker();
    } catch (error) {
      failSession(`the recognition worker could not start (${String(error)})`);
      return;
    }
    w.onmessage = (event) => {
      if (w === worker) onWorkerReply(event.data);
    };
    w.onerror = (event) => {
      if (w === worker) onWorkerError(event);
    };
    worker = w;
    w.postMessage(toSend);
  };

  const handlePortMessage = (raw: unknown): void => {
    if (stopped) {
      if (typeof raw === "object" && raw !== null) closeIfBitmap((raw as { bitmap?: unknown }).bitmap);
      return;
    }
    const req = parsePushReq(raw);
    if (!req) {
      if (typeof raw === "object" && raw !== null) closeIfBitmap((raw as { bitmap?: unknown }).bitmap);
      return;
    }
    if (!worker || !workerReady) {
      if (req.kind === "identify") closeIfBitmap(req.bitmap);
      if (req.kind === "ambient-step") {
        postToClient({ kind: "ambient-answer", seq: req.seq, frameId: req.frameId, ambientCards: [], pendingAmbient: 0 });
      } else {
        postToClient({ kind: "answer", seq: req.seq, frameId: req.frameId, card: null, boxAtPoint: false });
      }
      return;
    }
    const requestId = nextRequestId++;
    const envelope: FrameEnvelope = { requestId, mediaTimeSec: req.frameId, generation: 1, videoKey: "push" };

    if (req.kind === "identify") {
      const size = validBitmapSize(req.bitmap);
      if (!size) {
        closeIfBitmap(req.bitmap);
        postToClient({ kind: "answer", seq: req.seq, frameId: req.frameId, card: null, boxAtPoint: false });
        return;
      }
      lastFrameSize = size;
      lastAmbientMode = req.ambientMode;
      pendingRequests.set(requestId, {
        kind: "identify",
        seq: req.seq,
        frameId: req.frameId,
        point: req.point,
        ambientMode: req.ambientMode,
      });
      const focusOnly = config.capabilities.focusOnly === true || req.ambientMode === "recognized-idle";
      const transfer: Transferable[] =
        typeof ImageBitmap !== "undefined" && req.bitmap instanceof ImageBitmap ? [req.bitmap] : [];
      try {
        worker.postMessage(
          {
            kind: "frame",
            bitmap: req.bitmap as ImageBitmap,
            videoTimeSec: req.frameId,
            envelope,
            focus: { x: req.point.x * size.width, y: req.point.y * size.height },
            rotatedOutlines: true,
            tracks: false,
            ...(config.capabilities.geometricStage ? { geometricScope: "focus" as const } : {}),
            ...(focusOnly ? { focusOnly: true, tileMadThreshold: 4 } : {}),
            ...(req.ambientMode !== "off" ? { ambientMode: req.ambientMode } : {}),
          },
          transfer,
        );
      } catch (error) {
        pendingRequests.delete(requestId);
        closeIfBitmap(req.bitmap);
        failSession(`analysis-failed: ${String(error)}`);
        return;
      }
      // Trigger lazy geometric/spatial stages on the first pointer identify (after dispatching the frame).
      sendLazyStages();
      return;
    }

    if (req.kind === "hover-cached") {
      if (!lastFrameSize) {
        postToClient({ kind: "answer", seq: req.seq, frameId: req.frameId, card: null, boxAtPoint: false });
        return;
      }
      pendingRequests.set(requestId, {
        kind: "hover-cached",
        seq: req.seq,
        frameId: req.frameId,
        point: req.point,
        ambientMode: lastAmbientMode,
      });
      worker.postMessage({
        kind: "hover-cached",
        videoTimeSec: req.frameId,
        envelope,
        focus: { x: req.point.x * lastFrameSize.width, y: req.point.y * lastFrameSize.height },
        rotatedOutlines: true,
        tracks: false,
        ...(config.capabilities.geometricStage ? { geometricScope: "focus" as const } : {}),
        ...(lastAmbientMode !== "off" ? { ambientMode: lastAmbientMode } : {}),
      });
      return;
    }

    pendingRequests.set(requestId, {
      kind: "ambient-step",
      seq: req.seq,
      frameId: req.frameId,
      point: null,
      ambientMode: "recognized-idle",
    });
    worker.postMessage({
      kind: "ambient-step",
      videoTimeSec: req.frameId,
      envelope,
      maxFaces: req.maxFaces,
    });
  };

  const bootSession = async (acceptedPort: PushPortLike, origin: string, meta: { bundledFallback: boolean }): Promise<void> => {
    boundOrigin = origin;
    port = acceptedPort;
    port.onmessage = (event) => handlePortMessage(event.data);
    try {
      const request = await env.loadRequest();
      if (stopped) return;
      if (!config.capabilities.geometricStage) {
        const field = Object.entries(request).find(([key, value]) => key.startsWith("geometric") && value !== undefined)?.[0];
        if (field !== undefined) {
          throw new Error(`startPushHostCompute: the load request has ${field}, but this product has no geometric stage`);
        }
      }
      if (!config.capabilities.spatialStage) {
        const field = Object.entries(request).find(([key, value]) => key.startsWith("spatial") && value !== undefined)?.[0];
        if (field !== undefined) {
          throw new Error(`startPushHostCompute: the load request has ${field}, but this product has no spatial stage`);
        }
      }
      bundledRequest = request;
      if (meta.bundledFallback || !env.release?.chooseRelease) {
        release.source = "bundled";
        release.reason = meta.bundledFallback ? "worker-restart" : null;
        startWorker(meta.bundledFallback ? plainLoad(request) : request);
        return;
      }
      const choice = await env.release
        .chooseRelease({ onDownloading: () => {} })
        .catch((error: unknown): RemoteReleaseChoice => ({ source: "bundled", reason: `unexpected:${String(error)}`, pointer: null, downloaded: 0, ms: 0 }));
      if (stopped) return;
      if (choice.source === "remote") {
        trying = choice;
        sawPreparing = false;
        startWorker(choice.request);
        return;
      }
      release.source = "bundled";
      release.reason = choice.reason;
      decision({ source: "bundled", reason: choice.reason, pointer: choice.pointer?.id ?? null, downloaded: choice.downloaded, ms: choice.ms });
      startWorker(choice.request ?? request);
    } catch (error) {
      if (!stopped) failSession(error instanceof Error ? error.message : String(error));
    }
  };

  const host: PushPortHost = acceptPushPortHost({
    tag: config.tag,
    config,
    win,
    runtime,
    onBound: (acceptedPort, origin, meta) => {
      void bootSession(acceptedPort, origin, meta);
    },
  });

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    win.removeEventListener("pagehide", stop);
    host.stop();
    if (port) {
      port.onmessage = null;
      try {
        port.close();
      } catch {
        // Ignore already-closed ports.
      }
      port = null;
    }
    worker?.terminate();
    worker = null;
    trying = null;
    stageWaiting = null;
    spatialWaiting = null;
    pendingRequests.clear();
  };

  win.addEventListener("pagehide", stop);

  return {
    get bound() {
      return host.bound;
    },
    get parentOrigin() {
      return boundOrigin;
    },
    get release() {
      return { ...release };
    },
    stop,
  };
}
