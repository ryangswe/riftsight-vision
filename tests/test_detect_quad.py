# SPDX-License-Identifier: Apache-2.0
"""Tests for 4-corner quad geometry, Polygon NMS, homography warp, decode, and release validation."""

from __future__ import annotations

import math

import numpy as np
import pytest

from cardvision.bank.release import _detector_errors, default_detector, default_quad_detector
from cardvision.detect import (
    QUAD_BOX_COLUMNS,
    Detection,
    best_quad_score,
    canonicalize_quad,
    decode_quad,
    quad_aabb,
    quad_iou,
    quad_nms,
    quad_tilt_deg,
    solve_homography,
    warp_quad_rgb,
)
from cardvision.infer.inspector import inspect_frame_record
from cardvision.infer.pipeline import Pipeline, card_json
from cardvision.recognize.accept import AcceptRule
from cardvision.recognize.recognizer import Recognition


def _rotated_card_quad(cx: float, cy: float, w: float, h: float, deg: float) -> tuple[tuple[float, float], ...]:
    rad = math.radians(deg)
    ca, sa = math.cos(rad), math.sin(rad)
    hw, hh = w * 0.5, h * 0.5
    local = [(-hw, -hh), (hw, -hh), (hw, hh), (-hw, hh)]
    return tuple((cx + x * ca - y * sa, cy + x * sa + y * ca) for x, y in local)


def test_canonicalize_enforces_cw_and_short_edge_first() -> None:
    # CCW portrait card starting on a long edge
    ccw = ((0.0, 0.0), (0.0, 88.0), (63.0, 88.0), (63.0, 0.0))
    canon = canonicalize_quad(ccw, is_card=True)
    e01 = math.hypot(canon[1][0] - canon[0][0], canon[1][1] - canon[0][1])
    e12 = math.hypot(canon[2][0] - canon[1][0], canon[2][1] - canon[1][1])
    assert abs(e01 - 63.0) < 1e-6
    assert abs(e12 - 88.0) < 1e-6
    # Clockwise signed area in y-down must be positive
    area2 = sum(canon[i][0] * canon[(i + 1) % 4][1] - canon[(i + 1) % 4][0] * canon[i][1] for i in range(4))
    assert area2 > 0


def test_quad_tilt_deg_tracks_continuous_angles() -> None:
    for deg in (-32.0, -14.5, 0.0, 12.0, 27.5, 42.0):
        q = _rotated_card_quad(200.0, 200.0, 63.0, 88.0, deg)
        assert abs(quad_tilt_deg(q) - deg) < 1e-4


def test_quad_iou_exact_and_nms_keeps_hand_separate_from_cards() -> None:
    qa = np.array([[100, 100], [163, 100], [163, 188], [100, 188]], dtype=np.float32)
    qb = np.array([[104, 102], [167, 102], [167, 190], [104, 190]], dtype=np.float32)  # duplicate card
    qc = np.array([[160, 100], [223, 100], [223, 188], [160, 188]], dtype=np.float32)  # adjacent card
    qh = np.array([[95, 95], [170, 95], [170, 195], [95, 195]], dtype=np.float32)  # hand overlapping qa
    assert abs(quad_iou(qa, qa) - 1.0) < 1e-6
    assert quad_iou(qa, qb) > 0.8
    assert quad_iou(qa, qc) < 0.05

    keep = quad_nms(
        np.stack([qh, qa, qb, qc]),
        np.array([0.95, 0.90, 0.85, 0.80], dtype=np.float32),
        np.array([2, 0, 1, 0], dtype=np.int64),
        iou=0.45,
        hand_class=2,
    )
    # Hand (0) never suppresses card qa (1); card qa (1) suppresses overlapping back qb (2); adjacent qc (3) stays.
    assert keep == [0, 1, 3]


def test_warp_quad_rgb_rectifies_rotated_pattern_and_handles_degenerate() -> None:
    # Draw an RGB card with distinct colored quadrants rotated by 25 deg onto a 300x300 frame
    frame = np.zeros((300, 300, 3), dtype=np.uint8)
    card_q = _rotated_card_quad(150.0, 150.0, 80.0, 120.0, 25.0)
    # Paint each pixel inside the rotated card using inverse mapping
    dst_sq = ((0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0))
    h = solve_homography(card_q, dst_sq)
    ys, xs = np.mgrid[0:300, 0:300]
    denom = h[6] * xs + h[7] * ys + h[8]
    u = (h[0] * xs + h[1] * ys + h[2]) / denom
    v = (h[3] * xs + h[4] * ys + h[5]) / denom
    inside = (u >= 0) & (u <= 1) & (v >= 0) & (v <= 1)
    frame[inside & (u < 0.5) & (v < 0.5)] = (240, 20, 20)   # top-left red
    frame[inside & (u >= 0.5) & (v < 0.5)] = (20, 240, 20)  # top-right green
    frame[inside & (u >= 0.5) & (v >= 0.5)] = (20, 20, 240) # bottom-right blue
    frame[inside & (u < 0.5) & (v >= 0.5)] = (240, 240, 20) # bottom-left yellow

    warped = warp_quad_rgb(frame, card_q, out_size=64, is_card=True)
    assert warped.shape == (64, 64, 3)
    assert warped[16, 16, 0] > 200 and warped[16, 16, 1] < 60
    assert warped[16, 48, 1] > 200 and warped[16, 48, 0] < 60
    assert warped[48, 48, 2] > 200 and warped[48, 48, 0] < 60
    assert warped[48, 16, 0] > 200 and warped[48, 16, 1] > 200 and warped[48, 16, 2] < 60

    # Degenerate collapsed quad (both in-frame and out-of-frame) falls back cleanly without raising
    degen = ((50.0, 50.0), (50.0, 50.0), (50.0, 50.0), (50.0, 50.0))
    fallback = warp_quad_rgb(frame, degen, out_size=32)
    assert fallback.shape == (32, 32, 3)

    oof_degen = ((500.0, 500.0), (500.0, 500.0), (500.0, 500.0), (500.0, 500.0))
    oof_fallback = warp_quad_rgb(frame, oof_degen, out_size=32)
    assert oof_fallback.shape == (32, 32, 3)

    neg_degen = ((-40.0, -40.0), (-40.0, -40.0), (-40.0, -40.0), (-40.0, -40.0))
    neg_fallback = warp_quad_rgb(frame, neg_degen, out_size=32)
    assert neg_fallback.shape == (32, 32, 3)


def test_decode_quad_and_pipeline_warps_quad_crops() -> None:
    row_face = [100.0, 120.0, 60.0, 80.0, 70.0, 80.0, 130.0, 80.0, 130.0, 160.0, 70.0, 160.0, 0.95, 0.92, 0.02, 0.01]
    row_hand = [100.0, 120.0, 80.0, 80.0, 60.0, 80.0, 140.0, 80.0, 140.0, 160.0, 60.0, 160.0, 0.90, 0.01, 0.01, 0.91]
    raw = np.array([row_face, row_hand], dtype=np.float32)[None]
    assert raw.shape == (1, 2, QUAD_BOX_COLUMNS + 3)
    assert abs(best_quad_score(raw) - 0.95 * 0.92) < 1e-5

    dets = decode_quad(raw, ratio=0.5, threshold=0.30, nms_iou=0.45)
    assert len(dets) == 2
    assert dets[0].class_name == "face" and dets[0].quad is not None
    assert dets[1].class_name == "hand" and dets[1].quad is not None
    assert quad_aabb(dets[0].quad) == pytest.approx((140.0, 160.0, 120.0, 160.0))

    class _FakeQuadDetector:
        def look(self, rgb: np.ndarray):
            return dets, 0.874

    seen_shapes: list[tuple[int, ...]] = []
    seen_tilted_arg: list[bool] = []

    class _FakeRecognizer:
        tilted = object()  # non-None to prove quad faces skip Sobel tilted retry

        def recognize(self, crops, **kwargs):
            seen_tilted_arg.append("tilted" in kwargs)
            for c in crops:
                seen_shapes.append(c.shape)
            return [
                Recognition(
                    name="Lux", card_id="OGS-021", top_id="OGS-021", top_name="Lux",
                    similarity=0.91, margin=0.25, look=0, retried=False, tau_passed=True,
                    accepted=True, rows=(), names=(),
                )
                for _ in crops
            ]

    frame = np.full((480, 640, 3), 120, dtype=np.uint8)
    pipe = Pipeline(_FakeQuadDetector(), _FakeRecognizer(), min_width=640, max_width=640)  # type: ignore[arg-type]
    res = pipe.analyze(frame, name="f0")
    assert len(res.cards) == 2
    assert res.cards[0].quad == dets[0].quad
    assert res.cards[1].class_name == "hand" and res.cards[1].recognition is None
    # Quad face crop was warped to square 224x224x3 and skipped Sobel tilted-retry context
    assert seen_shapes == [(224, 224, 3)]
    assert seen_tilted_arg == [False]
    j0 = card_json(res.cards[0])
    assert "quad" in j0 and len(j0["quad"]) == 4

    # Python inspector record serializes quad and rotationDeg for parity with browser inspector-core
    insp = inspect_frame_record(res, AcceptRule(tau=0.56, delta=0.05))
    assert "quad" in insp["boxes"][0] and "rotationDeg" in insp["boxes"][0]


def test_release_detector_errors_accepts_quad_and_rejects_invalid_polygon_flag() -> None:
    qdet = {"version": "yolox-s-quad", **default_quad_detector(960, 544)}
    assert _detector_errors(qdet, None) == []

    qdet_false = {"version": "yolox-s-quad", **default_quad_detector(960, 544)}
    qdet_false["decode"]["nms"]["polygon"] = False
    assert _detector_errors(qdet_false, None) != []

    # AABB release stays valid without polygon flag, and rejects polygon flag on AABB
    adet = {"version": "yolox-nano", **default_detector(640, 384)}
    assert _detector_errors(adet, None) == []
    adet_bad = {"version": "yolox-nano", **default_detector(640, 384)}
    adet_bad["decode"]["nms"]["polygon"] = True
    assert _detector_errors(adet_bad, None) != []

    # Optional decode.handThreshold accepted on quad (with hand class) and rejected on 2-class AABB
    qdet_hand = {"version": "yolox-s-quad", **default_quad_detector(960, 544)}
    qdet_hand["decode"]["handThreshold"] = 0.55
    assert _detector_errors(qdet_hand, None) == []
    qdet_hand_bad = {"version": "yolox-s-quad", **default_quad_detector(960, 544)}
    qdet_hand_bad["decode"]["handThreshold"] = 1.5
    assert _detector_errors(qdet_hand_bad, None) != []
    adet_hand = {"version": "yolox-nano", **default_detector(640, 384)}
    adet_hand["decode"]["handThreshold"] = 0.55
    assert _detector_errors(adet_hand, None) != []


def test_quad_convexity_bowtie_hand_cap_and_hand_threshold() -> None:
    from cardvision.detect.decode import decode_quad
    from cardvision.detect.quad import (
        QUAD_BOX_COLUMNS,
        is_convex_quad,
        point_in_quad,
        quad_cover_frac,
        quad_iou,
        quad_nms,
        warp_quad_rgb,
    )

    rect = ((10.0, 10.0), (50.0, 10.0), (50.0, 70.0), (10.0, 70.0))
    bowtie = ((10.0, 10.0), (50.0, 70.0), (50.0, 10.0), (10.0, 70.0))
    coincident = ((50.0, 50.0), (50.0, 50.0), (50.0, 50.0), (50.0, 50.0))

    assert is_convex_quad(rect) is True
    assert is_convex_quad(bowtie) is False
    assert is_convex_quad(coincident) is False
    assert point_in_quad(50.0, 50.0, coincident) is False
    assert point_in_quad(30.0, 40.0, bowtie) is False
    assert quad_iou(rect, bowtie) == pytest.approx(1.0, abs=1e-6)
    assert quad_cover_frac(rect, ((10.0, 40.0), (50.0, 40.0), (50.0, 70.0), (10.0, 70.0))) == pytest.approx(0.5, abs=1e-5)

    # Bowtie warp falls back cleanly to AABB without crashing or distorting
    img = np.full((100, 100, 3), 120, dtype=np.uint8)
    warped = warp_quad_rgb(img, bowtie, 32)
    assert warped.shape == (32, 32, 3)

    # Separate hand cap in quad_nms: 20 high-scoring hands never evict cards!
    quads = []
    scores = []
    classes = []
    for k in range(20):
        x = float(k * 30)
        quads.append(((x, 0.0), (x + 20.0, 0.0), (x + 20.0, 20.0), (x, 20.0)))
        scores.append(0.99 - k * 0.001)
        classes.append(2)
    for k in range(4):
        x = float(k * 50)
        quads.append(((x, 50.0), (x + 40.0, 50.0), (x + 40.0, 100.0), (x, 100.0)))
        scores.append(0.70 - k * 0.01)
        classes.append(0)
    keep = quad_nms(
        np.asarray(quads, dtype=np.float32),
        np.asarray(scores, dtype=np.float32),
        np.asarray(classes, dtype=np.int64),
        max_detections=3,
        hand_class=2,
        max_hand_detections=5,
    )
    kept_cards = [i for i in keep if classes[i] == 0]
    kept_hands = [i for i in keep if classes[i] == 2]
    assert len(kept_cards) == 3
    assert len(kept_hands) == 5

    # Per-class hand_threshold filters weak hand detections without dropping cards
    rows = np.array(
        [
            [100, 120, 60, 80, 70, 80, 130, 80, 130, 160, 70, 160, 0.90, 0.50, 0.01, 0.01],  # card score 0.45
            [200, 120, 60, 80, 170, 80, 230, 80, 230, 160, 170, 160, 0.90, 0.01, 0.01, 0.50],  # hand score 0.45
            [300, 120, 60, 80, 270, 80, 330, 80, 330, 160, 270, 160, 0.95, 0.01, 0.01, 0.80],  # hand score 0.76
        ],
        dtype=np.float32,
    )
    assert rows.shape[1] == QUAD_BOX_COLUMNS + 3
    dets = decode_quad(rows, ratio=1.0, threshold=0.30, hand_threshold=0.60)
    assert [d.cls for d in dets] == [2, 0]
