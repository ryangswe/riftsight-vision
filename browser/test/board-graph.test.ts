// SPDX-License-Identifier: Apache-2.0
// Tests for Layer-2 persistent tabletop BoardGraph (`browser/src/board-graph.ts`).

import { describe, expect, it } from "vitest";

import { buildFrameInspection } from "../demo/inspector-core.js";
import {
  BoardGraph,
  boardTrackHintsFromStep,
  observationsFromAnalysis,
  solveAssignment,
  trackSnapshotToJson,
  type BoardObservation,
} from "../src/board-graph.js";
import type { FrameAnalysis } from "../src/pipeline.js";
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
});
