// SPDX-License-Identifier: Apache-2.0
// Pure, DOM-free diagnostics core for the Vision Admin/Debug Inspector.
//
// Everything here operates on plain FrameAnalysis / Frame / AcceptRule values so it can be
// unit-tested without a browser and reused cleanly by any dev overlay (demo/inspect.html,
// debug-viewer, or opt-in ?debug=1 tools) without adding a single byte to @cardvision/core
// or shipping extension bundles.

import type { AABB, Quad } from "../src/boxes.js";
import type { Frame } from "../src/detector/detector.js";
import { pointInQuad, polygonArea, quadTiltDeg, warpQuadRgba } from "../src/detector/quad.js";
import type { GeometricEvidence, VerifiedJson } from "../src/geometric/fusion.js";
import type { BoxResult, DroppedBoxReason, DroppedBoxResult, FaceResult, FrameAnalysis } from "../src/pipeline.js";
import { type PreprocessingContract, rotateTensor90, toContractTensor } from "../src/preprocess.js";
import { cropRgba, type Orientation, type TiltedEvidence } from "../src/recognition.js";
import { type AcceptRule, NO_OTHER_IDENTITY, type TopKCandidate } from "../src/recognizer.js";
import type { NormalizedRect } from "../src/scanner.js";

/** Machine-readable status / rejection reason for one raw detector box. */
export type RejectionReason =
  | "accepted"
  | "below_tau"
  | "below_delta"
  | "below_tau_and_delta"
  | "allowlist_filtered"
  | "unverified"
  | "not_in_catalog"
  | "nms_suppressed"
  | "card_back"
  | "non_face"
  | "excluded_rect"
  | "too_small"
  | "moving_debounce"
  | "not_confirmed";

/** Track lifecycle state surfaced in the inspector (ready for Step 3B BoardGraph states). */
export type InspectorTrackState =
  | "VISIBLE"
  | "MOVING"
  | "OCCLUDED_BY"
  | "MISSING"
  | "TENTATIVE"
  | "REMOVED"
  | "CONFIRMED"
  | "NOT_CONFIRMED"
  | "OFF";

/** Optional BoardGraph / scanner track hint attached by callers that maintain cross-frame memory. */
export interface BoardTrackHint {
  state: "VISIBLE" | "MOVING" | "OCCLUDED_BY" | "MISSING" | "TENTATIVE" | "REMOVED";
  trackId?: string;
  occludedBy?: string | null;
  movingDebounced?: boolean;
  confirmed?: boolean;
}

/** Spatial or geometric verification stage evidence for one face. */
export interface StageEvidenceView {
  kind: "spatial" | "geometric";
  beforeTopId: string;
  beforeSimilarity: number;
  beforeMargin: number;
  beforeAccepted: boolean;
  topCandidate: VerifiedJson | null;
  candidates: readonly VerifiedJson[];
}

/** Unified diagnostic record for one raw detector box (active or dropped before recognition). */
export interface InspectedBox {
  /** 1-based index across all boxes shown for this frame (active boxes first, then dropped). */
  index: number;
  /** Index inside `FrameAnalysis.boxes`, or null for a dropped box. */
  activeIndex: number | null;
  sourceKind: "active" | "dropped";
  /** `[x, y, width, height]` in analysis-frame pixels. */
  box: [number, number, number, number];
  /** Predicted 4-corner quad in analysis-frame pixels when the detector outputs quads, else null. */
  quad: Quad | null;
  detectorScore: number;
  cls: number;
  className: string;
  /** Estimated card rotation / tilt in degrees when available (rotated outlines, tilted retry, or OBB). */
  rotationDeg: number | null;
  cardId: string | null;
  name: string | null;
  topId: string | null;
  topName: string | null;
  similarity: number | null;
  margin: number | null;
  look: Orientation | null;
  retried: boolean;
  kept: boolean;
  reason: RejectionReason;
  reasonLabel: string;
  stage: StageEvidenceView | null;
  tilted: TiltedEvidence | null;
  topK: readonly TopKCandidate[];
  trackState: InspectorTrackState;
  trackLabel: string;
  occludedBy: string | null;
}

export interface FrameInspectionSummary {
  totalRaw: number;
  active: number;
  named: number;
  rejected: number;
  backs: number;
  hands: number;
  dropped: number;
  droppedExcluded: number;
  droppedSmall: number;
}

export interface FrameInspection {
  frame: { width: number; height: number };
  accept: Pick<AcceptRule, "tau" | "delta">;
  summary: FrameInspectionSummary;
  boxes: InspectedBox[];
  timings: FrameAnalysis["timings"];
  embeddings: number;
  retried: number;
  discontinuity: boolean;
  staticSkipped: boolean;
  tracksShown: boolean;
  trackCount: number;
}

/** Human-readable explanation for every machine-readable rejection reason. */
export function reasonLabelOf(
  reason: RejectionReason,
  accept: Pick<AcceptRule, "tau" | "delta">,
  detail?: { className?: string; occludedBy?: string | null },
): string {
  switch (reason) {
    case "accepted":
      return "Accepted";
    case "below_tau":
      return `Rejected: similarity < τ (${accept.tau.toFixed(2)})`;
    case "below_delta":
      return `Rejected: margin < δ (${accept.delta.toFixed(2)})`;
    case "below_tau_and_delta":
      return `Rejected: sim < τ (${accept.tau.toFixed(2)}) & margin < δ (${accept.delta.toFixed(2)})`;
    case "allowlist_filtered":
      return "Rejected: allowlist filtered out all candidates";
    case "unverified":
      return "Skipped: outside focus group / unverified";
    case "not_in_catalog":
      return "Rejected: accepted by bank, missing from catalog";
    case "nms_suppressed":
      return "Rejected: suppressed by overlapping higher-score card (NMS)";
    case "card_back":
      return "Skipped: card back (not embedded)";
    case "non_face":
      return `Skipped: non-face class (${detail?.className ?? "other"})`;
    case "excluded_rect":
      return "Dropped: inside excludeRect mask";
    case "too_small":
      return "Dropped: crop smaller than minCropPx";
    case "moving_debounce":
      return "Held: moving / hand-motion debounce";
    case "not_confirmed":
      return "Pending: awaiting temporal confirmation";
  }
}

/** Classify why a single `BoxResult` was accepted, rejected, or skipped. */
export function classifyBoxReason(
  item: BoxResult,
  accept: Pick<AcceptRule, "tau" | "delta">,
  opts: { boardTrack?: BoardTrackHint; requireTrackConfirm?: boolean; trackConfirmed?: boolean } = {},
): { reason: RejectionReason; label: string } {
  if (opts.boardTrack?.movingDebounced) {
    const reason: RejectionReason = "moving_debounce";
    return { reason, label: reasonLabelOf(reason, accept) };
  }
  const face = item.face;
  if (face === null) {
    const reason: RejectionReason = item.className === "back" ? "card_back" : "non_face";
    return { reason, label: reasonLabelOf(reason, accept, { className: item.className }) };
  }
  if (face.unverified) {
    return { reason: "unverified", label: reasonLabelOf("unverified", accept) };
  }
  if (face.topId === "" && face.similarity <= NO_OTHER_IDENTITY + 1e-6) {
    return { reason: "allowlist_filtered", label: reasonLabelOf("allowlist_filtered", accept) };
  }
  const simLow = face.similarity < accept.tau;
  const marginLow = face.margin < accept.delta;
  if (simLow && marginLow) {
    return { reason: "below_tau_and_delta", label: reasonLabelOf("below_tau_and_delta", accept) };
  }
  if (simLow) {
    return { reason: "below_tau", label: reasonLabelOf("below_tau", accept) };
  }
  if (marginLow) {
    return { reason: "below_delta", label: reasonLabelOf("below_delta", accept) };
  }
  if (!face.kept) {
    return { reason: "nms_suppressed", label: reasonLabelOf("nms_suppressed", accept) };
  }
  if (face.cardId === null) {
    // Reached tau & delta against preview override or accepted without catalog match.
    const reason: RejectionReason = face.accepted ? "not_in_catalog" : "below_tau";
    return { reason, label: reasonLabelOf(reason, accept) };
  }
  if (opts.requireTrackConfirm && opts.trackConfirmed === false) {
    return { reason: "not_confirmed", label: reasonLabelOf("not_confirmed", accept) };
  }
  return { reason: "accepted", label: reasonLabelOf("accepted", accept) };
}

function stageViewOf(
  face: FaceResult,
  timings: FrameAnalysis["timings"],
): StageEvidenceView | null {
  const geo: GeometricEvidence | undefined = face.geometric;
  if (!geo) return null;
  const kind: "spatial" | "geometric" = timings.spatialMs !== undefined && timings.geometricMs === undefined ? "spatial" : "geometric";
  let topCandidate: VerifiedJson | null = null;
  for (const c of geo.candidates) {
    if (c.cardId === face.topId) {
      topCandidate = c;
      break;
    }
  }
  if (topCandidate === null && geo.candidates.length > 0) {
    topCandidate = geo.candidates[0]!;
  }
  return {
    kind,
    beforeTopId: geo.before.topId,
    beforeSimilarity: geo.before.similarity,
    beforeMargin: geo.before.margin,
    beforeAccepted: geo.before.accepted,
    topCandidate,
    candidates: geo.candidates,
  };
}

function droppedReasonOf(reason: DroppedBoxReason): RejectionReason {
  return reason === "excluded_rect" ? "excluded_rect" : "too_small";
}

/** Build the unified per-frame inspection view from a `FrameAnalysis`. */
export function buildFrameInspection(
  analysis: FrameAnalysis,
  accept: Pick<AcceptRule, "tau" | "delta">,
  opts: {
    boardTracks?: ReadonlyMap<number, BoardTrackHint>;
    tracksEnabled?: boolean;
  } = {},
): FrameInspection {
  const hoverByBox = new Map<number, { rotation?: number }>();
  for (const card of analysis.hover.cards) {
    if (card.boxIndex !== undefined) {
      hoverByBox.set(card.boxIndex, card.rotation !== undefined ? { rotation: card.rotation } : {});
    }
  }

  const boxes: InspectedBox[] = [];
  let named = 0;
  let rejected = 0;
  let backs = 0;
  let hands = 0;

  analysis.boxes.forEach((item, i) => {
    const boardTrack = opts.boardTracks?.get(i);
    const { reason, label } = classifyBoxReason(item, accept, {
      ...(boardTrack !== undefined ? { boardTrack } : {}),
    });

    if (item.face === null) {
      if (item.className === "hand" || item.cls === 2) hands += 1;
      else backs += 1;
    } else if (reason === "accepted") named += 1;
    else rejected += 1;

    const hoverInfo = hoverByBox.get(i);
    const rotationDeg =
      item.quad !== undefined
        ? quadTiltDeg(item.quad)
        : hoverInfo?.rotation !== undefined
          ? hoverInfo.rotation
          : item.face?.tilted !== undefined
            ? item.face.tilted.tilt
            : null;

    let trackState: InspectorTrackState;
    let trackLabel: string;
    let occludedBy: string | null = null;
    if (boardTrack !== undefined) {
      trackState = boardTrack.state;
      occludedBy = boardTrack.occludedBy ?? null;
      trackLabel =
        boardTrack.state === "OCCLUDED_BY" && occludedBy
          ? `OCCLUDED_BY (${occludedBy})`
          : boardTrack.trackId
            ? `${boardTrack.state} · ${boardTrack.trackId}`
            : boardTrack.state;
    } else if (opts.tracksEnabled === false) {
      trackState = "OFF";
      trackLabel = "Tracker off";
    } else if (item.face === null || !item.face.kept) {
      trackState = "OFF";
      trackLabel = "Not tracked";
    } else if (analysis.tracks.shown) {
      trackState = "CONFIRMED";
      trackLabel = "CONFIRMED";
    } else {
      trackState = "NOT_CONFIRMED";
      trackLabel = "NOT_CONFIRMED (temporal gate)";
    }

    const face = item.face;
    boxes.push({
      index: boxes.length + 1,
      activeIndex: i,
      sourceKind: "active",
      box: item.box,
      quad: item.quad ?? null,
      detectorScore: item.score,
      cls: item.cls,
      className: item.className,
      rotationDeg,
      cardId: face?.cardId ?? null,
      name: face?.name ?? null,
      topId: face && face.topId !== "" ? face.topId : null,
      topName: face?.topName ?? null,
      similarity: face !== null && face.similarity > NO_OTHER_IDENTITY + 1e-6 ? face.similarity : null,
      margin: face !== null && face.similarity > NO_OTHER_IDENTITY + 1e-6 ? face.margin : null,
      look: face?.look ?? null,
      retried: face?.retried ?? false,
      kept: face?.kept ?? false,
      reason,
      reasonLabel: label,
      stage: face !== null ? stageViewOf(face, analysis.timings) : null,
      tilted: face?.tilted ?? null,
      topK: face?.topK ?? [],
      trackState,
      trackLabel,
      occludedBy,
    });
  });

  const droppedList: readonly DroppedBoxResult[] = analysis.droppedBoxes ?? [];
  let droppedExcluded = 0;
  let droppedSmall = 0;
  for (const d of droppedList) {
    const reason = droppedReasonOf(d.reason);
    if (d.reason === "excluded_rect") droppedExcluded += 1;
    else droppedSmall += 1;
    boxes.push({
      index: boxes.length + 1,
      activeIndex: null,
      sourceKind: "dropped",
      box: d.box,
      quad: d.quad ?? null,
      detectorScore: d.score,
      cls: d.cls,
      className: d.className,
      rotationDeg: d.quad !== undefined ? quadTiltDeg(d.quad) : null,
      cardId: null,
      name: null,
      topId: null,
      topName: null,
      similarity: null,
      margin: null,
      look: null,
      retried: false,
      kept: false,
      reason,
      reasonLabel: reasonLabelOf(reason, accept),
      stage: null,
      tilted: null,
      topK: [],
      trackState: "OFF",
      trackLabel: "Dropped pre-recognition",
      occludedBy: null,
    });
  }

  return {
    frame: { ...analysis.frame },
    accept: { tau: accept.tau, delta: accept.delta },
    summary: {
      totalRaw: analysis.boxes.length + droppedList.length,
      active: analysis.boxes.length,
      named,
      rejected,
      backs,
      hands,
      dropped: droppedList.length,
      droppedExcluded,
      droppedSmall,
    },
    boxes,
    timings: { ...analysis.timings },
    embeddings: analysis.embeddings,
    retried: analysis.retried,
    discontinuity: analysis.discontinuity,
    staticSkipped: analysis.staticSkipped === true,
    tracksShown: analysis.tracks.shown,
    trackCount: analysis.tracks.cards.length,
  };
}

/**
 * Reconstruct BOTH the exact truncated raw crop AND the exact preprocessed, rotated pixel grid
 * that was fed into the ONNX recognizer (`toContractTensor` + `rotateTensor90`, denormalized back
 * to `[0..255]` RGBA). Zero extra bytes ever need to cross the worker or `FrameAnalysis` boundary.
 */
export function reconstructModelInputRgba(
  frame: Frame,
  box: readonly [number, number, number, number],
  orientation: Orientation,
  contract: PreprocessingContract,
  quad?: Quad | null,
): {
  raw: { rgba: Uint8ClampedArray; width: number; height: number };
  modelInput: { rgba: Uint8ClampedArray; width: number; height: number };
} {
  const aabb: AABB = { x: box[0], y: box[1], width: box[2], height: box[3] };
  const raw = cropRgba(frame, aabb);
  const size = contract.size;
  const out = new Uint8ClampedArray(size * size * 4);
  if (raw.width === 0 || raw.height === 0) {
    return { raw, modelInput: { rgba: out, width: size, height: size } };
  }
  const srcCrop = quad ? warpQuadRgba(frame, quad, size, true) : raw;
  const upright = toContractTensor(srcCrop.rgba, srcCrop.width, srcCrop.height, contract);
  const tensor = rotateTensor90(upright, orientation, size);
  const plane = size * size;
  const unitRange = contract.range === "01";
  for (let i = 0; i < plane; i++) {
    // `dinov2_224` scales to `[0, 1]`; `full128` normalizes to `[-1, 1]` (`(v / 255 - 0.5) / 0.5`).
    const r = Math.max(0, Math.min(255, Math.round((unitRange ? tensor[i]! : tensor[i]! * 0.5 + 0.5) * 255)));
    const g = Math.max(0, Math.min(255, Math.round((unitRange ? tensor[plane + i]! : tensor[plane + i]! * 0.5 + 0.5) * 255)));
    const b = Math.max(0, Math.min(255, Math.round((unitRange ? tensor[2 * plane + i]! : tensor[2 * plane + i]! * 0.5 + 0.5) * 255)));
    const p = i * 4;
    out[p] = r;
    out[p + 1] = g;
    out[p + 2] = b;
    out[p + 3] = 255;
  }
  return { raw, modelInput: { rgba: out, width: size, height: size } };
}

/** Find the best matching box index (0-based into `boxes`) under a frame-pixel click point.
 *  Prefers active boxes over dropped boxes, and smallest enclosing area when overlapping. */
export function pickBoxAtPoint(boxes: readonly InspectedBox[], x: number, y: number): number | null {
  let bestActive: number | null = null;
  let bestActiveArea = Infinity;
  let bestDropped: number | null = null;
  let bestDroppedArea = Infinity;
  for (let i = 0; i < boxes.length; i++) {
    const item = boxes[i]!;
    const [bx, by, bw, bh] = item.box;
    if (item.quad !== null) {
      if (!pointInQuad(x, y, item.quad)) continue;
    } else if (x < bx || y < by || x > bx + bw || y > by + bh) {
      continue;
    }
    const area = item.quad !== null ? polygonArea(item.quad) : Math.max(0, bw) * Math.max(0, bh);
    if (item.sourceKind === "active") {
      if (area < bestActiveArea) {
        bestActive = i;
        bestActiveArea = area;
      }
    } else if (area < bestDroppedArea) {
      bestDropped = i;
      bestDroppedArea = area;
    }
  }
  return bestActive ?? bestDropped;
}

/** Parse a user-entered allowlist (JSON string array, or newline/comma-separated IDs with `#` comments). */
export function parseAllowlistText(raw: string): { ids: string[]; error: string | null } {
  const trimmed = raw.trim();
  if (trimmed === "") return { ids: [], error: null };
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!Array.isArray(parsed) || !parsed.every((v) => typeof v === "string")) {
        return { ids: [], error: "JSON allowlist must be an array of card ID strings." };
      }
      return { ids: parsed.map((s) => s.trim()).filter((s) => s.length > 0), error: null };
    } catch (error) {
      return { ids: [], error: `Invalid JSON allowlist: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  const out: string[] = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const clean = line.split("#", 1)[0]!.trim();
    if (!clean) continue;
    for (const part of clean.split(",")) {
      const id = part.trim();
      if (id) out.push(id);
    }
  }
  return { ids: out, error: null };
}

/** Parse normalized `[0..1]` `x,y,w,h` exclusion rectangles, one per line (ignoring `#` comments). */
export function parseExcludeRectsText(raw: string): { rects: NormalizedRect[]; error: string | null } {
  const trimmed = raw.trim();
  if (trimmed === "") return { rects: [], error: null };
  const rects: NormalizedRect[] = [];
  const lines = trimmed.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx++) {
    const clean = lines[idx]!.split("#", 1)[0]!.trim();
    if (!clean) continue;
    const parts = clean.split(",").map((p) => p.trim());
    if (parts.length !== 4) {
      return { rects: [], error: `Line ${idx + 1}: expected x,y,w,h (4 numbers in 0..1).` };
    }
    const nums = parts.map(Number);
    if (!nums.every((n) => Number.isFinite(n))) {
      return { rects: [], error: `Line ${idx + 1}: all four values must be finite numbers.` };
    }
    const [x, y, width, height] = nums as [number, number, number, number];
    if (width <= 0 || height <= 0 || x < 0 || y < 0 || x >= 1 || y >= 1) {
      return { rects: [], error: `Line ${idx + 1}: rect must lie in [0..1] with positive width and height.` };
    }
    rects.push({ x, y, width, height });
  }
  return { rects, error: null };
}

/** Serialize one `InspectedBox` into the stable TS/Python-aligned debug JSON schema. */
export function inspectedBoxToJson(box: InspectedBox): Record<string, unknown> {
  return {
    index: box.index,
    sourceKind: box.sourceKind,
    box: box.box.map((v) => Math.round(v * 1000) / 1000),
    ...(box.quad !== null ? { quad: box.quad.map(([x, y]) => [Math.round(x * 1000) / 1000, Math.round(y * 1000) / 1000]) } : {}),
    detectorScore: Math.round(box.detectorScore * 1e6) / 1e6,
    cls: box.cls,
    className: box.className,
    ...(box.rotationDeg !== null ? { rotationDeg: Math.round(box.rotationDeg * 100) / 100 } : {}),
    reason: box.reason,
    reasonLabel: box.reasonLabel,
    cardId: box.cardId,
    name: box.name,
    topId: box.topId,
    topName: box.topName,
    similarity: box.similarity !== null ? Math.round(box.similarity * 1e6) / 1e6 : null,
    margin: box.margin !== null ? Math.round(box.margin * 1e6) / 1e6 : null,
    look: box.look,
    retried: box.retried,
    kept: box.kept,
    trackState: box.trackState,
    ...(box.occludedBy !== null ? { occludedBy: box.occludedBy } : {}),
    ...(box.stage !== null ? { stage: box.stage } : {}),
    ...(box.tilted !== null ? { tilted: box.tilted } : {}),
    topK: box.topK.map((c) => ({
      cardId: c.cardId,
      name: c.name,
      similarity: Math.round(c.similarity * 1e6) / 1e6,
      margin: Math.round(c.margin * 1e6) / 1e6,
      ...(c.rawSimilarity !== undefined ? { rawSimilarity: Math.round(c.rawSimilarity * 1e6) / 1e6 } : {}),
      ...(c.boostDelta !== undefined ? { boostDelta: Math.round(c.boostDelta * 1e6) / 1e6 } : {}),
    })),
  };
}

/** Serialize an entire `FrameInspection` to the stable debug JSON schema (aligned with Python inspector). */
export function frameInspectionToJson(inspection: FrameInspection): Record<string, unknown> {
  return {
    schemaVersion: 1,
    frame: inspection.frame,
    accept: inspection.accept,
    summary: inspection.summary,
    timings: inspection.timings,
    embeddings: inspection.embeddings,
    retried: inspection.retried,
    discontinuity: inspection.discontinuity,
    staticSkipped: inspection.staticSkipped,
    tracksShown: inspection.tracksShown,
    trackCount: inspection.trackCount,
    boxes: inspection.boxes.filter((b) => b.sourceKind === "active").map(inspectedBoxToJson),
    droppedBoxes: inspection.boxes.filter((b) => b.sourceKind === "dropped").map(inspectedBoxToJson),
  };
}

/** Label rendering mode for dense tabletop boards. */
export type LabelDensity = "compact" | "all" | "focus" | "off";

/** Stage viewport transform (zoom >= 1 with centered pixel pan offsets). */
export interface StageTransform {
  readonly zoom: number;
  readonly panX: number;
  readonly panY: number;
}

export const MIN_STAGE_ZOOM = 1;
export const MAX_STAGE_ZOOM = 4;

/** Clamp zoom to `[MIN_STAGE_ZOOM, MAX_STAGE_ZOOM]` and keep the frame within viewport bounds. */
export function clampStageTransform(
  transform: StageTransform,
  viewportWidth: number,
  viewportHeight: number,
): StageTransform {
  const rawZoom = Number.isFinite(transform.zoom) ? transform.zoom : 1;
  const zoom = Math.max(MIN_STAGE_ZOOM, Math.min(MAX_STAGE_ZOOM, Math.round(rawZoom * 100) / 100));
  if (zoom <= 1 || !(viewportWidth > 0 && viewportHeight > 0)) {
    return { zoom: 1, panX: 0, panY: 0 };
  }
  const maxPanX = ((zoom - 1) * viewportWidth) / 2;
  const maxPanY = ((zoom - 1) * viewportHeight) / 2;
  const panX = Number.isFinite(transform.panX) ? Math.max(-maxPanX, Math.min(maxPanX, transform.panX)) : 0;
  const panY = Number.isFinite(transform.panY) ? Math.max(-maxPanY, Math.min(maxPanY, transform.panY)) : 0;
  return { zoom, panX, panY };
}

/** Compute the new stage transform that zooms to `targetZoom` while anchoring the point
 *  `(pointerX, pointerY)` (in viewport-local pixels relative to top-left of the stage). */
export function zoomAroundPoint(
  current: StageTransform,
  targetZoom: number,
  pointerX: number,
  pointerY: number,
  viewportWidth: number,
  viewportHeight: number,
): StageTransform {
  const clamped = clampStageTransform({ zoom: targetZoom, panX: current.panX, panY: current.panY }, viewportWidth, viewportHeight);
  if (clamped.zoom <= 1 || !(viewportWidth > 0 && viewportHeight > 0)) {
    return { zoom: 1, panX: 0, panY: 0 };
  }
  const curZoom = Math.max(MIN_STAGE_ZOOM, current.zoom);
  const ratio = clamped.zoom / curZoom;
  const dx = pointerX - viewportWidth / 2;
  const dy = pointerY - viewportHeight / 2;
  const panX = dx - (dx - current.panX) * ratio;
  const panY = dy - (dy - current.panY) * ratio;
  return clampStageTransform({ zoom: clamped.zoom, panX, panY }, viewportWidth, viewportHeight);
}

/** Compute the exact `object-fit: contain` rectangle of `(mediaW, mediaH)` inside `(containerW, containerH)`. */
export function containedMediaRect(
  containerW: number,
  containerH: number,
  mediaW: number,
  mediaH: number,
): { x: number; y: number; width: number; height: number } {
  if (!(containerW > 0 && containerH > 0 && mediaW > 0 && mediaH > 0)) {
    return { x: 0, y: 0, width: Math.max(0, containerW), height: Math.max(0, containerH) };
  }
  const scale = Math.min(containerW / mediaW, containerH / mediaH);
  const width = mediaW * scale;
  const height = mediaH * scale;
  return { x: (containerW - width) / 2, y: (containerH - height) / 2, width, height };
}

/** Format the canvas tag text for a box under the chosen `LabelDensity` and focus state. */
export function labelForBox(
  item: InspectedBox,
  density: LabelDensity,
  state: { isSelected: boolean; isHovered: boolean },
): string | null {
  if (density === "off") return null;
  const highlighted = state.isSelected || state.isHovered;
  if (density === "focus" && !highlighted) return null;
  if (density === "compact" && !highlighted) return `#${item.index}`;
  if (item.reason === "accepted" && item.name) {
    const sim = item.similarity !== null ? ` · ${item.similarity.toFixed(2)}` : "";
    return highlighted ? `#${item.index} ${item.name}${sim}` : `#${item.index} ${item.name}`;
  }
  return `#${item.index} ${item.reason} (${item.detectorScore.toFixed(2)})`;
}
