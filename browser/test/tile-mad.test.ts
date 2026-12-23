// SPDX-License-Identifier: Apache-2.0
// Tests for 8x6 Tile-Max MAD static-frame detection (src/tile-mad.ts).

import { describe, expect, it } from "vitest";

import { DEFAULT_TILE_MAD_THRESHOLD, maxTileMadOf, TILE_COLS, TILE_ROWS, TileMadGate, tileSignature } from "../src/tile-mad.js";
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
});
