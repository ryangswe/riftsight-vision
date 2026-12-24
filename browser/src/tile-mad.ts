// SPDX-License-Identifier: Apache-2.0
// 8x6 Tile-Max MAD static-frame gate: detects whether any region of the video picture changed
// enough since the previous analyzed frame to warrant running the object detector again.
//
// Each frame is divided into an 8x6 grid (48 tiles) and sampled at 4x4 points per tile (768
// BT.601 luma samples total, < 0.05 ms on a 1080p frame). Comparing max per-tile Mean Absolute
// Difference (rather than whole-frame mean) catches a single card flipped or played in one corner
// of an otherwise still table while ignoring codec noise on a static scene.

import type { Frame } from "./detector/detector.js";

export const TILE_COLS = 8;
export const TILE_ROWS = 6;
const SAMPLES_PER_AXIS = 4;
const SAMPLES_PER_TILE = SAMPLES_PER_AXIS * SAMPLES_PER_AXIS;
const TILE_COUNT = TILE_COLS * TILE_ROWS;
const TOTAL_SAMPLES = TILE_COUNT * SAMPLES_PER_TILE;

/** Default per-tile MAD threshold (0..255 luma scale) below which a frame is treated as static. */
export const DEFAULT_TILE_MAD_THRESHOLD = 3.0;

export interface TileMadResult {
  /** Largest per-tile Mean Absolute Difference across the 8x6 grid (Infinity on first frame or resize). */
  maxTileMad: number;
  /** True when the frame matched the previous signature within the configured threshold. */
  staticFrame: boolean;
}

/** Normalized `[0..1]` rectangle on the video frame. */
export interface NormalizedTileRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Build a 48-tile boolean mask marking tiles whose area overlaps `excludeRects` by `>= 0.5`. */
export function excludedTileMask(excludeRects?: readonly NormalizedTileRect[]): Uint8Array | null {
  if (!excludeRects || excludeRects.length === 0) return null;
  const mask = new Uint8Array(TILE_COUNT);
  const tileW = 1 / TILE_COLS;
  const tileH = 1 / TILE_ROWS;
  const tileArea = tileW * tileH;
  for (let ty = 0; ty < TILE_ROWS; ty++) {
    const y0 = ty * tileH;
    const y1 = y0 + tileH;
    for (let tx = 0; tx < TILE_COLS; tx++) {
      const x0 = tx * tileW;
      const x1 = x0 + tileW;
      for (const r of excludeRects) {
        const ix0 = Math.max(x0, r.x);
        const iy0 = Math.max(y0, r.y);
        const ix1 = Math.min(x1, r.x + r.width);
        const iy1 = Math.min(y1, r.y + r.height);
        if (ix1 > ix0 && iy1 > iy0 && ((ix1 - ix0) * (iy1 - iy0)) / tileArea >= 0.5) {
          mask[ty * TILE_COLS + tx] = 1;
          break;
        }
      }
    }
  }
  return mask;
}

/** Sample 4x4 luma points per tile across an 8x6 grid into a flat Uint8Array of 768 bytes. */
export function tileSignature(frame: Frame): Uint8Array {
  const { data, width, height } = frame;
  const out = new Uint8Array(TOTAL_SAMPLES);
  if (width <= 0 || height <= 0) return out;
  const gx = TILE_COLS * SAMPLES_PER_AXIS;
  const gy = TILE_ROWS * SAMPLES_PER_AXIS;
  let k = 0;
  for (let ty = 0; ty < TILE_ROWS; ty++) {
    for (let tx = 0; tx < TILE_COLS; tx++) {
      for (let sy = 0; sy < SAMPLES_PER_AXIS; sy++) {
        const y = Math.min(height - 1, Math.floor(((ty * SAMPLES_PER_AXIS + sy + 0.5) * height) / gy));
        const rowBase = y * width;
        for (let sx = 0; sx < SAMPLES_PER_AXIS; sx++) {
          const x = Math.min(width - 1, Math.floor(((tx * SAMPLES_PER_AXIS + sx + 0.5) * width) / gx));
          const p = (rowBase + x) * 4;
          // Fast integer BT.601 luma approximation: (77*R + 150*G + 29*B) >> 8
          out[k++] = (77 * data[p]! + 150 * data[p + 1]! + 29 * data[p + 2]!) >> 8;
        }
      }
    }
  }
  return out;
}

/** Largest per-tile Mean Absolute Difference between two 8x6 signatures, skipping tiles marked in `excludeMask`. */
export function maxTileMadOf(a: Uint8Array, b: Uint8Array, excludeMask?: Uint8Array | null): number {
  if (a.length !== TOTAL_SAMPLES || b.length !== TOTAL_SAMPLES) return Infinity;
  let maxMad = 0;
  for (let t = 0; t < TILE_COUNT; t++) {
    if (excludeMask && excludeMask[t] === 1) continue;
    const base = t * SAMPLES_PER_TILE;
    let sum = 0;
    for (let i = 0; i < SAMPLES_PER_TILE; i++) {
      const d = a[base + i]! - b[base + i]!;
      sum += d < 0 ? -d : d;
    }
    const mad = sum / SAMPLES_PER_TILE;
    if (mad > maxMad) maxMad = mad;
  }
  return maxMad;
}

/** Stateful 8x6 Tile-Max MAD gate tracking the last analyzed frame's signature. */
export class TileMadGate {
  private lastSig: Uint8Array | null = null;
  private lastWidth = 0;
  private lastHeight = 0;

  constructor(readonly threshold: number = DEFAULT_TILE_MAD_THRESHOLD) {}

  /** Compare `frame` against the last committed frame. Does NOT commit until `commit` is called
   *  (or `observe` is called, which commits automatically on non-static frames). */
  check(frame: Frame, excludeRects?: readonly NormalizedTileRect[]): TileMadResult & { signature: Uint8Array } {
    const signature = tileSignature(frame);
    if (this.lastSig === null || frame.width !== this.lastWidth || frame.height !== this.lastHeight) {
      return { maxTileMad: Infinity, staticFrame: false, signature };
    }
    const maxTileMad = maxTileMadOf(this.lastSig, signature, excludedTileMask(excludeRects));
    return { maxTileMad, staticFrame: maxTileMad < this.threshold, signature };
  }

  /** Record `signature` as the reference frame after an analysis completes. */
  commit(signature: Uint8Array, width: number, height: number): void {
    this.lastSig = signature;
    this.lastWidth = width;
    this.lastHeight = height;
  }

  /** Check and automatically commit when the frame is not static. */
  observe(frame: Frame, excludeRects?: readonly NormalizedTileRect[]): TileMadResult {
    const res = this.check(frame, excludeRects);
    if (!res.staticFrame) this.commit(res.signature, frame.width, frame.height);
    return { maxTileMad: res.maxTileMad, staticFrame: res.staticFrame };
  }

  /** Forget the reference frame (seek, discontinuity, new source). */
  reset(): void {
    this.lastSig = null;
    this.lastWidth = 0;
    this.lastHeight = 0;
  }
}
