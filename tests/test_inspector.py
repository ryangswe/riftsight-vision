# SPDX-License-Identifier: Apache-2.0
"""Tests for Step 3A Python debug inspector: boost decomposition, droppedBoxes, and --inspect-out."""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
from PIL import Image

from cardvision.core.preprocess import FULL128, preprocessor
from cardvision.detect import Detection
from cardvision.infer import (
    Card,
    DroppedBox,
    Pipeline,
    card_json,
    classify_card_reason,
    inspect_frame_record,
    reconstruct_model_input_rgb,
    write_frame_inspection,
)
from cardvision.recognize import AcceptRule, Recognition, Recognizer


def _unit(*vals: float) -> np.ndarray:
    vec = np.array(vals, dtype=np.float32)
    return vec / float(np.linalg.norm(vec))


class _FakeSession:
    """Stub ONNX session mapping crop average red channel to a 4-d unit embedding."""

    def get_inputs(self):
        class _In:
            name = "image"

        return [_In()]

    def get_outputs(self):
        class _Out:
            name = "embedding"
            shape = [None, 4]

        return [_Out()]

    def run(self, _names, feeds):
        batch = next(iter(feeds.values()))  # (B, 3, H, W) float32 in [-1, 1]
        out = []
        for sample in batch:
            mean_r = float(sample[0].mean())
            if mean_r < -0.3:
                out.append(_unit(0.2, 0.69, 0.72, 0.0))
            elif mean_r < 0.3:
                out.append(_unit(1.0, 0.0, 0.0, 0.0))
            else:
                out.append(_unit(0.0, 0.0, 0.0, 1.0))
        return [np.stack(out, axis=0).astype(np.float32)]


class _FakeDetector:
    threshold = 0.25

    def __init__(self, detections: list[Detection]) -> None:
        self._detections = detections

    def detect(self, _rgb: np.ndarray) -> list[Detection]:
        return list(self._detections)

    def look(self, _rgb: np.ndarray) -> tuple[list[Detection], float]:
        best = max((d.score for d in self._detections), default=0.0)
        return list(self._detections), best


def _make_recognizer() -> Recognizer:
    ids = ["CARD-A", "CARD-B", "CARD-C"]
    rows = np.stack([_unit(1, 0, 0, 0), _unit(0, 1, 0, 0), _unit(0, 0, 1, 0)], axis=0)
    names = {"CARD-A": "Alpha", "CARD-B": "Beta", "CARD-C": "Gamma"}
    return Recognizer(
        _FakeSession(),  # type: ignore[arg-type]
        ids,
        rows,
        names,
        AcceptRule(tau=0.62, delta=0.05, rotation_retry=False),
        preprocessor(FULL128),
    )


def test_top_k_exposes_raw_similarity_and_boost_delta_only_for_boosted_candidates() -> None:
    rec = _make_recognizer()
    crop = np.full((64, 64, 3), 20, dtype=np.uint8)  # mean_r < -0.3 -> favors C (0.72) over B (0.69)

    plain = rec.recognize([crop], top_k=3)[0]
    assert plain.top_k is not None
    assert plain.top_k[0].card_id == "CARD-C"
    assert all(c.raw_similarity is None and c.boost_delta is None for c in plain.top_k)

    boosted = rec.recognize(
        [crop],
        allowlist=["CARD-B"],
        allowlist_mode="boost",
        allowlist_boost=0.08,
        top_k=3,
    )[0]
    assert boosted.top_k is not None
    assert boosted.top_k[0].card_id == "CARD-B"
    assert boosted.top_k[0].boost_delta == 0.08
    assert boosted.top_k[0].raw_similarity is not None
    assert abs((boosted.top_k[0].similarity - boosted.top_k[0].raw_similarity) - 0.08) < 1e-6
    assert boosted.top_k[1].card_id == "CARD-C"
    assert boosted.top_k[1].raw_similarity is None
    assert boosted.top_k[1].boost_delta is None

    serialized = card_json(Card(index=0, box=(10.0, 10.0, 50.0, 60.0), score=0.95, cls=0, recognition=boosted))
    assert serialized["topK"][0]["boostDelta"] == 0.08
    assert "rawSimilarity" in serialized["topK"][0]
    assert "boostDelta" not in serialized["topK"][1]
    assert "rawSimilarity" not in serialized["topK"][1]


def test_pipeline_include_dropped_boxes_and_write_frame_inspection(tmp_path: Path) -> None:
    rec = _make_recognizer()
    dets = [
        Detection(x=10.0, y=10.0, width=40.0, height=50.0, score=0.95, cls=0),  # valid face
        Detection(x=120.0, y=5.0, width=36.0, height=44.0, score=0.91, cls=0),  # excluded_rect
        Detection(x=70.0, y=80.0, width=10.0, height=12.0, score=0.72, cls=0),  # too_small
    ]
    pipeline = Pipeline(_FakeDetector(dets), rec, min_width=160, max_width=160, min_crop_px=20)  # type: ignore[arg-type]
    frame = np.full((120, 160, 3), 128, dtype=np.uint8)
    excludes = [(0.7, 0.0, 0.3, 0.5)]

    plain = pipeline.analyze(frame, name="f0.png", exclude_rects=excludes, top_k=3)
    assert len(plain.cards) == 1
    assert "droppedBoxes" not in plain.to_json()

    inspected = pipeline.analyze(
        frame,
        name="f0.png",
        source="clip.mp4",
        t=1.25,
        exclude_rects=excludes,
        allowlist=["CARD-A"],
        allowlist_mode="boost",
        allowlist_boost=0.06,
        top_k=3,
        include_dropped_boxes=True,
    )
    payload = inspected.to_json()
    assert "droppedBoxes" in payload
    assert [d["reason"] for d in payload["droppedBoxes"]] == ["excluded_rect", "too_small"]
    assert inspected.dropped_boxes == (
        DroppedBox(box=(120.0, 5.0, 36.0, 44.0), score=0.91, cls=0, reason="excluded_rect"),
        DroppedBox(box=(70.0, 80.0, 10.0, 12.0), score=0.72, cls=0, reason="too_small"),
    )

    out_dir = tmp_path / "inspect"
    record = write_frame_inspection(out_dir, inspected, rec.rule, rec.preprocess)
    assert record["schemaVersion"] == 1
    assert record["summary"] == {
        "totalRaw": 3,
        "active": 1,
        "named": 1,
        "rejected": 0,
        "backs": 0,
        "dropped": 2,
        "droppedExcluded": 1,
        "droppedSmall": 1,
    }
    box0 = record["boxes"][0]
    assert box0["reason"] == "accepted"
    assert box0["topK"][0]["boostDelta"] == 0.06
    assert (out_dir / box0["rawCropPath"]).is_file()
    assert (out_dir / box0["modelInputCropPath"]).is_file()
    with Image.open(out_dir / box0["modelInputCropPath"]) as im:
        assert im.size == (128, 128)
    lines = (out_dir / "inspection.jsonl").read_text(encoding="utf-8").strip().splitlines()
    assert len(lines) == 1
    assert json.loads(lines[0])["summary"]["dropped"] == 2


def test_classify_card_reason_and_reconstruct_rotation() -> None:
    rule = AcceptRule(tau=0.62, delta=0.05, rotation_retry=False)
    base = Recognition(
        name=None,
        card_id=None,
        top_id="CARD-A",
        top_name="Alpha",
        similarity=0.50,
        margin=0.10,
        look=0,
        retried=False,
        tau_passed=False,
        accepted=False,
    )
    assert classify_card_reason(Card(0, (0, 0, 30, 30), 0.9, 0, base), rule)[0] == "below_tau"
    assert classify_card_reason(Card(0, (0, 0, 30, 30), 0.9, 1, None), rule)[0] == "card_back"

    # Bright red top-left quadrant rotated 90° CCW (look=1) lands in bottom-left quadrant.
    crop = np.full((32, 32, 3), 10, dtype=np.uint8)
    crop[:16, :16] = (250, 20, 20)
    upright = reconstruct_model_input_rgb(crop, 0, preprocessor(FULL128))
    ccw90 = reconstruct_model_input_rgb(crop, 1, preprocessor(FULL128))
    assert upright.shape == (128, 128, 3)
    assert int(upright[0, 0, 0]) > 230 and int(upright[127, 0, 0]) < 30
    assert int(ccw90[0, 0, 0]) < 30 and int(ccw90[127, 0, 0]) > 230

    # inspect_frame_record stays clean even without crop paths
    rec_only = inspect_frame_record(
        Pipeline(_FakeDetector([]), _make_recognizer()).analyze(np.zeros((120, 160, 3), dtype=np.uint8)),  # type: ignore[arg-type]
        rule,
    )
    assert rec_only["summary"]["totalRaw"] == 0


def test_cli_rejects_inspect_out_with_scan(tmp_path: Path, capsys) -> None:
    import argparse

    from cardvision.infer import cli as infer_cli

    img = tmp_path / "frame.png"
    Image.fromarray(np.zeros((64, 64, 3), dtype=np.uint8)).save(img)
    parser = argparse.ArgumentParser()
    infer_cli.add_arguments(parser)
    args = parser.parse_args([
        str(img),
        "--release",
        str(tmp_path / "release.json"),
        "--scan",
        "--inspect-out",
        str(tmp_path / "inspect"),
    ])
    rc = infer_cli.run(args)
    assert rc == 2
    assert "--inspect-out cannot be combined with --scan" in capsys.readouterr().err
