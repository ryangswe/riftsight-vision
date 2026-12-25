# SPDX-License-Identifier: Apache-2.0
"""Tests for native 4-corner quad detector training, geometry, config, and CLI wiring."""

from __future__ import annotations

import json
import random
from pathlib import Path

import numpy as np
import pytest

from cardvision import cli
from cardvision.train_detector.quad import (
    QUAD_ARCHS,
    QuadAugment,
    QuadStreamSpec,
    _homography_denoms,
    _is_convex_quad_np,
    _load_stream_records,
    build_projective_matrix,
    canonicalize_quad_np,
    clip_and_pack_quad_targets,
    load_quad_config,
    parse_quad_config,
    transform_points_homography,
)


def test_parse_and_load_quad_config_defaults_and_validation(tmp_path: Path) -> None:
    stream_file = tmp_path / "train.jsonl"
    stream_file.write_text("", encoding="utf-8")
    cfg_file = tmp_path / "quad.json"
    cfg_file.write_text(
        json.dumps({
            "arch": "yolox-s",
            "steps": 1200,
            "batch_size": 8,
            "streams": [
                {"name": "comp", "jsonl": "train.jsonl", "weight": 0.6},
                {"name": "hands", "jsonl": "train.jsonl", "weight": 0.4, "hand_supervised": True, "has_cards": False},
            ],
            "augment": {"perspective_prob": 0.55, "aspect_range": [0.78, 1.28]},
            "optimizer": {"name": "adamw", "lr": 3e-4},
        }),
        encoding="utf-8",
    )
    cfg = load_quad_config(cfg_file)
    assert cfg.arch == "yolox-s"
    assert (cfg.input_w, cfg.input_h, cfg.num_classes) == (960, 544, 3)
    assert cfg.no_augment_from == 1080
    assert len(cfg.streams) == 2
    assert Path(cfg.streams[0].jsonl) == stream_file
    assert cfg.streams[1].has_cards is False
    assert cfg.augment.perspective_prob == pytest.approx(0.55)
    assert cfg.augment.aspect_range == (0.78, 1.28)
    assert cfg.optimizer.lr == pytest.approx(3e-4)

    nano = parse_quad_config({"arch": "yolox-nano", "streams": [{"jsonl": "a.jsonl"}]})
    assert (nano.input_w, nano.input_h) == (640, 384)
    assert set(QUAD_ARCHS) == {"yolox-nano", "yolox-s"}

    with pytest.raises(ValueError, match="unsupported quad arch"):
        parse_quad_config({"arch": "yolox-x", "streams": [{"jsonl": "a.jsonl"}]})
    with pytest.raises(ValueError, match="multiples of 32"):
        parse_quad_config({"arch": "yolox-s", "input_w": 500, "streams": [{"jsonl": "a.jsonl"}]})
    with pytest.raises(ValueError, match="at least one entry"):
        parse_quad_config({"arch": "yolox-s", "streams": []})
    with pytest.raises(ValueError, match="duplicate stream name"):
        parse_quad_config({"arch": "yolox-s", "streams": [{"name": "a", "jsonl": "a.jsonl"}, {"name": "a", "jsonl": "b.jsonl"}]})
    with pytest.raises(ValueError, match="must be a boolean"):
        parse_quad_config({"arch": "yolox-s", "streams": [{"jsonl": "a.jsonl", "hand_supervised": "false"}]})


def test_virtual_camera_homography_cheirality_and_steep_pitch() -> None:
    rng = random.Random(7)
    aug = QuadAugment(perspective_prob=1.0, max_pitch_deg=55.0, min_proj_denom=0.25)
    corners = np.array([[0.0, 0.0], [1280.0, 0.0], [1280.0, 720.0], [0.0, 720.0]], dtype=np.float32)
    for _ in range(50):
        h_mat = build_projective_matrix(1280, 720, 960, 544, rng, aug)
        denoms = _homography_denoms(corners, h_mat)
        assert float(denoms.min()) >= 0.25
        warped = transform_points_homography(corners, h_mat, min_denom=0.25)
        assert np.all(np.isfinite(warped))

    # Point crossing behind the camera (w <= 0) must become NaN, never a giant inverted coordinate.
    bad_h = np.array([[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, -0.01, 1.0]], dtype=np.float32)
    out = transform_points_homography(np.array([[10.0, 10.0], [10.0, 200.0]], dtype=np.float32), bad_h, min_denom=0.25)
    assert np.all(np.isfinite(out[0]))
    assert np.all(np.isnan(out[1]))

    # Strict convexity check catches self-crossing bowties.
    cw_rect = np.array([[0.0, 0.0], [40.0, 0.0], [40.0, 60.0], [0.0, 60.0]], dtype=np.float32)
    bowtie = np.array([[0.0, 0.0], [40.0, 60.0], [40.0, 0.0], [0.0, 60.0]], dtype=np.float32)
    assert _is_convex_quad_np(cw_rect) is True
    assert _is_convex_quad_np(bowtie) is False


def test_load_stream_records_enforces_has_cards_ignores_and_valid_classes(tmp_path: Path) -> None:
    missing_ign = tmp_path / "missing_ign.jsonl"
    missing_ign.write_text(json.dumps({"image": "a.jpg", "targets": [{"cls": 2, "box": [0, 0, 50, 50]}]}) + "\n")
    with pytest.raises(ValueError, match="has_cards=False requires non-empty ignores"):
        _load_stream_records(QuadStreamSpec(name="hands", jsonl=str(missing_ign), has_cards=False))

    # Valid when ignores present or explicitly card_free_negative
    ok_ign = tmp_path / "ok_ign.jsonl"
    ok_ign.write_text(
        json.dumps({"image": "a.jpg", "targets": [{"cls": 2, "box": [0, 0, 50, 50]}], "ignores": [[100, 100, 160, 180]]}) + "\n"
        + json.dumps({"image": "b.jpg", "targets": [], "card_free_negative": True}) + "\n"
    )
    rows = _load_stream_records(QuadStreamSpec(name="hands", jsonl=str(ok_ign), has_cards=False))
    assert len(rows) == 2

    bad_cls = tmp_path / "bad_cls.jsonl"
    bad_cls.write_text(json.dumps({"image": "a.jpg", "targets": [{"cls": 5, "box": [0, 0, 50, 50]}]}) + "\n")
    with pytest.raises(ValueError, match="out of range"):
        _load_stream_records(QuadStreamSpec(name="bad", jsonl=str(bad_cls)))


def test_clip_and_pack_quad_targets_overflow_and_per_target_hand_sup() -> None:
    q1 = np.array([[10.0, 10.0], [70.0, 10.0], [70.0, 110.0], [10.0, 110.0]], dtype=np.float32)
    q2 = np.array([[200.0, 50.0], [280.0, 50.0], [280.0, 150.0], [200.0, 150.0]], dtype=np.float32)
    q3 = np.array([[400.0, 60.0], [470.0, 60.0], [470.0, 160.0], [400.0, 160.0]], dtype=np.float32)
    targets = [
        (0, q1, False, False, (10.0, 10.0, 70.0, 110.0)),  # card from hand_supervised=False tile
        (2, q2, True, True, (200.0, 50.0, 280.0, 150.0)),   # hand from hand_supervised=True tile
        (0, q3, False, True, (400.0, 60.0, 470.0, 160.0)),  # overflow beyond max_targets=2 -> ignore!
    ]
    t_arr, ign = clip_and_pack_quad_targets(targets, [], max_targets=2)
    assert t_arr.shape == (2, 15)
    assert t_arr[0, 0] == 0.0 and t_arr[0, 14] == 0.0
    assert t_arr[1, 0] == 2.0 and t_arr[1, 14] == 1.0
    assert ign == [[400.0, 60.0, 470.0, 160.0]]


def test_quad_canonicalization_and_projective_homography() -> None:
    # Counter-clockwise landscape card -> wound CW and rolled so p0->p1 is short edge
    ccw = np.array([[0.0, 0.0], [0.0, 60.0], [100.0, 60.0], [100.0, 0.0]], dtype=np.float32)
    canon, ratio = canonicalize_quad_np(ccw, is_card=True)
    e01 = float(np.hypot(*(canon[1] - canon[0])))
    e12 = float(np.hypot(*(canon[2] - canon[1])))
    assert e01 < e12
    assert ratio == pytest.approx(0.6, abs=1e-4)

    rng = random.Random(42)
    h_mat = build_projective_matrix(1280, 720, 960, 544, rng, QuadAugment(perspective_prob=1.0))
    assert h_mat.shape == (3, 3) and np.all(np.isfinite(h_mat))
    pts = np.array([[200.0, 200.0], [400.0, 200.0], [400.0, 480.0], [200.0, 480.0]], dtype=np.float32)
    warped = transform_points_homography(pts, h_mat)
    assert warped.shape == (4, 2) and np.all(np.isfinite(warped))


def test_quad_cli_flags_present_in_help(capsys) -> None:
    with pytest.raises(SystemExit) as e1:
        cli.main(["train-detector", "--help"])
    assert e1.value.code == 0
    out1 = capsys.readouterr().out
    assert "--quad" in out1 and "--arch" in out1

    with pytest.raises(SystemExit) as e2:
        cli.main(["export", "--help"])
    assert e2.value.code == 0
    out2 = capsys.readouterr().out
    assert "--quad" in out2 and "--int8-weights" in out2 and "--backbone" in out2


def test_quad_corner_loss_permutation_invariance_torch() -> None:
    torch = pytest.importorskip("torch")
    from cardvision.train_detector.quad import compute_quad_convexity_loss, compute_quad_corner_loss

    # Card quad (rectangle 60x100) rotated by 180 deg must have 0 corner loss; 90 deg has >0 loss unless square/hand or four_way_all
    gt = torch.tensor([[10.0, 10.0, 70.0, 10.0, 70.0, 110.0, 10.0, 110.0]], dtype=torch.float32)
    pred_180 = torch.cat([gt[:, 4:8], gt[:, 0:4]], dim=1)
    pred_90 = torch.cat([gt[:, 2:8], gt[:, 0:2]], dim=1)
    diag = torch.tensor([[116.6]], dtype=torch.float32)
    is_card = torch.tensor([False])
    is_hand = torch.tensor([True])

    assert float(compute_quad_corner_loss(pred_180, gt, diag, is_card)[0]) == pytest.approx(0.0, abs=1e-6)
    assert float(compute_quad_corner_loss(pred_90, gt, diag, is_card)[0]) > 0.1
    assert float(compute_quad_corner_loss(pred_90, gt, diag, is_hand)[0]) == pytest.approx(0.0, abs=1e-6)
    assert float(compute_quad_corner_loss(pred_90, gt, diag, is_card, four_way_all=True)[0]) == pytest.approx(0.0, abs=1e-6)

    # Convex CW quad has zero convexity penalty; self-crossing bowtie has strictly positive penalty.
    bowtie = torch.tensor([[10.0, 10.0, 70.0, 110.0, 70.0, 10.0, 10.0, 110.0]], dtype=torch.float32)
    assert float(compute_quad_convexity_loss(gt, diag)[0]) == pytest.approx(0.0, abs=1e-6)
    assert float(compute_quad_convexity_loss(bowtie, diag)[0]) > 0.05


def test_build_yolox_quad_train_and_eval_forward_contract() -> None:
    torch = pytest.importorskip("torch")
    pytest.importorskip("yolox")
    from cardvision.train_detector.quad import build_yolox_quad

    m = build_yolox_quad("yolox-nano", num_classes=3).train()
    x = torch.zeros(2, 3, 384, 640)
    t = torch.zeros(2, 6, 15)
    t[0, 0] = torch.tensor([0, 100, 100, 60, 84, 70, 58, 130, 58, 130, 142, 70, 142, 0, 0])
    t[1, 0] = torch.tensor([2, 200, 180, 90, 90, 155, 135, 245, 135, 245, 225, 155, 225, 1, 1])
    m.head.ignore_boxes = [torch.zeros(0, 4), torch.tensor([[50.0, 50.0, 110.0, 134.0]])]
    m.head.hand_supervised = [False, True]
    out = m(x, t)
    loss = out["total_loss"] if isinstance(out, dict) else out[0]
    assert torch.isfinite(loss)
    assert "loss_convex" in m.head.last_loss_components
    m.eval()
    with torch.no_grad():
        ev = m(x[:1])
    assert tuple(ev.shape) == (1, 5040, 16)
