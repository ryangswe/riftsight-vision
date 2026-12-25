// SPDX-License-Identifier: Apache-2.0
// From a frame to boxes, names and two layers. In Python: cardvision/infer/pipeline.py.
//
// One `analyze` call, in a fixed order, because the accept rule was calibrated on crops made
// exactly this way:
//   1. the detector runs once on the analysis frame (capture.ts brings a picture to that size);
//   2. a detection whose crop would be under the minimum size on either side is dropped;
//   3. each remaining box is clipped to the frame: this is the reported box;
//   4. a face is cut out with the truncation convention and recognized (recognition.ts); a
//      back is reported and never cropped;
//   5. two layers are built from the result:
//      - the hover layer: this frame's own looks, no history (hover-layer.ts). It is what a
//        tooltip answers from.
//      - the track layer: the tracker's cards with pooled identities (tracker.ts), shown only
//        while the temporal gate holds (temporal-gate.ts). It is for steady outlines.
//
// A pipeline holds state between frames (the tracker, the gate, the hover ids), so it expects
// the frames of one video in order, one at a time. `reset` forgets that state.

import type { AABB, Candidate, Quad } from "./boxes.js";
import type { EmbeddingBank } from "./bank.js";
import { CropDiffCache, cropSignature16, DEFAULT_CROP_DIFF_THRESHOLD } from "./crop-diff.js";
import { clipToFrame, DEFAULT_MIN_CROP_PX, FACE_CLASS, HAND_CLASS, splitByClass, validBox } from "./detector/decode.js";
import type { Frame, FrameDetector } from "./detector/detector.js";
import type { BatchEmbedder } from "./embedder.js";
import type { GeometricEvidence } from "./geometric/fusion.js";
import type { GeometricStage } from "./geometric/stage.js";
import type { LayerCard, StageSize } from "./hover-geometry.js";
import {
  DEFAULT_HOVER_SELECTION,
  hoverEntriesToCards,
  HoverIdAssigner,
  type HoverSelection,
  selectHoverLayer,
} from "./hover-layer.js";
export { hoverAt, hoverCardsOf } from "./hover-at.js";
import { type IdentityDisplay, type IdentityGroups, IdentityMap } from "./identity.js";
import { focusGroup, keepAfterNms, nmsPreOrder, recognizeFrame, type Orientation, type ScoredFrame, type ScoredProposal, type TiltedEvidence } from "./recognition.js";
import { type AcceptRule, type AllowlistMode, type AllowlistOptions, DEFAULT_ACCEPT, EmbeddingRecognizer, type TopKCandidate } from "./recognizer.js";
import { type SceneContext, toLayerCards } from "./scene.js";
import type { OccluderRegion } from "./spatial/mask.js";
import type { SpatialStage } from "./spatial/stage.js";
import { CONFIRM_FRAMES, TemporalGate } from "./temporal-gate.js";
import { TileMadGate } from "./tile-mad.js";
import type { TiltedRetrySettings } from "./tilt.js";
import { type Detection, Tracker } from "./tracker.js";

/** How off-pointer ambient outlines are populated:
 *  - `"off"`: tooltip only (default in toolkit).
 *  - `"boxes"`: draw ambient outlines from detector face boxes with zero off-pointer embeddings.
 *  - `"recognized-idle"`: Phase-1 publishes focus-only tooltip immediately; Phase-2 incrementally
 *    recognizes remaining faces via `stepAmbientIdle()` using a 16x16 crop-diff cache. */
export type AmbientMode = "off" | "boxes" | "recognized-idle";

/** What the recognizer concluded about one face. */
export interface FaceResult {
  /** The chosen look's best bank row: its card id and name, whether or not it was accepted. */
  topId: string;
  topName: string | null;
  /** The chosen look's score. */
  similarity: number;
  /** The chosen look's margin over the best differently named card. */
  margin: number;
  /** The chosen orientation: 0 upright, k quarter turns counter-clockwise. */
  look: Orientation;
  /** Whether the three turned looks were computed. */
  retried: boolean;
  /** Whether the score reaches tau. */
  tauPassed: boolean;
  /** Whether the accept rule passed: whether a card is named. */
  accepted: boolean;
  /** The card id and name when a card is named, else null. */
  cardId: string | null;
  name: string | null;
  /** Whether the box is among those that reach tau and survive the suppression (the members of
   *  the "accepted-nms" hover selection, and, without a geometric stage, the tracker's input;
   *  with one, the tracker is given the cosine looks that would be kept without it). */
  kept: boolean;
  /** True on a face the geometric stage applies to that was not verified on this frame
   *  (`geometricScope: "focus"`): it is not named, whatever its cosine look. Absent otherwise. */
  unverified?: true;
  /** True on a face the tilted retry would have tried but its cap (`maxFacesPerFrame`) left out
   *  on this frame. In focus scope a pointer moving onto it asks for a look there, which retries
   *  the pointer's faces with no cap. Absent otherwise. */
  tiltedSkipped?: true;
  /** With a geometric stage that ran on this face: what it found and what the embedding alone
   *  answered (Python: `GeometricOutcome.to_json`). The fields above are the fused look's. */
  geometric?: GeometricEvidence;
  /** With the tilted retry, on a face it was tried on: the tilt, the rectangle that named the
   *  card (or none: `scale` null) and the answer before it (Python: `TiltedOutcome.to_json`).
   *  When a rectangle named the card, the fields above are its look's. */
  tilted?: TiltedEvidence;
  /** Optional top-K distinct-identity candidates when `AnalyzeOptions.topK` > 0. */
  topK?: readonly TopKCandidate[];
}

/** One detected card of a frame. */
export interface BoxResult {
  /** `[x, y, width, height]` in pixels of the analyzed frame, clipped to the frame. */
  box: [number, number, number, number];
  /** The detector's score. */
  score: number;
  /** The detector's class index and its name. */
  cls: number;
  className: string;
  /** The recognizer's conclusion, for a face; null for any other class. */
  face: FaceResult | null;
  /** Predicted 4-corner quad in analysis-frame pixels when the detector outputs quads. */
  quad?: Quad;
}

/** Why a raw detector box was dropped before recognition. */
export type DroppedBoxReason = "excluded_rect" | "too_small";

/** One raw detector box dropped before recognition (only populated when `AnalyzeOptions.includeDroppedBoxes` is true). */
export interface DroppedBoxResult {
  /** `[x, y, width, height]` in pixels of the analyzed frame, clipped to the frame. */
  box: [number, number, number, number];
  /** The detector's score. */
  score: number;
  /** The detector's class index and its name. */
  cls: number;
  className: string;
  /** Why this box did not enter recognition. */
  reason: DroppedBoxReason;
  /** Predicted 4-corner quad in analysis-frame pixels when the detector outputs quads. */
  quad?: Quad;
}

/** Everything found in one analyzed frame. Plain data: it can be sent between threads. */
export interface FrameAnalysis {
  /** Size of the analyzed frame, in pixels. */
  frame: StageSize;
  /** The valid detections, best detector score first. */
  boxes: BoxResult[];
  /** Detector boxes dropped before recognition (`too_small` or `excluded_rect`); present only
   *  when `AnalyzeOptions.includeDroppedBoxes` is true. */
  droppedBoxes?: readonly DroppedBoxResult[];
  /** The hover layer under the release's selection, bottom of the stack first. */
  hover: { selection: HoverSelection; cards: LayerCard[] };
  /** The track layer. `cards` is empty while `shown` is false. */
  tracks: { shown: boolean; cards: LayerCard[] };
  /** The picture was not continuous with the previous one: the state between frames was reset
   *  before this frame was analyzed. */
  discontinuity: boolean;
  /** How many faces had their turned looks computed, and how many embeddings were computed. */
  retried: number;
  embeddings: number;
  /** True when this is not a new analysis: the previous frame's detections were fed to the
   *  tracker and the temporal gate again (`Pipeline.reuse`). `tracks` and `timings` are new,
   *  `discontinuity` is false, `retried` and `embeddings` are 0; every other field is the
   *  previous analysis's. Absent on an analyzed frame. */
  reused?: true;
  /** True when 8x6 Tile-Max MAD determined the picture was static and skipped running the detector. */
  staticSkipped?: true;
  /** Number of off-pointer faces awaiting Phase-2 `stepAmbientIdle()` when `ambientMode === "recognized-idle"`. */
  pendingAmbient?: number;
  /** Where the time went, in ms. `geometricMs`, `spatialMs` and `tiltedMs`, parts of `recognizeMs`, are
   *  there only while those stages or retries run. */
  timings: { detectorMs: number; recognizeMs: number; analyzeMs: number; geometricMs?: number; spatialMs?: number; tiltedMs?: number };
}

/** What a caller says about one frame (`Pipeline.analyze`). */
export interface AnalyzeOptions {
  /** False skips the tilted retry on this frame: the caller's own condition, such as the kind
   *  of footage. Default true. */
  tilted?: boolean;
  /** A point in the frame's pixels, such as the pointer: the tilted retry takes the faces whose
   *  box holds it first. */
  focus?: { x: number; y: number } | null;
  /** "focus" verifies with the geometric stage only the faces whose box holds `focus`
   *  and those joined to them by overlapping boxes (recognition.ts `focusGroup`), and names no
   *  face the stage applies to and did not verify; no `focus` then means no face is verified. Default "all": every face the stage applies to. */
  geometricScope?: "all" | "focus";
  /** True gives each named card on this frame its outline (tilt.ts `outlineRect`): `rotation`,
   *  `localWidth` and `localHeight` follow a tilted card, `bounds` stays the box. Default false:
   *  every card's outline is its box, as before. */
  rotatedOutlines?: boolean;
  /** True runs the recognizer ONLY on `focusGroup(faces, focus)`, leaving other faces as
   *  unverified box placeholders (100% mathematically equivalent hover answer at `focus`, 8-16x
   *  fewer embeddings). Default false for backward compatibility with full-frame callers. */
  focusOnly?: boolean;
  /** Controls off-pointer ambient recognition (`"off"` | `"boxes"` | `"recognized-idle"`).
   *  `"recognized-idle"` implies Phase-1 focus-only recognition and queues remaining faces for
   *  incremental `stepAmbientIdle()` passes. Default `"off"`. */
  ambientMode?: AmbientMode;
  /** False skips the `Tracker` and `TemporalGate` (`tracks` returns `{ shown: false, cards: [] }`).
   *  Default true for backward compatibility. */
  tracks?: boolean;
  /** Positive luma MAD threshold (0..255) enabling 8x6 Tile-Max MAD static-frame detection
   *  to skip re-running `detector.propose()` when the picture has not changed. Off when absent/0. */
  tileMadThreshold?: number;
  /** Forward video-time jump (seconds) treated as a seek discontinuity. Defaults to the
   *  pipeline's `discontinuityForwardSec` (`DISCONTINUITY_FORWARD_SEC = 5`). */
  discontinuityForwardSec?: number;
  /** Optional candidate-set restriction or soft prior (card IDs). */
  allowlist?: ReadonlySet<string> | readonly string[];
  /** Expand allowlist card IDs across all printings sharing an identity group. Default `true`. */
  expandIdentityGroups?: boolean;
  /** `"filter"` restricts scoring strictly to allowed rows; `"boost"` adds `allowlistBoost`. Default `"filter"`. */
  allowlistMode?: AllowlistMode;
  /** Additive score prior used when `allowlistMode === "boost"`. Default `0.06`. */
  allowlistBoost?: number;
  /** When > 0, populate `FaceResult.topK` with the top-K distinct-identity candidates per face. */
  topK?: number;
  /** Normalized `[0..1]` overlay/facecam exclusion rects: faces overlapping by `>= excludeOverlap`
   *  are skipped before recognition to avoid self-detection loops and wasted embeddings. */
  excludeRects?: ReadonlyArray<{ x: number; y: number; width: number; height: number }>;
  /** Minimum fraction of a face box's area intersecting an `excludeRect` to exclude it. Default `0.5`. */
  excludeOverlap?: number;
  /** True reuses the 16x16 crop-diff cache across non-static frames to skip re-embedding unchanged
   *  card boxes (used by `CardAppearanceScanner` for broadcast & VOD scanning). Default `false`. */
  reuseCropDiff?: boolean;
  /** When true, attach detector boxes dropped by `minCropPx` or `excludeRects` to
   *  `FrameAnalysis.droppedBoxes` for debug inspection. Default `false`. */
  includeDroppedBoxes?: boolean;
}

export interface PipelineOptions {
  detector: FrameDetector;
  embedder: BatchEmbedder;
  bank: EmbeddingBank;
  accept?: AcceptRule;
  identityGroups?: IdentityGroups | null;
  identityDisplay?: IdentityDisplay;
  /** Card id to name, from the catalog. Every bank id should be in it. */
  names: ReadonlyMap<string, string>;
  hoverSelection?: HoverSelection;
  /** Names of the detector's classes, by class index. */
  classNames?: readonly string[];
  faceClass?: number;
  minCropPx?: number;
  /** A clock in ms, for the timings. */
  now?: () => number;
  /** The optional geometric stage (geometric/stage.ts). Without it the pipeline is exactly what
   *  it was before the stage existed. `setGeometric` sets or removes it between frames. */
  geometric?: GeometricStage | null;
  /** Optional zero-OpenCV mid-layer spatial verification stage (`spatial.bin`, spatial/stage.ts).
   *  `setSpatial` sets or removes it between frames. */
  spatial?: SpatialStage | null;
  /** The release's `tiltedRetry` settings (tilt.ts), or null: the retry is off. `setTiltedRetry`
   *  turns it off between frames. */
  tiltedRetry?: TiltedRetrySettings | null;
  /** Forward discontinuity threshold in seconds (default `DISCONTINUITY_FORWARD_SEC = 5`). */
  discontinuityForwardSec?: number;
  /** 16x16 crop-diff MAD threshold for `"recognized-idle"` ambient caching (default 4.0). */
  cropDiffThreshold?: number;
}

/** Video time moving back by more than this is a break in continuity (a seek back, a new still). */
export const DISCONTINUITY_BACK_SEC = 0.25;
/** Video time jumping forward by more than this is one too (a seek forward). It is generous
 *  against the slowest cadence, a stall, or double-speed playback. */
export const DISCONTINUITY_FORWARD_SEC = 5;

/** Whether the picture at `currentSec` breaks continuity with the one at `previousSec`. With
 *  no previous time, or no time at all, it does not. */
export function isDiscontinuity(
  previousSec: number | null,
  currentSec: number | undefined,
  forwardSec: number = DISCONTINUITY_FORWARD_SEC,
): boolean {
  if (previousSec === null || currentSec === undefined) return false;
  const delta = currentSec - previousSec;
  return delta < -DISCONTINUITY_BACK_SEC || delta > forwardSec;
}

function boxOf(b: AABB): [number, number, number, number] {
  return [b.x, b.y, b.width, b.height];
}

function allowlistOptionsOf(opts: AnalyzeOptions): AllowlistOptions | undefined {
  if (opts.allowlist === undefined) return undefined;
  return {
    allowlist: opts.allowlist,
    ...(opts.expandIdentityGroups !== undefined ? { expandIdentityGroups: opts.expandIdentityGroups } : {}),
    ...(opts.allowlistMode !== undefined ? { allowlistMode: opts.allowlistMode } : {}),
    ...(opts.allowlistBoost !== undefined ? { allowlistBoost: opts.allowlistBoost } : {}),
  };
}

function scoringKeyOf(opts: AnalyzeOptions): string {
  const topK = opts.topK !== undefined && opts.topK > 0 ? Math.floor(opts.topK) : 0;
  if (opts.allowlist === undefined) return `none|k=${topK}`;
  const ids = [...opts.allowlist].sort().join(",");
  const mode = opts.allowlistMode ?? "filter";
  const expand = opts.expandIdentityGroups !== false ? "1" : "0";
  const boost = opts.allowlistBoost ?? "";
  return `${mode}|${expand}|${boost}|k=${topK}|${ids}`;
}

function excludedByRects(
  box: AABB,
  frameWidth: number,
  frameHeight: number,
  rects: ReadonlyArray<{ x: number; y: number; width: number; height: number }> | undefined,
  minOverlap = 0.5,
): boolean {
  if (!rects || rects.length === 0 || !(frameWidth > 0 && frameHeight > 0)) return false;
  const area = box.width * box.height;
  if (!(area > 0)) return false;
  const bx0 = box.x / frameWidth;
  const by0 = box.y / frameHeight;
  const bx1 = (box.x + box.width) / frameWidth;
  const by1 = (box.y + box.height) / frameHeight;
  const normArea = (bx1 - bx0) * (by1 - by0);
  if (!(normArea > 0)) return false;
  for (const r of rects) {
    const ix0 = Math.max(bx0, r.x);
    const iy0 = Math.max(by0, r.y);
    const ix1 = Math.min(bx1, r.x + r.width);
    const iy1 = Math.min(by1, r.y + r.height);
    if (ix1 <= ix0 || iy1 <= iy0) continue;
    if (((ix1 - ix0) * (iy1 - iy0)) / normArea >= minOverlap) return true;
  }
  return false;
}

export class Pipeline {
  readonly hoverSelection: HoverSelection;
  private readonly detector: FrameDetector;
  private readonly embedder: BatchEmbedder;
  private readonly recognizer: EmbeddingRecognizer;
  private readonly names: ReadonlyMap<string, string>;
  private readonly classNames: readonly string[];
  private readonly faceClass: number;
  private readonly minCropPx: number;
  private readonly now: () => number;
  private readonly tracker: Tracker;
  private readonly gate = new TemporalGate(CONFIRM_FRAMES);
  private readonly hoverIds = new HoverIdAssigner();
  /** The last track layer shown: it is shown again on a frame that recognized nothing while
   *  the gate still holds, since the tracker returns only the tracks matched on that frame. */
  private heldCards: LayerCard[] = [];
  private lastVideoTimeSec: number | null = null;
  private geometric: GeometricStage | null;
  private spatial: SpatialStage | null;
  /** The stage that failed during the last frame, and why; taken by `takeGeometricFailure`. */
  private geometricFailure: { stage: GeometricStage; error: unknown } | null = null;
  /** The spatial stage that failed during the last frame, and why; taken by `takeSpatialFailure`. */
  private spatialFailure: { stage: SpatialStage; error: unknown } | null = null;
  private tiltedRetry: TiltedRetrySettings | null;
  /** Why the tilted retry failed during the last frame; taken by `takeTiltedFailure`. */
  private tiltedFailure: { error: unknown } | null = null;
  /** What the newest analyzed frame left for `reuse`; null once anything that could change an
   *  answer happened since (a reset, a stage or retry set, removed or failed). */
  private lastRun: { analysis: FrameAnalysis; detections: Detection[]; recognized: boolean; ctx: SceneContext } | null = null;
  private readonly discontinuityForwardSec: number;
  private readonly cropDiff: CropDiffCache<ScoredProposal>;
  private tileGate: TileMadGate | null = null;
  private lastScoringKey = "none|k=0";
  /** Cached latest analyzed frame & detector boxes for zero-detector `hoverCached()`,
   *  8x6 Tile-Max MAD static skips, and Phase-2 `stepAmbientIdle()`. */
  private cached: {
    frame: Frame;
    valid: Candidate[];
    faces: Candidate[];
    droppedBoxes?: readonly DroppedBoxResult[];
    proposals: Map<number, ScoredProposal>;
    pendingAmbient: number[];
    options: AnalyzeOptions;
    scoringKey: string;
  } | null = null;

  constructor(options: PipelineOptions) {
    this.detector = options.detector;
    this.embedder = options.embedder;
    this.names = options.names;
    this.classNames = options.classNames ?? ["face", "back"];
    this.faceClass = options.faceClass ?? FACE_CLASS;
    this.minCropPx = options.minCropPx ?? DEFAULT_MIN_CROP_PX;
    this.hoverSelection = options.hoverSelection ?? DEFAULT_HOVER_SELECTION;
    this.now = options.now ?? (() => performance.now());
    this.geometric = options.geometric ?? null;
    this.spatial = options.spatial ?? null;
    this.tiltedRetry = options.tiltedRetry ?? null;
    this.discontinuityForwardSec = options.discontinuityForwardSec ?? DISCONTINUITY_FORWARD_SEC;
    this.cropDiff = new CropDiffCache<ScoredProposal>(options.cropDiffThreshold ?? DEFAULT_CROP_DIFF_THRESHOLD);
    const identity = new IdentityMap(options.identityGroups ?? null, (id) => this.names.has(id), options.identityDisplay ?? "best-printing");
    this.recognizer = new EmbeddingRecognizer(options.bank, options.accept ?? DEFAULT_ACCEPT, identity);
    this.tracker = new Tracker((pooled) => this.recognizer.matchPooled(pooled).cardId);
  }

  /** Rows in the bank. */
  get size(): number {
    return this.recognizer.size;
  }

  /** The stage that failed during a frame since the last call, and its error, or null. The
   *  pipeline has already removed it; the caller disposes of it and reports why. */
  takeGeometricFailure(): { stage: GeometricStage; error: unknown } | null {
    const failure = this.geometricFailure;
    this.geometricFailure = null;
    return failure;
  }

  /** The tilted retry's error during a frame since the last call, or null. The pipeline has
   *  already turned the retry off. */
  takeTiltedFailure(): { error: unknown } | null {
    const failure = this.tiltedFailure;
    this.tiltedFailure = null;
    return failure;
  }

  /** The tilted retry's settings in use, or null when it is off. */
  get tiltedSettings(): TiltedRetrySettings | null {
    return this.tiltedRetry;
  }

  /** Set or remove the tilted retry's settings. Call it between frames. */
  setTiltedRetry(settings: TiltedRetrySettings | null): void {
    this.tiltedRetry = settings;
    this.tiltedFailure = null;
    this.lastRun = null;
    this.cached = null;
    this.cropDiff.reset();
  }

  /** The geometric stage in use, or null. */
  get geometricStage(): GeometricStage | null {
    return this.geometric;
  }

  /** Set or remove the geometric stage. Call it between frames: a frame being analyzed keeps
   *  the stage it started with. */
  setGeometric(stage: GeometricStage | null): void {
    this.geometric = stage;
    this.geometricFailure = null;
    this.lastRun = null;
    this.cached = null;
    this.cropDiff.reset();
  }

  /** The compact spatial stage (`spatial.bin`) in use, or null. */
  get spatialStage(): SpatialStage | null {
    return this.spatial;
  }

  /** The compact spatial stage that failed during a frame since the last call, and its error, or null.
   *  The pipeline has already removed it; the caller reports why. */
  takeSpatialFailure(): { stage: SpatialStage; error: unknown } | null {
    const failure = this.spatialFailure;
    this.spatialFailure = null;
    return failure;
  }

  /** Set or remove the compact spatial stage between frames. */
  setSpatial(stage: SpatialStage | null): void {
    this.spatial = stage;
    this.spatialFailure = null;
    this.lastRun = null;
    this.cached = null;
    this.cropDiff.reset();
  }

  /** Number of off-pointer faces awaiting Phase-2 `stepAmbientIdle()` on the cached frame. */
  get pendingAmbientCount(): number {
    return this.cached?.pendingAmbient.length ?? 0;
  }

  /** Forget everything carried between frames: tracks, the gate's run, the hover ids. Models
   *  and the bank stay. */
  reset(): void {
    this.tracker.reset();
    this.gate.reset();
    this.heldCards = [];
    this.hoverIds.reset();
    this.lastVideoTimeSec = null;
    this.lastRun = null;
    this.cached = null;
    this.tileGate?.reset();
    this.cropDiff.reset();
  }

  /**
   * The newest analyzed frame again, for a picture that did not change: its detections go to the
   * tracker and the temporal gate once more, as an analysis of the same picture would, and the
   * result is the previous analysis with six fields set: `tracks` (this step of the tracker and
   * the gate), `timings` (detector and recognize 0, `analyzeMs` the time of the reuse, no
   * stage or retry times), `discontinuity: false`, `retried: 0`, `embeddings: 0` (no work was
   * done) and `reused: true`. Every other field is the previous analysis's, and the nested
   * objects (`boxes`, `hover`, `frame`) are shared with it, not cloned: do not modify them.
   * No detector, recognizer or stage runs. Null (analyze instead) when nothing was analyzed
   * since the last reset, or a stage or the tilted retry was set, removed or failed since.
   */
  reuse(videoTimeSec?: number): FrameAnalysis | null {
    const last = this.lastRun;
    if (last === null) return null;
    const tStart = this.now();
    if (videoTimeSec !== undefined) this.lastVideoTimeSec = videoTimeSec;
    const tracks = this.trackLayer(last.detections, last.recognized, last.ctx);
    const { geometricMs: _g, spatialMs: _s, tiltedMs: _t, ...rest } = last.analysis.timings;
    return {
      ...last.analysis,
      tracks,
      discontinuity: false,
      retried: 0,
      embeddings: 0,
      reused: true,
      timings: { ...rest, detectorMs: 0, recognizeMs: 0, analyzeMs: this.now() - tStart },
    };
  }

  /** One step of the tracker and the gate: the track layer for these detections. */
  private trackLayer(detections: Detection[], recognized: boolean, ctx: SceneContext): { shown: boolean; cards: LayerCard[] } {
    const tracks = this.tracker.update(detections);
    const step = this.gate.observe(recognized);
    let trackCards: LayerCard[];
    if (!step.confirmed) {
      this.heldCards = [];
      trackCards = [];
    } else if (!recognized) {
      trackCards = this.heldCards;
    } else {
      trackCards = toLayerCards(
        tracks.map((t) => ({
          instanceId: t.instanceId,
          aabb: t.detection.aabb,
          rect: t.detection.rect,
          ...(t.detection.outline ? { outline: t.detection.outline } : {}),
          identity: t.identity,
        })),
        ctx,
      );
      this.heldCards = trackCards;
    }
    return { shown: step.confirmed, cards: trackCards };
  }

  /**
   * Analyze one frame, already at analysis size. `videoTimeSec` is its time in the video; when
   * it moves backwards, or jumps further forward than any cadence explains, the state between
   * frames is reset first: after a seek the new picture's cards sit where the old ones were,
   * and without a reset the tracker would carry the old identities for a few frames. A detector
   * or model error rejects the call, and that frame shows nothing. `options` says whether the
   * tilted retry runs on this frame and where its focus is.
   */
  async analyze(frame: Frame, videoTimeSec?: number, options: AnalyzeOptions = {}): Promise<FrameAnalysis> {
    const tStart = this.now();
    const discontinuity = isDiscontinuity(
      this.lastVideoTimeSec,
      videoTimeSec,
      options.discontinuityForwardSec ?? this.discontinuityForwardSec,
    );
    if (discontinuity) {
      this.reset();
    }
    if (videoTimeSec !== undefined) this.lastVideoTimeSec = videoTimeSec;

    const scoringKey = scoringKeyOf(options);
    if (scoringKey !== this.lastScoringKey) {
      this.lastScoringKey = scoringKey;
      this.lastRun = null;
      this.cropDiff.reset();
      if (this.cached !== null) {
        this.cached.proposals.clear();
        this.cached.scoringKey = scoringKey;
      }
    }

    // Optional 8x6 Tile-Max MAD static-frame skip: reuse cached detector boxes when no tile changed.
    let valid: Candidate[];
    let faces: Candidate[];
    let droppedBoxes: DroppedBoxResult[] | undefined;
    let detectorMs = 0;
    let staticSkipped = false;
    let reuseProposals: Map<number, ScoredProposal> | undefined;
    const tileThreshold = options.tileMadThreshold;
    const excludeOverlap = options.excludeOverlap ?? 0.5;
    const wantDropped = options.includeDroppedBoxes === true;
    const partitionProposed = (proposed: readonly Candidate[]): { valid: Candidate[]; dropped?: DroppedBoxResult[] } => {
      const hasExcludes = options.excludeRects !== undefined && options.excludeRects.length > 0;
      if (!wantDropped) {
        const clipped = proposed.filter((c) => validBox(c.aabb, frame.width, frame.height, this.minCropPx)).map((c) => clipToFrame(c, frame));
        const kept = hasExcludes ? clipped.filter((c) => !excludedByRects(c.aabb, frame.width, frame.height, options.excludeRects, excludeOverlap)) : clipped;
        return { valid: kept };
      }
      const kept: Candidate[] = [];
      const dropped: DroppedBoxResult[] = [];
      for (const raw of proposed) {
        if (!validBox(raw.aabb, frame.width, frame.height, this.minCropPx)) {
          const c = clipToFrame(raw, frame);
          dropped.push({
            box: boxOf(c.aabb),
            score: c.score,
            cls: c.cls,
            className: this.classNames[c.cls] ?? String(c.cls),
            reason: "too_small",
            ...(c.quad ? { quad: c.quad } : {}),
          });
          continue;
        }
        const c = clipToFrame(raw, frame);
        if (hasExcludes && excludedByRects(c.aabb, frame.width, frame.height, options.excludeRects, excludeOverlap)) {
          dropped.push({
            box: boxOf(c.aabb),
            score: c.score,
            cls: c.cls,
            className: this.classNames[c.cls] ?? String(c.cls),
            reason: "excluded_rect",
            ...(c.quad ? { quad: c.quad } : {}),
          });
          continue;
        }
        kept.push(c);
      }
      return { valid: kept, dropped };
    };
    if (tileThreshold !== undefined && tileThreshold > 0) {
      if (this.tileGate === null || this.tileGate.threshold !== tileThreshold) {
        this.tileGate = new TileMadGate(tileThreshold);
      }
      const checked = this.tileGate.check(frame, options.excludeRects);
      if (checked.staticFrame && this.cached !== null && (!wantDropped || this.cached.droppedBoxes !== undefined)) {
        valid = this.cached.valid;
        faces = this.cached.faces;
        if (wantDropped && this.cached.droppedBoxes !== undefined) droppedBoxes = [...this.cached.droppedBoxes];
        reuseProposals = this.cached.proposals.size > 0 ? this.cached.proposals : undefined;
        staticSkipped = true;
      } else {
        const proposed = await this.detector.propose(frame);
        detectorMs = this.now() - tStart;
        const partitioned = partitionProposed(proposed);
        valid = partitioned.valid;
        droppedBoxes = partitioned.dropped;
        faces = splitByClass(valid, this.faceClass).faces;
        this.tileGate.commit(checked.signature, frame.width, frame.height);
      }
    } else {
      const proposed = await this.detector.propose(frame);
      detectorMs = this.now() - tStart;
      const partitioned = partitionProposed(proposed);
      valid = partitioned.valid;
      droppedBoxes = partitioned.dropped;
      faces = splitByClass(valid, this.faceClass).faces;
    }

    let cropDiffSigs: Map<number, Uint8Array> | undefined;
    if (!staticSkipped && options.reuseCropDiff === true && faces.length > 0) {
      const cachedHits = new Map<number, ScoredProposal>();
      cropDiffSigs = new Map<number, Uint8Array>();
      for (let i = 0; i < faces.length; i++) {
        const box = faces[i]!.aabb;
        const sig = cropSignature16(frame, box);
        cropDiffSigs.set(i, sig);
        const hit = this.cropDiff.lookup(box, sig);
        if (hit !== null) {
          cachedHits.set(i, { ...hit, aabb: box, rect: faces[i]!.rect, detectorScore: faces[i]!.score });
        }
      }
      if (cachedHits.size > 0) reuseProposals = cachedHits;
    }

    const tRecognize = this.now();
    // Focus scope needs a stage: without one (none set, or one a failure removed) the request's
    // scope and focus are ignored, and the frame is analyzed exactly as with the option off.
    const asked = options.geometricScope === "focus";
    const focusScope = asked && this.geometric !== null;
    const focus = asked && !focusScope ? null : (options.focus ?? null);
    const tilted = this.tiltedRetry && options.tilted !== false ? { settings: this.tiltedRetry, focus } : null;
    // Static-frame / crop-diff cache safety: if the pointer moved onto a face whose cached
    // proposal was previously capped (`tiltedSkipped`), evict it so the tilted retry runs under
    // the new pointer without waiting for the frame pixels to change.
    if (tilted !== null && focus !== null && reuseProposals !== undefined && reuseProposals.size > 0) {
      const fg = focusGroup(faces.map((f) => f.aabb), focus);
      let cloned: Map<number, ScoredProposal> | null = null;
      for (const i of fg) {
        if (reuseProposals.get(i)?.tiltedSkipped === true) {
          cloned ??= new Map(reuseProposals);
          cloned.delete(i);
        }
      }
      if (cloned !== null) reuseProposals = cloned.size > 0 ? cloned : undefined;
    }
    const ambientMode: AmbientMode = options.ambientMode ?? "off";
    const focusOnly = options.focusOnly === true || ambientMode === "recognized-idle";
    const onlyIndices = focusOnly ? focusGroup(faces.map((f) => f.aabb), options.focus ?? null) : undefined;
    const allowlist = allowlistOptionsOf(options);
    const topK = options.topK !== undefined && options.topK > 0 ? Math.floor(options.topK) : undefined;
    const handOccluders: OccluderRegion[] | undefined =
      this.spatial !== null
        ? valid
            .filter((c) => c.cls === HAND_CLASS)
            .map((c) => ({ aabb: c.aabb, ...(c.quad !== undefined ? { quad: c.quad } : {}) }))
        : undefined;
    const hasOccluders = handOccluders !== undefined && handOccluders.length > 0;
    const needsSubOpts =
      onlyIndices !== undefined || reuseProposals !== undefined || allowlist !== undefined || topK !== undefined || hasOccluders;
    const scored = await recognizeFrame(
      frame,
      this.embedder,
      this.recognizer,
      faces,
      this.minCropPx,
      this.geometric,
      tilted,
      options.rotatedOutlines === true,
      focusScope ? focus : undefined,
      needsSubOpts
        ? {
            ...(onlyIndices !== undefined ? { onlyIndices } : {}),
            ...(reuseProposals !== undefined ? { cachedProposals: reuseProposals } : {}),
            ...(allowlist !== undefined ? { allowlist } : {}),
            ...(topK !== undefined ? { topK, names: this.names } : {}),
            ...(hasOccluders ? { occluders: handOccluders } : {}),
          }
        : undefined,
      this.spatial,
    );
    const recognizeMs = this.now() - tRecognize;
    if (scored.tiltedError !== undefined && this.tiltedRetry) {
      // The retry failed on this frame: the frame is answered without it, and it is off.
      this.tiltedFailure = { error: scored.tiltedError };
      this.tiltedRetry = null;
    }
    if (scored.geometricError !== undefined && this.geometric) {
      // The stage failed on this frame: the frame is answered without it (recognizeFrame fell
      // back to the cosine looks), and the stage is removed. The caller disposes of it.
      this.geometricFailure = { stage: this.geometric, error: scored.geometricError };
      this.geometric = null;
    }
    if (scored.spatialError !== undefined && this.spatial) {
      // The spatial stage failed on this frame (e.g., Range fetch failure): fall back cleanly.
      this.spatialFailure = { stage: this.spatial, error: scored.spatialError };
      this.spatial = null;
    }
    if (scored.proposals.length !== faces.length) throw new Error("pipeline: a valid face box was not recognized");

    // Populate per-frame cache & 16x16 crop-diff cache for lazy hoverCached(), scanner reuse, & Phase-2 stepAmbientIdle().
    const proposalsMap = new Map<number, ScoredProposal>();
    const pendingAmbient: number[] = [];
    for (let i = 0; i < scored.proposals.length; i++) {
      const p = scored.proposals[i]!;
      if (!p.unverified) {
        proposalsMap.set(i, p);
        if (!staticSkipped && (ambientMode === "recognized-idle" || options.reuseCropDiff === true)) {
          const sig = cropDiffSigs?.get(i) ?? cropSignature16(frame, faces[i]!.aabb);
          this.cropDiff.put(faces[i]!.aabb, sig, p);
        }
      } else if (ambientMode === "recognized-idle") {
        pendingAmbient.push(i);
      }
    }
    this.cached = {
      frame,
      valid,
      faces,
      ...(droppedBoxes !== undefined ? { droppedBoxes } : {}),
      proposals: proposalsMap,
      pendingAmbient,
      options,
      scoringKey,
    };

    return this.assembleAnalysis(frame, valid, faces, scored, {
      tStart,
      detectorMs,
      recognizeMs,
      discontinuity,
      tracksEnabled: options.tracks !== false,
      staticSkipped,
      pendingAmbient: pendingAmbient.length,
      ...(droppedBoxes !== undefined ? { droppedBoxes } : {}),
    });
  }

  /**
   * Zero-detector lazy hover query against the latest cached frame and its detector boxes.
   * Embeds ONLY uncached faces in `focusGroup(cached.faces, focus)` (0 embeddings on cache hit
   * or off-card points; ~1 face on a newly hovered card). Returns null when no frame is cached.
   */
  async hoverCached(focus: { x: number; y: number } | null, overrides: Partial<AnalyzeOptions> = {}): Promise<FrameAnalysis | null> {
    const state = this.cached;
    if (state === null) return null;
    const tStart = this.now();
    const opts: AnalyzeOptions = { ...state.options, ...overrides, focus };
    const overrideKey = scoringKeyOf(opts);
    const sameScoring = overrideKey === state.scoringKey;
    const fg = focusGroup(state.faces.map((f) => f.aabb), focus);
    const asked = opts.geometricScope === "focus";
    const focusScope = asked && this.geometric !== null;
    const tilted = this.tiltedRetry && opts.tilted !== false ? { settings: this.tiltedRetry, focus } : null;
    const missing = new Set<number>();
    let cachedProposals: Map<number, ScoredProposal> | undefined = sameScoring ? state.proposals : undefined;
    for (const i of fg) {
      const prev = sameScoring ? state.proposals.get(i) : undefined;
      if (prev === undefined || (tilted !== null && prev.tiltedSkipped === true)) {
        missing.add(i);
        if (prev !== undefined && cachedProposals !== undefined) {
          if (cachedProposals === state.proposals) cachedProposals = new Map(state.proposals);
          cachedProposals.delete(i);
        }
      }
    }
    const allowlist = allowlistOptionsOf(opts);
    const topK = opts.topK !== undefined && opts.topK > 0 ? Math.floor(opts.topK) : undefined;
    const handOccluders: OccluderRegion[] | undefined =
      this.spatial !== null
        ? state.valid
            .filter((c) => c.cls === HAND_CLASS)
            .map((c) => ({ aabb: c.aabb, ...(c.quad !== undefined ? { quad: c.quad } : {}) }))
        : undefined;
    const tRecognize = this.now();
    const scored = await recognizeFrame(
      state.frame,
      this.embedder,
      this.recognizer,
      state.faces,
      this.minCropPx,
      this.geometric,
      tilted,
      opts.rotatedOutlines === true,
      focusScope ? focus : undefined,
      {
        onlyIndices: missing,
        cachedProposals,
        ...(allowlist !== undefined ? { allowlist } : {}),
        ...(topK !== undefined ? { topK, names: this.names } : {}),
        ...(handOccluders !== undefined && handOccluders.length > 0 ? { occluders: handOccluders } : {}),
      },
      this.spatial,
    );
    const recognizeMs = this.now() - tRecognize;
    if (sameScoring) {
      for (const i of missing) {
        const p = scored.proposals[i]!;
        if (!p.unverified) {
          state.proposals.set(i, p);
          if (opts.ambientMode === "recognized-idle") {
            this.cropDiff.put(state.faces[i]!.aabb, cropSignature16(state.frame, state.faces[i]!.aabb), p);
          }
        }
      }
      state.pendingAmbient = state.pendingAmbient.filter((i) => !state.proposals.has(i));
    }
    return this.assembleAnalysis(state.frame, state.valid, state.faces, scored, {
      tStart,
      detectorMs: 0,
      recognizeMs,
      discontinuity: false,
      tracksEnabled: opts.tracks !== false,
      staticSkipped: true,
      pendingAmbient: state.pendingAmbient.length,
      ...(opts.includeDroppedBoxes === true && state.droppedBoxes !== undefined ? { droppedBoxes: state.droppedBoxes } : {}),
    });
  }

  /**
   * Phase-2 incremental ambient recognition pass (`ambientMode: "recognized-idle"`). Processes up
   * to `maxFaces` pending off-pointer faces per idle slice, reusing the 16x16 crop-diff cache for
   * unchanged cards and embedding only changed ones. Returns the updated `FrameAnalysis`, or null
   * when no pending ambient faces remain.
   */
  async stepAmbientIdle(maxFaces = 4): Promise<FrameAnalysis | null> {
    const state = this.cached;
    if (state === null || state.pendingAmbient.length === 0) return null;
    const tStart = this.now();
    const batch = state.pendingAmbient.splice(0, Math.max(1, maxFaces));
    const toEmbed = new Set<number>();
    const sigs = new Map<number, Uint8Array>();
    for (const i of batch) {
      if (state.proposals.has(i)) continue;
      const box = state.faces[i]!.aabb;
      const sig = cropSignature16(state.frame, box);
      const cachedHit = this.cropDiff.lookup(box, sig);
      if (cachedHit !== null) {
        state.proposals.set(i, { ...cachedHit, aabb: box, rect: state.faces[i]!.rect, detectorScore: state.faces[i]!.score });
      } else {
        toEmbed.add(i);
        sigs.set(i, sig);
      }
    }
    const opts = state.options;
    const tRecognize = this.now();
    let scored: ScoredFrame;
    if (toEmbed.size > 0) {
      const allowlist = allowlistOptionsOf(opts);
      const topK = opts.topK !== undefined && opts.topK > 0 ? Math.floor(opts.topK) : undefined;
      scored = await recognizeFrame(
        state.frame,
        this.embedder,
        this.recognizer,
        state.faces,
        this.minCropPx,
        null, // ambient idle uses fast embedding path without geometric/tilted retries
        null,
        opts.rotatedOutlines === true,
        undefined,
        {
          onlyIndices: toEmbed,
          cachedProposals: state.proposals,
          ...(allowlist !== undefined ? { allowlist } : {}),
          ...(topK !== undefined ? { topK, names: this.names } : {}),
        },
      );
      for (const i of toEmbed) {
        const p = scored.proposals[i]!;
        state.proposals.set(i, p);
        this.cropDiff.put(state.faces[i]!.aabb, sigs.get(i)!, p);
      }
    } else {
      const proposals = state.faces.map((face, i) => state.proposals.get(i) ?? {
        aabb: face.aabb,
        rect: face.rect,
        detectorScore: face.score,
        topId: "",
        identity: "",
        displayId: "",
        score: -2,
        margin: 0,
        orientation: 0 as Orientation,
        retried: false,
        tauPassed: false,
        accepted: false,
        embedding: null,
        unverified: true as const,
      });
      scored = { proposals, kept: keepAfterNms(proposals, nmsPreOrder(proposals)), retried: 0, embeddings: 0 };
    }
    const recognizeMs = this.now() - tRecognize;
    return this.assembleAnalysis(state.frame, state.valid, state.faces, scored, {
      tStart,
      detectorMs: 0,
      recognizeMs,
      discontinuity: false,
      tracksEnabled: opts.tracks !== false,
      staticSkipped: true,
      pendingAmbient: state.pendingAmbient.length,
      ...(opts.includeDroppedBoxes === true && state.droppedBoxes !== undefined ? { droppedBoxes: state.droppedBoxes } : {}),
    });
  }

  private assembleAnalysis(
    frame: Frame,
    valid: readonly Candidate[],
    faces: readonly Candidate[],
    scored: ScoredFrame,
    meta: {
      tStart: number;
      detectorMs: number;
      recognizeMs: number;
      discontinuity: boolean;
      tracksEnabled: boolean;
      staticSkipped: boolean;
      pendingAmbient: number;
      droppedBoxes?: readonly DroppedBoxResult[];
    },
  ): FrameAnalysis {
    const ctx: SceneContext = { frameWidth: frame.width, frameHeight: frame.height, names: this.names };
    const entries = selectHoverLayer(scored, this.hoverSelection);
    const boxIndexOfFace = faces.map((face) => valid.indexOf(face));
    const hoverCards = hoverEntriesToCards(entries, this.hoverIds.assign(entries), ctx, (i) => boxIndexOfFace[i]!);

    let tracks: { shown: boolean; cards: LayerCard[] } = { shown: false, cards: [] };
    let detections: Detection[] = [];
    let recognized = false;
    if (meta.tracksEnabled) {
      // The tracker pools the cosine looks, with or without the geometric stage: the stage may
      // change a face's answer, not what the tracks are built from.
      const tracked = scored.base ?? scored;
      detections = tracked.kept.map((i) => {
        const p = tracked.proposals[i]!;
        return { aabb: p.aabb, rect: p.rect, cardId: p.topId, embedding: p.embedding!, ...(p.outline ? { outline: p.outline } : {}) };
      });
      recognized = detections.length > 0;
      tracks = this.trackLayer(detections, recognized, ctx);
    }

    const analysis: FrameAnalysis = {
      frame: { width: frame.width, height: frame.height },
      boxes: this.boxResults(valid, faces, scored),
      ...(meta.droppedBoxes !== undefined ? { droppedBoxes: meta.droppedBoxes } : {}),
      hover: { selection: this.hoverSelection, cards: hoverCards },
      tracks,
      discontinuity: meta.discontinuity,
      retried: scored.retried,
      embeddings: scored.embeddings,
      ...(meta.staticSkipped ? { staticSkipped: true as const } : {}),
      ...(meta.pendingAmbient > 0 ? { pendingAmbient: meta.pendingAmbient } : {}),
      timings: {
        detectorMs: meta.detectorMs,
        recognizeMs: meta.recognizeMs,
        analyzeMs: this.now() - meta.tStart,
        ...(scored.geometricMs !== undefined ? { geometricMs: scored.geometricMs } : {}),
        ...(scored.spatialMs !== undefined ? { spatialMs: scored.spatialMs } : {}),
        ...(scored.tiltedMs !== undefined ? { tiltedMs: scored.tiltedMs } : {}),
      },
    };
    // A frame on which the stage or the retry failed is not reusable: its answers are the
    // fallback's, and the next frame is a real one.
    this.lastRun = this.geometricFailure === null && this.spatialFailure === null && this.tiltedFailure === null ? { analysis, detections, recognized, ctx } : null;
    return analysis;
  }

  private boxResults(valid: readonly Candidate[], faces: readonly Candidate[], scored: ScoredFrame): BoxResult[] {
    const faceIndex = new Map<Candidate, number>(faces.map((c, i) => [c, i]));
    const kept = new Set(scored.kept);
    return valid.map((c) => {
      const i = faceIndex.get(c);
      let face: FaceResult | null = null;
      if (i !== undefined) {
        const p = scored.proposals[i]!;
        const shown = p.accepted && this.names.has(p.displayId) ? p.displayId : null;
        face = {
          topId: p.topId,
          topName: this.names.get(p.topId) ?? null,
          similarity: p.score,
          margin: p.margin,
          look: p.orientation,
          retried: p.retried,
          tauPassed: p.tauPassed,
          accepted: p.accepted,
          cardId: shown,
          name: shown === null ? null : (this.names.get(shown) ?? null),
          kept: kept.has(i),
          ...(p.unverified ? { unverified: true as const } : {}),
          ...(p.tiltedSkipped ? { tiltedSkipped: true as const } : {}),
          ...(p.geometric ? { geometric: p.geometric } : {}),
          ...(p.tilted ? { tilted: p.tilted } : {}),
          ...(p.topK !== undefined ? { topK: p.topK } : {}),
        };
      }
      return { box: boxOf(c.aabb), score: c.score, cls: c.cls, className: this.classNames[c.cls] ?? String(c.cls), face, ...(c.quad ? { quad: c.quad } : {}) };
    });
  }
}
