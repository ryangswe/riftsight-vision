// SPDX-License-Identifier: Apache-2.0
// The messages between a page and the analysis worker.
//
// The page sends frames; the worker answers each with what it found. Pixels go in and numbers
// come out: a frame never leaves the worker, and the worker never opens a connection other
// than to fetch the release it was told to load. A release given as files (the load request's
// `files`) is read from them, and nothing is fetched for it.

import type { IdentityRule } from "./identity.js";
import type { LoadTimings } from "./load.js";
import type { AmbientMode, FrameAnalysis } from "./pipeline.js";
import type { ExecutionProvider } from "./providers.js";
import type { AcceptRule, AllowlistMode } from "./recognizer.js";
import type { TiltedRetrySettings } from "./tilt.js";

/**
 * What a frame request was taken from. The worker echoes it unchanged on the reply and never
 * interprets it; the session uses it to decide whether the reply still describes the picture
 * on screen (frame-scheduler.ts `replyRejection`).
 */
export interface FrameEnvelope {
  /** The session's request number, strictly increasing. */
  requestId: number;
  /** Media time of the captured picture, in seconds. */
  mediaTimeSec: number;
  /** Raised on every seek, new source and detected cut: a reply from an older generation
   *  describes a picture that is gone. */
  generation: number;
  /** Which source the frame came from: it changes when the element is given another file. */
  videoKey: string;
}

/** What the worker reports once a release has loaded, or failed to. */
export interface ReleaseStatus {
  kind: "release-status";
  ok: boolean;
  /** Why nothing loaded. A release is all-or-nothing: with a reason set, no frame is analyzed. */
  error: string | null;
  /** The release in effect; null when none loaded. */
  release: {
    id: string;
    game: string;
    locale: string;
    detector: { version: string; ep: ExecutionProvider };
    recognizer: { version: string; ep: ExecutionProvider };
    bankCards: number;
    catalogCards: number;
    /** The identity rule the release states: which catalog entries count as the same card. */
    identityLevel: IdentityRule;
    /** The detector's operating point and the smallest crop, as the release states them. */
    decode: { threshold: number; nmsIou: number; maxProposals: number; minCropPx: number };
    /** The accept rule, as the release states it. */
    accept: AcceptRule;
    hoverSelection: string;
    hoverMaxAgeMs: number;
    analysisWidth: { min: number; max: number };
    ortWeb: string;
    /** Where the load's time went, in whole ms (`LoadTimings` in load.ts). Measured, never
     *  used to decide anything; absent from a worker older than 0.7.0. */
    loadTimings?: LoadTimings;
    /** The release's tilted retry settings, or null when it does not turn the retry on; absent
     *  from a worker older than 0.8.0. */
    tiltedRetry?: TiltedRetrySettings | null;
  } | null;
  /** Card id to name and image path (null for a card without art), from the release's catalog;
   *  empty when none loaded. */
  cards: Array<{ id: string; name: string; art: string | null }>;
}

/**
 * The address under which a release given as files is read (the load request's `files`). A
 * file's address is this base and its path relative to the release document's folder; it is only
 * ever looked up among the files given, never fetched. A `file:` base, since every browser
 * resolves a relative path against it the same way.
 */
export const RELEASE_FILES_BASE = "file:///";

/** The key of a file among a release's files: its path relative to the release document's folder,
 *  resolved as the loader resolves it (a `./` segment dropped, as the URL parser does). */
export function releaseFileKey(path: string): string {
  const key = new URL(path, RELEASE_FILES_BASE).href.slice(RELEASE_FILES_BASE.length);
  try {
    return decodeURIComponent(key);
  } catch {
    // A lone `%` is kept as written, on both sides.
    return key;
  }
}

export type WorkerRequest =
  | { kind: "ping" }
  /** Load a release. `wasmPaths` is the folder that holds ONNX Runtime's `.wasm` files (default:
   *  the folder of the worker script); `providers`, when given, replaces the release's list of
   *  execution providers. A second load is ignored. */
  | {
      kind: "load";
      /** The release document's address; with `files`, its path among them (`release.json`). */
      releaseUrl: string;
      /** The release's files, by path relative to the release document's folder
       *  (`releaseFileKey`), when they come from the page and not from a server: a folder the
       *  visitor chose. Nothing is then fetched for the release; each file is checked against the
       *  size and SHA-256 the document pins, as a fetched one is. */
      files?: Record<string, Blob>;
      wasmPaths?: string | { mjs?: string; wasm?: string };
      providers?: ExecutionProvider[];
      /** The geometric stage's settings document (it names the packed index). When given, the
       *  stage loads after the release and joins between frames; until then, and whenever it
       *  cannot run, frames are analyzed without it. */
      geometricUrl?: string;
      /** Ask the geometric stage for its debug record of every crop (geometric/debug.ts), which
       *  each verified face then carries in `geometric.debug`. For a scoring run; it decides
       *  nothing. */
      geometricDebug?: boolean;
      /** The SHA-256 the packed index's manifest.json must have. When given, a manifest with
       *  other bytes is refused and the stage is off: the manifest, and through it every shard,
       *  is pinned. */
      geometricManifestSha256?: string;
      /** False turns the geometric watchdog off (default: on). For a scoring run, which measures
       *  the stage on every frame and times it separately; a session that shows cards keeps it. */
      geometricWatchdog?: boolean;
      /** False turns the tilted retry's watchdog off (default: on), as `geometricWatchdog` does
       *  for the stage. */
      tiltedWatchdog?: boolean;
      /** Zero-OpenCV `spatial.bin` or `spatial.json` URL for mid-layer spatial-patch verification.
       *  Requires no WebGPU and no OpenCV.js; loads after the release and joins between frames. */
      spatialUrl?: string;
      /** Expected SHA-256 of the `spatial.json` settings document when `spatialUrl` names a JSON settings file. */
      spatialSettingsSha256?: string;
      /** Expected SHA-256 of `spatial.bin` (verified on eager fetches and 200 OK Range fallbacks). */
      spatialIndexSha256?: string;
      /** True (default for HTTP URLs) uses HTTP 206 Range slicing; false fetches eagerly. */
      spatialLazy?: boolean;
      /** False turns the spatial stage watchdog off (default: on). */
      spatialWatchdog?: boolean;
    }
  /** Load the geometric stage now, on a release this worker loaded without one (the session's
   *  `geometricLoad: "pointer"`). The fields are those of `load`; the load's `geometricWatchdog`
   *  applies. It then loads and joins between frames as one asked for by `load` does: a frame in
   *  flight is answered without it. Ignored before the release has loaded, when a stage was
   *  already asked for, and once the stage is off. */
  | {
      kind: "load-stage";
      geometricUrl: string;
      geometricDebug?: boolean;
      geometricManifestSha256?: string;
    }
  /** Load the zero-OpenCV spatial stage now on an already-loaded release (`spatialLoad: "pointer"`). */
  | {
      kind: "load-spatial";
      spatialUrl: string;
      spatialSettingsSha256?: string;
      spatialIndexSha256?: string;
      spatialLazy?: boolean;
    }
  | {
      kind: "frame";
      /** The picture, already at analysis size (capture.ts). The worker closes it. */
      bitmap: ImageBitmap;
      /** Time of the picture in the video, in seconds. */
      videoTimeSec: number;
      envelope: FrameEnvelope;
      /** False skips the release's tilted retry on this frame (default: it runs). */
      tilted?: boolean;
      /** A point in the analyzed frame's pixels, such as the pointer: the tilted retry takes the
       *  faces whose box holds it first. */
      focus?: { x: number; y: number } | null;
      /** "focus": the geometric stage verifies only the faces at `focus` and those overlapping them (null: none), and a
       *  face it applies to and did not verify is not named (pipeline.ts `AnalyzeOptions`).
       *  Absent: every face. */
      geometricScope?: "focus";
      /** True: named cards on this frame follow their outline (pipeline.ts `AnalyzeOptions`).
       *  Default false. */
      rotatedOutlines?: boolean;
      /** The request number of the newest frame the worker analyzed, when this picture is a
       *  repeat of that one (same video time, nothing unverified in its result). The worker
       *  feeds that frame's detections to the tracker and the gate again instead of analyzing,
       *  and only while nothing that changes an answer happened since; otherwise it analyzes
       *  this picture. The reply's analysis then has `reused: true`. */
      reuseOf?: number;
      /** True runs recognition only on `focusGroup(faces, focus)` (pipeline.ts `AnalyzeOptions`). */
      focusOnly?: boolean;
      /** Controls off-pointer ambient recognition (`"off"` | `"boxes"` | `"recognized-idle"`). */
      ambientMode?: AmbientMode;
      /** False skips the Tracker and TemporalGate (`tracks` returns `{ shown: false, cards: [] }`). */
      tracks?: boolean;
      /** Positive luma MAD threshold enabling 8x6 Tile-Max MAD static-frame skip before detector. */
      tileMadThreshold?: number;
      /** Override forward seek discontinuity threshold in seconds. */
      discontinuityForwardSec?: number;
      /** Optional candidate-set restriction or soft prior (card IDs). */
      allowlist?: readonly string[];
      expandIdentityGroups?: boolean;
      allowlistMode?: AllowlistMode;
      allowlistBoost?: number;
      /** When > 0, populate `FaceResult.topK` with top-K distinct-identity candidates. */
      topK?: number;
      /** Normalized `[0..1]` overlay/facecam exclusion rects filtered before recognition. */
      excludeRects?: ReadonlyArray<{ x: number; y: number; width: number; height: number }>;
      /** Minimum fraction of a face box's area intersecting an `excludeRect` to exclude it. */
      excludeOverlap?: number;
      /** When true, attach detector boxes dropped by `minCropPx` or `excludeRects` to `FrameAnalysis.droppedBoxes`. */
      includeDroppedBoxes?: boolean;
    }
  /** Zero-detector lazy hover query against the worker's latest cached frame and detector boxes. */
  | {
      kind: "hover-cached";
      videoTimeSec: number;
      envelope: FrameEnvelope;
      focus: { x: number; y: number } | null;
      tilted?: boolean;
      geometricScope?: "focus";
      rotatedOutlines?: boolean;
      ambientMode?: AmbientMode;
      tracks?: boolean;
      allowlist?: readonly string[];
      expandIdentityGroups?: boolean;
      allowlistMode?: AllowlistMode;
      allowlistBoost?: number;
      topK?: number;
      includeDroppedBoxes?: boolean;
    }
  /** Phase-2 incremental ambient recognition slice (`ambientMode: "recognized-idle"`). */
  | {
      kind: "ambient-step";
      videoTimeSec: number;
      envelope: FrameEnvelope;
      maxFaces?: number;
    };

/** A frame result's `error` when the frame arrived while another was still being analyzed. */
export const BUSY_ERROR = "busy";
/** The start of a frame result's `error` when the analysis threw (a model or GPU error):
 *  `analysis-failed: <message>`. */
export const ANALYSIS_FAILED = "analysis-failed";

/** The worker's answer to one frame. Every frame gets one. */
export interface FrameResult {
  kind: "frame-result";
  /** The request's envelope, echoed unchanged. */
  envelope: FrameEnvelope;
  /** Set when the frame was not analyzed (nothing is loaded, the analysis threw, or another
   *  analysis was still running). `analysis` is then null and nothing is shown. */
  error?: string;
  videoTimeSec: number;
  /** Size of the analyzed frame, in pixels. */
  width: number;
  height: number;
  /** Time the worker spent on the frame: reading the pixels back and analyzing them, in ms. */
  workerMs: number;
  analysis: FrameAnalysis | null;
}

/**
 * The geometric stage's state, reported when it changes: `loading` while its parts load,
 * `ready` once frames are verified with it, `off` when it does not run (this browser lacks
 * WebGPU, it failed to load, it failed during a frame, its GPU device was lost, or the watchdog
 * turned it off; the last three for the rest of the session). `reason` says why it is off;
 * `bytes` is the size of the descriptor index once loaded; `note`, with `ready`, warns that the
 * index was taken by another OpenCV version than the one running (keypoints may differ).
 */
export interface GeometricStatus {
  kind: "geometric-status";
  state: "loading" | "ready" | "off";
  reason: string | null;
  bytes: number | null;
  note?: string | null;
}

/** Where the load of the release is, sent while it loads (`LoadProgress` in load.ts): downloading
 *  the files it pins (`bytes`: their sum, null until the release document is read), or preparing
 *  the models. A release-status reply ends it. */
export interface ReleaseProgress {
  kind: "release-progress";
  phase: "downloading" | "preparing";
  bytes: number | null;
}

/** The tilted retry was turned off for the rest of the session: it failed during a frame (that
 *  frame was answered without it), or the watchdog found it over the release's `budgetMs` of a
 *  frame on two frames in a row. Sent once. */
export interface TiltedStatus {
  kind: "tilted-status";
  state: "off";
  reason: string;
}

/** The zero-OpenCV spatial stage's state: `loading`, `ready`, or `off`. */
export interface SpatialStatus {
  kind: "spatial-status";
  state: "loading" | "ready" | "off";
  reason: string | null;
  bytes: number | null;
  mode?: "range" | "eager" | null;
}

export type WorkerReply = { kind: "pong" } | ReleaseStatus | ReleaseProgress | FrameResult | GeometricStatus | SpatialStatus | TiltedStatus;
