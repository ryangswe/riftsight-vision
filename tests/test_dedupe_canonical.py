# SPDX-License-Identifier: Apache-2.0
"""Tests for ``cardvision build-bank --dedupe-canonical`` (fresh, incremental --base, binary, release)."""

from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np
from PIL import Image

from cardvision.bank import release as R
from cardvision.bank.build import DEDUPE_KEY, BankBuildError, build_bank, write_bank
from cardvision.bank.commands import _build_bank, _build_bank_arguments
from cardvision.bank.refresh import check_refresh
from cardvision.core.bank import decode_bank
from cardvision.core.bank_binary import decode as decode_bin, encode as encode_bin
from cardvision.core.catalog import parse_catalog
from cardvision.core.onnx import create_session
from cardvision.spatial.index import bank_mismatch, build_spatial_index, decode_spatial
from cardvision.spatial.model import expose_spatial_output
from test_release_document import ACCEPT, write_tiny_detector
from test_spatial import _make_conv_recognizer


class _ColorSession:
    """Deterministic stub embedder: maps mean RGB of each view to a normalized 4-d vector."""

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
            r = float(sample[0].mean())
            g = float(sample[1].mean())
            b = float(sample[2].mean())
            vec = np.array([r + 1.2, g + 1.2, b + 1.2, 0.25], dtype=np.float32)
            out.append(vec / float(np.linalg.norm(vec)))
        return [np.stack(out, axis=0)]


def _save_art(folder: Path, name: str, rgb: tuple[int, int, int]) -> str:
    path = folder / name
    img = np.zeros((160, 120, 3), dtype=np.uint8)
    img[:, :] = rgb
    # Add mild deterministic gradient so picture_problem does not flag as flat placeholder
    img[:40, :40] = (min(255, rgb[0] + 15), max(0, rgb[1] - 10), min(255, rgb[2] + 10))
    Image.fromarray(img).save(path)
    return name


def _make_catalog(cards: list[dict], identity: str = "printing"):
    return parse_catalog({
        "game": "toy",
        "locale": "en",
        "identity": identity,
        "cards": cards,
    })


def test_dedupe_canonical_merges_identical_art_preserves_alt_art_and_never_merges_different_cards(tmp_path: Path) -> None:
    art_dir = tmp_path / "art"
    art_dir.mkdir()
    _save_art(art_dir, "luffy_base.png", (230, 30, 30))
    _save_art(art_dir, "luffy_foil.png", (226, 32, 31))   # near-identical art (cos > 0.99)
    _save_art(art_dir, "luffy_alt.png", (25, 220, 40))    # distinct alt-art (cos << 0.94)
    _save_art(art_dir, "zoro_red.png", (230, 30, 30))     # different card with identical RGB!

    catalog = _make_catalog([
        {"id": "OP01-001", "name": "Luffy", "art": "luffy_base.png"},
        {"id": "OP01-001_r1", "name": "Luffy", "art": "luffy_foil.png", "printingOf": "OP01-001"},
        {"id": "OP01-001_p1", "name": "Luffy", "art": "luffy_alt.png", "printingOf": "OP01-001"},
        {"id": "OP01-002", "name": "Zoro", "art": "zoro_red.png"},
    ])
    session = _ColorSession()

    # Without dedupe: all 4 rows present.
    plain = build_bank(catalog, art_dir, session, model="toy-rec")
    assert plain.bank["entryCount"] == 4
    assert DEDUPE_KEY not in plain.bank

    # With --dedupe-canonical:
    # - OP01-001 & OP01-001_r1 merge into canonical anchor OP01-001
    # - OP01-001_p1 (distinct alt art) is preserved as a separate row
    # - OP01-002 (different identity, even with identical RGB!) is NEVER merged with OP01-001
    deduped = build_bank(catalog, art_dir, session, model="toy-rec", dedupe_canonical=True, dedupe_sim=0.94)
    ids, rows = decode_bank(deduped.bank)
    assert ids == ["OP01-001", "OP01-001_p1", "OP01-002"]
    assert rows.shape == (3, 4)
    assert deduped.bank["cardCount"] == 3
    assert deduped.bank["entryCount"] == 3
    assert deduped.deduped == {"OP01-001": ["OP01-001", "OP01-001_r1"]}
    assert deduped.deduped_dropped == ["OP01-001_r1"]
    assert deduped.bank[DEDUPE_KEY] == {
        "mode": "canonical",
        "simThreshold": 0.94,
        "mergedCount": 1,
        "merged": {"OP01-001": ["OP01-001", "OP01-001_r1"]},
    }

    # Binary bank.bin round-trip stays byte-for-byte lossless!
    raw_bin = encode_bin(deduped.bank)
    decoded = decode_bin(raw_bin)
    assert decoded[DEDUPE_KEY] == deduped.bank[DEDUPE_KEY]
    assert [e["cardId"] for e in decoded["entries"]] == ids

    # Identity groups written beside bank keep distinct alt-art linked to canonical anchor.
    bank_path, groups_path = write_bank(deduped.bank, catalog, tmp_path / "bank.json")
    assert bank_path.is_file() and groups_path.is_file()


def test_dedupe_canonical_incremental_base_refresh_passes_check_refresh(tmp_path: Path) -> None:
    art_dir = tmp_path / "art"
    art_dir.mkdir()
    _save_art(art_dir, "a1.png", (220, 40, 40))
    _save_art(art_dir, "a2.png", (218, 41, 40))   # identical-art reprint in v1
    _save_art(art_dir, "a3.png", (221, 39, 41))   # identical-art reprint added in v2
    _save_art(art_dir, "a_alt.png", (40, 40, 230))  # genuinely distinct alt-art added in v2
    _save_art(art_dir, "b1.png", (40, 220, 40))
    _save_art(art_dir, "b2.png", (41, 219, 40))   # new card + its own identical-art reprint in v2

    cat_v1 = _make_catalog([
        {"id": "SET-001", "name": "Hero", "art": "a1.png"},
        {"id": "SET-001_r1", "name": "Hero", "art": "a2.png", "printingOf": "SET-001"},
    ])
    session = _ColorSession()
    v1 = build_bank(cat_v1, art_dir, session, model="toy-rec", dedupe_canonical=True, dedupe_sim=0.94)
    assert [e["cardId"] for e in v1.bank["entries"]] == ["SET-001"]

    # v2 adds:
    # - SET-001_r2 (same art as base SET-001 -> absorbed into dedupe.merged WITHOUT mutating SET-001!)
    # - SET-001_p1 (distinct alt-art -> appended)
    # - SET-002 + SET-002_r1 (new card + reprint -> clustered to SET-002 and appended)
    cat_v2 = _make_catalog([
        {"id": "SET-001", "name": "Hero", "art": "a1.png"},
        {"id": "SET-001_r1", "name": "Hero", "art": "a2.png", "printingOf": "SET-001"},
        {"id": "SET-001_r2", "name": "Hero", "art": "a3.png", "printingOf": "SET-001"},
        {"id": "SET-001_p1", "name": "Hero", "art": "a_alt.png", "printingOf": "SET-001"},
        {"id": "SET-002", "name": "Villain", "art": "b1.png"},
        {"id": "SET-002_r1", "name": "Villain", "art": "b2.png", "printingOf": "SET-002"},
    ])
    v2 = build_bank(cat_v2, art_dir, session, base=v1.bank, dedupe_canonical=True, dedupe_sim=0.94)
    assert [e["cardId"] for e in v2.bank["entries"]] == ["SET-001", "SET-001_p1", "SET-002"]
    assert v2.bank[DEDUPE_KEY]["merged"] == {
        "SET-001": ["SET-001", "SET-001_r1", "SET-001_r2"],
        "SET-002": ["SET-002", "SET-002_r1"],
    }
    assert v2.bank[DEDUPE_KEY]["mergedCount"] == 3

    # Additive refresh check passes with 100% byte-identical base row!
    report = check_refresh(v1.bank, v2.bank)
    assert report.ok, report.errors
    assert report.identical == 1
    assert report.added == ["SET-001_p1", "SET-002"]

    # Re-running additive refresh on the same catalog does zero new embeddings!
    v3 = build_bank(cat_v2, art_dir, session, base=v2.bank, dedupe_canonical=True, dedupe_sim=0.94)
    assert v3.embedded == []
    assert [e["cardId"] for e in v3.bank["entries"]] == ["SET-001", "SET-001_p1", "SET-002"]
    assert check_refresh(v2.bank, v3.bank).ok


def test_dedupe_canonical_validation_and_cli_guard(tmp_path: Path, capsys) -> None:
    art_dir = tmp_path / "art"
    art_dir.mkdir()
    _save_art(art_dir, "a.png", (200, 50, 50))
    cat = _make_catalog([{"id": "SET-001", "name": "Hero", "art": "a.png"}])
    session = _ColorSession()

    for bad in (0.0, -0.5, 1.2, float("nan")):
        try:
            build_bank(cat, art_dir, session, model="toy-rec", dedupe_canonical=True, dedupe_sim=bad)
        except BankBuildError as err:
            assert "dedupe_sim" in str(err)
        else:
            raise AssertionError(f"expected BankBuildError for dedupe_sim={bad!r}")

    parser = argparse.ArgumentParser()
    _build_bank_arguments(parser)
    args = parser.parse_args([
        "--catalog", str(tmp_path / "cat.json"),
        "--art", str(art_dir),
        "--recognizer", str(tmp_path / "rec.onnx"),
        "--out", str(tmp_path / "bank.json"),
        "--dedupe-sim", "0.95",
    ])
    assert _build_bank(args) == 1
    assert "--dedupe-sim needs --dedupe-canonical" in capsys.readouterr().err


def test_dedupe_canonical_name_identity_rule(tmp_path: Path) -> None:
    art_dir = tmp_path / "art"
    art_dir.mkdir()
    _save_art(art_dir, "drag_a.png", (210, 40, 40))
    _save_art(art_dir, "drag_b.png", (209, 41, 40))  # same art under "name" identity
    _save_art(art_dir, "drag_alt.png", (40, 210, 40))  # alt art under "name" identity
    _save_art(art_dir, "other.png", (210, 40, 40))   # different name, same RGB -> never merged

    cat = _make_catalog(
        [
            {"id": "SET-001", "name": "Dragon", "art": "drag_a.png"},
            {"id": "SET-001A", "name": "Dragon", "art": "drag_b.png"},
            {"id": "SET-001B", "name": "Dragon", "art": "drag_alt.png"},
            {"id": "SET-002", "name": "Knight", "art": "other.png"},
        ],
        identity="name",
    )
    res = build_bank(cat, art_dir, _ColorSession(), model="toy-rec", dedupe_canonical=True, dedupe_sim=0.94)
    assert [e["cardId"] for e in res.bank["entries"]] == ["SET-001", "SET-001B", "SET-002"]
    assert res.deduped == {"SET-001": ["SET-001", "SET-001A"]}


def test_dedupe_canonical_release_verify_and_spatial_index(tmp_path: Path) -> None:
    root = tmp_path / "release"
    art_dir = tmp_path / "art"
    root.mkdir()
    art_dir.mkdir()

    # Exact duplicate art files share artV -> guaranteed dedupe regardless of random tiny ONNX weights;
    # distinct-color alt-art gets a far different embedding so it stays separate.
    _save_art(art_dir, "hero_base.png", (230, 30, 30))
    (art_dir / "hero_reprint.png").write_bytes((art_dir / "hero_base.png").read_bytes())
    _save_art(art_dir, "hero_alt.png", (20, 220, 40))
    _save_art(art_dir, "foe.png", (230, 30, 30))

    cat_doc = {
        "game": "toy",
        "locale": "en",
        "identity": "printing",
        "cards": [
            {"id": "TOY-001", "name": "Hero", "art": "hero_base.png"},
            {"id": "TOY-001_r1", "name": "Hero", "art": "hero_reprint.png", "printingOf": "TOY-001"},
            {"id": "TOY-001_p1", "name": "Hero", "art": "hero_alt.png", "printingOf": "TOY-001"},
            {"id": "TOY-002", "name": "Foe", "art": "foe.png"},
        ],
    }
    catalog_path = root / "catalog.json"
    catalog_path.write_text(json.dumps(cat_doc), encoding="utf-8")
    catalog = parse_catalog(cat_doc)

    det_path = write_tiny_detector(root / "models" / "detector.onnx")
    rec_raw = _make_conv_recognizer(tmp_path / "rec_raw.onnx", with_8x8=True, dim=16)
    rec_path = root / "models" / "recognizer.onnx"
    expose_spatial_output(rec_raw, rec_path)

    build = build_bank(
        catalog,
        art_dir,
        create_session(rec_path),
        model="toy-spatial",
        dedupe_canonical=True,
        dedupe_sim=0.99,  # exact artV match merges TOY-001_r1; alt-art stays separate
    )
    deduped_ids = [e["cardId"] for e in build.bank["entries"]]
    assert deduped_ids == ["TOY-001", "TOY-001_p1", "TOY-002"]

    # 1. Verify full release with JSON bank + identity groups.
    bank_json, groups_json = write_bank(build.bank, catalog, root / "bank.json")
    R.build_release(
        root / "release.json",
        detector=det_path,
        recognizer=rec_path,
        bank=bank_json,
        catalog=catalog_path,
        accept=dict(ACCEPT),
    )
    verified = R.verify_release(root / "release.json")
    assert verified["bank"]["cardCount"] == 3
    assert verified["bank"]["entryCount"] == 3

    # 2. Verify full release with binary bank.bin (carrying top-level dedupe metadata).
    bin_root = tmp_path / "release_bin"
    bin_root.mkdir()
    (bin_root / "catalog.json").write_text(json.dumps(cat_doc), encoding="utf-8")
    det_bin = write_tiny_detector(bin_root / "models" / "detector.onnx")
    rec_bin = bin_root / "models" / "recognizer.onnx"
    rec_bin.write_bytes(rec_path.read_bytes())
    bank_bin_path = bin_root / "bank.bin"
    bank_bin_bytes = encode_bin(build.bank)
    bank_bin_path.write_bytes(bank_bin_bytes)
    from cardvision.bank.build import groups_path_for, identity_groups_document
    from cardvision.bank.documents import canonical_bytes, sha256_hex
    groups_path_for(bank_bin_path).write_bytes(
        canonical_bytes(identity_groups_document(build.bank, sha256_hex(bank_bin_bytes), catalog))
    )
    R.build_release(
        bin_root / "release.json",
        detector=det_bin,
        recognizer=rec_bin,
        bank=bank_bin_path,
        catalog=bin_root / "catalog.json",
        accept=dict(ACCEPT),
    )
    verified_bin = R.verify_release(bin_root / "release.json")
    assert verified_bin["bank"]["cardCount"] == 3
    assert verified_bin["bank"]["entryCount"] == 3

    # 3. Verify spatial.bin binds 1:1 to deduped bank.ids and passes bank_mismatch.
    spatial_bytes, skipped = build_spatial_index(rec_path, catalog, art_dir, bank_path=bank_json)
    assert skipped == []
    spatial_idx = decode_spatial(spatial_bytes)
    assert spatial_idx.card_ids == tuple(deduped_ids)
    assert bank_mismatch(spatial_idx, bank_json) is None

    spatial_bin_bytes, skipped_bin = build_spatial_index(rec_bin, catalog, art_dir, bank_path=bank_bin_path)
    assert skipped_bin == []
    assert decode_spatial(spatial_bin_bytes).card_ids == tuple(deduped_ids)
    assert bank_mismatch(decode_spatial(spatial_bin_bytes), bank_bin_path) is None
