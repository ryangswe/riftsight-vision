# SPDX-License-Identifier: Apache-2.0
"""Tests for Layer-2 persistent tabletop ``BoardGraph`` (Python, CLI, and Python-Browser parity)."""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import numpy as np
import pytest

from cardvision import cli
from cardvision.infer.board_graph import (
    BoardCandidate,
    BoardGraph,
    BoardGraphConfig,
    BoardObservation,
    solve_assignment,
)
from test_infer_cli import release, run, setup  # noqa: F401


def _unit_vec(axis: int, dim: int = 8) -> np.ndarray:
    v = np.zeros(dim, dtype=np.float32)
    v[axis % dim] = 1.0
    return v


def _make_obs(
    det_index: int,
    box: tuple[float, float, float, float],
    *,
    card_id: str,
    name: str,
    sim: float,
    margin: float,
    accepted: bool | None = None,
    axis: int | None = None,
    motion: float | None = None,
    cls: int = 0,
) -> BoardObservation:
    raw_acc = (sim >= 0.56 and margin >= 0.055) if accepted is None else accepted
    return BoardObservation(
        det_index=det_index,
        box=box,
        det_score=0.95,
        cls=cls,
        top_candidates=(
            BoardCandidate(identity=card_id, card_id=card_id, name=name, similarity=sim),
            BoardCandidate(identity="RIVAL-X", card_id="RIVAL-X", name="Rival", similarity=sim - margin),
        ),
        top1_sim=sim,
        margin=margin,
        raw_accepted=raw_acc,
        embedding=_unit_vec(axis) if axis is not None else None,
        motion_score=motion,
    )


def test_solve_assignment_rectangular_and_transposed() -> None:
    assert solve_assignment([[4.0, 1.0, 3.0], [2.0, 0.0, 5.0]]) == [(0, 1), (1, 0)]
    assert solve_assignment([[10.0, 2.0], [1.0, 10.0], [9.0, 9.0]]) == [(0, 1), (1, 0)]
    assert solve_assignment([]) == []


def test_board_graph_lock_moving_zstack_burial_and_unstack_recovery() -> None:
    graph = BoardGraph(BoardGraphConfig(record_history=True))
    slot = (100.0, 100.0, 100.0, 140.0)

    s0 = graph.step(0.0, [_make_obs(0, slot, card_id="CARD-A", name="Alpha", sim=0.82, margin=0.20, axis=0)])
    assert len(s0.tracks) == 1
    assert s0.tracks[0].track_id == "T1" and s0.tracks[0].state == "VISIBLE" and s0.tracks[0].locked_card_id == "CARD-A"

    # Aspect flip (tap) + noisy misread -> MOVING, identity frozen.
    tapped = (80.0, 120.0, 140.0, 100.0)
    s1 = graph.step(0.2, [_make_obs(0, tapped, card_id="NOISY-Z", name="Noise", sim=0.48, margin=0.02, accepted=False, axis=0)])
    assert s1.tracks[0].state == "MOVING" and s1.tracks[0].moving_debounced is True
    assert s1.tracks[0].locked_card_id == "CARD-A"

    # Settle back upright (landscape -> portrait flips aspect on 0.4, then 2 settled frames -> VISIBLE)
    graph.step(0.4, [_make_obs(0, slot, card_id="CARD-A", name="Alpha", sim=0.80, margin=0.18, axis=0)])
    graph.step(0.6, [_make_obs(0, slot, card_id="CARD-A", name="Alpha", sim=0.81, margin=0.19, axis=0)])
    s4 = graph.step(0.8, [_make_obs(0, slot, card_id="CARD-A", name="Alpha", sim=0.81, margin=0.19, axis=0)])
    assert s4.tracks[0].state == "VISIBLE" and s4.tracks[0].locked_card_id == "CARD-A"

    # Z-Stack burial: Card B cleanly lands on Card A -> T1 OCCLUDED_BY(["T2"]), T2 VISIBLE (CARD-B).
    s5 = graph.step(1.0, [_make_obs(0, slot, card_id="CARD-B", name="Beta", sim=0.84, margin=0.22, accepted=True, axis=3)])
    by_tid = {t.track_id: t for t in s5.tracks}
    assert by_tid["T1"].state == "OCCLUDED_BY" and by_tid["T1"].occluded_by == ("T2",) and by_tid["T1"].locked_card_id == "CARD-A"
    assert by_tid["T2"].state == "VISIBLE" and by_tid["T2"].locked_card_id == "CARD-B"

    # Z-Unstack: Card B removed, Card A revealed -> T1 restored immediately to VISIBLE!
    s6 = graph.step(1.2, [_make_obs(0, slot, card_id="CARD-A", name="Alpha", sim=0.78, margin=0.16, axis=0)])
    by_tid6 = {t.track_id: t for t in s6.tracks}
    assert by_tid6["T1"].state == "VISIBLE" and by_tid6["T1"].occluded_by == () and by_tid6["T1"].locked_card_id == "CARD-A"
    assert s6.by_det_index[0].track_id == "T1"

    # After empty_remove_sec (1.4s), lifted Card B clears while T1 stays VISIBLE.
    s7 = graph.step(2.8, [_make_obs(0, slot, card_id="CARD-A", name="Alpha", sim=0.80, margin=0.18, axis=0)])
    assert [t.track_id for t in s7.tracks] == ["T1"]


def test_board_graph_discontinuity_bounded_memory_and_bidirectional_vod() -> None:
    live = BoardGraph(BoardGraphConfig(max_removed_tracks=2, empty_remove_sec=0.5))
    with pytest.raises(ValueError, match="record_history=True"):
        live.consolidate_bidirectional()

    # Seek discontinuity resets active tracks and prunes old removed tracks to max_removed_tracks.
    for k in range(5):
        step = live.step(float(k * 10), [_make_obs(0, (20.0 + k * 5, 20.0, 80.0, 110.0), card_id=f"C{k}", name=f"Card {k}", sim=0.8, margin=0.15, axis=k)])
        assert step.discontinuity is (k > 0)
        assert [t.locked_card_id for t in step.tracks] == [f"C{k}"]
    assert len(live._tracks) <= 3  # 1 active + at most max_removed_tracks (2)

    # Bidirectional VOD consolidation (within-track backward fill + pre-emergence buried stack).
    vod = BoardGraph(BoardGraphConfig(record_history=True))
    box = (100.0, 100.0, 100.0, 140.0)
    vod.step(0.0, [_make_obs(0, box, card_id="TOP", name="Top", sim=0.85, margin=0.20, axis=0)])
    vod.step(0.2, [_make_obs(0, box, card_id="TOP", name="Top", sim=0.85, margin=0.20, axis=0)])
    vod.step(0.4, [_make_obs(0, box, card_id="UNDER", name="Under", sim=0.49, margin=0.04, accepted=False, axis=4)])
    vod.step(0.6, [_make_obs(0, box, card_id="UNDER", name="Under", sim=0.83, margin=0.21, accepted=True, axis=4)])
    bidir = vod.consolidate_bidirectional()
    f0_under = next(s for s in bidir[0] if s.locked_card_id == "UNDER")
    assert f0_under.state == "OCCLUDED_BY" and f0_under.occluded_by == ("T1",) and f0_under.propagated_backward is True
    f2_under = next(s for s in bidir[2] if s.locked_card_id == "UNDER")
    assert f2_under.propagated_backward is True and f2_under.confirmed is True


def test_infer_cli_board_graph_flags_and_guards(setup, release, capsys) -> None:  # noqa: F811
    # Fail-fast guards (usage errors exit with code 2)
    assert cli.main(["infer", "a.png", "--bidirectional"]) == 2
    assert "--bidirectional requires --board-graph" in capsys.readouterr().err
    assert cli.main(["infer", "a.png", "--board-graph", "--scan"]) == 2
    assert "--board-graph cannot be combined with --scan" in capsys.readouterr().err

    # Causal --board-graph on toy release image
    code, records, err = run(capsys, str(setup.image), "--release", str(release / "release.json"), "--board-graph")
    assert code == 0, err
    assert len(records) == 1 and "boardGraph" in records[0]
    assert records[0]["boardGraph"]["frameIndex"] == 0
    assert isinstance(records[0]["boardGraph"]["tracks"], list)

    # Bidirectional --board-graph --bidirectional on toy release image
    code_b, records_b, err_b = run(
        capsys, str(setup.image), "--release", str(release / "release.json"), "--board-graph", "--bidirectional"
    )
    assert code_b == 0, err_b
    assert len(records_b) == 1 and records_b[0]["boardGraph"]["bidirectional"] is True
    assert records_b[0]["boardGraph"]["discontinuity"] is False


def test_python_browser_board_graph_parity() -> None:
    bundle = Path(__file__).resolve().parents[1] / "browser" / "dist" / "cardvision.js"
    if not shutil.which("node") or not bundle.is_file():
        pytest.skip("requires node and built browser/dist/cardvision.js")

    slot = (100.0, 100.0, 100.0, 140.0)
    tapped = (80.0, 120.0, 140.0, 100.0)
    scenario = [
        (0.0, [_make_obs(0, slot, card_id="CARD-A", name="Alpha", sim=0.82, margin=0.20, axis=0)]),
        (0.2, [_make_obs(0, tapped, card_id="NOISY-Z", name="Noise", sim=0.48, margin=0.02, accepted=False, axis=0)]),
        (0.4, [_make_obs(0, slot, card_id="CARD-A", name="Alpha", sim=0.80, margin=0.18, axis=0)]),
        (0.6, [_make_obs(0, slot, card_id="CARD-A", name="Alpha", sim=0.81, margin=0.19, axis=0)]),
        (0.8, [_make_obs(0, slot, card_id="CARD-A", name="Alpha", sim=0.81, margin=0.19, axis=0)]),
        (1.0, [_make_obs(0, slot, card_id="CARD-B", name="Beta", sim=0.84, margin=0.22, accepted=True, axis=3)]),
        (1.2, [_make_obs(0, slot, card_id="CARD-A", name="Alpha", sim=0.78, margin=0.16, axis=0)]),
        (2.8, [_make_obs(0, slot, card_id="CARD-A", name="Alpha", sim=0.80, margin=0.18, axis=0)]),
        # Seek jump -> discontinuity reset + blurred emergence -> lock on next frame!
        (12.0, [_make_obs(0, slot, card_id="CARD-C", name="Gamma", sim=0.50, margin=0.04, accepted=False, axis=5)]),
        (12.2, [_make_obs(0, slot, card_id="CARD-C", name="Gamma", sim=0.83, margin=0.22, accepted=True, axis=5)]),
    ]

    py_graph = BoardGraph(BoardGraphConfig(record_history=True))
    py_steps = [py_graph.step(t, obs).to_json() for t, obs in scenario]
    py_bidir = {str(k): [s.to_json() for s in v] for k, v in py_graph.consolidate_bidirectional().items()}

    js_frames = []
    for t, obs_list in scenario:
        js_obs = []
        for o in obs_list:
            js_obs.append({
                "detIndex": o.det_index,
                "box": list(o.box),
                "detScore": o.det_score,
                "cls": o.cls,
                "topCandidates": [
                    {"identity": c.identity, "cardId": c.card_id, "name": c.name, "similarity": c.similarity}
                    for c in o.top_candidates
                ],
                "top1Sim": o.top1_sim,
                "margin": o.margin,
                "rawAccepted": o.raw_accepted,
                "embedding": o.embedding.tolist() if o.embedding is not None else None,
            })
        js_frames.append({"t": t, "obs": js_obs})

    script = f"""
import {{ BoardGraph, trackSnapshotToJson }} from {json.dumps(bundle.as_uri())};
const frames = {json.dumps(js_frames)};
const g = new BoardGraph({{ recordHistory: true }});
const steps = frames.map((f) => {{
  const res = g.step(f.t, f.obs);
  return {{
    frameIndex: res.frameIndex,
    tSec: Math.round(res.tSec * 10000) / 10000,
    discontinuity: res.discontinuity,
    tracks: res.tracks.map(trackSnapshotToJson),
  }};
}});
const bidir = {{}};
for (const [k, list] of g.consolidateBidirectional().entries()) {{
  bidir[String(k)] = list.map(trackSnapshotToJson);
}}
console.log(JSON.stringify({{ steps, bidir }}));
"""
    proc = subprocess.run(["node", "--input-type=module", "-e", script], capture_output=True, text=True, check=True)
    ts_out = json.loads(proc.stdout)

    def _assert_snap_equal(ts_snap: dict, py_snap: dict) -> None:
        assert set(ts_snap.keys()) == set(py_snap.keys())
        for key in ts_snap:
            if key == "box":
                assert ts_snap[key] == pytest.approx(py_snap[key], abs=1.01e-3)
            elif key in ("tSec", "lockConfidence", "qualityScore", "overlapFrac", "motionScore"):
                assert ts_snap[key] == pytest.approx(py_snap[key], abs=1.01e-3)
            else:
                assert ts_snap[key] == py_snap[key], f"mismatch on {key}: {ts_snap[key]!r} vs {py_snap[key]!r}"

    assert len(ts_out["steps"]) == len(py_steps)
    for ts_step, py_step in zip(ts_out["steps"], py_steps, strict=True):
        assert ts_step["frameIndex"] == py_step["frameIndex"]
        assert ts_step["discontinuity"] == py_step["discontinuity"]
        assert ts_step["tSec"] == pytest.approx(py_step["tSec"], abs=1e-4)
        assert len(ts_step["tracks"]) == len(py_step["tracks"])
        for ts_t, py_t in zip(ts_step["tracks"], py_step["tracks"], strict=True):
            _assert_snap_equal(ts_t, py_t)

    assert set(ts_out["bidir"].keys()) == set(py_bidir.keys())
    for k in py_bidir:
        assert len(ts_out["bidir"][k]) == len(py_bidir[k])
        for ts_t, py_t in zip(ts_out["bidir"][k], py_bidir[k], strict=True):
            _assert_snap_equal(ts_t, py_t)
