// SPDX-License-Identifier: Apache-2.0
// Tests for Step 3A Admin/Debug Inspector: opt-in `rawSimilarity`/`boostDelta` on boosted TopK,
// opt-in `includeDroppedBoxes` (`too_small`, `excluded_rect`), pure `inspector-core` rejection
// classification, exact ONNX input crop reconstruction, and JSON schema stability.

import { describe, expect, it } from "vitest";

import {
  buildFrameInspection,
  clampStageTransform,
  classifyBoxReason,
  containedMediaRect,
  frameInspectionToJson,
  labelForBox,
  parseAllowlistText,
  parseExcludeRectsText,
  pickBoxAtPoint,
  reconstructModelInputRgba,
  zoomAroundPoint,
} from "../demo/inspector-core.js";
import type { EmbeddingBank } from "../src/bank.js";
import type { Candidate } from "../src/boxes.js";
import type { Frame, FrameDetector } from "../src/detector/detector.js";
import type { BatchEmbedder } from "../src/embedder.js";
import { IdentityMap } from "../src/identity.js";
import { type BoxResult, type FrameAnalysis, Pipeline } from "../src/pipeline.js";
import { PREPROCESSING } from "../src/preprocess.js";
import { EmbeddingRecognizer, NO_OTHER_IDENTITY } from "../src/recognizer.js";

function unitVec(a: number, b: number, c: number, d: number): [number, number, number, number] {
  const n = Math.hypot(a, b, c, d);
  return [a / n, b / n, c / n, d / n];
}

function makeFixture(): { bank: EmbeddingBank; identity: IdentityMap; names: Map<string, string> } {
  const bank: EmbeddingBank = {
    version: 1,
    model: "test-model",
    dim: 4,
    tau: 0.62,
    preprocessing: "full128",
    ids: ["CARD-A", "CARD-B", "CARD-C"],
    matrix: new Float32Array([...unitVec(1, 0, 0, 0), ...unitVec(0, 1, 0, 0), ...unitVec(0, 0, 1, 0)]),
  };
  const names = new Map([
    ["CARD-A", "Alpha"],
    ["CARD-B", "Beta"],
    ["CARD-C", "Gamma"],
  ]);
  const identity = new IdentityMap(null, (id) => names.has(id), "best-printing");
  return { bank, identity, names };
}

function solidFrame(width: number, height: number, r: number, g = r, b = r): Frame {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = r;
    data[i * 4 + 1] = g;
    data[i * 4 + 2] = b;
    data[i * 4 + 3] = 255;
  }
  return { data, width, height };
}

describe("TopKCandidate boost decomposition", () => {
  it("populates rawSimilarity and boostDelta ONLY on boosted candidates in boost mode", () => {
    const { bank, identity, names } = makeFixture();
    const rec = new EmbeddingRecognizer(bank, { tau: 0.62, delta: 0.05, rotationRetry: false }, identity);
    const q = new Float32Array(unitVec(0.2, 0.69, 0.72, 0));

    // No allowlist: rawSimilarity & boostDelta omitted.
    const plain = rec.topK(q, 0, 3, undefined, names);
    expect(plain[0]!.cardId).toBe("CARD-C");
    for (const c of plain) {
      expect(c.rawSimilarity).toBeUndefined();
      expect(c.boostDelta).toBeUndefined();
    }

    // Filter mode: rawSimilarity & boostDelta omitted.
    const filtered = rec.topK(q, 0, 3, { allowlist: ["CARD-B", "CARD-C"], allowlistMode: "filter" }, names);
    for (const c of filtered) {
      expect(c.rawSimilarity).toBeUndefined();
      expect(c.boostDelta).toBeUndefined();
    }

    // Boost mode (+0.08 on CARD-B): CARD-B rises to #1 and exposes exact rawSimilarity & boostDelta;
    // unboosted CARD-C and CARD-A omit both fields.
    const boosted = rec.topK(q, 0, 3, { allowlist: ["CARD-B"], allowlistMode: "boost", allowlistBoost: 0.08 }, names);
    expect(boosted[0]!.cardId).toBe("CARD-B");
    expect(boosted[0]!.boostDelta).toBeCloseTo(0.08, 6);
    expect(boosted[0]!.rawSimilarity).toBeCloseTo(boosted[0]!.similarity - 0.08, 6);
    expect(boosted[1]!.cardId).toBe("CARD-C");
    expect(boosted[1]!.rawSimilarity).toBeUndefined();
    expect(boosted[1]!.boostDelta).toBeUndefined();
  });
});

describe("Pipeline opt-in includeDroppedBoxes", () => {
  it("omits droppedBoxes by default and populates too_small + excluded_rect when opted in", async () => {
    const { bank, names } = makeFixture();
    const mk = (x: number, y: number, w: number, h: number, score = 0.9): Candidate => ({
      aabb: { x, y, width: w, height: h },
      rect: { cx: x + w / 2, cy: y + h / 2, w, h, angle: 0 },
      score,
      cls: 0,
    });
    const proposed: Candidate[] = [
      mk(10, 10, 40, 50, 0.95), // valid active face
      mk(120, 5, 36, 44, 0.91), // inside excludeRect
      mk(70, 80, 10, 12, 0.72), // too small (< minCropPx=20)
    ];
    const detector: FrameDetector = {
      lastTimings: null,
      async propose() {
        return proposed;
      },
    };
    const embedder: BatchEmbedder = {
      async embedBatch(_batch, count) {
        const out = new Float32Array(count * 4);
        for (let i = 0; i < count; i++) out.set(unitVec(1, 0, 0, 0), i * 4);
        return out;
      },
    };
    const pipeline = new Pipeline({
      detector,
      embedder,
      bank,
      names,
      accept: { tau: 0.62, delta: 0.05, rotationRetry: false },
      minCropPx: 20,
    });
    const frame = solidFrame(160, 120, 60);
    const excludeRects = [{ x: 0.7, y: 0.0, width: 0.3, height: 0.5 }];

    // Default: droppedBoxes is omitted completely.
    const plain = await pipeline.analyze(frame, 0, { excludeRects, topK: 3 });
    expect(plain.boxes).toHaveLength(1);
    expect(plain.droppedBoxes).toBeUndefined();

    // Opt-in: droppedBoxes reports both dropped boxes with exact reasons while boxes stays length 1.
    const inspected = await pipeline.analyze(frame, 0.5, {
      excludeRects,
      topK: 3,
      includeDroppedBoxes: true,
      allowlist: ["CARD-A"],
      allowlistMode: "boost",
      allowlistBoost: 0.06,
    });
    expect(inspected.boxes).toHaveLength(1);
    expect(inspected.boxes[0]!.face?.topK?.[0]?.boostDelta).toBeCloseTo(0.06, 6);
    expect(inspected.droppedBoxes).toHaveLength(2);
    expect(inspected.droppedBoxes!.map((d) => d.reason)).toEqual(["excluded_rect", "too_small"]);

    // Verify unified FrameInspection & JSON output.
    const view = buildFrameInspection(inspected, { tau: 0.62, delta: 0.05 });
    expect(view.summary).toEqual({
      totalRaw: 3,
      active: 1,
      named: 1,
      rejected: 0,
      backs: 0,
      hands: 0,
      dropped: 2,
      droppedExcluded: 1,
      droppedSmall: 1,
    });
    const json = frameInspectionToJson(view);
    expect(json.schemaVersion).toBe(1);
    expect((json.boxes as unknown[]).length).toBe(1);
    expect((json.droppedBoxes as unknown[]).length).toBe(2);
  });
});

describe("inspector-core classification, crop reconstruction, hit-testing, and parsers", () => {
  const accept = { tau: 0.62, delta: 0.05 };

  const mkBox = (face: BoxResult["face"], cls = 0, className = "face"): BoxResult => ({
    box: [10, 10, 50, 70],
    score: 0.9,
    cls,
    className,
    face,
  });

  it("classifies every explicit rejection reason accurately", () => {
    const baseFace = {
      topId: "CARD-A",
      topName: "Alpha",
      similarity: 0.85,
      margin: 0.2,
      look: 0 as const,
      retried: false,
      tauPassed: true,
      accepted: true,
      cardId: "CARD-A",
      name: "Alpha",
      kept: true,
    };
    expect(classifyBoxReason(mkBox(baseFace), accept).reason).toBe("accepted");
    expect(classifyBoxReason(mkBox({ ...baseFace, similarity: 0.5, tauPassed: false, accepted: false, cardId: null, name: null }), accept).reason).toBe("below_tau");
    expect(classifyBoxReason(mkBox({ ...baseFace, margin: 0.02, accepted: false, cardId: null, name: null }), accept).reason).toBe("below_delta");
    expect(classifyBoxReason(mkBox({ ...baseFace, similarity: 0.4, margin: 0.01, tauPassed: false, accepted: false, cardId: null, name: null }), accept).reason).toBe("below_tau_and_delta");
    expect(classifyBoxReason(mkBox({ ...baseFace, topId: "", similarity: NO_OTHER_IDENTITY, margin: 0, tauPassed: false, accepted: false, cardId: null, name: null }), accept).reason).toBe("allowlist_filtered");
    expect(classifyBoxReason(mkBox({ ...baseFace, unverified: true, accepted: false, cardId: null, name: null }), accept).reason).toBe("unverified");
    expect(classifyBoxReason(mkBox({ ...baseFace, kept: false }), accept).reason).toBe("nms_suppressed");
    expect(classifyBoxReason(mkBox({ ...baseFace, cardId: null, name: null }), accept).reason).toBe("not_in_catalog");
    expect(classifyBoxReason(mkBox(null, 1, "back"), accept).reason).toBe("card_back");
    expect(classifyBoxReason(mkBox(null, 2, "hand"), accept).reason).toBe("non_face");
    expect(classifyBoxReason(mkBox(baseFace), accept, { boardTrack: { state: "MOVING", movingDebounced: true } }).reason).toBe("moving_debounce");
    expect(classifyBoxReason(mkBox(baseFace), accept, { requireTrackConfirm: true, trackConfirmed: false }).reason).toBe("not_confirmed");
  });

  it("surfaces BoardTrackHint states (VISIBLE / MOVING / OCCLUDED_BY) and spatial stage evidence", () => {
    const analysis: FrameAnalysis = {
      frame: { width: 640, height: 360 },
      boxes: [
        mkBox({
          topId: "CARD-A",
          topName: "Alpha",
          similarity: 0.72,
          margin: 0.11,
          look: 1,
          retried: true,
          tauPassed: true,
          accepted: true,
          cardId: "CARD-A",
          name: "Alpha",
          kept: true,
          geometric: {
            before: { topId: "CARD-A", similarity: 0.61, margin: 0.03, accepted: false },
            candidates: [{ cardId: "CARD-A", cosine: 0.61, foundBy: "embedding", votes: 0, matches: 32, inliers: 24, evidence: 0.08, fused: 0.72 }],
          },
        }),
      ],
      hover: { selection: "accepted-nms", cards: [] },
      tracks: { shown: false, cards: [] },
      discontinuity: false,
      retried: 1,
      embeddings: 4,
      timings: { detectorMs: 8, recognizeMs: 12, spatialMs: 1.2, analyzeMs: 20 },
    };
    const boardTracks = new Map([[0, { state: "OCCLUDED_BY" as const, trackId: "T4", occludedBy: "T9" }]]);
    const view = buildFrameInspection(analysis, accept, { boardTracks });
    expect(view.boxes[0]!.stage?.kind).toBe("spatial");
    expect(view.boxes[0]!.trackState).toBe("OCCLUDED_BY");
    expect(view.boxes[0]!.occludedBy).toBe("T9");
    expect(view.boxes[0]!.trackLabel).toContain("T9");
  });

  it("counts cls_hand detections separately from card backs and labels hand-occluded tracks", () => {
    const analysis: FrameAnalysis = {
      frame: { width: 640, height: 360 },
      boxes: [
        mkBox(null, 1, "back"),
        mkBox(null, 2, "hand"),
        mkBox({
          topId: "CARD-A",
          topName: "Alpha",
          similarity: 0.88,
          margin: 0.25,
          look: 0,
          retried: false,
          tauPassed: true,
          accepted: true,
          cardId: "CARD-A",
          name: "Alpha",
          kept: true,
        }),
      ],
      hover: { selection: "accepted-nms", cards: [] },
      tracks: { shown: false, cards: [] },
      discontinuity: false,
      retried: 0,
      embeddings: 1,
      timings: { detectorMs: 5, recognizeMs: 4, analyzeMs: 9 },
    };
    const boardTracks = new Map([[2, { state: "OCCLUDED_BY" as const, trackId: "T1", occludedBy: "HAND" }]]);
    const view = buildFrameInspection(analysis, accept, { boardTracks });
    expect(view.summary).toMatchObject({ totalRaw: 3, active: 3, named: 1, rejected: 0, backs: 1, hands: 1 });
    expect(view.boxes[1]!.reason).toBe("non_face");
    expect(view.boxes[1]!.className).toBe("hand");
    expect(view.boxes[2]!.trackLabel).toBe("OCCLUDED_BY (HAND)");
  });

  it("reconstructs exact truncated crop and rotated ONNX model input pixels", () => {
    // 64x64 dark frame with a bright red top-left quadrant inside the box [16, 16, 32, 32].
    const frame = solidFrame(64, 64, 10, 10, 10);
    for (let y = 16; y < 32; y++) {
      for (let x = 16; x < 32; x++) {
        const p = (y * 64 + x) * 4;
        frame.data[p] = 250;
        frame.data[p + 1] = 20;
        frame.data[p + 2] = 20;
      }
    }
    const upright = reconstructModelInputRgba(frame, [16.4, 16.4, 32, 32], 0, PREPROCESSING.full128);
    expect(upright.raw.width).toBe(32);
    expect(upright.raw.height).toBe(32);
    expect(upright.modelInput.width).toBe(128);
    expect(upright.modelInput.height).toBe(128);
    // Top-left pixel (0, 0) in upright model input is bright red; bottom-left (0, 127) is dark.
    expect(upright.modelInput.rgba[0]).toBeGreaterThan(230);
    expect(upright.modelInput.rgba[(127 * 128) * 4]).toBeLessThan(30);

    // 90° counter-clockwise (orientation = 1) moves top-left quadrant to bottom-left!
    const ccw90 = reconstructModelInputRgba(frame, [16.4, 16.4, 32, 32], 1, PREPROCESSING.full128);
    expect(ccw90.modelInput.rgba[0]).toBeLessThan(30);
    expect(ccw90.modelInput.rgba[(127 * 128) * 4]).toBeGreaterThan(230);

    // dinov2_224 uses [0, 1] scale (pure dark stays ~10, not washed out to 128).
    const dino = reconstructModelInputRgba(frame, [16.4, 16.4, 32, 32], 0, PREPROCESSING.dinov2_224);
    expect(dino.modelInput.width).toBe(224);
    expect(dino.modelInput.height).toBe(224);
    expect(dino.modelInput.rgba[0]).toBeGreaterThan(230);
    expect(dino.modelInput.rgba[(223 * 224) * 4]).toBeLessThan(20);
  });

  it("prefers active boxes and smallest enclosing box in pickBoxAtPoint", () => {
    const analysis: FrameAnalysis = {
      frame: { width: 200, height: 200 },
      boxes: [
        { box: [0, 0, 100, 100], score: 0.9, cls: 0, className: "face", face: null },
        { box: [20, 20, 40, 40], score: 0.8, cls: 0, className: "face", face: null },
      ],
      droppedBoxes: [{ box: [25, 25, 10, 10], score: 0.7, cls: 0, className: "face", reason: "too_small" }],
      hover: { selection: "accepted-nms", cards: [] },
      tracks: { shown: false, cards: [] },
      discontinuity: false,
      retried: 0,
      embeddings: 0,
      timings: { detectorMs: 1, recognizeMs: 0, analyzeMs: 1 },
    };
    const view = buildFrameInspection(analysis, accept);
    // Point inside all three picks the smaller active box (index 1), not the dropped box (index 2).
    expect(pickBoxAtPoint(view.boxes, 30, 30)).toBe(1);
    expect(pickBoxAtPoint(view.boxes, 190, 190)).toBeNull();
  });

  it("parses allowlists and excludeRects cleanly and reports malformed lines", () => {
    expect(parseAllowlistText('["OGN-001", "OGN-002"]')).toEqual({ ids: ["OGN-001", "OGN-002"], error: null });
    expect(parseAllowlistText("OGN-001 # deck\nOGN-002, OGN-003\n")).toEqual({
      ids: ["OGN-001", "OGN-002", "OGN-003"],
      error: null,
    });
    expect(parseAllowlistText("[123]").error).toContain("array of card ID strings");

    expect(parseExcludeRectsText("0.0,0.0,0.25,0.3 # facecam\n")).toEqual({
      rects: [{ x: 0, y: 0, width: 0.25, height: 0.3 }],
      error: null,
    });
    expect(parseExcludeRectsText("0.0,0.0,0.25").error).toContain("expected x,y,w,h");
    expect(parseExcludeRectsText("0.0,0.0,-0.1,0.2").error).toContain("positive width and height");
  });

  it("clamps stage zoom/pan bounds, anchors pointer zoom, and formats box labels by density", () => {
    expect(clampStageTransform({ zoom: 0.5, panX: 50, panY: -20 }, 1000, 600)).toEqual({ zoom: 1, panX: 0, panY: 0 });
    expect(clampStageTransform({ zoom: 10, panX: 9999, panY: -9999 }, 1000, 600)).toEqual({ zoom: 4, panX: 1500, panY: -900 });

    const z2 = zoomAroundPoint({ zoom: 1, panX: 0, panY: 0 }, 2, 750, 150, 1000, 600);
    expect(z2.zoom).toBe(2);
    expect(z2.panX).toBeCloseTo(-250, 3);
    expect(z2.panY).toBeCloseTo(150, 3);

    const analysis: FrameAnalysis = {
      frame: { width: 200, height: 200 },
      boxes: [
        {
          box: [10, 10, 80, 110],
          score: 0.94,
          cls: 0,
          className: "face",
          face: {
            topId: "OGS-021",
            topName: "Lux, Lady of Luminosity",
            similarity: 0.934,
            margin: 0.415,
            tauPassed: true,
            accepted: true,
            cardId: "OGS-021",
            name: "Lux, Lady of Luminosity",
            kept: true,
            look: 1,
            retried: true,
          },
        },
      ],
      hover: { selection: "accepted-nms", cards: [] },
      tracks: { shown: false, cards: [] },
      discontinuity: false,
      retried: 1,
      embeddings: 2,
      timings: { detectorMs: 10, recognizeMs: 20, analyzeMs: 30 },
    };
    const [box] = buildFrameInspection(analysis, accept).boxes;
    expect(labelForBox(box!, "compact", { isSelected: false, isHovered: false })).toBe("#1");
    expect(labelForBox(box!, "compact", { isSelected: false, isHovered: true })).toBe("#1 Lux, Lady of Luminosity · 0.93");
    expect(labelForBox(box!, "all", { isSelected: false, isHovered: false })).toBe("#1 Lux, Lady of Luminosity");
    expect(labelForBox(box!, "focus", { isSelected: false, isHovered: false })).toBeNull();
    expect(labelForBox(box!, "focus", { isSelected: true, isHovered: false })).toBe("#1 Lux, Lady of Luminosity · 0.93");
    expect(labelForBox(box!, "off", { isSelected: true, isHovered: true })).toBeNull();

    // Pillarboxed 16:9 media inside wider 1800x720 container centers at 1280x720 with x=260 offset.
    expect(containedMediaRect(1800, 720, 1920, 1080)).toEqual({ x: 260, y: 0, width: 1280, height: 720 });
    // Letterboxed 16:9 media inside taller 960x720 container centers at 960x540 with y=90 offset.
    expect(containedMediaRect(960, 720, 1920, 1080)).toEqual({ x: 0, y: 90, width: 960, height: 540 });
    // Exact aspect match fills the container with zero offset.
    expect(containedMediaRect(1280, 720, 1920, 1080)).toEqual({ x: 0, y: 0, width: 1280, height: 720 });
  });
});
