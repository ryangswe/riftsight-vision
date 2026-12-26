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
    DETECTOR_HAND_CLASS,
    BoardCandidate,
    BoardGraph,
    BoardGraphConfig,
    BoardObservation,
    ZonePrior,
    solve_assignment,
    solve_gated_assignment,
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
    # G4 regression: dummy unmatched columns prevent infeasible/high-cost rows from stealing or dropping feasible matches
    assert solve_gated_assignment([[0.0, 0.8], [0.8, 1.2]], max_cost=1.15) == [(0, 0)]
    assert solve_gated_assignment([[0.0, 1.379], [1.379, 1e6]], max_cost=1.15) == [(0, 0)]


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
    assert f0_under.state == "OCCLUDED_BY" and f0_under.occluded_by == ("T1",) and f0_under.propagated_backward is True and f0_under.confirmed is False
    f2_under = next(s for s in bidir[2] if s.locked_card_id == "UNDER")
    assert f2_under.propagated_backward is True and f2_under.provenance == "backfilled" and f2_under.confirmed is False

    # Within-track backward fill on an observed tentative track marks confirmed=True & provenance="backfilled"
    vod2 = BoardGraph(BoardGraphConfig(record_history=True))
    vod2.step(0.0, [_make_obs(0, box, card_id="BLUR", name="Blur", sim=0.49, margin=0.04, accepted=False, axis=4)])
    vod2.step(0.2, [_make_obs(0, box, card_id="BLUR", name="Blur", sim=0.84, margin=0.22, accepted=True, axis=4)])
    b2 = vod2.consolidate_bidirectional()
    assert b2[0][0].locked_card_id == "BLUR" and b2[0][0].propagated_backward is True and b2[0][0].provenance == "backfilled" and b2[0][0].confirmed is True


def test_infer_cli_board_graph_flags_and_guards(setup, release, tmp_path, capsys) -> None:  # noqa: F811
    # Fail-fast guards (usage errors exit with code 2)
    assert cli.main(["infer", "a.png", "--bidirectional"]) == 2
    assert "--bidirectional requires --board-graph" in capsys.readouterr().err
    assert cli.main(["infer", "a.png", "--board-graph", "--scan"]) == 2
    assert "--board-graph cannot be combined with --scan" in capsys.readouterr().err
    assert cli.main(["infer", "a.png", "--board-decklist", "deck.txt"]) == 2
    assert "--board-decklist and --board-zone-priors require --board-graph" in capsys.readouterr().err
    assert cli.main(["infer", "a.png", "--board-zone-priors", "zones.json"]) == 2
    assert "--board-decklist and --board-zone-priors require --board-graph" in capsys.readouterr().err

    # Causal --board-graph on toy release image
    code, records, err = run(capsys, str(setup.image), "--release", str(release / "release.json"), "--board-graph")
    assert code == 0, err
    assert len(records) == 1 and "boardGraph" in records[0]
    assert records[0]["boardGraph"]["frameIndex"] == 0
    assert isinstance(records[0]["boardGraph"]["tracks"], list)

    # Layer-3 --board-decklist and --board-zone-priors on toy release image
    deck_file = tmp_path / "deck.json"
    deck_file.write_text(json.dumps(["CARD-1"]), encoding="utf-8")
    zones_file = tmp_path / "zones.json"
    zones_file.write_text(
        json.dumps([{"name": "seat-a", "rect": [0.0, 0.5, 1.0, 1.0], "cards": ["CARD-1"], "boost": 0.06}]),
        encoding="utf-8",
    )
    code_p, records_p, err_p = run(
        capsys,
        str(setup.image),
        "--release",
        str(release / "release.json"),
        "--board-graph",
        "--board-decklist",
        str(deck_file),
        "--board-decklist-boost",
        "0.05",
        "--board-zone-priors",
        str(zones_file),
    )
    assert code_p == 0, err_p
    assert len(records_p) == 1 and "boardGraph" in records_p[0]

    # Bidirectional --board-graph --bidirectional on toy release image
    code_b, records_b, err_b = run(
        capsys, str(setup.image), "--release", str(release / "release.json"), "--board-graph", "--bidirectional"
    )
    assert code_b == 0, err_b
    assert len(records_b) == 1 and records_b[0]["boardGraph"]["bidirectional"] is True
    assert records_b[0]["boardGraph"]["discontinuity"] is False


def test_board_graph_hand_class_occlusion_and_stationary_persistence() -> None:
    graph = BoardGraph(BoardGraphConfig(max_hand_occluded_sec=2.0, empty_remove_sec=0.5))
    slot = (100.0, 100.0, 100.0, 140.0)
    hand_partial = (120.0, 140.0, 120.0, 100.0)  # covers ~57% of slot
    hand_full = (90.0, 90.0, 130.0, 160.0)  # covers 100% of slot

    # Frame 0: Card A + an unrelated hand elsewhere -> hand NEVER spawns a track!
    far_hand = BoardObservation(det_index=1, box=(400.0, 10.0, 90.0, 90.0), det_score=0.9, cls=DETECTOR_HAND_CLASS)
    s0 = graph.step(0.0, [_make_obs(0, slot, card_id="CARD-A", name="Alpha", sim=0.84, margin=0.20, axis=0), far_hand])
    assert len(s0.tracks) == 1
    assert s0.tracks[0].track_id == "T1" and s0.tracks[0].state == "VISIBLE" and s0.tracks[0].locked_card_id == "CARD-A"

    # Frame 1: Hand partially overlaps card while recognizer returns noisy misread -> OCCLUDED_BY(["HAND"]), belief frozen!
    hand_obs = BoardObservation(det_index=1, box=hand_partial, det_score=0.92, cls=DETECTOR_HAND_CLASS)
    s1 = graph.step(
        0.2,
        [
            _make_obs(0, slot, card_id="WRONG-Z", name="Wrong", sim=0.90, margin=0.30, accepted=True, axis=3, motion=0.0),
            hand_obs,
        ],
    )
    assert len(s1.tracks) == 1
    assert s1.tracks[0].state == "OCCLUDED_BY"
    assert s1.tracks[0].occluded_by == ("HAND",)
    assert s1.tracks[0].locked_card_id == "CARD-A"

    # Frames 2..3: Stationary hand completely hides card (card missing, local motion = 0) beyond empty_remove_sec (0.5s)
    # but within max_hand_occluded_sec (2.0s) -> stays OCCLUDED_BY(["HAND"])!
    s2 = graph.step(0.6, [BoardObservation(det_index=0, box=hand_full, det_score=0.93, cls=DETECTOR_HAND_CLASS)])
    assert len(s2.tracks) == 1 and s2.tracks[0].state == "OCCLUDED_BY" and s2.tracks[0].occluded_by == ("HAND",)
    s3 = graph.step(1.8, [], hand_boxes=[hand_full])
    assert len(s3.tracks) == 1 and s3.tracks[0].state == "OCCLUDED_BY" and s3.tracks[0].occluded_by == ("HAND",)

    # Frame 4: Hand lifts, card reappears -> settles back to VISIBLE with original T1 & CARD-A!
    graph.step(2.0, [_make_obs(0, slot, card_id="CARD-A", name="Alpha", sim=0.80, margin=0.18, axis=0)])
    s5 = graph.step(2.2, [_make_obs(0, slot, card_id="CARD-A", name="Alpha", sim=0.81, margin=0.19, axis=0)])
    assert len(s5.tracks) == 1 and s5.tracks[0].track_id == "T1" and s5.tracks[0].state == "VISIBLE"

    # Frame 5..6: Hand covers card longer than max_hand_occluded_sec -> cleanly REMOVED.
    graph.step(2.4, [], hand_boxes=[hand_full])
    s_exp = graph.step(4.6, [], hand_boxes=[hand_full])
    assert s_exp.tracks == ()


def test_board_graph_layer3_decklist_and_zone_soft_priors() -> None:
    with pytest.raises(ValueError, match="empty area"):
        ZonePrior(name="bad", rect=(0.5, 0.5, 0.5, 1.0), identities=frozenset({"A"}))

    # Ambiguous card: RIVAL-X is 0.57, DECK-1 is 0.55 (raw top1 is RIVAL-X with tiny margin 0.02).
    # With decklist soft prior (+0.08), DECK-1 becomes 0.63 vs 0.57 (margin 0.06 >= 0.055) -> locks DECK-1!
    ambig_box = (100.0, 500.0, 100.0, 140.0)
    ambig_obs = BoardObservation(
        det_index=0,
        box=ambig_box,
        det_score=0.95,
        cls=0,
        top_candidates=(
            BoardCandidate(identity="RIVAL-X", card_id="RIVAL-X", name="Rival", similarity=0.57),
            BoardCandidate(identity="DECK-1", card_id="DECK-1", name="Deck Card", similarity=0.55),
        ),
        top1_sim=0.57,
        margin=0.02,
        raw_accepted=False,
    )
    # High-confidence off-list card (e.g. token / sideboard surprise): 0.85 vs 0.55 -> NOT hard-blocked!
    offlist_box = (320.0, 500.0, 100.0, 140.0)
    offlist_obs = BoardObservation(
        det_index=1,
        box=offlist_box,
        det_score=0.95,
        cls=0,
        top_candidates=(
            BoardCandidate(identity="OFFLIST-TOK", card_id="OFFLIST-TOK", name="Surprise Token", similarity=0.85),
            BoardCandidate(identity="DECK-1", card_id="DECK-1", name="Deck Card", similarity=0.55),
        ),
        top1_sim=0.85,
        margin=0.30,
        raw_accepted=True,
    )

    graph = BoardGraph(BoardGraphConfig(decklist_identities=frozenset({"DECK-1"}), decklist_boost=0.08, max_total_prior_boost=0.08))
    s0 = graph.step(0.0, [ambig_obs, offlist_obs], frame_size=(1280, 720))
    by_det = s0.by_det_index
    assert by_det[0].locked_card_id == "DECK-1" and by_det[0].state == "VISIBLE"
    assert by_det[1].locked_card_id == "OFFLIST-TOK" and by_det[1].state == "VISIBLE"

    # Seat-specific ZonePrior: top half boosts SEAT-TOP, bottom half boosts SEAT-BOT.
    z_graph = BoardGraph(BoardGraphConfig(max_total_prior_boost=0.08))
    z_graph.set_decklist_prior(None)
    z_graph.set_zone_priors([
        ZonePrior(name="seat-top", rect=(0.0, 0.0, 1.0, 0.5), identities=frozenset({"SEAT-TOP"}), boost=0.08),
        ZonePrior(name="seat-bot", rect=(0.0, 0.5, 1.0, 1.0), identities=frozenset({"SEAT-BOT"}), boost=0.08),
    ])
    cands_pair = (
        BoardCandidate(identity="SEAT-TOP", card_id="SEAT-TOP", name="Top Card", similarity=0.56),
        BoardCandidate(identity="SEAT-BOT", card_id="SEAT-BOT", name="Bot Card", similarity=0.56),
    )
    top_obs = BoardObservation(det_index=0, box=(200.0, 80.0, 100.0, 140.0), det_score=0.95, top_candidates=cands_pair, top1_sim=0.56, margin=0.0)
    bot_obs = BoardObservation(det_index=1, box=(200.0, 480.0, 100.0, 140.0), det_score=0.95, top_candidates=cands_pair, top1_sim=0.56, margin=0.0)
    zs = z_graph.step(0.0, [top_obs, bot_obs], frame_size=(1280, 720))
    assert zs.by_det_index[0].locked_card_id == "SEAT-TOP"
    assert zs.by_det_index[1].locked_card_id == "SEAT-BOT"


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


def test_python_browser_board_graph_hand_and_priors_parity() -> None:
    bundle = Path(__file__).resolve().parents[1] / "browser" / "dist" / "cardvision.js"
    if not shutil.which("node") or not bundle.is_file():
        pytest.skip("requires node and built browser/dist/cardvision.js")

    slot_bot = (150.0, 480.0, 100.0, 140.0)
    slot_top = (150.0, 80.0, 100.0, 140.0)
    hand_over_bot = (135.0, 470.0, 130.0, 160.0)
    cands_bot = (
        BoardCandidate(identity="RIVAL-X", card_id="RIVAL-X", name="Rival", similarity=0.57),
        BoardCandidate(identity="DECK-BOT", card_id="DECK-BOT", name="Bot Deck", similarity=0.55),
    )
    cands_top = (
        BoardCandidate(identity="RIVAL-Y", card_id="RIVAL-Y", name="Rival Y", similarity=0.57),
        BoardCandidate(identity="ZONE-TOP", card_id="ZONE-TOP", name="Top Zone", similarity=0.55),
    )
    frames = [
        (
            0.0,
            [
                BoardObservation(det_index=0, box=slot_bot, det_score=0.95, top_candidates=cands_bot, top1_sim=0.57, margin=0.02),
                BoardObservation(det_index=1, box=slot_top, det_score=0.95, top_candidates=cands_top, top1_sim=0.57, margin=0.02),
            ],
            [],
        ),
        # Hand covers slot_bot via cls=2 while slot_top stays visible.
        (
            0.4,
            [
                BoardObservation(det_index=0, box=slot_top, det_score=0.95, top_candidates=cands_top, top1_sim=0.57, margin=0.02),
                BoardObservation(det_index=1, box=hand_over_bot, det_score=0.92, cls=DETECTOR_HAND_CLASS),
            ],
            [],
        ),
        # Explicit hand_boxes keeps slot_bot OCCLUDED_BY(["HAND"]) across empty_remove_sec.
        (
            2.0,
            [BoardObservation(det_index=0, box=slot_top, det_score=0.95, top_candidates=cands_top, top1_sim=0.57, margin=0.02)],
            [hand_over_bot],
        ),
        # Hand lifts -> slot_bot reappears and restores T1.
        (
            2.4,
            [
                BoardObservation(det_index=0, box=slot_bot, det_score=0.95, top_candidates=cands_bot, top1_sim=0.57, margin=0.02),
                BoardObservation(det_index=1, box=slot_top, det_score=0.95, top_candidates=cands_top, top1_sim=0.57, margin=0.02),
            ],
            [],
        ),
    ]

    py_graph = BoardGraph(
        BoardGraphConfig(
            decklist_identities=frozenset({"DECK-BOT"}),
            decklist_boost=0.08,
            max_total_prior_boost=0.08,
            zone_priors=(ZonePrior(name="top", rect=(0.0, 0.0, 1.0, 0.5), identities=frozenset({"ZONE-TOP"}), boost=0.08),),
        )
    )
    py_steps = [
        py_graph.step(t, obs, hand_boxes=hbs, frame_size=(1280, 720)).to_json()
        for t, obs, hbs in frames
    ]

    js_frames = [
        {
            "t": t,
            "handBoxes": [list(hb) for hb in hbs],
            "obs": [
                {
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
                }
                for o in obs_list
            ],
        }
        for t, obs_list, hbs in frames
    ]

    script = f"""
import {{ BoardGraph, trackSnapshotToJson }} from {json.dumps(bundle.as_uri())};
const frames = {json.dumps(js_frames)};
const g = new BoardGraph({{
  decklistIdentities: ["DECK-BOT"],
  decklistBoost: 0.08,
  maxTotalPriorBoost: 0.08,
  zonePriors: [{{ name: "top", rect: [0, 0, 1, 0.5], identities: ["ZONE-TOP"], boost: 0.08 }}],
}});
const steps = frames.map((f) => {{
  const res = g.step(f.t, f.obs, null, {{ handBoxes: f.handBoxes, frameSize: [1280, 720] }});
  return {{
    frameIndex: res.frameIndex,
    tSec: Math.round(res.tSec * 10000) / 10000,
    discontinuity: res.discontinuity,
    tracks: res.tracks.map(trackSnapshotToJson),
  }};
}});
console.log(JSON.stringify(steps));
"""
    proc = subprocess.run(["node", "--input-type=module", "-e", script], capture_output=True, text=True, check=True)
    ts_steps = json.loads(proc.stdout)
    assert len(ts_steps) == len(py_steps)
    for ts_step, py_step in zip(ts_steps, py_steps, strict=True):
        assert ts_step["frameIndex"] == py_step["frameIndex"]
        assert ts_step["discontinuity"] == py_step["discontinuity"]
        assert ts_step["tSec"] == pytest.approx(py_step["tSec"], abs=1e-4)
        assert len(ts_step["tracks"]) == len(py_step["tracks"])
        for ts_t, py_t in zip(ts_step["tracks"], py_step["tracks"], strict=True):
            assert set(ts_t.keys()) == set(py_t.keys())
            for key in ts_t:
                if key == "box":
                    assert ts_t[key] == pytest.approx(py_t[key], abs=1.01e-3)
                elif key in ("tSec", "lockConfidence", "qualityScore", "overlapFrac", "motionScore"):
                    assert ts_t[key] == pytest.approx(py_t[key], abs=1.01e-3)
                else:
                    assert ts_t[key] == py_t[key], f"mismatch on {key}: {ts_t[key]!r} vs {py_t[key]!r}"


def test_board_graph_phase3_hardening_flips_wrong_lock_priors_replacement_and_missing() -> None:
    # Negative max_removed_tracks rejected cleanly
    with pytest.raises(ValueError, match="max_removed_tracks"):
        BoardGraph(BoardGraphConfig(max_removed_tracks=-1))

    slot = (100.0, 100.0, 100.0, 140.0)
    # G3: Face -> Back flip clears identity; Back -> Face flip restores locking; include_backs surfaces cls=1
    g_flip = BoardGraph(BoardGraphConfig(include_backs=True, record_history=True))
    s0 = g_flip.step(0.0, [_make_obs(0, slot, card_id="CARD-A", name="Alpha", sim=0.82, margin=0.20, axis=0, cls=0)])
    assert s0.tracks[0].cls == 0 and s0.tracks[0].locked_card_id == "CARD-A"
    s1 = g_flip.step(0.2, [BoardObservation(det_index=0, box=slot, det_score=0.95, cls=1)])
    assert s1.tracks[0].track_id == "T1" and s1.tracks[0].cls == 1 and s1.tracks[0].locked_card_id is None
    s2 = g_flip.step(0.4, [_make_obs(0, slot, card_id="CARD-B", name="Beta", sim=0.85, margin=0.22, axis=2, cls=0)])
    assert s2.tracks[0].track_id == "T1" and s2.tracks[0].cls == 0 and s2.tracks[0].locked_card_id == "CARD-B"
    bidir = g_flip.consolidate_bidirectional()
    # Backward propagation must never leak CARD-B onto the face-down frame 1
    assert bidir[1][0].cls == 1 and bidir[1][0].locked_card_id is None

    # Regression: default include_backs=False must ALSO block backward fill across a face->back->face flip!
    g_flip_def = BoardGraph(BoardGraphConfig(include_backs=False, record_history=True))
    g_flip_def.step(0.0, [_make_obs(0, slot, card_id="CARD-A", name="Alpha", sim=0.49, margin=0.04, accepted=False, axis=0, cls=0)])
    g_flip_def.step(0.2, [BoardObservation(det_index=0, box=slot, det_score=0.95, cls=1)])
    g_flip_def.step(0.4, [_make_obs(0, slot, card_id="CARD-B", name="Beta", sim=0.85, margin=0.25, accepted=True, axis=2, cls=0)])
    bidir_def = g_flip_def.consolidate_bidirectional()
    assert bidir_def[0][0].locked_card_id is None and bidir_def[0][0].propagated_backward is False

    # Regression: a wrong twin lock heals even at exact 5 Hz (0.2, 0.4, 0.6 where 0.6-0.2 = 0.39999999999999997)
    g_twin = BoardGraph()
    g_twin.step(0.0, [_make_obs(0, slot, card_id="WRONG-TWIN", name="Wrong", sim=0.78, margin=0.12, axis=0)])
    assert g_twin.step(0.2, [_make_obs(0, slot, card_id="TRUE-TWIN", name="True", sim=0.84, margin=0.18, axis=0)]).tracks[0].locked_card_id == "WRONG-TWIN"
    g_twin.step(0.4, [_make_obs(0, slot, card_id="TRUE-TWIN", name="True", sim=0.84, margin=0.18, axis=0)])
    healed = g_twin.step(0.6, [_make_obs(0, slot, card_id="TRUE-TWIN", name="True", sim=0.84, margin=0.18, axis=0)])
    assert healed.tracks[0].locked_card_id == "TRUE-TWIN"

    # Regression: a multi-printing identity keeps max raw similarity (not last-write-wins)
    g_multi = BoardGraph(BoardGraphConfig(min_raw_sim_for_lock=0.50, tau_consensus=0.55, min_consensus_obs=2))
    mp_obs = BoardObservation(
        det_index=0,
        box=slot,
        det_score=0.95,
        top_candidates=(
            BoardCandidate(identity="TWIN", card_id="TWIN-HIGH", name="Twin", similarity=0.55),
            BoardCandidate(identity="TWIN", card_id="TWIN-LOW", name="Twin Alt", similarity=0.40),
            BoardCandidate(identity="OTHER", card_id="OTHER-1", name="Other", similarity=0.45),
        ),
        top1_sim=0.55,
        margin=0.10,
        raw_accepted=False,
    )
    g_multi.step(0.0, [mp_obs])
    s_mp = g_multi.step(0.2, [mp_obs])
    assert s_mp.tracks[0].locked_identity == "TWIN"

    # Layer-3 boost cap (0.08) + raw visual floor (0.48) blocks a low-raw-sim card even with stacked priors
    g_prior = BoardGraph(
        BoardGraphConfig(
            decklist_identities=frozenset({"BOGUS"}),
            decklist_boost=0.06,
            zone_priors=(ZonePrior(name="all", rect=(0.0, 0.0, 1.0, 1.0), identities=frozenset({"BOGUS"}), boost=0.06),),
        )
    )
    low_obs = BoardObservation(
        det_index=0,
        box=slot,
        det_score=0.95,
        top_candidates=(
            BoardCandidate(identity="BOGUS", card_id="BOGUS", name="Bogus", similarity=0.45),
            BoardCandidate(identity="OTHER", card_id="OTHER", name="Other", similarity=0.35),
        ),
        top1_sim=0.45,
        margin=0.10,
        raw_accepted=False,
    )
    p0 = g_prior.step(0.0, [low_obs], frame_size=(1280, 720))
    p1 = g_prior.step(0.2, [low_obs], frame_size=(1280, 720))
    assert p0.tracks[0].locked_card_id is None and p1.tracks[0].locked_card_id is None

    # G2 + G8: MISSING state on empty pending clear, replacementClearSec clears replaced slot ghost at 3s,
    # and pre-birth buried backfill keeps confirmed=False & provenance="backfilled"
    g_rep = BoardGraph(BoardGraphConfig(record_history=True, replacement_clear_sec=3.0, max_card_occluded_sec=25.0))
    g_rep.step(0.0, [_make_obs(0, slot, card_id="CARD-A", name="Alpha", sim=0.85, margin=0.20, axis=0)])
    # Card disappears briefly -> MISSING (PENDING_CLEAR), provenance="carried"
    s_miss = g_rep.step(0.4, [])
    assert s_miss.tracks[0].state == "MISSING"
    assert s_miss.tracks[0].provenance == "carried"
    assert s_miss.tracks[0].occlusion_reasons == ("PENDING_CLEAR",)
    assert s_miss.tracks[0].occluded_by_track_ids == ()
    assert s_miss.tracks[0].to_json()["schemaVersion"] == 1

    # Card A returns, then Card B directly replaces slot -> T1 clears after replacement_clear_sec (3.0s), not 25s
    g_rep.step(0.6, [_make_obs(0, slot, card_id="CARD-A", name="Alpha", sim=0.85, margin=0.20, axis=0)])
    s_buried = g_rep.step(1.0, [_make_obs(0, slot, card_id="CARD-B", name="Beta", sim=0.86, margin=0.22, axis=3)])
    assert any(t.track_id == "T1" and t.state == "OCCLUDED_BY" and t.occluded_by_track_ids == ("T2",) for t in s_buried.tracks)
    s_after = g_rep.step(4.2, [_make_obs(0, slot, card_id="CARD-B", name="Beta", sim=0.86, margin=0.22, axis=3)])
    assert [t.track_id for t in s_after.tracks] == ["T2"]

    # Pre-birth buried backfill in consolidate_bidirectional has confirmed=False and provenance="backfilled"
    vod = BoardGraph(BoardGraphConfig(record_history=True))
    vod.step(0.0, [_make_obs(0, slot, card_id="TOP", name="Top", sim=0.85, margin=0.20, axis=0)])
    vod.step(0.2, [_make_obs(0, slot, card_id="UNDER", name="Under", sim=0.84, margin=0.20, axis=4)])
    f0_under = next(s for s in vod.consolidate_bidirectional()[0] if s.locked_card_id == "UNDER")
    assert f0_under.provenance == "backfilled" and f0_under.confirmed is False


def test_board_graph_continuous_pooling_quality_weighting_and_glare_gate() -> None:
    slot = (20.0, 20.0, 80.0, 100.0)

    # 1. Three borderline frames (0.58 vs 0.51, below single-frame tau=0.62) lock via continuous pooling,
    #    whereas three low-similarity negative frames (0.49) never lock.
    g_pool = BoardGraph()
    hl_obs = BoardObservation(
        det_index=0,
        box=slot,
        det_score=0.95,
        top_candidates=(
            BoardCandidate(identity="TRUE-CARD", card_id="TRUE-CARD", name="True", similarity=0.58),
            BoardCandidate(identity="RIVAL-1", card_id="RIVAL-1", name="Rival 1", similarity=0.51),
            BoardCandidate(identity="RIVAL-2", card_id="RIVAL-2", name="Rival 2", similarity=0.45),
        ),
        top1_sim=0.58,
        margin=0.07,
        raw_accepted=False,
    )
    assert g_pool.step(0.0, [hl_obs]).tracks[0].locked_card_id is None
    assert g_pool.step(0.5, [hl_obs]).tracks[0].locked_card_id is None
    s2 = g_pool.step(1.0, [hl_obs])
    assert s2.tracks[0].locked_card_id == "TRUE-CARD"

    g_neg = BoardGraph()
    neg_obs = BoardObservation(
        det_index=0,
        box=slot,
        det_score=0.95,
        top_candidates=(
            BoardCandidate(identity="NOISE-A", card_id="NOISE-A", name="Noise A", similarity=0.49),
            BoardCandidate(identity="NOISE-B", card_id="NOISE-B", name="Noise B", similarity=0.41),
        ),
        top1_sim=0.49,
        margin=0.08,
        raw_accepted=False,
    )
    for k in range(5):
        assert g_neg.step(k * 0.5, [neg_obs]).tracks[0].locked_card_id is None

    # 2. Power-weighted quality pooling: 5 glared/blurry misreads + 3 clean borderline frames lock the true card.
    g_qual = BoardGraph()
    bad_obs = BoardObservation(
        det_index=0,
        box=slot,
        det_score=0.95,
        glare_frac=0.48,
        sharpness=0.15,
        haze_contrast=0.20,
        top_candidates=(
            BoardCandidate(identity="WRONG-GLARE", card_id="WRONG-GLARE", name="Wrong", similarity=0.64),
            BoardCandidate(identity="TRUE-CARD", card_id="TRUE-CARD", name="True", similarity=0.42),
        ),
        top1_sim=0.64,
        margin=0.22,
        raw_accepted=False,
    )
    good_obs = BoardObservation(
        det_index=0,
        box=slot,
        det_score=0.95,
        glare_frac=0.0,
        sharpness=0.95,
        haze_contrast=0.70,
        top_candidates=(
            BoardCandidate(identity="TRUE-CARD", card_id="TRUE-CARD", name="True", similarity=0.59),
            BoardCandidate(identity="RIVAL-1", card_id="RIVAL-1", name="Rival", similarity=0.48),
        ),
        top1_sim=0.59,
        margin=0.11,
        raw_accepted=False,
    )
    for k in range(5):
        # High glare blocks premature single-frame fast-lock even though top1_sim=0.64 >= 0.62
        assert g_qual.step(k * 0.5, [bad_obs]).tracks[0].locked_card_id is None
    for k in range(5, 8):
        step_q = g_qual.step(k * 0.5, [good_obs])
    assert step_q.tracks[0].locked_card_id == "TRUE-CARD"

    # 3. Auto-computed box image quality from frame_rgb blocks fast-lock on a pure whiteout glare frame
    glare_rgb = np.full((160, 160, 3), 245, dtype=np.uint8)
    g_auto = BoardGraph()
    glare_auto_obs = BoardObservation(
        det_index=0,
        box=slot,
        det_score=0.95,
        top_candidates=(
            BoardCandidate(identity="GLARE-SPIKE", card_id="GLARE-SPIKE", name="Spike", similarity=0.65),
            BoardCandidate(identity="RIVAL-1", card_id="RIVAL-1", name="Rival", similarity=0.55),
        ),
        top1_sim=0.65,
        margin=0.10,
        raw_accepted=False,
    )
    s_gl = g_auto.step(0.0, [glare_auto_obs], frame_rgb=glare_rgb)
    assert s_gl.tracks[0].locked_card_id is None


def test_board_graph_ambiguity_gated_decklist_and_narrow_archetype_priors() -> None:
    slot_a = (40.0, 40.0, 80.0, 110.0)
    slot_b = (160.0, 40.0, 80.0, 110.0)
    slot_c = (280.0, 40.0, 80.0, 110.0)
    slot_d = (400.0, 40.0, 80.0, 110.0)

    # Ambiguity gate prevents an in-deck lookalike from hijacking an already cleanly-accepted off-list card
    g_gate = BoardGraph(BoardGraphConfig(decklist_identities=frozenset({"IN-DECK-RIVAL"}), decklist_boost=0.08))
    clean_offlist = BoardObservation(
        det_index=0,
        box=slot_a,
        det_score=0.95,
        top_candidates=(
            BoardCandidate(identity="OFFLIST-CLEAN", card_id="OFFLIST-CLEAN", name="Offlist", similarity=0.65),
            BoardCandidate(identity="IN-DECK-RIVAL", card_id="IN-DECK-RIVAL", name="InDeck", similarity=0.59),
        ),
        top1_sim=0.65,
        margin=0.06,
        raw_accepted=True,
    )
    assert g_gate.step(0.0, [clean_offlist]).tracks[0].locked_card_id == "OFFLIST-CLEAN"

    # Narrow-tag auto-archetype prior: broad tag (>2% of bank) is ignored; narrow tag activates after 2 clean seeds
    g_arch = BoardGraph()
    broad_tag_cards = [f"BROAD-{i}" for i in range(50)]
    g_arch.set_archetype_catalog(
        {
            "broad:color": broad_tag_cards,  # 50/1000 = 5% > 2% -> excluded automatically
            "arch:kewl": ["ARCH-1", "ARCH-2", "ARCH-3"],  # 3/1000 = 0.3% <= 2% -> allowed
        },
        bank_size=1000,
        boost=0.06,
        max_tag_frac=0.02,
        min_clean_seeds=2,
    )
    # Seed 2 clean unboosted locks from arch:kewl + 2 clean locks from broad:color
    g_arch.step(
        0.0,
        [
            _make_obs(0, slot_a, card_id="ARCH-1", name="Arch 1", sim=0.78, margin=0.18, axis=0),
            _make_obs(1, slot_b, card_id="ARCH-2", name="Arch 2", sim=0.76, margin=0.16, axis=1),
            _make_obs(2, slot_c, card_id="BROAD-0", name="Broad 0", sim=0.78, margin=0.18, axis=2),
            _make_obs(3, slot_d, card_id="BROAD-1", name="Broad 1", sim=0.78, margin=0.18, axis=3),
        ],
    )
    # Now an ambiguous arch:kewl card (0.57 vs 0.56 rival) gets boosted to 0.63 -> locks ARCH-3!
    # Meanwhile an ambiguous broad:color card (0.57 vs 0.56 rival) is NOT boosted -> stays unlocked!
    ambig_arch = BoardObservation(
        det_index=4,
        box=(40.0, 220.0, 80.0, 110.0),
        det_score=0.95,
        top_candidates=(
            BoardCandidate(identity="ARCH-3", card_id="ARCH-3", name="Arch 3", similarity=0.57),
            BoardCandidate(identity="OTHER-X", card_id="OTHER-X", name="Other", similarity=0.56),
        ),
        top1_sim=0.57,
        margin=0.01,
        raw_accepted=False,
    )
    ambig_broad = BoardObservation(
        det_index=5,
        box=(160.0, 220.0, 80.0, 110.0),
        det_score=0.95,
        top_candidates=(
            BoardCandidate(identity="BROAD-2", card_id="BROAD-2", name="Broad 2", similarity=0.57),
            BoardCandidate(identity="OTHER-Y", card_id="OTHER-Y", name="Other Y", similarity=0.56),
        ),
        top1_sim=0.57,
        margin=0.01,
        raw_accepted=False,
    )
    s_next = g_arch.step(0.5, [ambig_arch, ambig_broad])
    assert s_next.by_det_index[4].locked_card_id == "ARCH-3"
    assert s_next.by_det_index[5].locked_card_id is None


def test_python_browser_board_graph_pooling_quality_and_archetype_parity() -> None:
    bundle = Path(__file__).resolve().parents[1] / "browser" / "dist" / "cardvision.js"
    if not shutil.which("node") or not bundle.is_file():
        pytest.skip("requires node and built browser/dist/cardvision.js")

    # Build a textured RGB frame:
    # - left box: textured card with a 25% overhead specular glare band (blocks fast-lock, pools cleanly)
    # - right & bottom-right boxes: clean sharp checkerboard texture
    h, w = 220, 320
    rgb = np.zeros((h, w, 3), dtype=np.uint8)
    for y in range(10, 210):
        for x in range(10, 310):
            v = 205 if ((x // 4 + y // 4) % 2 == 0) else 35
            rgb[y, x] = (v, v, v)
    # Paint a specular glare stripe over ~25% of left_box (y=10..90, x=10..90)
    rgb[30:52, 10:90] = 245
    rgba = np.concatenate([rgb, np.full((h, w, 1), 255, dtype=np.uint8)], axis=2)

    left_box = (10.0, 10.0, 80.0, 80.0)
    seed1_box = (110.0, 10.0, 80.0, 80.0)
    seed2_box = (210.0, 10.0, 80.0, 80.0)
    target_box = (110.0, 110.0, 80.0, 80.0)

    py_g = BoardGraph()
    py_g.set_archetype_catalog(
        {"arch:demo": ["SEED-1", "SEED-2", "TARGET-A"], "broad:all": [f"B{i}" for i in range(40)]},
        bank_size=500,
        boost=0.06,
    )
    frames_obs = [
        (
            0.0,
            [
                # Glared box with 0.64 spike: glare gate holds it back on frame 0
                BoardObservation(
                    det_index=0, box=left_box, det_score=0.95,
                    top_candidates=(
                        BoardCandidate(identity="POOL-CARD", card_id="POOL-CARD", name="Pool", similarity=0.64),
                        BoardCandidate(identity="RIV-1", card_id="RIV-1", name="Rival One", similarity=0.54),
                    ),
                    top1_sim=0.64, margin=0.10, raw_accepted=False,
                ),
                # Clean textured box locks immediately and seeds archetype vote #1
                _make_obs(1, seed1_box, card_id="SEED-1", name="Seed 1", sim=0.78, margin=0.18, axis=0),
            ],
        ),
        (
            0.5,
            [
                BoardObservation(
                    det_index=0, box=left_box, det_score=0.95,
                    top_candidates=(
                        BoardCandidate(identity="POOL-CARD", card_id="POOL-CARD", name="Pool", similarity=0.59),
                        BoardCandidate(identity="RIV-1", card_id="RIV-1", name="Rival One", similarity=0.50),
                    ),
                    top1_sim=0.59, margin=0.09, raw_accepted=False,
                ),
                _make_obs(1, seed1_box, card_id="SEED-1", name="Seed 1", sim=0.78, margin=0.18, axis=0),
                _make_obs(2, seed2_box, card_id="SEED-2", name="Seed 2", sim=0.77, margin=0.16, axis=1),
            ],
        ),
        (
            1.0,
            [
                # 3rd settled obs locks POOL-CARD via continuous pooling; archetype-boosted TARGET-A locks on target_box
                BoardObservation(
                    det_index=0, box=left_box, det_score=0.95,
                    top_candidates=(
                        BoardCandidate(identity="POOL-CARD", card_id="POOL-CARD", name="Pool", similarity=0.58),
                        BoardCandidate(identity="RIV-1", card_id="RIV-1", name="Rival One", similarity=0.49),
                    ),
                    top1_sim=0.58, margin=0.09, raw_accepted=False,
                ),
                _make_obs(1, seed1_box, card_id="SEED-1", name="Seed 1", sim=0.78, margin=0.18, axis=0),
                _make_obs(2, seed2_box, card_id="SEED-2", name="Seed 2", sim=0.77, margin=0.16, axis=1),
                BoardObservation(
                    det_index=3, box=target_box, det_score=0.95,
                    top_candidates=(
                        BoardCandidate(identity="TARGET-A", card_id="TARGET-A", name="Target A", similarity=0.57),
                        BoardCandidate(identity="RIV-2", card_id="RIV-2", name="Rival Two", similarity=0.56),
                    ),
                    top1_sim=0.57, margin=0.01, raw_accepted=False,
                ),
            ],
        ),
    ]
    py_steps = [py_g.step(t, obs, frame_rgb=rgb).to_json() for t, obs in frames_obs]
    # Verify expected Python behavior before checking TS parity
    assert py_steps[0]["tracks"][0]["lockedCardId"] is None  # glare blocked fast-lock on frame 0
    assert py_steps[2]["tracks"][0]["lockedCardId"] == "POOL-CARD"  # locked via 3-frame continuous pool
    assert any(t["lockedCardId"] == "TARGET-A" for t in py_steps[2]["tracks"])  # archetype prior rescued TARGET-A

    js_frames = [
        {
            "t": t,
            "obs": [
                {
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
                }
                for o in obs_list
            ],
        }
        for t, obs_list in frames_obs
    ]
    import base64

    rgba_b64 = base64.b64encode(rgba.tobytes()).decode("ascii")
    script = f"""
import {{ BoardGraph, trackSnapshotToJson }} from {json.dumps(bundle.as_uri())};
const rgba = new Uint8ClampedArray(Buffer.from({json.dumps(rgba_b64)}, "base64"));
const frame = {{ width: {w}, height: {h}, data: rgba }};
const frames = {json.dumps(js_frames)};
const g = new BoardGraph();
g.setArchetypeCatalog(
  {{ "arch:demo": ["SEED-1", "SEED-2", "TARGET-A"], "broad:all": Array.from({{ length: 40 }}, (_, i) => `B${{i}}`) }},
  {{ bankSize: 500, boost: 0.06 }},
);
const steps = frames.map((f) => {{
  const res = g.step(f.t, f.obs, frame);
  return {{
    frameIndex: res.frameIndex,
    tSec: Math.round(res.tSec * 10000) / 10000,
    discontinuity: res.discontinuity,
    tracks: res.tracks.map(trackSnapshotToJson),
  }};
}});
console.log(JSON.stringify(steps));
"""
    proc = subprocess.run(["node", "--input-type=module"], input=script, capture_output=True, text=True, check=True)
    ts_steps = json.loads(proc.stdout)
    assert len(ts_steps) == len(py_steps)
    for ts_step, py_step in zip(ts_steps, py_steps, strict=True):
        assert ts_step["frameIndex"] == py_step["frameIndex"]
        assert ts_step["discontinuity"] == py_step["discontinuity"]
        assert ts_step["tSec"] == pytest.approx(py_step["tSec"], abs=1e-4)
        assert len(ts_step["tracks"]) == len(py_step["tracks"])
        for ts_t, py_t in zip(ts_step["tracks"], py_step["tracks"], strict=True):
            assert set(ts_t.keys()) == set(py_t.keys())
            for key in ts_t:
                if key == "box":
                    assert ts_t[key] == pytest.approx(py_t[key], abs=1.01e-3)
                elif key in ("tSec", "lockConfidence", "qualityScore", "overlapFrac", "motionScore"):
                    assert ts_t[key] == pytest.approx(py_t[key], abs=1.01e-3)
                else:
                    assert ts_t[key] == py_t[key], f"mismatch on {key}: {ts_t[key]!r} vs {py_t[key]!r}"


def test_board_graph_prevents_upstream_allowlist_double_boost_parity() -> None:
    """Upstream recognizer allowlist boosts cannot stack past maxTotalPriorBoost (0.06)
    or bypass minRawSimForLock (0.54) in either Python or browser TypeScript."""
    assert BoardGraphConfig().max_total_prior_boost == pytest.approx(0.06)

    slot_low = (40.0, 40.0, 80.0, 110.0)
    slot_cap = (180.0, 40.0, 80.0, 110.0)
    slot_clean = (320.0, 40.0, 80.0, 110.0)

    # 1. Upstream boosted 0.52 + 0.06 = 0.58: true raw (0.52) is below min_raw_sim_for_lock (0.54)
    #    and BoardGraph decklist boost (+0.05) must NOT stack to 0.63!
    low_raw_obs = BoardObservation(
        det_index=0,
        box=slot_low,
        det_score=0.95,
        top_candidates=(
            BoardCandidate(identity="DECK-LOW", card_id="DECK-LOW", name="Deck Low", similarity=0.58, prior_boost=0.06),
            BoardCandidate(identity="OTHER-A", card_id="OTHER-A", name="Other A", similarity=0.50),
        ),
        top1_sim=0.58,
        margin=0.08,
        raw_accepted=False,
    )
    # 2. Upstream boosted 0.55 + 0.04 = 0.59: BoardGraph decklist boost (+0.05) caps at +0.02
    #    (total boost 0.06 -> 0.61 < tau_single 0.62 on frame 0; never 0.64!)
    cap_obs = BoardObservation(
        det_index=1,
        box=slot_cap,
        det_score=0.95,
        top_candidates=(
            BoardCandidate(identity="DECK-CAP", card_id="DECK-CAP", name="Deck Cap", similarity=0.59, prior_boost=0.04),
            BoardCandidate(identity="OTHER-B", card_id="OTHER-B", name="Other B", similarity=0.54),
        ),
        top1_sim=0.59,
        margin=0.05,
        raw_accepted=False,
    )
    # 3. Clean off-list card (raw 0.65) vs upstream-boosted in-deck rival (raw 0.59 + 0.06 = 0.65):
    #    ambiguity gate sees raw 0.65 vs 0.59 (margin 0.06 >= 0.05) -> strips boost and locks OFFLIST!
    clean_off_obs = BoardObservation(
        det_index=2,
        box=slot_clean,
        det_score=0.95,
        top_candidates=(
            BoardCandidate(identity="DECK-RIV", card_id="DECK-RIV", name="Deck Rival", similarity=0.65, prior_boost=0.06),
            BoardCandidate(identity="OFFLIST-OK", card_id="OFFLIST-OK", name="Offlist OK", similarity=0.65),
        ),
        top1_sim=0.65,
        margin=0.0,
        raw_accepted=False,
    )

    py_g = BoardGraph(
        BoardGraphConfig(
            decklist_identities=frozenset({"DECK-LOW", "DECK-CAP", "DECK-RIV"}),
            decklist_boost=0.05,
        )
    )
    py_steps = [py_g.step(i * 0.5, [low_raw_obs, cap_obs, clean_off_obs]).to_json() for i in range(3)]
    assert py_steps[0]["tracks"][0]["lockedCardId"] is None
    assert py_steps[2]["tracks"][0]["lockedCardId"] is None  # raw 0.52 < 0.54 never locks even after 3 frames
    assert py_steps[0]["tracks"][1]["lockedCardId"] is None  # capped at 0.61 < 0.62 on frame 0 (no double boost!)
    assert py_steps[2]["tracks"][1]["lockedCardId"] == "DECK-CAP"  # pools cleanly across 3 frames at 0.61 vs 0.54
    assert py_steps[0]["tracks"][2]["lockedCardId"] == "OFFLIST-OK"  # clean raw off-list card preserved

    bundle = Path(__file__).resolve().parents[1] / "browser" / "dist" / "cardvision.js"
    if not shutil.which("node") or not bundle.is_file():
        return
    js_obs = [
        {
            "detIndex": o.det_index,
            "box": list(o.box),
            "detScore": o.det_score,
            "cls": o.cls,
            "topCandidates": [
                {
                    "identity": c.identity,
                    "cardId": c.card_id,
                    "name": c.name,
                    "similarity": c.similarity,
                    **({"priorBoost": c.prior_boost} if c.prior_boost > 0 else {}),
                }
                for c in o.top_candidates
            ],
            "top1Sim": o.top1_sim,
            "margin": o.margin,
            "rawAccepted": o.raw_accepted,
        }
        for o in (low_raw_obs, cap_obs, clean_off_obs)
    ]
    script = f"""
import {{ BoardGraph, trackSnapshotToJson }} from {json.dumps(bundle.as_uri())};
const obs = {json.dumps(js_obs)};
const g = new BoardGraph({{
  decklistIdentities: ["DECK-LOW", "DECK-CAP", "DECK-RIV"],
  decklistBoost: 0.05,
}});
const steps = [0, 0.5, 1.0].map((t) => {{
  const res = g.step(t, obs);
  return {{
    frameIndex: res.frameIndex,
    tSec: Math.round(res.tSec * 10000) / 10000,
    discontinuity: res.discontinuity,
    tracks: res.tracks.map(trackSnapshotToJson),
  }};
}});
console.log(JSON.stringify(steps));
"""
    proc = subprocess.run(["node", "--input-type=module"], input=script, capture_output=True, text=True, check=True)
    ts_steps = json.loads(proc.stdout)
    assert ts_steps == py_steps
