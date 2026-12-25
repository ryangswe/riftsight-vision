// SPDX-License-Identifier: Apache-2.0
// Tests for Step 3B.4 4-corner quad geometry, Polygon NMS, homography warp, decode,
// release validation, pipeline wiring, and Inspector quad rendering/hit-testing.

import { describe, expect, it } from "vitest";
import type { Quad } from "../src/boxes.js";
import { clipToFrame, decodeQuadDetections, validQuadDetections } from "../src/detector/decode.js";
import type { Frame, FrameDetector } from "../src/detector/detector.js";
import {
  canonicalizeQuad,
  isConvexQuad,
  pointInQuad,
  QUAD_BOX_COLUMNS,
  quadAabb,
  quadCoverFrac,
  quadIou,
  quadNms,
  quadRect,
  quadTiltDeg,
  solveHomography,
  warpQuadRgba,
} from "../src/detector/quad.js";
import type { BatchEmbedder } from "../src/embedder.js";
import type { EmbeddingBank } from "../src/bank.js";
import { computeCardQuad } from "../src/hover-geometry.js";
import { BoardGraph, observationsFromAnalysis } from "../src/board-graph.js";
import { FRAME_EVIDENCE_SCHEMA_VERSION, toFrameEvidence } from "../src/frame-evidence.js";
import { IdentityMap } from "../src/identity.js";
import { Pipeline } from "../src/pipeline.js";
import { PREPROCESSING } from "../src/preprocess.js";
import { recognizeFrame } from "../src/recognition.js";
import { EmbeddingRecognizer } from "../src/recognizer.js";
import { anchorCount, parseRelease } from "../src/release.js";
import {
  buildFrameInspection,
  inspectedBoxToJson,
  pickBoxAtPoint,
  reconstructModelInputRgba,
} from "../demo/inspector-core.js";

function rotatedCardQuad(cx: number, cy: number, w: number, h: number, deg: number): Quad {
  const rad = (deg * Math.PI) / 180;
  const ca = Math.cos(rad);
  const sa = Math.sin(rad);
  const hw = w * 0.5;
  const hh = h * 0.5;
  const local: ReadonlyArray<readonly [number, number]> = [
    [-hw, -hh],
    [hw, -hh],
    [hw, hh],
    [-hw, hh],
  ];
  return local.map(([x, y]) => [cx + x * ca - y * sa, cy + x * sa + y * ca] as const) as unknown as Quad;
}

describe("quad geometry & polygon NMS", () => {
  it("canonicalizes CCW long-edge-first quads into CW short-edge-first", () => {
    const ccw: Quad = [
      [0, 0],
      [0, 88],
      [63, 88],
      [63, 0],
    ];
    const q = canonicalizeQuad(ccw, true);
    const e01 = Math.hypot(q[1][0] - q[0][0], q[1][1] - q[0][1]);
    const e12 = Math.hypot(q[2][0] - q[1][0], q[2][1] - q[1][1]);
    expect(e01).toBeCloseTo(63, 5);
    expect(e12).toBeCloseTo(88, 5);
  });

  it("tracks continuous tilt angle across (-45, 45] and orients tapped/landscape hitboxes properly", () => {
    for (const deg of [-32, -14.5, 0, 12, 27.5, 42]) {
      const q = rotatedCardQuad(200, 200, 63, 88, deg);
      expect(quadTiltDeg(q)).toBeCloseTo(deg, 3);
      const r = quadRect(q);
      expect(r.angle).toBeCloseTo(deg, 3);
      expect(r.w).toBeCloseTo(63, 3);
      expect(r.h).toBeCloseTo(88, 3);
    }

    // 90° (tapped horizontal), 105° (tapped + tilted), and -45° (folded to +45°):
    // computeCardQuad corners must match the rotated card's actual corners (within 0.5px)!
    for (const deg of [90, 105, -45]) {
      const q = rotatedCardQuad(200, 200, 63, 88, deg);
      const r = quadRect(q);
      expect(r.w).toBeCloseTo(88, 3);
      expect(r.h).toBeCloseTo(63, 3);
      const stage = { width: 400, height: 400 };
      const cardQuad = computeCardQuad(
        {
          bounds: { x: (r.cx - r.w / 2) / stage.width, y: (r.cy - r.h / 2) / stage.height, width: r.w / stage.width, height: r.h / stage.height },
          localWidth: r.w / stage.width,
          localHeight: r.h / stage.height,
          rotation: r.angle,
        },
        stage,
      );
      const got: Quad = [
        [cardQuad.points[0].x, cardQuad.points[0].y],
        [cardQuad.points[1].x, cardQuad.points[1].y],
        [cardQuad.points[2].x, cardQuad.points[2].y],
        [cardQuad.points[3].x, cardQuad.points[3].y],
      ];
      expect(quadIou(q, got)).toBeGreaterThan(0.99);
    }
  });

  it("computes exact quad IoU and keeps hands separate from cards in Polygon NMS", () => {
    const qa: Quad = [[100, 100], [163, 100], [163, 188], [100, 188]];
    const qb: Quad = [[104, 102], [167, 102], [167, 190], [104, 190]];
    const qc: Quad = [[160, 100], [223, 100], [223, 188], [160, 188]];
    const qh: Quad = [[95, 95], [170, 95], [170, 195], [95, 195]];
    expect(quadIou(qa, qa)).toBeCloseTo(1, 6);
    expect(quadIou(qa, qb)).toBeGreaterThan(0.8);
    expect(quadIou(qa, qc)).toBeLessThan(0.05);

    const keep = quadNms([qh, qa, qb, qc], [0.95, 0.9, 0.85, 0.8], [2, 0, 1, 0], 0.45, 80, 2);
    expect(keep).toEqual([0, 1, 3]);
  });

  it("warps a 25°-rotated 4-quadrant card cleanly to upright RGBA and survives degenerate quads", () => {
    const fw = 300;
    const fh = 300;
    const data = new Uint8ClampedArray(fw * fh * 4);
    const cardQ = rotatedCardQuad(150, 150, 80, 120, 25);
    const unitSq: Quad = [[0, 0], [1, 0], [1, 1], [0, 1]];
    const H = solveHomography(cardQ, unitSq)!;
    expect(H).not.toBeNull();
    for (let y = 0; y < fh; y++) {
      for (let x = 0; x < fw; x++) {
        const denom = H[6]! * x + H[7]! * y + H[8]!;
        const u = (H[0]! * x + H[1]! * y + H[2]!) / denom;
        const v = (H[3]! * x + H[4]! * y + H[5]!) / denom;
        const idx = (y * fw + x) * 4;
        if (u >= 0 && u <= 1 && v >= 0 && v <= 1) {
          if (u < 0.5 && v < 0.5) { data[idx] = 240; data[idx + 1] = 20; data[idx + 2] = 20; }
          else if (u >= 0.5 && v < 0.5) { data[idx] = 20; data[idx + 1] = 240; data[idx + 2] = 20; }
          else if (u >= 0.5 && v >= 0.5) { data[idx] = 20; data[idx + 1] = 20; data[idx + 2] = 240; }
          else { data[idx] = 240; data[idx + 1] = 240; data[idx + 2] = 20; }
        }
        data[idx + 3] = 255;
      }
    }
    const frame: Frame = { data, width: fw, height: fh };
    const warped = warpQuadRgba(frame, cardQ, 64, true);
    const px = (x: number, y: number) => {
      const i = (y * 64 + x) * 4;
      return [warped.rgba[i]!, warped.rgba[i + 1]!, warped.rgba[i + 2]!];
    };
    expect(px(16, 16)[0]).toBeGreaterThan(200);
    expect(px(48, 16)[1]).toBeGreaterThan(200);
    expect(px(48, 48)[2]).toBeGreaterThan(200);
    expect(px(16, 48)[0]).toBeGreaterThan(200);
    expect(px(16, 48)[1]).toBeGreaterThan(200);

    const degen: Quad = [[50, 50], [50, 50], [50, 50], [50, 50]];
    expect(warpQuadRgba(frame, degen, 32).rgba.length).toBe(32 * 32 * 4);
  });
});

describe("quad decode, release schema, pipeline, and inspector", () => {
  it("decodes 16-column quad rows and preserves quad/rect across clipToFrame", () => {
    const rows = new Float32Array([
      100, 120, 60, 80, 70, 80, 130, 80, 130, 160, 70, 160, 0.95, 0.92, 0.02, 0.01,
      100, 120, 80, 80, 60, 80, 140, 80, 140, 160, 60, 160, 0.9, 0.01, 0.01, 0.91,
    ]);
    const dets = decodeQuadDetections(rows, QUAD_BOX_COLUMNS + 3, 0.5, { threshold: 0.3, nmsIou: 0.45, maxProposals: 80 }, 2);
    expect(dets).toHaveLength(2);
    expect(dets[0]!.cls).toBe(0);
    expect(dets[1]!.cls).toBe(2);
    expect(dets[0]!.quad).toBeDefined();
    expect(validQuadDetections(rows, QUAD_BOX_COLUMNS + 3, 0.5, 640, 480, { threshold: 0.3, nmsIou: 0.45, maxProposals: 80 }, 24, 2)).toHaveLength(2);

    const edge = clipToFrame(dets[0]!, { width: 200, height: 480 });
    expect(edge.quad).toEqual(dets[0]!.quad);
    expect(edge.rect).toEqual(dets[0]!.rect);
  });

  it("parses 16-column quad release and rejects nms.polygon on AABB release", () => {
    const sha = "a".repeat(64);
    const makeDoc = (quad: boolean, polygon?: boolean) => ({
      schemaVersion: 1,
      kind: "vision-release",
      id: "0123456789abcdef",
      game: "riftbound",
      locale: "en",
      detector: {
        arm: "yolox",
        version: quad ? "yolox-s-quad" : "yolox-nano",
        path: "det.onnx",
        sha256: sha,
        bytes: 1000,
        weights: "int8w",
        input: { width: quad ? 960 : 640, height: quad ? 544 : 384 },
        decode: {
          inputName: "images",
          outputName: "output",
          layout: "NCHW",
          channels: "BGR",
          scale: "0-255",
          letterbox: {
            width: quad ? 960 : 640,
            height: quad ? 544 : 384,
            pad: 114,
            anchor: "top-left",
            resize: "pillow-bilinear",
            ratio: "min(height / frameHeight, width / frameWidth)",
            size: "round(frame * ratio)",
          },
          classes: quad ? ["face", "back", "hand"] : ["face", "back"],
          output: {
            anchors: anchorCount(quad ? 960 : 640, quad ? 544 : 384),
            columns: quad
              ? ["cx", "cy", "w", "h", "x0", "y0", "x1", "y1", "x2", "y2", "x3", "y3", "obj", "cls_face", "cls_back", "cls_hand"]
              : ["cx", "cy", "w", "h", "obj", "cls_face", "cls_back"],
          },
          score: "obj * max(cls)",
          class: "argmax(cls)",
          threshold: 0.3,
          nms: { iou: 0.45, classAgnostic: true, greedy: true, ...(polygon !== undefined ? { polygon } : {}) },
          maxProposals: 80,
        },
        faceClass: 0,
        minCropPx: 24,
      },
      recognizer: {
        version: "dinov2-s",
        path: "rec.onnx",
        sha256: sha,
        bytes: 1000,
        weights: "int8w",
        dim: 384,
        inputName: "input",
        outputName: "output",
        preprocessing: { ...PREPROCESSING.dinov2_224 },
      },
      bank: { version: 1, path: "bank.bin", sha256: sha, bytes: 1000, cardCount: 1, entryCount: 1, views: 1, aggregation: "mean" },
      identity: { level: "name", groups: { version: 1, path: "groups.json", sha256: sha, bytes: 100 }, display: "best-printing" },
      catalog: { path: "catalog.json", sha256: sha, bytes: 100, cardCount: 1 },
      accept: { tau: 0.56, delta: 0.05, rotationRetry: true },
      hover: { selection: "accepted-nms", maxAgeMs: 2000 },
      runtime: { ortWeb: "1.29.0", executionProviders: ["webgpu", "wasm"], wasmThreads: 1, analysisWidth: { min: 720, max: 1920 } },
    });

    const parsedQuad = parseRelease(makeDoc(true, true));
    expect("release" in parsedQuad).toBe(true);
    if ("release" in parsedQuad) {
      expect(parsedQuad.release.detector.settings.quadOutput).toBe(true);
      expect(parsedQuad.release.detector.settings.handClass).toBe(2);
    }

    const badQuadFalse = parseRelease(makeDoc(true, false));
    expect("error" in badQuadFalse).toBe(true);

    const badAabb = parseRelease(makeDoc(false, true));
    expect("error" in badAabb).toBe(true);

    // Optional calibration block & decode.handThreshold
    const quadCalDoc = {
      ...makeDoc(true, true),
      calibration: { tau: 0.62, delta: 0.05, minRawScore: 0.5, handThreshold: 0.55 },
    };
    const parsedCal = parseRelease(quadCalDoc);
    expect("release" in parsedCal).toBe(true);
    if ("release" in parsedCal) {
      expect(parsedCal.release.calibration).toEqual({ tau: 0.62, delta: 0.05, minRawScore: 0.5, handThreshold: 0.55 });
      expect(parsedCal.release.detector.settings.decode.handThreshold).toBe(0.55);
    }
    const badCalKey = parseRelease({ ...makeDoc(true, true), calibration: { bogus: 1 } });
    expect("error" in badCalKey).toBe(true);
    const badAabbHandThr = makeDoc(false);
    (badAabbHandThr.detector.decode as Record<string, unknown>).handThreshold = 0.55;
    expect("error" in parseRelease(badAabbHandThr)).toBe(true);
    const badAabbCalHandThr = { ...makeDoc(false), calibration: { handThreshold: 0.55 } };
    expect("error" in parseRelease(badAabbCalHandThr)).toBe(true);
  });

  it("threads quad through Pipeline, recognizeFrame, and Inspector hit-test/reconstruction", async () => {
    const q1 = rotatedCardQuad(120, 120, 63, 88, 22);
    const frame: Frame = { data: new Uint8ClampedArray(320 * 240 * 4).fill(180), width: 320, height: 240 };
    const detector: FrameDetector = {
      lastTimings: null,
      async propose() {
        return [{ aabb: quadAabb(q1), rect: quadRect(q1), score: 0.94, cls: 0, quad: q1 }];
      },
    };
    const embedder: BatchEmbedder = {
      async embedBatch(_batch, count) {
        const out = new Float32Array(count * 4);
        for (let i = 0; i < count; i++) out[i * 4] = 1;
        return out;
      },
    };
    const bank: EmbeddingBank = {
      ids: ["C-1"],
      matrix: new Float32Array([1, 0, 0, 0]),
      dim: 4,
      version: 1,
      model: "test",
      preprocessing: "full128",
      tau: null,
    };
    const identity = new IdentityMap();
    const recognizer = new EmbeddingRecognizer(bank, { tau: 0.56, delta: 0.05, rotationRetry: true }, identity);
    const scored = await recognizeFrame(frame, embedder, recognizer, await detector.propose(frame), 24, null, null, true);
    expect(scored.proposals[0]!.accepted).toBe(true);
    expect(scored.proposals[0]!.outline?.angle).toBeCloseTo(22, 3);

    // Direct recognizeFrame call rejects tiny quad below minCropPx before warping
    const tinyQ = rotatedCardQuad(50, 50, 10, 14, 15);
    const tinyScored = await recognizeFrame(
      frame,
      embedder,
      recognizer,
      [{ aabb: quadAabb(tinyQ), rect: quadRect(tinyQ), score: 0.9, cls: 0, quad: tinyQ }],
      24,
    );
    expect(tinyScored.proposals).toHaveLength(0);
    expect(tinyScored.embeddings).toBe(0);

    const pipe = new Pipeline({
      detector,
      embedder,
      bank,
      names: new Map([["C-1", "Test Card"]]),
      identityGroups: { version: 1, groups: [], representative: new Map() },
      identityDisplay: "best-printing",
      accept: { tau: 0.56, delta: 0.05, rotationRetry: true },
      classNames: ["face", "back", "hand"],
      now: () => 0,
    });
    const analysis = await pipe.analyze(frame, 0, { rotatedOutlines: true });
    expect(analysis.boxes[0]!.quad).toEqual(q1);

    const insp = buildFrameInspection(analysis, { tau: 0.56, delta: 0.05 });
    expect(insp.boxes[0]!.quad).toEqual(q1);
    expect(insp.boxes[0]!.rotationDeg).toBeCloseTo(22, 3);
    // Point inside the quad hits; point inside the enclosing AABB corner OUTSIDE the rotated quad misses!
    expect(pointInQuad(120, 120, q1)).toBe(true);
    expect(pickBoxAtPoint(insp.boxes, 120, 120)).toBe(0);
    const aabb = quadAabb(q1);
    expect(pointInQuad(aabb.x + 1, aabb.y + 1, q1)).toBe(false);
    expect(pickBoxAtPoint(insp.boxes, aabb.x + 1, aabb.y + 1)).toBeNull();

    const recon = reconstructModelInputRgba(frame, insp.boxes[0]!.box, 0, PREPROCESSING.full128, insp.boxes[0]!.quad);
    expect(recon.modelInput.width).toBe(128);
    const serialized = inspectedBoxToJson(insp.boxes[0]!);
    expect(serialized.quad).toBeDefined();

    // Canonical FrameEvidenceV1 adapter bridges FrameAnalysis + BoardGraph cleanly
    const graph = new BoardGraph();
    const step = graph.step(1.25, observationsFromAnalysis(analysis), frame);
    const ev = toFrameEvidence(analysis, 1.25, step);
    expect(ev.schemaVersion).toBe(FRAME_EVIDENCE_SCHEMA_VERSION);
    expect(ev.tSec).toBe(1.25);
    expect(ev.cards).toHaveLength(1);
    expect(ev.cards[0]!.cardId).toBe("C-1");
    expect(ev.cards[0]!.trackId).toBe("T1");
    expect(ev.cards[0]!.quad).toEqual(q1);
    expect(ev.tracks).toHaveLength(1);
    expect(ev.hands).toHaveLength(0);
  });

  it("guards bowtie/degenerate quads, isolates hand cap in quadNms, and applies handThreshold", () => {
    const rect: Quad = [[10, 10], [50, 10], [50, 70], [10, 70]];
    const bowtie: Quad = [[10, 10], [50, 70], [50, 10], [10, 70]];
    const coincident: Quad = [[50, 50], [50, 50], [50, 50], [50, 50]];
    expect(isConvexQuad(rect)).toBe(true);
    expect(isConvexQuad(bowtie)).toBe(false);
    expect(isConvexQuad(coincident)).toBe(false);
    expect(pointInQuad(50, 50, coincident)).toBe(false);
    expect(pointInQuad(30, 40, bowtie)).toBe(false);
    expect(quadIou(rect, bowtie)).toBeCloseTo(1, 6);
    expect(quadCoverFrac(rect, [[10, 40], [50, 40], [50, 70], [10, 70]])).toBeCloseTo(0.5, 5);

    const frame: Frame = { data: new Uint8ClampedArray(100 * 100 * 4).fill(120), width: 100, height: 100 };
    expect(warpQuadRgba(frame, bowtie, 32).rgba.length).toBe(32 * 32 * 4);

    // 20 hands cannot evict cards when maxProposals=3 and maxHandProposals=5
    const quads: Quad[] = [];
    const scores: number[] = [];
    const classes: number[] = [];
    for (let k = 0; k < 20; k++) {
      const x = k * 30;
      quads.push([[x, 0], [x + 20, 0], [x + 20, 20], [x, 20]]);
      scores.push(0.99 - k * 0.001);
      classes.push(2);
    }
    for (let k = 0; k < 4; k++) {
      const x = k * 50;
      quads.push([[x, 50], [x + 40, 50], [x + 40, 100], [x, 100]]);
      scores.push(0.7 - k * 0.01);
      classes.push(0);
    }
    const keep = quadNms(quads, scores, classes, 0.45, 3, 2, 5);
    expect(keep.filter((i) => classes[i] === 0)).toHaveLength(3);
    expect(keep.filter((i) => classes[i] === 2)).toHaveLength(5);

    // Per-class handThreshold filters weak hands without dropping cards
    const rows = new Float32Array([
      100, 120, 60, 80, 70, 80, 130, 80, 130, 160, 70, 160, 0.9, 0.5, 0.01, 0.01,
      200, 120, 60, 80, 170, 80, 230, 80, 230, 160, 170, 160, 0.9, 0.01, 0.01, 0.5,
      300, 120, 60, 80, 270, 80, 330, 80, 330, 160, 270, 160, 0.95, 0.01, 0.01, 0.8,
    ]);
    const dets = decodeQuadDetections(
      rows,
      QUAD_BOX_COLUMNS + 3,
      1.0,
      { threshold: 0.3, handThreshold: 0.6, nmsIou: 0.45, maxProposals: 80 },
      2,
    );
    expect(dets.map((d) => d.cls)).toEqual([2, 0]);
  });
});
