# SPDX-License-Identifier: Apache-2.0
"""Layer-2 persistent tabletop board graph (``VISIBLE`` / ``MOVING`` / ``OCCLUDED_BY`` / ``REMOVED``).

Strictly additive, opt-in cross-frame tabletop tracker with:
- Pure-NumPy exact Kuhn-Munkres (Hungarian) track association (zero SciPy/OpenCV dependency).
- Z-Stack Appearance Gate (a cleanly accepted different card landing on top of a locked card
  pushes the buried track to ``OCCLUDED_BY`` instead of overwriting it).
- Z-Unstack Cycle Resolver (unstacking cleanly breaks stale/mutual occlusion links and
  re-attaches revealed cards back to their original locked tracks).
- Motion/fidgeting debounce (``MOVING`` freezes belief accumulation) and seek-discontinuity reset.
- Bounded live-broadcast memory by default (``record_history=False``) and opt-in offline
  bidirectional VOD propagation (``record_history=True`` -> ``consolidate_bidirectional()``).

Mirrors ``browser/src/board-graph.ts`` with identical state transitions and JSON schema.
"""

from __future__ import annotations

import math
from collections import defaultdict
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal

import numpy as np

from cardvision.detect.quad import Quad, quad_cover_frac, quad_tilt_deg

BoardTrackState = Literal["TENTATIVE", "VISIBLE", "MOVING", "OCCLUDED_BY", "MISSING", "REMOVED"]
TrackProvenance = Literal["observed", "carried", "backfilled"]

DETECTOR_HAND_CLASS = 2
DEFAULT_DISCONTINUITY_FORWARD_SEC = 5.0
_ASSIGN_INF = 1e6
_MAX_ASSIGN_COST = 1.15
_LUMA_MAX_W = 160
_LUMA_MAX_H = 90
_QUAL_GRID = 32
_REF_STEP_DT_SEC = 0.2


def box_iou(a: tuple[float, float, float, float], b: tuple[float, float, float, float]) -> float:
    """Intersection over union of two ``(x, y, w, h)`` boxes."""
    ax0, ay0, aw, ah = a
    bx0, by0, bw, bh = b
    ix0 = max(ax0, bx0)
    iy0 = max(ay0, by0)
    ix1 = min(ax0 + aw, bx0 + bw)
    iy1 = min(ay0 + ah, by0 + bh)
    inter = max(0.0, ix1 - ix0) * max(0.0, iy1 - iy0)
    union = max(1e-6, aw * ah + bw * bh - inter)
    return float(inter / union)


def box_cover_frac(target: tuple[float, float, float, float], occluder: tuple[float, float, float, float]) -> float:
    """Fraction of ``target`` area covered by ``occluder``."""
    tx0, ty0, tw, th = target
    ox0, oy0, ow, oh = occluder
    ix0 = max(tx0, ox0)
    iy0 = max(ty0, oy0)
    ix1 = min(tx0 + tw, ox0 + ow)
    iy1 = min(ty0 + th, oy0 + oh)
    inter = max(0.0, ix1 - ix0) * max(0.0, iy1 - iy0)
    return float(inter / max(1e-6, tw * th))


def box_center(box: tuple[float, float, float, float]) -> tuple[float, float]:
    return (box[0] + 0.5 * box[2], box[1] + 0.5 * box[3])


def _cover_frac(
    target_box: tuple[float, float, float, float],
    occluder_box: tuple[float, float, float, float],
    target_quad: Quad | None = None,
    occluder_quad: Quad | None = None,
) -> float:
    """Polygon cover fraction when both quads are present, else AABB cover fraction."""
    if target_quad is not None and occluder_quad is not None:
        return quad_cover_frac(target_quad, occluder_quad)
    return box_cover_frac(target_box, occluder_box)


def solve_gated_assignment(
    cost: Sequence[Sequence[float]],
    max_cost: float = _MAX_ASSIGN_COST,
) -> list[tuple[int, int]]:
    """Minimum-cost gated assignment padded with per-row unmatched dummy columns at ``max_cost``.

    Padding prevents an infeasible or high-cost edge (``>= max_cost``) on one track from forcing
    a feasible match on another track to be stolen or dropped. Matches
    ``browser/src/board-graph.ts#solveGatedAssignment``.
    """
    n_rows = len(cost)
    if n_rows == 0:
        return []
    n_cols = len(cost[0])
    if n_cols == 0:
        return []
    padded: list[list[float]] = []
    for r in range(n_rows):
        row = [float(cost[r][c]) if float(cost[r][c]) < max_cost else _ASSIGN_INF for c in range(n_cols)]
        row.extend(_ASSIGN_INF for _ in range(n_rows))
        row[n_cols + r] = float(max_cost)
        padded.append(row)
    return [(r, c) for r, c in solve_assignment(padded) if c < n_cols and float(cost[r][c]) < max_cost]


def solve_assignment(cost: Sequence[Sequence[float]]) -> list[tuple[int, int]]:
    """Exact minimum-cost rectangular assignment (Kuhn-Munkres / Jonker-Volgenant potentials).

    Pure stdlib implementation matching ``browser/src/board-graph.ts#solveAssignment``.
    """
    n_rows = len(cost)
    if n_rows == 0:
        return []
    n_cols = len(cost[0])
    if n_cols == 0:
        return []
    transposed = n_rows > n_cols
    if transposed:
        mat = [[float(cost[r][c]) for r in range(n_rows)] for c in range(n_cols)]
        rows, cols = n_cols, n_rows
    else:
        mat = [[float(cost[r][c]) for c in range(n_cols)] for r in range(n_rows)]
        rows, cols = n_rows, n_cols

    u = [0.0] * (rows + 1)
    v = [0.0] * (cols + 1)
    p = [0] * (cols + 1)
    way = [0] * (cols + 1)

    for i in range(1, rows + 1):
        p[0] = i
        j0 = 0
        minv = [float("inf")] * (cols + 1)
        used = [False] * (cols + 1)
        while True:
            used[j0] = True
            i0 = p[j0]
            delta = float("inf")
            j1 = 0
            row_i0 = mat[i0 - 1]
            for j in range(1, cols + 1):
                if not used[j]:
                    cur = row_i0[j - 1] - u[i0] - v[j]
                    if cur < minv[j]:
                        minv[j] = cur
                        way[j] = j0
                    if minv[j] < delta:
                        delta = minv[j]
                        j1 = j
            for j in range(cols + 1):
                if used[j]:
                    u[p[j]] += delta
                    v[j] -= delta
                else:
                    minv[j] -= delta
            j0 = j1
            if p[j0] == 0:
                break
        while True:
            j1 = way[j0]
            p[j0] = p[j1]
            j0 = j1
            if j0 == 0:
                break

    pairs: list[tuple[int, int]] = []
    for j in range(1, cols + 1):
        if p[j] > 0:
            r, c = p[j] - 1, j - 1
            pairs.append((c, r) if transposed else (r, c))
    pairs.sort()
    return pairs


@dataclass(frozen=True)
class _LumaImage:
    width: int
    height: int
    src_width: int
    src_height: int
    data: np.ndarray


def _rgb_to_luma(rgb: np.ndarray) -> _LumaImage:
    """Downsample ``(H, W, 3)`` RGB into at most ``160x90`` float32 luma (0..255)."""
    arr = np.asarray(rgb, dtype=np.float32)
    src_h, src_w = int(arr.shape[0]), int(arr.shape[1])
    dw = min(src_w, _LUMA_MAX_W)
    dh = min(src_h, _LUMA_MAX_H)
    if dw <= 0 or dh <= 0:
        return _LumaImage(0, 0, src_w, src_h, np.zeros((0, 0), dtype=np.float32))
    ys = (np.arange(dh) * src_h) // dh
    xs = (np.arange(dw) * src_w) // dw
    sub = arr[np.ix_(ys, xs)]
    if sub.ndim == 2:
        data = sub.astype(np.float32, copy=True)
    else:
        data = (0.299 * sub[:, :, 0] + 0.587 * sub[:, :, 1] + 0.114 * sub[:, :, 2]).astype(np.float32)
    return _LumaImage(dw, dh, src_w, src_h, data)


def _luma_bounds(box: tuple[float, float, float, float], luma: _LumaImage) -> tuple[int, int, int, int]:
    sx = luma.width / max(1, luma.src_width)
    sy = luma.height / max(1, luma.src_height)
    x0 = max(0, min(luma.width, int(round(box[0] * sx))))
    y0 = max(0, min(luma.height, int(round(box[1] * sy))))
    x1 = max(0, min(luma.width, int(round((box[0] + box[2]) * sx))))
    y1 = max(0, min(luma.height, int(round((box[1] + box[3]) * sy))))
    return x0, y0, x1, y1


def _box_motion_luma(
    box: tuple[float, float, float, float],
    prev_luma: _LumaImage | None,
    cur_luma: _LumaImage | None,
) -> float:
    if (
        prev_luma is None
        or cur_luma is None
        or prev_luma.width != cur_luma.width
        or prev_luma.height != cur_luma.height
        or cur_luma.width <= 0
        or cur_luma.height <= 0
    ):
        return 0.0
    x0, y0, x1, y1 = _luma_bounds(box, cur_luma)
    if x1 <= x0 or y1 <= y0:
        return 0.0
    return float(np.abs(cur_luma.data[y0:y1, x0:x1] - prev_luma.data[y0:y1, x0:x1]).mean())


def _box_thumb_8x8(box: tuple[float, float, float, float], luma: _LumaImage | None) -> np.ndarray | None:
    if luma is None or luma.width <= 0 or luma.height <= 0:
        return None
    x0, y0, x1, y1 = _luma_bounds(box, luma)
    if x1 <= x0 or y1 <= y0:
        return None
    roi = luma.data[y0:y1, x0:x1]
    rh, rw = roi.shape
    ys = np.minimum(rh - 1, (np.arange(8) * rh) // 8)
    xs = np.minimum(rw - 1, (np.arange(8) * rw) // 8)
    return roi[np.ix_(ys, xs)].astype(np.float32, copy=True)


def _box_image_quality(
    box: tuple[float, float, float, float],
    frame_rgb: np.ndarray | None,
) -> tuple[float, float, float]:
    """Compute ``(glare_frac, sharpness, haze_contrast)`` inside ``box`` via pure NumPy array math.

    Uses a deterministic ``32x32`` nearest-sampled grid matching
    ``browser/src/board-graph.ts#boxImageQuality`` with zero OpenCV dependency.
    """
    if frame_rgb is None or frame_rgb.ndim < 2:
        return 0.0, 1.0, 1.0
    src_h, src_w = int(frame_rgb.shape[0]), int(frame_rgb.shape[1])
    if src_h <= 0 or src_w <= 0:
        return 0.0, 1.0, 1.0
    x0 = max(0, min(src_w - 1, int(math.floor(box[0]))))
    y0 = max(0, min(src_h - 1, int(math.floor(box[1]))))
    x1 = max(x0 + 1, min(src_w, int(math.ceil(box[0] + box[2]))))
    y1 = max(y0 + 1, min(src_h, int(math.ceil(box[1] + box[3]))))
    rw, rh = x1 - x0, y1 - y0
    if rw < 4 or rh < 4:
        return 0.0, 1.0, 1.0

    ys = y0 + (np.arange(_QUAL_GRID) * rh) // _QUAL_GRID
    xs = x0 + (np.arange(_QUAL_GRID) * rw) // _QUAL_GRID
    sub = np.asarray(frame_rgb[np.ix_(ys, xs)], dtype=np.float64)
    if sub.ndim == 2:
        luma = sub
        sat = np.zeros_like(luma)
    else:
        r, g, b = sub[:, :, 0], sub[:, :, 1], sub[:, :, 2]
        luma = 0.299 * r + 0.587 * g + 0.114 * b
        sat = np.maximum(np.maximum(r, g), b) - np.minimum(np.minimum(r, g), b)

    glare_frac = float(np.mean((luma >= 225.0) & (sat <= 45.0)))
    lap = (
        luma[:-2, 1:-1] + luma[2:, 1:-1] + luma[1:-1, :-2] + luma[1:-1, 2:]
        - 4.0 * luma[1:-1, 1:-1]
    )
    lap_var = float(np.var(lap))
    sharpness = float(1.0 - math.exp(-lap_var / 250.0))
    flat = np.sort(luma.reshape(-1))
    n_pix = int(flat.size)
    p10 = float(flat[int(math.floor(0.10 * (n_pix - 1)))])
    p90 = float(flat[int(math.floor(0.90 * (n_pix - 1)))])
    haze_contrast = float(max(0.0, min(1.0, (p90 - p10) / 255.0)))
    return glare_frac, sharpness, haze_contrast


@dataclass(frozen=True)
class BoardCandidate:
    """One ranked recognition candidate attached to a ``BoardObservation``."""

    identity: str
    card_id: str
    name: str | None
    similarity: float
    prior_boost: float = 0.0


@dataclass(frozen=True)
class BoardObservation:
    """Single-frame detection + recognition + physical-context observation."""

    det_index: int
    box: tuple[float, float, float, float]
    det_score: float
    cls: int = 0  # 0 = face, 1 = back, 2 = hand
    quad: Quad | None = None
    tilt_deg: float | None = None
    orientation: int | None = None
    top_candidates: tuple[BoardCandidate, ...] = ()
    top1_sim: float = 0.0
    margin: float = 0.0
    raw_accepted: bool = False
    embedding: np.ndarray | None = None
    overlap_frac: float | None = None
    overlap_det_indices: tuple[int, ...] | None = None
    glare_frac: float | None = None
    sharpness: float | None = None
    haze_contrast: float | None = None
    motion_score: float | None = None
    quality_score: float | None = None
    used_spatial_escalation: bool = False


@dataclass(frozen=True)
class ZonePrior:
    """Layer-3 spatial zone soft prior (e.g. player seat decklist, battlefield/rune strip).

    ``rect`` is normalized ``(x0, y0, x1, y1)`` in ``[0, 1]`` frame coordinates. Any card whose
    box center falls inside ``rect`` receives ``+boost`` for identities in ``identities`` (and
    optional ``-offlist_penalty`` for other identities) before BoardGraph belief ranking.
    """

    name: str
    rect: tuple[float, float, float, float]
    identities: frozenset[str] = field(default_factory=frozenset)
    boost: float = 0.05
    offlist_penalty: float = 0.0

    def __post_init__(self) -> None:
        if not isinstance(self.identities, frozenset):
            object.__setattr__(self, "identities", frozenset(self.identities))
        if len(self.rect) != 4:
            raise ValueError(f"ZonePrior.rect must be (x0, y0, x1, y1), got {self.rect!r}")
        x0, y0, x1, y1 = (float(v) for v in self.rect)
        if x1 <= x0 or y1 <= y0:
            raise ValueError(f"ZonePrior.rect has empty area: {self.rect!r}")
        object.__setattr__(self, "rect", (x0, y0, x1, y1))


@dataclass(frozen=True)
class BoardGraphConfig:
    """Tunable parameters for ``BoardGraph`` (matching ``browser/src/board-graph.ts``)."""

    tau_single: float = 0.62
    delta_single: float = 0.05
    fast_lock_max_glare: float = 0.03
    fast_lock_min_sharpness: float = 0.55
    fast_lock_min_haze: float = 0.35
    tau_consensus: float = 0.56
    delta_consensus: float = 0.055
    min_consensus_obs: int = 3
    pool_quality_power: float = 3.0
    pool_top_k: int = 20
    pool_missing_floor: float = 0.38
    min_pool_weight: float = 0.05
    move_vel_frac: float = 0.14
    motion_hand_thresh: float = 11.0
    hand_cover_thresh: float = 0.15
    settle_frames_needed: int = 2
    partial_occ_thresh: float = 0.28
    buried_cover_thresh: float = 0.22
    max_card_occluded_sec: float = 25.0
    replacement_clear_sec: float = 3.0
    max_hand_occluded_sec: float = 5.0
    empty_remove_sec: float = 1.4
    blink_max_sec: float = 2.0
    patch_still_thresh: float = 18.0
    match_memory_boost: float = 0.04
    decklist_identities: frozenset[str] | tuple[str, ...] | None = None
    decklist_boost: float = 0.05
    decklist_offlist_penalty: float = 0.0
    zone_priors: tuple[ZonePrior, ...] = ()
    prior_ambiguity_gated: bool = True
    max_total_prior_boost: float = 0.06
    min_raw_sim_for_lock: float = 0.54
    include_backs: bool = False
    clear_match_seen_on_discontinuity: bool = True
    discontinuity_forward_sec: float = DEFAULT_DISCONTINUITY_FORWARD_SEC
    record_history: bool = False
    max_removed_tracks: int = 256

    def __post_init__(self) -> None:
        if self.max_removed_tracks < 0:
            raise ValueError(f"max_removed_tracks must be >= 0, got {self.max_removed_tracks}")
        if self.pool_top_k < 1:
            raise ValueError(f"pool_top_k must be >= 1, got {self.pool_top_k}")
        if self.pool_quality_power < 0.0:
            raise ValueError(f"pool_quality_power must be >= 0, got {self.pool_quality_power}")


@dataclass
class TrackSnapshot:
    """Per-frame state snapshot of one physical tabletop track (JSON-aligned with TS)."""

    frame_index: int
    t_sec: float
    track_id: str
    state: BoardTrackState
    box: tuple[float, float, float, float]
    occluded_by: tuple[str, ...]
    locked_card_id: str | None
    locked_name: str | None
    locked_identity: str | None
    lock_confidence: float
    confirmed: bool
    moving_debounced: bool
    raw_top_id: str | None
    raw_top_name: str | None
    raw_accepted: bool
    quality_score: float
    overlap_frac: float
    motion_score: float
    propagated_backward: bool = False
    det_index: int | None = None
    cls: int = 0
    quad: Quad | None = None
    provenance: TrackProvenance = "observed"
    occluded_by_track_ids: tuple[str, ...] = ()
    occlusion_reasons: tuple[str, ...] = ()
    raw_confidence: float = 0.0

    def to_json(self) -> dict[str, Any]:
        return {
            "schemaVersion": 1,
            "frameIndex": self.frame_index,
            "tSec": round(self.t_sec, 4),
            "trackId": self.track_id,
            "cls": self.cls,
            "state": self.state,
            "provenance": self.provenance,
            "box": [round(v, 3) for v in self.box],
            "quad": [[round(float(x), 3), round(float(y), 3)] for x, y in self.quad] if self.quad is not None else None,
            "occludedBy": list(self.occluded_by),
            "occludedByTrackIds": list(self.occluded_by_track_ids),
            "occlusionReasons": list(self.occlusion_reasons),
            "lockedCardId": self.locked_card_id,
            "lockedName": self.locked_name,
            "lockedIdentity": self.locked_identity,
            "lockConfidence": round(self.lock_confidence, 4),
            "rawConfidence": round(self.raw_confidence, 4),
            "confirmed": self.confirmed,
            "movingDebounced": self.moving_debounced,
            "rawTopId": self.raw_top_id,
            "rawTopName": self.raw_top_name,
            "rawAccepted": self.raw_accepted,
            "qualityScore": round(self.quality_score, 3),
            "overlapFrac": round(self.overlap_frac, 3),
            "motionScore": round(self.motion_score, 2),
            "propagatedBackward": self.propagated_backward,
            "detIndex": self.det_index,
        }


@dataclass(frozen=True)
class BoardStepResult:
    """Output of a single causal ``BoardGraph.step(...)`` call."""

    frame_index: int
    t_sec: float
    discontinuity: bool
    tracks: tuple[TrackSnapshot, ...]
    by_det_index: Mapping[int, TrackSnapshot]

    def to_json(self) -> dict[str, Any]:
        return {
            "frameIndex": self.frame_index,
            "tSec": round(self.t_sec, 4),
            "discontinuity": self.discontinuity,
            "tracks": [t.to_json() for t in self.tracks],
        }


@dataclass
class _ResolvedObs:
    obs: BoardObservation
    overlap_frac: float
    overlap_det_indices: tuple[int, ...]
    hand_cover_frac: float
    glare_frac: float
    sharpness: float
    haze_contrast: float
    motion_score: float
    quality_score: float


@dataclass
class _BoardTrack:
    num_id: int
    track_id: str
    created_frame: int
    created_t: float
    box: tuple[float, float, float, float]
    settled_box: tuple[float, float, float, float]
    cls: int
    quad: Quad | None = None
    settled_quad: Quad | None = None
    state: BoardTrackState = "TENTATIVE"
    occluded_by: list[str] = field(default_factory=list)
    occluded_by_track_ids: list[str] = field(default_factory=list)
    occlusion_reasons: list[str] = field(default_factory=list)
    age_frames: int = 1
    seen_frames: int = 1
    settled_streak: int = 0
    miss_frames: int = 0
    last_seen_frame: int = 0
    last_seen_t: float = 0.0
    occluded_since_t: float | None = None
    empty_since_t: float | None = None
    appearance_ema: np.ndarray | None = None
    settled_thumb: np.ndarray | None = None
    pool_score_num: dict[str, float] = field(default_factory=dict)
    pool_raw_max_sim: dict[str, float] = field(default_factory=dict)
    pool_meta: dict[str, tuple[str, str | None]] = field(default_factory=dict)
    pool_total_w: float = 0.0
    pool_used_prior: bool = False
    settled_obs_count: int = 0
    locked_identity: str | None = None
    locked_card_id: str | None = None
    locked_name: str | None = None
    lock_confidence: float = 0.0
    challenger_identity: str | None = None
    challenger_streak: int = 0
    challenger_since_t: float | None = None
    flip_epoch: int = 0
    unstacked_above: set[str] = field(default_factory=set)
    history: list[TrackSnapshot] = field(default_factory=list)
    history_epochs: list[int] = field(default_factory=list)


def observations_from_frame_result(
    result: Any,
    *,
    identities: Mapping[str, str] | None = None,
) -> list[BoardObservation]:
    """Build ``BoardObservation`` entries from a ``cardvision.infer.pipeline.FrameResult``."""
    out: list[BoardObservation] = []
    for card in result.cards:
        rec = card.recognition
        cands: list[BoardCandidate] = []
        top1_sim = 0.0
        margin = 0.0
        raw_acc = False
        used_spatial = False
        orientation: int | None = None
        if rec is not None:
            top1_sim = float(rec.similarity)
            margin = float(rec.margin)
            raw_acc = bool(rec.accepted)
            used_spatial = rec.geometric is not None
            orientation = int(rec.orientation) if getattr(rec, "orientation", None) is not None else None
            if rec.top_k:
                for cand in rec.top_k:
                    ident = identities.get(cand.card_id, cand.card_id) if identities else cand.card_id
                    boost_d = float(getattr(cand, "boost_delta", None) or 0.0)
                    cands.append(
                        BoardCandidate(
                            identity=ident,
                            card_id=cand.card_id,
                            name=cand.name,
                            similarity=float(cand.similarity),
                            prior_boost=boost_d,
                        )
                    )
            elif rec.top_id:
                ident = identities.get(rec.top_id, rec.top_id) if identities else rec.top_id
                cands.append(BoardCandidate(identity=ident, card_id=rec.top_id, name=rec.top_name, similarity=top1_sim))
        quad = getattr(card, "quad", None)
        tilt = quad_tilt_deg(quad) if quad is not None else None
        out.append(
            BoardObservation(
                det_index=int(card.index),
                box=tuple(float(v) for v in card.box),  # type: ignore[arg-type]
                det_score=float(card.score),
                cls=int(card.cls),
                quad=quad,
                tilt_deg=tilt,
                orientation=orientation,
                top_candidates=tuple(cands),
                top1_sim=top1_sim,
                margin=margin,
                raw_accepted=raw_acc,
                used_spatial_escalation=used_spatial,
            )
        )
    return out


class BoardGraph:
    """Layer-2 persistent tabletop board graph (causal online + opt-in bidirectional VOD)."""

    def __init__(self, config: BoardGraphConfig | None = None) -> None:
        self.config = config or BoardGraphConfig()
        self._tracks: dict[int, _BoardTrack] = {}
        self._next_id = 1
        self._frame_index = 0
        self._last_t: float | None = None
        self._prev_luma: _LumaImage | None = None
        self._match_seen: set[str] = set()
        self._decklist_identities: frozenset[str] = (
            frozenset(self.config.decklist_identities) if self.config.decklist_identities else frozenset()
        )
        self._decklist_boost: float = float(self.config.decklist_boost)
        self._decklist_offlist_penalty: float = float(self.config.decklist_offlist_penalty)
        self._zone_priors: tuple[ZonePrior, ...] = tuple(self.config.zone_priors)
        # Opt-in narrow-tag auto-archetype prior (disabled until set_archetype_catalog is called)
        self._arch_tag_to_idents: dict[str, frozenset[str]] = {}
        self._arch_ident_to_tags: dict[str, tuple[str, ...]] = {}
        self._arch_boost: float = 0.04
        self._arch_min_seeds: int = 2
        self._arch_max_active: int = 2
        self._arch_clean_tau: float = 0.68
        self._arch_clean_delta: float = 0.08
        self._arch_votes: dict[str, int] = {}
        self._arch_seeded_tracks: set[int] = set()
        self._removed_order: list[int] = []
        # Opt-in VOD buffers (strictly empty when record_history=False)
        self._frame_all_boxes: dict[int, list[tuple[tuple[float, float, float, float], Quad | None, str]]] = {}
        self._frame_times: dict[int, float] = {}
        self._discontinuity_frames: set[int] = set()

    def set_decklist_prior(
        self,
        identities: Sequence[str] | frozenset[str] | set[str] | None,
        *,
        boost: float | None = None,
        offlist_penalty: float | None = None,
    ) -> None:
        """Hot-swap the Layer-3 decklist soft prior (e.g. when a streamer shares/changes deck)."""
        self._decklist_identities = frozenset(identities) if identities else frozenset()
        if boost is not None:
            self._decklist_boost = float(boost)
        if offlist_penalty is not None:
            self._decklist_offlist_penalty = float(offlist_penalty)

    def set_zone_priors(self, priors: Sequence[ZonePrior]) -> None:
        """Hot-swap Layer-3 spatial zone soft priors."""
        self._zone_priors = tuple(priors)

    def set_archetype_catalog(
        self,
        tag_to_identities: Mapping[str, Sequence[str] | frozenset[str] | set[str]] | None,
        *,
        bank_size: int,
        boost: float = 0.04,
        max_tag_frac: float = 0.02,
        min_clean_seeds: int = 2,
        max_active_tags: int = 2,
        clean_seed_tau: float = 0.68,
        clean_seed_delta: float = 0.08,
    ) -> None:
        """Enable opt-in narrow-tag auto-inferred archetype priors (zero user decklist).

        Tags covering more than ``max_tag_frac * bank_size`` identities (such as broad colors or
        factions) are excluded automatically so broad tags cannot hijack rogue/tech cards. Only
        tracks locked cleanly without any prior boost may cast archetype votes.
        """
        self._arch_tag_to_idents = {}
        self._arch_ident_to_tags = {}
        self._arch_votes.clear()
        self._arch_seeded_tracks.clear()
        if not tag_to_identities or bank_size <= 0:
            return
        max_cards = max(1, int(math.floor(max_tag_frac * bank_size)))
        ident_tags: dict[str, list[str]] = defaultdict(list)
        for tag, idents in tag_to_identities.items():
            fset = frozenset(idents)
            if 0 < len(fset) <= max_cards:
                self._arch_tag_to_idents[tag] = fset
                for ident in fset:
                    ident_tags[ident].append(tag)
        self._arch_ident_to_tags = {k: tuple(sorted(v)) for k, v in ident_tags.items()}
        self._arch_boost = float(boost)
        self._arch_min_seeds = max(1, int(min_clean_seeds))
        self._arch_max_active = max(1, int(max_active_tags))
        self._arch_clean_tau = float(clean_seed_tau)
        self._arch_clean_delta = float(clean_seed_delta)

    def _active_archetype_identities(self) -> set[str]:
        if not self._arch_votes or self._arch_boost <= 0.0:
            return set()
        ranked = sorted(
            ((cnt, tag) for tag, cnt in self._arch_votes.items() if cnt >= self._arch_min_seeds),
            key=lambda kv: (-kv[0], kv[1]),
        )
        out: set[str] = set()
        for _, tag in ranked[: self._arch_max_active]:
            out.update(self._arch_tag_to_idents.get(tag, ()))
        return out

    def _record_archetype_seed(self, track_num_id: int, identity: str, raw_sim: float, raw_margin: float, used_prior: bool) -> None:
        if used_prior or not self._arch_ident_to_tags or track_num_id in self._arch_seeded_tracks:
            return
        if raw_sim < self._arch_clean_tau or raw_margin < self._arch_clean_delta:
            return
        tags = self._arch_ident_to_tags.get(identity)
        if not tags:
            return
        self._arch_seeded_tracks.add(track_num_id)
        for tag in tags:
            self._arch_votes[tag] = self._arch_votes.get(tag, 0) + 1

    def reset_match_memory(self) -> None:
        """Clear accumulated match-seen and archetype prior state without dropping active tracks."""
        self._match_seen.clear()
        self._arch_votes.clear()
        self._arch_seeded_tracks.clear()

    def reset(self) -> None:
        """Clear all live tracks, match memory, and recorded VOD history."""
        self._tracks.clear()
        self._next_id = 1
        self._frame_index = 0
        self._last_t = None
        self._prev_luma = None
        self._match_seen.clear()
        self._arch_votes.clear()
        self._arch_seeded_tracks.clear()
        self._removed_order.clear()
        self._frame_all_boxes.clear()
        self._frame_times.clear()
        self._discontinuity_frames.clear()

    def _is_discontinuity(self, t_sec: float) -> bool:
        if self._last_t is None:
            return False
        return t_sec < self._last_t or (t_sec - self._last_t) > self.config.discontinuity_forward_sec

    def _mark_removed(self, tr: _BoardTrack) -> None:
        if tr.state == "REMOVED":
            return
        tr.state = "REMOVED"
        tr.occluded_by = []
        tr.occluded_by_track_ids = []
        tr.occlusion_reasons = []
        if not self.config.record_history:
            self._removed_order.append(tr.num_id)
            while len(self._removed_order) > self.config.max_removed_tracks:
                old_id = self._removed_order.pop(0)
                self._tracks.pop(old_id, None)

    def _apply_match_prior(
        self,
        ro: _ResolvedObs,
        frame_size: tuple[int, int] | None = None,
    ) -> tuple[list[BoardCandidate], float, float, float, float, bool]:
        obs = ro.obs
        if not obs.top_candidates:
            return [], 0.0, 0.0, 0.0, 0.0, False
        raw_by_ident: dict[str, float] = {}
        has_upstream_boost = False
        for c in obs.top_candidates:
            eb = max(0.0, float(c.prior_boost))
            if eb > 0.0:
                has_upstream_boost = True
            raw_s = float(c.similarity) - eb
            if c.identity not in raw_by_ident or raw_s > raw_by_ident[c.identity]:
                raw_by_ident[c.identity] = raw_s
        raw_ranked = sorted(raw_by_ident.items(), key=lambda kv: (-kv[1], kv[0]))
        raw_top1_ident, raw_top1_sim = raw_ranked[0]
        raw_rival = raw_ranked[1][1] if len(raw_ranked) > 1 else (raw_top1_sim - float(obs.margin))
        raw_margin = float(raw_top1_sim - raw_rival)

        max_boost = max(0.0, float(self.config.max_total_prior_boost))
        # Clamp any upstream boost (e.g. Recognizer allowlistMode="boost") to max_total_prior_boost
        base_cands = [
            BoardCandidate(
                identity=c.identity,
                card_id=c.card_id,
                name=c.name,
                similarity=(float(c.similarity) - max(0.0, float(c.prior_boost)))
                + min(max_boost, max(0.0, float(c.prior_boost))),
                prior_boost=min(max_boost, max(0.0, float(c.prior_boost))),
            )
            if c.prior_boost > 0.0
            else c
            for c in obs.top_candidates
        ]

        # Ambiguity gate: never let a prior override an already cleanly-accepted observation
        # (prevents in-deck lookalikes from hijacking off-list / tech cards).
        raw_clean = bool(
            (not has_upstream_boost and obs.raw_accepted)
            or (raw_top1_sim >= self.config.tau_single and raw_margin >= self.config.delta_single)
        )
        if self.config.prior_ambiguity_gated and raw_clean:
            if not has_upstream_boost:
                return list(obs.top_candidates), float(obs.top1_sim), float(obs.margin), raw_top1_sim, raw_margin, False
            # Strip upstream boost on a clean unboosted accept so an off-list card stays unhijacked
            unboosted = sorted(
                (
                    BoardCandidate(
                        identity=c.identity,
                        card_id=c.card_id,
                        name=c.name,
                        similarity=float(c.similarity) - max(0.0, float(c.prior_boost)),
                        prior_boost=0.0,
                    )
                    for c in obs.top_candidates
                ),
                key=lambda c: (-c.similarity, c.identity),
            )
            return unboosted, raw_top1_sim, raw_margin, raw_top1_sim, raw_margin, False

        ambiguous = (
            ro.overlap_frac >= 0.15
            or ro.glare_frac >= 0.12
            or raw_margin < 0.06
        )
        mem_boost = self.config.match_memory_boost if (ambiguous and self._match_seen) else 0.0
        has_deck = bool(self._decklist_identities) and (self._decklist_boost != 0.0 or self._decklist_offlist_penalty != 0.0)
        active_zones: list[ZonePrior] = []
        if self._zone_priors and frame_size is not None and frame_size[0] > 0 and frame_size[1] > 0:
            cx, cy = box_center(obs.box)
            nx = cx / float(frame_size[0])
            ny = cy / float(frame_size[1])
            for zp in self._zone_priors:
                if zp.rect[0] <= nx <= zp.rect[2] and zp.rect[1] <= ny <= zp.rect[3]:
                    active_zones.append(zp)
        arch_idents = self._active_archetype_identities()

        if mem_boost <= 0.0 and not has_deck and not active_zones and not arch_idents:
            if not has_upstream_boost:
                return list(obs.top_candidates), float(obs.top1_sim), float(obs.margin), raw_top1_sim, raw_margin, False
            base_cands.sort(key=lambda c: (-c.similarity, c.identity))
            top1_b = base_cands[0]
            rival_b = next((c.similarity for c in base_cands[1:] if c.identity != top1_b.identity), top1_b.similarity - raw_margin)
            top1_raw_b = raw_by_ident.get(top1_b.identity, raw_top1_sim)
            return base_cands, float(top1_b.similarity), float(top1_b.similarity - rival_b), top1_raw_b, raw_margin, True

        adj: list[BoardCandidate] = []
        applied_any = has_upstream_boost
        for c in base_cands:
            existing = max(0.0, float(c.prior_boost))
            delta = 0.0
            if mem_boost > 0.0 and c.identity in self._match_seen:
                delta += mem_boost
            if has_deck:
                delta += self._decklist_boost if c.identity in self._decklist_identities else -self._decklist_offlist_penalty
            for zp in active_zones:
                delta += zp.boost if c.identity in zp.identities else -zp.offlist_penalty
            if arch_idents and c.identity in arch_idents:
                delta += self._arch_boost
            if delta > 0.0:
                delta = min(delta, max(0.0, max_boost - existing))
            if delta != 0.0:
                applied_any = True
            adj.append(
                BoardCandidate(
                    identity=c.identity,
                    card_id=c.card_id,
                    name=c.name,
                    similarity=c.similarity + delta,
                    prior_boost=max(0.0, existing + delta),
                )
            )
        adj.sort(key=lambda c: (-c.similarity, c.identity))
        top1 = adj[0]
        rival = next((c.similarity for c in adj[1:] if c.identity != top1.identity), top1.similarity - raw_margin)
        top1_raw = raw_by_ident.get(top1.identity, raw_top1_sim)
        return adj, float(top1.similarity), float(top1.similarity - rival), top1_raw, raw_margin, applied_any

    def _update_belief(
        self,
        tr: _BoardTrack,
        ro: _ResolvedObs,
        t_sec: float,
        frame_size: tuple[int, int] | None = None,
        newly_seen: set[str] | None = None,
    ) -> None:
        obs = ro.obs
        if tr.cls != 0 or not obs.top_candidates:
            return
        cands, top1_s, margin, top1_raw, raw_margin, used_prior = self._apply_match_prior(ro, frame_size)
        top1 = cands[0]

        if tr.locked_identity is not None and top1.identity != tr.locked_identity:
            app_cos = (
                float(np.dot(obs.embedding, tr.appearance_ema))
                if (obs.embedding is not None and tr.appearance_ema is not None)
                else 0.0
            )
            strong_visual = (
                ro.quality_score >= 0.55
                and ro.overlap_frac < 0.18
                and top1_s >= self.config.tau_single
                and margin >= self.config.delta_single
                and top1_raw >= self.config.min_raw_sim_for_lock
            )
            app_dissimilar = obs.embedding is None or tr.appearance_ema is None or app_cos < 0.62
            if strong_visual:
                if tr.challenger_identity == top1.identity:
                    tr.challenger_streak += 1
                else:
                    tr.challenger_identity = top1.identity
                    tr.challenger_streak = 1
                    tr.challenger_since_t = t_sec
                allow_break = (
                    (app_dissimilar and tr.challenger_streak >= 3)
                    or (
                        not app_dissimilar
                        and tr.challenger_streak >= 3
                        and tr.challenger_since_t is not None
                        and (t_sec - tr.challenger_since_t) >= 0.4 - 1e-6
                    )
                )
                if allow_break:
                    tr.pool_score_num.clear()
                    tr.pool_raw_max_sim.clear()
                    tr.pool_meta.clear()
                    tr.pool_total_w = 0.0
                    tr.pool_used_prior = False
                    tr.settled_obs_count = 0
                    tr.locked_identity = top1.identity
                    tr.locked_card_id = top1.card_id
                    tr.locked_name = top1.name
                    tr.lock_confidence = top1_s
                    if obs.embedding is not None:
                        tr.appearance_ema = obs.embedding.astype(np.float32, copy=True)
                    tr.challenger_identity = None
                    tr.challenger_streak = 0
                    tr.challenger_since_t = None
                    if newly_seen is not None:
                        newly_seen.add(top1.identity)
                    else:
                        self._match_seen.add(top1.identity)
                    return
            else:
                tr.challenger_streak = max(0, tr.challenger_streak - 1)
                if tr.challenger_streak == 0:
                    tr.challenger_identity = None
                    tr.challenger_since_t = None
            return
        else:
            tr.challenger_identity = None
            tr.challenger_streak = 0
            tr.challenger_since_t = None

        # Continuous quality-weighted top-K cosine pooling with conservative missing-frame floor
        raw_lookup: dict[str, float] = {}
        for c in obs.top_candidates:
            sim_c = float(c.similarity) - max(0.0, float(c.prior_boost))
            if c.identity not in raw_lookup or sim_c > raw_lookup[c.identity]:
                raw_lookup[c.identity] = sim_c

        deduped: list[BoardCandidate] = []
        seen_ids: set[str] = set()
        for c in cands:
            if c.identity in seen_ids:
                continue
            seen_ids.add(c.identity)
            deduped.append(c)
            if len(deduped) >= self.config.pool_top_k:
                break

        w = max(0.01, ro.quality_score) ** self.config.pool_quality_power
        floor_sim = min(deduped[-1].similarity - 0.02, self.config.pool_missing_floor)
        for c in deduped:
            if c.identity not in tr.pool_score_num:
                tr.pool_score_num[c.identity] = tr.pool_total_w * 0.35
            tr.pool_score_num[c.identity] += w * c.similarity
            tr.pool_raw_max_sim[c.identity] = max(
                tr.pool_raw_max_sim.get(c.identity, 0.0),
                raw_lookup.get(c.identity, c.similarity),
            )
            tr.pool_meta[c.identity] = (c.card_id, c.name)
        for ident in tr.pool_score_num:
            if ident not in seen_ids:
                tr.pool_score_num[ident] += w * floor_sim
        tr.pool_total_w += w
        tr.settled_obs_count += 1
        if used_prior:
            tr.pool_used_prior = True

        if obs.embedding is not None and ro.quality_score >= 0.45:
            if tr.appearance_ema is None:
                tr.appearance_ema = obs.embedding.astype(np.float32, copy=True)
            else:
                ema = 0.80 * tr.appearance_ema + 0.20 * obs.embedding
                tr.appearance_ema = (ema / max(1e-8, float(np.linalg.norm(ema)))).astype(np.float32)

        inv_w = 1.0 / max(1e-8, tr.pool_total_w)
        ranked = sorted(
            ((ident, num * inv_w) for ident, num in tr.pool_score_num.items()),
            key=lambda kv: (-kv[1], kv[0]),
        )
        best_id, best_pool_sim = ranked[0]
        second_pool_sim = ranked[1][1] if len(ranked) > 1 else 0.0
        pooled_margin = best_pool_sim - second_pool_sim
        best_raw_sim = tr.pool_raw_max_sim.get(best_id, 0.0)

        clean_frame = (
            ro.quality_score >= 0.50
            and ro.overlap_frac < 0.15
            and ro.glare_frac <= self.config.fast_lock_max_glare
            and ro.sharpness >= self.config.fast_lock_min_sharpness
            and ro.haze_contrast >= self.config.fast_lock_min_haze
        )
        single_lock = (
            clean_frame
            and top1_s >= self.config.tau_single
            and margin >= self.config.delta_single
            and top1_raw >= self.config.min_raw_sim_for_lock
        )
        consensus_lock = (
            tr.settled_obs_count >= self.config.min_consensus_obs
            and tr.pool_total_w >= self.config.min_pool_weight
            and best_pool_sim >= self.config.tau_consensus
            and pooled_margin >= self.config.delta_consensus
            and best_raw_sim >= self.config.min_raw_sim_for_lock
        )
        if single_lock:
            tr.locked_identity = top1.identity
            tr.locked_card_id = top1.card_id
            tr.locked_name = top1.name
            tr.lock_confidence = max(tr.lock_confidence, top1_s)
            self._record_archetype_seed(tr.num_id, top1.identity, top1_raw, raw_margin, used_prior)
            if newly_seen is not None:
                newly_seen.add(top1.identity)
            else:
                self._match_seen.add(top1.identity)
        elif consensus_lock:
            cid, name = tr.pool_meta[best_id]
            tr.locked_identity = best_id
            tr.locked_card_id = cid
            tr.locked_name = name
            tr.lock_confidence = max(tr.lock_confidence, best_pool_sim)
            self._record_archetype_seed(tr.num_id, best_id, best_raw_sim, pooled_margin, tr.pool_used_prior)
            if newly_seen is not None:
                newly_seen.add(best_id)
            else:
                self._match_seen.add(best_id)

    def _resolve_observations(
        self,
        observations: Sequence[BoardObservation],
        hand_regions: Sequence[tuple[tuple[float, float, float, float], Quad | None]],
        prev_luma: _LumaImage | None,
        cur_luma: _LumaImage | None,
        frame_rgb: np.ndarray | None = None,
    ) -> list[_ResolvedObs]:
        resolved: list[_ResolvedObs] = []
        for i, obs in enumerate(observations):
            if obs.overlap_frac is not None and obs.overlap_det_indices is not None:
                ov_frac = float(obs.overlap_frac)
                ov_idxs = tuple(obs.overlap_det_indices)
            else:
                max_cov = 0.0
                ov_list: list[int] = []
                for j, other in enumerate(observations):
                    if i == j:
                        continue
                    cov = _cover_frac(obs.box, other.box, obs.quad, other.quad)
                    if cov > 0.08:
                        ov_list.append(other.det_index)
                    if cov > max_cov:
                        max_cov = cov
                ov_frac = max_cov if obs.overlap_frac is None else float(obs.overlap_frac)
                ov_idxs = tuple(ov_list) if obs.overlap_det_indices is None else tuple(obs.overlap_det_indices)

            hand_cov = max(
                (_cover_frac(obs.box, hb, obs.quad, hq) for hb, hq in hand_regions),
                default=0.0,
            )
            motion = (
                float(obs.motion_score)
                if obs.motion_score is not None
                else _box_motion_luma(obs.box, prev_luma, cur_luma)
            )
            if obs.glare_frac is None or obs.sharpness is None or obs.haze_contrast is None:
                auto_g, auto_s, auto_h = _box_image_quality(obs.box, frame_rgb) if obs.cls == 0 else (0.0, 1.0, 1.0)
            else:
                auto_g, auto_s, auto_h = 0.0, 1.0, 1.0
            glare_frac = float(obs.glare_frac) if obs.glare_frac is not None else auto_g
            sharpness = float(obs.sharpness) if obs.sharpness is not None else auto_s
            haze_contrast = float(obs.haze_contrast) if obs.haze_contrast is not None else auto_h

            if obs.quality_score is not None:
                qual = float(obs.quality_score)
            else:
                vis_factor = max(0.0, 1.0 - 1.2 * max(ov_frac, hand_cov))
                motion_factor = max(0.0, 1.0 - motion / max(1.0, self.config.motion_hand_thresh * 2.0))
                glare_factor = max(0.0, 1.0 - 1.6 * glare_frac)
                sharp_factor = 0.20 + 0.80 * sharpness
                haze_factor = 0.40 + 0.60 * min(1.0, haze_contrast / 0.55)
                det_factor = min(1.0, max(0.2, obs.det_score))
                qual = float(vis_factor * motion_factor * glare_factor * sharp_factor * haze_factor * det_factor)
            resolved.append(
                _ResolvedObs(
                    obs=obs,
                    overlap_frac=ov_frac,
                    overlap_det_indices=ov_idxs,
                    hand_cover_frac=hand_cov,
                    glare_frac=glare_frac,
                    sharpness=sharpness,
                    haze_contrast=haze_contrast,
                    motion_score=motion,
                    quality_score=qual,
                )
            )
        return resolved

    def step(
        self,
        t_sec: float,
        observations: Sequence[BoardObservation],
        *,
        frame_rgb: np.ndarray | None = None,
        hand_boxes: Sequence[tuple[float, float, float, float]] | None = None,
        frame_size: tuple[int, int] | None = None,
    ) -> BoardStepResult:
        """Process one video frame causally and return live track states."""
        frame_idx = self._frame_index
        self._frame_index += 1
        cur_luma = _rgb_to_luma(frame_rgb) if frame_rgb is not None else None
        resolved_frame_size = (
            frame_size
            if frame_size is not None
            else ((cur_luma.src_width, cur_luma.src_height) if cur_luma is not None else None)
        )
        discontinuity = self._is_discontinuity(t_sec)
        if discontinuity:
            for tr in list(self._tracks.values()):
                if tr.state != "REMOVED":
                    self._mark_removed(tr)
            self._prev_luma = None
            if self.config.clear_match_seen_on_discontinuity:
                self._match_seen.clear()
                self._arch_votes.clear()
                self._arch_seeded_tracks.clear()
            if self.config.record_history:
                self._discontinuity_frames.add(frame_idx)

        prev_luma = self._prev_luma
        card_obs = [o for o in observations if o.cls != DETECTOR_HAND_CLASS]
        all_hands: list[tuple[tuple[float, float, float, float], Quad | None]] = [
            (o.box, o.quad) for o in observations if o.cls == DETECTOR_HAND_CLASS
        ]
        if hand_boxes:
            all_hands.extend((tuple(float(v) for v in hb), None) for hb in hand_boxes)  # type: ignore[misc]
        resolved = self._resolve_observations(card_obs, all_hands, prev_luma, cur_luma, frame_rgb)
        active_ids = sorted(tid for tid, tr in self._tracks.items() if tr.state != "REMOVED")

        matched_oids: set[int] = set()
        det_to_tid: dict[int, int] = {}
        frame_newly_seen: set[str] = set()

        # 1. Exact Kuhn-Munkres association with dummy unmatched columns + Z-Stack Gate + Z-Unstack Bonus
        if active_ids and resolved:
            cost = [[_ASSIGN_INF] * len(resolved) for _ in range(len(active_ids))]
            for ti, tid in enumerate(active_ids):
                tr = self._tracks[tid]
                tcx, tcy = box_center(tr.box)
                t_scale = max(20.0, min(tr.box[2], tr.box[3]))
                for oi, ro in enumerate(resolved):
                    obs = ro.obs
                    iou_cur = box_iou(tr.box, obs.box)
                    iou_set = box_iou(tr.settled_box, obs.box)
                    best_iou = max(iou_cur, iou_set)
                    if tr.cls != obs.cls and best_iou < 0.65:
                        continue
                    ocx, ocy = box_center(obs.box)
                    dist_norm = math.hypot(ocx - tcx, ocy - tcy) / t_scale
                    max_dist = 1.6 if tr.state in ("MOVING", "OCCLUDED_BY", "MISSING") else 1.15
                    if best_iou < 0.08 and dist_norm > max_dist:
                        continue

                    obs_top_ident = obs.top_candidates[0].identity if obs.top_candidates else None
                    # Z-Stack Appearance Gate: a cleanly accepted DIFFERENT card landing on top
                    # of a locked track must NOT overwrite it — keep buried track OCCLUDED_BY and
                    # spawn a new track on top. Never trigger when the crop is hand-occluded.
                    if (
                        ro.hand_cover_frac < self.config.hand_cover_thresh
                        and tr.locked_identity is not None
                        and obs.raw_accepted
                        and obs_top_ident is not None
                        and obs_top_ident != tr.locked_identity
                    ):
                        if obs.embedding is not None and tr.appearance_ema is not None:
                            c_sim = float(np.dot(tr.appearance_ema, obs.embedding))
                            if ro.quality_score >= 0.20 and c_sim < 0.56:
                                continue
                        elif ro.quality_score >= 0.35 and obs.top1_sim >= self.config.tau_single and obs.margin >= self.config.delta_single:
                            continue

                    app_bonus = 0.0
                    if tr.appearance_ema is not None and obs.embedding is not None:
                        c_sim = float(np.dot(tr.appearance_ema, obs.embedding))
                        app_bonus = 0.45 * max(0.0, c_sim)

                    # Z-Unstack identity re-association bonus: when a buried OCCLUDED_BY track is
                    # revealed again, prefer re-attaching its exact original track!
                    unstack_bonus = 0.0
                    if tr.state in ("OCCLUDED_BY", "MISSING") and tr.locked_identity is not None and obs_top_ident == tr.locked_identity:
                        if best_iou >= 0.15 or dist_norm <= 0.75:
                            unstack_bonus = 0.25

                    cost[ti][oi] = (1.0 - best_iou) + 0.35 * dist_norm - app_bonus - unstack_bonus

            for ti, oi in solve_gated_assignment(cost, _MAX_ASSIGN_COST):
                tid = active_ids[ti]
                matched_oids.add(oi)
                det_to_tid[resolved[oi].obs.det_index] = tid

        # 2. Spawn new tracks for unmatched detections
        for oi, ro in enumerate(resolved):
            if oi in matched_oids:
                continue
            obs = ro.obs
            num_id = self._next_id
            self._next_id += 1
            tr = _BoardTrack(
                num_id=num_id,
                track_id=f"T{num_id}",
                created_frame=frame_idx,
                created_t=t_sec,
                box=obs.box,
                settled_box=obs.box,
                cls=obs.cls,
                quad=obs.quad,
                settled_quad=obs.quad,
                state="TENTATIVE",
                last_seen_frame=frame_idx,
                last_seen_t=t_sec,
                appearance_ema=obs.embedding.astype(np.float32, copy=True) if obs.embedding is not None else None,
            )
            self._tracks[num_id] = tr
            det_to_tid[obs.det_index] = num_id
            if (
                ro.motion_score < self.config.motion_hand_thresh
                and ro.overlap_frac < self.config.partial_occ_thresh
                and ro.hand_cover_frac < self.config.hand_cover_thresh
            ):
                tr.settled_streak = 1
                tr.settled_thumb = _box_thumb_8x8(obs.box, cur_luma)
                self._update_belief(tr, ro, t_sec, resolved_frame_size, frame_newly_seen)
                if frame_idx == 0 or tr.locked_identity is not None or tr.cls != 0:
                    tr.state = "VISIBLE"
            elif ro.hand_cover_frac >= self.config.hand_cover_thresh:
                tr.state = "OCCLUDED_BY"
                tr.occluded_by = ["HAND"]
                tr.occluded_by_track_ids = []
                tr.occlusion_reasons = ["HAND"]

        tid_to_ro: dict[int, _ResolvedObs] = {}
        for ro in resolved:
            tid = det_to_tid.get(ro.obs.det_index)
            if tid is not None:
                tid_to_ro[tid] = ro

        # 3. Record Z-unstack relationships before updating matched existing tracks
        by_label = {tr.track_id: tr for tr in self._tracks.values() if tr.state != "REMOVED"}
        for tid in active_ids:
            if tid not in tid_to_ro:
                continue
            tr = self._tracks[tid]
            tr.unstacked_above.clear()
            if tr.state == "OCCLUDED_BY":
                for ref in tr.occluded_by:
                    top_tr = by_label.get(ref)
                    if top_tr is not None and top_tr.num_id not in tid_to_ro:
                        top_tr.unstacked_above.add(tr.track_id)

        # 3b. Update matched existing tracks
        for tid in active_ids:
            tr = self._tracks[tid]
            ro = tid_to_ro.get(tid)
            if ro is None:
                continue
            obs = ro.obs
            prev_seen_t = tr.last_seen_t
            tr.age_frames += 1
            tr.seen_frames += 1
            tr.miss_frames = 0
            tr.empty_since_t = None
            tr.last_seen_frame = frame_idx
            tr.last_seen_t = t_sec
            tr.occluded_since_t = None
            tr.quad = obs.quad

            # Handle in-place face <-> back flip cleanly: reset face identity & belief.
            if tr.cls != obs.cls:
                tr.cls = obs.cls
                tr.flip_epoch += 1
                tr.locked_identity = None
                tr.locked_card_id = None
                tr.locked_name = None
                tr.lock_confidence = 0.0
                tr.pool_score_num.clear()
                tr.pool_raw_max_sim.clear()
                tr.pool_meta.clear()
                tr.pool_total_w = 0.0
                tr.pool_used_prior = False
                tr.settled_obs_count = 0
                tr.appearance_ema = None
                tr.challenger_identity = None
                tr.challenger_streak = 0
                tr.challenger_since_t = None
                tr.state = "TENTATIVE"
                tr.settled_streak = 0
                tr.occluded_by = []
                tr.occluded_by_track_ids = []
                tr.occlusion_reasons = []

            tcx, tcy = box_center(tr.box)
            ocx, ocy = box_center(obs.box)
            short_s = max(20.0, min(tr.box[2], tr.box[3]))
            dt_sec = max(0.05, min(2.0, t_sec - prev_seen_t))
            vel_frac = (math.hypot(ocx - tcx, ocy - tcy) / short_s) / (dt_sec / _REF_STEP_DT_SEC)
            ar_prev = tr.box[2] / max(1.0, tr.box[3])
            ar_now = obs.box[2] / max(1.0, obs.box[3])
            aspect_flip = (ar_prev < 0.92 and ar_now > 1.08) or (ar_prev > 1.08 and ar_now < 0.92)

            alpha_box = 0.75 if (vel_frac > 0.08 or aspect_flip) else 0.35
            tr.box = (
                alpha_box * obs.box[0] + (1.0 - alpha_box) * tr.box[0],
                alpha_box * obs.box[1] + (1.0 - alpha_box) * tr.box[1],
                alpha_box * obs.box[2] + (1.0 - alpha_box) * tr.box[2],
                alpha_box * obs.box[3] + (1.0 - alpha_box) * tr.box[3],
            )

            occ_neighbors = [
                f"T{det_to_tid[od]}"
                for od in ro.overlap_det_indices
                if od in det_to_tid and det_to_tid[od] != tid
            ]
            is_hand_covered = ro.hand_cover_frac >= self.config.hand_cover_thresh
            is_moving = (vel_frac > self.config.move_vel_frac) or aspect_flip or (ro.motion_score >= self.config.motion_hand_thresh)
            is_heavy_overlap = ro.overlap_frac >= self.config.partial_occ_thresh

            if is_moving:
                tr.state = "MOVING"
                tr.settled_streak = 0
                tr.occluded_by_track_ids = []
                if is_hand_covered:
                    tr.occluded_by = ["HAND"]
                    tr.occlusion_reasons = ["HAND"]
                elif ro.motion_score >= self.config.motion_hand_thresh:
                    tr.occluded_by = ["HAND/MOTION"]
                    tr.occlusion_reasons = ["MOTION"]
                else:
                    tr.occluded_by = []
                    tr.occlusion_reasons = []
            elif is_hand_covered:
                tr.state = "OCCLUDED_BY"
                tr.occluded_by = ["HAND"]
                tr.occluded_by_track_ids = []
                tr.occlusion_reasons = ["HAND"]
                tr.settled_streak = 0
                if tr.locked_identity is None and obs.used_spatial_escalation:
                    self._update_belief(tr, ro, t_sec, resolved_frame_size, frame_newly_seen)
            elif is_heavy_overlap:
                tr.state = "OCCLUDED_BY"
                tr.occluded_by = occ_neighbors or ["NEIGHBOR"]
                tr.occluded_by_track_ids = list(occ_neighbors)
                tr.occlusion_reasons = ["CARD"] if occ_neighbors else ["NEIGHBOR"]
                tr.settled_streak = 0
                if tr.locked_identity is None and obs.used_spatial_escalation:
                    self._update_belief(tr, ro, t_sec, resolved_frame_size, frame_newly_seen)
            else:
                tr.settled_streak += 1
                tr.occluded_by = []
                tr.occluded_by_track_ids = []
                tr.occlusion_reasons = []
                if tr.settled_streak >= self.config.settle_frames_needed or tr.state == "VISIBLE":
                    tr.state = "VISIBLE"
                    tr.settled_box = tr.box
                    tr.settled_quad = tr.quad
                    tr.settled_thumb = _box_thumb_8x8(tr.box, cur_luma)
                    self._update_belief(tr, ro, t_sec, resolved_frame_size, frame_newly_seen)
                elif tr.state == "TENTATIVE":
                    self._update_belief(tr, ro, t_sec, resolved_frame_size, frame_newly_seen)
                    if tr.locked_identity is not None or tr.cls != 0:
                        tr.state = "VISIBLE"

        # 4. Handle unmatched active tracks: OCCLUDED_BY(card/hand) vs MISSING(motion/blink/pending) vs REMOVED
        for tid in active_ids:
            if tid in tid_to_ro:
                continue
            tr = self._tracks[tid]
            tr.age_frames += 1
            tr.miss_frames += 1

            if tr.state == "TENTATIVE" and tr.miss_frames >= 2:
                self._mark_removed(tr)
                continue

            covering_cards: list[str] = []
            covering_track_ids: list[str] = []
            directly_replaced = False
            for ro in resolved:
                cov = _cover_frac(tr.settled_box, ro.obs.box, tr.settled_quad, ro.obs.quad)
                if cov >= self.config.buried_cover_thresh:
                    ntid = det_to_tid.get(ro.obs.det_index)
                    lbl = f"T{ntid}" if ntid is not None else "CARD"
                    if lbl in tr.unstacked_above:
                        continue
                    covering_cards.append(lbl)
                    if ntid is not None:
                        covering_track_ids.append(lbl)
                        other_tr = self._tracks.get(ntid)
                        if (
                            cov >= 0.65
                            and other_tr is not None
                            and tr.locked_identity is not None
                            and other_tr.locked_identity is not None
                            and other_tr.locked_identity != tr.locked_identity
                        ):
                            directly_replaced = True

            covering_hand = any(
                _cover_frac(tr.settled_box, hb, tr.settled_quad, hq) >= self.config.hand_cover_thresh
                for hb, hq in all_hands
            )

            local_motion = _box_motion_luma(tr.settled_box, prev_luma, cur_luma)
            thumb_now = _box_thumb_8x8(tr.settled_box, cur_luma)
            patch_diff = (
                float(np.abs(thumb_now - tr.settled_thumb).mean())
                if (thumb_now is not None and tr.settled_thumb is not None)
                else 30.0
            )
            miss_sec = t_sec - tr.last_seen_t

            if covering_cards:
                if tr.occluded_since_t is None:
                    tr.occluded_since_t = t_sec
                max_occ_sec = (
                    min(self.config.max_card_occluded_sec, self.config.replacement_clear_sec)
                    if directly_replaced
                    else self.config.max_card_occluded_sec
                )
                if (t_sec - tr.occluded_since_t) <= max_occ_sec:
                    tr.state = "OCCLUDED_BY"
                    tr.occluded_by = covering_cards
                    tr.occluded_by_track_ids = covering_track_ids
                    tr.occlusion_reasons = ["CARD"]
                    tr.empty_since_t = None
                else:
                    self._mark_removed(tr)
            elif covering_hand:
                if tr.occluded_since_t is None:
                    tr.occluded_since_t = t_sec
                if (t_sec - tr.occluded_since_t) <= self.config.max_hand_occluded_sec:
                    tr.state = "OCCLUDED_BY"
                    tr.occluded_by = ["HAND"]
                    tr.occluded_by_track_ids = []
                    tr.occlusion_reasons = ["HAND"]
                    tr.empty_since_t = None
                else:
                    self._mark_removed(tr)
            elif local_motion >= self.config.motion_hand_thresh * 0.75:
                if tr.occluded_since_t is None:
                    tr.occluded_since_t = t_sec
                if (t_sec - tr.occluded_since_t) <= self.config.max_hand_occluded_sec:
                    tr.state = "MISSING"
                    tr.occluded_by = ["HAND/MOTION"]
                    tr.occluded_by_track_ids = []
                    tr.occlusion_reasons = ["MOTION"]
                    tr.empty_since_t = None
                else:
                    self._mark_removed(tr)
            elif thumb_now is not None and tr.settled_thumb is not None and patch_diff < self.config.patch_still_thresh and miss_sec <= self.config.blink_max_sec:
                if tr.occluded_since_t is None:
                    tr.occluded_since_t = t_sec
                tr.state = "MISSING"
                tr.occluded_by = ["DET_BLINK/GLARE"]
                tr.occluded_by_track_ids = []
                tr.occlusion_reasons = ["DET_BLINK"]
                tr.empty_since_t = None
            else:
                if tr.empty_since_t is None:
                    tr.empty_since_t = t_sec
                if (t_sec - tr.empty_since_t) >= self.config.empty_remove_sec:
                    self._mark_removed(tr)
                else:
                    if tr.occluded_since_t is None:
                        tr.occluded_since_t = t_sec
                    tr.state = "MISSING"
                    tr.occluded_by = ["PENDING_CLEAR"]
                    tr.occluded_by_track_ids = []
                    tr.occlusion_reasons = ["PENDING_CLEAR"]

        # 5. Z-Unstack Cycle Resolver: break stale or mutual OCCLUDED_BY links cleanly.
        self._resolve_occlusion_cycles(tid_to_ro)

        # 6. Build per-frame snapshots for all active non-removed tracks (face-only unless include_backs=True)
        snaps: list[TrackSnapshot] = []
        by_det: dict[int, TrackSnapshot] = {}
        for tid in sorted(self._tracks):
            tr = self._tracks[tid]
            if tr.state == "REMOVED" or (not self.config.include_backs and tr.cls != 0):
                continue
            ro = tid_to_ro.get(tid)
            obs = ro.obs if ro is not None else None
            snap = TrackSnapshot(
                frame_index=frame_idx,
                t_sec=t_sec,
                track_id=tr.track_id,
                state=tr.state,
                box=tr.box if obs is not None else tr.settled_box,
                occluded_by=tuple(tr.occluded_by),
                locked_card_id=tr.locked_card_id,
                locked_name=tr.locked_name,
                locked_identity=tr.locked_identity,
                lock_confidence=tr.lock_confidence,
                confirmed=tr.locked_identity is not None,
                moving_debounced=tr.state == "MOVING",
                raw_top_id=(obs.top_candidates[0].card_id if (obs and obs.top_candidates) else None),
                raw_top_name=(obs.top_candidates[0].name if (obs and obs.top_candidates) else None),
                raw_accepted=(obs.raw_accepted if obs is not None else False),
                quality_score=ro.quality_score if ro is not None else 0.0,
                overlap_frac=ro.overlap_frac if ro is not None else 1.0,
                motion_score=ro.motion_score if ro is not None else _box_motion_luma(tr.settled_box, prev_luma, cur_luma),
                propagated_backward=False,
                det_index=obs.det_index if obs is not None else None,
                cls=tr.cls,
                quad=tr.quad if obs is not None else tr.settled_quad,
                provenance="observed" if obs is not None else "carried",
                occluded_by_track_ids=tuple(tr.occluded_by_track_ids),
                occlusion_reasons=tuple(tr.occlusion_reasons),
                raw_confidence=float(obs.top1_sim) if obs is not None else 0.0,
            )
            if self.config.record_history:
                tr.history.append(snap)
                tr.history_epochs.append(tr.flip_epoch)
            snaps.append(snap)
            if obs is not None:
                by_det[obs.det_index] = snap

        if self.config.record_history:
            self._frame_times[frame_idx] = t_sec
            self._frame_all_boxes[frame_idx] = [
                (ro.obs.box, ro.obs.quad, f"T{det_to_tid[ro.obs.det_index]}" if ro.obs.det_index in det_to_tid else "CARD")
                for ro in resolved
            ]
        if frame_newly_seen:
            self._match_seen.update(frame_newly_seen)
        self._last_t = t_sec
        self._prev_luma = cur_luma
        return BoardStepResult(
            frame_index=frame_idx,
            t_sec=t_sec,
            discontinuity=discontinuity,
            tracks=tuple(snaps),
            by_det_index=by_det,
        )

    def _resolve_occlusion_cycles(self, tid_to_ro: Mapping[int, _ResolvedObs]) -> None:
        """Break stale or mutual ``OCCLUDED_BY`` track references after Z-stack unstacking."""
        by_label = {tr.track_id: tr for tr in self._tracks.values() if tr.state != "REMOVED"}
        for tr in by_label.values():
            if not tr.occluded_by:
                continue
            cleaned: list[str] = []
            for ref in tr.occluded_by:
                if not ref.startswith("T"):
                    cleaned.append(ref)
                    continue
                other = by_label.get(ref)
                if other is None:
                    continue
                if tr.track_id in other.occluded_by:
                    tr_det = tr.num_id in tid_to_ro
                    other_det = other.num_id in tid_to_ro
                    if tr_det and not other_det:
                        continue
                    if tr_det == other_det and tr.num_id > other.num_id:
                        continue
                cleaned.append(ref)
            tr.occluded_by = cleaned
            tr.occluded_by_track_ids = [r for r in cleaned if r.startswith("T")]

    def consolidate_bidirectional(self) -> dict[int, list[TrackSnapshot]]:
        """Offline bidirectional VOD propagation (requires ``config.record_history=True``).

        1. Within-track backward fill: propagates later locks backward across earlier frames of
           the same face-up track (never across a face-down ``cls != 0`` flip).
        2. Pre-emergence buried-stack reconstruction: walks backward from a track's first frame
           while its settled anchor is continuously covered by another card box (never crossing a
           seek discontinuity); synthesized pre-birth rows keep ``confirmed=False`` and
           ``provenance="backfilled"``.
        """
        if not self.config.record_history:
            raise ValueError("consolidate_bidirectional() requires BoardGraphConfig(record_history=True)")

        bidir_frames: dict[int, list[TrackSnapshot]] = defaultdict(list)
        for tr in self._tracks.values():
            if (not self.config.include_backs and tr.cls != 0) or not tr.history:
                continue
            hist_copy = [
                TrackSnapshot(
                    frame_index=s.frame_index,
                    t_sec=s.t_sec,
                    track_id=s.track_id,
                    state=s.state,
                    box=s.box,
                    occluded_by=s.occluded_by,
                    locked_card_id=s.locked_card_id,
                    locked_name=s.locked_name,
                    locked_identity=s.locked_identity,
                    lock_confidence=s.lock_confidence,
                    confirmed=s.confirmed,
                    moving_debounced=s.moving_debounced,
                    raw_top_id=s.raw_top_id,
                    raw_top_name=s.raw_top_name,
                    raw_accepted=s.raw_accepted,
                    quality_score=s.quality_score,
                    overlap_frac=s.overlap_frac,
                    motion_score=s.motion_score,
                    propagated_backward=s.propagated_backward,
                    det_index=s.det_index,
                    cls=s.cls,
                    quad=s.quad,
                    provenance=s.provenance,
                    occluded_by_track_ids=s.occluded_by_track_ids,
                    occlusion_reasons=s.occlusion_reasons,
                    raw_confidence=s.raw_confidence,
                )
                for s in tr.history
            ]
            future_lock: tuple[str, str | None, str, float] | None = None
            future_epoch: int | None = None
            for i in range(len(hist_copy) - 1, -1, -1):
                s = hist_copy[i]
                ep = tr.history_epochs[i] if i < len(tr.history_epochs) else 0
                if s.cls != 0:
                    future_lock = None
                    future_epoch = None
                    continue
                if future_epoch is not None and ep != future_epoch:
                    future_lock = None
                    future_epoch = None
                if s.locked_identity is not None and s.locked_card_id is not None:
                    future_lock = (s.locked_card_id, s.locked_name, s.locked_identity, s.lock_confidence)
                    future_epoch = ep
                elif future_lock is not None:
                    s.locked_card_id = future_lock[0]
                    s.locked_name = future_lock[1]
                    s.locked_identity = future_lock[2]
                    s.lock_confidence = future_lock[3]
                    s.confirmed = True
                    s.propagated_backward = True
                    s.provenance = "backfilled"

            for s in hist_copy:
                bidir_frames[s.frame_index].append(s)

            first = hist_copy[0]
            first_epoch = tr.history_epochs[0] if tr.history_epochs else 0
            if first_epoch == 0 and first.cls == 0 and first.locked_identity is not None and first.frame_index > 0:
                anchor_box = first.box
                anchor_quad = first.quad
                for pf in range(first.frame_index - 1, -1, -1):
                    if (pf + 1) in self._discontinuity_frames:
                        break
                    if pf not in self._frame_all_boxes:
                        continue
                    t_pf = self._frame_times[pf]
                    if (first.t_sec - t_pf) > self.config.max_card_occluded_sec:
                        break
                    covers = tuple(
                        lbl
                        for ob, oq, lbl in self._frame_all_boxes[pf]
                        if lbl != tr.track_id and _cover_frac(anchor_box, ob, anchor_quad, oq) >= self.config.buried_cover_thresh
                    )
                    if not covers:
                        break
                    bidir_frames[pf].append(
                        TrackSnapshot(
                            frame_index=pf,
                            t_sec=t_pf,
                            track_id=tr.track_id,
                            state="OCCLUDED_BY",
                            box=anchor_box,
                            occluded_by=covers,
                            locked_card_id=first.locked_card_id,
                            locked_name=first.locked_name,
                            locked_identity=first.locked_identity,
                            lock_confidence=first.lock_confidence,
                            confirmed=False,
                            moving_debounced=False,
                            raw_top_id=None,
                            raw_top_name=None,
                            raw_accepted=False,
                            quality_score=0.0,
                            overlap_frac=1.0,
                            motion_score=0.0,
                            propagated_backward=True,
                            det_index=None,
                            cls=0,
                            quad=anchor_quad,
                            provenance="backfilled",
                            occluded_by_track_ids=tuple(c for c in covers if c.startswith("T")),
                            occlusion_reasons=("CARD",),
                            raw_confidence=0.0,
                        )
                    )

        for fidx in bidir_frames:
            bidir_frames[fidx].sort(key=lambda s: int(s.track_id[1:]))
        return dict(sorted(bidir_frames.items()))
