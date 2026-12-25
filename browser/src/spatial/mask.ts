// SPDX-License-Identifier: Apache-2.0
// Hand / occluder visibility masks for occlusion-aware `SpatialStage` verification.
// Exact mirror of Python `cardvision/spatial/mask.py`.

import type { AABB, Quad } from "../boxes.js";
import { canonicalizeQuad, pointInQuad, solveHomography } from "../detector/quad.js";
import type { Orientation } from "../recognition.js";

/** Minimum fraction of unoccluded grid cells required to activate a hand visibility mask. */
export const DEFAULT_MIN_VISIBLE_FRACTION = 0.15;

/** One frame-space occluder region (typically a `cls === 2` hand detection). */
export interface OccluderRegion {
  readonly aabb: AABB;
  readonly quad?: Quad;
}

export interface VisibilityMaskOptions {
  readonly faceQuad?: Quad;
  /** Counter-clockwise quarter turns (`0..3`) applied to the upright crop tensor (`rotateTensor90`). */
  readonly orientation?: Orientation;
  readonly minVisibleFraction?: number;
}

function boxesOverlap(a: AABB, b: AABB): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

/**
 * Compute a `gridH * gridW` row-major visibility mask (`1` visible, `0` occluded) in the
 * recognizer's oriented spatial grid coordinates, or `null` when no occluder overlaps any cell
 * center or fewer than `minVisibleFraction` of cells remain visible.
 */
export function computeHandVisibilityMask(
  faceBox: AABB,
  occluders: readonly OccluderRegion[],
  gridH: number,
  gridW: number,
  opts: VisibilityMaskOptions = {},
): Float32Array | null {
  if (gridH < 1 || gridW < 1 || occluders.length === 0) return null;
  const ori = (((opts.orientation ?? 0) % 4) + 4) % 4;
  if ((ori === 1 || ori === 3) && gridH !== gridW) return null;
  const overlapping = occluders.filter((occ) => boxesOverlap(faceBox, occ.aabb));
  if (overlapping.length === 0) return null;

  let H: Float64Array | null = null;
  if (opts.faceQuad !== undefined) {
    const canon = canonicalizeQuad(opts.faceQuad, true);
    H = solveHomography(
      [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ],
      canon,
    );
  }

  const total = gridH * gridW;
  const upright = new Float32Array(total);
  upright.fill(1);
  let occludedCount = 0;

  for (let r = 0; r < gridH; r++) {
    const v = (r + 0.5) / gridH;
    for (let c = 0; c < gridW; c++) {
      const u = (c + 0.5) / gridW;
      let px: number;
      let py: number;
      if (H !== null) {
        let denom = H[6]! * u + H[7]! * v + H[8]!;
        if (Math.abs(denom) < 1e-12) denom = 1e-12;
        px = (H[0]! * u + H[1]! * v + H[2]!) / denom;
        py = (H[3]! * u + H[4]! * v + H[5]!) / denom;
      } else {
        px = faceBox.x + u * faceBox.width;
        py = faceBox.y + v * faceBox.height;
      }

      for (let oi = 0; oi < overlapping.length; oi++) {
        const occ = overlapping[oi]!;
        const hit =
          occ.quad !== undefined
            ? pointInQuad(px, py, occ.quad)
            : px >= occ.aabb.x && px <= occ.aabb.x + occ.aabb.width && py >= occ.aabb.y && py <= occ.aabb.y + occ.aabb.height;
        if (hit) {
          upright[r * gridW + c] = 0;
          occludedCount += 1;
          break;
        }
      }
    }
  }

  const minVis = opts.minVisibleFraction ?? DEFAULT_MIN_VISIBLE_FRACTION;
  const visibleCount = total - occludedCount;
  if (occludedCount === 0 || visibleCount / total < minVis) return null;
  if (ori === 0) return upright;

  const rotated = new Float32Array(total);
  for (let y = 0; y < gridH; y++) {
    for (let x = 0; x < gridW; x++) {
      let oy: number;
      let ox: number;
      if (ori === 1) {
        oy = gridW - 1 - x;
        ox = y;
      } else if (ori === 2) {
        oy = gridH - 1 - y;
        ox = gridW - 1 - x;
      } else {
        oy = x;
        ox = gridH - 1 - y;
      }
      rotated[oy * gridW + ox] = upright[y * gridW + x]!;
    }
  }
  return rotated;
}
