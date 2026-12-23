// SPDX-License-Identifier: Apache-2.0
// Tests for 16x16 crop-diff cache (src/crop-diff.ts).

import { describe, expect, it } from "vitest";

import { CROP_SIG_LEN, CropDiffCache, cropSignature16, cropSignatureMad } from "../src/crop-diff.js";
import { solidFrame } from "./support.js";

describe("16x16 CropDiffCache", () => {
  const boxA = { x: 10, y: 10, width: 60, height: 84 };
  const boxNearA = { x: 12, y: 11, width: 60, height: 84 };
  const boxFar = { x: 120, y: 10, width: 60, height: 84 };

  it("reuses a cached value when spatial IoU and 16x16 luma MAD match", () => {
    const f1 = solidFrame(240, 160, [90, 90, 90]);
    const f2 = solidFrame(240, 160, [92, 92, 92]);
    const sig1 = cropSignature16(f1, boxA);
    const sig2 = cropSignature16(f2, boxNearA);
    expect(sig1.length).toBe(CROP_SIG_LEN);
    expect(cropSignatureMad(sig1, sig2)).toBeLessThan(4.0);

    const cache = new CropDiffCache<string>(4.0, 0.75);
    cache.put(boxA, sig1, "CARD-1");
    expect(cache.lookup(boxNearA, sig2)).toBe("CARD-1");
    expect(cache.lookup(boxFar, sig2)).toBeNull();
  });

  it("misses when pixels inside the same box change beyond threshold", () => {
    const f1 = solidFrame(240, 160, [30, 30, 30]);
    const f2 = solidFrame(240, 160, [180, 180, 180]);
    const cache = new CropDiffCache<string>(4.0, 0.75);
    cache.put(boxA, cropSignature16(f1, boxA), "CARD-1");
    expect(cache.lookup(boxA, cropSignature16(f2, boxA))).toBeNull();
  });

  it("replaces overlapping entries, respects maxEntries, and clears on reset", () => {
    const f = solidFrame(400, 200, [50, 50, 50]);
    const cache = new CropDiffCache<string>(4.0, 0.75, 2);
    const sig = cropSignature16(f, boxA);
    cache.put(boxA, sig, "FIRST");
    cache.put(boxNearA, sig, "UPDATED");
    expect(cache.size).toBe(1);
    expect(cache.lookup(boxA, sig)).toBe("UPDATED");

    cache.put({ x: 100, y: 10, width: 60, height: 84 }, sig, "SECOND");
    cache.put({ x: 200, y: 10, width: 60, height: 84 }, sig, "THIRD");
    expect(cache.size).toBe(2);
    expect(cache.lookup(boxA, sig)).toBeNull();

    cache.reset();
    expect(cache.size).toBe(0);
    expect(cropSignatureMad(new Uint8Array(4), sig)).toBe(Infinity);
  });
});
