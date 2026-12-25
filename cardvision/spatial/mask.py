# SPDX-License-Identifier: Apache-2.0
"""Hand / occluder visibility masks for occlusion-aware ``SpatialStage`` verification.

Given a card face (AABB or 4-corner quad), its chosen orientation (0..3 CCW quarter turns), and
occluder boxes/quads (typically ``cls == 2`` hands that are guaranteed to lie physically above
the card), projects each cell center of the recognizer's spatial grid back into frame pixels
and marks occluded cells ``0.0`` and visible cells ``1.0``. Mirrors
``browser/src/spatial/mask.ts`` bit for bit.
"""

from __future__ import annotations

from collections.abc import Sequence

import numpy as np

from cardvision.detect.quad import Quad, canonicalize_quad, is_convex_quad, point_in_quad, solve_homography

DEFAULT_MIN_VISIBLE_FRACTION = 0.15

BoxTuple = tuple[float, float, float, float]  # (x, y, width, height)
OccluderGeom = tuple[BoxTuple, Quad | None]


def _boxes_overlap(a: BoxTuple, b: BoxTuple) -> bool:
    return (
        a[0] < b[0] + b[2]
        and b[0] < a[0] + a[2]
        and a[1] < b[1] + b[3]
        and b[1] < a[1] + a[3]
    )


def compute_hand_visibility_mask(
    face_box: BoxTuple,
    occluders: Sequence[OccluderGeom],
    grid_h: int,
    grid_w: int,
    *,
    face_quad: Quad | None = None,
    orientation: int = 0,
    min_visible_fraction: float = DEFAULT_MIN_VISIBLE_FRACTION,
) -> np.ndarray | None:
    """Return a tri-state ``(grid_h, grid_w)`` float32 visibility mask (``1.0`` visible, ``0.0`` occluded):

    - ``None`` when no occluder overlaps any spatial cell center (clear / unmasked);
    - an all-zeros ``(grid_h, grid_w)`` array when fewer than ``min_visible_fraction`` of cells
      remain visible (insufficient visibility -> ``SpatialStage`` abstains instead of scoring
      occluded hand pixels unmasked);
    - a mixed ``0.0``/``1.0`` array rotated by ``orientation`` CCW quarter turns otherwise.
    """
    if grid_h < 1 or grid_w < 1 or not occluders:
        return None
    ori = orientation % 4
    if ori in (1, 3) and grid_h != grid_w:
        return None
    overlapping = [occ for occ in occluders if _boxes_overlap(face_box, occ[0])]
    if not overlapping:
        return None

    homography: tuple[float, ...] | None = None
    if face_quad is not None:
        canon = canonicalize_quad(face_quad, is_card=True)
        if is_convex_quad(canon, min_area=1.0):
            try:
                cand_h = solve_homography(((0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0)), canon)
                h6, h7, h8 = cand_h[6], cand_h[7], cand_h[8]
                if all(d > 1e-3 for d in (h8, h6 + h8, h6 + h7 + h8, h7 + h8)):
                    homography = cand_h
            except ValueError:
                homography = None

    upright = np.ones((grid_h, grid_w), dtype=np.float32)
    occluded_count = 0
    fx0, fy0, fw, fh = face_box

    for r in range(grid_h):
        v = (r + 0.5) / grid_h
        for c in range(grid_w):
            u = (c + 0.5) / grid_w
            if homography is not None:
                h0, h1, h2, h3, h4, h5, h6, h7, h8 = homography
                denom = h6 * u + h7 * v + h8
                if abs(denom) < 1e-12:
                    denom = 1e-12
                px = (h0 * u + h1 * v + h2) / denom
                py = (h3 * u + h4 * v + h5) / denom
            else:
                px = fx0 + u * fw
                py = fy0 + v * fh

            for occ_box, occ_quad in overlapping:
                if occ_quad is not None:
                    hit = point_in_quad(px, py, occ_quad)
                else:
                    ox, oy, ow, oh = occ_box
                    hit = ox <= px <= ox + ow and oy <= py <= oy + oh
                if hit:
                    upright[r, c] = 0.0
                    occluded_count += 1
                    break

    total = grid_h * grid_w
    visible_count = total - occluded_count
    if occluded_count == 0:
        return None
    if (visible_count / total) < min_visible_fraction:
        return np.zeros((grid_h, grid_w), dtype=np.float32)

    if ori == 0:
        return upright
    return np.ascontiguousarray(np.rot90(upright, ori, axes=(0, 1)))
