# SPDX-License-Identifier: Apache-2.0
"""Four-corner quad geometry, Polygon NMS, and pure-NumPy projective homography warp.

A quad detector outputs four corners ``(x0, y0, x1, y1, x2, y2, x3, y3)`` per anchor alongside
its enclosing box, objectness, and class scores (13 + C columns). This module implements the
exact geometry contract shared bit-for-bit with the browser runtime
(``browser/src/detector/quad.ts``):

1. ``canonicalize_quad`` enforces clockwise winding in y-down image coordinates and, for cards,
   rolls the starting corner so ``p0 -> p1`` is always a short edge;
2. ``quad_iou`` computes exact convex-quad intersection over union via Sutherland-Hodgman
   half-plane clipping;
3. ``quad_nms`` performs greedy polygon suppression where an optional ``hand`` class never
   suppresses cards (and cards never suppress hands);
4. ``warp_quad_rgb`` solves the exact 8x8 projective homography mapping the output square
   ``[0, out_size - 1]^2`` into the canonicalized quad and bilinearly samples the frame with
   edge-replicate clamping, without any external OpenCV dependency.
"""

from __future__ import annotations

import math
from collections.abc import Sequence

import numpy as np

Point = tuple[float, float]
Quad = tuple[Point, Point, Point, Point]

QUAD_BOX_COLUMNS = 13  # cx, cy, w, h, x0, y0, x1, y1, x2, y2, x3, y3, obj
QUAD_CORNER_COLUMNS: tuple[str, ...] = ("x0", "y0", "x1", "y1", "x2", "y2", "x3", "y3")
QUAD_CLASS_NAMES: tuple[str, ...] = ("face", "back", "hand")


def _signed_area2(pts: Sequence[Point]) -> float:
    s = 0.0
    n = len(pts)
    for i in range(n):
        x1, y1 = pts[i]
        x2, y2 = pts[(i + 1) % n]
        s += x1 * y2 - x2 * y1
    return s


def polygon_area(poly: Sequence[Point]) -> float:
    """Area of a simple polygon given as a sequence of ``(x, y)`` vertices."""
    if len(poly) < 3:
        return 0.0
    return 0.5 * abs(_signed_area2(poly))


def canonicalize_quad(quad: Sequence[Sequence[float]], *, is_card: bool = True) -> Quad:
    """Return a 4-corner quad wound clockwise (y-down) and starting on a short edge for cards."""
    pts: list[Point] = [(float(quad[i][0]), float(quad[i][1])) for i in range(4)]
    if _signed_area2(pts) < 0.0:
        pts.reverse()
    if is_card:
        e01 = math.hypot(pts[1][0] - pts[0][0], pts[1][1] - pts[0][1])
        e12 = math.hypot(pts[2][0] - pts[1][0], pts[2][1] - pts[1][1])
        e23 = math.hypot(pts[3][0] - pts[2][0], pts[3][1] - pts[2][1])
        e30 = math.hypot(pts[0][0] - pts[3][0], pts[0][1] - pts[3][1])
        if (e12 + e30) < (e01 + e23):
            pts = [pts[1], pts[2], pts[3], pts[0]]
    return (pts[0], pts[1], pts[2], pts[3])


def quad_aabb(quad: Sequence[Sequence[float]]) -> tuple[float, float, float, float]:
    """Enclosing axis-aligned box ``(x, y, width, height)`` of a 4-corner quad."""
    xs = [float(p[0]) for p in quad]
    ys = [float(p[1]) for p in quad]
    x0, x1 = min(xs), max(xs)
    y0, y1 = min(ys), max(ys)
    return (x0, y0, x1 - x0, y1 - y0)


def quad_tilt_deg(quad: Sequence[Sequence[float]]) -> float:
    """Signed tilt angle in ``(-45, 45]`` degrees from the card's long edge."""
    q = canonicalize_quad(quad, is_card=True)
    dx = q[2][0] - q[1][0]
    dy = q[2][1] - q[1][1]
    deg = math.degrees(math.atan2(dy, dx))
    # Fold modulo 90 degrees into (-45, 45]
    folded = deg - 90.0 * math.ceil((deg - 45.0) / 90.0)
    return 45.0 if folded <= -45.0 else folded


def _clip_edge(
    subject: list[Point],
    ax: float,
    ay: float,
    bx: float,
    by: float,
) -> list[Point]:
    if not subject:
        return []
    ex, ey = bx - ax, by - ay

    def inside(px: float, py: float) -> bool:
        return ex * (py - ay) - ey * (px - ax) >= -1e-9

    def intersect(p1: Point, p2: Point) -> Point:
        dx, dy = p2[0] - p1[0], p2[1] - p1[1]
        denom = ex * dy - ey * dx
        if abs(denom) < 1e-12:
            return p1
        t = (ex * (p1[1] - ay) - ey * (p1[0] - ax)) / (-denom)
        t = max(0.0, min(1.0, t))
        return (p1[0] + t * dx, p1[1] + t * dy)

    out: list[Point] = []
    prev = subject[-1]
    prev_in = inside(prev[0], prev[1])
    for cur in subject:
        cur_in = inside(cur[0], cur[1])
        if cur_in:
            if not prev_in:
                out.append(intersect(prev, cur))
            out.append(cur)
        elif prev_in:
            out.append(intersect(prev, cur))
        prev, prev_in = cur, cur_in
    return out


def _ensure_cw(quad: Sequence[Sequence[float]]) -> list[Point]:
    pts = [(float(quad[i][0]), float(quad[i][1])) for i in range(4)]
    if _signed_area2(pts) < 0.0:
        pts.reverse()
    return pts


def point_in_quad(x: float, y: float, quad: Sequence[Sequence[float]]) -> bool:
    """Whether ``(x, y)`` lies inside (or on the boundary of) a convex quad."""
    pts = _ensure_cw(quad)
    for i in range(4):
        ax, ay = pts[i]
        bx, by = pts[(i + 1) % 4]
        if (bx - ax) * (y - ay) - (by - ay) * (x - ax) < -1e-6:
            return False
    return True


def quad_iou(q1: Sequence[Sequence[float]], q2: Sequence[Sequence[float]]) -> float:
    """Exact intersection over union of two convex quads via Sutherland-Hodgman clipping."""
    x1_min = min(float(p[0]) for p in q1)
    x1_max = max(float(p[0]) for p in q1)
    y1_min = min(float(p[1]) for p in q1)
    y1_max = max(float(p[1]) for p in q1)
    x2_min = min(float(p[0]) for p in q2)
    x2_max = max(float(p[0]) for p in q2)
    y2_min = min(float(p[1]) for p in q2)
    y2_max = max(float(p[1]) for p in q2)
    if x1_max <= x2_min or x2_max <= x1_min or y1_max <= y2_min or y2_max <= y1_min:
        return 0.0
    p1 = _ensure_cw(q1)
    p2 = _ensure_cw(q2)
    a1 = polygon_area(p1)
    a2 = polygon_area(p2)
    if a1 <= 1e-6 or a2 <= 1e-6:
        return 0.0
    clipped = p1
    for i in range(4):
        ax, ay = p2[i]
        bx, by = p2[(i + 1) % 4]
        clipped = _clip_edge(clipped, ax, ay, bx, by)
        if len(clipped) < 3:
            return 0.0
    inter = polygon_area(clipped)
    return float(inter / max(1e-9, a1 + a2 - inter))


def quad_nms(
    quads: np.ndarray,
    scores: np.ndarray,
    classes: np.ndarray,
    *,
    iou: float = 0.45,
    max_detections: int = 80,
    hand_class: int | None = None,
) -> list[int]:
    """Greedy polygon NMS in descending score order.

    Cards suppress each other across classes (face/back); when ``hand_class`` is given, hands
    suppress only hands and never suppress cards (and vice versa).
    """
    order = np.argsort(-np.asarray(scores, dtype=np.float32), kind="stable").tolist()
    keep: list[int] = []
    for idx in order:
        ci = int(classes[idx])
        is_hand_i = hand_class is not None and ci == hand_class
        suppressed = False
        for kept_idx in keep:
            cj = int(classes[kept_idx])
            is_hand_j = hand_class is not None and cj == hand_class
            if is_hand_i != is_hand_j:
                continue
            if quad_iou(quads[idx], quads[kept_idx]) > iou:
                suppressed = True
                break
        if not suppressed:
            keep.append(idx)
            if len(keep) >= max_detections:
                break
    return keep


def solve_homography(src: Sequence[Point], dst: Sequence[Point]) -> tuple[float, ...]:
    """Solve the 3x3 projective homography ``H`` (with ``h22 = 1``) mapping ``src[k] -> dst[k]``.

    Uses exact float64 Gaussian elimination with partial pivoting (same steps as TypeScript
    ``browser/src/detector/quad.ts#solveHomography``). Returns 9 floats in row-major order.
    """
    a = [[0.0] * 9 for _ in range(8)]
    for k in range(4):
        sx, sy = float(src[k][0]), float(src[k][1])
        dx, dy = float(dst[k][0]), float(dst[k][1])
        r0 = 2 * k
        r1 = r0 + 1
        a[r0] = [sx, sy, 1.0, 0.0, 0.0, 0.0, -dx * sx, -dx * sy, dx]
        a[r1] = [0.0, 0.0, 0.0, sx, sy, 1.0, -dy * sx, -dy * sy, dy]

    for col in range(8):
        piv = col
        best = abs(a[col][col])
        for row in range(col + 1, 8):
            val = abs(a[row][col])
            if val > best:
                best = val
                piv = row
        if best < 1e-12:
            raise ValueError("degenerate quad: singular homography")
        if piv != col:
            a[col], a[piv] = a[piv], a[col]
        diag = a[col][col]
        for j in range(col, 9):
            a[col][j] /= diag
        for row in range(8):
            if row == col:
                continue
            factor = a[row][col]
            if factor == 0.0:
                continue
            for j in range(col, 9):
                a[row][j] -= factor * a[col][j]

    return (
        a[0][8], a[1][8], a[2][8],
        a[3][8], a[4][8], a[5][8],
        a[6][8], a[7][8], 1.0,
    )


def warp_quad_rgb(
    rgb: np.ndarray,
    quad: Sequence[Sequence[float]],
    out_size: int = 224,
    *,
    is_card: bool = True,
) -> np.ndarray:
    """Perspective-rectify ``quad`` from an ``(H, W, 3)`` uint8 RGB frame to ``(out_size, out_size, 3)``.

    Canonicalizes the quad to clockwise short-edge-first (when ``is_card`` is true), maps the
    output pixel grid ``[0, out_size - 1]^2`` back into frame coordinates via the inverse
    homography, and bilinearly interpolates with edge-replicate clamping. Falls back to the
    enclosing axis-aligned crop if the quad is degenerate.
    """
    rgb = np.asarray(rgb, dtype=np.uint8)
    h, w = rgb.shape[:2]
    if h == 0 or w == 0 or out_size < 1:
        raise ValueError(f"cannot warp from frame shape {rgb.shape} to out_size={out_size}")
    canon = canonicalize_quad(quad, is_card=is_card)
    hi = float(max(1, out_size - 1))
    dst_sq: Quad = ((0.0, 0.0), (hi, 0.0), (hi, hi), (0.0, hi))
    try:
        h0, h1, h2, h3, h4, h5, h6, h7, h8 = solve_homography(dst_sq, canon)
    except ValueError:
        x0, y0, bw, bh = quad_aabb(canon)
        cx0 = max(0, min(w - 1, int(math.floor(x0))))
        cy0 = max(0, min(h - 1, int(math.floor(y0))))
        cx1 = min(w, max(cx0 + 1, int(math.floor(x0 + bw))))
        cy1 = min(h, max(cy0 + 1, int(math.floor(y0 + bh))))
        crop = rgb[cy0:cy1, cx0:cx1]
        ys = np.linspace(0, max(0, crop.shape[0] - 1), out_size).round().astype(np.int64)
        xs = np.linspace(0, max(0, crop.shape[1] - 1), out_size).round().astype(np.int64)
        return np.ascontiguousarray(crop[np.ix_(ys, xs)])

    grid = np.arange(out_size, dtype=np.float64)
    u, v = np.meshgrid(grid, grid)  # (out_size, out_size)
    denom = h6 * u + h7 * v + h8
    denom = np.where(np.abs(denom) < 1e-12, 1e-12, denom)
    sx = np.clip((h0 * u + h1 * v + h2) / denom, 0.0, float(w - 1))
    sy = np.clip((h3 * u + h4 * v + h5) / denom, 0.0, float(h - 1))

    x0 = np.floor(sx).astype(np.int64)
    y0 = np.floor(sy).astype(np.int64)
    x1 = np.minimum(x0 + 1, w - 1)
    y1 = np.minimum(y0 + 1, h - 1)
    fx = (sx - x0)[:, :, None]
    fy = (sy - y0)[:, :, None]

    c00 = rgb[y0, x0].astype(np.float64)
    c10 = rgb[y0, x1].astype(np.float64)
    c01 = rgb[y1, x0].astype(np.float64)
    c11 = rgb[y1, x1].astype(np.float64)
    top = c00 * (1.0 - fx) + c10 * fx
    bot = c01 * (1.0 - fx) + c11 * fx
    out = top * (1.0 - fy) + bot * fy
    return np.ascontiguousarray(np.clip(np.floor(out + 0.5), 0.0, 255.0).astype(np.uint8))
