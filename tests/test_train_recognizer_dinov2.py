# SPDX-License-Identifier: Apache-2.0
"""Tests for native DINOv2 spatial recognizer config, occlusion cutout, training, and export."""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

from cardvision import cli
from cardvision.train_recognizer.dinov2 import (
    DINOV2_BACKBONES,
    apply_occlusion_cutout,
    parse_dinov2_config,
)


def test_parse_dinov2_config_and_occlusion_cutout(tmp_path: Path) -> None:
    cfg = parse_dinov2_config(
        {
            "contract": "dinov2_224",
            "epochs": 4,
            "batch": 16,
            "model": {"backbone": "dinov2_vits14", "dim": 256, "freeze_blocks": 8},
            "data": {"catalog": "catalog.json", "art": "art"},
            "augment": {"occlusion_prob": 0.6, "occlusion_area_range": [0.15, 0.40]},
        },
        base_dir=tmp_path,
    )
    assert cfg.backbone == "dinov2_vits14" and cfg.dim == 256 and cfg.freeze_blocks == 8
    assert Path(cfg.catalog) == tmp_path / "catalog.json"
    assert Path(cfg.art) == tmp_path / "art"
    assert set(DINOV2_BACKBONES) == {"dinov2_vits14", "patch_vit_tiny"}

    with pytest.raises(ValueError, match="unsupported recognizer backbone"):
        parse_dinov2_config({"backbone": "resnet50"})
    with pytest.raises(ValueError, match="requires contract='dinov2_224'"):
        parse_dinov2_config({"contract": "full128"})

    batch = np.ones((4, 3, 224, 224), dtype=np.float32) * 0.9
    occ = apply_occlusion_cutout(batch, np.random.default_rng(7), prob=1.0, area_range=(0.20, 0.35))
    assert occ.shape == batch.shape
    # Every sample had an occluded patch filled with a different intensity than 0.9
    for i in range(4):
        assert float(np.mean(occ[i] != batch[i])) > 0.10


def test_train_recognizer_cli_has_backbone_flag(capsys) -> None:
    with pytest.raises(SystemExit) as e:
        cli.main(["train-recognizer", "--help"])
    assert e.value.code == 0
    assert "--backbone" in capsys.readouterr().out


def test_patch_vit_tiny_forward_and_training_step_torch(tmp_path: Path) -> None:
    torch = pytest.importorskip("torch")
    from cardvision.train_recognizer.dinov2 import build_dinov2_encoder, train_dinov2_recognizer

    enc = build_dinov2_encoder("patch_vit_tiny", dim=32, pretrained=False, return_spatial=True).eval()
    x = torch.rand(2, 3, 224, 224)
    emb, patches = enc(x)
    assert emb.shape == (2, 32)
    assert patches.shape == (2, 256, 32)
    norms = torch.linalg.norm(emb, dim=-1)
    assert torch.allclose(norms, torch.ones_like(norms), atol=1e-5)

    # End-to-end 2-epoch training smoke test on 4 synthetic card art images
    art_dir = tmp_path / "art"
    art_dir.mkdir()
    cards = []
    rng = np.random.default_rng(11)
    for i in range(4):
        arr = rng.integers(0, 256, size=(96, 68, 3), dtype=np.uint8)
        fname = f"card_{i}.png"
        Image.fromarray(arr).save(art_dir / fname)
        cards.append({"id": f"TST-{i:03d}", "name": f"Card {i}", "art": fname})
    cat_path = tmp_path / "catalog.json"
    cat_path.write_text(
        json.dumps({"game": "toy", "locale": "en", "identity": "printing", "cards": cards}),
        encoding="utf-8",
    )
    cfg = parse_dinov2_config(
        {
            "contract": "dinov2_224",
            "epochs": 2,
            "batch": 4,
            "model": {"backbone": "patch_vit_tiny", "dim": 32, "pretrained": False},
            "data": {"catalog": str(cat_path), "art": str(art_dir)},
        }
    )
    out_dir = tmp_path / "run"
    summary = train_dinov2_recognizer(cfg, out_dir, device="cpu")
    assert summary["epochs"] == 2 and summary["classes"] == 4
    assert (out_dir / "best.pt").is_file() and (out_dir / "last.pt").is_file() and (out_dir / "run.json").is_file()
