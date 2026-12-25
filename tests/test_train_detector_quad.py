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
    build_projective_matrix,
    canonicalize_quad_np,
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
    from cardvision.train_detector.quad import compute_quad_corner_loss

    # Card quad (rectangle 60x100) rotated by 180 deg must have 0 corner loss; 90 deg has >0 loss unless square/hand
    gt = torch.tensor([[10.0, 10.0, 70.0, 10.0, 70.0, 110.0, 10.0, 110.0]], dtype=torch.float32)
    pred_180 = torch.cat([gt[:, 4:8], gt[:, 0:4]], dim=1)
    pred_90 = torch.cat([gt[:, 2:8], gt[:, 0:2]], dim=1)
    diag = torch.tensor([[116.6]], dtype=torch.float32)
    is_card = torch.tensor([False])
    is_hand = torch.tensor([True])

    assert float(compute_quad_corner_loss(pred_180, gt, diag, is_card)[0]) == pytest.approx(0.0, abs=1e-6)
    assert float(compute_quad_corner_loss(pred_90, gt, diag, is_card)[0]) > 0.1
    assert float(compute_quad_corner_loss(pred_90, gt, diag, is_hand)[0]) == pytest.approx(0.0, abs=1e-6)
