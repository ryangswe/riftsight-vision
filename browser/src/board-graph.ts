// SPDX-License-Identifier: Apache-2.0
// Layer-2 persistent tabletop board graph (`VISIBLE` / `MOVING` / `OCCLUDED_BY` / `REMOVED`).
//
// Strictly additive, opt-in cross-frame tabletop tracker exported from `@cardvision/core` with
// zero DOM, OpenCV, extension-host, or `@webgpu/types` dependencies. Mirrors
// `cardvision/infer/board_graph.py` with identical Kuhn-Munkres assignment, Z-Stack Appearance
// Gate, Z-Unstack Cycle Resolver, seek-discontinuity resets, bounded live memory, opt-in
// bidirectional VOD consolidation, and JSON schema.

import type { Quad } from "./boxes.js";
import type { Frame } from "./detector/detector.js";
import { quadCoverFrac, quadTiltDeg } from "./detector/quad.js";
import { DISCONTINUITY_FORWARD_SEC, type FrameAnalysis, isDiscontinuity } from "./pipeline.js";

export type BoardTrackState = "TENTATIVE" | "VISIBLE" | "MOVING" | "OCCLUDED_BY" | "MISSING" | "REMOVED";
export type TrackProvenance = "observed" | "carried" | "backfilled";

export const DETECTOR_HAND_CLASS = 2;
const ASSIGN_INF = 1e6;
const MAX_ASSIGN_COST = 1.15;
const LUMA_MAX_W = 160;
const LUMA_MAX_H = 90;
const QUAL_GRID = 32;
const REF_STEP_DT_SEC = 0.2;

/** Pixel-space `[x, y, width, height]` bounding box. */
export type PixelBox = readonly [number, number, number, number];

export interface BoardCandidate {
  readonly identity: string;
  readonly cardId: string;
  readonly name: string | null;
  readonly similarity: number;
  readonly priorBoost?: number;
}

export interface BoardObservation {
  readonly detIndex: number;
  readonly box: PixelBox;
  readonly detScore: number;
  readonly cls?: number;
  readonly quad?: Quad | null;
  readonly tiltDeg?: number | null;
  readonly orientation?: number | null;
  readonly topCandidates?: readonly BoardCandidate[];
  readonly top1Sim?: number;
  readonly margin?: number;
  readonly rawAccepted?: boolean;
  readonly embedding?: Float32Array | readonly number[] | null;
  readonly overlapFrac?: number;
  readonly overlapDetIndices?: readonly number[];
  readonly glareFrac?: number | null;
  readonly sharpness?: number | null;
  readonly hazeContrast?: number | null;
  readonly motionScore?: number;
  readonly qualityScore?: number;
  readonly usedSpatialEscalation?: boolean;
}

export interface ArchetypeCatalogOptions {
  readonly bankSize: number;
  readonly boost?: number;
  readonly maxTagFrac?: number;
  readonly minCleanSeeds?: number;
  readonly maxActiveTags?: number;
  readonly cleanSeedTau?: number;
  readonly cleanSeedDelta?: number;
}

export interface ZonePrior {
  readonly name: string;
  /** Normalized `[x0, y0, x1, y1]` in `[0, 1]` frame coordinates. */
  readonly rect: readonly [number, number, number, number];
  readonly identities: readonly string[] | ReadonlySet<string>;
  readonly boost?: number;
  readonly offlistPenalty?: number;
}

export interface BoardStepOptions {
  readonly handBoxes?: readonly PixelBox[];
  readonly frameSize?: readonly [number, number];
}

export interface BoardGraphConfig {
  tauSingle?: number;
  deltaSingle?: number;
  fastLockMaxGlare?: number;
  fastLockMinSharpness?: number;
  fastLockMinHaze?: number;
  tauConsensus?: number;
  deltaConsensus?: number;
  minConsensusObs?: number;
  poolQualityPower?: number;
  poolTopK?: number;
  poolMissingFloor?: number;
  minPoolWeight?: number;
  moveVelFrac?: number;
  motionHandThresh?: number;
  handCoverThresh?: number;
  settleFramesNeeded?: number;
  partialOccThresh?: number;
  buriedCoverThresh?: number;
  maxCardOccludedSec?: number;
  replacementClearSec?: number;
  maxHandOccludedSec?: number;
  emptyRemoveSec?: number;
  blinkMaxSec?: number;
  patchStillThresh?: number;
  matchMemoryBoost?: number;
  decklistIdentities?: readonly string[] | ReadonlySet<string> | null;
  decklistBoost?: number;
  decklistOfflistPenalty?: number;
  zonePriors?: readonly ZonePrior[];
  priorAmbiguityGated?: boolean;
  maxTotalPriorBoost?: number;
  minRawSimForLock?: number;
  includeBacks?: boolean;
  clearMatchSeenOnDiscontinuity?: boolean;
  discontinuityForwardSec?: number;
  /** Strictly opt-in VOD history buffering; false (default) keeps bounded O(active) memory. */
  recordHistory?: boolean;
  /** Bound retained removed-track entries in live mode (`recordHistory: false`). Default 256. */
  maxRemovedTracks?: number;
}

export const DEFAULT_BOARD_GRAPH_CONFIG: Readonly<Required<Omit<BoardGraphConfig, "decklistIdentities" | "zonePriors">>> & {
  readonly decklistIdentities: null;
  readonly zonePriors: readonly ZonePrior[];
} = Object.freeze({
  tauSingle: 0.62,
  deltaSingle: 0.05,
  fastLockMaxGlare: 0.03,
  fastLockMinSharpness: 0.55,
  fastLockMinHaze: 0.35,
  tauConsensus: 0.56,
  deltaConsensus: 0.055,
  minConsensusObs: 3,
  poolQualityPower: 3.0,
  poolTopK: 20,
  poolMissingFloor: 0.38,
  minPoolWeight: 0.05,
  moveVelFrac: 0.14,
  motionHandThresh: 11.0,
  handCoverThresh: 0.15,
  settleFramesNeeded: 2,
  partialOccThresh: 0.28,
  buriedCoverThresh: 0.22,
  maxCardOccludedSec: 25.0,
  replacementClearSec: 3.0,
  maxHandOccludedSec: 5.0,
  emptyRemoveSec: 1.4,
  blinkMaxSec: 2.0,
  patchStillThresh: 18.0,
  matchMemoryBoost: 0.04,
  decklistIdentities: null,
  decklistBoost: 0.05,
  decklistOfflistPenalty: 0.0,
  zonePriors: Object.freeze([]),
  priorAmbiguityGated: true,
  maxTotalPriorBoost: 0.06,
  minRawSimForLock: 0.54,
  includeBacks: false,
  clearMatchSeenOnDiscontinuity: true,
  discontinuityForwardSec: DISCONTINUITY_FORWARD_SEC,
  recordHistory: false,
  maxRemovedTracks: 256,
});

export interface TrackSnapshot {
  readonly frameIndex: number;
  readonly tSec: number;
  readonly trackId: string;
  readonly cls: number;
  readonly state: BoardTrackState;
  readonly provenance: TrackProvenance;
  readonly box: readonly [number, number, number, number];
  readonly quad: Quad | null;
  readonly occludedBy: readonly string[];
  readonly occludedByTrackIds: readonly string[];
  readonly occlusionReasons: readonly string[];
  readonly lockedCardId: string | null;
  readonly lockedName: string | null;
  readonly lockedIdentity: string | null;
  readonly lockConfidence: number;
  readonly rawConfidence: number;
  readonly confirmed: boolean;
  readonly movingDebounced: boolean;
  readonly rawTopId: string | null;
  readonly rawTopName: string | null;
  readonly rawAccepted: boolean;
  readonly qualityScore: number;
  readonly overlapFrac: number;
  readonly motionScore: number;
  readonly propagatedBackward: boolean;
  readonly detIndex: number | null;
}

export interface BoardStepResult {
  readonly frameIndex: number;
  readonly tSec: number;
  readonly discontinuity: boolean;
  readonly tracks: readonly TrackSnapshot[];
  readonly byDetIndex: ReadonlyMap<number, TrackSnapshot>;
}

/** Compatible with `browser/demo/inspector-core.ts#BoardTrackHint`. */
export interface BoardTrackInspectorHint {
  state: BoardTrackState;
  trackId?: string;
  occludedBy?: string | null;
  movingDebounced?: boolean;
  confirmed?: boolean;
}

/** Serialize one `TrackSnapshot` into the Python/TS-aligned JSON schema. */
export function trackSnapshotToJson(s: TrackSnapshot): Record<string, unknown> {
  return {
    schemaVersion: 1,
    frameIndex: s.frameIndex,
    tSec: Math.round(s.tSec * 10_000) / 10_000,
    trackId: s.trackId,
    cls: s.cls,
    state: s.state,
    provenance: s.provenance,
    box: s.box.map((v) => Math.round(v * 1000) / 1000),
    quad: s.quad ? s.quad.map(([x, y]) => [Math.round(x * 1000) / 1000, Math.round(y * 1000) / 1000]) : null,
    occludedBy: [...s.occludedBy],
    occludedByTrackIds: [...s.occludedByTrackIds],
    occlusionReasons: [...s.occlusionReasons],
    lockedCardId: s.lockedCardId,
    lockedName: s.lockedName,
    lockedIdentity: s.lockedIdentity,
    lockConfidence: Math.round(s.lockConfidence * 10_000) / 10_000,
    rawConfidence: Math.round(s.rawConfidence * 10_000) / 10_000,
    confirmed: s.confirmed,
    movingDebounced: s.movingDebounced,
    rawTopId: s.rawTopId,
    rawTopName: s.rawTopName,
    rawAccepted: s.rawAccepted,
    qualityScore: Math.round(s.qualityScore * 1000) / 1000,
    overlapFrac: Math.round(s.overlapFrac * 1000) / 1000,
    motionScore: Math.round(s.motionScore * 100) / 100,
    propagatedBackward: s.propagatedBackward,
    detIndex: s.detIndex,
  };
}

/** Intersection over union of two `[x, y, w, h]` boxes. */
export function boxIou(a: PixelBox, b: PixelBox): number {
  const ix0 = Math.max(a[0], b[0]);
  const iy0 = Math.max(a[1], b[1]);
  const ix1 = Math.min(a[0] + a[2], b[0] + b[2]);
  const iy1 = Math.min(a[1] + a[3], b[1] + b[3]);
  const inter = Math.max(0, ix1 - ix0) * Math.max(0, iy1 - iy0);
  const union = Math.max(1e-6, a[2] * a[3] + b[2] * b[3] - inter);
  return inter / union;
}

/** Fraction of `target` area covered by `occluder`. */
export function boxCoverFrac(target: PixelBox, occluder: PixelBox): number {
  const ix0 = Math.max(target[0], occluder[0]);
  const iy0 = Math.max(target[1], occluder[1]);
  const ix1 = Math.min(target[0] + target[2], occluder[0] + occluder[2]);
  const iy1 = Math.min(target[1] + target[3], occluder[1] + occluder[3]);
  const inter = Math.max(0, ix1 - ix0) * Math.max(0, iy1 - iy0);
  return inter / Math.max(1e-6, target[2] * target[3]);
}

function boxCenter(b: PixelBox): readonly [number, number] {
  return [b[0] + 0.5 * b[2], b[1] + 0.5 * b[3]];
}

function coverFrac(
  targetBox: PixelBox,
  occluderBox: PixelBox,
  targetQuad?: Quad | null,
  occluderQuad?: Quad | null,
): number {
  if (targetQuad && occluderQuad) return quadCoverFrac(targetQuad, occluderQuad);
  return boxCoverFrac(targetBox, occluderBox);
}

/** Minimum-cost gated assignment padded with per-row unmatched dummy columns at `maxCost`.
 *  Matches Python `cardvision.infer.board_graph.solve_gated_assignment`. */
export function solveGatedAssignment(
  cost: readonly (readonly number[])[],
  maxCost = MAX_ASSIGN_COST,
): Array<[number, number]> {
  const nRows = cost.length;
  if (nRows === 0) return [];
  const nCols = cost[0]!.length;
  if (nCols === 0) return [];
  const padded: number[][] = Array.from({ length: nRows }, (_, r) => {
    const row = new Array<number>(nCols + nRows).fill(ASSIGN_INF);
    for (let c = 0; c < nCols; c++) {
      const v = cost[r]![c]!;
      if (v < maxCost) row[c] = v;
    }
    row[nCols + r] = maxCost;
    return row;
  });
  return solveAssignment(padded).filter(([r, c]) => c < nCols && cost[r]![c]! < maxCost);
}

/** Exact minimum-cost rectangular assignment (Kuhn-Munkres / Jonker-Volgenant potentials).
 *  Matches Python `cardvision.infer.board_graph.solve_assignment`. */
export function solveAssignment(cost: readonly (readonly number[])[]): Array<[number, number]> {
  const nRows = cost.length;
  if (nRows === 0) return [];
  const nCols = cost[0]!.length;
  if (nCols === 0) return [];
  const transposed = nRows > nCols;
  const rows = transposed ? nCols : nRows;
  const cols = transposed ? nRows : nCols;
  const mat: number[][] = Array.from({ length: rows }, (_, r) =>
    Array.from({ length: cols }, (_, c) => (transposed ? cost[c]![r]! : cost[r]![c]!)),
  );

  const u = new Float64Array(rows + 1);
  const v = new Float64Array(cols + 1);
  const p = new Int32Array(cols + 1);
  const way = new Int32Array(cols + 1);

  for (let i = 1; i <= rows; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Float64Array(cols + 1).fill(Infinity);
    const used = new Uint8Array(cols + 1);
    do {
      used[j0] = 1;
      const i0 = p[j0]!;
      let delta = Infinity;
      let j1 = 0;
      const rowI0 = mat[i0 - 1]!;
      for (let j = 1; j <= cols; j++) {
        if (!used[j]) {
          const cur = rowI0[j - 1]! - u[i0]! - v[j]!;
          if (cur < minv[j]!) {
            minv[j] = cur;
            way[j] = j0;
          }
          if (minv[j]! < delta) {
            delta = minv[j]!;
            j1 = j;
          }
        }
      }
      for (let j = 0; j <= cols; j++) {
        if (used[j]) {
          u[p[j]!] = u[p[j]!]! + delta;
          v[j] = v[j]! - delta;
        } else {
          minv[j] = minv[j]! - delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do {
      const j1 = way[j0]!;
      p[j0] = p[j1]!;
      j0 = j1;
    } while (j0 !== 0);
  }

  const pairs: Array<[number, number]> = [];
  for (let j = 1; j <= cols; j++) {
    if (p[j]! > 0) {
      const r = p[j]! - 1;
      const c = j - 1;
      pairs.push(transposed ? [c, r] : [r, c]);
    }
  }
  pairs.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return pairs;
}

interface LumaImage {
  readonly width: number;
  readonly height: number;
  readonly srcWidth: number;
  readonly srcHeight: number;
  readonly data: Float32Array;
}

function frameToLuma(frame: Frame, reuse?: Float32Array | null): LumaImage {
  const srcWidth = frame.width;
  const srcHeight = frame.height;
  const width = Math.min(srcWidth, LUMA_MAX_W);
  const height = Math.min(srcHeight, LUMA_MAX_H);
  const size = width * height;
  const out = reuse && reuse.length >= size ? reuse : new Float32Array(size);
  const { data } = frame;
  for (let y = 0; y < height; y++) {
    const sy = Math.floor((y * srcHeight) / height);
    const srcRow = sy * srcWidth;
    const dstRow = y * width;
    for (let x = 0; x < width; x++) {
      const sx = Math.floor((x * srcWidth) / width);
      const p = (srcRow + sx) * 4;
      out[dstRow + x] = 0.299 * data[p]! + 0.587 * data[p + 1]! + 0.114 * data[p + 2]!;
    }
  }
  return { width, height, srcWidth, srcHeight, data: out };
}

function lumaBounds(box: PixelBox, luma: LumaImage): readonly [number, number, number, number] {
  const sx = luma.width / Math.max(1, luma.srcWidth);
  const sy = luma.height / Math.max(1, luma.srcHeight);
  const x0 = Math.max(0, Math.min(luma.width, Math.round(box[0] * sx)));
  const y0 = Math.max(0, Math.min(luma.height, Math.round(box[1] * sy)));
  const x1 = Math.max(0, Math.min(luma.width, Math.round((box[0] + box[2]) * sx)));
  const y1 = Math.max(0, Math.min(luma.height, Math.round((box[1] + box[3]) * sy)));
  return [x0, y0, x1, y1];
}

function boxMotionLuma(box: PixelBox, prev: LumaImage | null, cur: LumaImage | null): number {
  if (!prev || !cur || prev.width !== cur.width || prev.height !== cur.height || cur.width <= 0 || cur.height <= 0) {
    return 0;
  }
  const [x0, y0, x1, y1] = lumaBounds(box, cur);
  if (x1 <= x0 || y1 <= y0) return 0;
  let sum = 0;
  let count = 0;
  for (let y = y0; y < y1; y++) {
    const row = y * cur.width;
    for (let x = x0; x < x1; x++) {
      sum += Math.abs(cur.data[row + x]! - prev.data[row + x]!);
      count += 1;
    }
  }
  return count > 0 ? sum / count : 0;
}

function boxThumb8x8(box: PixelBox, luma: LumaImage | null): Float32Array | null {
  if (!luma || luma.width <= 0 || luma.height <= 0) return null;
  const [x0, y0, x1, y1] = lumaBounds(box, luma);
  const rw = x1 - x0;
  const rh = y1 - y0;
  if (rw <= 0 || rh <= 0) return null;
  const out = new Float32Array(64);
  for (let r = 0; r < 8; r++) {
    const sy = y0 + Math.min(rh - 1, Math.floor((r * rh) / 8));
    for (let c = 0; c < 8; c++) {
      const sx = x0 + Math.min(rw - 1, Math.floor((c * rw) / 8));
      out[r * 8 + c] = luma.data[sy * luma.width + sx]!;
    }
  }
  return out;
}

/** Pure array-math box quality `(glareFrac, sharpness, hazeContrast)` matching
 *  Python `cardvision.infer.board_graph._box_image_quality`. */
function boxImageQuality(box: PixelBox, frame: Frame | null | undefined): readonly [number, number, number] {
  if (!frame || frame.width <= 0 || frame.height <= 0) return [0, 1, 1];
  const srcW = frame.width;
  const srcH = frame.height;
  const x0 = Math.max(0, Math.min(srcW - 1, Math.floor(box[0])));
  const y0 = Math.max(0, Math.min(srcH - 1, Math.floor(box[1])));
  const x1 = Math.max(x0 + 1, Math.min(srcW, Math.ceil(box[0] + box[2])));
  const y1 = Math.max(y0 + 1, Math.min(srcH, Math.ceil(box[1] + box[3])));
  const rw = x1 - x0;
  const rh = y1 - y0;
  if (rw < 4 || rh < 4) return [0, 1, 1];

  const n = QUAL_GRID * QUAL_GRID;
  const luma = new Float64Array(n);
  const { data } = frame;
  let glareHits = 0;
  for (let gy = 0; gy < QUAL_GRID; gy++) {
    const sy = y0 + Math.floor((gy * rh) / QUAL_GRID);
    const srcRow = sy * srcW;
    const dstRow = gy * QUAL_GRID;
    for (let gx = 0; gx < QUAL_GRID; gx++) {
      const sx = x0 + Math.floor((gx * rw) / QUAL_GRID);
      const p = (srcRow + sx) * 4;
      const r = data[p]!;
      const g = data[p + 1]!;
      const b = data[p + 2]!;
      const l = 0.299 * r + 0.587 * g + 0.114 * b;
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      luma[dstRow + gx] = l;
      if (l >= 225 && sat <= 45) glareHits += 1;
    }
  }
  const glareFrac = glareHits / n;

  const innerCount = (QUAL_GRID - 2) * (QUAL_GRID - 2);
  const lap = new Float64Array(innerCount);
  let lapSum = 0;
  let idx = 0;
  for (let gy = 1; gy < QUAL_GRID - 1; gy++) {
    const row = gy * QUAL_GRID;
    for (let gx = 1; gx < QUAL_GRID - 1; gx++) {
      const v =
        luma[row - QUAL_GRID + gx]! +
        luma[row + QUAL_GRID + gx]! +
        luma[row + gx - 1]! +
        luma[row + gx + 1]! -
        4 * luma[row + gx]!;
      lap[idx++] = v;
      lapSum += v;
    }
  }
  const lapMean = lapSum / innerCount;
  let varSum = 0;
  for (let i = 0; i < innerCount; i++) {
    const d = lap[i]! - lapMean;
    varSum += d * d;
  }
  const lapVar = varSum / innerCount;
  const sharpness = 1 - Math.exp(-lapVar / 250);

  const sorted = Float64Array.from(luma).sort();
  const p10 = sorted[Math.floor(0.1 * (n - 1))]!;
  const p90 = sorted[Math.floor(0.9 * (n - 1))]!;
  const hazeContrast = Math.max(0, Math.min(1, (p90 - p10) / 255));
  return [glareFrac, sharpness, hazeContrast];
}

function dotVec(a: Float32Array, b: Float32Array | readonly number[]): number {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) s += a[i]! * b[i]!;
  return s;
}

function toFloat32Copy(v: Float32Array | readonly number[] | null | undefined): Float32Array | null {
  if (!v) return null;
  return v instanceof Float32Array ? v.slice() : Float32Array.from(v);
}

interface ResolvedObs {
  obs: BoardObservation;
  cls: number;
  topCandidates: readonly BoardCandidate[];
  top1Sim: number;
  margin: number;
  rawAccepted: boolean;
  glareFrac: number;
  sharpness: number;
  hazeContrast: number;
  usedSpatialEscalation: boolean;
  overlapFrac: number;
  overlapDetIndices: readonly number[];
  handCoverFrac: number;
  motionScore: number;
  qualityScore: number;
}

interface NormalizedZonePrior {
  readonly name: string;
  readonly rect: readonly [number, number, number, number];
  readonly identities: ReadonlySet<string>;
  readonly boost: number;
  readonly offlistPenalty: number;
}

function normalizeZonePriors(priors: readonly ZonePrior[] | undefined): NormalizedZonePrior[] {
  if (!priors || priors.length === 0) return [];
  return priors.map((zp) => {
    const [x0, y0, x1, y1] = zp.rect;
    if (x1 <= x0 || y1 <= y0) throw new Error(`ZonePrior "${zp.name}" has empty rect [${zp.rect.join(", ")}]`);
    return {
      name: zp.name,
      rect: [x0, y0, x1, y1] as const,
      identities: zp.identities instanceof Set ? zp.identities : new Set(zp.identities),
      boost: zp.boost ?? 0.05,
      offlistPenalty: zp.offlistPenalty ?? 0.0,
    };
  });
}

interface InternalTrack {
  numId: number;
  trackId: string;
  createdFrame: number;
  createdT: number;
  box: [number, number, number, number];
  settledBox: [number, number, number, number];
  quad: Quad | null;
  settledQuad: Quad | null;
  cls: number;
  state: BoardTrackState;
  occludedBy: string[];
  occludedByTrackIds: string[];
  occlusionReasons: string[];
  ageFrames: number;
  seenFrames: number;
  settledStreak: number;
  missFrames: number;
  lastSeenFrame: number;
  lastSeenT: number;
  occludedSinceT: number | null;
  emptySinceT: number | null;
  appearanceEma: Float32Array | null;
  settledThumb: Float32Array | null;
  poolScoreNum: Map<string, number>;
  poolRawMaxSim: Map<string, number>;
  poolMeta: Map<string, { cardId: string; name: string | null }>;
  poolTotalW: number;
  poolUsedPrior: boolean;
  settledObsCount: number;
  lockedIdentity: string | null;
  lockedCardId: string | null;
  lockedName: string | null;
  lockConfidence: number;
  challengerIdentity: string | null;
  challengerStreak: number;
  challengerSinceT: number | null;
  flipEpoch: number;
  unstackedAbove: Set<string>;
  history: TrackSnapshot[];
  historyEpochs: number[];
}

/** Build `BoardObservation` items from a `Pipeline.analyze(...)` `FrameAnalysis`. */
export function observationsFromAnalysis(
  analysis: FrameAnalysis,
  identityOf?: (cardId: string) => string,
): BoardObservation[] {
  const mapId = identityOf ?? ((id: string) => id);
  return analysis.boxes.map((boxResult, idx) => {
    const face = boxResult.face;
    const cands: BoardCandidate[] = [];
    let top1Sim = 0;
    let margin = 0;
    let rawAccepted = false;
    let usedSpatial = false;
    let orientation: number | null = null;
    if (face) {
      top1Sim = face.similarity;
      margin = face.margin;
      rawAccepted = face.accepted;
      usedSpatial = face.geometric !== undefined;
      orientation = face.look;
      if (face.topK && face.topK.length > 0) {
        for (const cand of face.topK) {
          const priorBoost = cand.boostDelta ?? 0;
          cands.push({
            identity: mapId(cand.cardId),
            cardId: cand.cardId,
            name: cand.name,
            similarity: cand.similarity,
            ...(priorBoost > 0 ? { priorBoost } : {}),
          });
        }
      } else if (face.topId) {
        cands.push({
          identity: mapId(face.topId),
          cardId: face.topId,
          name: face.topName,
          similarity: top1Sim,
        });
      }
    }
    const quad = boxResult.quad ?? null;
    const tiltDeg = quad ? quadTiltDeg(quad) : null;
    return {
      detIndex: idx,
      box: boxResult.box,
      detScore: boxResult.score,
      cls: boxResult.cls,
      quad,
      tiltDeg,
      orientation,
      topCandidates: cands,
      top1Sim,
      margin,
      rawAccepted,
      usedSpatialEscalation: usedSpatial,
    };
  });
}

/** Convert a `BoardStepResult` into the `Map<activeBoxIndex, BoardTrackHint>` expected by `buildFrameInspection`. */
export function boardTrackHintsFromStep(step: BoardStepResult): Map<number, BoardTrackInspectorHint> {
  const hints = new Map<number, BoardTrackInspectorHint>();
  for (const [detIndex, snap] of step.byDetIndex.entries()) {
    hints.set(detIndex, {
      state: snap.state,
      trackId: snap.trackId,
      occludedBy: snap.occludedBy.length > 0 ? snap.occludedBy.join(", ") : null,
      movingDebounced: snap.movingDebounced,
      confirmed: snap.confirmed,
    });
  }
  return hints;
}

export class BoardGraph {
  readonly config: Readonly<Required<BoardGraphConfig>>;
  private readonly tracks = new Map<number, InternalTrack>();
  private nextId = 1;
  private frameIndex = 0;
  private lastT: number | null = null;
  private prevLuma: LumaImage | null = null;
  private lumaBufs: [Float32Array, Float32Array] = [
    new Float32Array(LUMA_MAX_W * LUMA_MAX_H),
    new Float32Array(LUMA_MAX_W * LUMA_MAX_H),
  ];
  private lumaSlot = 0;
  private readonly matchSeen = new Set<string>();
  private decklistIdentities: ReadonlySet<string> = new Set();
  private decklistBoost: number;
  private decklistOfflistPenalty: number;
  private zonePriors: NormalizedZonePrior[];
  private archTagToIdents = new Map<string, ReadonlySet<string>>();
  private archIdentToTags = new Map<string, readonly string[]>();
  private archBoost = 0.04;
  private archMinSeeds = 2;
  private archMaxActive = 2;
  private archCleanTau = 0.68;
  private archCleanDelta = 0.08;
  private readonly archVotes = new Map<string, number>();
  private readonly archSeededTracks = new Set<number>();
  private readonly removedOrder: number[] = [];
  private readonly frameAllBoxes = new Map<number, Array<{ box: PixelBox; quad: Quad | null; label: string }>>();
  private readonly frameTimes = new Map<number, number>();
  private readonly discontinuityFrames = new Set<number>();

  constructor(config: BoardGraphConfig = {}) {
    const merged = { ...DEFAULT_BOARD_GRAPH_CONFIG, ...config };
    if (merged.maxRemovedTracks < 0) {
      throw new RangeError(`maxRemovedTracks must be >= 0, got ${merged.maxRemovedTracks}`);
    }
    if (merged.poolTopK < 1) {
      throw new RangeError(`poolTopK must be >= 1, got ${merged.poolTopK}`);
    }
    if (merged.poolQualityPower < 0) {
      throw new RangeError(`poolQualityPower must be >= 0, got ${merged.poolQualityPower}`);
    }
    this.config = Object.freeze(merged);
    this.decklistIdentities = this.config.decklistIdentities
      ? this.config.decklistIdentities instanceof Set
        ? this.config.decklistIdentities
        : new Set(this.config.decklistIdentities)
      : new Set();
    this.decklistBoost = this.config.decklistBoost;
    this.decklistOfflistPenalty = this.config.decklistOfflistPenalty;
    this.zonePriors = normalizeZonePriors(this.config.zonePriors);
  }

  /** Hot-swap the Layer-3 decklist soft prior (e.g. when a streamer shares or changes deck). */
  setDecklistPrior(
    identities: readonly string[] | ReadonlySet<string> | null,
    opts?: { boost?: number; offlistPenalty?: number },
  ): void {
    this.decklistIdentities = identities ? (identities instanceof Set ? identities : new Set(identities)) : new Set();
    if (opts?.boost !== undefined) this.decklistBoost = opts.boost;
    if (opts?.offlistPenalty !== undefined) this.decklistOfflistPenalty = opts.offlistPenalty;
  }

  /** Hot-swap Layer-3 spatial zone soft priors. */
  setZonePriors(priors: readonly ZonePrior[]): void {
    this.zonePriors = normalizeZonePriors(priors);
  }

  /** Enable opt-in narrow-tag auto-inferred archetype priors (zero user decklist).
   *  Tags covering more than `maxTagFrac * bankSize` identities are excluded automatically. */
  setArchetypeCatalog(
    tagToIdentities:
      | ReadonlyMap<string, readonly string[] | ReadonlySet<string>>
      | Record<string, readonly string[] | ReadonlySet<string>>
      | null,
    opts?: ArchetypeCatalogOptions,
  ): void {
    this.archTagToIdents.clear();
    this.archIdentToTags.clear();
    this.archVotes.clear();
    this.archSeededTracks.clear();
    if (!tagToIdentities || !opts || opts.bankSize <= 0) return;
    const maxTagFrac = opts.maxTagFrac ?? 0.02;
    const maxCards = Math.max(1, Math.floor(maxTagFrac * opts.bankSize));
    const entries =
      tagToIdentities instanceof Map ? [...tagToIdentities.entries()] : Object.entries(tagToIdentities);
    const identTags = new Map<string, string[]>();
    for (const [tag, idents] of entries) {
      const fset: ReadonlySet<string> = idents instanceof Set ? new Set(idents) : new Set(idents);
      if (fset.size > 0 && fset.size <= maxCards) {
        this.archTagToIdents.set(tag, fset);
        for (const ident of fset) {
          let list = identTags.get(ident);
          if (!list) {
            list = [];
            identTags.set(ident, list);
          }
          list.push(tag);
        }
      }
    }
    for (const [ident, list] of identTags.entries()) {
      list.sort();
      this.archIdentToTags.set(ident, list);
    }
    this.archBoost = opts.boost ?? 0.04;
    this.archMinSeeds = Math.max(1, Math.floor(opts.minCleanSeeds ?? 2));
    this.archMaxActive = Math.max(1, Math.floor(opts.maxActiveTags ?? 2));
    this.archCleanTau = opts.cleanSeedTau ?? 0.68;
    this.archCleanDelta = opts.cleanSeedDelta ?? 0.08;
  }

  private activeArchetypeIdentities(): Set<string> {
    const out = new Set<string>();
    if (this.archVotes.size === 0 || this.archBoost <= 0) return out;
    const ranked: Array<[number, string]> = [];
    for (const [tag, cnt] of this.archVotes.entries()) {
      if (cnt >= this.archMinSeeds) ranked.push([cnt, tag]);
    }
    ranked.sort((a, b) => b[0] - a[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
    for (let i = 0; i < Math.min(this.archMaxActive, ranked.length); i++) {
      const idents = this.archTagToIdents.get(ranked[i]![1]);
      if (idents) {
        for (const id of idents) out.add(id);
      }
    }
    return out;
  }

  private recordArchetypeSeed(
    trackNumId: number,
    identity: string,
    rawSim: number,
    rawMargin: number,
    usedPrior: boolean,
  ): void {
    if (usedPrior || this.archIdentToTags.size === 0 || this.archSeededTracks.has(trackNumId)) return;
    if (rawSim < this.archCleanTau || rawMargin < this.archCleanDelta) return;
    const tags = this.archIdentToTags.get(identity);
    if (!tags || tags.length === 0) return;
    this.archSeededTracks.add(trackNumId);
    for (const tag of tags) {
      this.archVotes.set(tag, (this.archVotes.get(tag) ?? 0) + 1);
    }
  }

  /** Clear accumulated match-seen and archetype prior state without dropping active tracks. */
  resetMatchMemory(): void {
    this.matchSeen.clear();
    this.archVotes.clear();
    this.archSeededTracks.clear();
  }

  reset(): void {
    this.tracks.clear();
    this.nextId = 1;
    this.frameIndex = 0;
    this.lastT = null;
    this.prevLuma = null;
    this.matchSeen.clear();
    this.archVotes.clear();
    this.archSeededTracks.clear();
    this.removedOrder.length = 0;
    this.frameAllBoxes.clear();
    this.frameTimes.clear();
    this.discontinuityFrames.clear();
  }

  private markRemoved(tr: InternalTrack): void {
    if (tr.state === "REMOVED") return;
    tr.state = "REMOVED";
    tr.occludedBy = [];
    tr.occludedByTrackIds = [];
    tr.occlusionReasons = [];
    if (!this.config.recordHistory) {
      this.removedOrder.push(tr.numId);
      while (this.removedOrder.length > this.config.maxRemovedTracks) {
        const oldId = this.removedOrder.shift();
        if (oldId !== undefined) this.tracks.delete(oldId);
      }
    }
  }

  private applyMatchPrior(
    ro: ResolvedObs,
    frameSize: readonly [number, number] | null,
  ): {
    cands: BoardCandidate[];
    top1Sim: number;
    margin: number;
    rawTop1Sim: number;
    rawMargin: number;
    usedPrior: boolean;
  } {
    if (ro.topCandidates.length === 0) {
      return { cands: [], top1Sim: 0, margin: 0, rawTop1Sim: 0, rawMargin: 0, usedPrior: false };
    }
    const rawByIdent = new Map<string, number>();
    let hasUpstreamBoost = false;
    for (const c of ro.topCandidates) {
      const eb = Math.max(0, c.priorBoost ?? 0);
      if (eb > 0) hasUpstreamBoost = true;
      const rawS = c.similarity - eb;
      const prev = rawByIdent.get(c.identity);
      if (prev === undefined || rawS > prev) rawByIdent.set(c.identity, rawS);
    }
    const rawRanked = [...rawByIdent.entries()].sort(
      (a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
    );
    const [rawTop1Ident, rawTop1Sim0] = rawRanked[0]!;
    const rawRival = rawRanked.length > 1 ? rawRanked[1]![1] : rawTop1Sim0 - ro.margin;
    const rawMargin = rawTop1Sim0 - rawRival;
    void rawTop1Ident;

    const maxBoost = Math.max(0, this.config.maxTotalPriorBoost);
    const baseCands: BoardCandidate[] = ro.topCandidates.map((c) => {
      const eb = Math.max(0, c.priorBoost ?? 0);
      if (eb <= 0) return c;
      const clamped = Math.min(maxBoost, eb);
      return {
        ...c,
        similarity: c.similarity - eb + clamped,
        priorBoost: clamped,
      };
    });

    // Ambiguity gate: never let a prior override an already cleanly-accepted observation.
    const rawClean =
      (!hasUpstreamBoost && ro.rawAccepted) ||
      (rawTop1Sim0 >= this.config.tauSingle && rawMargin >= this.config.deltaSingle);
    if (this.config.priorAmbiguityGated && rawClean) {
      if (!hasUpstreamBoost) {
        return {
          cands: [...ro.topCandidates],
          top1Sim: ro.top1Sim,
          margin: ro.margin,
          rawTop1Sim: rawTop1Sim0,
          rawMargin,
          usedPrior: false,
        };
      }
      const unboosted = ro.topCandidates
        .map((c) => ({
          ...c,
          similarity: c.similarity - Math.max(0, c.priorBoost ?? 0),
          priorBoost: 0,
        }))
        .sort((a, b) => b.similarity - a.similarity || (a.identity < b.identity ? -1 : a.identity > b.identity ? 1 : 0));
      return {
        cands: unboosted,
        top1Sim: rawTop1Sim0,
        margin: rawMargin,
        rawTop1Sim: rawTop1Sim0,
        rawMargin,
        usedPrior: false,
      };
    }

    const ambiguous = ro.overlapFrac >= 0.15 || ro.glareFrac >= 0.12 || rawMargin < 0.06;
    const memBoost = ambiguous && this.matchSeen.size > 0 ? this.config.matchMemoryBoost : 0;
    const hasDeck =
      this.decklistIdentities.size > 0 && (this.decklistBoost !== 0 || this.decklistOfflistPenalty !== 0);
    const activeZones: NormalizedZonePrior[] = [];
    if (this.zonePriors.length > 0 && frameSize && frameSize[0] > 0 && frameSize[1] > 0) {
      const [cx, cy] = boxCenter(ro.obs.box);
      const nx = cx / frameSize[0];
      const ny = cy / frameSize[1];
      for (const zp of this.zonePriors) {
        if (nx >= zp.rect[0] && nx <= zp.rect[2] && ny >= zp.rect[1] && ny <= zp.rect[3]) {
          activeZones.push(zp);
        }
      }
    }
    const archIdents = this.activeArchetypeIdentities();
    if (memBoost <= 0 && !hasDeck && activeZones.length === 0 && archIdents.size === 0) {
      if (!hasUpstreamBoost) {
        return {
          cands: [...ro.topCandidates],
          top1Sim: ro.top1Sim,
          margin: ro.margin,
          rawTop1Sim: rawTop1Sim0,
          rawMargin,
          usedPrior: false,
        };
      }
      const sortedBase = [...baseCands].sort(
        (a, b) => b.similarity - a.similarity || (a.identity < b.identity ? -1 : a.identity > b.identity ? 1 : 0),
      );
      const top1B = sortedBase[0]!;
      let rivalB = top1B.similarity - rawMargin;
      for (let i = 1; i < sortedBase.length; i++) {
        if (sortedBase[i]!.identity !== top1B.identity) {
          rivalB = sortedBase[i]!.similarity;
          break;
        }
      }
      return {
        cands: sortedBase,
        top1Sim: top1B.similarity,
        margin: top1B.similarity - rivalB,
        rawTop1Sim: rawByIdent.get(top1B.identity) ?? rawTop1Sim0,
        rawMargin,
        usedPrior: true,
      };
    }

    let appliedAny = hasUpstreamBoost;
    const adj = baseCands
      .map((c) => {
        const existing = Math.max(0, c.priorBoost ?? 0);
        let delta = 0;
        if (memBoost > 0 && this.matchSeen.has(c.identity)) delta += memBoost;
        if (hasDeck) {
          delta += this.decklistIdentities.has(c.identity) ? this.decklistBoost : -this.decklistOfflistPenalty;
        }
        for (const zp of activeZones) {
          delta += zp.identities.has(c.identity) ? zp.boost : -zp.offlistPenalty;
        }
        if (archIdents.size > 0 && archIdents.has(c.identity)) delta += this.archBoost;
        if (delta > 0) delta = Math.min(delta, Math.max(0, maxBoost - existing));
        if (delta !== 0) appliedAny = true;
        return { ...c, similarity: c.similarity + delta, priorBoost: Math.max(0, existing + delta) };
      })
      .sort((a, b) => b.similarity - a.similarity || (a.identity < b.identity ? -1 : a.identity > b.identity ? 1 : 0));
    const top1 = adj[0]!;
    let rival = top1.similarity - rawMargin;
    for (let i = 1; i < adj.length; i++) {
      if (adj[i]!.identity !== top1.identity) {
        rival = adj[i]!.similarity;
        break;
      }
    }
    const rawTop1Sim = rawByIdent.get(top1.identity) ?? rawTop1Sim0;
    return {
      cands: adj,
      top1Sim: top1.similarity,
      margin: top1.similarity - rival,
      rawTop1Sim,
      rawMargin,
      usedPrior: appliedAny,
    };
  }

  private updateBelief(
    tr: InternalTrack,
    ro: ResolvedObs,
    tSec: number,
    frameSize: readonly [number, number] | null,
    newlySeen?: Set<string>,
  ): void {
    if (tr.cls !== 0 || ro.topCandidates.length === 0) return;
    const { cands, top1Sim, margin, rawTop1Sim, rawMargin, usedPrior } = this.applyMatchPrior(ro, frameSize);
    const top1 = cands[0]!;

    if (tr.lockedIdentity !== null && top1.identity !== tr.lockedIdentity) {
      const emb = ro.obs.embedding;
      const appCos = emb && tr.appearanceEma ? dotVec(tr.appearanceEma, emb) : 0;
      const strongVisual =
        ro.qualityScore >= 0.55 &&
        ro.overlapFrac < 0.18 &&
        top1Sim >= this.config.tauSingle &&
        margin >= this.config.deltaSingle &&
        rawTop1Sim >= this.config.minRawSimForLock;
      const appDissimilar = !emb || !tr.appearanceEma || appCos < 0.62;
      if (strongVisual) {
        if (tr.challengerIdentity === top1.identity) tr.challengerStreak += 1;
        else {
          tr.challengerIdentity = top1.identity;
          tr.challengerStreak = 1;
          tr.challengerSinceT = tSec;
        }
        const allowBreak =
          (appDissimilar && tr.challengerStreak >= 3) ||
          (!appDissimilar &&
            tr.challengerStreak >= 3 &&
            tr.challengerSinceT !== null &&
            tSec - tr.challengerSinceT >= 0.4 - 1e-6);
        if (allowBreak) {
          tr.poolScoreNum.clear();
          tr.poolRawMaxSim.clear();
          tr.poolMeta.clear();
          tr.poolTotalW = 0;
          tr.poolUsedPrior = false;
          tr.settledObsCount = 0;
          tr.lockedIdentity = top1.identity;
          tr.lockedCardId = top1.cardId;
          tr.lockedName = top1.name;
          tr.lockConfidence = top1Sim;
          if (emb) tr.appearanceEma = toFloat32Copy(emb);
          tr.challengerIdentity = null;
          tr.challengerStreak = 0;
          tr.challengerSinceT = null;
          (newlySeen ?? this.matchSeen).add(top1.identity);
          return;
        }
      } else {
        tr.challengerStreak = Math.max(0, tr.challengerStreak - 1);
        if (tr.challengerStreak === 0) {
          tr.challengerIdentity = null;
          tr.challengerSinceT = null;
        }
      }
      return;
    } else {
      tr.challengerIdentity = null;
      tr.challengerStreak = 0;
      tr.challengerSinceT = null;
    }

    // Continuous quality-weighted top-K cosine pooling with conservative missing-frame floor
    const rawLookup = new Map<string, number>();
    for (const c of ro.topCandidates) {
      const rawS = c.similarity - Math.max(0, c.priorBoost ?? 0);
      const prev = rawLookup.get(c.identity);
      if (prev === undefined || rawS > prev) rawLookup.set(c.identity, rawS);
    }

    const deduped: BoardCandidate[] = [];
    const seenIds = new Set<string>();
    for (const c of cands) {
      if (seenIds.has(c.identity)) continue;
      seenIds.add(c.identity);
      deduped.push(c);
      if (deduped.length >= this.config.poolTopK) break;
    }

    const w = Math.pow(Math.max(0.01, ro.qualityScore), this.config.poolQualityPower);
    const floorSim = Math.min(deduped[deduped.length - 1]!.similarity - 0.02, this.config.poolMissingFloor);
    for (const c of deduped) {
      if (!tr.poolScoreNum.has(c.identity)) {
        tr.poolScoreNum.set(c.identity, tr.poolTotalW * 0.35);
      }
      tr.poolScoreNum.set(c.identity, tr.poolScoreNum.get(c.identity)! + w * c.similarity);
      tr.poolRawMaxSim.set(
        c.identity,
        Math.max(tr.poolRawMaxSim.get(c.identity) ?? 0, rawLookup.get(c.identity) ?? c.similarity),
      );
      tr.poolMeta.set(c.identity, { cardId: c.cardId, name: c.name });
    }
    for (const ident of tr.poolScoreNum.keys()) {
      if (!seenIds.has(ident)) {
        tr.poolScoreNum.set(ident, tr.poolScoreNum.get(ident)! + w * floorSim);
      }
    }
    tr.poolTotalW += w;
    tr.settledObsCount += 1;
    if (usedPrior) tr.poolUsedPrior = true;

    const emb = ro.obs.embedding;
    if (emb && ro.qualityScore >= 0.45) {
      if (!tr.appearanceEma) {
        tr.appearanceEma = toFloat32Copy(emb);
      } else {
        const ema = new Float32Array(tr.appearanceEma.length);
        let sumSq = 0;
        for (let k = 0; k < ema.length; k++) {
          const v = 0.8 * tr.appearanceEma[k]! + 0.2 * emb[k]!;
          ema[k] = v;
          sumSq += v * v;
        }
        const inv = 1 / Math.max(1e-8, Math.sqrt(sumSq));
        for (let k = 0; k < ema.length; k++) ema[k] = ema[k]! * inv;
        tr.appearanceEma = ema;
      }
    }

    const invW = 1 / Math.max(1e-8, tr.poolTotalW);
    const ranked: Array<[string, number]> = [];
    for (const [ident, num] of tr.poolScoreNum.entries()) {
      ranked.push([ident, num * invW]);
    }
    ranked.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const [bestId, bestPoolSim] = ranked[0]!;
    const secondPoolSim = ranked.length > 1 ? ranked[1]![1] : 0;
    const pooledMargin = bestPoolSim - secondPoolSim;
    const bestRawSim = tr.poolRawMaxSim.get(bestId) ?? 0;

    const cleanFrame =
      ro.qualityScore >= 0.5 &&
      ro.overlapFrac < 0.15 &&
      ro.glareFrac <= this.config.fastLockMaxGlare &&
      ro.sharpness >= this.config.fastLockMinSharpness &&
      ro.hazeContrast >= this.config.fastLockMinHaze;
    const singleLock =
      cleanFrame &&
      top1Sim >= this.config.tauSingle &&
      margin >= this.config.deltaSingle &&
      rawTop1Sim >= this.config.minRawSimForLock;
    const consensusLock =
      tr.settledObsCount >= this.config.minConsensusObs &&
      tr.poolTotalW >= this.config.minPoolWeight &&
      bestPoolSim >= this.config.tauConsensus &&
      pooledMargin >= this.config.deltaConsensus &&
      bestRawSim >= this.config.minRawSimForLock;

    if (singleLock) {
      tr.lockedIdentity = top1.identity;
      tr.lockedCardId = top1.cardId;
      tr.lockedName = top1.name;
      tr.lockConfidence = Math.max(tr.lockConfidence, top1Sim);
      this.recordArchetypeSeed(tr.numId, top1.identity, rawTop1Sim, rawMargin, usedPrior);
      (newlySeen ?? this.matchSeen).add(top1.identity);
    } else if (consensusLock) {
      const meta = tr.poolMeta.get(bestId)!;
      tr.lockedIdentity = bestId;
      tr.lockedCardId = meta.cardId;
      tr.lockedName = meta.name;
      tr.lockConfidence = Math.max(tr.lockConfidence, bestPoolSim);
      this.recordArchetypeSeed(tr.numId, bestId, bestRawSim, pooledMargin, tr.poolUsedPrior);
      (newlySeen ?? this.matchSeen).add(bestId);
    }
  }

  private resolveObservations(
    observations: readonly BoardObservation[],
    handRegions: readonly { box: PixelBox; quad: Quad | null }[],
    prevLuma: LumaImage | null,
    curLuma: LumaImage | null,
    frame: Frame | null | undefined,
  ): ResolvedObs[] {
    return observations.map((obs, i) => {
      let ovFrac = obs.overlapFrac;
      let ovIndices = obs.overlapDetIndices;
      if (ovFrac === undefined || ovIndices === undefined) {
        let maxCov = 0;
        const list: number[] = [];
        for (let j = 0; j < observations.length; j++) {
          if (i === j) continue;
          const other = observations[j]!;
          const cov = coverFrac(obs.box, other.box, obs.quad, other.quad);
          if (cov > 0.08) list.push(other.detIndex);
          if (cov > maxCov) maxCov = cov;
        }
        if (ovFrac === undefined) ovFrac = maxCov;
        if (ovIndices === undefined) ovIndices = list;
      }
      let handCov = 0;
      for (const hr of handRegions) {
        const c = coverFrac(obs.box, hr.box, obs.quad, hr.quad);
        if (c > handCov) handCov = c;
      }
      const cls = obs.cls ?? 0;
      let autoG = 0;
      let autoS = 1;
      let autoH = 1;
      if (obs.glareFrac == null || obs.sharpness == null || obs.hazeContrast == null) {
        if (cls === 0 && frame) {
          [autoG, autoS, autoH] = boxImageQuality(obs.box, frame);
        }
      }
      const glareFrac = obs.glareFrac ?? autoG;
      const sharpness = obs.sharpness ?? autoS;
      const hazeContrast = obs.hazeContrast ?? autoH;
      const motionScore = obs.motionScore !== undefined ? obs.motionScore : boxMotionLuma(obs.box, prevLuma, curLuma);
      const qualityScore =
        obs.qualityScore !== undefined
          ? obs.qualityScore
          : Math.max(0, 1 - 1.2 * Math.max(ovFrac, handCov)) *
            Math.max(0, 1 - motionScore / Math.max(1, this.config.motionHandThresh * 2)) *
            Math.max(0, 1 - 1.6 * glareFrac) *
            (0.2 + 0.8 * sharpness) *
            (0.4 + 0.6 * Math.min(1, hazeContrast / 0.55)) *
            Math.min(1, Math.max(0.2, obs.detScore));
      return {
        obs,
        cls,
        topCandidates: obs.topCandidates ?? [],
        top1Sim: obs.top1Sim ?? 0,
        margin: obs.margin ?? 0,
        rawAccepted: obs.rawAccepted ?? false,
        glareFrac,
        sharpness,
        hazeContrast,
        usedSpatialEscalation: obs.usedSpatialEscalation ?? false,
        overlapFrac: ovFrac,
        overlapDetIndices: ovIndices,
        handCoverFrac: handCov,
        motionScore,
        qualityScore,
      };
    });
  }

  /** Process one frame causally and return live track states. */
  step(
    tSec: number,
    observations: readonly BoardObservation[],
    frame?: Frame | null,
    opts?: BoardStepOptions,
  ): BoardStepResult {
    const fIdx = this.frameIndex;
    this.frameIndex += 1;
    let curLuma: LumaImage | null = null;
    if (frame) {
      this.lumaSlot = 1 - this.lumaSlot;
      curLuma = frameToLuma(frame, this.lumaBufs[this.lumaSlot]);
    }
    const frameSize: readonly [number, number] | null =
      opts?.frameSize ?? (curLuma ? [curLuma.srcWidth, curLuma.srcHeight] : null);
    const discontinuity = this.lastT !== null && isDiscontinuity(this.lastT, tSec, this.config.discontinuityForwardSec);
    if (discontinuity) {
      for (const tr of this.tracks.values()) {
        if (tr.state !== "REMOVED") this.markRemoved(tr);
      }
      this.prevLuma = null;
      if (this.config.clearMatchSeenOnDiscontinuity) {
        this.matchSeen.clear();
        this.archVotes.clear();
        this.archSeededTracks.clear();
      }
      if (this.config.recordHistory) this.discontinuityFrames.add(fIdx);
    }

    const prevLuma = this.prevLuma;
    const cardObs: BoardObservation[] = [];
    const allHands: Array<{ box: PixelBox; quad: Quad | null }> = [];
    for (const o of observations) {
      if ((o.cls ?? 0) === DETECTOR_HAND_CLASS) allHands.push({ box: o.box, quad: o.quad ?? null });
      else cardObs.push(o);
    }
    if (opts?.handBoxes) {
      for (const hb of opts.handBoxes) allHands.push({ box: hb, quad: null });
    }
    const resolved = this.resolveObservations(cardObs, allHands, prevLuma, curLuma, frame);
    const activeIds = [...this.tracks.values()]
      .filter((tr) => tr.state !== "REMOVED")
      .map((tr) => tr.numId)
      .sort((a, b) => a - b);

    const matchedOids = new Set<number>();
    const detToTid = new Map<number, number>();
    const frameNewlySeen = new Set<string>();

    // 1. Exact Kuhn-Munkres association with dummy unmatched columns + Z-Stack Gate + Z-Unstack Bonus
    if (activeIds.length > 0 && resolved.length > 0) {
      const cost: number[][] = Array.from({ length: activeIds.length }, () => new Array<number>(resolved.length).fill(ASSIGN_INF));
      for (let ti = 0; ti < activeIds.length; ti++) {
        const tr = this.tracks.get(activeIds[ti]!)!;
        const [tcx, tcy] = boxCenter(tr.box);
        const tScale = Math.max(20, Math.min(tr.box[2], tr.box[3]));
        for (let oi = 0; oi < resolved.length; oi++) {
          const ro = resolved[oi]!;
          const obs = ro.obs;
          const bestIou = Math.max(boxIou(tr.box, obs.box), boxIou(tr.settledBox, obs.box));
          if (tr.cls !== ro.cls && bestIou < 0.65) continue;
          const [ocx, ocy] = boxCenter(obs.box);
          const distNorm = Math.hypot(ocx - tcx, ocy - tcy) / tScale;
          const maxDist = tr.state === "MOVING" || tr.state === "OCCLUDED_BY" || tr.state === "MISSING" ? 1.6 : 1.15;
          if (bestIou < 0.08 && distNorm > maxDist) continue;

          const obsTopIdent = ro.topCandidates[0]?.identity ?? null;
          if (
            ro.handCoverFrac < this.config.handCoverThresh &&
            tr.lockedIdentity !== null &&
            ro.rawAccepted &&
            obsTopIdent !== null &&
            obsTopIdent !== tr.lockedIdentity
          ) {
            if (obs.embedding && tr.appearanceEma) {
              const cSim = dotVec(tr.appearanceEma, obs.embedding);
              if (ro.qualityScore >= 0.2 && cSim < 0.56) continue;
            } else if (ro.qualityScore >= 0.35 && ro.top1Sim >= this.config.tauSingle && ro.margin >= this.config.deltaSingle) {
              continue;
            }
          }

          let appBonus = 0;
          if (tr.appearanceEma && obs.embedding) {
            appBonus = 0.45 * Math.max(0, dotVec(tr.appearanceEma, obs.embedding));
          }
          let unstackBonus = 0;
          if ((tr.state === "OCCLUDED_BY" || tr.state === "MISSING") && tr.lockedIdentity !== null && obsTopIdent === tr.lockedIdentity) {
            if (bestIou >= 0.15 || distNorm <= 0.75) unstackBonus = 0.25;
          }
          cost[ti]![oi] = 1 - bestIou + 0.35 * distNorm - appBonus - unstackBonus;
        }
      }

      for (const [ti, oi] of solveGatedAssignment(cost, MAX_ASSIGN_COST)) {
        matchedOids.add(oi);
        detToTid.set(resolved[oi]!.obs.detIndex, activeIds[ti]!);
      }
    }

    // 2. Spawn new tracks for unmatched detections
    for (let oi = 0; oi < resolved.length; oi++) {
      if (matchedOids.has(oi)) continue;
      const ro = resolved[oi]!;
      const obs = ro.obs;
      const numId = this.nextId++;
      const tr: InternalTrack = {
        numId,
        trackId: `T${numId}`,
        createdFrame: fIdx,
        createdT: tSec,
        box: [obs.box[0], obs.box[1], obs.box[2], obs.box[3]],
        settledBox: [obs.box[0], obs.box[1], obs.box[2], obs.box[3]],
        quad: obs.quad ?? null,
        settledQuad: obs.quad ?? null,
        cls: ro.cls,
        state: "TENTATIVE",
        occludedBy: [],
        occludedByTrackIds: [],
        occlusionReasons: [],
        ageFrames: 1,
        seenFrames: 1,
        settledStreak: 0,
        missFrames: 0,
        lastSeenFrame: fIdx,
        lastSeenT: tSec,
        occludedSinceT: null,
        emptySinceT: null,
        appearanceEma: toFloat32Copy(obs.embedding),
        settledThumb: null,
        poolScoreNum: new Map(),
        poolRawMaxSim: new Map(),
        poolMeta: new Map(),
        poolTotalW: 0,
        poolUsedPrior: false,
        settledObsCount: 0,
        lockedIdentity: null,
        lockedCardId: null,
        lockedName: null,
        lockConfidence: 0,
        challengerIdentity: null,
        challengerStreak: 0,
        challengerSinceT: null,
        flipEpoch: 0,
        unstackedAbove: new Set(),
        history: [],
        historyEpochs: [],
      };
      this.tracks.set(numId, tr);
      detToTid.set(obs.detIndex, numId);
      if (
        ro.motionScore < this.config.motionHandThresh &&
        ro.overlapFrac < this.config.partialOccThresh &&
        ro.handCoverFrac < this.config.handCoverThresh
      ) {
        tr.settledStreak = 1;
        tr.settledThumb = boxThumb8x8(obs.box, curLuma);
        this.updateBelief(tr, ro, tSec, frameSize, frameNewlySeen);
        if (fIdx === 0 || tr.lockedIdentity !== null || tr.cls !== 0) tr.state = "VISIBLE";
      } else if (ro.handCoverFrac >= this.config.handCoverThresh) {
        tr.state = "OCCLUDED_BY";
        tr.occludedBy = ["HAND"];
        tr.occludedByTrackIds = [];
        tr.occlusionReasons = ["HAND"];
      }
    }

    const tidToRo = new Map<number, ResolvedObs>();
    for (const ro of resolved) {
      const tid = detToTid.get(ro.obs.detIndex);
      if (tid !== undefined) tidToRo.set(tid, ro);
    }

    // 3. Record Z-unstack relationships before updating matched existing tracks
    const byLabel = new Map<string, InternalTrack>();
    for (const tr of this.tracks.values()) {
      if (tr.state !== "REMOVED") byLabel.set(tr.trackId, tr);
    }
    for (const tid of activeIds) {
      if (!tidToRo.has(tid)) continue;
      const tr = this.tracks.get(tid)!;
      tr.unstackedAbove.clear();
      if (tr.state === "OCCLUDED_BY") {
        for (const ref of tr.occludedBy) {
          const topTr = byLabel.get(ref);
          if (topTr && !tidToRo.has(topTr.numId)) {
            topTr.unstackedAbove.add(tr.trackId);
          }
        }
      }
    }

    // 3b. Update matched existing tracks
    for (const tid of activeIds) {
      const tr = this.tracks.get(tid)!;
      const ro = tidToRo.get(tid);
      if (!ro) continue;
      const obs = ro.obs;
      const prevSeenT = tr.lastSeenT;
      tr.ageFrames += 1;
      tr.seenFrames += 1;
      tr.missFrames = 0;
      tr.emptySinceT = null;
      tr.lastSeenFrame = fIdx;
      tr.lastSeenT = tSec;
      tr.occludedSinceT = null;
      tr.quad = obs.quad ?? null;

      // Handle in-place face <-> back flip cleanly: reset face identity & belief.
      if (tr.cls !== ro.cls) {
        tr.cls = ro.cls;
        tr.flipEpoch += 1;
        tr.lockedIdentity = null;
        tr.lockedCardId = null;
        tr.lockedName = null;
        tr.lockConfidence = 0;
        tr.poolScoreNum.clear();
        tr.poolRawMaxSim.clear();
        tr.poolMeta.clear();
        tr.poolTotalW = 0;
        tr.poolUsedPrior = false;
        tr.settledObsCount = 0;
        tr.appearanceEma = null;
        tr.challengerIdentity = null;
        tr.challengerStreak = 0;
        tr.challengerSinceT = null;
        tr.state = "TENTATIVE";
        tr.settledStreak = 0;
        tr.occludedBy = [];
        tr.occludedByTrackIds = [];
        tr.occlusionReasons = [];
      }

      const [tcx, tcy] = boxCenter(tr.box);
      const [ocx, ocy] = boxCenter(obs.box);
      const shortS = Math.max(20, Math.min(tr.box[2], tr.box[3]));
      const dtSec = Math.max(0.05, Math.min(2.0, tSec - prevSeenT));
      const velFrac = Math.hypot(ocx - tcx, ocy - tcy) / shortS / (dtSec / REF_STEP_DT_SEC);
      const arPrev = tr.box[2] / Math.max(1, tr.box[3]);
      const arNow = obs.box[2] / Math.max(1, obs.box[3]);
      const aspectFlip = (arPrev < 0.92 && arNow > 1.08) || (arPrev > 1.08 && arNow < 0.92);

      const alphaBox = velFrac > 0.08 || aspectFlip ? 0.75 : 0.35;
      tr.box = [
        alphaBox * obs.box[0] + (1 - alphaBox) * tr.box[0],
        alphaBox * obs.box[1] + (1 - alphaBox) * tr.box[1],
        alphaBox * obs.box[2] + (1 - alphaBox) * tr.box[2],
        alphaBox * obs.box[3] + (1 - alphaBox) * tr.box[3],
      ];

      const occNeighbors: string[] = [];
      for (const od of ro.overlapDetIndices) {
        const ntid = detToTid.get(od);
        if (ntid !== undefined && ntid !== tid) occNeighbors.push(`T${ntid}`);
      }
      const isHandCovered = ro.handCoverFrac >= this.config.handCoverThresh;
      const isMoving = velFrac > this.config.moveVelFrac || aspectFlip || ro.motionScore >= this.config.motionHandThresh;
      const isHeavyOverlap = ro.overlapFrac >= this.config.partialOccThresh;

      if (isMoving) {
        tr.state = "MOVING";
        tr.settledStreak = 0;
        tr.occludedByTrackIds = [];
        if (isHandCovered) {
          tr.occludedBy = ["HAND"];
          tr.occlusionReasons = ["HAND"];
        } else if (ro.motionScore >= this.config.motionHandThresh) {
          tr.occludedBy = ["HAND/MOTION"];
          tr.occlusionReasons = ["MOTION"];
        } else {
          tr.occludedBy = [];
          tr.occlusionReasons = [];
        }
      } else if (isHandCovered) {
        tr.state = "OCCLUDED_BY";
        tr.occludedBy = ["HAND"];
        tr.occludedByTrackIds = [];
        tr.occlusionReasons = ["HAND"];
        tr.settledStreak = 0;
        if (tr.lockedIdentity === null && ro.usedSpatialEscalation) this.updateBelief(tr, ro, tSec, frameSize, frameNewlySeen);
      } else if (isHeavyOverlap) {
        tr.state = "OCCLUDED_BY";
        tr.occludedBy = occNeighbors.length > 0 ? occNeighbors : ["NEIGHBOR"];
        tr.occludedByTrackIds = [...occNeighbors];
        tr.occlusionReasons = occNeighbors.length > 0 ? ["CARD"] : ["NEIGHBOR"];
        tr.settledStreak = 0;
        if (tr.lockedIdentity === null && ro.usedSpatialEscalation) this.updateBelief(tr, ro, tSec, frameSize, frameNewlySeen);
      } else {
        tr.settledStreak += 1;
        tr.occludedBy = [];
        tr.occludedByTrackIds = [];
        tr.occlusionReasons = [];
        if (tr.settledStreak >= this.config.settleFramesNeeded || tr.state === "VISIBLE") {
          tr.state = "VISIBLE";
          tr.settledBox = [tr.box[0], tr.box[1], tr.box[2], tr.box[3]];
          tr.settledQuad = tr.quad;
          tr.settledThumb = boxThumb8x8(tr.box, curLuma);
          this.updateBelief(tr, ro, tSec, frameSize, frameNewlySeen);
        } else if (tr.state === "TENTATIVE") {
          this.updateBelief(tr, ro, tSec, frameSize, frameNewlySeen);
          if (tr.lockedIdentity !== null || tr.cls !== 0) tr.state = "VISIBLE";
        }
      }
    }

    // 4. Handle unmatched active tracks: OCCLUDED_BY(card/hand) vs MISSING(motion/blink/pending) vs REMOVED
    for (const tid of activeIds) {
      if (tidToRo.has(tid)) continue;
      const tr = this.tracks.get(tid)!;
      tr.ageFrames += 1;
      tr.missFrames += 1;
      if (tr.state === "TENTATIVE" && tr.missFrames >= 2) {
        this.markRemoved(tr);
        continue;
      }

      const coveringCards: string[] = [];
      const coveringTrackIds: string[] = [];
      let directlyReplaced = false;
      for (const ro of resolved) {
        const cov = coverFrac(tr.settledBox, ro.obs.box, tr.settledQuad, ro.obs.quad);
        if (cov >= this.config.buriedCoverThresh) {
          const ntid = detToTid.get(ro.obs.detIndex);
          const lbl = ntid !== undefined ? `T${ntid}` : "CARD";
          if (tr.unstackedAbove.has(lbl)) continue;
          coveringCards.push(lbl);
          if (ntid !== undefined) {
            coveringTrackIds.push(lbl);
            const otherTr = this.tracks.get(ntid);
            if (
              cov >= 0.65 &&
              otherTr !== undefined &&
              tr.lockedIdentity !== null &&
              otherTr.lockedIdentity !== null &&
              otherTr.lockedIdentity !== tr.lockedIdentity
            ) {
              directlyReplaced = true;
            }
          }
        }
      }

      const coveringHand = allHands.some(
        (hr) => coverFrac(tr.settledBox, hr.box, tr.settledQuad, hr.quad) >= this.config.handCoverThresh,
      );

      const localMotion = boxMotionLuma(tr.settledBox, prevLuma, curLuma);
      const thumbNow = boxThumb8x8(tr.settledBox, curLuma);
      let patchDiff = 30;
      if (thumbNow && tr.settledThumb) {
        let diffSum = 0;
        for (let k = 0; k < 64; k++) diffSum += Math.abs(thumbNow[k]! - tr.settledThumb[k]!);
        patchDiff = diffSum / 64;
      }
      const missSec = tSec - tr.lastSeenT;

      if (coveringCards.length > 0) {
        if (tr.occludedSinceT === null) tr.occludedSinceT = tSec;
        const maxOccSec = directlyReplaced
          ? Math.min(this.config.maxCardOccludedSec, this.config.replacementClearSec)
          : this.config.maxCardOccludedSec;
        if (tSec - tr.occludedSinceT <= maxOccSec) {
          tr.state = "OCCLUDED_BY";
          tr.occludedBy = coveringCards;
          tr.occludedByTrackIds = coveringTrackIds;
          tr.occlusionReasons = ["CARD"];
          tr.emptySinceT = null;
        } else {
          this.markRemoved(tr);
        }
      } else if (coveringHand) {
        if (tr.occludedSinceT === null) tr.occludedSinceT = tSec;
        if (tSec - tr.occludedSinceT <= this.config.maxHandOccludedSec) {
          tr.state = "OCCLUDED_BY";
          tr.occludedBy = ["HAND"];
          tr.occludedByTrackIds = [];
          tr.occlusionReasons = ["HAND"];
          tr.emptySinceT = null;
        } else {
          this.markRemoved(tr);
        }
      } else if (localMotion >= this.config.motionHandThresh * 0.75) {
        if (tr.occludedSinceT === null) tr.occludedSinceT = tSec;
        if (tSec - tr.occludedSinceT <= this.config.maxHandOccludedSec) {
          tr.state = "MISSING";
          tr.occludedBy = ["HAND/MOTION"];
          tr.occludedByTrackIds = [];
          tr.occlusionReasons = ["MOTION"];
          tr.emptySinceT = null;
        } else {
          this.markRemoved(tr);
        }
      } else if (thumbNow && tr.settledThumb && patchDiff < this.config.patchStillThresh && missSec <= this.config.blinkMaxSec) {
        if (tr.occludedSinceT === null) tr.occludedSinceT = tSec;
        tr.state = "MISSING";
        tr.occludedBy = ["DET_BLINK/GLARE"];
        tr.occludedByTrackIds = [];
        tr.occlusionReasons = ["DET_BLINK"];
        tr.emptySinceT = null;
      } else {
        if (tr.emptySinceT === null) tr.emptySinceT = tSec;
        if (tSec - tr.emptySinceT >= this.config.emptyRemoveSec) {
          this.markRemoved(tr);
        } else {
          if (tr.occludedSinceT === null) tr.occludedSinceT = tSec;
          tr.state = "MISSING";
          tr.occludedBy = ["PENDING_CLEAR"];
          tr.occludedByTrackIds = [];
          tr.occlusionReasons = ["PENDING_CLEAR"];
        }
      }
    }

    // 5. Z-Unstack Cycle Resolver
    this.resolveOcclusionCycles(tidToRo);

    // 6. Emit per-frame snapshots for active tracks (face-only unless includeBacks=true)
    const snaps: TrackSnapshot[] = [];
    const byDet = new Map<number, TrackSnapshot>();
    const sortedTids = [...this.tracks.keys()].sort((a, b) => a - b);
    for (const tid of sortedTids) {
      const tr = this.tracks.get(tid)!;
      if (tr.state === "REMOVED" || (!this.config.includeBacks && tr.cls !== 0)) continue;
      const ro = tidToRo.get(tid);
      const obs = ro?.obs ?? null;
      const snap: TrackSnapshot = {
        frameIndex: fIdx,
        tSec,
        trackId: tr.trackId,
        cls: tr.cls,
        state: tr.state,
        provenance: obs ? "observed" : "carried",
        box: obs ? [tr.box[0], tr.box[1], tr.box[2], tr.box[3]] : [tr.settledBox[0], tr.settledBox[1], tr.settledBox[2], tr.settledBox[3]],
        quad: obs ? tr.quad : tr.settledQuad,
        occludedBy: [...tr.occludedBy],
        occludedByTrackIds: [...tr.occludedByTrackIds],
        occlusionReasons: [...tr.occlusionReasons],
        lockedCardId: tr.lockedCardId,
        lockedName: tr.lockedName,
        lockedIdentity: tr.lockedIdentity,
        lockConfidence: tr.lockConfidence,
        rawConfidence: ro ? ro.top1Sim : 0,
        confirmed: tr.lockedIdentity !== null,
        movingDebounced: tr.state === "MOVING",
        rawTopId: ro && ro.topCandidates.length > 0 ? ro.topCandidates[0]!.cardId : null,
        rawTopName: ro && ro.topCandidates.length > 0 ? ro.topCandidates[0]!.name : null,
        rawAccepted: ro ? ro.rawAccepted : false,
        qualityScore: ro ? ro.qualityScore : 0,
        overlapFrac: ro ? ro.overlapFrac : 1,
        motionScore: ro ? ro.motionScore : boxMotionLuma(tr.settledBox, prevLuma, curLuma),
        propagatedBackward: false,
        detIndex: obs ? obs.detIndex : null,
      };
      if (this.config.recordHistory) {
        tr.history.push(snap);
        tr.historyEpochs.push(tr.flipEpoch);
      }
      snaps.push(snap);
      if (obs) byDet.set(obs.detIndex, snap);
    }

    if (this.config.recordHistory) {
      this.frameTimes.set(fIdx, tSec);
      this.frameAllBoxes.set(
        fIdx,
        resolved.map((ro) => {
          const tid = detToTid.get(ro.obs.detIndex);
          return { box: ro.obs.box, quad: ro.obs.quad ?? null, label: tid !== undefined ? `T${tid}` : "CARD" };
        }),
      );
    }
    for (const ident of frameNewlySeen) this.matchSeen.add(ident);
    this.lastT = tSec;
    this.prevLuma = curLuma;
    return { frameIndex: fIdx, tSec, discontinuity, tracks: snaps, byDetIndex: byDet };
  }

  private resolveOcclusionCycles(tidToRo: ReadonlyMap<number, ResolvedObs>): void {
    const byLabel = new Map<string, InternalTrack>();
    for (const tr of this.tracks.values()) {
      if (tr.state !== "REMOVED") byLabel.set(tr.trackId, tr);
    }
    for (const tr of byLabel.values()) {
      if (tr.occludedBy.length === 0) continue;
      const cleaned: string[] = [];
      for (const ref of tr.occludedBy) {
        if (!ref.startsWith("T")) {
          cleaned.push(ref);
          continue;
        }
        const other = byLabel.get(ref);
        if (!other) continue;
        if (other.occludedBy.includes(tr.trackId)) {
          const trDet = tidToRo.has(tr.numId);
          const otherDet = tidToRo.has(other.numId);
          if (trDet && !otherDet) continue;
          if (trDet === otherDet && tr.numId > other.numId) continue;
        }
        cleaned.push(ref);
      }
      tr.occludedBy = cleaned;
      tr.occludedByTrackIds = cleaned.filter((r) => r.startsWith("T"));
    }
  }

  /** Offline bidirectional VOD propagation (requires `config.recordHistory === true`). */
  consolidateBidirectional(): Map<number, TrackSnapshot[]> {
    if (!this.config.recordHistory) {
      throw new Error("consolidateBidirectional() requires BoardGraph({ recordHistory: true })");
    }
    const bidir = new Map<number, TrackSnapshot[]>();
    const pushFrame = (fidx: number, snap: TrackSnapshot): void => {
      let arr = bidir.get(fidx);
      if (!arr) {
        arr = [];
        bidir.set(fidx, arr);
      }
      arr.push(snap);
    };

    for (const tr of this.tracks.values()) {
      if ((!this.config.includeBacks && tr.cls !== 0) || tr.history.length === 0) continue;
      const histCopy: TrackSnapshot[] = tr.history.map((s) => ({
        ...s,
        box: [...s.box] as [number, number, number, number],
        occludedBy: [...s.occludedBy],
        occludedByTrackIds: [...s.occludedByTrackIds],
        occlusionReasons: [...s.occlusionReasons],
      }));
      let futureLock: { cardId: string; name: string | null; identity: string; confidence: number } | null = null;
      let futureEpoch: number | null = null;
      for (let i = histCopy.length - 1; i >= 0; i--) {
        const s = histCopy[i]!;
        const ep = tr.historyEpochs[i] ?? 0;
        if (s.cls !== 0) {
          futureLock = null;
          futureEpoch = null;
          continue;
        }
        if (futureEpoch !== null && ep !== futureEpoch) {
          futureLock = null;
          futureEpoch = null;
        }
        if (s.lockedIdentity !== null && s.lockedCardId !== null) {
          futureLock = { cardId: s.lockedCardId, name: s.lockedName, identity: s.lockedIdentity, confidence: s.lockConfidence };
          futureEpoch = ep;
        } else if (futureLock !== null) {
          histCopy[i] = {
            ...s,
            lockedCardId: futureLock.cardId,
            lockedName: futureLock.name,
            lockedIdentity: futureLock.identity,
            lockConfidence: futureLock.confidence,
            confirmed: true,
            propagatedBackward: true,
            provenance: "backfilled",
          };
        }
      }
      for (const s of histCopy) pushFrame(s.frameIndex, s);

      const first = histCopy[0]!;
      const firstEpoch = tr.historyEpochs[0] ?? 0;
      if (firstEpoch === 0 && first.cls === 0 && first.lockedIdentity !== null && first.frameIndex > 0) {
        const anchorBox = first.box;
        const anchorQuad = first.quad;
        for (let pf = first.frameIndex - 1; pf >= 0; pf--) {
          if (this.discontinuityFrames.has(pf + 1)) break;
          const allBoxes = this.frameAllBoxes.get(pf);
          if (!allBoxes) continue;
          const tPf = this.frameTimes.get(pf)!;
          if (first.tSec - tPf > this.config.maxCardOccludedSec) break;
          const covers = allBoxes
            .filter((b) => b.label !== tr.trackId && coverFrac(anchorBox, b.box, anchorQuad, b.quad) >= this.config.buriedCoverThresh)
            .map((b) => b.label);
          if (covers.length === 0) break;
          pushFrame(pf, {
            frameIndex: pf,
            tSec: tPf,
            trackId: tr.trackId,
            cls: 0,
            state: "OCCLUDED_BY",
            provenance: "backfilled",
            box: anchorBox,
            quad: anchorQuad,
            occludedBy: covers,
            occludedByTrackIds: covers.filter((c) => c.startsWith("T")),
            occlusionReasons: ["CARD"],
            lockedCardId: first.lockedCardId,
            lockedName: first.lockedName,
            lockedIdentity: first.lockedIdentity,
            lockConfidence: first.lockConfidence,
            rawConfidence: 0,
            confirmed: false,
            movingDebounced: false,
            rawTopId: null,
            rawTopName: null,
            rawAccepted: false,
            qualityScore: 0,
            overlapFrac: 1,
            motionScore: 0,
            propagatedBackward: true,
            detIndex: null,
          });
        }
      }
    }

    const sorted = new Map<number, TrackSnapshot[]>();
    for (const fidx of [...bidir.keys()].sort((a, b) => a - b)) {
      const arr = bidir.get(fidx)!;
      arr.sort((a, b) => Number.parseInt(a.trackId.slice(1), 10) - Number.parseInt(b.trackId.slice(1), 10));
      sorted.set(fidx, arr);
    }
    return sorted;
  }
}
