# SPDX-License-Identifier: Apache-2.0
"""Compact spatial-patch verification (``cardvision.spatial``): ONNX output exposure,
``spatial.bin`` binary codec, local-neighborhood MaxSim stage, CLI, and ``evaluate compare``."""

from __future__ import annotations

import json
import warnings
from pathlib import Path

import numpy as np
import onnx
import onnxruntime as ort
import pytest
from onnx import TensorProto, helper, numpy_helper

from cardvision import cli
from cardvision.spatial.index import (
    FORMAT_VERSION,
    MAGIC,
    SpatialIndex,
    bytes_per_card,
    decode_card,
    decode_spatial,
    encode_spatial,
    is_spatial_index,
    normalize_spatial_chw,
    spatial_card_byte_range,
)
from cardvision.spatial.model import SPATIAL_OUTPUT, expose_spatial_output, find_spatial_layer
from cardvision.spatial.stage import SpatialConfig, SpatialStage, load_spatial_config, parse_spatial_config, spatial_config_problems
from test_infer_cli import setup  # noqa: F401


def _make_conv_recognizer(path: Path, *, with_8x8: bool = True, dim: int = 16) -> Path:
    """Create a tiny valid ONNX recognizer (128x128 RGB -> L2-normalized embeddings)."""
    rng = np.random.default_rng(7)
    inits = []
    nodes = []
    if with_8x8:
        # 128 -> 32 (stride 4) -> 8 (stride 4, 16 ch) -> Residual Add -> 4 (stride 2, 32 ch) -> GAP -> Gemm
        w1 = rng.normal(0, 0.2, (16, 3, 4, 4)).astype(np.float32)
        w2 = rng.normal(0, 0.2, (16, 16, 4, 4)).astype(np.float32)
        w3 = rng.normal(0, 0.2, (32, 16, 2, 2)).astype(np.float32)
        wp = rng.normal(0, 0.2, (dim, 32)).astype(np.float32)
        bp = np.zeros((dim,), dtype=np.float32)
        inits.extend([
            numpy_helper.from_array(w1, "w1"),
            numpy_helper.from_array(w2, "w2"),
            numpy_helper.from_array(w3, "w3"),
            numpy_helper.from_array(wp, "proj.weight"),
            numpy_helper.from_array(bp, "proj.bias"),
            numpy_helper.from_array(np.array(1e-12, dtype=np.float32), "eps"),
        ])
        nodes.extend([
            helper.make_node("Conv", ["crops", "w1"], ["c1"], strides=[4, 4]),
            helper.make_node("Relu", ["c1"], ["r1"]),
            helper.make_node("Conv", ["r1", "w2"], ["c2"], strides=[4, 4]),
            helper.make_node("Add", ["c2", "c2"], ["mid8_add"]),
            helper.make_node("Conv", ["mid8_add", "w3"], ["c3"], strides=[2, 2]),
            helper.make_node("GlobalAveragePool", ["c3"], ["gap"]),
            helper.make_node("Flatten", ["gap"], ["flat"]),
            helper.make_node("Gemm", ["flat", "proj.weight", "proj.bias"], ["lin"], transB=1),
            helper.make_node("ReduceL2", ["lin"], ["norm"], axes=[-1], keepdims=1),
            helper.make_node("Max", ["norm", "eps"], ["nsafe"]),
            helper.make_node("Div", ["lin", "nsafe"], ["embeddings"]),
        ])
    else:
        w1 = rng.normal(0, 0.2, (16, 3, 32, 32)).astype(np.float32)
        wp = rng.normal(0, 0.2, (dim, 16)).astype(np.float32)
        bp = np.zeros((dim,), dtype=np.float32)
        inits.extend([
            numpy_helper.from_array(w1, "w1"),
            numpy_helper.from_array(wp, "proj.weight"),
            numpy_helper.from_array(bp, "proj.bias"),
            numpy_helper.from_array(np.array(1e-12, dtype=np.float32), "eps"),
        ])
        nodes.extend([
            helper.make_node("Conv", ["crops", "w1"], ["c1"], strides=[32, 32]),
            helper.make_node("GlobalAveragePool", ["c1"], ["gap"]),
            helper.make_node("Flatten", ["gap"], ["flat"]),
            helper.make_node("Gemm", ["flat", "proj.weight", "proj.bias"], ["lin"], transB=1),
            helper.make_node("ReduceL2", ["lin"], ["norm"], axes=[-1], keepdims=1),
            helper.make_node("Max", ["norm", "eps"], ["nsafe"]),
            helper.make_node("Div", ["lin", "nsafe"], ["embeddings"]),
        ])
    graph = helper.make_graph(
        nodes,
        "tiny_rec",
        [helper.make_tensor_value_info("crops", TensorProto.FLOAT, ["batch", 3, 128, 128])],
        [helper.make_tensor_value_info("embeddings", TensorProto.FLOAT, ["batch", dim])],
        initializer=inits,
    )
    model = helper.make_model(graph, ir_version=9, opset_imports=[helper.make_opsetid("", 17)])
    onnx.checker.check_model(model)
    onnx.save(model, str(path))
    return path


def test_expose_spatial_output_prefers_8x8_falls_back_to_gap_and_preserves_embeddings(tmp_path):
    m8 = _make_conv_recognizer(tmp_path / "rec8.onnx", with_8x8=True)
    out8 = tmp_path / "rec8-sp.onnx"
    info8 = expose_spatial_output(m8, out8)
    assert info8 == {"layer": "mid8_add", "channels": 16, "grid": [8, 8]}

    # Embeddings are bit-identical before and after exposing 'spatial', and re-running is idempotent.
    x = np.random.default_rng(1).standard_normal((2, 3, 128, 128)).astype(np.float32)
    e_before = ort.InferenceSession(str(m8), providers=["CPUExecutionProvider"]).run(None, {"crops": x})[0]
    e_after, sp = ort.InferenceSession(str(out8), providers=["CPUExecutionProvider"]).run(["embeddings", SPATIAL_OUTPUT], {"crops": x})
    assert np.allclose(e_before, e_after, atol=1e-6)
    assert sp.shape == (2, 16, 8, 8)

    out8_again = tmp_path / "rec8-sp2.onnx"
    assert expose_spatial_output(out8, out8_again) == {"layer": SPATIAL_OUTPUT, "channels": 16, "grid": [8, 8]}

    # Model with no 8x8 stage falls back to the final GAP input (4x4).
    m4 = _make_conv_recognizer(tmp_path / "rec4.onnx", with_8x8=False)
    info4 = expose_spatial_output(m4, tmp_path / "rec4-sp.onnx")
    assert info4 == {"layer": "c1", "channels": 16, "grid": [4, 4]}
    assert find_spatial_layer(onnx.load(str(m8)), layer="c3") == ("c3", 32, 4, 4)


@pytest.mark.parametrize("bits", [1, 2, 8])
def test_spatial_binary_codec_round_trip_and_byte_ranges(bits: int):
    rng = np.random.default_rng(42 + bits)
    feats = rng.standard_normal((5, 16, 4, 4)).astype(np.float32)
    cells = normalize_spatial_chw(feats)
    ids = [f"C-{i}" for i in range(5)]
    body = encode_spatial(
        ids,
        cells,
        grid=(4, 4),
        layer="mid",
        model="m1",
        bank_sha256="a" * 64,
        bits=bits,
        art_versions=["v0", None, "v2", None, "v4"],
    )
    assert is_spatial_index(body) and body[:8] == MAGIC
    idx = decode_spatial(body)
    assert idx.card_ids == tuple(ids)
    assert (idx.grid_h, idx.grid_w, idx.channels, idx.bits) == (4, 4, 16, bits)
    assert idx.stride == bytes_per_card(4, 4, 16, bits)
    assert idx.bank_sha256 == "a" * 64
    assert idx.art_versions == {"C-0": "v0", "C-2": "v2", "C-4": "v4"}

    for pos in range(5):
        start, end = spatial_card_byte_range(idx, pos)
        assert end - start == idx.stride
        # Direct slice from full file matches decode_card on idx.payload
        direct = decode_card(body, start, grid_h=4, grid_w=4, channels=16, bits=bits)
        assert np.array_equal(direct, idx.card_cells(pos))
        # Decoded cells are unit-normalized and strongly correlated with original cells
        norms = np.linalg.norm(direct, axis=-1)
        assert np.allclose(norms, 1.0, atol=1e-5)
        cos = (direct * cells[pos]).sum(axis=-1).mean()
        assert cos > (0.65 if bits == 1 else 0.90)


def test_spatial_binary_codec_refuses_malformed_inputs():
    with pytest.raises(ValueError, match="CVSPAT"):
        decode_spatial(b"NOTSPATIAL")
    with pytest.raises(ValueError, match="format version"):
        decode_spatial(b"CVSPAT\x00\x09\x02\x00\x00\x00{}")
    with pytest.raises(ValueError, match="truncated"):
        decode_spatial(b"CVSPAT\x00\x01\x99\x00\x00\x00{}")


@pytest.mark.parametrize("bits", [1, 2, 8])
def test_spatial_stage_boosts_matching_card_and_tolerates_1_cell_shift(bits: int, tmp_path: Path):
    rng = np.random.default_rng(99)
    # 5 distinct cards with [16, 8, 8] spatial features
    feats = rng.standard_normal((5, 16, 8, 8)).astype(np.float32)
    cells = normalize_spatial_chw(feats)
    ids = ["C0", "C1", "C2", "C3", "C4"]
    body = encode_spatial(ids, cells, grid=(8, 8), layer="mid8", bits=bits)
    bin_path = tmp_path / "spatial.bin"
    bin_path.write_bytes(body)

    # Open directly from spatial.bin and via JSON settings file
    stage = SpatialStage.open(bin_path)
    assert stage.applies("physical", False) and not stage.applies("physical", True)
    settings_path = tmp_path / "spatial.json"
    settings_path.write_text(
        json.dumps({**SpatialConfig(sources=("physical*",)).to_json(), "index": {"path": "spatial.bin"}}),
        encoding="utf-8",
    )
    gated = SpatialStage.open(settings_path)
    assert gated.applies("physical/tournament", False) and not gated.applies("digital", False)
    assert load_spatial_config(settings_path).sources == ("physical*",)
    assert parse_spatial_config({"fusion": {"baseline": "none"}}).baseline == "none"

    # Shift card C2 by 1 cell + mild noise: neighborhood_radius=1 still recovers strong positive evidence!
    query = np.roll(feats[2], shift=1, axis=2) + rng.normal(0, 0.15, feats[2].shape).astype(np.float32)
    ranked = [("C2", 0.58), ("C0", 0.50), ("C1", 0.49), ("C3", 0.48), ("C4", 0.47)]
    res = stage.verify_features(query, ranked)
    by_id = {c.card_id: c for c in res.candidates}
    assert by_id["C2"].evidence > 0.20
    assert by_id["C2"].fused > 0.62
    assert by_id["C0"].evidence < 0.05


def test_build_spatial_cli_and_evaluate_compare_on_toy_release(setup, tmp_path, capsys):  # noqa: F811
    from cardvision.bank.build import build_bank, write_bank
    from cardvision.bank.documents import read_json
    from cardvision.core.catalog import load_catalog
    from cardvision.core.onnx import create_session
    from cardvision.core.preprocess import FULL128
    from cardvision.data.extract import frame_file_name
    from cardvision.data.manifest import write_manifest
    from cardvision.data.schema import Box, Row
    from PIL import Image

    toy = setup
    # Build a tiny ConvNet recognizer with 8x8 spatial output so build-spatial & evaluate compare run end to end.
    rec_path = _make_conv_recognizer(tmp_path / "rec.onnx", with_8x8=True, dim=16)
    rel_dir = tmp_path / "rel"
    rel_dir.mkdir()
    cat_copy = rel_dir / "catalog.json"
    cat_copy.write_bytes(toy.catalog.read_bytes())
    bank_path = rel_dir / "bank.json"
    accept_path = rel_dir / "accept.json"
    accept_path.write_text(json.dumps({"tau": 0.62, "delta": 0.05, "rotationRetry": False}), encoding="utf-8")
    catalog = load_catalog(cat_copy)
    built = build_bank(catalog, toy.art_dir, create_session(rec_path), model="toy-sp", contract=FULL128)
    write_bank(built.bank, catalog, bank_path)

    sp_dir = tmp_path / "sp"
    sp_dir.mkdir()
    code = cli.main([
        "build-spatial",
        "--recognizer", str(rec_path),
        "--catalog", str(cat_copy),
        "--art", str(toy.art_dir),
        "--bank", str(bank_path),
        "--model-out", str(sp_dir / "recognizer-spatial.onnx"),
        "--out", str(sp_dir / "spatial.bin"),
        "--write-settings", str(sp_dir / "spatial.json"),
        "--bits", "2",
    ])
    assert code == 0, capsys.readouterr().err
    out_text = capsys.readouterr().out
    assert "spatial index:" in out_text and "8x8x16 @ 2-bit" in out_text
    assert (sp_dir / "spatial.bin").is_file() and (sp_dir / "spatial.json").is_file()

    # Run `cardvision evaluate compare` with --other-spatial end to end.
    im = Image.open(toy.image)
    w, h = im.size
    first_card_id = next(iter(catalog)).id
    row = Row(
        platform="youtube",
        video_id="TOYSPATIAL1",
        t=1.0,
        frame_width=w,
        frame_height=h,
        source_type="physical/table",
        group="g-toy-sp",
        role="evaluation",
        trained_on=False,
        completeness="exhaustive-boxes",
        credit="Test",
        boxes=(
            Box(
                kind="face",
                quad=((40 / w, 40 / h), (280 / w, 40 / h), (280 / w, 376 / h), (40 / w, 376 / h)),
                card_id=first_card_id,
                identity="named",
                readable="yes",
                id="card-1",
            ),
        ),
    )
    frames_dir = tmp_path / "frames"
    frames_dir.mkdir()
    im.save(frames_dir / frame_file_name(row, ".png"))
    manifest = tmp_path / "eval.jsonl"
    write_manifest(manifest, [row])
    eval_out = tmp_path / "eval-out"
    code = cli.main([
        "evaluate",
        "compare",
        "--manifest", str(manifest),
        "--frames", str(frames_dir),
        "--detector", str(toy.detector),
        "--recognizer", str(rec_path),
        "--bank", str(bank_path),
        "--catalog", str(cat_copy),
        "--accept", str(accept_path),
        "--other-recognizer", str(sp_dir / "recognizer-spatial.onnx"),
        "--other-spatial", str(sp_dir / "spatial.json"),
        "--bootstrap", "10",
        "--out", str(eval_out),
    ])
    assert code == 0, capsys.readouterr().err
    result_doc = read_json(eval_out / "evaluate-compare.json")
    assert result_doc["candidate"]["spatial"]["bits"] == 2
    assert result_doc["candidate"]["spatial"]["grid"] == [8, 8]
    assert result_doc["candidate"]["spatial"]["bytesPerCard"] == 256


@pytest.mark.parametrize("bits", [1, 2, 8])
def test_python_browser_spatial_parity(bits: int, tmp_path: Path):
    """Browser dist/cardvision.js decodes Python's spatial.bin and computes identical fused scores."""
    import shutil
    import subprocess

    root = Path(__file__).resolve().parents[1]
    bundle = root / "browser" / "dist" / "cardvision.js"
    node = shutil.which("node")
    if not bundle.is_file() or node is None:
        pytest.skip("requires node and built browser/dist/cardvision.js")

    rng = np.random.default_rng(123 + bits)
    feats = rng.standard_normal((5, 16, 8, 8)).astype(np.float32)
    cells = normalize_spatial_chw(feats)
    ids = ["C0", "C1", "C2", "C3", "C4"]
    body = encode_spatial(ids, cells, grid=(8, 8), layer="mid8", bits=bits)
    bin_path = tmp_path / f"spatial-{bits}.bin"
    bin_path.write_bytes(body)

    query = np.roll(feats[2], shift=1, axis=2) + rng.normal(0, 0.12, feats[2].shape).astype(np.float32)
    ranked = [("C2", 0.58), ("C0", 0.51), ("C1", 0.49), ("C3", 0.48), ("C4", 0.47)]
    py_res = SpatialStage.open(bin_path).verify_features(query, ranked)

    q_path = tmp_path / "query.f32"
    q_path.write_bytes(np.ascontiguousarray(query, dtype="<f4").tobytes())
    script = (
        f"import {{ readFileSync }} from 'node:fs';\n"
        f"import {{ parseSpatialIndex, SpatialStage }} from {json.dumps(bundle.as_uri())};\n"
        f"const idx = parseSpatialIndex(new Uint8Array(readFileSync({json.dumps(str(bin_path))})));\n"
        f"const raw = readFileSync({json.dumps(str(q_path))});\n"
        f"const q = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);\n"
        f"const stage = new SpatialStage(idx);\n"
        f"const res = stage.verifyFeatures(q, {json.dumps([{'cardId': c, 'cosine': s} for c, s in ranked])});\n"
        f"console.log(JSON.stringify(res.candidates));\n"
    )
    proc = subprocess.run([node, "--input-type=module", "-e", script], capture_output=True, text=True, check=True)
    js_cands = json.loads(proc.stdout)
    assert len(js_cands) == len(py_res.candidates)
    for py_c, js_c in zip(py_res.candidates, js_cands):
        assert py_c.card_id == js_c["cardId"]
        assert abs(py_c.evidence - js_c["evidence"]) < 1e-5
        assert abs(py_c.fused - js_c["fused"]) < 1e-5


# A document whose settings sit in one "config" block: every one of them is ignored.
MISPLACED = {"schemaVersion": 1, "kind": "spatial-settings", "index": {"path": "spatial.bin", "sha256": "a" * 64, "bytes": 9},
             "config": {"penalty": 0.05, "minRawScore": 0.5}}


def test_settings_the_parsers_would_ignore_are_listed():
    assert spatial_config_problems({**SpatialConfig(sources=("a*",)).to_json(), "index": {"path": "spatial.bin"}}) == []
    assert spatial_config_problems({"schemaVersion": 1, "index": {"path": "x", "sha256": "y", "bytes": 1}}) == []
    assert spatial_config_problems({"fusion": {"weight": 1, "penalty": 0}}) == [], "a whole number is a number"
    assert parse_spatial_config(MISPLACED) == SpatialConfig(index_path=Path("spatial.bin"), index_sha256="a" * 64)
    assert spatial_config_problems(MISPLACED) == ["unknown key(s) config (settings go in candidates, match, fusion, gate)"]
    for raw, said in (
        ([], "must be a JSON object"),
        ({"index": "spatial.bin"}, "index must be an object"),
        ({"index": {"file": "x"}}, "index has unknown key(s) file"),
        ({"index": {"path": "x", "sha256": 1}}, "index.sha256 must be a string"),
        ({"index": {"path": "x", "bytes": "9"}}, "index.bytes must be a number"),
        ({"schemaVersion": 2}, "schemaVersion must be 1"),
        ({"kind": "geometric-stage"}, "kind must be spatial-stage or spatial-settings"),
        ({"fusion": None}, "fusion must be an object"),
        ({"match": {"topKCells": 10**400}}, "match.topKCells must be a number"),
        ({"fusion": {"penalti": 0.1}}, "fusion has unknown key(s) penalti"),
        ({"match": {"penalty": 0.1}}, "match has unknown key(s) penalty"),
        ({"fusion": {"penalty": "0.05"}}, "fusion.penalty must be a number"),
        ({"fusion": {"penalty": float("nan")}}, "fusion.penalty must be a number"),
        ({"match": {"topKCells": 1.5}}, "match.topKCells must be a whole number"),
        ({"fusion": {"reorder": 1}}, "fusion.reorder must be true or false"),
        ({"fusion": {"baseline": 1}}, "fusion.baseline must be a string"),
        ({"gate": {"sources": "digital"}}, "gate.sources must be null or a list of strings"),
    ):
        problems = spatial_config_problems(raw)
        assert len(problems) == 1 and said in problems[0], (raw, problems)


def test_loading_misplaced_settings_warns_and_carries_on(tmp_path: Path):
    path = tmp_path / "spatial.json"
    path.write_text(json.dumps(MISPLACED), encoding="utf-8")
    with pytest.warns(UserWarning, match=r"spatial\.json: these settings are not used as written: unknown key\(s\) config"):
        assert load_spatial_config(path).penalty == 0.0
    path.write_text(json.dumps({**SpatialConfig(penalty=0.05).to_json(), "index": {"path": "spatial.bin"}}), encoding="utf-8")
    with warnings.catch_warnings():
        warnings.simplefilter("error")
        assert load_spatial_config(path).penalty == 0.05
