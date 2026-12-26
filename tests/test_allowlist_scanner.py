# SPDX-License-Identifier: Apache-2.0
"""Tests for candidate-set restriction (allowlist filter/boost + identity expansion),
opt-in topK distinct-identity candidates, exclude_rects, CardAppearanceScanner, and scan_video."""

from __future__ import annotations

import numpy as np
import pytest

from cardvision.detect.detector import Detection
from cardvision.infer.cli import _load_allowlist, _parse_exclude_rects
from cardvision.infer.pipeline import Pipeline, card_json
from cardvision.infer.scanner import CardAppearanceScanner, ScannerOptions, scan_video
from cardvision.recognize.accept import AcceptRule
from cardvision.recognize.looks import NO_OTHER_IDENTITY
from cardvision.recognize.recognizer import Recognizer


def _unit(*vals: float) -> np.ndarray:
    arr = np.array(vals, dtype=np.float32)
    return arr / np.linalg.norm(arr)


class _StubSession:
    """Fake ORT session mapping crop mean red channel to 4-dim unit embeddings."""

    def get_inputs(self):
        return [type("I", (), {"name": "image", "shape": [None, 3, 4, 4]})()]

    def get_outputs(self):
        return [type("O", (), {"name": "embeddings", "shape": [None, 4]})()]

    def run(self, _names, feeds):
        batch = next(iter(feeds.values()))  # (B, 3, H, W)
        out = []
        for sample in batch:
            r_mean = float(sample[0].mean())
            if r_mean < -0.5:
                out.append(_unit(1.0, 0.0, 0.0, 0.0))  # CARD-A
            elif r_mean < 0.0:
                out.append(_unit(0.95, 0.31, 0.0, 0.0))  # CARD-A-P (alt-art)
            elif r_mean < 0.5:
                out.append(_unit(0.0, 1.0, 0.0, 0.0))  # CARD-B
            else:
                out.append(_unit(0.0, 0.0, 1.0, 0.0))  # CARD-C
        return [np.stack(out, axis=0).astype(np.float32)]


def _fake_preprocess(crop: np.ndarray) -> np.ndarray:
    # Map crop mean red (0..255) to [-1, +1] in channel 0
    val = (float(crop[..., 0].mean()) - 127.5) / 127.5
    arr = np.zeros((3, 4, 4), dtype=np.float32)
    arr[0, :, :] = val
    return arr


def _make_recognizer() -> Recognizer:
    ids = ["CARD-A", "CARD-A-P", "CARD-B", "CARD-C"]
    rows = np.stack([
        _unit(1.0, 0.0, 0.0, 0.0),
        _unit(0.95, 0.31, 0.0, 0.0),
        _unit(0.0, 1.0, 0.0, 0.0),
        _unit(0.0, 0.0, 1.0, 0.0),
    ], axis=0)
    names = {"CARD-A": "Alpha", "CARD-A-P": "Alpha", "CARD-B": "Beta", "CARD-C": "Gamma"}
    identities = {"CARD-A": "CARD-A", "CARD-A-P": "CARD-A", "CARD-B": "CARD-B", "CARD-C": "CARD-C"}
    return Recognizer(
        _StubSession(),
        ids,
        rows,
        names,
        AcceptRule(tau=0.62, delta=0.05, rotation_retry=False),
        preprocess=_fake_preprocess,
        identities=identities,
    )


def _solid_crop(r: int) -> np.ndarray:
    crop = np.zeros((32, 32, 3), dtype=np.uint8)
    crop[..., 0] = r
    return crop


def test_allowlist_filter_identity_expansion_boost_and_top_k():
    rec = _make_recognizer()
    # r=100 -> mean norm ~ -0.21 -> matches CARD-A-P (alt-art printing of CARD-A)
    crop_alt_a = _solid_crop(100)

    # Identity-expanded allowlist ["CARD-A"] also allows alt-art "CARD-A-P".
    r_exp = rec.recognize([crop_alt_a], allowlist=["CARD-A"], expand_identity_groups=True, top_k=3)[0]
    assert r_exp.accepted is True
    assert r_exp.card_id == "CARD-A-P"
    assert r_exp.margin == pytest.approx(r_exp.similarity - NO_OTHER_IDENTITY, abs=1e-6)
    assert r_exp.top_k is not None and len(r_exp.top_k) == 1

    # Exact mode restricts strictly to CARD-A printing.
    r_exact = rec.recognize([crop_alt_a], allowlist=["CARD-A"], expand_identity_groups=False)[0]
    assert r_exact.card_id == "CARD-A"

    # Empty / unmatched filter allowlist fails closed (never falls back to full bank).
    r_empty = rec.recognize([crop_alt_a], allowlist=[], top_k=3)[0]
    assert r_empty.accepted is False
    assert r_empty.card_id is None
    assert r_empty.top_id == ""
    assert r_empty.top_k == ()

    # Soft boost lifts allowed card without hiding strong off-deck cards.
    crop_c = _solid_crop(230)
    r_boost = rec.recognize([crop_c], allowlist=["CARD-B"], allowlist_mode="boost", allowlist_boost=0.08, top_k=3)[0]
    assert r_boost.accepted is True
    assert r_boost.card_id == "CARD-C"
    assert r_boost.top_k is not None and len(r_boost.top_k) == 3
    assert [c.name for c in r_boost.top_k] == ["Gamma", "Beta", "Alpha"]

    # score_rows and top_k helpers match directly.
    rows = rec.score_rows([crop_alt_a], allowlist=["CARD-B", "CARD-C"])
    assert np.isneginf(rows[0, 0]) and np.isneginf(rows[0, 1])
    tk = rec.top_k([crop_alt_a], k=2, allowlist=["CARD-B", "CARD-C"])[0]
    assert [c.card_id for c in tk] == ["CARD-B", "CARD-C"]


class _StubDetector:
    def __init__(self, schedule: list[list[Detection]]) -> None:
        self.schedule = schedule
        self.calls = 0

    def detect(self, _rgb: np.ndarray) -> list[Detection]:
        idx = self.calls
        self.calls += 1
        return self.schedule[idx] if idx < len(self.schedule) else self.schedule[-1]


def test_pipeline_exclude_rects_top_k_json_and_scanner_end_to_end():
    rec = _make_recognizer()
    det_a = Detection(x=20.0, y=20.0, width=40.0, height=40.0, score=0.95, cls=0)
    det_overlay = Detection(x=110.0, y=5.0, width=40.0, height=40.0, score=0.95, cls=0)
    det_b = Detection(x=20.0, y=70.0, width=40.0, height=40.0, score=0.95, cls=0)
    det = _StubDetector([[det_a, det_overlay], [det_a, det_overlay], [det_a, det_b], [det_b], [det_b]])
    pipe = Pipeline(det, rec, min_width=160, max_width=160, min_crop_px=20)

    def mk_frame(a=False, b=False, overlay_r=230, extra_r=None):
        rgb = np.full((120, 160, 3), 10, dtype=np.uint8)
        if a:
            rgb[20:60, 20:60, 0] = 30  # CARD-A
        if b:
            rgb[70:110, 20:60, 0] = 160  # CARD-B
        if overlay_r is not None:
            rgb[5:45, 110:150, 0] = overlay_r
        if extra_r is not None:
            rgb[70:100, 80:110, 0] = extra_r
        return rgb

    events: list[str] = []
    scanner = CardAppearanceScanner(
        pipe,
        ScannerOptions(
            allowlist=("CARD-A", "CARD-B"),
            top_k=2,
            exclude_rects=((0.625, 0.0, 0.375, 0.5),),
            confirm_frames=2,
            confirm_window_sec=3.0,
            disappear_after_sec=4.0,
            cooldown_sec=30.0,
            discontinuity_forward_sec=10.0,
            on_event=lambda ev: events.append(f"{ev.kind}:{ev.appearance.card_id}"),
        ),
    )

    # t=0: overlay excluded, CARD-A pending, topK present in card_json.
    s0 = scanner.push(mk_frame(a=True, overlay_r=230), 0.0)
    assert s0.static_skipped is False
    assert s0.result is not None and len(s0.result.faces) == 1
    assert "topK" in card_json(s0.result.faces[0])
    assert det.calls == 1

    # t=1: pending CARD-A forces verification on static board -> confirms cleanly (no 2-hit starvation)!
    s1 = scanner.push(mk_frame(a=True, overlay_r=120), 1.0)
    assert s1.static_skipped is False
    assert det.calls == 2
    assert events == ["appear:CARD-A"]
    assert [a.card_id for a in s1.suggestions] == ["CARD-A"]

    # t=1.5: now settled with no pending/missed cards and only excluded overlay changed -> Tile-Max MAD static skip!
    s1b = scanner.push(mk_frame(a=True, overlay_r=190), 1.5)
    assert s1b.static_skipped is True
    assert det.calls == 2

    # t=2: CARD-B enters -> non-static analysis runs!
    s2 = scanner.push(mk_frame(a=True, b=True, overlay_r=120), 2.0)
    assert s2.static_skipped is False
    assert det.calls == 3

    scanner.suppress("CARD-A", 30.0, 2.0)
    assert scanner.suggestions(now_sec=10.0) == ()
    assert [a.card_id for a in scanner.suggestions(now_sec=33.0)] == ["CARD-A"]

    # t=3: CARD-B confirms on 2nd sighting.
    scanner.push(mk_frame(a=False, b=True, overlay_r=120), 3.0)
    # t=8: CARD-A absent >= 4s -> disappears.
    s4 = scanner.push(mk_frame(a=False, b=True, overlay_r=120, extra_r=180), 8.0)
    assert any(e.kind == "disappear" and e.appearance.card_id == "CARD-A" for e in s4.events)

    done = scanner.finish()
    assert [a.card_id for a in done] == ["CARD-A", "CARD-B"]
    assert all(not a.active for a in done)

    # scan_video helper works cleanly on an iterable.
    det2 = _StubDetector([[det_a]])
    pipe2 = Pipeline(det2, rec, min_width=160, max_width=160, min_crop_px=20)
    apps = scan_video(
        pipe2,
        [(mk_frame(a=True), 1.0), (mk_frame(a=True, extra_r=120), 2.0)],
        ScannerOptions(confirm_frames=2, tile_mad_threshold=0.0),
    )
    assert len(apps) == 1 and apps[0].card_id == "CARD-A" and apps[0].sightings == 2


def test_cli_allowlist_and_exclude_rect_parsers(tmp_path):
    txt = tmp_path / "deck.txt"
    txt.write_text("# comment\nOGN-001\n\nOGN-002 # inline\n", encoding="utf-8")
    assert _load_allowlist(txt) == ["OGN-001", "OGN-002"]

    js = tmp_path / "deck.json"
    js.write_text('["OGN-001", "OGN-003"]', encoding="utf-8")
    assert _load_allowlist(js) == ["OGN-001", "OGN-003"]

    assert _parse_exclude_rects(["0,0,0.25,0.5", "0.75, 0.5, 0.25, 0.5"]) == [(0.0, 0.0, 0.25, 0.5), (0.75, 0.5, 0.25, 0.5)]
    with pytest.raises(ValueError):
        _parse_exclude_rects(["0,0,0,0.5"])


def test_scanner_clamps_max_boxes_and_expires_missed_cards_on_static_frames():
    from cardvision.infer.scanner import AppearanceBox, _append_bounded_box

    # Clamping maxBoxesPerAppearance >= 3 keeps first, best, and newest boxes intact.
    boxes: list[AppearanceBox] = []
    for idx, sc in enumerate((0.70, 0.99, 0.72, 0.74, 0.75)):
        _append_bounded_box(boxes, AppearanceBox(float(idx), (0.1, 0.1, 0.2, 0.2), sc), 2)
    assert len(boxes) == 3
    assert boxes[0].t_sec == 0.0
    assert any(b.t_sec == 1.0 and b.score == pytest.approx(0.99) for b in boxes)
    assert boxes[-1].t_sec == 4.0

    # Missed active card on subsequent static empty frames must expire at disappear_after_sec with true t_last_sec.
    rec = _make_recognizer()
    det_a = Detection(x=20.0, y=20.0, width=40.0, height=40.0, score=0.95, cls=0)
    det = _StubDetector([[det_a], [det_a], [], [], [], []])
    pipe = Pipeline(det, rec, min_width=160, max_width=160, min_crop_px=20)

    with_card = np.full((120, 160, 3), 10, dtype=np.uint8)
    with_card[20:60, 20:60, 0] = 30
    empty = np.full((120, 160, 3), 10, dtype=np.uint8)

    scanner = CardAppearanceScanner(
        pipe,
        ScannerOptions(confirm_frames=2, disappear_after_sec=4.0, tile_mad_threshold=3.0, discontinuity_forward_sec=10.0),
    )
    assert scanner.push(with_card, 0.0).active == ()
    c1 = scanner.push(with_card, 1.0)
    assert c1.static_skipped is False and [e.kind for e in c1.events] == ["appear"]
    c2 = scanner.push(empty, 2.0)
    assert c2.active[0].t_last_sec == 1.0
    c3 = scanner.push(empty, 3.0)
    assert c3.static_skipped is False and c3.active[0].t_last_sec == 1.0
    c5 = scanner.push(empty, 5.0)
    assert c5.static_skipped is False and c5.active == ()
    assert len(c5.events) == 1 and c5.events[0].kind == "disappear" and c5.events[0].appearance.t_last_sec == 1.0
    assert scanner.push(empty, 6.0).static_skipped is True
