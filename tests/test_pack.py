# SPDX-License-Identifier: Apache-2.0
"""Pack v1 schema, hostile-fixture parity, CLI build/verify, and binary pre-allocation hardening tests."""

from __future__ import annotations

import base64
import copy
import gzip
import hashlib
import io
import json
import struct
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from cardvision import cli
from cardvision.core import bank_binary
from cardvision.core.json_schema import schema_errors
from cardvision.pack.build import build_pack
from cardvision.pack.schema import (
    PACK_ACCEPT_DELTA_MAX,
    PACK_ACCEPT_DELTA_MIN,
    PACK_ACCEPT_TAU_MAX,
    PACK_ACCEPT_TAU_MIN,
    clamp_pack_accept,
    load_pack_schema,
    match_stream_title,
    pack_origins,
    validate_pack_bank_bytes,
    validate_pack_catalog,
    validate_pack_manifest,
    validate_pack_spatial_bytes,
)
from cardvision.pack.verify import FetchedResource, _read_decoded_capped, verify_local_pack, verify_remote_pack
from cardvision.spatial import index as spatial_index

ROOT = Path(__file__).resolve().parents[1]
CASES_PATH = ROOT / "tests" / "fixtures" / "packs" / "cases.json"


def _build_bank_bytes(spec: dict[str, Any], patch: dict[str, Any] | None = None) -> bytes:
    patch = patch or {}
    bomb = patch.get("rawBomb")
    if bomb == "huge-header-len":
        return bank_binary.MAGIC + struct.pack("<I", 0x7FFFFFFF) + b"{}"
    if bomb == "huge-dim-count":
        hdr = json.dumps(
            {
                "kind": "embedding-bank",
                "version": 1,
                "model": spec["model"],
                "dim": 999_999,
                "preprocessing": spec["preprocessing"],
                "dtype": "fp16",
                "entryCount": len(spec["cardIds"]),
                "cardIds": spec["cardIds"],
            },
            separators=(",", ":"),
        ).encode("utf-8")
        return bank_binary.MAGIC + struct.pack("<I", len(hdr)) + hdr + b"\x00" * 16

    dim = int(spec["dim"])
    vec = np.zeros(dim, dtype=np.float16)
    vec[0] = np.float16(1.0)
    vec_b64 = base64.b64encode(vec.tobytes()).decode("ascii")
    doc = {
        "kind": "embedding-bank",
        "version": 1,
        "model": spec["model"],
        "dim": dim,
        "preprocessing": spec["preprocessing"],
        "dtype": "fp16",
        "entryCount": len(spec["cardIds"]),
        "entries": [{"cardId": cid, "vec": vec_b64} for cid in spec["cardIds"]],
    }
    if spec.get("format") == "json":
        return json.dumps(doc, separators=(",", ":")).encode("utf-8")
    return bank_binary.encode(doc)


def _build_spatial_bytes(spec: dict[str, Any], bank_sha256: str, patch: dict[str, Any] | None = None) -> bytes:
    patch = patch or {}
    bomb = patch.get("rawBomb")
    if bomb == "huge-header-len":
        return spatial_index.MAGIC + struct.pack("<I", 0x7FFFFFFF) + b"{}"
    if bomb == "huge-grid-channels":
        hdr = json.dumps(
            {
                "kind": "spatial-index",
                "version": 1,
                "grid": [512, 512],
                "channels": 8192,
                "bits": 2,
                "cardCount": len(spec["cardIds"]),
                "cardIds": spec["cardIds"],
                "bankSha256": bank_sha256,
            },
            separators=(",", ":"),
        ).encode("utf-8")
        return spatial_index.MAGIC + struct.pack("<I", len(hdr)) + hdr + b"\x00" * 16

    grid_h, grid_w = spec["grid"]
    channels = int(spec["channels"])
    bits = int(spec["bits"])
    n_cards = len(spec["cardIds"])
    cells = np.zeros((n_cards, grid_h * grid_w, channels), dtype=np.float32)
    cells[:, :, 0] = 1.0
    sha_arg = ("0" * 64) if patch.get("wrongBankSha256") else (bank_sha256 if spec.get("bindBankSha256") else None)
    return spatial_index.encode_spatial(
        spec["cardIds"],
        cells,
        grid=(grid_h, grid_w),
        layer="patch_tokens",
        bits=bits,
        bank_sha256=sha_arg,
    )


def _materialize_case(case: dict[str, Any], by_id: dict[str, dict[str, Any]]) -> dict[str, Any]:
    if "base" in case:
        base = copy.deepcopy(by_id[case["base"]])
        merged = {
            **base,
            **{k: v for k, v in case.items() if k not in ("base", "patch", "catalogPatch", "bankPatch", "spatialPatch", "duplicateBank")},
        }
        if "patch" in case:
            merged["manifest"].update(copy.deepcopy(case["patch"]))
        merged["catalogPatch"] = case.get("catalogPatch", {})
        merged["bankPatch"] = case.get("bankPatch", {})
        merged["spatialPatch"] = case.get("spatialPatch", {})
        merged["duplicateBank"] = case.get("duplicateBank", False)
    else:
        merged = copy.deepcopy(case)
        merged.setdefault("catalogPatch", {})
        merged.setdefault("bankPatch", {})
        merged.setdefault("spatialPatch", {})
        merged.setdefault("duplicateBank", False)

    manifest = merged["manifest"]
    cat_doc = copy.deepcopy(merged["catalog"])
    cat_patch = merged["catalogPatch"]
    if "overrideCardName" in cat_patch:
        cat_doc["cards"][0]["name"] = cat_patch["overrideCardName"]
    cat_bytes = json.dumps(cat_doc, separators=(",", ":")).encode("utf-8")
    cat_sha = hashlib.sha256(cat_bytes).hexdigest()

    bank_patch = merged["bankPatch"]
    bank_bytes = _build_bank_bytes(merged["bankSpec"], bank_patch)
    bank_sha = hashlib.sha256(bank_bytes).hexdigest()

    sp_bytes: bytes | None = None
    sp_sha: str | None = None
    if "spatialSpec" in merged:
        sp_patch = merged["spatialPatch"]
        sp_bytes = _build_spatial_bytes(merged["spatialSpec"], bank_sha, sp_patch)
        sp_sha = hashlib.sha256(sp_bytes).hexdigest()

    # Fill auto sha256/bytes
    cat_ref = manifest["catalog"]
    if cat_ref.get("sha256") == "<AUTO_CATALOG_SHA256>":
        cat_ref["sha256"] = ("f" * 64) if cat_patch.get("tamperSha256") else cat_sha
    if cat_ref.get("bytes") == -1:
        cat_ref["bytes"] = len(cat_bytes)
    if "overrideDeclaredBytes" in cat_patch:
        cat_ref["bytes"] = cat_patch["overrideDeclaredBytes"]
    if "overridePath" in cat_patch:
        cat_ref["path"] = cat_patch["overridePath"]
    if "overrideUrl" in cat_patch:
        cat_ref["url"] = cat_patch["overrideUrl"]

    bank_ref = manifest["banks"][0]
    if bank_ref.get("sha256") == "<AUTO_BANK_SHA256>":
        bank_ref["sha256"] = ("a" * 64) if bank_patch.get("tamperSha256") else bank_sha
    if bank_ref.get("bytes") == -1:
        bank_ref["bytes"] = len(bank_bytes)
    if "declaredBytesDelta" in bank_patch:
        bank_ref["bytes"] = len(bank_bytes) + int(bank_patch["declaredBytesDelta"])
    if "overrideDeclaredBytes" in bank_patch:
        bank_ref["bytes"] = bank_patch["overrideDeclaredBytes"]
    if "overridePath" in bank_patch:
        bank_ref["path"] = bank_patch["overridePath"]
    if "overrideUrl" in bank_patch:
        bank_ref["url"] = bank_patch["overrideUrl"]
    if "switchToUrl" in bank_patch:
        bank_ref.pop("path", None)
        bank_ref["url"] = bank_patch["switchToUrl"]
    if "overrideAcceptTau" in bank_patch:
        bank_ref["acceptTau"] = bank_patch["overrideAcceptTau"]

    if sp_bytes is not None and sp_sha is not None:
        if bank_ref.get("spatialSha256") == "<AUTO_SPATIAL_SHA256>":
            bank_ref["spatialSha256"] = sp_sha
        if bank_ref.get("spatialBytes") == -1:
            bank_ref["spatialBytes"] = len(sp_bytes)

    if merged["duplicateBank"]:
        manifest["banks"].append(copy.deepcopy(manifest["banks"][0]))

    return {
        "id": merged["id"],
        "expect": merged["expect"],
        "expectedMode": merged.get("expectedMode"),
        "expectedErrorCode": merged.get("expectedErrorCode"),
        "options": merged.get("options", {}),
        "manifest": manifest,
        "catalogBytes": cat_bytes,
        "bankBytes": bank_bytes,
        "spatialBytes": sp_bytes,
    }


def _load_cases() -> list[dict[str, Any]]:
    raw = json.loads(CASES_PATH.read_text(encoding="utf-8"))
    cases = raw["cases"]
    by_id = {c["id"]: c for c in cases}
    return [_materialize_case(c, by_id) for c in cases]


ALL_CASES = _load_cases()


@pytest.mark.parametrize("case", ALL_CASES, ids=[c["id"] for c in ALL_CASES])
def test_pack_fixture_parity_suite(case: dict[str, Any]) -> None:
    opts = case["options"]
    val = validate_pack_manifest(
        case["manifest"],
        expected_pack_id=opts.get("expectedPackId"),
        reserved_pack_ids=opts.get("reservedPackIds"),
        model_profile=opts.get("modelProfile"),
    )
    all_issues = list(val.issues)

    if val.ok and val.manifest is not None:
        cat_issues, card_ids = validate_pack_catalog(case["catalogBytes"], val.manifest["catalog"])
        all_issues.extend(cat_issues)
        bank_ref = val.manifest["banks"][0]
        all_issues.extend(validate_pack_bank_bytes(case["bankBytes"], bank_ref, catalog_card_ids=card_ids))
        if case["spatialBytes"] is not None:
            all_issues.extend(validate_pack_spatial_bytes(case["spatialBytes"], bank_ref))

    if case["expect"] == "valid":
        assert all_issues == [], f"{case['id']} unexpectedly failed: {all_issues}"
        assert val.mode == case["expectedMode"]
        # Valid manifests must also pass packaged JSON Schema (both lightweight validator and jsonschema).
        schema = load_pack_schema()
        assert schema_errors(case["manifest"], schema, root_label="pack") == []
        jsonschema = pytest.importorskip("jsonschema")
        jsonschema.Draft202012Validator(schema).validate(case["manifest"])
    else:
        codes = [i.code for i in all_issues]
        assert case["expectedErrorCode"] in codes, (
            f"{case['id']}: expected error code {case['expectedErrorCode']!r}, got {codes} ({all_issues})"
        )


def test_pack_helpers_origins_matchers_and_accept_clamping() -> None:
    valid_remote = next(c for c in ALL_CASES if c["id"] == "valid-starforge-remote-japanese-pack")
    assert pack_origins(valid_remote["manifest"]) == (
        "https://cdn.example.com",
        "https://huggingface.co",
    )
    valid_local = next(c for c in ALL_CASES if c["id"] == "valid-toy-local-pack")
    assert pack_origins(valid_local["manifest"]) == ()

    matchers = valid_remote["manifest"]["streamMatchers"]
    # NFKC full-width + case-insensitive plain substring match (zero RegEx).
    assert match_stream_title(matchers, twitch_category="Ｓｔａｒｆｏｒｇｅ tcg") is True
    assert match_stream_title(matchers, youtube_title="Round 3: STARFORGE FINALS VOD") is True
    assert match_stream_title(matchers, youtube_title="Unrelated Chess Stream") is False

    assert clamp_pack_accept(0.01, -0.5) == (PACK_ACCEPT_TAU_MIN, PACK_ACCEPT_DELTA_MIN)
    assert clamp_pack_accept(1.5, 0.9) == (PACK_ACCEPT_TAU_MAX, PACK_ACCEPT_DELTA_MAX)

    # Also verify mDNS .local host rejection dynamically.
    from cardvision.pack.schema import validate_pack_https_url

    dot_local_issue = validate_pack_https_url("https://printer." + "local/bank.bin", path="banks[0].url")
    assert dot_local_issue is not None and dot_local_issue.code == "UNSAFE_URL"


def test_binary_parsers_reject_allocation_bombs_before_allocating() -> None:
    huge_bank = bank_binary.MAGIC + struct.pack("<I", bank_binary.MAX_BANK_HEADER_BYTES + 1) + b"{}"
    with pytest.raises(ValueError, match="header length"):
        bank_binary.decode(huge_bank)

    huge_spatial = spatial_index.MAGIC + struct.pack("<I", spatial_index.MAX_SPATIAL_HEADER_BYTES + 1) + b"{}"
    with pytest.raises(ValueError, match="header length"):
        spatial_index.decode_spatial(huge_spatial)


def test_gzip_bomb_stopped_mid_stream_against_decoded_cap() -> None:
    compressed = gzip.compress(b"A" * 200_000)

    class _FakeResp:
        def __init__(self, raw: bytes) -> None:
            self._bio = io.BytesIO(raw)
            self.headers = {"Content-Encoding": "gzip"}

        def read(self, n: int) -> bytes:
            return self._bio.read(n)

    with pytest.raises(Exception) as exc_info:
        _read_decoded_capped(_FakeResp(compressed), max_bytes=4096, path="bank", expected_bytes=None)
    assert exc_info.value.issue.code == "BYTE_CAP_EXCEEDED"


def test_remote_pack_verify_redirects_cors_and_downgrade_blocking() -> None:
    remote_case = next(c for c in ALL_CASES if c["id"] == "valid-starforge-remote-japanese-pack")
    manifest_bytes = json.dumps(remote_case["manifest"]).encode("utf-8")
    manifest_url = "https://huggingface.co/example/starforge/resolve/main/tabletopcv-pack.json"

    table: dict[str, tuple[str, bytes]] = {
        manifest_url: ("https://us.aws.cdn.hf.co/blobs/manifest.json", manifest_bytes),
        remote_case["manifest"]["catalog"]["url"]: (
            "https://cdn.example.com/packs/starforge/catalog.json",
            remote_case["catalogBytes"],
        ),
        remote_case["manifest"]["banks"][0]["url"]: (
            "https://us.aws.cdn.hf.co/blobs/bank.bin",
            remote_case["bankBytes"],
        ),
        remote_case["manifest"]["banks"][0]["spatialUrl"]: (
            "https://us.aws.cdn.hf.co/blobs/spatial.bin",
            remote_case["spatialBytes"],
        ),
    }

    def ok_fetcher(url: str, _max_bytes: int, _path: str) -> FetchedResource:
        final_url, body = table[url]
        return FetchedResource(url, final_url, 200, {"Access-Control-Allow-Origin": "*"}, body)

    rep_ok = verify_remote_pack(manifest_url, model_profile="universal-v0.20", fetcher=ok_fetcher)
    assert rep_ok.ok is True, rep_ok.issues
    assert rep_ok.pack_id == "starforge-jp-en"
    assert rep_ok.checked_profiles == ("universal-v0.20",)

    # Missing CORS wildcard must fail with CORS_MISSING.
    def no_cors_fetcher(url: str, _max_bytes: int, _path: str) -> FetchedResource:
        final_url, body = table[url]
        return FetchedResource(url, final_url, 200, {}, body)

    rep_cors = verify_remote_pack(manifest_url, fetcher=no_cors_fetcher)
    assert rep_cors.ok is False
    assert rep_cors.issues[0].code == "CORS_MISSING"

    # Unsafe redirect target (to 127.0.0.1 or http:) must fail with UNSAFE_URL.
    def unsafe_redirect_fetcher(url: str, _max_bytes: int, _path: str) -> FetchedResource:
        _, body = table[url]
        return FetchedResource(url, "https://127.0.0.1/ssrf.bin", 200, {"Access-Control-Allow-Origin": "*"}, body)

    rep_ssrf = verify_remote_pack(manifest_url, fetcher=unsafe_redirect_fetcher)
    assert rep_ssrf.ok is False
    assert rep_ssrf.issues[0].code == "UNSAFE_URL"


def test_cli_pack_build_and_verify_roundtrip_local_and_hosted(tmp_path: Path, capsys) -> None:
    pytest.importorskip("cv2")
    pytest.importorskip("onnx")
    import test_browser_fixtures

    demo_dir = tmp_path / "demo"
    test_browser_fixtures.write_demo(demo_dir)
    capsys.readouterr()

    # 1. Local portable pack build from a release/ folder (never copies .onnx models!).
    local_out = tmp_path / "toy-pack-local"
    code = cli.main(
        [
            "pack",
            "build",
            "--release",
            str(demo_dir),
            "--out",
            str(local_out),
            "--twitch-category",
            "Toy Card Game",
            "--youtube-pattern",
            "Toy Game Showcase",
            "--json",
        ]
    )
    assert code == 0, capsys.readouterr()
    out_data = json.loads(capsys.readouterr().out)
    assert out_data["ok"] is True
    assert not any(p.suffix == ".onnx" for p in local_out.iterdir())
    assert (local_out / "tabletopcv-pack.json").is_file()

    # 2. Local pack verify succeeds.
    assert cli.main(["pack", "verify", str(local_out)]) == 0
    assert "OK:" in capsys.readouterr().out

    # 3. Tampering with catalog bytes fails local verify with BAD_SHA256 / BYTE_MISMATCH.
    cat_file = local_out / "catalog.json"
    cat_file.write_bytes(cat_file.read_bytes() + b" ")
    assert cli.main(["pack", "verify", str(local_out), "--json"]) == 1
    tampered = json.loads(capsys.readouterr().out)
    assert tampered["ok"] is False
    assert any(i["code"] == "BYTE_MISMATCH" for i in tampered["issues"])

    # 4. Hosted remote pack build with --base-url emits remote URLs, fails local-mode verify
    #    (zero network fallback!), and passes --manifest-only verify.
    hosted_out = tmp_path / "toy-pack-hosted"
    built = build_pack(
        demo_dir / "release",
        hosted_out,
        base_url="https://cdn.example.com/packs/toy/",
        homepage="https://example.com/toy",
    )
    assert built.manifest["catalog"]["url"] == "https://cdn.example.com/packs/toy/catalog.json"
    rep_local_refuses = verify_local_pack(hosted_out)
    assert rep_local_refuses.ok is False
    assert any(i.code == "MIXED_URL_PATH" for i in rep_local_refuses.issues)
    rep_manifest_only = verify_local_pack(hosted_out, manifest_only=True)
    assert rep_manifest_only.ok is True
