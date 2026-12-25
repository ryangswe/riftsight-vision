// SPDX-License-Identifier: Apache-2.0
// Four-corner quad geometry, Sutherland-Hodgman Polygon NMS, and pure-TS projective
// homography warp. Exact mirror of Python `cardvision/detect/quad.py`.

import type { AABB, Point, Quad, Rect } from "../boxes.js";
import type { Frame } from "./detector.js";

/** Columns before class scores in a quad detector output: cx, cy, w, h, x0..y3, obj. */
export const QUAD_BOX_COLUMNS = 13;

/** Column names for the 4 quad corners in `detector.decode.output.columns`. */
export const QUAD_CORNER_COLUMNS = ["x0", "y0", "x1", "y1", "x2", "y2", "x3", "y3"] as const;

function signedArea2(pts: readonly Point[]): number {
  let s = 0;
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const [x1, y1] = pts[i]!;
    const [x2, y2] = pts[(i + 1) % n]!;
    s += x1 * y2 - x2 * y1;
  }
  return s;
}

/** Area of a simple polygon given as `[x, y]` vertices. */
export function polygonArea(poly: readonly Point[]): number {
  return poly.length < 3 ? 0 : 0.5 * Math.abs(signedArea2(poly));
}

/**
 * Return a 4-corner quad wound clockwise in y-down image coordinates, and when `isCard` is true,
 * rolled so `p0 -> p1` is always a short edge.
 */
export function canonicalizeQuad(quad: Quad, isCard = true): Quad {
  const pts: Point[] = [
    [quad[0][0], quad[0][1]],
    [quad[1][0], quad[1][1]],
    [quad[2][0], quad[2][1]],
    [quad[3][0], quad[3][1]],
  ];
  if (signedArea2(pts) < 0) pts.reverse();
  if (isCard) {
    const e01 = Math.hypot(pts[1]![0] - pts[0]![0], pts[1]![1] - pts[0]![1]);
    const e12 = Math.hypot(pts[2]![0] - pts[1]![0], pts[2]![1] - pts[1]![1]);
    const e23 = Math.hypot(pts[3]![0] - pts[2]![0], pts[3]![1] - pts[2]![1]);
    const e30 = Math.hypot(pts[0]![0] - pts[3]![0], pts[0]![1] - pts[3]![1]);
    if (e12 + e30 < e01 + e23) {
      return [pts[1]!, pts[2]!, pts[3]!, pts[0]!];
    }
  }
  return [pts[0]!, pts[1]!, pts[2]!, pts[3]!];
}

/** Enclosing axis-aligned bounding box of a 4-corner quad. */
export function quadAabb(quad: Quad): AABB {
  let x0 = quad[0][0];
  let x1 = x0;
  let y0 = quad[0][1];
  let y1 = y0;
  for (let i = 1; i < 4; i++) {
    const [x, y] = quad[i]!;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** Signed tilt angle in `(-45, 45]` degrees from the card's long edge. */
export function quadTiltDeg(quad: Quad): number {
  const q = canonicalizeQuad(quad, true);
  const dx = q[2][0] - q[1][0];
  const dy = q[2][1] - q[1][1];
  const deg = (Math.atan2(dy, dx) * 180) / Math.PI;
  const folded = deg - 90 * Math.ceil((deg - 45) / 90);
  return folded <= -45 ? 45 : folded;
}

/** Rotated rectangle `{ cx, cy, w, h, angle }` derived from a 4-corner quad. */
export function quadRect(quad: Quad): Rect {
  const q = canonicalizeQuad(quad, true);
  const cx = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) * 0.25;
  const cy = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) * 0.25;
  const e01 = Math.hypot(q[1][0] - q[0][0], q[1][1] - q[0][1]);
  const e12 = Math.hypot(q[2][0] - q[1][0], q[2][1] - q[1][1]);
  const e23 = Math.hypot(q[3][0] - q[2][0], q[3][1] - q[2][1]);
  const e30 = Math.hypot(q[0][0] - q[3][0], q[0][1] - q[3][1]);
  const angle = quadTiltDeg(q);
  const rad = (angle * Math.PI) / 180;
  const ca = Math.cos(rad);
  const sa = Math.sin(rad);
  const dx = q[2][0] - q[1][0];
  const dy = q[2][1] - q[1][1];
  const longIsHorizontal = Math.abs(dx * ca + dy * sa) > Math.abs(-dx * sa + dy * ca);
  const shortLen = 0.5 * (e01 + e23);
  const longLen = 0.5 * (e12 + e30);
  return {
    cx,
    cy,
    w: longIsHorizontal ? longLen : shortLen,
    h: longIsHorizontal ? shortLen : longLen,
    angle,
  };
}

/** Return true iff the 4 corners are finite, strictly convex, and have area >= `minArea`. */
export function isConvexQuad(quad: Quad, minArea = 1e-3): boolean {
  for (let i = 0; i < 4; i++) {
    const [x, y] = quad[i]!;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  }
  let pos = 0;
  let neg = 0;
  for (let i = 0; i < 4; i++) {
    const [x0, y0] = quad[i]!;
    const [x1, y1] = quad[(i + 1) % 4]!;
    const [x2, y2] = quad[(i + 2) % 4]!;
    const cross = (x1 - x0) * (y2 - y1) - (y1 - y0) * (x2 - x1);
    if (cross > 1e-6) pos += 1;
    else if (cross < -1e-6) neg += 1;
    else return false;
  }
  if (pos !== 4 && neg !== 4) return false;
  return polygonArea(quad) >= minArea;
}

/** Whether `(x, y)` lies inside (or on the boundary of) a strictly convex quad. */
export function pointInQuad(x: number, y: number, quad: Quad): boolean {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !isConvexQuad(quad, 1e-6)) return false;
  const pts = ensureCw(quad);
  for (let i = 0; i < 4; i++) {
    const [ax, ay] = pts[i]!;
    const [bx, by] = pts[(i + 1) % 4]!;
    if ((bx - ax) * (y - ay) - (by - ay) * (x - ax) < -1e-6) return false;
  }
  return true;
}

function ensureCw(quad: Quad): Point[] {
  const pts: Point[] = [
    [quad[0][0], quad[0][1]],
    [quad[1][0], quad[1][1]],
    [quad[2][0], quad[2][1]],
    [quad[3][0], quad[3][1]],
  ];
  if (signedArea2(pts) < 0) pts.reverse();
  return pts;
}

function orderCwSafe(quad: Quad): Point[] | null {
  for (let i = 0; i < 4; i++) {
    if (!Number.isFinite(quad[i]![0]) || !Number.isFinite(quad[i]![1])) return null;
  }
  if (isConvexQuad(quad, 1e-6)) return ensureCw(quad);
  const cx = 0.25 * (quad[0][0] + quad[1][0] + quad[2][0] + quad[3][0]);
  const cy = 0.25 * (quad[0][1] + quad[1][1] + quad[2][1] + quad[3][1]);
  const ordered: Point[] = (
    [
      [quad[0][0], quad[0][1]],
      [quad[1][0], quad[1][1]],
      [quad[2][0], quad[2][1]],
      [quad[3][0], quad[3][1]],
    ] as Point[]
  ).sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
  if (signedArea2(ordered) < 0) ordered.reverse();
  const qOrd: Quad = [ordered[0]!, ordered[1]!, ordered[2]!, ordered[3]!];
  return isConvexQuad(qOrd, 1e-6) ? ordered : null;
}

function clipEdge(subject: readonly Point[], ax: number, ay: number, bx: number, by: number): Point[] {
  if (subject.length === 0) return [];
  const ex = bx - ax;
  const ey = by - ay;
  const inside = (px: number, py: number): boolean => ex * (py - ay) - ey * (px - ax) >= -1e-9;
  const intersect = (p1: Point, p2: Point): Point => {
    const dx = p2[0] - p1[0];
    const dy = p2[1] - p1[1];
    const denom = ex * dy - ey * dx;
    if (Math.abs(denom) < 1e-12) return p1;
    let t = (ex * (p1[1] - ay) - ey * (p1[0] - ax)) / -denom;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    return [p1[0] + t * dx, p1[1] + t * dy];
  };

  const out: Point[] = [];
  let prev = subject[subject.length - 1]!;
  let prevIn = inside(prev[0], prev[1]);
  for (let i = 0; i < subject.length; i++) {
    const cur = subject[i]!;
    const curIn = inside(cur[0], cur[1]);
    if (curIn) {
      if (!prevIn) out.push(intersect(prev, cur));
      out.push(cur);
    } else if (prevIn) {
      out.push(intersect(prev, cur));
    }
    prev = cur;
    prevIn = curIn;
  }
  return out;
}

/** Exact quad intersection over union via Sutherland-Hodgman clipping (repairs bowties safely). */
export function quadIou(q1: Quad, q2: Quad): number {
  const p1 = orderCwSafe(q1);
  const p2 = orderCwSafe(q2);
  if (p1 === null || p2 === null) return 0;
  const b1 = quadAabb([p1[0]!, p1[1]!, p1[2]!, p1[3]!]);
  const b2 = quadAabb([p2[0]!, p2[1]!, p2[2]!, p2[3]!]);
  if (b1.x + b1.width <= b2.x || b2.x + b2.width <= b1.x || b1.y + b1.height <= b2.y || b2.y + b2.height <= b1.y) {
    return 0;
  }
  const a1 = polygonArea(p1);
  const a2 = polygonArea(p2);
  if (a1 <= 1e-6 || a2 <= 1e-6) return 0;
  let clipped: Point[] = p1;
  for (let i = 0; i < 4; i++) {
    const [ax, ay] = p2[i]!;
    const [bx, by] = p2[(i + 1) % 4]!;
    clipped = clipEdge(clipped, ax, ay, bx, by);
    if (clipped.length < 3) return 0;
  }
  const inter = polygonArea(clipped);
  return inter / Math.max(1e-9, a1 + a2 - inter);
}

/** Fraction of `targetQuad` area covered by `occluderQuad` via Sutherland-Hodgman clipping. */
export function quadCoverFrac(targetQuad: Quad, occluderQuad: Quad): number {
  const p1 = orderCwSafe(targetQuad);
  const p2 = orderCwSafe(occluderQuad);
  if (p1 === null || p2 === null) return 0;
  const b1 = quadAabb([p1[0]!, p1[1]!, p1[2]!, p1[3]!]);
  const b2 = quadAabb([p2[0]!, p2[1]!, p2[2]!, p2[3]!]);
  if (b1.x + b1.width <= b2.x || b2.x + b2.width <= b1.x || b1.y + b1.height <= b2.y || b2.y + b2.height <= b1.y) {
    return 0;
  }
  const a1 = polygonArea(p1);
  if (a1 <= 1e-6) return 0;
  let clipped: Point[] = p1;
  for (let i = 0; i < 4; i++) {
    const [ax, ay] = p2[i]!;
    const [bx, by] = p2[(i + 1) % 4]!;
    clipped = clipEdge(clipped, ax, ay, bx, by);
    if (clipped.length < 3) return 0;
  }
  return Math.max(0, Math.min(1, polygonArea(clipped) / a1));
}

/**
 * Greedy polygon NMS in descending score order with separate card and hand caps.
 * Cards suppress each other across classes up to `maxProposals`; when `handClass` is non-null,
 * hands suppress only hands up to `maxHandProposals` and never suppress or evict cards.
 */
export function quadNms(
  quads: readonly Quad[],
  scores: readonly number[],
  classes: readonly number[],
  iouThreshold: number,
  maxProposals: number,
  handClass: number | null = null,
  maxHandProposals = 16,
): number[] {
  const order = Array.from({ length: quads.length }, (_, k) => k).sort((a, b) => scores[b]! - scores[a]! || a - b);
  const keep: number[] = [];
  let cardCount = 0;
  let handCount = 0;
  for (let oi = 0; oi < order.length; oi++) {
    const i = order[oi]!;
    const isHandI = handClass !== null && classes[i] === handClass;
    if (isHandI) {
      if (handCount >= maxHandProposals) continue;
    } else if (cardCount >= maxProposals) {
      continue;
    }
    let suppressed = false;
    for (let ki = 0; ki < keep.length; ki++) {
      const j = keep[ki]!;
      const isHandJ = handClass !== null && classes[j] === handClass;
      if (isHandI !== isHandJ) continue;
      if (quadIou(quads[i]!, quads[j]!) > iouThreshold) {
        suppressed = true;
        break;
      }
    }
    if (!suppressed) {
      keep.push(i);
      if (isHandI) handCount += 1;
      else cardCount += 1;
      if (cardCount >= maxProposals && (handClass === null || handCount >= maxHandProposals)) break;
    }
  }
  return keep;
}

/**
 * Solve the 3x3 projective homography `H` (row-major, `h22 = 1`) mapping `src[k] -> dst[k]`
 * using float64 Gaussian elimination with partial pivoting (mirrors Python `solve_homography`).
 */
export function solveHomography(src: Quad, dst: Quad): Float64Array | null {
  const a: Float64Array[] = new Array(8);
  for (let k = 0; k < 4; k++) {
    const [sx, sy] = src[k]!;
    const [dx, dy] = dst[k]!;
    a[2 * k] = new Float64Array([sx, sy, 1, 0, 0, 0, -dx * sx, -dx * sy, dx]);
    a[2 * k + 1] = new Float64Array([0, 0, 0, sx, sy, 1, -dy * sx, -dy * sy, dy]);
  }
  for (let col = 0; col < 8; col++) {
    let piv = col;
    let best = Math.abs(a[col]![col]!);
    for (let row = col + 1; row < 8; row++) {
      const val = Math.abs(a[row]![col]!);
      if (val > best) {
        best = val;
        piv = row;
      }
    }
    if (best < 1e-12) return null;
    if (piv !== col) {
      const tmp = a[col]!;
      a[col] = a[piv]!;
      a[piv] = tmp;
    }
    const pivRow = a[col]!;
    const diag = pivRow[col]!;
    for (let j = col; j < 9; j++) pivRow[j] = pivRow[j]! / diag;
    for (let row = 0; row < 8; row++) {
      if (row === col) continue;
      const r = a[row]!;
      const factor = r[col]!;
      if (factor === 0) continue;
      for (let j = col; j < 9; j++) r[j] = r[j]! - factor * pivRow[j]!;
    }
  }
  return new Float64Array([
    a[0]![8]!, a[1]![8]!, a[2]![8]!,
    a[3]![8]!, a[4]![8]!, a[5]![8]!,
    a[6]![8]!, a[7]![8]!, 1,
  ]);
}

/**
 * Perspective-rectify `quad` from an RGBA frame into an `outSize x outSize` upright RGBA image.
 * Canonicalizes the quad to clockwise short-edge-first (when `isCard` is true) and bilinearly
 * samples with edge-replicate clamping. Mirrors Python `warp_quad_rgb`.
 */
export function warpQuadRgba(
  frame: Frame,
  quad: Quad,
  outSize = 224,
  isCard = true,
): { rgba: Uint8ClampedArray; width: number; height: number } {
  const fw = frame.width;
  const fh = frame.height;
  const data = frame.data;
  const rgba = new Uint8ClampedArray(outSize * outSize * 4);
  if (fw <= 0 || fh <= 0 || outSize < 1) return { rgba, width: outSize, height: outSize };

  const canon = canonicalizeQuad(quad, isCard);
  const hi = Math.max(1, outSize - 1);
  const dstSq: Quad = [
    [0, 0],
    [hi, 0],
    [hi, hi],
    [0, hi],
  ];
  let H = isConvexQuad(canon, 1) ? solveHomography(dstSq, canon) : null;
  if (H !== null) {
    const h6 = H[6]!;
    const h7 = H[7]!;
    const h8 = H[8]!;
    const d00 = h8;
    const d10 = h6 * hi + h8;
    const d11 = h6 * hi + h7 * hi + h8;
    const d01 = h7 * hi + h8;
    if (
      !(
        Number.isFinite(d00) &&
        d00 > 1e-3 &&
        Number.isFinite(d10) &&
        d10 > 1e-3 &&
        Number.isFinite(d11) &&
        d11 > 1e-3 &&
        Number.isFinite(d01) &&
        d01 > 1e-3
      )
    ) {
      H = null;
    }
  }
  if (H === null) {
    // Degenerate quad fallback: nearest sample from enclosing AABB
    const b = quadAabb(canon);
    const x0 = Math.max(0, Math.min(fw - 1, Math.floor(b.x)));
    const y0 = Math.max(0, Math.min(fh - 1, Math.floor(b.y)));
    const x1 = Math.max(x0 + 1, Math.min(fw, Math.floor(b.x + b.width)));
    const y1 = Math.max(y0 + 1, Math.min(fh, Math.floor(b.y + b.height)));
    const cw = x1 - x0;
    const ch = y1 - y0;
    for (let v = 0; v < outSize; v++) {
      const sy = y0 + Math.min(ch - 1, Math.round((v * (ch - 1)) / hi));
      for (let u = 0; u < outSize; u++) {
        const sx = x0 + Math.min(cw - 1, Math.round((u * (cw - 1)) / hi));
        const si = (sy * fw + sx) * 4;
        const di = (v * outSize + u) * 4;
        rgba[di] = data[si]!;
        rgba[di + 1] = data[si + 1]!;
        rgba[di + 2] = data[si + 2]!;
        rgba[di + 3] = 255;
      }
    }
    return { rgba, width: outSize, height: outSize };
  }

  const h0 = H[0]!;
  const h1 = H[1]!;
  const h2 = H[2]!;
  const h3 = H[3]!;
  const h4 = H[4]!;
  const h5 = H[5]!;
  const h6 = H[6]!;
  const h7 = H[7]!;
  const h8 = H[8]!;
  const maxX = fw - 1;
  const maxY = fh - 1;

  for (let v = 0; v < outSize; v++) {
    const rowOff = v * outSize;
    const h1v = h1 * v + h2;
    const h4v = h4 * v + h5;
    const h7v = h7 * v + h8;
    for (let u = 0; u < outSize; u++) {
      let denom = h6 * u + h7v;
      if (Math.abs(denom) < 1e-12) denom = 1e-12;
      let sx = (h0 * u + h1v) / denom;
      let sy = (h3 * u + h4v) / denom;
      if (sx < 0) sx = 0;
      else if (sx > maxX) sx = maxX;
      if (sy < 0) sy = 0;
      else if (sy > maxY) sy = maxY;

      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const x1 = x0 < maxX ? x0 + 1 : maxX;
      const y1 = y0 < maxY ? y0 + 1 : maxY;
      const fx = sx - x0;
      const fy = sy - y0;
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const i00 = (y0 * fw + x0) * 4;
      const i10 = (y0 * fw + x1) * 4;
      const i01 = (y1 * fw + x0) * 4;
      const i11 = (y1 * fw + x1) * 4;
      const di = (rowOff + u) * 4;

      rgba[di] = Math.floor(data[i00]! * w00 + data[i10]! * w10 + data[i01]! * w01 + data[i11]! * w11 + 0.5);
      rgba[di + 1] = Math.floor(data[i00 + 1]! * w00 + data[i10 + 1]! * w10 + data[i01 + 1]! * w01 + data[i11 + 1]! * w11 + 0.5);
      rgba[di + 2] = Math.floor(data[i00 + 2]! * w00 + data[i10 + 2]! * w10 + data[i01 + 2]! * w01 + data[i11 + 2]! * w11 + 0.5);
      rgba[di + 3] = 255;
    }
  }
  return { rgba, width: outSize, height: outSize };
}
