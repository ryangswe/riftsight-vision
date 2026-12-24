# SPDX-License-Identifier: Apache-2.0
"""Opt-in Python debug inspector (``cardvision infer --inspect-out DIR``).

Writes structured per-frame diagnostics JSONL (aligned with ``browser/demo/inspector-core.ts``:
raw boxes, explicit rejection reasons, Top-K matches with ``rawSimilarity`` / ``boostDelta``,
spatial/geometric verification evidence, and ``droppedBoxes``) plus exact raw & preprocessed
ONNX model-input crop PNG thumbnails into an external work folder outside the repository.
"""

from __future__ import annotations

import json
from collections.abc import Mapping
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

from cardvision.core.onnx import Preprocess
from cardvision.core.preprocess import is_unit_range_preprocess, rot4
from cardvision.detect.quad import quad_tilt_deg
from cardvision.infer.pipeline import Card, FrameResult, reported_box
from cardvision.recognize.accept import AcceptRule
from cardvision.recognize.looks import NO_OTHER_IDENTITY


def reason_label(reason: str, accept: AcceptRule, *, class_name: str = "other") -> str:
    """Human-readable label mirroring ``browser/demo/inspector-core.ts#reasonLabelOf``."""
    if reason == "accepted":
        return "Accepted"
    if reason == "below_tau":
        return f"Rejected: similarity < τ ({accept.tau:.2f})"
    if reason == "below_delta":
        return f"Rejected: margin < δ ({accept.delta:.2f})"
    if reason == "below_tau_and_delta":
        return f"Rejected: sim < τ ({accept.tau:.2f}) & margin < δ ({accept.delta:.2f})"
    if reason == "allowlist_filtered":
        return "Rejected: allowlist filtered out all candidates"
    if reason == "card_back":
        return "Skipped: card back (not embedded)"
    if reason == "non_face":
        return f"Skipped: non-face class ({class_name})"
    if reason == "excluded_rect":
        return "Dropped: inside excludeRect mask"
    if reason == "too_small":
        return "Dropped: crop smaller than minCropPx"
    return reason


def classify_card_reason(card: Card, accept: AcceptRule) -> tuple[str, str]:
    """Return ``(reason_code, human_label)`` for one active ``Card``."""
    rec = card.recognition
    if rec is None:
        code = "card_back" if card.class_name == "back" else "non_face"
        return code, reason_label(code, accept, class_name=card.class_name)
    if rec.top_id == "" and rec.similarity <= NO_OTHER_IDENTITY + 1e-6:
        return "allowlist_filtered", reason_label("allowlist_filtered", accept)
    sim_low = rec.similarity < accept.tau
    margin_low = rec.margin < accept.delta
    if sim_low and margin_low:
        return "below_tau_and_delta", reason_label("below_tau_and_delta", accept)
    if sim_low:
        return "below_tau", reason_label("below_tau", accept)
    if margin_low:
        return "below_delta", reason_label("below_delta", accept)
    if rec.accepted:
        return "accepted", reason_label("accepted", accept)
    return "below_tau", reason_label("below_tau", accept)


def reconstruct_model_input_rgb(crop_rgb: np.ndarray, look: int, preprocess: Preprocess) -> np.ndarray:
    """Apply the recognizer's exact preprocessing + quarter-turn rotation and denormalize back to uint8 RGB."""
    tensor = rot4(preprocess(crop_rgb))[look % 4]  # (3, H, W) float32 in [0, 1] or [-1, 1]
    scaled = tensor * 255.0 if is_unit_range_preprocess(preprocess) else (tensor * 0.5 + 0.5) * 255.0
    chw = np.clip(np.rint(scaled), 0, 255).astype(np.uint8)
    return np.ascontiguousarray(np.transpose(chw, (1, 2, 0)))


def inspect_frame_record(
    result: FrameResult,
    accept: AcceptRule,
    *,
    raw_crop_paths: Mapping[int, str] | None = None,
    model_crop_paths: Mapping[int, str] | None = None,
) -> dict[str, Any]:
    """Build the TS/Python-aligned debug inspection JSON object for one frame."""
    boxes_out: list[dict[str, Any]] = []
    named = rejected = backs = 0

    for idx, card in enumerate(result.cards, start=1):
        code, label = classify_card_reason(card, accept)
        rec = card.recognition
        if rec is None:
            backs += 1
        elif code == "accepted":
            named += 1
        else:
            rejected += 1

        top_k_out: list[dict[str, Any]] = []
        if rec is not None and rec.top_k is not None:
            for cand in rec.top_k:
                entry: dict[str, Any] = {
                    "cardId": cand.card_id,
                    "name": cand.name,
                    "similarity": round(cand.similarity, 6),
                    "margin": round(0.0 if cand.margin is None else cand.margin, 6),
                }
                if cand.raw_similarity is not None:
                    entry["rawSimilarity"] = round(cand.raw_similarity, 6)
                if cand.boost_delta is not None:
                    entry["boostDelta"] = round(cand.boost_delta, 6)
                top_k_out.append(entry)

        entry_box: dict[str, Any] = {
            "index": idx,
            "sourceKind": "active",
            "box": reported_box(card.box),
            "detectorScore": round(card.score, 6),
            "cls": card.cls,
            "className": card.class_name,
            "reason": code,
            "reasonLabel": label,
            "cardId": rec.card_id if rec is not None else None,
            "name": rec.name if rec is not None else None,
            "topId": rec.top_id if (rec is not None and rec.top_id != "") else None,
            "topName": rec.top_name if (rec is not None and rec.top_id != "") else None,
            "similarity": round(rec.similarity, 6) if (rec is not None and rec.similarity > NO_OTHER_IDENTITY + 1e-6) else None,
            "margin": round(rec.margin, 6) if (rec is not None and rec.similarity > NO_OTHER_IDENTITY + 1e-6) else None,
            "look": rec.look if rec is not None else None,
            "retried": rec.retried if rec is not None else False,
            "topK": top_k_out,
        }
        if card.quad is not None:
            entry_box["quad"] = [[round(float(x), 3), round(float(y), 3)] for x, y in card.quad]
            entry_box["rotationDeg"] = round(float(quad_tilt_deg(card.quad)), 2)
        if rec is not None and rec.tilted is not None:
            if "rotationDeg" not in entry_box:
                entry_box["rotationDeg"] = round(float(rec.tilted.tilt), 2)
            entry_box["tilted"] = rec.tilted.to_json()
        if rec is not None and rec.geometric is not None:
            entry_box["stage"] = rec.geometric.to_json()
        if raw_crop_paths is not None and card.index in raw_crop_paths:
            entry_box["rawCropPath"] = raw_crop_paths[card.index]
        if model_crop_paths is not None and card.index in model_crop_paths:
            entry_box["modelInputCropPath"] = model_crop_paths[card.index]
        boxes_out.append(entry_box)

    dropped_out: list[dict[str, Any]] = []
    dropped_excluded = dropped_small = 0
    for offset, dropped in enumerate(result.dropped_boxes, start=len(result.cards) + 1):
        if dropped.reason == "excluded_rect":
            dropped_excluded += 1
        else:
            dropped_small += 1
        dropped_entry: dict[str, Any] = {
            "index": offset,
            "sourceKind": "dropped",
            "box": reported_box(dropped.box),
            "detectorScore": round(dropped.score, 6),
            "cls": dropped.cls,
            "className": dropped.class_name,
            "reason": dropped.reason,
            "reasonLabel": reason_label(dropped.reason, accept),
            "cardId": None,
            "name": None,
            "topId": None,
            "topName": None,
            "similarity": None,
            "margin": None,
            "look": None,
            "retried": False,
            "topK": [],
        }
        if dropped.quad is not None:
            dropped_entry["quad"] = [[round(float(x), 3), round(float(y), 3)] for x, y in dropped.quad]
            dropped_entry["rotationDeg"] = round(float(quad_tilt_deg(dropped.quad)), 2)
        dropped_out.append(dropped_entry)

    return {
        "schemaVersion": 1,
        "source": result.source,
        "frameName": result.name,
        "t": result.t,
        "frame": {"width": result.frame_width, "height": result.frame_height},
        "analysis": {"width": result.analysis_width, "height": result.analysis_height},
        "accept": {"tau": accept.tau, "delta": accept.delta},
        "ms": result.ms,
        "summary": {
            "totalRaw": len(result.cards) + len(result.dropped_boxes),
            "active": len(result.cards),
            "named": named,
            "rejected": rejected,
            "backs": backs,
            "dropped": len(result.dropped_boxes),
            "droppedExcluded": dropped_excluded,
            "droppedSmall": dropped_small,
        },
        "boxes": boxes_out,
        "droppedBoxes": dropped_out,
    }


def write_frame_inspection(
    out_dir: str | Path,
    result: FrameResult,
    accept: AcceptRule,
    preprocess: Preprocess,
) -> dict[str, Any]:
    """Write exact raw + ONNX input crop PNGs and append the frame record to ``inspection.jsonl``."""
    root = Path(out_dir)
    crops_dir = root / "crops"
    crops_dir.mkdir(parents=True, exist_ok=True)
    stem = Path(result.name or "frame").stem
    raw_paths: dict[int, str] = {}
    model_paths: dict[int, str] = {}

    for card in result.cards:
        if card.crop is None or card.recognition is None or card.crop.size == 0:
            continue
        raw_rel = f"crops/{stem}_box{card.index}_raw.png"
        model_rel = f"crops/{stem}_box{card.index}_onnx.png"
        Image.fromarray(card.crop).save(root / raw_rel)
        model_rgb = reconstruct_model_input_rgb(card.crop, card.recognition.look, preprocess)
        Image.fromarray(model_rgb).save(root / model_rel)
        raw_paths[card.index] = raw_rel
        model_paths[card.index] = model_rel

    record = inspect_frame_record(result, accept, raw_crop_paths=raw_paths, model_crop_paths=model_paths)
    with (root / "inspection.jsonl").open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(record) + "\n")
    return record
