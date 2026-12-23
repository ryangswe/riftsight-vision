// SPDX-License-Identifier: Apache-2.0
// Tests for Phase-1 focusOnly, Tile-Max MAD static skip, zero-detector hoverCached,
// tracks:false, discontinuityForwardSec override, and Phase-2 recognized-idle stepAmbientIdle.

import { describe, expect, it } from "vitest";

import { rectOf } from "../src/boxes.js";
import type { Candidate } from "../src/boxes.js";
import type { Frame, FrameDetector } from "../src/detector/detector.js";
import { hoverAt, Pipeline } from "../src/pipeline.js";
import { solidFrame } from "./support.js";

function paintBox(frame: Frame, x0: number, y0: number, w: number, h: number, rgb: [number, number, number]): void {
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      const p = (y * frame.width + x) * 4;
      frame.data[p] = rgb[0];
      frame.data[p + 1] = rgb[1];
      frame.data[p + 2] = rgb[2];
      frame.data[p + 3] = 255;
    }
  }
}

function makeScene() {
  // 4 distinct face boxes with distinct average colors so our fake embedder maps each color to its card id.
  const boxes: Candidate[] = [
    { aabb: { x: 10, y: 10, width: 60, height: 84 }, rect: rectOf({ x: 10, y: 10, width: 60, height: 84 }), score: 0.95, cls: 0 },
    { aabb: { x: 90, y: 10, width: 60, height: 84 }, rect: rectOf({ x: 90, y: 10, width: 60, height: 84 }), score: 0.92, cls: 0 },
    { aabb: { x: 170, y: 10, width: 60, height: 84 }, rect: rectOf({ x: 170, y: 10, width: 60, height: 84 }), score: 0.90, cls: 0 },
    { aabb: { x: 250, y: 10, width: 60, height: 84 }, rect: rectOf({ x: 250, y: 10, width: 60, height: 84 }), score: 0.88, cls: 0 },
  ];
  const frame = solidFrame(340, 120, [10, 10, 10]);
  paintBox(frame, 10, 10, 60, 84, [240, 20, 20]);   // Red -> C0
  paintBox(frame, 90, 10, 60, 84, [20, 240, 20]);   // Green -> C1
  paintBox(frame, 170, 10, 60, 84, [20, 20, 240]);  // Blue -> C2
  paintBox(frame, 250, 10, 60, 84, [240, 240, 20]); // Yellow -> C3

  const matrix = new Float32Array(16);
  for (let i = 0; i < 4; i++) matrix[i * 4 + i] = 1;

  let detectorCalls = 0;
  const pipeline = new Pipeline({
    detector: {
      lastTimings: null,
      propose: async () => {
        detectorCalls += 1;
        return boxes;
      },
    } as unknown as FrameDetector,
    embedder: {
      // CHW tensor per crop (3 * 128 * 128 floats); classify by normalized R,G,B channel averages.
      embedBatch: async (data: Float32Array, n: number) => {
        const stride = data.length / n;
        const plane = stride / 3;
        const out = new Float32Array(n * 4);
        for (let i = 0; i < n; i++) {
          const base = i * stride;
          const r = data[base]!;
          const g = data[base + plane]!;
          const b = data[base + 2 * plane]!;
          let idx = 0;
          if (r > 0 && g > 0 && b < 0) idx = 3;
          else if (g > r && g > b) idx = 1;
          else if (b > r && b > g) idx = 2;
          out[i * 4 + idx] = 0.99;
        }
        return out;
      },
    },
    bank: { ids: ["C0", "C1", "C2", "C3"], matrix, dim: 4, version: 1, model: "fake", preprocessing: "full128", tau: null },
    names: new Map([["C0", "Crimson"], ["C1", "Emerald"], ["C2", "Sapphire"], ["C3", "Amber"]]),
    accept: { tau: 0.62, delta: 0.05, rotationRetry: false },
    now: () => 0,
    minCropPx: 1,
  });

  return { pipeline, frame, boxes, getDetectorCalls: () => detectorCalls };
}

describe("Pipeline focusOnly, Tile-Max MAD, hoverCached, and ambientMode", () => {
  it("matches full-frame hoverAt 100% under focusOnly while embedding only the focused card", async () => {
    const fullScene = makeScene();
    const full = await fullScene.pipeline.analyze(fullScene.frame, 1.0);
    expect(full.embeddings).toBe(4);

    const focusPoints = [
      { x: 40, y: 50, expected: "C0" },
      { x: 120, y: 50, expected: "C1" },
      { x: 200, y: 50, expected: "C2" },
      { x: 280, y: 50, expected: "C3" },
      { x: 5, y: 5, expected: null },
    ];
    for (const pt of focusPoints) {
      const s = makeScene();
      const res = await s.pipeline.analyze(s.frame, 1.0, { focus: { x: pt.x, y: pt.y }, focusOnly: true, tracks: false });
      expect(res.embeddings).toBe(pt.expected ? 1 : 0);
      expect(res.tracks).toEqual({ shown: false, cards: [] });
      expect(hoverAt(res, pt.x, pt.y)?.cardId ?? null).toBe(pt.expected);
      expect(hoverAt(res, pt.x, pt.y)?.cardId ?? null).toBe(hoverAt(full, pt.x, pt.y)?.cardId ?? null);
    }
  });

  it("skips detector on static frames when tileMadThreshold is set, and switches cards with hoverCached at 0 detector calls", async () => {
    const s = makeScene();
    const r1 = await s.pipeline.analyze(s.frame, 1.0, { focus: { x: 40, y: 50 }, focusOnly: true, tracks: false, tileMadThreshold: 3.0 });
    expect(s.getDetectorCalls()).toBe(1);
    expect(r1.staticSkipped).toBeUndefined();
    expect(hoverAt(r1, 40, 50)?.cardId).toBe("C0");

    // Identical next frame skips detector and reuses C0 proposal with 0 embeddings!
    const r2 = await s.pipeline.analyze(s.frame, 1.5, { focus: { x: 40, y: 50 }, focusOnly: true, tracks: false, tileMadThreshold: 3.0 });
    expect(s.getDetectorCalls()).toBe(1);
    expect(r2.staticSkipped).toBe(true);
    expect(r2.embeddings).toBe(0);
    expect(hoverAt(r2, 40, 50)?.cardId).toBe("C0");

    // Lazy hover switch to C2 runs 0 detector calls and only 1 embedding.
    const r3 = await s.pipeline.hoverCached({ x: 200, y: 50 });
    expect(s.getDetectorCalls()).toBe(1);
    expect(r3!.embeddings).toBe(1);
    expect(hoverAt(r3!, 200, 50)?.cardId).toBe("C2");

    // Hover back to already-cached C0 runs 0 detector calls and 0 embeddings!
    const r4 = await s.pipeline.hoverCached({ x: 40, y: 50 });
    expect(s.getDetectorCalls()).toBe(1);
    expect(r4!.embeddings).toBe(0);
    expect(hoverAt(r4!, 40, 50)?.cardId).toBe("C0");
  });

  it("steps off-pointer ambient cards incrementally in recognized-idle mode and reuses 16x16 crop-diff cache across frames", async () => {
    const s = makeScene();
    // Frame 1: focus on C0 -> 1 embedding in Phase 1, 3 pending ambient faces.
    const r1 = await s.pipeline.analyze(s.frame, 1.0, { focus: { x: 40, y: 50 }, ambientMode: "recognized-idle", tracks: false, tileMadThreshold: 3.0 });
    expect(r1.embeddings).toBe(1);
    expect(r1.pendingAmbient).toBe(3);

    // Phase-2 step of 2 faces -> embeds C1, C2; 1 remains pending.
    const step1 = await s.pipeline.stepAmbientIdle(2);
    expect(step1!.embeddings).toBe(2);
    expect(step1!.pendingAmbient).toBe(1);
    expect(s.pipeline.pendingAmbientCount).toBe(1);

    // Phase-2 step finishes C3 -> 0 pending.
    const step2 = await s.pipeline.stepAmbientIdle(2);
    expect(step2!.embeddings).toBe(1);
    expect(step2!.pendingAmbient).toBeUndefined();
    expect(await s.pipeline.stepAmbientIdle(2)).toBeNull();

    // Frame 2: only card C3 changes color (tile MAD trips detector), while C0, C1, C2 stay visually identical.
    const frame2 = { data: new Uint8ClampedArray(s.frame.data), width: s.frame.width, height: s.frame.height };
    paintBox(frame2, 250, 10, 60, 84, [240, 20, 20]); // C3 changed from yellow to red!
    const r2 = await s.pipeline.analyze(frame2, 2.0, { focus: { x: 40, y: 50 }, ambientMode: "recognized-idle", tracks: false, tileMadThreshold: 3.0 });
    expect(s.getDetectorCalls()).toBe(2);
    expect(r2.pendingAmbient).toBe(3);

    // Phase-2 idle pass over the remaining 3 faces: C1 and C2 hit CropDiffCache (0 embeddings!), ONLY changed C3 re-embeds (1 embedding)!
    const stepAfter = await s.pipeline.stepAmbientIdle(4);
    expect(stepAfter!.embeddings).toBe(1);
    expect(stepAfter!.boxes[1]!.face!.cardId).toBe("C1");
    expect(stepAfter!.boxes[2]!.face!.cardId).toBe("C2");
    expect(stepAfter!.boxes[3]!.face!.cardId).toBe("C0");
  });

  it("honors discontinuityForwardSec override on PipelineOptions and AnalyzeOptions", async () => {
    const s = makeScene();
    await s.pipeline.analyze(s.frame, 1.0, { focusOnly: true, tracks: false });
    // Default forward threshold is 5s, so +3s is continuous unless overridden to 2s.
    const continuous = await s.pipeline.analyze(s.frame, 4.0, { focusOnly: true, tracks: false });
    expect(continuous.discontinuity).toBe(false);
    const jumped = await s.pipeline.analyze(s.frame, 7.0, { focusOnly: true, tracks: false, discontinuityForwardSec: 2.0 });
    expect(jumped.discontinuity).toBe(true);
  });
});
