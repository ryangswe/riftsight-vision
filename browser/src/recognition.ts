// SPDX-License-Identifier: Apache-2.0
// From a frame and its face boxes to scored proposals: crop, preprocess, embed, match against
// the bank, apply the accept rule and the orientation rule, then suppress overlapping boxes.
// In Python: cardvision/recognize (crops.py, accept.py, recognizer.py).

import { type AABB, type Candidate, iou, nonMaxSuppression, type Rect } from "./boxes.js";
import { DEFAULT_MIN_CROP_PX, validBox } from "./detector/decode.js";
import type { Frame } from "./detector/detector.js";
import { warpQuadRgba } from "./detector/quad.js";
import type { BatchEmbedder, SpatialBatchResult } from "./embedder.js";
import { rotateTensor90, toContractTensor } from "./preprocess.js";
import { evidenceToJson, fuseRow, type GeometricEvidence } from "./geometric/fusion.js";
import type { GeometricStage, VerifyItem } from "./geometric/stage.js";
import type { AcceptRule, AllowlistOptions, EmbeddingRecognizer, ScoredMatch, TopKCandidate } from "./recognizer.js";
import type { SpatialStage } from "./spatial/stage.js";
import { computeHandVisibilityMask, type OccluderRegion } from "./spatial/mask.js";
import { outlineRect, tiltedRects, type TiltedRetrySettings } from "./tilt.js";

/** Among boxes whose look reaches tau, one that overlaps a better one by this much is dropped. */
export const ACCEPTED_NMS_IOU = 0.3;

/**
 * Cut a fractional box out of a frame. The convention is truncation: each of the four edges is
 * clipped to the frame and then cut down to a whole number, so the left and top edges move in
 * by a fraction of a pixel and the right and bottom edges move out by less than one. The
 * recognizer's training crops and the bank's measurements were made this way; rounding the
 * edges instead shifts some crops by a pixel and changes the embedding slightly.
 */
export function cropRgba(frame: Frame, box: AABB): { rgba: Uint8ClampedArray; width: number; height: number } {
  const x0 = Math.max(0, Math.floor(box.x));
  const y0 = Math.max(0, Math.floor(box.y));
  const x1 = Math.min(frame.width, Math.floor(box.x + box.width));
  const y1 = Math.min(frame.height, Math.floor(box.y + box.height));
  const w = Math.max(0, x1 - x0);
  const h = Math.max(0, y1 - y0);
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    const srcStart = ((y0 + y) * frame.width + x0) * 4;
    rgba.set(frame.data.subarray(srcStart, srcStart + w * 4), y * w * 4);
  }
  return { rgba, width: w, height: h };
}

/** A look's orientation: 0 is upright, k is k quarter turns counter-clockwise. */
export type Orientation = 0 | 1 | 2 | 3;

/** The look the orientation rule settled on for one crop. */
export interface LookChoice {
  orientation: Orientation;
  match: ScoredMatch;
  /** Whether the three turned looks were scored. */
  retried: boolean;
}

/** Whether one look is accepted: its score reaches tau and its margin over the best different
 *  identity reaches delta. tau refuses crops that resemble nothing in the bank; delta refuses
 *  crops that resemble two different cards about equally. */
export function lookAccepted(m: ScoredMatch, rule: Pick<AcceptRule, "tau" | "delta">): boolean {
  return m.similarity >= rule.tau && m.margin >= rule.delta;
}

/**
 * The orientation rule. A card may lie sideways or upside down, so a crop can be looked at in
 * four orientations; the rule keeps the common case to one look.
 *
 * - If the upright look is accepted it is used, and the turned looks are never asked for. The
 *   same holds, accepted or not, when the rule's `rotationRetry` is false.
 * - Otherwise the looks at one, two and three quarter turns are asked for (`rotations` is
 *   called at most once) and all four compete:
 *   - if any look is accepted, the accepted look with the highest score is used (on equal
 *     scores, the lower orientation);
 *   - if none is, the look with the highest score is reported, a turned look replacing the
 *     upright one only when it is strictly higher. Nothing is named in that case, though a look
 *     that reaches tau still takes part in the suppression and in the tracker.
 */
export function chooseLook(
  upright: ScoredMatch,
  rotations: () => readonly [ScoredMatch, ScoredMatch, ScoredMatch],
  rule: AcceptRule,
): LookChoice {
  if (lookAccepted(upright, rule) || !rule.rotationRetry) return { orientation: 0, match: upright, retried: false };
  const looks: readonly ScoredMatch[] = [upright, ...rotations()];
  let best = -1;
  for (let k = 0; k < looks.length; k++) {
    if (lookAccepted(looks[k]!, rule) && (best < 0 || looks[k]!.similarity > looks[best]!.similarity)) best = k;
  }
  if (best < 0) {
    best = 0;
    for (let k = 1; k < looks.length; k++) if (looks[k]!.similarity > looks[best]!.similarity) best = k;
  }
  return { orientation: best as Orientation, match: looks[best]!, retried: true };
}

/** One face box after recognition, in the orientation `chooseLook` picked. */
export interface ScoredProposal {
  aabb: AABB;
  rect: Rect;
  /** The detector's score for the box. */
  detectorScore: number;
  /** The chosen look's best bank row: its card id, whether or not the score reaches tau. */
  topId: string;
  /** The identity `topId` belongs to. */
  identity: string;
  /** The id shown when this proposal is accepted. */
  displayId: string;
  /** The chosen look's score. */
  score: number;
  /** The chosen look's margin over the best different identity. */
  margin: number;
  /** The chosen orientation. */
  orientation: Orientation;
  /** Whether the three turned looks were computed. */
  retried: boolean;
  /** Whether the score reaches tau. This alone admits a box to the suppression and the tracker. */
  tauPassed: boolean;
  /** Whether the look is accepted (tau and the margin): whether a card is named. */
  accepted: boolean;
  /** The chosen look's embedding when the score reaches tau, else null. A copy: the tracker
   *  keeps it beyond this frame. */
  embedding: Float32Array | null;
  /** With a geometric stage that ran on this crop: what it found, and what the embedding alone
   *  answered (Python: `GeometricOutcome.to_json`). The fields above are then the fused look's.
   *  Absent when no stage ran. */
  geometric?: GeometricEvidence;
  /** With the tilted retry, on a face it was tried on: the tilt, the rectangle that named the
   *  card (or none), and the answer before it. When a rectangle named the card, the fields above
   *  are that rectangle's look and `orientation` is the look it was embedded at. Absent when the
   *  retry was not tried. */
  tilted?: TiltedEvidence;
  /** With rotated outlines asked for, on a face whose score reaches tau: the card's outline in
   *  the frame's pixels (`outlineRect`), centered on the box, `angle` its tilt in degrees; the
   *  box's own rectangle when the tilt is under a degree or cannot be solved exactly. It decides
   *  nothing. Absent otherwise. */
  outline?: Rect;
  /** With `geometricFocus`, on a face the stage applies to that was not verified on this frame:
   *  true. The face is then not named: `tauPassed` and `accepted` are false and `embedding` is
   *  null, whatever its cosine look was. Absent otherwise. */
  unverified?: true;
  /** With the tilted retry, on a face it would have tried but its cap (`maxFacesPerFrame`) left
   *  out on this frame: true. The face is answered by its upright look. Absent otherwise. */
  tiltedSkipped?: true;
  /** Optional top-K distinct-identity candidates when `topK` > 0 was requested. */
  topK?: readonly TopKCandidate[];
}

/** What the tilted retry did with one face (Python: `TiltedOutcome.to_json`). */
export interface TiltedEvidence {
  /** The estimated tilt, in degrees. */
  tilt: number;
  /** The scale of the rectangle that named the card, or null when none passed. */
  scale: number | null;
  /** The face's answer before the retry. */
  before: { topId: string; similarity: number; margin: number };
}

/** The tilted retry for one frame: the release's settings and, when known, a focus point. */
export interface TiltedRun {
  settings: TiltedRetrySettings;
  /** A point in frame pixels, such as the pointer: the faces whose box holds it are retried
   *  first, smallest box first, then the rest by their score. */
  focus?: { x: number; y: number } | null;
}

/** One frame's recognition. */
export interface ScoredFrame {
  /** Every face box whose crop is large enough, in detector order. */
  proposals: ScoredProposal[];
  /** Indices into `proposals` of the ones that reach tau and survive the suppression, best first. */
  kept: number[];
  /** How many proposals had their turned looks computed. */
  retried: number;
  /** How many embeddings were computed: one per proposal and three more per retried one. */
  embeddings: number;
  /** With a geometric stage: the time it took on this frame, in ms. Absent without one, and
   *  when the stage failed. */
  geometricMs?: number;
  /** With a geometric stage that ran: the recognition without it (the cosine looks), which
   *  alone feeds the tracker. Absent without a stage. */
  base?: { proposals: ScoredProposal[]; kept: number[] };
  /** The stage's error when it failed on this frame. The frame is then answered exactly as
   *  without a stage, and the caller turns the stage off. */
  geometricError?: unknown;
  /** With a spatial stage: the time it took on this frame, in ms. Absent without one, and when it failed. */
  spatialMs?: number;
  /** The spatial stage's error when it failed on this frame (e.g., Range fetch failure). */
  spatialError?: unknown;
  /** With the tilted retry: its time on this frame, in ms. Absent without it, and when it failed. */
  tiltedMs?: number;
  /** The tilted retry's error when it failed on this frame. The frame is then answered as
   *  without it, and the caller turns it off. */
  tiltedError?: unknown;
}

/**
 * The order in which the proposals that reach tau enter the suppression: the ones whose chosen
 * look is upright, in proposal order, then the ones whose chosen look is turned, in proposal
 * order. The suppression's sort is stable, so this order decides exact ties in score.
 */
export function nmsPreOrder(looks: ReadonlyArray<{ tauPassed: boolean; orientation: number; tilted?: TiltedEvidence }>): number[] {
  const upright: number[] = [];
  const turned: number[] = [];
  looks.forEach((l, i) => {
    // A face a tilted rectangle named enters with the turned looks, whatever its look.
    const tiltedNamed = l.tilted !== undefined && l.tilted.scale !== null;
    if (l.tauPassed) (l.orientation === 0 && !tiltedNamed ? upright : turned).push(i);
  });
  return [...upright, ...turned];
}

/**
 * Suppression over the proposals that reach tau, by score, ignoring identity: a proposal is
 * dropped when it overlaps an already kept one by `ACCEPTED_NMS_IOU` or more. `order` is the
 * order they enter in (it decides exact ties only); it defaults to proposal order. Returns
 * indices into `proposals`, best first.
 */
export function keepAfterNms(
  proposals: ReadonlyArray<Pick<ScoredProposal, "aabb" | "score" | "tauPassed">>,
  order?: readonly number[],
): number[] {
  const passing = (order ?? proposals.map((_, i) => i)).filter((i) => proposals[i]!.tauPassed);
  return nonMaxSuppression(
    passing,
    (i: number): AABB => proposals[i]!.aabb,
    (i: number) => proposals[i]!.score,
    ACCEPTED_NMS_IOU,
  );
}

/**
 * Recognize the face boxes of one frame.
 *
 * Every crop is embedded upright in one batch. The crops whose upright look is not accepted
 * are then embedded at one, two and three quarter turns in a second batch (when the rule
 * allows the retry), and `chooseLook` picks among the four. The turns are applied to the
 * preprocessed tensor, not to the crop. A box whose crop is under `minCropPx` on either side
 * is skipped.
 *
 * With a geometric `stage`, each crop it applies to is verified after the orientation rule has
 * chosen its look (Python: `Recognizer._geometric_recognition`): the stage is given the raw
 * upright crop and the chosen look's ranking of the cards, every row of a verified card is moved
 * by its fused score less its cosine, and the fused row gives the look (re-ranked, or within the
 * embedding's identity for the accept booster). The accept rule then judges the fused look; the
 * orientation stays the one chosen. Without a stage the result is exactly as before. The
 * cosine looks are returned too (`base`): the tracker pools those, as it did before the stage.
 * When the stage throws, the frame is answered with the cosine looks alone, exactly as without
 * a stage, and the error is returned (`geometricError`).
 *
 * With `tilted`, every face still not accepted after that (at most the settings'
 * `maxFacesPerFrame`, those under the focus point first) gets the tilted retry (tilt.ts,
 * Python: `Recognizer._tilted_retry`): its straightened rectangles are embedded in one batch, each
 * at the face's chosen look, and the passing one with the highest score names the face, the
 * earlier scale on equal scores. The tracker still pools the cosine looks (`base`). When the
 * retry throws, the frame is answered as without it and the error is returned (`tiltedError`).
 *
 * With `geometricFocus` (a point in the frame's pixels, or null for none) the stage verifies only
 * the faces of the point's group (`focusGroup`): the boxes holding it and, transitively, the ones
 * overlapping them by the suppression's threshold, so the suppression among them sees the same
 * scores as without the option. A face the stage applies to outside the group is `unverified`: not
 * named, not tracked, and left out of the tilted retry. A face the stage does not apply to is
 * answered as without the option. The tilted retry then takes every not-accepted face of the
 * group, with no `maxFacesPerFrame` cap, and no face outside it. Without `geometricFocus` (undefined) every face the stage
 * applies to is verified, in one batch.
 *
 * With `rotatedOutlines`, every proposal whose score reaches tau carries its card's `outline`,
 * from the same crop; nothing else changes.
 */
/** Optional subset, cache, allowlist, and top-K controls for `recognizeFrame`. */
export interface RecognizeSubsetOptions {
  /** When set, only face indices (in `faces`, after minCropPx filtering) in this set are
   *  embedded; others reuse `cachedProposals` or stay lightweight unverified placeholders. */
  onlyIndices?: ReadonlySet<number>;
  /** Already-recognized proposals keyed by face index (e.g., from an earlier focus pass or
   *  16x16 crop-diff cache) to merge without re-embedding. */
  cachedProposals?: ReadonlyMap<number, ScoredProposal>;
  /** Optional candidate-set restriction or soft prior applied during bank scoring. */
  allowlist?: AllowlistOptions;
  /** When > 0, populate `proposal.topK` with the top-K distinct-identity candidates. */
  topK?: number;
  /** Optional card-id -> name map used to populate `TopKCandidate.name`. */
  names?: ReadonlyMap<string, string>;
  /** Optional physical occluder boxes/quads (e.g. `cls === 2` hands) used to mask occluded
   *  patch cells automatically when `SpatialStage` verifies a card. */
  occluders?: readonly OccluderRegion[];
}

/** Check cropped integer width/height without allocating RGBA pixels. */
function cropDimensions(frame: Frame, box: AABB): { width: number; height: number } {
  const x0 = Math.max(0, Math.floor(box.x));
  const y0 = Math.max(0, Math.floor(box.y));
  const x1 = Math.min(frame.width, Math.floor(box.x + box.width));
  const y1 = Math.min(frame.height, Math.floor(box.y + box.height));
  return { width: Math.max(0, x1 - x0), height: Math.max(0, y1 - y0) };
}

function unverifiedPlaceholder(face: Candidate): ScoredProposal {
  return {
    aabb: face.aabb,
    rect: face.rect,
    detectorScore: face.score,
    topId: "",
    identity: "",
    displayId: "",
    score: -2,
    margin: 0,
    orientation: 0,
    retried: false,
    tauPassed: false,
    accepted: false,
    embedding: null,
    unverified: true,
  };
}

export async function recognizeFrame(
  frame: Frame,
  embedder: BatchEmbedder,
  recognizer: EmbeddingRecognizer,
  faces: readonly Candidate[],
  minCropPx: number = DEFAULT_MIN_CROP_PX,
  stage: GeometricStage | null = null,
  tilted: TiltedRun | null = null,
  rotatedOutlines = false,
  geometricFocus?: { x: number; y: number } | null,
  subset?: RecognizeSubsetOptions,
  spatial: SpatialStage | null = null,
): Promise<ScoredFrame> {
  const contract = recognizer.preprocessing;
  const rule = recognizer.rule;
  const n = contract.size;
  const dim = recognizer.dim;
  const allKept: Candidate[] = [];
  for (const face of faces) {
    const { width, height } = cropDimensions(frame, face.aabb);
    if (width < minCropPx || height < minCropPx) continue;
    allKept.push(face);
  }
  if (allKept.length === 0) {
    return { proposals: [], kept: [], retried: 0, embeddings: 0, ...(stage ? { geometricMs: 0 } : {}), ...(tilted ? { tiltedMs: 0 } : {}) };
  }

  const allowlistOpts = subset?.allowlist;
  const topKCount = subset?.topK !== undefined && subset.topK > 0 ? Math.floor(subset.topK) : 0;
  const namesMap = subset?.names;
  const occluders = subset?.occluders;
  const scoringSub: RecognizeSubsetOptions | undefined =
    allowlistOpts !== undefined || topKCount > 0 || (occluders !== undefined && occluders.length > 0)
      ? {
          ...(allowlistOpts !== undefined ? { allowlist: allowlistOpts } : {}),
          ...(topKCount > 0 ? { topK: topKCount } : {}),
          ...(namesMap !== undefined ? { names: namesMap } : {}),
          ...(occluders !== undefined && occluders.length > 0 ? { occluders } : {}),
        }
      : undefined;

  // Subset fast path: embed only faces in `onlyIndices` that are not already in `cachedProposals`,
  // then merge with cached proposals and lightweight unverified placeholders so `proposals.length === allKept.length`.
  if (subset && (subset.onlyIndices !== undefined || (subset.cachedProposals && subset.cachedProposals.size > 0))) {
    const only = subset.onlyIndices;
    const cached = subset.cachedProposals;
    const activeIndices: number[] = [];
    for (let i = 0; i < allKept.length; i++) {
      if (cached?.has(i)) continue;
      if (only !== undefined && !only.has(i)) continue;
      activeIndices.push(i);
    }
    const activeFaces = activeIndices.map((i) => allKept[i]!);
    const activeScored =
      activeFaces.length > 0
        ? await recognizeFrame(frame, embedder, recognizer, activeFaces, minCropPx, stage, tilted, rotatedOutlines, geometricFocus, scoringSub, spatial)
        : { proposals: [], kept: [], retried: 0, embeddings: 0, ...(stage ? { geometricMs: 0 } : {}), ...(tilted ? { tiltedMs: 0 } : {}) };
    const activeMap = new Map<number, ScoredProposal>();
    activeIndices.forEach((origIdx, pos) => activeMap.set(origIdx, activeScored.proposals[pos]!));
    const merged: ScoredProposal[] = allKept.map((face, i) => {
      const hit = activeMap.get(i) ?? cached?.get(i);
      return hit ?? unverifiedPlaceholder(face);
    });
    let mergedBase: { proposals: ScoredProposal[]; kept: number[] } | undefined;
    if (activeScored.base) {
      const baseMap = new Map<number, ScoredProposal>();
      activeIndices.forEach((origIdx, pos) => baseMap.set(origIdx, activeScored.base!.proposals[pos]!));
      const baseProposals = allKept.map((face, i) => baseMap.get(i) ?? cached?.get(i) ?? unverifiedPlaceholder(face));
      mergedBase = { proposals: baseProposals, kept: keepAfterNms(baseProposals, nmsPreOrder(baseProposals)) };
    }
    return {
      proposals: merged,
      kept: keepAfterNms(merged, nmsPreOrder(merged)),
      retried: activeScored.retried,
      embeddings: activeScored.embeddings,
      ...(activeScored.geometricMs !== undefined ? { geometricMs: activeScored.geometricMs } : {}),
      ...(activeScored.spatialMs !== undefined ? { spatialMs: activeScored.spatialMs } : {}),
      ...(activeScored.tiltedMs !== undefined ? { tiltedMs: activeScored.tiltedMs } : {}),
      ...(mergedBase ? { base: mergedBase } : {}),
      ...(activeScored.geometricError !== undefined ? { geometricError: activeScored.geometricError } : {}),
      ...(activeScored.spatialError !== undefined ? { spatialError: activeScored.spatialError } : {}),
      ...(activeScored.tiltedError !== undefined ? { tiltedError: activeScored.tiltedError } : {}),
    };
  }

  const tensors: Float32Array[] = [];
  const kept: Candidate[] = [];
  const crops: Array<{ rgba: Uint8ClampedArray; width: number; height: number }> = [];
  for (const face of allKept) {
    if (face.quad !== undefined && !validBox(face.aabb, frame.width, frame.height, minCropPx)) continue;
    const crop = face.quad !== undefined ? warpQuadRgba(frame, face.quad, n, true) : cropRgba(frame, face.aabb);
    const { rgba, width, height } = crop;
    if (width < minCropPx || height < minCropPx) continue;
    tensors.push(toContractTensor(rgba, width, height, contract));
    kept.push(face);
    if (stage || tilted || rotatedOutlines) crops.push(crop);
  }
  if (kept.length === 0) return { proposals: [], kept: [], retried: 0, embeddings: 0, ...(stage ? { geometricMs: 0 } : {}), ...(tilted ? { tiltedMs: 0 } : {}) };

  const plane = 3 * n * n;
  const batch = new Float32Array(kept.length * plane);
  for (let i = 0; i < tensors.length; i++) batch.set(tensors[i]!, i * plane);
  const useSpatial = spatial !== null && stage === null && typeof embedder.embedBatchWithSpatial === "function";
  let embs: Float32Array;
  let uprightSpatial: SpatialBatchResult | null = null;
  if (useSpatial) {
    uprightSpatial = await embedder.embedBatchWithSpatial!(batch, kept.length);
    embs = uprightSpatial.embeddings;
  } else {
    embs = await embedder.embedBatch(batch, kept.length);
  }

  const uprights = kept.map((_, i) => recognizer.matchScored(embs, i * dim, allowlistOpts));
  // The turned looks are wanted exactly for the proposals whose upright look is not accepted:
  // embed them all in one batch before choosing.
  const retry: number[] = [];
  if (rule.rotationRetry) {
    for (let i = 0; i < kept.length; i++) if (!lookAccepted(uprights[i]!, rule)) retry.push(i);
  }
  const slotOf = new Map<number, number>(retry.map((i, j) => [i, j]));
  let turnedEmbs: Float32Array | null = null;
  let turnedSpatial: SpatialBatchResult | null = null;
  if (retry.length > 0) {
    const turned = new Float32Array(retry.length * 3 * plane);
    for (let j = 0; j < retry.length; j++) {
      const t = tensors[retry[j]!]!;
      for (let k = 1; k <= 3; k++) turned.set(rotateTensor90(t, k, n), (j * 3 + k - 1) * plane);
    }
    if (useSpatial) {
      turnedSpatial = await embedder.embedBatchWithSpatial!(turned, retry.length * 3);
      turnedEmbs = turnedSpatial.embeddings;
    } else {
      turnedEmbs = await embedder.embedBatch(turned, retry.length * 3);
    }
  }
  /** Where proposal i's look at orientation k (1 to 3) sits in `turnedEmbs`. */
  const turnedOffset = (i: number, k: number): number => {
    const j = slotOf.get(i);
    if (j === undefined || turnedEmbs === null) throw new Error(`the turned looks of proposal ${i} were not embedded`);
    return (j * 3 + k - 1) * dim;
  };

  const choices = kept.map((_, i) =>
    chooseLook(
      uprights[i]!,
      () => [1, 2, 3].map((k) => recognizer.matchScored(turnedEmbs!, turnedOffset(i, k), allowlistOpts)) as [ScoredMatch, ScoredMatch, ScoredMatch],
      rule,
    ),
  );
  /** Where proposal i's chosen look's embedding sits. */
  const chosenAt = (i: number): { embs: Float32Array; off: number } =>
    choices[i]!.orientation === 0 ? { embs, off: i * dim } : { embs: turnedEmbs!, off: turnedOffset(i, choices[i]!.orientation) };

  // The geometric stage, on every crop it applies to, in one batch.
  const fusedLooks = new Map<number, { match: ScoredMatch; geometric: GeometricEvidence; row: Float64Array }>();
  let geometricMs: number | undefined;
  let geometricError: unknown;
  let failed = false;
  const unverified = new Set<number>();
  // With geometricFocus and a stage: the pointer's group, which the stage verifies and the
  // tilted retry is limited to (and takes whole, with no per-frame cap).
  let group: Set<number> | null = stage && geometricFocus !== undefined ? focusGroup(kept.map((face) => face.aabb), geometricFocus) : null;
  if (stage) {
    try {
      const t0 = performance.now();
      const which: number[] = [];
      const rows: Float64Array[] = [];
      const items: VerifyItem[] = [];
      const inGroup = group;
      for (let i = 0; i < kept.length; i++) {
        if (!stage.applies(null, lookAccepted(choices[i]!.match, rule))) continue;
        if (inGroup !== null && !inGroup.has(i)) {
          unverified.add(i);
          continue;
        }
        const { embs: source, off } = chosenAt(i);
        const row = recognizer.scoreRow(source, off, allowlistOpts);
        which.push(i);
        rows.push(row);
        items.push({ ...crops[i]!, ranked: recognizer.rankCards(row) });
      }
      if (items.length > 0) {
        const results = await stage.verifyBatch(items, recognizer.bankIds);
        which.forEach((i, j) => {
          const result = results[j]!;
          const row = rows[j]!;
          const before = choices[i]!.match;
          const fused = fuseRow(row, result.candidates, (cardId) => recognizer.columnsOf(cardId));
          const look = stage.reorder ? recognizer.lookOf(fused) : recognizer.lookWithin(fused, recognizer.lookOf(row).row);
          const { row: _top, ...match } = look;
          fusedLooks.set(i, {
            match,
            geometric: evidenceToJson({ topId: before.topId, similarity: before.similarity, margin: before.margin, accepted: lookAccepted(before, rule) }, result),
            row: fused,
          });
        });
      }
      geometricMs = performance.now() - t0;
    } catch (error) {
      failed = true;
      geometricError = error;
      fusedLooks.clear();
      unverified.clear();
      group = null;
      geometricMs = undefined;
    }
  }
  let spatialMs: number | undefined;
  let spatialError: unknown;
  let spatialFailed = false;
  if (!stage && useSpatial && spatial !== null && uprightSpatial !== null) {
    try {
      const t0 = performance.now();
      const spStride = uprightSpatial.channels * uprightSpatial.gridH * uprightSpatial.gridW;
      for (let i = 0; i < kept.length; i++) {
        const before = choices[i]!.match;
        if (!spatial.applies(null, lookAccepted(before, rule))) continue;
        const { embs: source, off } = chosenAt(i);
        const row = recognizer.scoreRow(source, off, allowlistOpts);
        const ori = choices[i]!.orientation;
        let spBuf: Float32Array;
        let spOff: number;
        let spGridH: number;
        let spGridW: number;
        if (ori === 0) {
          spBuf = uprightSpatial.spatial;
          spOff = i * spStride;
          spGridH = uprightSpatial.gridH;
          spGridW = uprightSpatial.gridW;
        } else {
          const slot = slotOf.get(i)!;
          spBuf = turnedSpatial!.spatial;
          spOff = (slot * 3 + ori - 1) * spStride;
          spGridH = turnedSpatial!.gridH;
          spGridW = turnedSpatial!.gridW;
        }
        const visMask =
          occluders !== undefined && occluders.length > 0
            ? computeHandVisibilityMask(kept[i]!.aabb, occluders, spGridH, spGridW, {
                ...(kept[i]!.quad !== undefined ? { faceQuad: kept[i]!.quad } : {}),
                orientation: ori,
              })
            : null;
        const result = await spatial.verifyFeaturesAsync(spBuf, recognizer.rankCards(row), spOff, spGridH, spGridW, visMask);
        const fused = fuseRow(row, result.candidates, (cardId) => recognizer.columnsOf(cardId));
        const look = spatial.reorder ? recognizer.lookOf(fused) : recognizer.lookWithin(fused, recognizer.lookOf(row).row);
        const { row: _top, ...match } = look;
        fusedLooks.set(i, {
          match,
          geometric: evidenceToJson({ topId: before.topId, similarity: before.similarity, margin: before.margin, accepted: lookAccepted(before, rule) }, result),
          row: fused,
        });
      }
      spatialMs = performance.now() - t0;
    } catch (error) {
      spatialFailed = true;
      spatialError = error;
      fusedLooks.clear();
      spatialMs = undefined;
    }
  }

  // The tilted retry, on the faces still not accepted, in one batch.
  const tiltedLooks = new Map<number, { match: ScoredMatch | null; evidence: TiltedEvidence; embs?: Float32Array; off?: number }>();
  let tiltedMs: number | undefined;
  let tiltedError: unknown;
  let tiltedFailed = false;
  /** Faces the tilted retry's cap left out (`tiltedSkipped`). */
  const capped = new Set<number>();
  let tiltedEmbeddings = 0;
  if (tilted) {
    try {
      const t0 = performance.now();
      const { scales, maxFacesPerFrame } = tilted.settings;
      const current = (i: number): ScoredMatch => fusedLooks.get(i)?.match ?? choices[i]!.match;
      const ordered = tiltedOrder(
        kept.map((face, i) => ({
          aabb: face.aabb,
          similarity: choices[i]!.match.similarity,
          // Quad faces were already perspective-rectified by the detector's 4 corners.
          accepted: face.quad !== undefined || unverified.has(i) || lookAccepted(current(i), rule),
        })),
        // A stage that failed on this frame leaves the frame answered as with the option off.
        geometricFocus !== undefined && group === null ? null : (tilted.focus ?? null),
      );
      // In focus scope the retry takes every face of the group not yet accepted, uncapped, so
      // the answer there is the one a full analysis gives with no cap; no face outside it.
      const which = group !== null ? ordered.filter((i) => group!.has(i)) : ordered.slice(0, maxFacesPerFrame);
      if (group === null) for (const i of ordered.slice(maxFacesPerFrame)) capped.add(i);
      if (which.length > 0) {
        const tilts: number[] = [];
        const batch = new Float32Array(which.length * scales.length * plane);
        which.forEach((i, j) => {
          const crop = crops[i]!;
          const { tilt, rects } = tiltedRects(frame, kept[i]!.aabb, { data: crop.rgba, width: crop.width, height: crop.height }, scales);
          tilts.push(tilt);
          rects.forEach((rect, q) => {
            const tensor = toContractTensor(rect.rgba, rect.width, rect.height, contract);
            batch.set(rotateTensor90(tensor, choices[i]!.orientation, n), (j * scales.length + q) * plane);
          });
        });
        tiltedEmbeddings = which.length * scales.length;
        const rectEmbs = await embedder.embedBatch(batch, tiltedEmbeddings);
        which.forEach((i, j) => {
          const before = current(i);
          let best: { q: number; match: ScoredMatch; off: number } | null = null;
          for (let q = 0; q < scales.length; q++) {
            const off = (j * scales.length + q) * dim;
            const match = recognizer.matchScored(rectEmbs, off, allowlistOpts);
            if (lookAccepted(match, rule) && (best === null || match.similarity > best.match.similarity)) best = { q, match, off };
          }
          tiltedLooks.set(i, {
            match: best ? best.match : null,
            ...(best ? { embs: rectEmbs, off: best.off } : {}),
            evidence: { tilt: tilts[j]!, scale: best ? scales[best.q]! : null, before: { topId: before.topId, similarity: before.similarity, margin: before.margin } },
          });
        });
      }
      tiltedMs = performance.now() - t0;
    } catch (error) {
      tiltedFailed = true;
      tiltedError = error;
      tiltedLooks.clear();
      capped.clear();
      tiltedEmbeddings = 0;
      tiltedMs = undefined;
    }
  }

  // The outlines, once per face, for the faces some look takes past tau.
  const outlines = new Map<number, Rect>();
  const outlineOf = (i: number): Rect => {
    let rect = outlines.get(i);
    if (rect === undefined) {
      if (kept[i]!.quad !== undefined) {
        rect = kept[i]!.rect;
      } else {
        const { aabb } = kept[i]!;
        const crop = crops[i]!;
        const { tilt, w, h } = outlineRect({ data: crop.rgba, width: crop.width, height: crop.height }, aabb.width, aabb.height);
        rect = { cx: aabb.x + aabb.width / 2, cy: aabb.y + aabb.height / 2, w, h, angle: tilt };
      }
      outlines.set(i, rect);
    }
    return rect;
  };

  const proposalsOf = (fused: boolean): ScoredProposal[] => {
    const scored: ScoredProposal[] = [];
    for (let i = 0; i < kept.length; i++) {
      const chosen = choices[i]!;
      const fusedLook = fused ? fusedLooks.get(i) : undefined;
      const tiltedLook = fused ? tiltedLooks.get(i) : undefined;
      const { orientation, retried } = chosen;
      const m = tiltedLook?.match ?? (fusedLook ? fusedLook.match : chosen.match);
      const skipped = unverified.has(i);
      const tauPassed = !skipped && m.cardId !== null;
      // A look that reaches tau carries the chosen look's embedding (a fused look too, though
      // the tracker is given the cosine looks only: `base`).
      let embedding: Float32Array | null = null;
      if (tauPassed) {
        const { embs: source, off } = chosenAt(i);
        embedding = source.slice(off, off + dim);
      }
      let topK: TopKCandidate[] | undefined;
      if (fused && topKCount > 0 && !skipped) {
        if (tiltedLook?.match && tiltedLook.embs && tiltedLook.off !== undefined) {
          topK = recognizer.topK(tiltedLook.embs, tiltedLook.off, topKCount, allowlistOpts, namesMap);
        } else if (fusedLook) {
          topK = recognizer.topKFromRow(fusedLook.row, topKCount, namesMap, recognizer.boostContextOf(allowlistOpts));
        } else {
          const { embs: source, off } = chosenAt(i);
          topK = recognizer.topK(source, off, topKCount, allowlistOpts, namesMap);
        }
      }
      scored.push({
        aabb: kept[i]!.aabb,
        rect: kept[i]!.rect,
        detectorScore: kept[i]!.score,
        topId: m.topId,
        identity: m.identity,
        displayId: m.displayId,
        score: m.similarity,
        margin: m.margin,
        orientation,
        retried,
        tauPassed,
        accepted: !skipped && lookAccepted(m, rule),
        embedding,
        ...(skipped ? { unverified: true as const } : {}),
        ...(fusedLook ? { geometric: fusedLook.geometric } : {}),
        ...(tiltedLook ? { tilted: tiltedLook.evidence } : {}),
        ...(fused && capped.has(i) && !tiltedLook ? { tiltedSkipped: true as const } : {}),
        ...(rotatedOutlines && tauPassed ? { outline: outlineOf(i) } : {}),
        ...(topK !== undefined ? { topK } : {}),
      });
    }
    return scored;
  };

  const scored = proposalsOf(true);
  const ran = (stage !== null && !failed) || (useSpatial && spatial !== null && !spatialFailed) || (tilted !== null && !tiltedFailed);
  const base = ran ? proposalsOf(false) : null;
  return {
    proposals: scored,
    kept: keepAfterNms(scored, nmsPreOrder(scored)),
    retried: retry.length,
    embeddings: kept.length + 3 * retry.length + tiltedEmbeddings,
    ...(geometricMs !== undefined ? { geometricMs } : {}),
    ...(spatialMs !== undefined ? { spatialMs } : {}),
    ...(tiltedMs !== undefined ? { tiltedMs } : {}),
    ...(base ? { base: { proposals: base, kept: keepAfterNms(base, nmsPreOrder(base)) } } : {}),
    ...(failed ? { geometricError } : {}),
    ...(spatialFailed ? { spatialError } : {}),
    ...(tiltedFailed ? { tiltedError } : {}),
  };
}

/**
 * The faces the suppression can tie to `point`: those whose box holds it (edges included) and,
 * transitively, those overlapping one of them by `ACCEPTED_NMS_IOU` or more (the suppression's
 * own test), since greedy suppression chains. Empty when `point` is null or no box holds it.
 */
export function focusGroup(boxes: readonly AABB[], point: { x: number; y: number } | null): Set<number> {
  const group = new Set<number>();
  if (point === null) return group;
  const queue: number[] = [];
  boxes.forEach((b, i) => {
    if (point.x >= b.x && point.x <= b.x + b.width && point.y >= b.y && point.y <= b.y + b.height) {
      group.add(i);
      queue.push(i);
    }
  });
  for (let q = 0; q < queue.length; q++) {
    const from = boxes[queue[q]!]!;
    boxes.forEach((b, i) => {
      if (!group.has(i) && iou(from, b) >= ACCEPTED_NMS_IOU) {
        group.add(i);
        queue.push(i);
      }
    });
  }
  return group;
}

/**
 * The order in which the tilted retry takes the faces that are not accepted: those whose box
 * holds `focus`, smallest box first, then the rest by their score (`similarity`, the chosen
 * cosine look's), highest first; on equal keys, in proposal order. Returns indices.
 */
export function tiltedOrder(
  faces: ReadonlyArray<{ aabb: AABB; similarity: number; accepted: boolean }>,
  focus: { x: number; y: number } | null,
): number[] {
  const holds = (b: AABB): boolean => focus !== null && focus.x >= b.x && focus.x <= b.x + b.width && focus.y >= b.y && focus.y <= b.y + b.height;
  const open = faces.map((_, i) => i).filter((i) => !faces[i]!.accepted);
  const under = open.filter((i) => holds(faces[i]!.aabb)).sort((a, b) => faces[a]!.aabb.width * faces[a]!.aabb.height - faces[b]!.aabb.width * faces[b]!.aabb.height);
  const rest = open.filter((i) => !holds(faces[i]!.aabb)).sort((a, b) => faces[b]!.similarity - faces[a]!.similarity);
  return [...under, ...rest];
}
