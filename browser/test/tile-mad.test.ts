// SPDX-License-Identifier: Apache-2.0
// Tests for 8x6 Tile-Max MAD static-frame detection (src/tile-mad.ts).

import { describe, expect, it } from "vitest";

import { DEFAULT_TILE_MAD_THRESHOLD, maxTileMadOf, TILE_COLS, TILE_ROWS, TileMadGate, tileSignature } from "../src/tile-mad.js";
import type { EmbeddingBank } from "../src/bank.js";
import type { FrameDetector } from "../src/detector/detector.js";
import type { BatchEmbedder } from "../src/embedder.js";
import { Pipeline } from "../src/pipeline.js";
import { solidFrame } from "./support.js";

function paintRect(frame: { data: Uint8ClampedArray; width: number; height: number }, x0: number, y0: number, w: number, h: number, rgb: [number, number, number]): void {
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

describe("8x6 Tile-Max MAD gate", () => {
  it("produces 768 luma samples and flags identical or low-noise frames as static", () => {
    const f1 = solidFrame(320, 180, [100, 100, 100]);
    const f2 = solidFrame(320, 180, [102, 102, 102]);
    const sig1 = tileSignature(f1);
    const sig2 = tileSignature(f2);
    expect(sig1.length).toBe(TILE_COLS * TILE_ROWS * 16);
    expect(maxTileMadOf(sig1, sig2)).toBeLessThan(DEFAULT_TILE_MAD_THRESHOLD);

    const gate = new TileMadGate(3.0);
    expect(gate.observe(f1)).toEqual({ maxTileMad: Infinity, staticFrame: false });
    expect(gate.observe(f2).staticFrame).toBe(true);
  });

  it("detects a single card flipped in one tile of an otherwise unchanged table", () => {
    const base = solidFrame(320, 180, [40, 40, 40]);
    const changed = solidFrame(320, 180, [40, 40, 40]);
    // Paint only top-left tile (40x30 px in 320x180).
    paintRect(changed, 0, 0, 40, 30, [220, 220, 220]);

    const gate = new TileMadGate(3.0);
    expect(gate.observe(base).staticFrame).toBe(false);
    const res = gate.observe(changed);
    expect(res.staticFrame).toBe(false);
    expect(res.maxTileMad).toBeGreaterThan(150);
  });

  it("invalidates on frame resize or reset", () => {
    const small = solidFrame(160, 90, [80, 80, 80]);
    const large = solidFrame(320, 180, [80, 80, 80]);
    const gate = new TileMadGate(3.0);
    gate.observe(small);
    expect(gate.observe(large)).toEqual({ maxTileMad: Infinity, staticFrame: false });
    expect(gate.observe(large).staticFrame).toBe(true);
    gate.reset();
    expect(gate.observe(large)).toEqual({ maxTileMad: Infinity, staticFrame: false });
  });

  it("returns Infinity for mismatched signature lengths", () => {
    expect(maxTileMadOf(new Uint8Array(10), new Uint8Array(768))).toBe(Infinity);
  });

  it("evicts cached tiltedSkipped proposals when pointer focus moves onto them on a static frame", async () => {
    const dim = 4;
    const bank: EmbeddingBank = {
      version: 1,
      model: "test",
      dim,
      tau: 0.62,
      preprocessing: "full128",
      ids: ["CARD-A", "CARD-B"],
      matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0]),
    };
    const names = new Map([
      ["CARD-A", "Alpha"],
      ["CARD-B", "Beta"],
    ]);
    const detector: FrameDetector = {
      lastTimings: null,
      async propose() {
        return [
          { aabb: { x: 10, y: 10, width: 50, height: 70 }, rect: { cx: 35, cy: 45, w: 50, h: 70, angle: 0 }, score: 0.95, cls: 0 },
          { aabb: { x: 120, y: 10, width: 50, height: 70 }, rect: { cx: 145, cy: 45, w: 50, h: 70, angle: 0 }, score: 0.9, cls: 0 },
        ];
      },
    };
    let embedCalls = 0;
    const embedder: BatchEmbedder = {
      async embedBatch(_batch, count) {
        embedCalls += 1;
        const out = new Float32Array(count * dim);
        for (let i = 0; i < count; i++) {
          // Upright calls miss tau (0.5); tilted retry calls (call >= 2 on face) pass CARD-B cleanly (0.95).
          if (embedCalls === 1 || embedCalls === 3) out.set([0.5, 0.5, 0, 0], i * dim);
          else out.set([0.05, 0.95, 0, 0], i * dim);
        }
        return out;
      },
    };
    const pipeline = new Pipeline({
      detector,
      embedder,
      bank,
      names,
      accept: { tau: 0.62, delta: 0.05, rotationRetry: false },
      tiltedRetry: { scales: [1.0], maxFacesPerFrame: 1, budgetMs: 250 },
    });
    const frame = solidFrame(220, 120, [90, 90, 90]);
    // Frame 1: pointer over face 0 -> maxFacesPerFrame=1 caps face 1 (`tiltedSkipped: true`).
    const f1 = await pipeline.analyze(frame, 0, { tileMadThreshold: 3, focus: { x: 35, y: 45 } });
    expect(f1.boxes[0]!.face!.tilted).toBeDefined();
    expect(f1.boxes[1]!.face!.tiltedSkipped).toBe(true);
    expect(f1.boxes[1]!.face!.accepted).toBe(false);

    // Frame 2: IDENTICAL static frame, pointer moves to face 1 -> staticSkipped=true yet face 1 is evicted & retried!
    const f2 = await pipeline.analyze(frame, 0.5, { tileMadThreshold: 3, focus: { x: 145, y: 45 } });
    expect(f2.staticSkipped).toBe(true);
    expect(f2.boxes[1]!.face!.tiltedSkipped).toBeUndefined();
    expect(f2.boxes[1]!.face!.cardId).toBe("CARD-B");
    expect(f2.boxes[1]!.face!.accepted).toBe(true);
  });
});
