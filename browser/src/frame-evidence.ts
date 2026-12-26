// SPDX-License-Identifier: Apache-2.0
// Canonical versioned per-frame evidence schema (`FrameEvidenceV1`) for downstream consumers
// (overlays, broadcast graphics, game-state engines, VOD indexers). Bridges `FrameAnalysis`
// and optional `BoardStepResult` into one stable, plain-data JSON-serializable record.

import type { BoardStepResult, BoardTrackState, TrackProvenance } from "./board-graph.js";
import type { Quad } from "./boxes.js";
import { HAND_CLASS } from "./detector/decode.js";
import type { StageSize } from "./hover-geometry.js";
import type { FrameAnalysis } from "./pipeline.js";
import type { Orientation } from "./recognition.js";
import type { TopKCandidate } from "./recognizer.js";

export const FRAME_EVIDENCE_SCHEMA_VERSION = 1 as const;

export interface EvidenceCardV1 {
  readonly index: number;
  readonly box: readonly [number, number, number, number];
  readonly quad: Quad | null;
  readonly cls: number;
  readonly className: string;
  readonly score: number;
  readonly accepted: boolean;
  readonly cardId: string | null;
  readonly name: string | null;
  readonly topId: string | null;
  readonly topName: string | null;
  readonly similarity: number | null;
  readonly margin: number | null;
  readonly look: Orientation | null;
  readonly topK: readonly TopKCandidate[];
  readonly trackId: string | null;
  readonly trackState: BoardTrackState | null;
  readonly provenance: TrackProvenance | null;
  readonly occludedByTrackIds: readonly string[];
  readonly occlusionReasons: readonly string[];
}

export interface EvidenceHandV1 {
  readonly index: number;
  readonly box: readonly [number, number, number, number];
  readonly quad: Quad | null;
  readonly score: number;
}

export interface EvidenceTrackV1 {
  readonly trackId: string;
  readonly cls: number;
  readonly state: BoardTrackState;
  readonly provenance: TrackProvenance;
  readonly box: readonly [number, number, number, number];
  readonly quad: Quad | null;
  readonly lockedCardId: string | null;
  readonly lockedName: string | null;
  readonly lockedIdentity: string | null;
  readonly lockConfidence: number;
  readonly rawConfidence: number;
  readonly confirmed: boolean;
  readonly occludedByTrackIds: readonly string[];
  readonly occlusionReasons: readonly string[];
  readonly detIndex: number | null;
}

export interface FrameEvidenceMeta {
  readonly releaseId?: string;
  readonly recognizerId?: string;
}

export interface FrameEvidenceV1 {
  readonly schemaVersion: typeof FRAME_EVIDENCE_SCHEMA_VERSION;
  readonly releaseId?: string;
  readonly recognizerId?: string;
  readonly frame: StageSize;
  readonly tSec: number;
  readonly discontinuity: boolean;
  readonly cards: readonly EvidenceCardV1[];
  readonly hands: readonly EvidenceHandV1[];
  readonly tracks: readonly EvidenceTrackV1[];
  readonly timings: FrameAnalysis["timings"];
}

/** Adapt one `FrameAnalysis` (and optional `BoardStepResult`) into the canonical `FrameEvidenceV1` contract. */
export function toFrameEvidence(
  analysis: FrameAnalysis,
  tSec: number,
  boardStep?: BoardStepResult | null,
  meta?: FrameEvidenceMeta,
): FrameEvidenceV1 {
  const cards: EvidenceCardV1[] = [];
  const hands: EvidenceHandV1[] = [];

  for (let i = 0; i < analysis.boxes.length; i += 1) {
    const b = analysis.boxes[i]!;
    if (b.cls === HAND_CLASS) {
      hands.push({
        index: i,
        box: b.box,
        quad: b.quad ?? null,
        score: b.score,
      });
      continue;
    }
    const face = b.face;
    const snap = boardStep?.byDetIndex.get(i) ?? null;
    cards.push({
      index: i,
      box: b.box,
      quad: b.quad ?? null,
      cls: b.cls,
      className: b.className,
      score: b.score,
      accepted: face ? face.accepted : false,
      cardId: face ? face.cardId : null,
      name: face ? face.name : null,
      topId: face ? face.topId : null,
      topName: face ? face.topName : null,
      similarity: face ? face.similarity : null,
      margin: face ? face.margin : null,
      look: face ? face.look : null,
      topK: face?.topK ?? [],
      trackId: snap ? snap.trackId : null,
      trackState: snap ? snap.state : null,
      provenance: snap ? snap.provenance : null,
      occludedByTrackIds: snap ? [...snap.occludedByTrackIds] : [],
      occlusionReasons: snap ? [...snap.occlusionReasons] : [],
    });
  }

  const tracks: EvidenceTrackV1[] = boardStep
    ? boardStep.tracks.map((s) => ({
        trackId: s.trackId,
        cls: s.cls,
        state: s.state,
        provenance: s.provenance,
        box: s.box,
        quad: s.quad,
        lockedCardId: s.lockedCardId,
        lockedName: s.lockedName,
        lockedIdentity: s.lockedIdentity,
        lockConfidence: s.lockConfidence,
        rawConfidence: s.rawConfidence,
        confirmed: s.confirmed,
        occludedByTrackIds: [...s.occludedByTrackIds],
        occlusionReasons: [...s.occlusionReasons],
        detIndex: s.detIndex,
      }))
    : [];

  return {
    schemaVersion: FRAME_EVIDENCE_SCHEMA_VERSION,
    ...(meta?.releaseId !== undefined ? { releaseId: meta.releaseId } : {}),
    ...(meta?.recognizerId !== undefined ? { recognizerId: meta.recognizerId } : {}),
    frame: analysis.frame,
    tSec,
    discontinuity: Boolean(analysis.discontinuity || boardStep?.discontinuity),
    cards,
    hands,
    tracks,
    timings: analysis.timings,
  };
}
