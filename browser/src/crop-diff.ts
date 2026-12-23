// SPDX-License-Identifier: Apache-2.0
// 16x16 crop-diff cache for Phase-2 incremental ambient recognition ("recognized-idle" mode).
//
// Each detected face box is summarized by a 16x16 luma signature (256 bytes, < 0.01 ms). When
// a box on a later frame overlaps a previously recognized box (IoU >= matchIou) and its 16x16
// Mean Absolute Difference stays below `threshold`, the cached recognition is reused without
// running MobileNetV3 again.

import { type AABB, iou } from "./boxes.js";
import type { Frame } from "./detector/detector.js";

export const CROP_SIG_SIDE = 16;
export const CROP_SIG_LEN = CROP_SIG_SIDE * CROP_SIG_SIDE;
export const DEFAULT_CROP_DIFF_THRESHOLD = 4.0;
export const DEFAULT_CROP_MATCH_IOU = 0.75;

/** Sample a 16x16 BT.601 luma signature inside `box` of `frame`. */
export function cropSignature16(frame: Frame, box: AABB): Uint8Array {
  const { data, width, height } = frame;
  const out = new Uint8Array(CROP_SIG_LEN);
  const x0 = Math.max(0, Math.floor(box.x));
  const y0 = Math.max(0, Math.floor(box.y));
  const x1 = Math.min(width, Math.floor(box.x + box.width));
  const y1 = Math.min(height, Math.floor(box.y + box.height));
  const cw = x1 - x0;
  const ch = y1 - y0;
  if (cw <= 0 || ch <= 0) return out;
  let k = 0;
  for (let sy = 0; sy < CROP_SIG_SIDE; sy++) {
    const y = y0 + Math.min(ch - 1, Math.floor(((sy + 0.5) * ch) / CROP_SIG_SIDE));
    const rowBase = y * width;
    for (let sx = 0; sx < CROP_SIG_SIDE; sx++) {
      const x = x0 + Math.min(cw - 1, Math.floor(((sx + 0.5) * cw) / CROP_SIG_SIDE));
      const p = (rowBase + x) * 4;
      out[k++] = (77 * data[p]! + 150 * data[p + 1]! + 29 * data[p + 2]!) >> 8;
    }
  }
  return out;
}

/** Mean Absolute Difference between two 16x16 crop signatures (0..255 luma scale). */
export function cropSignatureMad(a: Uint8Array, b: Uint8Array): number {
  if (a.length !== CROP_SIG_LEN || b.length !== CROP_SIG_LEN) return Infinity;
  let sum = 0;
  for (let i = 0; i < CROP_SIG_LEN; i++) {
    const d = a[i]! - b[i]!;
    sum += d < 0 ? -d : d;
  }
  return sum / CROP_SIG_LEN;
}

interface CacheEntry<T> {
  box: AABB;
  sig: Uint8Array;
  value: T;
}

/** Bounded per-box 16x16 crop-diff cache matched by spatial IoU and luma MAD. */
export class CropDiffCache<T> {
  private entries: CacheEntry<T>[] = [];

  constructor(
    readonly threshold: number = DEFAULT_CROP_DIFF_THRESHOLD,
    readonly matchIou: number = DEFAULT_CROP_MATCH_IOU,
    readonly maxEntries: number = 96,
  ) {}

  get size(): number {
    return this.entries.length;
  }

  /** Find a cached value whose box overlaps `box` by at least `matchIou` and whose 16x16
   *  signature is within `threshold` MAD. Returns null on miss. */
  lookup(box: AABB, sig: Uint8Array): T | null {
    let bestMad = this.threshold;
    let best: T | null = null;
    for (const entry of this.entries) {
      if (iou(entry.box, box) < this.matchIou) continue;
      const mad = cropSignatureMad(entry.sig, sig);
      if (mad < bestMad) {
        bestMad = mad;
        best = entry.value;
      }
    }
    return best;
  }

  /** Store or replace the entry overlapping `box`. */
  put(box: AABB, sig: Uint8Array, value: T): void {
    const idx = this.entries.findIndex((e) => iou(e.box, box) >= this.matchIou);
    const next: CacheEntry<T> = { box, sig, value };
    if (idx >= 0) {
      this.entries[idx] = next;
      return;
    }
    this.entries.push(next);
    if (this.entries.length > this.maxEntries) this.entries.shift();
  }

  /** Clear all cached crop entries (seek, discontinuity, new release/stage). */
  reset(): void {
    this.entries = [];
  }
}
