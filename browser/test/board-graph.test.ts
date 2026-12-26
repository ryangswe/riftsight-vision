// SPDX-License-Identifier: Apache-2.0
// Tests for Layer-2 persistent tabletop BoardGraph (`browser/src/board-graph.ts`).

import { describe, expect, it } from "vitest";

import { buildFrameInspection } from "../demo/inspector-core.js";
import {
  BoardGraph,
  DETECTOR_HAND_CLASS,
  boardTrackHintsFromStep,
  observationsFromAnalysis,
  solveAssignment,
  solveGatedAssignment,
  trackSnapshotToJson,
  type BoardObservation,
} from "../src/board-graph.js";
import type { FrameAnalysis } from "../src/pipeline.js";
import { toFrameEvidence } from "../src/frame-evidence.js";
import { solidFrame } from "./support.js";

function unitVec(axis: number, dim = 8): Float32Array {
  const v = new Float32Array(dim);
  v[axis % dim] = 1;
  return v;
}

function makeObs(
  detIndex: number,
  box: readonly [number, number, number, number],
  opts: {
    cardId: string;
    name: string;
    sim: number;
    margin: number;
    accepted?: boolean;
    axis?: number;
    motion?: number;
    cls?: number;
  },
): BoardObservation {
  return {
    detIndex,
    box,
    detScore: 0.95,
    cls: opts.cls ?? 0,
    topCandidates: [
      { identity: opts.cardId, cardId: opts.cardId, name: opts.name, similarity: opts.sim },
      { identity: "RIVAL-X", cardId: "RIVAL-X", name: "Rival", similarity: opts.sim - opts.margin },
    ],
    top1Sim: opts.sim,
    margin: opts.margin,
    rawAccepted: opts.accepted ?? (opts.sim >= 0.56 && opts.margin >= 0.055),
    embedding: opts.axis !== undefined ? unitVec(opts.axis) : undefined,
    motionScore: opts.motion,
  };
}

describe("BoardGraph (Layer-2 persistent tabletop memory)", () => {
  it("solves rectangular minimum-cost assignments identically for rows <= cols and rows > cols", () => {
    expect(
      solveAssignment([
        [4, 1, 3],
        [2, 0, 5],
      ]),
    ).toEqual([
      [0, 1],
      [1, 0],
    ]);
    expect(
      solveAssignment([
        [10, 2],
        [1, 10],
        [9, 9],
      ]),
    ).toEqual([
      [0, 1],
      [1, 0],
    ]);
    // G4 regression: dummy unmatched columns prevent infeasible/high-cost rows from stealing or dropping feasible matches
    expect(
      solveGatedAssignment(
        [
          [0.0, 0.8],
          [0.8, 1.2],
        ],
        1.15,
      ),
    ).toEqual([[0, 0]]);
    expect(
      solveGatedAssignment(
        [
          [0.0, 1.379],
          [1.379, 1e6],
        ],
        1.15,
      ),
    ).toEqual([[0, 0]]);
  });

  it("handles lock -> MOVING fidget debounce -> Z-stack burial -> Z-unstack recovery without overwriting", () => {
    const graph = new BoardGraph({ recordHistory: true });
    const slot: readonly [number, number, number, number] = [100, 100, 100, 140];

    // Frame 0: Card A settles and locks cleanly on slot -> T1 VISIBLE.
    const s0 = graph.step(0.0, [makeObs(0, slot, { cardId: "CARD-A", name: "Alpha", sim: 0.82, margin: 0.2, axis: 0 })]);
    expect(s0.tracks).toHaveLength(1);
    expect(s0.tracks[0]!.trackId).toBe("T1");
    expect(s0.tracks[0]!.state).toBe("VISIBLE");
    expect(s0.tracks[0]!.lockedCardId).toBe("CARD-A");

    // Frame 1: Card A is tapped/rotated (aspect flip) with noisy rival recognition -> MOVING, identity FROZEN!
    const tapped: readonly [number, number, number, number] = [80, 120, 140, 100];
    const s1 = graph.step(0.2, [makeObs(0, tapped, { cardId: "NOISY-Z", name: "Noise", sim: 0.48, margin: 0.02, accepted: false, axis: 0 })]);
    expect(s1.tracks[0]!.trackId).toBe("T1");
    expect(s1.tracks[0]!.state).toBe("MOVING");
    expect(s1.tracks[0]!.movingDebounced).toBe(true);
    expect(s1.tracks[0]!.lockedCardId).toBe("CARD-A");

    // Frame 2..4: Card A returns upright (landscape -> portrait flips aspect on frame 2, then 2 settled frames -> VISIBLE).
    graph.step(0.4, [makeObs(0, slot, { cardId: "CARD-A", name: "Alpha", sim: 0.8, margin: 0.18, axis: 0 })]);
    graph.step(0.6, [makeObs(0, slot, { cardId: "CARD-A", name: "Alpha", sim: 0.81, margin: 0.19, axis: 0 })]);
    const s4 = graph.step(0.8, [makeObs(0, slot, { cardId: "CARD-A", name: "Alpha", sim: 0.81, margin: 0.19, axis: 0 })]);
    expect(s4.tracks[0]!.state).toBe("VISIBLE");
    expect(s4.tracks[0]!.lockedCardId).toBe("CARD-A");

    // Frame 5: Z-Stack! Cleanly accepted DIFFERENT Card B lands directly on top of Card A's slot.
    // Z-Stack Appearance Gate keeps T1 alive as OCCLUDED_BY(["T2"]) and spawns T2 (CARD-B) on top!
    const s5 = graph.step(1.0, [makeObs(0, slot, { cardId: "CARD-B", name: "Beta", sim: 0.84, margin: 0.22, accepted: true, axis: 3 })]);
    const t1Buried = s5.tracks.find((t) => t.trackId === "T1")!;
    const t2Top = s5.tracks.find((t) => t.trackId === "T2")!;
    expect(t1Buried.state).toBe("OCCLUDED_BY");
    expect(t1Buried.occludedBy).toEqual(["T2"]);
    expect(t1Buried.lockedCardId).toBe("CARD-A");
    expect(t2Top.state).toBe("VISIBLE");
    expect(t2Top.lockedCardId).toBe("CARD-B");

    // Frame 6: Z-Unstack! Card B is lifted away, revealing Card A underneath.
    // Z-Unstack identity re-association restores T1 -> VISIBLE (CARD-A) and breaks stale T2 occlusion cycle!
    const s6 = graph.step(1.2, [makeObs(0, slot, { cardId: "CARD-A", name: "Alpha", sim: 0.78, margin: 0.16, axis: 0 })]);
    const t1Restored = s6.tracks.find((t) => t.trackId === "T1")!;
    expect(t1Restored.state).toBe("VISIBLE");
    expect(t1Restored.occludedBy).toEqual([]);
    expect(t1Restored.lockedCardId).toBe("CARD-A");
    expect(s6.byDetIndex.get(0)?.trackId).toBe("T1");

    // After emptyRemoveSec (1.4s), lifted Card B (T2) clears cleanly while T1 remains VISIBLE.
    const s7 = graph.step(2.8, [makeObs(0, slot, { cardId: "CARD-A", name: "Alpha", sim: 0.8, margin: 0.18, axis: 0 })]);
    expect(s7.tracks.map((t) => t.trackId)).toEqual(["T1"]);
  });

  it("resets cleanly on seek discontinuity, bounds live memory, and supports opt-in bidirectional VOD fill", () => {
    // Live mode (default recordHistory=false): refuses consolidateBidirectional() and bounds removed tracks.
    const live = new BoardGraph({ maxRemovedTracks: 2, emptyRemoveSec: 0.5 });
    expect(() => live.consolidateBidirectional()).toThrow(/recordHistory: true/);

    // Seek discontinuity resets active tracks cleanly.
    const f0 = live.step(1.0, [makeObs(0, [20, 20, 80, 110], { cardId: "C1", name: "One", sim: 0.8, margin: 0.15, axis: 1 })]);
    expect(f0.discontinuity).toBe(false);
    expect(f0.tracks).toHaveLength(1);
    const seek = live.step(20.0, [makeObs(0, [200, 20, 80, 110], { cardId: "C2", name: "Two", sim: 0.8, margin: 0.15, axis: 2 })]);
    expect(seek.discontinuity).toBe(true);
    expect(seek.tracks.map((t) => t.lockedCardId)).toEqual(["C2"]);

    // Bidirectional VOD mode: propagates later lock backward + reconstructs pre-emergence buried stack!
    const vod = new BoardGraph({ recordHistory: true });
    const boxTop: readonly [number, number, number, number] = [100, 100, 100, 140];
    // Frames 0..1: Card TOP covers boxTop while Card UNDER is completely buried (unseen yet).
    vod.step(0.0, [makeObs(0, boxTop, { cardId: "TOP", name: "Top", sim: 0.85, margin: 0.2, axis: 0 })]);
    vod.step(0.2, [makeObs(0, boxTop, { cardId: "TOP", name: "Top", sim: 0.85, margin: 0.2, axis: 0 })]);
    // Frame 2: TOP is moved aside; UNDER emerges first blurry (unlocked), then locks clearly on Frame 3!
    vod.step(0.4, [makeObs(0, boxTop, { cardId: "UNDER", name: "Under", sim: 0.49, margin: 0.04, accepted: false, axis: 4 })]);
    vod.step(0.6, [makeObs(0, boxTop, { cardId: "UNDER", name: "Under", sim: 0.83, margin: 0.21, accepted: true, axis: 4 })]);

    const bidir = vod.consolidateBidirectional();
    // Pre-emergence frames 0 & 1 reconstruct UNDER as OCCLUDED_BY(["T1"]) with propagatedBackward=true!
    const f0Under = bidir.get(0)!.find((s) => s.lockedCardId === "UNDER");
    expect(f0Under).toBeDefined();
    expect(f0Under!.state).toBe("OCCLUDED_BY");
    expect(f0Under!.occludedBy).toEqual(["T1"]);
    expect(f0Under!.propagatedBackward).toBe(true);
    // Frame 2 blurry frame gets backfilled with UNDER!
    const f2Under = bidir.get(2)!.find((s) => s.lockedCardId === "UNDER");
    expect(f2Under).toBeDefined();
    expect(f2Under!.propagatedBackward).toBe(true);
    expect(trackSnapshotToJson(f2Under!).lockedCardId).toBe("UNDER");
  });

  it("integrates seamlessly with FrameAnalysis and buildFrameInspection BoardTrackHint", () => {
    const analysis: FrameAnalysis = {
      frame: { width: 320, height: 240 },
      boxes: [
        {
          box: [40, 40, 80, 110],
          score: 0.92,
          cls: 0,
          className: "face",
          face: {
            topId: "OP01-001",
            topName: "Luffy",
            similarity: 0.78,
            margin: 0.14,
            look: 0,
            retried: false,
            tauPassed: true,
            accepted: true,
            cardId: "OP01-001",
            name: "Luffy",
            kept: true,
          },
        },
      ],
      hover: { selection: "accepted-nms", cards: [] },
      tracks: { shown: false, cards: [] },
      discontinuity: false,
      retried: 0,
      embeddings: 1,
      timings: { detectorMs: 4, recognizeMs: 6, analyzeMs: 10 },
    };
    const graph = new BoardGraph();
    const frame = solidFrame(320, 240, [60, 60, 60]);
    const step = graph.step(0, observationsFromAnalysis(analysis), frame);
    const hints = boardTrackHintsFromStep(step);
    const inspection = buildFrameInspection(analysis, { tau: 0.62, delta: 0.05 }, { boardTracks: hints });
    expect(inspection.boxes[0]!.trackState).toBe("VISIBLE");
    expect(inspection.boxes[0]!.trackLabel).toContain("T1");
  });

  it("handles cls=2 hand detections as occluders (never spawning tracks) and preserves stationary-hand persistence", () => {
    const graph = new BoardGraph({ maxHandOccludedSec: 2.0, emptyRemoveSec: 0.5 });
    const slot: readonly [number, number, number, number] = [100, 100, 100, 140];
    const handPartial: readonly [number, number, number, number] = [120, 140, 120, 100];
    const handFull: readonly [number, number, number, number] = [90, 90, 130, 160];

    const farHand: BoardObservation = { detIndex: 1, box: [400, 10, 90, 90], detScore: 0.9, cls: DETECTOR_HAND_CLASS };
    const s0 = graph.step(0.0, [makeObs(0, slot, { cardId: "CARD-A", name: "Alpha", sim: 0.84, margin: 0.2, axis: 0 }), farHand]);
    expect(s0.tracks).toHaveLength(1);
    expect(s0.tracks[0]!.state).toBe("VISIBLE");

    // Partial hand overlap freezes belief even against a strong wrong read.
    const s1 = graph.step(0.2, [
      makeObs(0, slot, { cardId: "WRONG-Z", name: "Wrong", sim: 0.9, margin: 0.3, accepted: true, axis: 3, motion: 0 }),
      { detIndex: 1, box: handPartial, detScore: 0.92, cls: DETECTOR_HAND_CLASS },
    ]);
    expect(s1.tracks).toHaveLength(1);
    expect(s1.tracks[0]!.state).toBe("OCCLUDED_BY");
    expect(s1.tracks[0]!.occludedBy).toEqual(["HAND"]);
    expect(s1.tracks[0]!.lockedCardId).toBe("CARD-A");

    // Full stationary hand keeps card alive beyond emptyRemoveSec (0.5s) up to maxHandOccludedSec (2.0s).
    const s2 = graph.step(0.6, [{ detIndex: 0, box: handFull, detScore: 0.93, cls: DETECTOR_HAND_CLASS }]);
    expect(s2.tracks[0]!.state).toBe("OCCLUDED_BY");
    expect(s2.tracks[0]!.occludedBy).toEqual(["HAND"]);
    const s3 = graph.step(1.8, [], null, { handBoxes: [handFull] });
    expect(s3.tracks[0]!.state).toBe("OCCLUDED_BY");
    expect(s3.tracks[0]!.occludedBy).toEqual(["HAND"]);

    // Hand lifts -> T1 recovers to VISIBLE.
    graph.step(2.0, [makeObs(0, slot, { cardId: "CARD-A", name: "Alpha", sim: 0.8, margin: 0.18, axis: 0 })]);
    const s5 = graph.step(2.2, [makeObs(0, slot, { cardId: "CARD-A", name: "Alpha", sim: 0.81, margin: 0.19, axis: 0 })]);
    expect(s5.tracks[0]!.trackId).toBe("T1");
    expect(s5.tracks[0]!.state).toBe("VISIBLE");

    // Exceeding maxHandOccludedSec removes track cleanly.
    graph.step(2.4, [], null, { handBoxes: [handFull] });
    const sExp = graph.step(4.6, [], null, { handBoxes: [handFull] });
    expect(sExp.tracks).toHaveLength(0);
  });

  it("applies Layer-3 decklist and spatial ZonePrior soft boosts without hard-blocking off-list cards", () => {
    expect(
      () => new BoardGraph({ zonePriors: [{ name: "bad", rect: [0.5, 0.5, 0.5, 1.0], identities: ["A"] }] }),
    ).toThrow(/empty rect/);

    const ambigObs: BoardObservation = {
      detIndex: 0,
      box: [100, 500, 100, 140],
      detScore: 0.95,
      topCandidates: [
        { identity: "RIVAL-X", cardId: "RIVAL-X", name: "Rival", similarity: 0.57 },
        { identity: "DECK-1", cardId: "DECK-1", name: "Deck Card", similarity: 0.55 },
      ],
      top1Sim: 0.57,
      margin: 0.02,
      rawAccepted: false,
    };
    const offlistObs: BoardObservation = {
      detIndex: 1,
      box: [320, 500, 100, 140],
      detScore: 0.95,
      topCandidates: [
        { identity: "OFFLIST-TOK", cardId: "OFFLIST-TOK", name: "Surprise Token", similarity: 0.85 },
        { identity: "DECK-1", cardId: "DECK-1", name: "Deck Card", similarity: 0.55 },
      ],
      top1Sim: 0.85,
      margin: 0.3,
      rawAccepted: true,
    };

    const graph = new BoardGraph({ decklistIdentities: ["DECK-1"], decklistBoost: 0.08, maxTotalPriorBoost: 0.08 });
    const s0 = graph.step(0.0, [ambigObs, offlistObs], null, { frameSize: [1280, 720] });
    expect(s0.byDetIndex.get(0)!.lockedCardId).toBe("DECK-1");
    expect(s0.byDetIndex.get(1)!.lockedCardId).toBe("OFFLIST-TOK");

    // Seat-specific ZonePriors with hot-swap setters.
    const zGraph = new BoardGraph();
    zGraph.setDecklistPrior(null);
    zGraph.setZonePriors([
      { name: "seat-top", rect: [0, 0, 1, 0.5], identities: ["SEAT-TOP"], boost: 0.08 },
      { name: "seat-bot", rect: [0, 0.5, 1, 1], identities: ["SEAT-BOT"], boost: 0.08 },
    ]);
    const pair = [
      { identity: "SEAT-TOP", cardId: "SEAT-TOP", name: "Top", similarity: 0.56 },
      { identity: "SEAT-BOT", cardId: "SEAT-BOT", name: "Bot", similarity: 0.56 },
    ];
    const zs = zGraph.step(
      0.0,
      [
        { detIndex: 0, box: [200, 80, 100, 140], detScore: 0.95, topCandidates: pair, top1Sim: 0.56, margin: 0 },
        { detIndex: 1, box: [200, 480, 100, 140], detScore: 0.95, topCandidates: pair, top1Sim: 0.56, margin: 0 },
      ],
      null,
      { frameSize: [1280, 720] },
    );
    expect(zs.byDetIndex.get(0)!.lockedCardId).toBe("SEAT-TOP");
    expect(zs.byDetIndex.get(1)!.lockedCardId).toBe("SEAT-BOT");
  });

  it("handles face<->back flips, twin wrong-lock healing, boost caps, replacement grace, and MISSING provenance", () => {
    expect(() => new BoardGraph({ maxRemovedTracks: -1 })).toThrow(/maxRemovedTracks/);
    const slot: readonly [number, number, number, number] = [100, 100, 100, 140];

    // G3: face <-> back flip resets face identity and never leaks backward across cls=1
    const gFlip = new BoardGraph({ includeBacks: true, recordHistory: true });
    const f0 = gFlip.step(0.0, [makeObs(0, slot, { cardId: "CARD-A", name: "Alpha", sim: 0.82, margin: 0.2, axis: 0, cls: 0 })]);
    expect(f0.tracks[0]!.cls).toBe(0);
    expect(f0.tracks[0]!.lockedCardId).toBe("CARD-A");
    const f1 = gFlip.step(0.2, [{ detIndex: 0, box: slot, detScore: 0.95, cls: 1 }]);
    expect(f1.tracks[0]!.trackId).toBe("T1");
    expect(f1.tracks[0]!.cls).toBe(1);
    expect(f1.tracks[0]!.lockedCardId).toBeNull();
    const f2 = gFlip.step(0.4, [makeObs(0, slot, { cardId: "CARD-B", name: "Beta", sim: 0.85, margin: 0.22, axis: 2, cls: 0 })]);
    expect(f2.tracks[0]!.trackId).toBe("T1");
    expect(f2.tracks[0]!.lockedCardId).toBe("CARD-B");
    expect(gFlip.consolidateBidirectional().get(1)![0]!.lockedCardId).toBeNull();

    // Regression: default includeBacks=false must ALSO block backward fill across face->back->face flip
    const gFlipDef = new BoardGraph({ includeBacks: false, recordHistory: true });
    gFlipDef.step(0.0, [makeObs(0, slot, { cardId: "CARD-A", name: "Alpha", sim: 0.49, margin: 0.04, accepted: false, axis: 0, cls: 0 })]);
    gFlipDef.step(0.2, [{ detIndex: 0, box: slot, detScore: 0.95, cls: 1 }]);
    gFlipDef.step(0.4, [makeObs(0, slot, { cardId: "CARD-B", name: "Beta", sim: 0.85, margin: 0.25, accepted: true, axis: 2, cls: 0 })]);
    const f0Def = gFlipDef.consolidateBidirectional().get(0)![0]!;
    expect(f0Def.lockedCardId).toBeNull();
    expect(f0Def.propagatedBackward).toBe(false);

    // Regression: a wrong twin lock heals even at exact 5 Hz (0.2, 0.4, 0.6)
    const gTwin = new BoardGraph();
    gTwin.step(0.0, [makeObs(0, slot, { cardId: "WRONG-TWIN", name: "Wrong", sim: 0.78, margin: 0.12, axis: 0 })]);
    expect(
      gTwin.step(0.2, [makeObs(0, slot, { cardId: "TRUE-TWIN", name: "True", sim: 0.84, margin: 0.18, axis: 0 })]).tracks[0]!
        .lockedCardId,
    ).toBe("WRONG-TWIN");
    gTwin.step(0.4, [makeObs(0, slot, { cardId: "TRUE-TWIN", name: "True", sim: 0.84, margin: 0.18, axis: 0 })]);
    const healed = gTwin.step(0.6, [makeObs(0, slot, { cardId: "TRUE-TWIN", name: "True", sim: 0.84, margin: 0.18, axis: 0 })]);
    expect(healed.tracks[0]!.lockedCardId).toBe("TRUE-TWIN");

    // G2 + G8: MISSING state + replacementClearSec + pre-birth confirmed=false + raw floor
    const gRep = new BoardGraph({ recordHistory: true, replacementClearSec: 3.0, maxCardOccludedSec: 25.0 });
    gRep.step(0.0, [makeObs(0, slot, { cardId: "CARD-A", name: "Alpha", sim: 0.85, margin: 0.2, axis: 0 })]);
    const sMiss = gRep.step(0.4, []);
    expect(sMiss.tracks[0]!.state).toBe("MISSING");
    expect(sMiss.tracks[0]!.provenance).toBe("carried");
    expect(sMiss.tracks[0]!.occlusionReasons).toEqual(["PENDING_CLEAR"]);
    expect(trackSnapshotToJson(sMiss.tracks[0]!).schemaVersion).toBe(1);

    gRep.step(0.6, [makeObs(0, slot, { cardId: "CARD-A", name: "Alpha", sim: 0.85, margin: 0.2, axis: 0 })]);
    gRep.step(1.0, [makeObs(0, slot, { cardId: "CARD-B", name: "Beta", sim: 0.86, margin: 0.22, axis: 3 })]);
    const sAfter = gRep.step(4.2, [makeObs(0, slot, { cardId: "CARD-B", name: "Beta", sim: 0.86, margin: 0.22, axis: 3 })]);
    expect(sAfter.tracks.map((t) => t.trackId)).toEqual(["T2"]);

    const vod = new BoardGraph({ recordHistory: true });
    vod.step(0.0, [makeObs(0, slot, { cardId: "TOP", name: "Top", sim: 0.85, margin: 0.2, axis: 0 })]);
    vod.step(0.2, [makeObs(0, slot, { cardId: "UNDER", name: "Under", sim: 0.84, margin: 0.2, axis: 4 })]);
    const f0Under = vod.consolidateBidirectional().get(0)!.find((s) => s.lockedCardId === "UNDER")!;
    expect(f0Under.provenance).toBe("backfilled");
    expect(f0Under.confirmed).toBe(false);

    // Regression: toFrameEvidence preserves discontinuity when either analysis or boardStep signals one
    const analysisDisc: FrameAnalysis = {
      frame: { width: 1280, height: 720 },
      boxes: [],
      hover: { selection: "accepted-nms", cards: [] },
      tracks: { shown: false, cards: [] },
      discontinuity: true,
      retried: 0,
      embeddings: 0,
      timings: { detectorMs: 1, recognizeMs: 0, analyzeMs: 1 },
    };
    const ev = toFrameEvidence(analysisDisc, 1.0, new BoardGraph().step(1.0, []));
    expect(ev.discontinuity).toBe(true);
  });

  it("caps combined upstream allowlist boost + BoardGraph priors and protects raw floor / off-list clean cards", () => {
    const slot: [number, number, number, number] = [100, 100, 100, 140];

    // 1. observationsFromAnalysis forwards boostDelta -> priorBoost
    const analysisBoosted: FrameAnalysis = {
      frame: { width: 1280, height: 720 },
      boxes: [
        {
          box: slot,
          score: 0.95,
          cls: 0,
          className: "face",
          face: {
            topId: "DECK-1",
            topName: "Deck Card",
            similarity: 0.59,
            margin: 0.05,
            look: 0,
            retried: false,
            tauPassed: true,
            accepted: true,
            cardId: "DECK-1",
            name: "Deck Card",
            kept: true,
            topK: [
              { cardId: "DECK-1", name: "Deck Card", similarity: 0.59, margin: 0.05, rawSimilarity: 0.53, boostDelta: 0.06 },
              { cardId: "RIVAL-1", name: "Rival Card", similarity: 0.54, margin: -0.05 },
            ],
          },
        },
      ],
      hover: { selection: "accepted-nms", cards: [] },
      tracks: { shown: false, cards: [] },
      discontinuity: false,
      retried: 0,
      embeddings: 1,
      timings: { detectorMs: 1, recognizeMs: 1, analyzeMs: 2 },
    };
    const obsList = observationsFromAnalysis(analysisBoosted);
    expect(obsList[0]!.topCandidates![0]!.priorBoost).toBeCloseTo(0.06, 6);
    expect(obsList[0]!.topCandidates![1]!.priorBoost).toBeUndefined();

    // 2. Upstream boost (+0.06 on raw 0.53) + BoardGraph decklistBoost (+0.05) must NOT double-stack
    //    past default maxTotalPriorBoost (0.06) and must NOT bypass minRawSimForLock (0.54).
    const gCap = new BoardGraph({ decklistIdentities: ["DECK-1"], decklistBoost: 0.05 });
    const sLow = gCap.step(0.0, obsList, null, { frameSize: [1280, 720] });
    expect(sLow.byDetIndex.get(0)!.lockedCardId).toBeNull();

    // 3. With raw 0.57 + upstream 0.04 + BoardGraph 0.05, combined boost caps at 0.06 (score = 0.63, not 0.66)
    const obsCapped: BoardObservation = {
      detIndex: 0,
      box: slot,
      detScore: 0.95,
      topCandidates: [
        { identity: "DECK-1", cardId: "DECK-1", name: "Deck Card", similarity: 0.61, priorBoost: 0.04 },
        { identity: "RIVAL-1", cardId: "RIVAL-1", name: "Rival Card", similarity: 0.55 },
      ],
      top1Sim: 0.61,
      margin: 0.06,
      rawAccepted: false,
    };
    const sCap = new BoardGraph({ decklistIdentities: ["DECK-1"], decklistBoost: 0.05 }).step(0.0, [obsCapped], null, {
      frameSize: [1280, 720],
    });
    expect(sCap.byDetIndex.get(0)!.lockedCardId).toBe("DECK-1");
    expect(sCap.byDetIndex.get(0)!.lockConfidence).toBeCloseTo(0.63, 6);

    // 4. Ambiguity gate strips upstream boost when an off-list card already cleanly passes raw tau/delta
    const obsCleanOfflist: BoardObservation = {
      detIndex: 0,
      box: slot,
      detScore: 0.95,
      topCandidates: [
        { identity: "DECK-1", cardId: "DECK-1", name: "Deck Card", similarity: 0.68, priorBoost: 0.08 },
        { identity: "OFFLIST-1", cardId: "OFFLIST-1", name: "Offlist Card", similarity: 0.66 },
      ],
      top1Sim: 0.68,
      margin: 0.02,
      rawAccepted: false,
    };
    const sOff = new BoardGraph({ decklistIdentities: ["DECK-1"], decklistBoost: 0.05 }).step(0.0, [obsCleanOfflist], null, {
      frameSize: [1280, 720],
    });
    expect(sOff.byDetIndex.get(0)!.lockedCardId).toBe("OFFLIST-1");
    expect(sOff.byDetIndex.get(0)!.lockConfidence).toBeCloseTo(0.66, 6);
  });
});
