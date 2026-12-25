# SPDX-License-Identifier: Apache-2.0
"""Tests for ``dinov2_224``, ``int8w``, ViT ``patch_tokens``, and multi-scale ``spatial.bin`` v2."""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import numpy as np
import onnx
import pytest
from onnx import TensorProto, helper, numpy_helper
from PIL import Image

from cardvision import cli
from cardvision.bank import release as R
from cardvision.bank.convert import convert_release
from cardvision.core.catalog import parse_catalog
from cardvision.core.onnx import create_session, run_batched_with_spatial
from cardvision.core.preprocess import DINOV2_224, dinov2_224
from cardvision.infer.inspector import reconstruct_model_input_rgb
from cardvision.recognize.recognizer import Recognizer
from cardvision.spatial.index import (
    FORMAT_VERSION_V2,
    MAGIC_V2,
    SPATIAL_PRESETS,
    SpatialScaleSpec,
    bank_mismatch,
    decode_spatial,
    encode_spatial_v2,
    is_spatial_index,
    normalize_spatial_chw,
    parse_scales_spec,
    pool_spatial_cells,
    spatial_card_byte_range,
)
from cardvision.spatial.stage import SpatialConfig, SpatialStage
from test_release_document import ACCEPT, write_tiny_detector


def _make_vit_224_recognizer(path: Path, *, dim: int = 16, patch_dim: int = 16) -> Path:
    """Create a tiny valid ONNX ViT-like recognizer: [B, 3, 224, 224] -> (embedding [B, dim], patch_tokens [B, 256, patch_dim])."""
    rng = np.random.default_rng(19)
    # Conv(3 -> patch_dim, kernel=14, stride=14) turns 224x224 into [B, patch_dim, 16, 16]
    w_patch = rng.normal(0, 0.25, (patch_dim, 3, 14, 14)).astype(np.float32)
    b_patch = np.zeros((patch_dim,), dtype=np.float32)
    w_proj = rng.normal(0, 0.25, (patch_dim, dim)).astype(np.float32)
    inits = [
        numpy_helper.from_array(w_patch, "patch_embed.weight"),
        numpy_helper.from_array(b_patch, "patch_embed.bias"),
        numpy_helper.from_array(w_proj, "head.weight"),
        numpy_helper.from_array(np.array([0, patch_dim, 256], dtype=np.int64), "flat_shape"),
        numpy_helper.from_array(np.array(1e-8, dtype=np.float32), "eps"),
    ]
    nodes = [
        helper.make_node("Conv", ["image", "patch_embed.weight", "patch_embed.bias"], ["grid"], kernel_shape=[14, 14], strides=[14, 14]),
        helper.make_node("Reshape", ["grid", "flat_shape"], ["grid_flat"]),
        helper.make_node("Transpose", ["grid_flat"], ["tok_raw"], perm=[0, 2, 1]),  # [B, 256, patch_dim]
        helper.make_node("ReduceL2", ["tok_raw"], ["tok_norm"], axes=[-1], keepdims=1),
        helper.make_node("Max", ["tok_norm", "eps"], ["tok_nsafe"]),
        helper.make_node("Div", ["tok_raw", "tok_nsafe"], ["patch_tokens"]),
        helper.make_node("ReduceMean", ["patch_tokens"], ["tok_mean"], axes=[1], keepdims=0),
        helper.make_node("MatMul", ["tok_mean", "head.weight"], ["emb_raw"]),
        helper.make_node("ReduceL2", ["emb_raw"], ["emb_norm"], axes=[-1], keepdims=1),
        helper.make_node("Max", ["emb_norm", "eps"], ["emb_nsafe"]),
        helper.make_node("Div", ["emb_raw", "emb_nsafe"], ["embedding"]),
    ]
    graph = helper.make_graph(
        nodes,
        "tiny_vit_224",
        [helper.make_tensor_value_info("image", TensorProto.FLOAT, ["batch", 3, 224, 224])],
        [
            helper.make_tensor_value_info("embedding", TensorProto.FLOAT, ["batch", dim]),
            helper.make_tensor_value_info("patch_tokens", TensorProto.FLOAT, ["batch", 256, patch_dim]),
        ],
        initializer=inits,
    )
    model = helper.make_model(graph, ir_version=9, opset_imports=[helper.make_opsetid("", 17)])
    onnx.checker.check_model(model)
    onnx.save(model, str(path))
    return path


def _save_pattern_art(path: Path, idx: int) -> None:
    palettes = [
        (235, 25, 25),
        (25, 235, 25),
        (25, 25, 235),
        (235, 220, 25),
    ]
    r, g, b = palettes[idx % len(palettes)]
    img = np.zeros((224, 224, 3), dtype=np.uint8)
    img[:, :] = (r, g, b)
    # Quadrant accent so spatial grids vary clearly across cells
    img[:112, :112] = (min(255, r + 20), max(0, g - 20), min(255, b + 30))
    img[112:, 112:] = (max(0, r - 40), min(255, g + 40), max(0, b - 20))
    Image.fromarray(img).save(path)


def test_spatial_v2_codec_roundtrip_range_offsets_and_presets() -> None:
    rng = np.random.default_rng(11)
    ids = ["C-0", "C-1", "C-2", "C-3"]
    c = 32
    f16 = rng.standard_normal((len(ids), c, 16, 16)).astype(np.float32)
    cells16 = normalize_spatial_chw(f16)
    specs = SPATIAL_PRESETS["dinov2"]
    scale_inputs = [(sc, pool_spatial_cells(cells16, 16, 16, sc.grid_h, sc.grid_w)) for sc in specs]

    body = encode_spatial_v2(
        ids,
        scale_inputs,
        layer="patch_tokens",
        model="univ-occ-v2",
        preprocessing=DINOV2_224,
        bank_sha256="b" * 64,
        art_versions=["a0", None, "a2", "a3"],
    )
    assert is_spatial_index(body) and body[:8] == MAGIC_V2
    idx = decode_spatial(body)
    assert idx.format_version == FORMAT_VERSION_V2
    assert idx.card_ids == tuple(ids)
    assert len(idx.active_scales) == 2
    assert idx.active_scales[0].grid_h == 4 and idx.active_scales[0].bits == 2 and idx.active_scales[0].offset == 0
    assert idx.active_scales[1].grid_h == 8 and idx.active_scales[1].bits == 1
    assert idx.active_scales[1].offset == idx.active_scales[0].stride
    assert idx.stride == idx.active_scales[0].stride + idx.active_scales[1].stride
    assert idx.art_versions == {"C-0": "a0", "C-2": "a2", "C-3": "a3"}

    # Each card sits in one contiguous byte range covering ALL scales.
    for pos in range(len(ids)):
        start, end = spatial_card_byte_range(idx, pos)
        assert end - start == idx.stride
        assert body[start:end] == idx.payload[pos * idx.stride : (pos + 1) * idx.stride]

    # Scales parser check
    parsed = parse_scales_spec("4x4:2:0.5:0.05,8x8:1:0.5:0.05")
    assert parsed == SPATIAL_PRESETS["dinov2"]
    with pytest.raises(ValueError, match="scales spec"):
        parse_scales_spec("")
    with pytest.raises(ValueError, match="unsupported spatial index format version"):
        bad = bytearray(body)
        bad[7] = 9
        decode_spatial(bytes(bad))


def test_spatial_v2_visibility_mask_rescues_50_percent_occluded_card() -> None:
    rng = np.random.default_rng(77)
    ids = ["TRUE", "RIVAL", "DIST1", "DIST2", "DIST3"]
    c = 32
    maps = rng.standard_normal((len(ids), c, 16, 16)).astype(np.float32)
    cells16 = normalize_spatial_chw(maps)
    specs = (
        SpatialScaleSpec(4, 4, bits=2, threshold=0.05, weight=0.5),
        SpatialScaleSpec(8, 8, bits=1, threshold=0.05, weight=0.5),
    )
    body = encode_spatial_v2(
        ids,
        [(sc, pool_spatial_cells(cells16, 16, 16, sc.grid_h, sc.grid_w)) for sc in specs],
        layer="patch_tokens",
    )
    stage = SpatialStage(SpatialConfig(embedding_top_k=5, reorder=True, min_evidence=0.01, full_evidence=0.05), decode_spatial(body))

    # Query has TRUE on top 6 rows (37.5% visible) and RIVAL occluding bottom 10 rows (62.5% occluded!).
    query = maps[1].copy()
    query[:, :6, :] = maps[0][:, :6, :]
    vis_mask = np.zeros((16, 16), dtype=np.float32)
    vis_mask[:6, :] = 1.0

    ranked = [(cid, 0.50) for cid in ids]
    res_masked = stage.verify_features(query, ranked, visibility_mask=vis_mask)
    by_id = {v.card_id: v for v in res_masked.candidates}
    assert by_id["TRUE"].evidence > by_id["RIVAL"].evidence + 0.10
    assert by_id["TRUE"].fused > by_id["RIVAL"].fused


def test_dinov2_224_vit_end_to_end_bank_release_int8w_and_spatial_v2(tmp_path: Path) -> None:
    root = tmp_path / "release"
    art_dir = tmp_path / "art"
    root.mkdir()
    art_dir.mkdir()

    cards = []
    for i in range(4):
        fname = f"card_{i}.png"
        _save_pattern_art(art_dir / fname, i)
        cards.append({"id": f"DINO-{i:03d}", "name": f"Card {i}", "art": fname})
    cat_doc = {"game": "toy", "locale": "en", "identity": "printing", "cards": cards}
    cat_path = root / "catalog.json"
    cat_path.write_text(json.dumps(cat_doc), encoding="utf-8")
    catalog = parse_catalog(cat_doc)

    det_path = write_tiny_detector(root / "models" / "detector.onnx")
    rec_path = _make_vit_224_recognizer(root / "models" / "recognizer.onnx", dim=16, patch_dim=16)

    # 1. Build bank with dinov2_224 contract & verify release auto-picks dinov2_224!
    bank_path = root / "bank.json"
    assert cli.main([
        "build-bank",
        "--catalog", str(cat_path),
        "--art", str(art_dir),
        "--recognizer", str(rec_path),
        "--contract", DINOV2_224,
        "--out", str(bank_path),
    ]) == 0
    doc = R.build_release(
        root / "release.json",
        detector=det_path,
        recognizer=rec_path,
        bank=bank_path,
        catalog=cat_path,
        accept=dict(ACCEPT),
    )
    assert doc["recognizer"]["preprocessing"]["id"] == DINOV2_224
    assert doc["recognizer"]["preprocessing"]["size"] == 224
    assert doc["recognizer"]["preprocessing"]["range"] == "01"
    R.verify_release(root / "release.json")

    # 2. Convert release to int8w + bank.bin & verify!
    conv_dir = tmp_path / "conv_int8w"
    conv = convert_release(root / "release.json", conv_dir, weights="int8w")
    assert conv.new["recognizer"]["weights"] == "int8w"
    R.verify_release(conv_dir / "release.json")

    # 3. Build multi-scale CVSPAT v2 spatial.bin directly from ViT patch_tokens!
    sp_path = conv_dir / "spatial.bin"
    assert cli.main([
        "build-spatial",
        "--recognizer", str(conv_dir / "models" / "recognizer.onnx"),
        "--catalog", str(conv_dir / "catalog.json"),
        "--art", str(art_dir),
        "--bank", str(conv_dir / "bank.bin"),
        "--preset", "dinov2",
        "--out", str(sp_path),
    ]) == 0
    idx = decode_spatial(sp_path.read_bytes())
    assert idx.format_version == FORMAT_VERSION_V2
    assert bank_mismatch(idx, conv_dir / "bank.bin") is None

    # 4. Run Recognizer with SpatialStage on a dinov2_224 crop (single-pass embedding + patch_tokens)!
    stage = SpatialStage.open(sp_path, bank=conv_dir / "bank.bin")
    rec = Recognizer.open(conv_dir / "models" / "recognizer.onnx", conv_dir / "bank.bin", catalog, spatial=stage)
    crop = np.asarray(Image.open(art_dir / "card_2.png").convert("RGB"), dtype=np.uint8)
    embs, sp_nchw = run_batched_with_spatial(create_session(conv_dir / "models" / "recognizer.onnx"), [dinov2_224(crop)])
    assert embs.shape == (1, 16) and sp_nchw.shape == (1, 16, 16, 16)
    got = rec.recognize([crop])[0]
    assert got.top_id == "DINO-002"

    # 5. Verify inspector reconstruct_model_input_rgb preserves true [0, 1] brightness (pure black stays 0, not 128!).
    black = np.zeros((20, 20, 3), dtype=np.uint8)
    recon_black = reconstruct_model_input_rgb(black, 0, dinov2_224)
    assert recon_black.shape == (224, 224, 3) and int(recon_black.max()) == 0
    white = np.full((20, 20, 3), 255, dtype=np.uint8)
    recon_white = reconstruct_model_input_rgb(white, 0, dinov2_224)
    assert int(recon_white.min()) == 255


def test_python_browser_spatial_v2_parity(tmp_path: Path) -> None:
    bundle = Path(__file__).resolve().parents[1] / "browser" / "dist" / "cardvision.js"
    if not shutil.which("node") or not bundle.is_file():
        pytest.skip("requires node and built browser/dist/cardvision.js")

    rng = np.random.default_rng(2026)
    c = 32
    ids = [f"V2-{i}" for i in range(6)]
    feats = rng.standard_normal((len(ids), c, 16, 16)).astype(np.float32)
    cells16 = normalize_spatial_chw(feats)
    specs = SPATIAL_PRESETS["dinov2"]
    body = encode_spatial_v2(
        ids,
        [(sc, pool_spatial_cells(cells16, 16, 16, sc.grid_h, sc.grid_w)) for sc in specs],
        layer="patch_tokens",
    )
    sp_file = tmp_path / "spatial_v2.bin"
    sp_file.write_bytes(body)

    query = feats[2].copy()
    query[:, 8:, :] = feats[4][:, 8:, :]
    vis_mask = np.zeros((16, 16), dtype=np.float32)
    vis_mask[:8, :] = 1.0
    q_file = tmp_path / "query.f32"
    m_file = tmp_path / "mask.f32"
    np.ascontiguousarray(query, dtype="<f4").tofile(q_file)
    np.ascontiguousarray(vis_mask.ravel(), dtype="<f4").tofile(m_file)

    ranked = [(cid, 0.58 - i * 0.01) for i, cid in enumerate(ids)]
    py_stage = SpatialStage(SpatialConfig(embedding_top_k=5), decode_spatial(body))
    py_unmasked = py_stage.verify_features(query, ranked)
    py_masked = py_stage.verify_features(query, ranked, visibility_mask=vis_mask)

    script = f"""
import {{ readFileSync }} from 'node:fs';
import {{ parseSpatialIndex, SpatialStage }} from {json.dumps(bundle.as_uri())};
const bytes = new Uint8Array(readFileSync({json.dumps(str(sp_file))}));
const idx = parseSpatialIndex(bytes);
const stage = new SpatialStage(idx);
const qBuf = readFileSync({json.dumps(str(q_file))});
const query = new Float32Array(qBuf.buffer, qBuf.byteOffset, qBuf.byteLength / 4);
const mBuf = readFileSync({json.dumps(str(m_file))});
const mask = new Float32Array(mBuf.buffer, mBuf.byteOffset, mBuf.byteLength / 4);
const ranked = {json.dumps([{"cardId": cid, "cosine": cos} for cid, cos in ranked])};
const unmasked = stage.verifyFeatures(query, ranked, 0, 16, 16);
const masked = stage.verifyFeatures(query, ranked, 0, 16, 16, mask);
console.log(JSON.stringify({{ formatVersion: idx.formatVersion, stride: idx.stride, unmasked: unmasked.candidates, masked: masked.candidates }}));
"""
    proc = subprocess.run(["node", "--input-type=module", "-e", script], capture_output=True, text=True, check=True)
    ts = json.loads(proc.stdout)
    assert ts["formatVersion"] == 2
    assert ts["stride"] == py_stage.index.stride
    for py_res, ts_list in ((py_unmasked.candidates, ts["unmasked"]), (py_masked.candidates, ts["masked"])):
        assert len(ts_list) == len(py_res)
        for p, t in zip(py_res, ts_list):
            assert p.card_id == t["cardId"]
            assert abs(p.evidence - t["evidence"]) < 1e-4, (p, t)
            assert abs(p.fused - t["fused"]) < 1e-4, (p, t)


def test_hand_visibility_mask_geometry_trimming_and_ts_parity() -> None:
    from cardvision.spatial.mask import compute_hand_visibility_mask

    face_box = (100.0, 100.0, 80.0, 120.0)
    # No overlapping hand -> None
    assert compute_hand_visibility_mask(face_box, [((300.0, 300.0, 40.0, 40.0), None)], 16, 16) is None

    # Hand covering bottom half of AABB (y in [160, 220])
    hand_bot = ((90.0, 160.0, 100.0, 80.0), None)
    m0 = compute_hand_visibility_mask(face_box, [hand_bot], 16, 16, orientation=0)
    assert m0 is not None and m0.shape == (16, 16)
    assert float(m0[:8, :].min()) == 1.0 and float(m0[8:, :].max()) == 0.0

    # Orientation 1 (90 deg CCW): top 8 rows move to left 8 columns
    m1 = compute_hand_visibility_mask(face_box, [hand_bot], 16, 16, orientation=1)
    assert m1 is not None and np.array_equal(m1, np.rot90(m0, 1))

    # Nearly full coverage (< 15% visible) -> returns all-zeros abstain sentinel (distinct from None = no overlap)
    giant_hand = ((0.0, 0.0, 400.0, 400.0), None)
    abstain_mask = compute_hand_visibility_mask(face_box, [giant_hand], 16, 16)
    assert abstain_mask is not None and abstain_mask.shape == (16, 16) and float(abstain_mask.sum()) == 0.0

    # Light occlusion (15% hand + 15% glare): visibility mask trims within visible cells instead of losing glare robustness
    rng = np.random.default_rng(123)
    ids = ["TRUE", "RIVAL", "D1", "D2"]
    c = 32
    maps = rng.standard_normal((len(ids), c, 16, 16)).astype(np.float32)
    cells16 = normalize_spatial_chw(maps)
    specs = (SpatialScaleSpec(8, 8, bits=1, threshold=0.05, weight=1.0),)
    body = encode_spatial_v2(
        ids,
        [(sc, pool_spatial_cells(cells16, 16, 16, sc.grid_h, sc.grid_w)) for sc in specs],
        layer="patch_tokens",
    )
    stage = SpatialStage(SpatialConfig(embedding_top_k=4, reorder=True, min_evidence=0.01, full_evidence=0.05), decode_spatial(body))

    # All-zeros abstain sentinel causes SpatialStage to abstain cleanly (zero evidence, no bogus rescue)
    res_abstain = stage.verify_features(maps[0], [(cid, 0.55) for cid in ids], visibility_mask=abstain_mask)
    assert all(v.evidence == 0.0 and v.fused == pytest.approx(0.55) for v in res_abstain.candidates)

    # Finding 4 regression: non-zero fine mask where no coarse 2x2 block hits >= 75% visible abstains
    # cleanly (unpenalized fused == cosine) instead of subtracting penalty!
    stage_pen = SpatialStage(
        SpatialConfig(embedding_top_k=4, penalty=0.05, min_raw_score=0.2, min_evidence=0.01, full_evidence=0.05),
        decode_spatial(body),
    )
    checker_mask = np.zeros((16, 16), dtype=np.float32)
    checker_mask[::2, :] = 1.0  # 50% fine visible, 50% per 2x2 coarse block (< 75%)
    res_coarse_abstain = stage_pen.verify_features(maps[0], [(cid, 0.55) for cid in ids], visibility_mask=checker_mask)
    assert all(v.evidence == 0.0 and v.fused == pytest.approx(0.55) for v in res_coarse_abstain.candidates)

    # min_raw_score OOB gate refuses boost & applies penalty on an out-of-bank query; to_json round-trips all fields
    from cardvision.spatial.stage import parse_spatial_config

    cfg_floor = SpatialConfig(
        embedding_top_k=4,
        masked_embedding_top_k=12,
        top_k_fraction=0.75,
        min_raw_score=0.85,
        penalty=0.05,
        reorder=True,
        min_evidence=0.01,
        full_evidence=0.05,
        index_path=Path("spatial.bin"),
    )
    cfg_rt = parse_spatial_config(cfg_floor.to_json())
    assert cfg_rt.top_k_fraction == pytest.approx(0.75)
    assert cfg_rt.masked_embedding_top_k == 12
    assert cfg_rt.min_raw_score == pytest.approx(0.85)
    assert cfg_rt.index_path == Path("spatial.bin")
    stage_floor = SpatialStage(cfg_floor, decode_spatial(body))
    oob_query = rng.standard_normal((c, 16, 16)).astype(np.float32)
    res_floor = stage_floor.verify_features(oob_query, [(cid, 0.55) for cid in ids])
    assert all(v.fused == pytest.approx(0.50) and v.raw_score < 0.85 for v in res_floor.candidates)

    # Singleton median baseline returns 0 instead of self-subtracting to zero evidence
    stage_single = SpatialStage(SpatialConfig(embedding_top_k=1, baseline="median", min_evidence=0.01, full_evidence=0.2), decode_spatial(body))
    res_single = stage_single.verify_features(maps[0], [("TRUE", 0.55)])
    assert res_single.candidates[0].evidence > 0.5

    query = maps[0].copy()
    # Bottom 2 rows occluded by hand, top 2 rows corrupted by specular glare (noise)
    query[:, 14:, :] = maps[1][:, 14:, :]
    query[:, :2, :] = rng.standard_normal((c, 2, 16)).astype(np.float32) * 5.0
    vis = np.ones((16, 16), dtype=np.float32)
    vis[14:, :] = 0.0
    res_light = stage.verify_features(query, [(cid, 0.55) for cid in ids], visibility_mask=vis)
    by_id = {v.card_id: v for v in res_light.candidates}
    assert by_id["TRUE"].fused > by_id["RIVAL"].fused + 0.05

    # Bit-exact Python <-> TS parity on tilted quad + hand quad across orientations 0..3
    bundle = Path(__file__).resolve().parents[1] / "browser" / "dist" / "cardvision.js"
    if not shutil.which("node") or not bundle.is_file():
        return
    face_quad = ((120.0, 90.0), (190.0, 110.0), (160.0, 210.0), (90.0, 190.0))
    hand_quad = ((110.0, 145.0), (205.0, 155.0), (195.0, 225.0), (100.0, 215.0))
    f_box = (90.0, 90.0, 100.0, 120.0)
    h_box = (100.0, 145.0, 105.0, 80.0)
    py_masks = {}
    for ori in range(4):
        pm = compute_hand_visibility_mask(f_box, [(h_box, hand_quad)], 16, 16, face_quad=face_quad, orientation=ori)
        assert pm is not None
        py_masks[str(ori)] = [int(v) for v in pm.ravel().tolist()]

    script = f"""
import {{ computeHandVisibilityMask }} from {json.dumps(bundle.as_uri())};
const faceBox = {{ x: 90, y: 90, width: 100, height: 120 }};
const faceQuad = {json.dumps([list(p) for p in face_quad])};
const occ = [{{ aabb: {{ x: 100, y: 145, width: 105, height: 80 }}, quad: {json.dumps([list(p) for p in hand_quad])} }}];
const out = {{}};
for (const ori of [0, 1, 2, 3]) {{
  const m = computeHandVisibilityMask(faceBox, occ, 16, 16, {{ faceQuad, orientation: ori }});
  out[String(ori)] = m ? Array.from(m) : null;
}}
console.log(JSON.stringify(out));
"""
    proc = subprocess.run(["node", "--input-type=module", "-e", script], capture_output=True, text=True, check=True)
    ts_masks = json.loads(proc.stdout)
    assert ts_masks == py_masks
