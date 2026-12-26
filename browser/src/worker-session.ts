// SPDX-License-Identifier: Apache-2.0
// A session core and the analysis workers that serve it, for a host that owns no page: an
// extension's compute frame, or `createSession` itself.
//
// The worker's lifecycle:
//   - A worker that stops before the release has loaded fails the session ("the worker did not
//     start"). One that stops after it has loaded is ended, what it found is no longer shown, and
//     a new worker loads the bundled release once, without the geometric stage (`plainLoad`); a
//     second stop turns recognition off ("the recognition worker stopped"). A worker that cannot
//     even be made turns it off at once.
//   - When the bundled release fails to load, by either worker, recognition is off for good too:
//     the worker is ended, so its runtime's memory goes with it, and the session is stopped. The
//     core keeps its failed status and error, which the host still reports.
//   - Messages and errors from a worker that was replaced are ignored.
//
// An idle unload (`suspend`, `resume`) is not a crash: the host ends the worker on purpose, the
// restart is not used up, no release is replaced, and `resume` loads exactly the request that was
// in effect (a remote release included, with nothing chosen again). A crash afterwards still gets
// its one restart. A resumed load that fails is not an idle unload's fault either: it takes the
// one restart, on the bundled release, as a crash after ready does (no refusal, no skip-list, no
// new choice); with the restart used up recognition is off. A stage the worker turned off stays
// off for the rest of the session (resume loads the plain request). The request in effect is kept
// only with `keepLoadRequest`.
//
// With `geometricLoad: "pointer"` a worker loads its release without the geometric stage, and the
// stage waits for the host's first `pointed()`: the session sends the worker `load-stage`, once
// per worker, at that call when the release is ready, else as soon as it is. A call kept for a
// release still loading does not outlast `suspend` or `stop`, so a resumed worker waits for a call
// made after `resume`; a restarted worker loads no stage either way.
//
// With `chooseRelease` (remote/choose.ts) the page may run a remote release
// (docs/remote-releases.md, rules 10 to 12). It is tried at most once: when the worker refuses it
// (rule 10), loads another id (rule 11) or never starts, a new worker loads the bundled release
// (the choice's `fallback`, else `loadRequest`) without using up the restart; the refusal is
// skip-listed only as `refusalRecorded` says, another id always is. A remote worker that stops
// after loading restarts once, on the bundled release (rule 12). The card table built for the
// remote release is in effect (`release.table`) only once the worker has confirmed its id.

import type { AnalysisWidth } from "./capture.js";
import { type GeometricScope, type MeasuredPacingOption, resolveGeometricScope, resolveMeasuredPacing, type SessionMode } from "./cadence.js";
import type { GeometricStatus, SpatialStatus, WorkerReply, WorkerRequest } from "./messages.js";
import type { AmbientMode, FrameAnalysis } from "./pipeline.js";
import type { CardTable } from "./remote/card-table.js";
import type { LoadRequest, ReleaseDecision, RemoteReleaseChoice } from "./remote/choose.js";
import { isTrackableRefusal, refusalRecorded, type ReleasePointer } from "./remote/pointer.js";
import { SessionCore, type SessionCoreDeps, type Shown, type ShownHold } from "./session-core.js";
import type { SessionStatus } from "./session.js";

/** The part of a Worker used here. */
export interface WorkerLike {
  postMessage(message: WorkerRequest, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((event: MessageEvent<WorkerReply>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
}

/** How many times a worker that stops after the release has loaded is started again. */
export const WORKER_RESTARTS = 1;

/** The load request without any verification stage: what a restarted worker loads. */
export function plainLoad(request: LoadRequest): LoadRequest {
  const {
    geometricUrl: _url,
    geometricManifestSha256: _sha,
    geometricWatchdog: _watchdog,
    spatialUrl: _sUrl,
    spatialSettingsSha256: _sSettingsSha,
    spatialIndexSha256: _sSha,
    spatialLazy: _sLazy,
    spatialWatchdog: _sWatchdog,
    ...plain
  } = request;
  return plain;
}

/** When the geometric or spatial stage of a load request is loaded: with the release ("start"), or at the
 *  host's first `pointed()` after the release is ready ("pointer"). */
export type GeometricLoad = "start" | "pointer";

/** The load request without the geometric stage, and the stage as its own request: what a worker gets
 *  with `geometricLoad: "pointer"`. Null without a stage. */
function splitStage(request: LoadRequest): { load: LoadRequest; stage: Extract<WorkerRequest, { kind: "load-stage" }> } | null {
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

/** The load request without the spatial stage, and the stage as its own request: what a worker gets
 *  with `spatialLoad: "pointer"`. Null without a spatial stage. */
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

/** The release in effect. */
export interface ReleaseInEffect {
  /** "choosing" while `chooseRelease` decides. */
  source: "remote" | "bundled" | "choosing";
  /** The remote release's id once the worker confirmed it; null otherwise. */
  id: string | null;
  /** Why this source: the choice's reason, "ok", a fallback's reason or "worker-restart". */
  reason: string | null;
  /** The card table of the remote release, once the worker confirmed it; null otherwise. */
  table: CardTable | null;
}

export interface WorkerSessionEnv {
  /** Make an analysis worker (it may throw). */
  createWorker(): WorkerLike;
  /** The bundled release's load request, sent as is. */
  loadRequest: LoadRequest;
  /** The clock, in ms. */
  now(): number;
  mode?: SessionMode;
  /** Measured pacing (`SessionOptions.measuredPacing`); off when absent. */
  measuredPacing?: MeasuredPacingOption;
  /** `SessionOptions.geometricScope`; "all" when absent. */
  geometricScope?: GeometricScope;
  /** When a load request's geometric stage loads: "start" (the default) with the release;
   *  "pointer" at the first `pointed()` (or, for a call while the release loads, once it is ready),
   *  and again after each `resume`.
   *  Until then frames are analyzed without it and its status is not "loading". */
  geometricLoad?: GeometricLoad;
  /** When a load request's zero-OpenCV spatial stage loads: "start" (the default) or "pointer". */
  spatialLoad?: GeometricLoad;
  /** True runs recognition only on the faces at the pointer (`focusGroup`) for 8-16x fewer embeddings. */
  focusOnly?: boolean;
  /** Controls off-pointer ambient recognition (`"off"` | `"boxes"` | `"recognized-idle"`). */
  ambientMode?: AmbientMode;
  /** False skips the Tracker and TemporalGate on hover-only sessions. */
  tracks?: boolean;
  /** Positive luma MAD threshold enabling 8x6 Tile-Max MAD static-frame detector skip. */
  tileMadThreshold?: number;
  /** Hold a shown card through short gaps (`SHOWN_HOLD`); off when absent. */
  hold?: ShownHold;
  /** True: named cards follow their outline (`SessionOptions.rotatedOutlines`). */
  rotatedOutlines?: boolean;
  /** The core's `entryLook` (a look on pointer entry). The core is made once and outlives every
   *  worker, so it holds through a fallback, a restart and an idle resume. Off when absent. */
  entryLook?: boolean;
  /** Keep the load request in effect (a remote release's files included) so that `suspend` can
   *  load it again. Off by default: the request is then not held after the worker has it. */
  keepLoadRequest?: boolean;
  /** Capture the picture now and answer the core with `frame` or `captureFailed`. */
  capture(requestId: number, analysisWidth: AnalysisWidth): void;
  onShown?(card: Shown | null): void;
  onStatus?(status: SessionStatus): void;
  onAnalysis?(analysis: FrameAnalysis): void;
  /** The geometric stage's state changed; also called with off / `worker-restarted` before a
   *  restarted worker loads, so that a restart can be told from the runtime turning the stage off. */
  onGeometricStatus?(status: GeometricStatus): void;
  /** The zero-OpenCV spatial stage's state changed. */
  onSpatialStatus?(status: SpatialStatus): void;
  /** Which release this page loads; absent: the bundled one, at once. A rejection loads the
   *  bundled one, with the reason `unexpected:<error>`. */
  chooseRelease?(hooks: { onDownloading(): void }): Promise<RemoteReleaseChoice>;
  /** Passed to `chooseRelease` as its `onDownloading` hook: a remote release's files are being
   *  fetched. */
  onDownloading?(): void;
  /** A remote release failed in a way that will fail again: do not try it for a while. */
  recordSkip?(pointer: ReleasePointer, reason: string): void;
  /** A remote release refused after `preparing` with a non-deterministic error: track consecutive failures. */
  recordFailure?(pointer: ReleasePointer, reason: string): void;
  /** A remote release confirmed its expected id and became active: clear any prior failure counter. */
  onRemoteReady?(pointer: ReleasePointer): void;
  /** One decision per release chosen or left, for the log line (`decisionLine`). */
  onDecision?(decision: ReleaseDecision): void;
  /** Replaceable for tests (the core's `hoverAt`). */
  hoverAt?: SessionCoreDeps["hoverAt"];
  /** The time of the picture on screen now, when the host can read it (the core's
   *  `mediaTimeNow`). */
  mediaTimeNow?(): number;
  /** The video's playback rate now, when the host can read it (the core's `playbackRate`). */
  playbackRate?(): number;
}

export interface WorkerSession {
  /** Null only while `chooseRelease` decides. */
  readonly core: SessionCore | null;
  /** Recognition is off for good: the bundled release failed to load, the restart was used up, a
   *  worker could not be made, or `stop`. The core's status says why. */
  readonly stopped: boolean;
  readonly restarts: number;
  readonly release: ReleaseInEffect;
  /** Call every `DRIVER_TICK_MS`. */
  tick(): void;
  /** The viewer pointed at the picture. With `geometricLoad: "pointer"`, the first call asks the
   *  worker for the geometric stage: at once when the release is ready, else as soon as it is
   *  (not after `suspend` or `stop`). Otherwise it does nothing. */
  pointed(): void;
  /** The worker was ended by `suspend` and `resume` has not been called. */
  readonly suspended: boolean;
  /** End the worker to give its memory back, keeping the core and the release in effect; false
   *  (nothing done) unless the session is ready, with no remote release still being tried. The
   *  core goes back to loading. Not a restart. */
  suspend(): boolean;
  /** Start a worker again on the load request in effect when `suspend` was called (without the
   *  geometric stage if the worker had turned it off). If that load fails, or the worker stops
   *  while it loads, it is the one restart (bundled release, plain load); with the restart used up
   *  recognition is off. No effect unless suspended. */
  resume(): void;
  /** End the worker and the core. */
  stop(): void;
}

type RemoteChoice = Extract<RemoteReleaseChoice, { source: "remote" }>;

export function createWorkerSession(env: WorkerSessionEnv): WorkerSession {
  // Before `chooseRelease`, which builds the core later: a bad share throws here, to the caller.
  resolveMeasuredPacing(env.measuredPacing);
  resolveGeometricScope(env.geometricScope, env.mode);
  const geometricLoad = env.geometricLoad ?? "start";
  if (geometricLoad !== "start" && geometricLoad !== "pointer") throw new RangeError(`createWorkerSession: geometricLoad must be "start" or "pointer": ${String(geometricLoad)}`);
  const spatialLoad = env.spatialLoad ?? "start";
  if (spatialLoad !== "start" && spatialLoad !== "pointer") throw new RangeError(`createWorkerSession: spatialLoad must be "start" or "pointer": ${String(spatialLoad)}`);
  const stageWithRelease = geometricLoad === "start";
  const spatialWithRelease = spatialLoad === "start";
  let worker: WorkerLike | null = null;
  let core: SessionCore | null = null;
  let restarts = 0;
  let stopped = false;
  /** The remote release the current worker is loading, until it is confirmed or given up on. */
  let trying: RemoteChoice | null = null;
  let sawPreparing = false;
  /** The load request of the worker now running, or of the one `suspend` ended. */
  let requestInEffect: LoadRequest | null = null;
  let suspended = false;
  /** The request `resume` loads: the one in effect, without the stage if the worker ever turned
   *  it off (that holds for the rest of the session). */
  let resumeRequest: LoadRequest | null = null;
  /** The geometric stage was reported off by the worker: off for the rest of the session. */
  let geometricOff = false;
  /** The spatial stage was reported off by the worker: off for the rest of the session. */
  let spatialOff = false;
  /** A resumed worker is loading: its failure is a restart, as a crash after ready is. */
  let resuming = false;
  /** The pointer id of the remote release in effect (for the log line of a restart). */
  let remotePointer: string | null = null;
  /** With `geometricLoad: "pointer"`: the stage the current worker's request carries, until
   *  `pointed()` sends it. */
  let stageWaiting: Extract<WorkerRequest, { kind: "load-stage" }> | null = null;
  /** With `spatialLoad: "pointer"`: the spatial stage request waiting until `pointed()`. */
  let spatialWaiting: Extract<WorkerRequest, { kind: "load-spatial" }> | null = null;
  /** `pointed()` was called while a release loaded: decided when one is ready (a fallback's
   *  request may carry a stage that the release first tried did not). */
  let pointedWhileLoading = false;

  /** Send waiting stage(s) to a worker whose release is ready; false when none can go yet. */
  const sendStage = (): boolean => {
    // Only to the worker that loaded the release now ready; a remote release still tried is not.
    if ((!stageWaiting && !spatialWaiting) || stopped || suspended || trying || !worker || core?.status().state !== "ready") return false;
    const geo = stageWaiting;
    const sp = spatialWaiting;
    stageWaiting = null;
    spatialWaiting = null;
    pointedWhileLoading = false;
    if (geo) worker.postMessage(geo);
    if (sp) worker.postMessage(sp);
    return true;
  };
  const release: ReleaseInEffect = { source: env.chooseRelease ? "choosing" : "bundled", id: null, reason: null, table: null };

  const decision = (d: Pick<ReleaseDecision, "source" | "reason" | "pointer"> & Partial<ReleaseDecision>): void => {
    env.onDecision?.({ reused: 0, downloaded: 0, ms: 0, ...d });
  };

  const makeCore = (request: LoadRequest): SessionCore =>
    new SessionCore(
      {
        now: env.now,
        toWorker: (r, transfer) => worker?.postMessage(r, transfer ?? []),
        capture: env.capture,
        ...(env.onShown ? { onShown: env.onShown } : {}),
        ...(env.onStatus ? { onStatus: env.onStatus } : {}),
        ...(env.onAnalysis ? { onAnalysis: env.onAnalysis } : {}),
        ...(env.onGeometricStatus ? { onGeometricStatus: env.onGeometricStatus } : {}),
        ...(env.onSpatialStatus ? { onSpatialStatus: env.onSpatialStatus } : {}),
        ...(env.hoverAt ? { hoverAt: env.hoverAt } : {}),
        ...(env.mediaTimeNow ? { mediaTimeNow: env.mediaTimeNow } : {}),
        ...(env.playbackRate ? { playbackRate: env.playbackRate } : {}),
      },
      {
        ...(env.mode ? { mode: env.mode } : {}),
        ...(env.measuredPacing ? { measuredPacing: env.measuredPacing } : {}),
        ...(env.hold ? { hold: env.hold } : {}),
        ...(env.rotatedOutlines ? { rotatedOutlines: true } : {}),
        ...(env.entryLook !== undefined ? { entryLook: env.entryLook } : {}),
        ...(env.geometricScope === "focus" ? { geometricScope: "focus" as const } : {}),
        ...(env.focusOnly !== undefined ? { focusOnly: env.focusOnly } : {}),
        ...(env.ambientMode !== undefined ? { ambientMode: env.ambientMode } : {}),
        ...(env.tracks !== undefined ? { tracks: env.tracks } : {}),
        ...(env.tileMadThreshold !== undefined ? { tileMadThreshold: env.tileMadThreshold } : {}),
        geometric: stageWithRelease && request.geometricUrl !== undefined,
        spatial: spatialWithRelease && request.spatialUrl !== undefined,
      },
    );

  const onReply = (reply: WorkerReply): void => {
    if (stopped || !core) return;
    if (trying && reply.kind === "release-progress" && reply.phase === "preparing") sawPreparing = true;
    if (reply.kind === "geometric-status" && reply.state === "off") geometricOff = true;
    if (reply.kind === "spatial-status" && reply.state === "off") spatialOff = true;
    if (reply.kind === "release-status") {
      // Only the answer to a load in progress: a late one changes nothing once loaded or failed.
      if (core.status().state !== "loading") return;
      if (trying && !onRemoteStatus(reply)) return;
      if (resuming) {
        resuming = false;
        // A resumed load that fails costs the one restart, on the bundled release (rule 12); it
        // is no refusal: nothing is skip-listed and nothing is chosen again.
        if (!reply.ok && restartOnBundled()) return;
      }
    }
    // The bundled release did not load (a remote one falls back above, and never gets here): off
    // before the core publishes its failed status, so a host that reads `stopped` then sees it.
    if (reply.kind === "release-status" && !reply.ok) turnOff();
    core.fromWorker(reply);
    if (reply.kind === "release-status" && pointedWhileLoading) {
      sendStage();
      // Decided once a release is ready (or failed): a later stage needs a later pointer.
      if (core.status().state !== "loading") pointedWhileLoading = false;
    }
  };

  /** Recognition is off for good: the worker is ended and the session stopped. The caller then
   *  fails the core, which keeps its status and error. */
  const turnOff = (): void => {
    stopped = true;
    trying = null;
    worker?.terminate();
    worker = null;
  };

  /** The worker's verdict on a remote release. True: pass it on to the core. */
  const onRemoteStatus = (reply: Extract<WorkerReply, { kind: "release-status" }>): boolean => {
    const t = trying!;
    if (reply.ok && reply.release?.id === t.pointer.id) {
      trying = null;
      remotePointer = t.pointer.id;
      release.source = "remote";
      release.id = t.pointer.id;
      release.reason = "ok";
      release.table = t.facts;
      env.onRemoteReady?.(t.pointer);
      decision({ source: "remote", reason: "ok", pointer: t.pointer.id, reused: t.reused, downloaded: t.downloaded, ms: t.ms });
      return true;
    }
    if (reply.ok) {
      env.recordSkip?.(t.pointer, "id-mismatch");
      fallBack("id-mismatch");
      return false;
    }
    const why = reply.error ?? "no reason given";
    if (refusalRecorded(why, sawPreparing, { requiresWebGpu: t.pointer.requiresWebGpu === true })) {
      env.recordSkip?.(t.pointer, `runtime:${why.slice(0, 120)}`);
    } else if (sawPreparing && isTrackableRefusal(why)) {
      env.recordFailure?.(t.pointer, why);
    }
    fallBack(`runtime:${why}`);
    return false;
  };

  /** Fall back to the bundled release: a planned replacement, not a restart. */
  const fallBack = (reason: string): void => {
    const t = trying!;
    trying = null;
    worker?.terminate();
    release.source = "bundled";
    release.id = null;
    release.reason = reason;
    release.table = null;
    decision({ source: "bundled", reason, pointer: t.pointer.id, reused: t.reused, downloaded: t.downloaded, ms: t.ms });
    const request = t.fallback ?? env.loadRequest;
    // The stage's status and the load's progress follow the request now loading.
    core?.reloading({
      geometric: stageWithRelease && request.geometricUrl !== undefined,
      spatial: spatialWithRelease && request.spatialUrl !== undefined,
    });
    startOrFail(request);
  };

  /** The one restart: true when it was made (the worker is ended, a new one loads the plain
   *  bundled request), false when it is already used. */
  const restartOnBundled = (): boolean => {
    if (restarts >= WORKER_RESTARTS || !core) return false;
    restarts += 1;
    worker?.terminate();
    // Shown cleared, the stage reported off, status loading: then the new worker.
    core.workerStopped({ restart: true });
    // The one restart always loads the bundled release (rule 12): the remote one is not tried
    // again in this page.
    if (release.source === "remote") {
      release.source = "bundled";
      release.id = null;
      release.reason = "worker-restart";
      release.table = null;
      decision({ source: "bundled", reason: "worker-restart", pointer: remotePointer });
    }
    // A restarted worker gets the plain load: the stage is not tried again in this page.
    startOrFail(plainLoad(env.loadRequest));
    return true;
  };

  const onWorkerError = (event: ErrorEvent): void => {
    if (stopped || !core) return;
    const state = core.status().state;
    if (state === "failed" || state === "stopped") return;
    const reason = event.message || "see the console";
    if (trying) {
      // A remote release whose worker never started (or stopped while loading) falls back as a
      // refusal would; `refusalRecorded` leaves it off the skip-list.
      onRemoteStatus({ kind: "release-status", ok: false, error: `the worker did not start (${reason})`, release: null, cards: [] });
      return;
    }
    worker?.terminate();
    if (resuming) {
      resuming = false;
      if (restartOnBundled()) return;
    } else if (state === "loading" && restarts === 0) {
      turnOff();
      core.workerStopped({ error: `the worker did not start (${reason})` });
      return;
    }
    if (restarts < WORKER_RESTARTS) {
      restartOnBundled();
      return;
    }
    stopped = true;
    core.workerStopped({ error: `the recognition worker stopped (${reason})` });
  };

  const startWorker = (request: LoadRequest): void => {
    stageWaiting = null;
    spatialWaiting = null;
    const w = env.createWorker();
    if (env.keepLoadRequest) requestInEffect = request;
    // The request in effect keeps its stages: a resume splits them again.
    let toSend = request;
    const geoSplit = stageWithRelease ? null : splitStage(toSend);
    if (geoSplit) {
      toSend = geoSplit.load;
      stageWaiting = geoSplit.stage;
    }
    const spSplit = spatialWithRelease ? null : splitSpatial(toSend);
    if (spSplit) {
      toSend = spSplit.load;
      spatialWaiting = spSplit.stage;
    }
    w.onmessage = (event) => {
      if (w === worker) onReply(event.data);
    };
    w.onerror = (event) => {
      if (w === worker) onWorkerError(event);
    };
    worker = w;
    w.postMessage(toSend);
  };

  /** A worker that cannot even be made: recognition is off for this page, as when a load fails. */
  const startOrFail = (request: LoadRequest): void => {
    core ??= makeCore(request);
    try {
      startWorker(request);
    } catch (error) {
      worker = null;
      trying = null;
      stopped = true;
      core.workerStopped({ error: `the recognition worker could not start (${String(error)})` });
    }
  };

  if (!env.chooseRelease) {
    startOrFail(env.loadRequest);
  } else {
    void env
      .chooseRelease({ onDownloading: () => env.onDownloading?.() })
      .catch((error: unknown): RemoteReleaseChoice => ({ source: "bundled", reason: `unexpected:${String(error)}`, pointer: null, downloaded: 0, ms: 0 }))
      .then((choice) => {
        if (stopped) return;
        if (choice.source === "remote") {
          trying = choice;
          sawPreparing = false;
          startOrFail(choice.request);
          return;
        }
        release.source = "bundled";
        release.reason = choice.reason;
        decision({ source: "bundled", reason: choice.reason, pointer: choice.pointer?.id ?? null, downloaded: choice.downloaded, ms: choice.ms });
        startOrFail(choice.request ?? env.loadRequest);
      });
  }

  return {
    get core() {
      return core;
    },
    get stopped() {
      return stopped;
    },
    get restarts() {
      return restarts;
    },
    get release() {
      return { ...release };
    },
    get suspended() {
      return suspended;
    },
    tick() {
      if (!stopped && !suspended) core?.tick();
    },
    pointed() {
      if ((stageWithRelease && spatialWithRelease) || sendStage() || stopped || suspended) return;
      // Kept even when no stage waits yet: a fallback may bring one.
      if (core?.status().state === "loading") pointedWhileLoading = true;
    },
    suspend() {
      if (stopped || suspended || trying || !worker || !requestInEffect || core?.status().state !== "ready") return false;
      suspended = true;
      pointedWhileLoading = false;
      let nextResume = requestInEffect;
      if (geometricOff) {
        const { geometricUrl: _u, geometricManifestSha256: _s, geometricWatchdog: _w, ...rest } = nextResume;
        nextResume = rest;
      }
      if (spatialOff) {
        const { spatialUrl: _u, spatialSettingsSha256: _ss, spatialIndexSha256: _s, spatialLazy: _l, spatialWatchdog: _w, ...rest } = nextResume;
        nextResume = rest;
      }
      resumeRequest = nextResume;
      const ended = worker;
      worker = null;
      ended.terminate();
      core.workerStopped({ idle: true });
      return true;
    },
    resume() {
      if (stopped || !suspended || !resumeRequest) return;
      suspended = false;
      resuming = true;
      // The stage(s) load again with the request (or, with "pointer", at the next pointer once
      // ready), or stay off.
      const reloadGeo = stageWithRelease && resumeRequest.geometricUrl !== undefined;
      const reloadSp = spatialWithRelease && resumeRequest.spatialUrl !== undefined;
      if (reloadGeo || reloadSp) core?.reloading({ geometric: reloadGeo, spatial: reloadSp });
      startOrFail(resumeRequest);
    },
    stop() {
      stopped = true;
      pointedWhileLoading = false;
      trying = null;
      worker?.terminate();
      worker = null;
      core?.stop();
    },
  };
}
