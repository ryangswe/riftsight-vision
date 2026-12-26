// SPDX-License-Identifier: Apache-2.0
// Tests for candidate-set restriction (`allowlist` filter/boost + identity expansion),
// opt-in `topK` distinct-identity candidates, `excludeRects` (detector + TileMadGate masking),
// `reuseCropDiff`, `CardAppearanceScanner`, `scanVideo`, and split `{ mjs, wasm }` `wasmPaths`.

import { describe, expect, it } from "vitest";

import type { EmbeddingBank } from "../src/bank.js";
import type { Candidate } from "../src/boxes.js";
import type { Frame, FrameDetector } from "../src/detector/detector.js";
import type { BatchEmbedder } from "../src/embedder.js";
import { IdentityMap } from "../src/identity.js";
import { Pipeline } from "../src/pipeline.js";
import { EmbeddingRecognizer } from "../src/recognizer.js";
import { CardAppearanceScanner, scanVideo } from "../src/scanner.js";
import { excludedTileMask, maxTileMadOf, TileMadGate, tileSignature } from "../src/tile-mad.js";

function unitVec(a: number, b: number, c: number, d: number): [number, number, number, number] {
  const n = Math.hypot(a, b, c, d);
  return [a / n, b / n, c / n, d / n];
}

// 4-dim toy bank:
//   row 0: CARD-A   (canonical)
//   row 1: CARD-A-P (alt-art printing of CARD-A)
//   row 2: CARD-B
//   row 3: CARD-C
function makeBank(): { bank: EmbeddingBank; identity: IdentityMap; names: Map<string, string> } {
  const vA = unitVec(1, 0, 0, 0);
  const vAP = unitVec(0.95, 0.31, 0, 0);
  const vB = unitVec(0, 1, 0, 0);
  const vC = unitVec(0, 0, 1, 0);
  const bank: EmbeddingBank = {
    version: 1,
    model: "test-model",
    dim: 4,
    tau: 0.62,
    preprocessing: "full128",
    ids: ["CARD-A", "CARD-A-P", "CARD-B", "CARD-C"],
    matrix: new Float32Array([...vA, ...vAP, ...vB, ...vC]),
  };
  const names = new Map([
    ["CARD-A", "Alpha"],
    ["CARD-A-P", "Alpha"],
    ["CARD-B", "Beta"],
    ["CARD-C", "Gamma"],
  ]);
  const identity = new IdentityMap(
    { version: 1, groups: [["CARD-A", "CARD-A-P"]], representative: new Map([["CARD-A-P", "CARD-A"]]) },
    (id) => names.has(id),
    "best-printing",
  );
  return { bank, identity, names };
}

function solidFrame(width: number, height: number, fillR: number, fillG = 0, fillB = 0): Frame {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = fillR;
    data[i * 4 + 1] = fillG;
    data[i * 4 + 2] = fillB;
    data[i * 4 + 3] = 255;
  }
  return { data, width, height };
}

function paintRect(frame: Frame, x: number, y: number, w: number, h: number, r: number, g: number, b: number): void {
  for (let yy = Math.max(0, y); yy < Math.min(frame.height, y + h); yy++) {
    for (let xx = Math.max(0, x); xx < Math.min(frame.width, x + w); xx++) {
      const p = (yy * frame.width + xx) * 4;
      frame.data[p] = r;
      frame.data[p + 1] = g;
      frame.data[p + 2] = b;
    }
  }
}

describe("EmbeddingRecognizer allowlist & topK", () => {
  it("supports identity-expanded filter mode, exact mode, fail-closed empty allowlist, and finite single-identity margins", () => {
    const { bank, identity, names } = makeBank();
    const rec = new EmbeddingRecognizer(bank, { tau: 0.62, delta: 0.05, rotationRetry: false }, identity);

    // Query matches alt-art CARD-A-P most closely, with CARD-B second.
    const qAltA = new Float32Array(unitVec(0.95, 0.31, 0, 0));

    // Identity-expanded allowlist containing canonical "CARD-A" also matches alt-art "CARD-A-P"!
    const mExpanded = rec.matchScored(qAltA, 0, { allowlist: ["CARD-A"], expandIdentityGroups: true });
    expect(mExpanded.topId).toBe("CARD-A-P");
    expect(mExpanded.cardId).toBe("CARD-A-P");
    expect(mExpanded.similarity).toBeCloseTo(1.0, 5);
    // Single allowed identity -> margin uses NO_OTHER_IDENTITY (-2), finite!
    expect(Number.isFinite(mExpanded.margin)).toBe(true);
    expect(mExpanded.margin).toBeCloseTo(3.0, 5);

    // Non-expanded allowlist containing only "CARD-A" excludes "CARD-A-P" row and scores only "CARD-A".
    const mExact = rec.matchScored(qAltA, 0, { allowlist: ["CARD-A"], expandIdentityGroups: false });
    expect(mExact.topId).toBe("CARD-A");
    expect(mExact.similarity).toBeCloseTo(0.95 / Math.hypot(0.95, 0.31), 5);

    // Filter to CARD-B + CARD-C excludes CARD-A entirely.
    const rowBC = rec.scoreRow(qAltA, 0, { allowlist: new Set(["CARD-B", "CARD-C"]) });
    expect(rowBC[0]).toBe(-Infinity);
    expect(rowBC[1]).toBe(-Infinity);
    expect(Number.isFinite(rowBC[2]!)).toBe(true);
    expect(rec.rankCards(rowBC).map((c) => c.cardId)).toEqual(["CARD-B", "CARD-C"]);

    // Empty / unmatched filter allowlist fails closed (never falls back to full bank!).
    const mEmpty = rec.matchScored(qAltA, 0, { allowlist: [] });
    expect(mEmpty).toEqual({ cardId: null, similarity: -2, topId: "", identity: "", displayId: "", margin: 0 });
    const rowMissing = rec.scoreRow(qAltA, 0, { allowlist: ["DOES-NOT-EXIST"] });
    expect([...rowMissing].every((v) => v === -Infinity)).toBe(true);
    expect(rec.lookOf(rowMissing).row).toBe(-1);
    expect(rec.topK(qAltA, 0, 3, { allowlist: [] }, names)).toEqual([]);
  });

  it("supports soft allowlistMode='boost' and deduplicated distinct-identity topK with margins", () => {
    const { bank, identity, names } = makeBank();
    const rec = new EmbeddingRecognizer(bank, { tau: 0.62, delta: 0.05, rotationRetry: false }, identity);

    // Slightly favors CARD-C (0.72) over CARD-B (0.69), far from CARD-A.
    const qTie = new Float32Array(unitVec(0, 0.69, 0.72, 0));
    expect(rec.matchScored(qTie, 0).topId).toBe("CARD-C");

    // Soft boost on CARD-B (+0.08) lifts CARD-B past CARD-C while keeping off-deck CARD-C visible!
    const boosted = rec.matchScored(qTie, 0, { allowlist: ["CARD-B"], allowlistMode: "boost", allowlistBoost: 0.08 });
    expect(boosted.topId).toBe("CARD-B");

    // Strong off-deck CARD-C (0.99) still wins over boosted CARD-B (0.0 + 0.08) — tokens/runes don't vanish!
    const qPureC = new Float32Array(unitVec(0, 0, 1, 0));
    const offDeck = rec.matchScored(qPureC, 0, { allowlist: ["CARD-B"], allowlistMode: "boost", allowlistBoost: 0.08 });
    expect(offDeck.topId).toBe("CARD-C");
    expect(offDeck.cardId).toBe("CARD-C");

    // topK deduplicates CARD-A and CARD-A-P into one identity, returning 3 distinct identities with margins.
    const qMix = new Float32Array(unitVec(0.8, 0.5, 0.3, 0));
    const top3 = rec.topK(qMix, 0, 3, undefined, names);
    expect(top3).toHaveLength(3);
    expect(top3.map((c) => c.name)).toEqual(["Alpha", "Beta", "Gamma"]);
    expect(top3[0]!.margin).toBeCloseTo(top3[0]!.similarity - top3[1]!.similarity, 6);
    expect(top3[1]!.margin).toBeCloseTo(top3[1]!.similarity - top3[2]!.similarity, 6);
    expect(top3[2]!.margin).toBe(0);
  });
});

describe("TileMadGate excludeRects masking & CardAppearanceScanner / scanVideo", () => {
  it("masks animated regions inside excludeRects so TileMadGate still recognizes a static board", () => {
    const f1 = solidFrame(160, 120, 40, 40, 40);
    const f2 = solidFrame(160, 120, 40, 40, 40);
    // Simulate a bright changing facecam in the top-left 25%x33% quadrant.
    paintRect(f2, 0, 0, 40, 40, 230, 230, 230);

    const exclude = [{ x: 0, y: 0, width: 0.25, height: 0.34 }];
    const mask = excludedTileMask(exclude);
    expect(mask).not.toBeNull();
    expect(maxTileMadOf(tileSignature(f1), tileSignature(f2))).toBeGreaterThan(100);
    expect(maxTileMadOf(tileSignature(f1), tileSignature(f2), mask)).toBe(0);

    const gate = new TileMadGate(3.0);
    expect(gate.observe(f1, exclude).staticFrame).toBe(false);
    expect(gate.observe(f2, exclude).staticFrame).toBe(true);
  });

  it("debounces appearances, filters excludeRects, skips static frames, caches crops, supports suppress/resetCard, and allows hoverCached override", async () => {
    const { bank, names } = makeBank();
    // Map pixel red channel in crop -> embedding vector (100 -> CARD-A, 150 -> CARD-B, 200 -> CARD-C)
    let detectCalls = 0;
    let embedCalls = 0;
    const boxesByCall: Candidate[][] = [];

    const mkCand = (x: number, y: number, w: number, h: number): Candidate => ({
      aabb: { x, y, width: w, height: h },
      rect: { cx: x + w / 2, cy: y + h / 2, w, h, angle: 0 },
      score: 0.95,
      cls: 0,
    });

    const detector: FrameDetector = {
      lastTimings: null,
      async propose() {
        const idx = detectCalls++;
        return boxesByCall[idx] ?? boxesByCall.at(-1) ?? [];
      },
    };
    const embedder: BatchEmbedder = {
      async embedBatch(batch: Float32Array, count: number) {
        embedCalls += count;
        const plane = batch.length / count;
        const out = new Float32Array(count * 4);
        for (let i = 0; i < count; i++) {
          // R channel in full128 tensor is normalized (r/255 - mean)/std -> first element distinguishes fillR cleanly
          const rNorm = batch[i * plane]!;
          let vec: [number, number, number, number];
          if (rNorm < -0.5) vec = unitVec(1, 0, 0, 0); // CARD-A (r=40)
          else if (rNorm < 0.5) vec = unitVec(0, 1, 0, 0); // CARD-B (r=140)
          else vec = unitVec(0, 0, 1, 0); // CARD-C (r=230)
          out.set(vec, i * 4);
        }
        return out;
      },
    };

    const pipeline = new Pipeline({
      detector,
      embedder,
      bank,
      names,
      identityGroups: { version: 1, groups: [["CARD-A", "CARD-A-P"]], representative: new Map([["CARD-A-P", "CARD-A"]]) },
      accept: { tau: 0.62, delta: 0.05, rotationRetry: false },
      minCropPx: 20,
    });

    // Build frames:
    // Frame 0 (t=0): Card A at (20,20,40,40) + Overlay card C inside excludeRect (100,0,60,50)
    const f0 = solidFrame(160, 120, 10, 10, 10);
    paintRect(f0, 20, 20, 40, 40, 40, 40, 40);
    paintRect(f0, 110, 5, 40, 40, 230, 230, 230); // inside excludeRect!

    // Frame 1 (t=1): Identical board, ONLY facecam/overlay region changed -> TileMadGate static-skips!
    const f1 = solidFrame(160, 120, 10, 10, 10);
    paintRect(f1, 20, 20, 40, 40, 40, 40, 40);
    paintRect(f1, 110, 5, 40, 40, 120, 120, 120);

    // Frame 2 (t=2): Card B appears at (20,70,40,40) while Card A stays unchanged -> CropDiffCache reuses Card A!
    const f2 = solidFrame(160, 120, 10, 10, 10);
    paintRect(f2, 20, 20, 40, 40, 40, 40, 40);
    paintRect(f2, 20, 70, 40, 40, 140, 140, 140);

    // Frame 3 (t=3): Card A disappears, Card B stays (Card B gets 2nd sighting -> confirms!)
    const f3 = solidFrame(160, 120, 10, 10, 10);
    paintRect(f3, 20, 70, 40, 40, 140, 140, 140);

    // Frame 4 (t=8): 5s later (discontinuityForwardSec=10 so no discontinuity), Card A gone >= disappearAfterSec(4)
    const f4 = solidFrame(160, 120, 10, 10, 10);
    paintRect(f4, 20, 70, 40, 40, 140, 140, 140);
    paintRect(f4, 80, 70, 30, 30, 90, 90, 90); // force non-static

    const candA = mkCand(20, 20, 40, 40);
    const candOverlay = mkCand(110, 5, 40, 40);
    const candB = mkCand(20, 70, 40, 40);
    // Call 0 (t=0): Card A pending (1/2)
    // Call 1 (t=1): Static scene, pending forces verification -> Card A confirms (2/2)!
    // (t=1.5): Identical board with only excluded overlay changing -> NO pending/missed -> TileMadGate static-skips!
    // Call 2 (t=2): Card B enters, Card A unchanged -> CropDiffCache reuses Card A
    // Call 3 (t=3): Card A absent (missed), Card B confirms (2/2)
    // Call 4 (t=8): Card A absent >= disappearAfterSec -> emits disappear
    boxesByCall.push([candA, candOverlay], [candA, candOverlay], [candA, candB], [candB], [candB]);

    const emitted: string[] = [];
    const scanner = new CardAppearanceScanner(pipeline, {
      allowlist: ["CARD-A", "CARD-B"],
      topK: 2,
      excludeRects: [{ x: 0.625, y: 0, width: 0.375, height: 0.5 }],
      confirmFrames: 2,
      confirmWindowSec: 3.0,
      disappearAfterSec: 4.0,
      cooldownSec: 30.0,
      discontinuityForwardSec: 10.0,
      onEvent: (ev) => emitted.push(`${ev.kind}:${ev.appearance.cardId}`),
    });

    // t=0: Card A sighted once (pending), overlay card C excluded before embedding!
    const s0 = await scanner.push(f0, 0);
    expect(s0.staticSkipped).toBe(false);
    expect(detectCalls).toBe(1);
    expect(embedCalls).toBe(1); // Only Card A embedded; overlay Card C excluded!
    expect(s0.analysis?.boxes).toHaveLength(1);
    expect(s0.analysis?.boxes[0]?.face?.topK).toHaveLength(2);
    expect(s0.active).toHaveLength(0); // Needs confirmFrames=2

    // t=1: Pending sighting forces verification even on a static board (no 2-hit starvation),
    // confirming CARD-A cleanly while CropDiffCache avoids re-embedding it!
    const s1 = await scanner.push(f1, 1);
    expect(s1.staticSkipped).toBe(false);
    expect(detectCalls).toBe(2);
    expect(embedCalls).toBe(1); // CropDiffCache saved re-embedding Card A!
    expect(emitted).toEqual(["appear:CARD-A"]);
    expect(s1.suggestions.map((a) => a.cardId)).toEqual(["CARD-A"]);

    // t=1.5: Now settled (no pending sightings, no missed active cards) and only excluded overlay changed -> static skip!
    const f1b = solidFrame(160, 120, 10, 10, 10);
    paintRect(f1b, 20, 20, 40, 40, 40, 40, 40);
    paintRect(f1b, 110, 5, 40, 40, 190, 190, 190);
    const s1b = await scanner.push(f1b, 1.5);
    expect(s1b.staticSkipped).toBe(true);
    expect(detectCalls).toBe(2);
    expect(embedCalls).toBe(1);

    // t=2: Card B enters, Card A unchanged -> Card A hits CropDiffCache (0 embed), Card B embeds (1 embed)!
    const s2 = await scanner.push(f2, 2);
    expect(s2.staticSkipped).toBe(false);
    expect(detectCalls).toBe(3);
    expect(embedCalls).toBe(2); // CropDiffCache saved re-embedding Card A!

    // Hover override on cached frame with full bank & topK=3 works with 0 detector calls!
    const hover = await pipeline.hoverCached({ x: 30, y: 80 }, { allowlist: undefined, topK: 3 });
    expect(detectCalls).toBe(3);
    expect(hover?.boxes[1]?.face?.topK).toHaveLength(3);

    // Suppress CARD-A for 30s -> disappears from suggestions immediately!
    scanner.suppress("CARD-A", 30, 2);
    expect(scanner.suggestions(5, 10)).toHaveLength(0);
    expect(scanner.suggestions(5, 33).map((a) => a.cardId)).toEqual(["CARD-A"]);

    // t=3: Card B gets 2nd sighting -> confirms!
    const s3 = await scanner.push(f3, 3);
    expect(s3.events.some((e) => e.kind === "appear" && e.appearance.cardId === "CARD-B")).toBe(true);

    // t=8: Card A absent for 6s (>= disappearAfterSec=4) -> emits disappear!
    const s4 = await scanner.push(f4, 8);
    expect(s4.events.some((e) => e.kind === "disappear" && e.appearance.cardId === "CARD-A")).toBe(true);

    // resetCard allows CARD-B to re-confirm cleanly on fresh frames.
    scanner.resetCard("CARD-B");
    expect(scanner.active()).toHaveLength(0);

    const all = scanner.finish();
    expect(all.map((a) => a.cardId)).toEqual(["CARD-A", "CARD-B"]);
    expect(all.every((a) => !a.active)).toBe(true);
  });

  it("scanVideo scans an iterable cleanly and closes intervals at EOF", async () => {
    const { bank, names } = makeBank();
    const candA: Candidate = { aabb: { x: 20, y: 20, width: 40, height: 40 }, rect: { cx: 40, cy: 40, w: 40, h: 40, angle: 0 }, score: 0.9, cls: 0 };
    const pipeline = new Pipeline({
      detector: { lastTimings: null, async propose() { return [candA]; } },
      embedder: { async embedBatch(_b, n) { const out = new Float32Array(n * 4); for (let i = 0; i < n; i++) out[i * 4] = 1; return out; } },
      bank,
      names,
      identityGroups: { version: 1, groups: [["CARD-A", "CARD-A-P"]], representative: new Map([["CARD-A-P", "CARD-A"]]) },
      accept: { tau: 0.62, delta: 0.05, rotationRetry: false },
      minCropPx: 20,
    });
    const f1 = solidFrame(100, 100, 50);
    const f2 = solidFrame(100, 100, 80);
    const appearances = await scanVideo(
      pipeline,
      [
        { frame: f1, tSec: 1.0 },
        { frame: f2, tSec: 2.0 },
      ],
      { confirmFrames: 2, tileMadThreshold: 0 },
    );
    expect(appearances).toHaveLength(1);
    expect(appearances[0]).toMatchObject({ cardId: "CARD-A", name: "Alpha", tFirstSec: 1.0, tLastSec: 2.0, sightings: 2, active: false });
  });

  it("clamps maxBoxesPerAppearance >= 3 so appendBoundedBox never drops the best-scoring box", async () => {
    const { bank, names } = makeBank();
    const candA: Candidate = { aabb: { x: 20, y: 20, width: 40, height: 40 }, rect: { cx: 40, cy: 40, w: 40, h: 40, angle: 0 }, score: 0.9, cls: 0 };
    // Scores across 5 frames: 0.70 (first), 0.99 (best at idx 1), 0.72, 0.74, 0.75 (newest).
    const vectors: Array<[number, number, number, number]> = [
      unitVec(0.7, 0, 0, 0.714),
      unitVec(0.995, 0, 0, 0.1),
      unitVec(0.72, 0, 0, 0.694),
      unitVec(0.74, 0, 0, 0.673),
      unitVec(0.75, 0, 0, 0.661),
    ];
    let call = 0;
    const pipeline = new Pipeline({
      detector: { lastTimings: null, async propose() { return [candA]; } },
      embedder: {
        async embedBatch(_b, n) {
          const v = vectors[Math.min(call++, vectors.length - 1)]!;
          const out = new Float32Array(n * 4);
          for (let i = 0; i < n; i++) out.set(v, i * 4);
          return out;
        },
      },
      bank,
      names,
      identityGroups: { version: 1, groups: [["CARD-A", "CARD-A-P"]], representative: new Map([["CARD-A-P", "CARD-A"]]) },
      accept: { tau: 0.62, delta: 0.05, rotationRetry: false },
      minCropPx: 20,
    });

    for (const requestedMax of [1, 2]) {
      call = 0;
      const scanner = new CardAppearanceScanner(pipeline, {
        confirmFrames: 1,
        maxBoxesPerAppearance: requestedMax,
        tileMadThreshold: 0,
        reuseCropDiff: false,
      });
      const frame = solidFrame(100, 100, 50);
      for (let i = 0; i < 5; i++) await scanner.push(frame, i);
      const app = scanner.finish()[0]!;
      expect(app.boxes).toHaveLength(3);
      expect(app.boxes[0]!.tSec).toBe(0); // first preserved
      expect(app.boxes.some((b) => b.tSec === 1 && b.score > 0.99)).toBe(true); // best preserved!
      expect(app.boxes.at(-1)!.tSec).toBe(4); // newest preserved
    }
  });

  it("verifies missed active cards on static frames so tLastSec never stretches infinitely past disappearAfterSec", async () => {
    const { bank, names } = makeBank();
    const candA: Candidate = { aabb: { x: 20, y: 20, width: 40, height: 40 }, rect: { cx: 40, cy: 40, w: 40, h: 40, angle: 0 }, score: 0.9, cls: 0 };
    // t=0: A seen; t=1: A seen (confirmed on static scene!); t=2: A removed (non-static empty frame, missed);
    // t=3..6: identical empty static frames -> MUST NOT static-skip-stretch tLastSec; MUST disappear at t=5 (5 - 1 >= 4) with tLastSec === 1!
    const schedule: Candidate[][] = [[candA], [candA], [], [], [], [], []];
    let detIdx = 0;
    const pipeline = new Pipeline({
      detector: { lastTimings: null, async propose() { return schedule[Math.min(detIdx++, schedule.length - 1)]!; } },
      embedder: {
        async embedBatch(_b, n) {
          const out = new Float32Array(n * 4);
          for (let i = 0; i < n; i++) out[i * 4] = 1;
          return out;
        },
      },
      bank,
      names,
      identityGroups: { version: 1, groups: [["CARD-A", "CARD-A-P"]], representative: new Map([["CARD-A-P", "CARD-A"]]) },
      accept: { tau: 0.62, delta: 0.05, rotationRetry: false },
      minCropPx: 20,
    });

    const boardWithCard = solidFrame(100, 100, 20);
    paintRect(boardWithCard, 20, 20, 40, 40, 200, 200, 200);
    const emptyBoard = solidFrame(100, 100, 20);

    const scanner = new CardAppearanceScanner(pipeline, {
      confirmFrames: 2,
      confirmWindowSec: 3.0,
      disappearAfterSec: 4.0,
      tileMadThreshold: 3.0,
      discontinuityForwardSec: 10.0,
    });

    expect((await scanner.push(boardWithCard, 0)).active).toHaveLength(0); // pending 1/2
    // Static frame at t=1 forces verification for pending sighting -> confirms!
    const c1 = await scanner.push(boardWithCard, 1);
    expect(c1.staticSkipped).toBe(false);
    expect(c1.events.map((e) => e.kind)).toEqual(["appear"]);

    // t=2: card leaves table (non-static), missed on this frame; still within disappearAfterSec (2 - 1 < 4)
    const c2 = await scanner.push(emptyBoard, 2);
    expect(c2.staticSkipped).toBe(false);
    expect(c2.active).toHaveLength(1);
    expect(c2.active[0]!.tLastSec).toBe(1);

    // t=3 & t=4: static empty board -> must verify (not static-skip!) and must NOT advance tLastSec past 1!
    const c3 = await scanner.push(emptyBoard, 3);
    expect(c3.staticSkipped).toBe(false);
    expect(c3.active[0]!.tLastSec).toBe(1);

    // t=5: 5 - 1 >= 4.0 -> emits disappear with true tLastSec === 1!
    const c5 = await scanner.push(emptyBoard, 5);
    expect(c5.staticSkipped).toBe(false);
    expect(c5.active).toHaveLength(0);
    expect(c5.events).toHaveLength(1);
    expect(c5.events[0]!.kind).toBe("disappear");
    expect(c5.events[0]!.appearance.tLastSec).toBe(1);

    // t=6: now activeMap and pendingMap are both empty -> static skip resumes!
    const c6 = await scanner.push(emptyBoard, 6);
    expect(c6.staticSkipped).toBe(true);
  });
});
