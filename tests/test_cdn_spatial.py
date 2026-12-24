# SPDX-License-Identifier: Apache-2.0
"""Tests for optional `spatial` (`spatial.json` + `spatial.bin`) support in `cardvision cdn`."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

from cardvision.cdn.config import cdn_config_from_dict
from cardvision.cdn.publish import live_settings_gate
from cardvision.cdn.release import LocalRelease, ReleaseFile, pointer_block
from cardvision.cdn.settings import validate_config


def _base_cdn_dict(*, spatial: bool | None = None) -> dict:
    raw = {
        "schemaVersion": 1,
        "product": "toy",
        "envPrefix": "TOY",
        "forbiddenWords": ["othergame"],
        "dataFiles": {},
        "pages": [],
        "geometric": False,
        "settings": {"obsoleteCardLink": False},
    }
    if spatial is not None:
        raw["spatial"] = spatial
    return raw


def _base_settings_cfg(*, release_spatial: dict | None = None, top_spatial: bool | None = None) -> dict:
    rid = "0123456789abcdef"
    rel: dict = {
        "id": rid,
        "path": f"vision/releases/{rid}/release.json",
        "sha256": "a" * 64,
        "minimumExtensionVersion": "0.9.0",
    }
    if release_spatial is not None:
        rel["spatial"] = release_spatial
    cfg: dict = {
        "schemaVersion": 1,
        "updatedAt": "2026-12-23T00:00:00Z",
        "namesOnly": False,
        "primary": {"id": "cdn", "template": "https://cdn.toy.example/art/{art}"},
        "fallbacks": [],
        "release": rel,
    }
    if top_spatial is not None:
        cfg["spatial"] = top_spatial
    return cfg


def test_cdn_config_defaults_spatial_false_and_validates_release_spatial(tmp_path: Path):
    default_prod = cdn_config_from_dict(_base_cdn_dict(), tmp_path)
    assert default_prod.spatial is False

    rid = "0123456789abcdef"
    valid_sp = {
        "path": f"vision/releases/{rid}/spatial.json",
        "sha256": "b" * 64,
        "indexSha256": "c" * 64,
    }
    # Product without spatial refuses release.spatial
    errs = validate_config(default_prod, _base_settings_cfg(release_spatial=valid_sp), "https://cdn.toy.example")
    assert any("no spatial stage" in e for e in errs)

    # Product with spatial: true accepts valid release.spatial and optional kill switch
    sp_prod = cdn_config_from_dict(_base_cdn_dict(spatial=True), tmp_path)
    assert sp_prod.spatial is True
    assert validate_config(sp_prod, _base_settings_cfg(release_spatial=valid_sp, top_spatial=True), "https://cdn.toy.example") == []

    # Bad spatial.path is refused
    bad_sp = {**valid_sp, "path": "vision/releases/wrong/spatial.json"}
    errs = validate_config(sp_prod, _base_settings_cfg(release_spatial=bad_sp), "https://cdn.toy.example")
    assert any("spatial.path" in e for e in errs)


def test_settings_guard_preserves_live_spatial_kill_switch_and_pointer_block_emits_spatial(tmp_path: Path):
    sp_prod = cdn_config_from_dict(_base_cdn_dict(spatial=True), tmp_path)
    live = _base_settings_cfg(top_spatial=False)
    proposed = _base_settings_cfg(top_spatial=True)
    problem = live_settings_gate(
        sp_prod,
        "https://cdn.toy.example",
        json.dumps(proposed).encode(),
        live_config=(200, live, ""),
    )
    assert problem is not None and "spatial: false" in problem

    rid = "0123456789abcdef"
    doc_bytes = b'{"id":"0123456789abcdef"}'
    sp_bytes = b'{"index":{"path":"spatial.bin"}}'
    idx_bytes = b"CVSPAT\x00\x01"
    lr = LocalRelease(
        id=rid,
        doc={"id": rid},
        doc_bytes=doc_bytes,
        pinned=[],
        legal=[],
        spatial=ReleaseFile(f"vision/releases/{rid}/spatial.json", sp_bytes, hashlib.sha256(sp_bytes).hexdigest(), "application/json"),
        spatial_index=ReleaseFile(f"vision/releases/{rid}/spatial.bin", idx_bytes, hashlib.sha256(idx_bytes).hexdigest(), "application/octet-stream"),
    )
    blk = pointer_block(lr, "0.9.0", None)
    assert blk["spatial"] == {
        "path": f"vision/releases/{rid}/spatial.json",
        "sha256": hashlib.sha256(sp_bytes).hexdigest(),
        "indexSha256": hashlib.sha256(idx_bytes).hexdigest(),
    }
