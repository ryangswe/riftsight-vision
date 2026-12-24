# SPDX-License-Identifier: Apache-2.0
"""Tests for conditional S3/R2 ``If-Match`` / ETag guards on CDN index writes."""

from __future__ import annotations

import json

import pytest

from cardvision.cdn.art import execute, make_plan, read_live_index_with_etag, scan_images
from cardvision.cdn.config import Refused
from cardvision.cdn.derived import plan_derived, read_live_derived_with_etag, write_derived_index
from cardvision.cdn.release import load_local_release, read_release_index_with_etag, write_release_index
from tests.support_cdn import FakeS3, PANEL_CONFIG, product, quiet, write_release


def test_release_index_conditional_write_refuses_concurrent_overwrite(tmp_path):
    p = product(PANEL_CONFIG, tmp_path)
    folder, legal, _, _ = write_release(tmp_path)
    lr = load_local_release(p, folder, legal)

    initial = {"schemaVersion": 1, "releases": {"aaaaaaaaaaaaaaaa": {"publishedAt": "2026-01-01T00:00:00Z"}}}
    s3 = FakeS3({p.releases_index_key: (json.dumps(initial).encode(), {})})

    idx, etag = read_release_index_with_etag(p, s3, "b")
    assert etag is not None

    # Another concurrent publish updates the index before our write lands.
    other = {
        "schemaVersion": 1,
        "releases": {**initial["releases"], "bbbbbbbbbbbbbbbb": {"publishedAt": "2026-01-02T00:00:00Z"}},
    }
    s3.put_object(
        Bucket="b",
        Key=p.releases_index_key,
        Body=json.dumps(other).encode(),
        ContentType="application/json",
        CacheControl="no-cache",
    )

    with pytest.raises(Refused, match="changed concurrently"):
        write_release_index(p, s3, "b", lr, log=quiet, idx=idx, etag=etag, uploaded=True)
    # The concurrent release entry is preserved untouched.
    assert "bbbbbbbbbbbbbbbb" in json.loads(s3.objects[p.releases_index_key]["Body"])["releases"]


def test_release_index_chained_gate_only_then_upload_refreshes_etag(tmp_path):
    p = product(PANEL_CONFIG, tmp_path)
    folder, legal, _, _ = write_release(tmp_path)
    lr = load_local_release(p, folder, legal)
    initial = {"schemaVersion": 1, "releases": {}}
    s3 = FakeS3({p.releases_index_key: (json.dumps(initial).encode(), {})})

    idx, etag = read_release_index_with_etag(p, s3, "b")
    etag2 = write_release_index(p, s3, "b", lr, log=quiet, idx=idx, etag=etag, gate_only=True, refresh_gate={"waived": True})
    assert etag2 and etag2 != etag
    etag3 = write_release_index(p, s3, "b", lr, log=quiet, idx=idx, etag=etag2, uploaded=True, refresh_gate={"waived": True})
    assert etag3 and etag3 != etag2
    written = json.loads(s3.objects[p.releases_index_key]["Body"])["releases"][lr.id]
    assert "publishedAt" in written and written["refreshGate"]["waived"] is True


def test_art_and_derived_index_conditional_writes_fail_closed_on_concurrent_change(tmp_path):
    cfg = json.loads(json.dumps(PANEL_CONFIG))
    cfg["art"] = {
        "prefix": "art/",
        "indexKey": "art/index.json",
        "cacheControl": "public, max-age=86400",
        "maxImageBytes": 1048576,
        "derived": [{"name": "webp1", "format": "webp", "width": 64, "quality": 80}],
    }
    p = product(cfg, tmp_path)
    images = tmp_path / "img"
    images.mkdir()
    # Minimal valid PNG
    from PIL import Image

    Image.new("RGB", (16, 22), (100, 120, 140)).save(images / "c1.png")
    files = scan_images({"c1.png": ["C-001"]}, images, p.max_image_bytes)

    art_idx = {"schemaVersion": 1, "updatedAt": "2026-01-01T00:00:00Z", "files": {}}
    derived_idx = {
        "schemaVersion": 1,
        "updatedAt": "2026-01-01T00:00:00Z",
        "spec": p.derived[0].spec,
        "specHash": p.derived[0].spec_hash,
        "files": {},
    }
    s3 = FakeS3({
        p.index_key: (json.dumps(art_idx).encode(), {}),
        p.derived[0].index_key(p.art_prefix): (json.dumps(derived_idx).encode(), {}),
    })

    live, live_etag = read_live_index_with_etag(p, s3, "b")
    plan = make_plan(files, live, 0, 1, index_etag=live_etag)
    dplans = plan_derived(p, files, lambda spec: read_live_derived_with_etag(p, spec, s3, "b"))
    assert plan.index_etag is not None and dplans[0].index_etag is not None

    # Concurrent update to art/index.json -> execute() fails and does NOT write config.json.
    s3.put_object(
        Bucket="b", Key=p.index_key,
        Body=json.dumps({**art_idx, "files": {"other.png": {"sha256": "0" * 64, "bytes": 1, "contentType": "image/png"}}}).encode(),
        ContentType="application/json", CacheControl="no-cache",
    )
    logs: list[str] = []
    assert execute(p, s3, "b", plan, b'{"schemaVersion":1}', log=logs.append) > 0
    assert any("changed concurrently" in line for line in logs)
    assert "config.json" not in s3.objects

    # Concurrent update to derived index -> write_derived_index raises Refused.
    s3.put_object(
        Bucket="b", Key=dplans[0].index_key,
        Body=json.dumps({**derived_idx, "updatedAt": "2026-01-02T00:00:00Z"}).encode(),
        ContentType="application/json", CacheControl="no-cache",
    )
    with pytest.raises(Refused, match="changed concurrently"):
        write_derived_index(p, dplans[0], {}, s3, "b")
