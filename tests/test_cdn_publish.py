# SPDX-License-Identifier: Apache-2.0
"""``cardvision cdn``: publish-release and publish --config end to end against a fake bucket, a fake
public CDN and a fake Node check: every check before the first write, the upload order, the gates
(the pointer gate and the data-file gate, a dry run included), the config bytes it writes, and a
replay of the incident the data-file gate exists for."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest

from cardvision.cdn.config import CONFIG_KEY, Refused
from cardvision.cdn.publish import data_file_gate, plan_offline, plan_or_publish, pointer_gate, publish_release
from cardvision.cdn.release import RELEASE_CACHE, load_local_release, pointer_block
from cardvision.cdn.settings import load_data_file
from cardvision.cdn.target import Target
from cardvision.cdn.verify import verify_release_live
from cardvision.spatial.index import encode_spatial, normalize_spatial_chw
from support_cdn import (
    BASE, EXAMPLE_SETTINGS, GEO_CONFIG, PANEL_CONFIG, RID, FakeS3, new_models, no_urlopen, node_ok, product, quiet,
    refused, release_args, same_models, write_release,
)

pytestmark = pytest.mark.usefixtures("no_urlopen", "extension_ids")
PREFIX = "vision/releases/"
TGT = Target("a" * 32, "b" * 32, "c" * 64, "example-bucket", BASE)
CFG = EXAMPLE_SETTINGS


@pytest.fixture
def extension_ids(monkeypatch):
    """Both products' extension ids, as a maintainer's environment file sets them."""
    for product_config in (PANEL_CONFIG, GEO_CONFIG):
        monkeypatch.setenv(f"{product_config['envPrefix']}_EXTENSION_IDS", "e" * 32)


@pytest.fixture(autouse=True)
def no_live_settings(monkeypatch):
    """A call that injects no `get` meets a CDN with no live config.json (HTTP 404), which the
    settings gate passes; any other fetch without an injected `get` still fails (no_urlopen)."""
    from cardvision.cdn import publish as publish_mod
    real = publish_mod.product_get

    def fake(p):
        inner = real(p)
        return lambda url, **k: (404, {}, b"") if url.split("?")[0].endswith("/" + CONFIG_KEY) else inner(url, **k)
    monkeypatch.setattr(publish_mod, "product_get", fake)


def no_pointer(url, **k):
    """A live CDN whose config.json has no release pointer and nothing else."""
    return (200, {}, json.dumps(CFG).encode()) if url.split("?")[0].endswith(CONFIG_KEY) else (404, {}, b"")


def details_file(tmp_path: Path, cards: dict) -> Path:
    data = json.dumps({"schemaVersion": 1, "cards": cards}).encode()
    path = tmp_path / f"details-{hashlib.sha256(data).hexdigest()[:8]}.json"
    path.write_bytes(data)
    return path


@pytest.fixture
def setup(tmp_path):
    folder, legal, doc, refs = write_release(tmp_path)
    cfg_file = tmp_path / "config.json"
    cfg_file.write_text(json.dumps(CFG))
    return SimpleNamespace(tmp=tmp_path, folder=folder, legal=legal, doc=doc, refs=refs, cfg_file=cfg_file,
                           args=release_args(folder, legal, cfg_file))


def pr(p, args, s3, refs, **k):
    return publish_release(p, args, TGT, s3=s3, node=k.pop("node", node_ok), log=quiet, get=k.pop("get", no_pointer),
                           runtimes=k.pop("runtimes", same_models(refs)), verify_after=k.pop("verify_after", lambda b, s: 0), **k)


@pytest.mark.parametrize("config", [PANEL_CONFIG, GEO_CONFIG])
def test_every_check_comes_before_any_write(config, setup):
    p = product(config, setup.tmp)
    a, refs = setup.args, setup.refs
    assert refused(lambda: pr(p, a, FakeS3(), refs)), "dry run: a config without the pointer is refused before anything"
    s3 = FakeS3()
    assert pr(p, SimpleNamespace(**{**vars(a), "set_pointer": True}), s3, refs) == 0 and not s3.puts, "dry run writes nothing"
    assert setup.cfg_file.read_text() == json.dumps(CFG), "a dry run leaves the config file as it was"
    assert refused(lambda: pr(p, SimpleNamespace(**{**vars(a), "min_version": None}), FakeS3(), refs))
    assert refused(lambda: pr(p, SimpleNamespace(**{**vars(a), "min_version": "1.0"}), FakeS3(), refs))
    assert refused(lambda: pr(p, a, FakeS3(), refs, node=lambda x: {"ok": False, "reason": "x"})), "the runtime's check refuses"
    assert refused(lambda: pr(p, SimpleNamespace(**{**vars(a), "set_pointer": True}), FakeS3(), refs, runtimes=new_models(refs))), "a new model needs --sessions"
    assert pr(p, SimpleNamespace(**{**vars(a), "set_pointer": True, "sessions": True}), FakeS3(), refs, runtimes=new_models(refs)) == 0
    assert refused(lambda: pr(p, SimpleNamespace(**{**vars(a), "set_pointer": True}), FakeS3(), refs,
                              runtimes={"0.3.0": {"ortWeb": "1.30.0"}})), "another ORT minor"


@pytest.mark.parametrize("doc, said", [
    ({"index": {"path": "spatial.bin"}, "config": {"penalty": 0.05}}, r"not use these settings as written: unknown key\(s\) config"),
    ({"index": {"path": "spatial.bin"}, "fusion": {"baseline": "mean"}}, "baseline must be 'median' or 'none'"),
    ([], "must be a JSON object"),
    # Settings in the right place pass this check and reach the next one.
    ({"index": {"path": "spatial.bin"}, "fusion": {"penalty": 0.05}}, "spatial index file not found"),
])
def test_spatial_settings_that_installs_would_ignore_are_refused(setup, doc, said):
    p = product({**PANEL_CONFIG, "spatial": True}, setup.tmp)
    settings = setup.tmp / "spatial.json"
    settings.write_text(json.dumps(doc))
    s3 = FakeS3()
    args = SimpleNamespace(**{**vars(setup.args), "dry_run": False, "set_pointer": True, "spatial": str(settings)})
    with pytest.raises(Refused, match=said):
        pr(p, args, s3, setup.refs)
    assert not s3.puts, "refused before any write"


def test_spatial_settings_must_match_the_index_file_they_ship_with(setup, monkeypatch):
    """A stale index.sha256 used to publish, and a loader that checks it then refuses the index."""
    monkeypatch.setattr("cardvision.spatial.index.bank_mismatch", lambda index, bank: None)  # the toy bank is not a real one
    p = product({**PANEL_CONFIG, "spatial": True}, setup.tmp)
    cells = normalize_spatial_chw(np.random.default_rng(3).standard_normal((2, 16, 8, 8)).astype(np.float32))
    body = encode_spatial(["C0", "C1"], cells, grid=(8, 8), layer="mid8", bits=2)
    (setup.tmp / "spatial.bin").write_bytes(body)
    sha = hashlib.sha256(body).hexdigest()
    settings = setup.tmp / "spatial.json"
    args = SimpleNamespace(**{**vars(setup.args), "dry_run": False, "set_pointer": True, "spatial": str(settings)})

    for stale, said in (({"sha256": "0" * 64}, "index.sha256 is '0000"), ({"sha256": sha, "bytes": len(body) + 1}, "index.bytes is")):
        settings.write_text(json.dumps({"index": {"path": "spatial.bin", **stale}}))
        s3 = FakeS3()
        with pytest.raises(Refused, match=said):
            pr(p, args, s3, setup.refs)
        assert not s3.puts, "refused before any write"

    for named in ({}, {"sha256": sha}, {"sha256": sha, "bytes": len(body)}):
        settings.write_text(json.dumps({"index": {"path": "spatial.bin", **named}}))
        s3 = FakeS3()
        assert pr(p, args, s3, setup.refs, verify_live=lambda *a, **k: 0) == 0
        assert s3.objects[f"{PREFIX}{RID}/spatial.bin"]["Body"] == body


def test_a_new_model_is_noticed_against_the_live_pointer(setup):
    p = product(PANEL_CONFIG, setup.tmp)
    live_doc = json.dumps({"detector": {"sha256": "9" * 64}, "recognizer": {"sha256": "9" * 64}}).encode()
    live_ptr = {"id": "f" * 16, "path": f"{PREFIX}{'f' * 16}/release.json", "sha256": "0" * 64, "minimumExtensionVersion": "0.3.0"}

    def get(url, **k):
        path = url.split("cdn.example.org/", 1)[1].split("?")[0]
        if path == CONFIG_KEY:
            return 200, {}, json.dumps({**CFG, "release": live_ptr}).encode()
        return (200, {}, live_doc) if path == live_ptr["path"] else (404, {}, b"")
    with pytest.raises(Exception, match="live release ffffffffffffffff"):
        pr(p, SimpleNamespace(**{**vars(setup.args), "set_pointer": True}), FakeS3(), setup.refs, get=get)


def test_the_node_check_is_asked_for_the_folder(setup):
    p = product(PANEL_CONFIG, setup.tmp)
    asked = []
    pr(p, SimpleNamespace(**{**vars(setup.args), "set_pointer": True, "sessions": True}), FakeS3(), setup.refs,
       node=lambda a: (asked.append(a), node_ok(a))[1])
    assert asked == [["--dir", str(setup.folder), "--expect-id", RID, "--sessions"]]


def test_a_folder_that_does_not_verify_live_moves_nothing(setup):
    p = product(PANEL_CONFIG, setup.tmp)
    s3 = FakeS3()
    args = SimpleNamespace(**{**vars(setup.args), "dry_run": False, "set_pointer": True})
    assert pr(p, args, s3, setup.refs, verify_live=lambda *a, **k: 1) == 1, "not live: stop"
    assert CONFIG_KEY not in s3.objects and setup.cfg_file.read_text() == json.dumps(CFG), "nothing written to the config"
    assert f"{PREFIX}{RID}/release.json" in s3.objects, "the folder itself is published"


def test_without_config_the_pointer_does_not_move(setup):
    p = product(PANEL_CONFIG, setup.tmp)
    s3 = FakeS3()
    args = SimpleNamespace(**{**vars(setup.args), "dry_run": False, "config": None})
    assert pr(p, args, s3, setup.refs, verify_live=lambda *a, **k: 0) == 0
    assert CONFIG_KEY not in s3.objects and f"{PREFIX}index.json" in s3.objects


def test_release_then_data_file_then_config_with_the_exact_bytes(setup):
    p = product(PANEL_CONFIG, setup.tmp)
    details = details_file(setup.tmp, {})
    s3 = FakeS3()
    after = []
    args = SimpleNamespace(**{**vars(setup.args), "dry_run": False, "set_pointer": True, "data_files": [str(details)]})
    seen_live = []
    assert pr(p, args, s3, setup.refs, verify_live=lambda *a, **k: (seen_live.append(k), 0)[1],
              verify_after=lambda b, s: (after.append((b, s)), 0)[1]) == 0
    keys = s3.put_keys
    doc_key = f"{PREFIX}{RID}/release.json"
    assert keys[-1] == CONFIG_KEY and keys.index(doc_key) < keys.index(f"data/{details.name}") < keys.index(CONFIG_KEY)
    assert keys[0] == f"{PREFIX}index.json", "the gate state first, so a crash after the folder leaves it"
    assert keys[1:6] == [f"{PREFIX}{RID}/{n}" for n in ("detector.onnx", "recognizer.onnx", "bank.json", "identity-groups.json", "catalog.json")]
    assert keys[6:10] == [f"{PREFIX}{RID}/{n}" for n in ("LICENSE", "NOTICE", "PROVENANCE.md")] + [doc_key]
    assert keys[10] == f"{PREFIX}index.json"
    assert after == [(BASE, 4)], "verify after config.json"
    assert seen_live[0]["candidate"] == RID and seen_live[0]["geometric"] is None
    lr = load_local_release(p, setup.folder, setup.legal)
    want = dict(CFG)
    want["release"] = pointer_block(lr, "0.3.0", None)
    want["details"] = {"path": f"data/{details.name}", "sha256": hashlib.sha256(details.read_bytes()).hexdigest()}
    want_bytes = (json.dumps(want, indent=2) + "\n").encode()
    assert setup.cfg_file.read_bytes() == want_bytes, "the config file: indent 2, key order kept, one newline"
    assert s3.objects[CONFIG_KEY]["Body"] == want_bytes, "the same bytes on the CDN"
    assert list(json.loads(want_bytes)) == [*CFG, "release", "details"]
    assert s3.objects[CONFIG_KEY]["CacheControl"] == "public, max-age=300"


def test_an_existing_pointer_keeps_its_place_in_the_file(setup):
    p = product(PANEL_CONFIG, setup.tmp)
    lr = load_local_release(p, setup.folder, setup.legal)
    cfg = {"schemaVersion": 1, "release": {"id": "f" * 16}, "updatedAt": "x", "namesOnly": False,
           "primary": None, "fallbacks": [], "zeta": "é"}
    setup.cfg_file.write_text(json.dumps(cfg))
    args = SimpleNamespace(**{**vars(setup.args), "dry_run": False, "set_pointer": True, "max_version": "0.9.0"})
    assert pr(p, args, FakeS3(), setup.refs, verify_live=lambda *a, **k: 0) == 0
    want = dict(cfg)
    want["release"] = pointer_block(lr, "0.3.0", "0.9.0")
    assert setup.cfg_file.read_bytes() == (json.dumps(want, indent=2) + "\n").encode()
    assert b"\\u00e9" in setup.cfg_file.read_bytes()


def test_a_pointer_already_in_the_config_needs_no_set_pointer(setup):
    p = product(PANEL_CONFIG, setup.tmp)
    lr = load_local_release(p, setup.folder, setup.legal)
    setup.cfg_file.write_text(json.dumps({**CFG, "release": pointer_block(lr, "0.3.0", None)}))
    assert pr(p, setup.args, FakeS3(), setup.refs) == 0


def test_publish_release_requires_webgpu_flag_writes_pointer(setup):
    import argparse
    from cardvision.cdn.commands import add_arguments

    parser = argparse.ArgumentParser()
    add_arguments(parser)
    parsed = parser.parse_args(["publish-release", "--release", str(setup.folder), "--min-version", "0.3.0", "--requires-webgpu"])
    assert parsed.requires_webgpu is True

    p = product(PANEL_CONFIG, setup.tmp)
    lr = load_local_release(p, setup.folder, setup.legal)
    s3 = FakeS3()
    args = SimpleNamespace(**{**vars(setup.args), "dry_run": False, "set_pointer": True, "requires_webgpu": True})
    assert pr(p, args, s3, setup.refs, verify_live=lambda *a, **k: 0) == 0
    written = json.loads(setup.cfg_file.read_text())
    assert written["release"] == pointer_block(lr, "0.3.0", None, requires_webgpu=True)
    assert written["release"]["requiresWebGpu"] is True


def test_a_data_file_the_config_does_not_name_is_refused_before_uploads(setup):
    p = product(PANEL_CONFIG, setup.tmp)
    details = details_file(setup.tmp, {})
    s3 = FakeS3()
    assert refused(lambda: pr(p, SimpleNamespace(**{**vars(setup.args), "data_files": [str(details)]}), s3, setup.refs))
    assert not s3.puts


def test_geometric_needs_the_stage(setup):
    p = product(PANEL_CONFIG, setup.tmp)
    g = setup.tmp / "geometric.json"
    g.write_text("{}")
    assert refused(lambda: pr(p, SimpleNamespace(**{**vars(setup.args), "geometric": str(g), "geo_manifest_sha256": "c" * 64}),
                              FakeS3(), setup.refs))


# ---------------------------------------------------------------------------- the geometric release

@pytest.fixture
def geo_setup(setup):
    p = product(GEO_CONFIG, setup.tmp)
    bank_bytes = json.dumps({"entries": [{"cardId": "EX-001"}, {"cardId": "EX-002"}]}).encode()
    (setup.folder / "bank.json").write_bytes(bank_bytes)
    d2 = {**setup.doc, "bank": {"path": "bank.json", "sha256": hashlib.sha256(bank_bytes).hexdigest(), "bytes": len(bank_bytes)}}
    (setup.folder / "release.json").write_text(json.dumps(d2))
    mkey = "vision/geo/cd676903704f456d/manifest.json"
    manifest = {"kind": "geometric-index-packed", "bank": {"sha256": d2["bank"]["sha256"]}, "cards": [{"cardId": "EX-001"}, {"cardId": "EX-002"}]}
    mbytes = json.dumps(manifest).encode()
    gfile = setup.tmp / "geometric.json"
    gfile.write_text(json.dumps({"seed": 0, "index": {"path": f"{BASE}/{mkey}", "sha256": "e" * 64}}))
    gargs = SimpleNamespace(**{**vars(setup.args), "geometric": str(gfile), "geo_manifest_sha256": hashlib.sha256(mbytes).hexdigest(),
                               "set_pointer": True})
    with_index = lambda m=mbytes: FakeS3({mkey: (m, {"sha256": hashlib.sha256(m).hexdigest()})})
    return SimpleNamespace(p=p, gargs=gargs, with_index=with_index, manifest=manifest, mkey=mkey, mbytes=mbytes, gfile=gfile)


def test_the_geometric_index_must_be_there_pinned_and_bound(setup, geo_setup):
    p, gargs, refs = geo_setup.p, geo_setup.gargs, setup.refs
    ok = lambda *a, **k: 0
    assert refused(lambda: pr(p, gargs, FakeS3(), refs, verify_live=ok)), "the index is not on the CDN yet"
    assert refused(lambda: pr(p, SimpleNamespace(**{**vars(gargs), "geo_manifest_sha256": "f" * 64}), geo_setup.with_index(), refs, verify_live=ok)), "another manifest"
    assert refused(lambda: pr(p, SimpleNamespace(**{**vars(gargs), "geo_manifest_sha256": None}), geo_setup.with_index(), refs, verify_live=ok)), "no manifest pin"
    unbound = json.dumps({**geo_setup.manifest, "bank": {"sha256": "0" * 64}}).encode()
    assert refused(lambda: pr(p, SimpleNamespace(**{**vars(gargs), "geo_manifest_sha256": hashlib.sha256(unbound).hexdigest()}),
                              geo_setup.with_index(unbound), refs, verify_live=ok)), "bound to another bank"
    short = json.dumps({**geo_setup.manifest, "cards": [{"cardId": "EX-001"}]}).encode()
    assert refused(lambda: pr(p, SimpleNamespace(**{**vars(gargs), "geo_manifest_sha256": hashlib.sha256(short).hexdigest()}),
                              geo_setup.with_index(short), refs, verify_live=ok)), "a bank card without a row"
    mixed = geo_setup.with_index()
    mixed.objects["vision/geo/cd676903704f456d/manifest-0123456789abcdef.json"] = {"Body": b"{}", "Metadata": {}}
    assert refused(lambda: pr(p, gargs, mixed, refs, verify_live=ok)) and not mixed.puts, "a flat index whose folder also holds a series"
    big = setup.tmp / "big.json"
    big.write_text(json.dumps({"index": {"path": f"{BASE}/{geo_setup.mkey}"}, "pad": "x" * 262144}))
    assert refused(lambda: pr(p, SimpleNamespace(**{**vars(gargs), "geometric": str(big)}), geo_setup.with_index(), refs, verify_live=ok))


def test_geometric_then_release_then_config(setup, geo_setup):
    p, refs = geo_setup.p, setup.refs
    s3 = geo_setup.with_index()
    seen_geo = []
    args = SimpleNamespace(**{**vars(geo_setup.gargs), "dry_run": False})
    assert pr(p, args, s3, refs, verify_live=lambda *a, **k: (seen_geo.append(k.get("geometric")), 0)[1]) == 0
    keys = s3.put_keys
    gkey = f"{PREFIX}{RID}/geometric.json"
    assert keys.index(gkey) < keys.index(f"{PREFIX}{RID}/release.json") < keys.index(CONFIG_KEY), "geometric.json, then release.json, then config"
    assert s3.objects[gkey]["CacheControl"] == RELEASE_CACHE
    written = json.loads(setup.cfg_file.read_text())
    assert written["release"]["geometric"] == {"path": gkey, "sha256": hashlib.sha256(geo_setup.gfile.read_bytes()).hexdigest(),
                                               "manifestSha256": hashlib.sha256(geo_setup.mbytes).hexdigest()}
    assert list(written["release"]) == ["id", "path", "sha256", "minimumExtensionVersion", "geometric"]
    assert seen_geo == [written["release"]["geometric"]], "verified live with its geometric pointer"


def test_no_geometric_no_geometric_block(setup):
    p = product(GEO_CONFIG, setup.tmp)
    args = SimpleNamespace(**{**vars(setup.args), "dry_run": False, "set_pointer": True})
    assert pr(p, args, FakeS3(), setup.refs, verify_live=lambda *a, **k: 0) == 0
    assert "geometric" not in json.loads(setup.cfg_file.read_text())["release"]


def test_verify_release_live_follows_the_geometric_pointer(setup, capsys):
    p = product(GEO_CONFIG, setup.tmp)
    gbank = json.dumps({"entries": [{"cardId": "EX-001"}]}).encode()
    gman = json.dumps({"kind": "geometric-index-packed", "bank": {"sha256": hashlib.sha256(gbank).hexdigest()}, "cards": [{"cardId": "EX-001"}]}).encode()
    gset = json.dumps({"index": {"path": f"{BASE}/vision/geo/cd676903704f456d/manifest.json"}}).encode()
    gdoc = {**setup.doc, "bank": {"path": "bank.json", "sha256": hashlib.sha256(gbank).hexdigest(), "bytes": len(gbank)}}
    gdoc_bytes = json.dumps(gdoc).encode()
    gptr = {"path": f"{PREFIX}{RID}/geometric.json", "sha256": hashlib.sha256(gset).hexdigest(), "manifestSha256": hashlib.sha256(gman).hexdigest()}
    others = {f"{PREFIX}{RID}/{n}": (setup.folder / n).read_bytes() for n in ("detector.onnx", "recognizer.onnx", "identity-groups.json", "catalog.json")}
    others |= {f"{PREFIX}{RID}/{n}": (setup.legal / n).read_bytes() for n in ("LICENSE", "NOTICE", "PROVENANCE.md")}

    def geo_get(url, origin=None, method="GET", headers=None, man=gman):
        path = url.split("cdn.example.org/", 1)[1].split("?")[0]
        body = {f"{PREFIX}{RID}/release.json": gdoc_bytes, f"{PREFIX}{RID}/bank.json": gbank,
                f"{PREFIX}{RID}/geometric.json": gset, "vision/geo/cd676903704f456d/manifest.json": man, **others}.get(path)
        if body is None:
            return 404, {}, b""
        ctype = "application/octet-stream" if path.endswith(".onnx") else (
            "text/plain; charset=utf-8" if path.endswith(("LICENSE", "NOTICE")) else
            "text/markdown; charset=utf-8" if path.endswith(".md") else "application/json")
        h = {"content-type": ctype, "cache-control": RELEASE_CACHE, **({"access-control-allow-origin": origin} if origin else {})}
        return 200, h, body
    vl = lambda **k: verify_release_live(p, BASE, candidate=RID, expect_sha=hashlib.sha256(gdoc_bytes).hexdigest(), node=node_ok,
                                         extension_ids=["e" * 32], **k)
    assert vl(get=geo_get, geometric=gptr) == 0, "geometric pointer verifies"
    assert vl(get=geo_get, geometric={**gptr, "manifestSha256": "0" * 64}) > 0, "another manifest"
    wrong_bank = json.dumps({"kind": "geometric-index-packed", "bank": {"sha256": "0" * 64}, "cards": [{"cardId": "EX-001"}]}).encode()
    assert vl(get=lambda *a, **k: geo_get(*a, **k, man=wrong_bank), geometric={**gptr, "manifestSha256": hashlib.sha256(wrong_bank).hexdigest()}) > 0, "unbound index"
    assert vl(get=geo_get, geometric={**gptr, "sha256": "0" * 64}) > 0, "geometric.json changed"
    short_man = json.dumps({"kind": "geometric-index-packed", "bank": {"sha256": hashlib.sha256(gbank).hexdigest()}, "cards": []}).encode()
    assert vl(get=lambda *a, **k: geo_get(*a, **k, man=short_man), geometric={**gptr, "manifestSha256": hashlib.sha256(short_man).hexdigest()}) > 0, "a bank card without a row"
    capsys.readouterr()
    vl(get=geo_get)
    assert "geometric stage off" in capsys.readouterr().out


def binary_bank() -> bytes:
    """A two-card bank in binary form (bank.bin), as ``cardvision convert-release`` writes it."""
    import numpy as np

    from cardvision.core import bank as B
    from cardvision.core.bank_binary import encode

    doc = {"kind": "embedding-bank", "version": 1, "dim": 4, "preprocessing": {"size": 4}, "entryCount": 2,
           "dtype": "fp16", **B.encode_bank(["EX-001", "EX-002"], np.eye(2, 4, dtype=np.float32))}
    return encode(doc)


@pytest.fixture
def bin_setup(setup, geo_setup):
    """The geometric release of ``geo_setup`` with its bank as bank.bin, and an index bound to it."""
    body = binary_bank()
    (setup.folder / "bank.json").unlink()
    (setup.folder / "bank.bin").write_bytes(body)
    bank = {"path": "bank.bin", "sha256": hashlib.sha256(body).hexdigest(), "bytes": len(body)}
    doc = {**setup.doc, "bank": bank}
    (setup.folder / "release.json").write_text(json.dumps(doc))
    manifest = {**geo_setup.manifest, "bank": {"sha256": bank["sha256"]}}
    mbytes = json.dumps(manifest).encode()
    gargs = SimpleNamespace(**{**vars(geo_setup.gargs), "geo_manifest_sha256": hashlib.sha256(mbytes).hexdigest()})
    with_index = lambda m=mbytes: FakeS3({geo_setup.mkey: (m, {"sha256": hashlib.sha256(m).hexdigest()})})
    return SimpleNamespace(body=body, doc=doc, manifest=manifest, gargs=gargs, with_index=with_index)


def test_a_release_with_a_binary_bank_publishes_as_bytes_with_its_geometric_cover_checked(setup, geo_setup, bin_setup):
    p, refs = geo_setup.p, setup.refs
    ok = lambda *a, **k: 0
    dry = bin_setup.with_index()
    assert pr(p, bin_setup.gargs, dry, refs, verify_live=ok) == 0 and not dry.puts, "the dry run passes and writes nothing"
    short = json.dumps({**bin_setup.manifest, "cards": [{"cardId": "EX-001"}]}).encode()
    for dry_run in (True, False):
        args = SimpleNamespace(**{**vars(bin_setup.gargs), "dry_run": dry_run,
                                  "geo_manifest_sha256": hashlib.sha256(short).hexdigest()})
        s3 = bin_setup.with_index(short)
        assert refused(lambda: pr(p, args, s3, refs, verify_live=ok)) and not s3.puts, ("a bank card without a row", dry_run)
    wet = bin_setup.with_index()
    assert pr(p, SimpleNamespace(**{**vars(bin_setup.gargs), "dry_run": False}), wet, refs, verify_live=ok) == 0
    stored = wet.objects[f"{PREFIX}{RID}/bank.bin"]
    assert stored["Body"] == bin_setup.body and stored["ContentType"] == "application/octet-stream"
    assert stored["CacheControl"] == RELEASE_CACHE
    assert wet.objects[f"{PREFIX}{RID}/catalog.json"]["ContentType"] == "application/json"
    again = FakeS3({k: (v["Body"], v["Metadata"], v["ContentType"], v["CacheControl"]) for k, v in wet.objects.items()})
    assert pr(p, SimpleNamespace(**{**vars(bin_setup.gargs), "dry_run": False}), again, refs, verify_live=ok) == 0
    assert f"{PREFIX}{RID}/bank.bin" not in again.put_keys, "already there with the binary type: not uploaded again"


def test_verify_release_live_wants_a_binary_bank_served_as_bytes(setup, geo_setup, bin_setup, capsys):
    p = geo_setup.p
    doc_bytes = json.dumps(bin_setup.doc).encode()
    gset = geo_setup.gfile.read_bytes()
    mbytes = json.dumps(bin_setup.manifest).encode()
    gptr = {"path": f"{PREFIX}{RID}/geometric.json", "sha256": hashlib.sha256(gset).hexdigest(),
            "manifestSha256": hashlib.sha256(mbytes).hexdigest()}
    files = {f"{PREFIX}{RID}/{n}": (setup.folder / n).read_bytes()
             for n in ("release.json", "detector.onnx", "recognizer.onnx", "bank.bin", "identity-groups.json", "catalog.json")}
    files |= {f"{PREFIX}{RID}/{n}": (setup.legal / n).read_bytes() for n in ("LICENSE", "NOTICE", "PROVENANCE.md")}
    files |= {f"{PREFIX}{RID}/release.json": doc_bytes, f"{PREFIX}{RID}/geometric.json": gset, geo_setup.mkey: mbytes}

    def served(bank_type):
        def get(url, origin=None, method="GET", headers=None):
            path = url.split("cdn.example.org/", 1)[1].split("?")[0]
            body = files.get(path)
            if body is None:
                return 404, {}, b""
            ctype = ("application/octet-stream" if path.endswith(".onnx") else bank_type if path.endswith(".bin") else
                     "text/plain; charset=utf-8" if path.endswith(("LICENSE", "NOTICE")) else
                     "text/markdown; charset=utf-8" if path.endswith(".md") else "application/json")
            return 200, {"content-type": ctype, "cache-control": RELEASE_CACHE,
                         **({"access-control-allow-origin": origin} if origin else {})}, body
        return get

    vl = lambda get: verify_release_live(p, BASE, candidate=RID, expect_sha=hashlib.sha256(doc_bytes).hexdigest(), node=node_ok,
                                         extension_ids=["e" * 32], get=get, geometric=gptr)
    assert vl(served("application/octet-stream")) == 0, "bank.bin as bytes, with the geometric cover read from it"
    assert "bound to the release's bank, 2 cards" in capsys.readouterr().out
    assert vl(served("application/json")) > 0, "bank.bin served as JSON"
    assert "bank.bin: content-type 'application/json', want 'application/octet-stream'" in capsys.readouterr().out


# ---------------------------------------------------------------------------- the publish --config gates

@pytest.fixture
def gate(setup):
    p = product(PANEL_CONFIG, setup.tmp)
    lr = load_local_release(p, setup.folder, setup.legal)
    ptr = pointer_block(lr, "0.3.0", None)
    doc_bytes = (setup.folder / "release.json").read_bytes()

    def cdn(url, pointer=True, **k):
        path = url.split("cdn.example.org/", 1)[1].split("?")[0]
        if path == CONFIG_KEY:
            return 200, {}, json.dumps({**CFG, **({"release": ptr} if pointer else {})}).encode()
        return (200, {}, doc_bytes) if path == ptr["path"] else (404, {}, b"")
    return SimpleNamespace(p=p, ptr=ptr, cdn=cdn, off=lambda url, **k: cdn(url, pointer=False, **k), refs=setup.refs)


def test_the_pointer_gate(gate):
    p, ptr, rt = gate.p, gate.ptr, same_models(gate.refs)
    assert pointer_gate(p, BASE, ptr, get=gate.cdn, runtimes=rt, verify_live=lambda *a, **k: 1) is None, "the live pointer again: not re-checked"
    seen = []
    pointer_gate(p, BASE, ptr, get=lambda url, **k: (seen.append(url), gate.off(url, **k))[1], runtimes=rt, verify_live=lambda *a, **k: 0)
    assert seen and all("?cb=" in u for u in seen), "the gate never asks for a bare public URL"
    assert pointer_gate(p, BASE, ptr, get=gate.off, runtimes=rt, verify_live=lambda *a, **k: 0) is None
    assert pointer_gate(p, BASE, ptr, get=gate.off, runtimes=rt, verify_live=lambda *a, **k: 1), "a new pointer that does not verify"
    assert pointer_gate(p, BASE, ptr, get=gate.off, runtimes={"0.3.0": {"ortWeb": "1.30.0"}}, verify_live=lambda *a, **k: 0), "another ORT minor"
    other = {**ptr, "id": "f" * 16, "path": f"{PREFIX}{'f' * 16}/release.json"}
    assert pointer_gate(p, BASE, other, get=gate.off, runtimes=rt, verify_live=lambda *a, **k: 0), "no document"


def test_the_pointer_gate_verifies_the_geometric_part_too(setup, gate):
    p = product(GEO_CONFIG, setup.tmp)
    gptr = {"path": f"{PREFIX}{RID}/geometric.json", "sha256": "b" * 64, "manifestSha256": "c" * 64}
    seen = []
    pointer_gate(p, BASE, {**gate.ptr, "geometric": gptr}, get=gate.off, runtimes=same_models(gate.refs),
                 verify_live=lambda *a, **k: (seen.append(k.get("geometric")), 0)[1])
    assert seen == [gptr]


@pytest.fixture
def data_cdn(setup):
    p = product(PANEL_CONFIG, setup.tmp)
    live_d = json.dumps({"schemaVersion": 1, "cards": {"1": ["A", None, None]}}).encode()
    live_entry = {"path": f"data/details-{hashlib.sha256(live_d).hexdigest()[:8]}.json", "sha256": hashlib.sha256(live_d).hexdigest()}
    stale_entry = {"path": "data/details-2442d28d.json", "sha256": "2442d28d" + "0" * 56}
    live_cfg = json.dumps(CFG | {"details": live_entry}).encode()

    def cdn(url, **k):
        path = url.split("?")[0].removeprefix(BASE + "/")
        if path == CONFIG_KEY:
            return 200, {}, live_cfg
        return (200, {}, live_d) if path == live_entry["path"] else (404, {}, b"")
    return SimpleNamespace(p=p, cdn=cdn, live_entry=live_entry, stale_entry=stale_entry)


def test_the_data_file_gate(setup, data_cdn):
    p = data_cdn.p
    gate = lambda entry, files=(), get=data_cdn.cdn: data_file_gate(
        p, BASE, json.dumps(CFG | ({"details": entry} if entry else {})).encode(), files, get=get)
    assert gate(None) is None, "no data file named"
    assert data_file_gate(p, BASE, None, ()) is None, "no config"
    assert gate(data_cdn.live_entry) is None, "the live file, same bytes"
    msg = gate(data_cdn.stale_entry)
    assert msg and "HTTP 404" in msg and data_cdn.live_entry["path"] in msg, "a file never published: refused, naming the live entry"
    assert gate({**data_cdn.live_entry, "sha256": "0" * 64}), "the live path with other bytes"
    assert gate(data_cdn.stale_entry, get=lambda url, **k: (0, {"x-error": "offline"}, b"")), "cannot confirm: refused"
    mine = load_data_file(p, details_file(setup.tmp, {}))
    asked = []
    assert gate(mine.entry, [mine], get=lambda url, **k: asked.append(url)) is None and not asked, \
        "the file this run publishes first: no fetch"


def test_the_incident_replayed(setup, data_cdn):
    """publish-release --set-pointer, no data file, from a config that names a data file that was
    never published: the dry run refuses it, nothing is written, the config is untouched; with the
    live entry copied in, it goes ahead."""
    p = data_cdn.p
    stale_file = setup.tmp / "stale-config.json"
    stale_file.write_text(json.dumps(CFG | {"details": data_cdn.stale_entry}))
    replay = SimpleNamespace(**{**vars(setup.args), "config": str(stale_file), "data_files": None, "set_pointer": True, "dry_run": True})
    s3 = FakeS3()
    with pytest.raises(Exception, match="not on the CDN"):
        publish_release(p, replay, TGT, s3=s3, node=node_ok, log=quiet, get=data_cdn.cdn, runtimes=same_models(setup.refs))
    assert not s3.puts and json.loads(stale_file.read_text())["details"] == data_cdn.stale_entry, "nothing written, config untouched"
    fixed = SimpleNamespace(**{**vars(replay), "config": str(setup.tmp / "fixed-config.json")})
    Path(fixed.config).write_text(json.dumps(CFG | {"details": data_cdn.live_entry}))
    assert publish_release(p, fixed, TGT, s3=FakeS3(), node=node_ok, log=quiet, get=data_cdn.cdn, runtimes=same_models(setup.refs)) == 0, \
        "with the live entry it goes ahead"


# ---------------------------------------------------------------------------- publish (art, data files, config)

def publish_args(**k):
    base = dict(command="publish", catalog=None, images=None, config=None, data_files=None, page=None, dry_run=False, offline=False)
    return SimpleNamespace(**{**base, **k})


def test_publish_config_runs_both_gates_even_in_a_dry_run(setup, data_cdn, capsys):
    p = data_cdn.p
    lr = load_local_release(p, setup.folder, setup.legal)
    cfg_file = setup.tmp / "publish-config.json"
    cfg_file.write_text(json.dumps(CFG | {"details": data_cdn.stale_entry}))
    s3 = FakeS3()
    with pytest.raises(Exception, match="not on the CDN"):
        plan_or_publish(p, publish_args(config=str(cfg_file), dry_run=True), TGT, s3=s3, get=data_cdn.cdn)
    assert not s3.puts
    cfg_file.write_text(json.dumps(CFG | {"details": data_cdn.live_entry, "release": pointer_block(lr, "0.3.0", None)}))
    checked = []
    with pytest.raises(Exception, match="does not verify"):
        plan_or_publish(p, publish_args(config=str(cfg_file), dry_run=True), TGT, s3=s3, get=data_cdn.cdn,
                        pointer_check=lambda base, rel: (checked.append(rel), "release x: does not verify")[1])
    assert checked and not s3.puts
    with pytest.raises(Exception, match=f"names release {RID}, but the live file names none"):
        plan_or_publish(p, publish_args(config=str(cfg_file), dry_run=True), TGT, s3=s3, get=data_cdn.cdn,
                        pointer_check=lambda base, rel: None)
    assert plan_or_publish(p, publish_args(config=str(cfg_file), dry_run=True, allow_settings_change="the first pointer (test)"), TGT, s3=s3, get=data_cdn.cdn,
                           pointer_check=lambda base, rel: None, log=quiet) == 0 and not s3.puts
    assert plan_or_publish(p, publish_args(config=str(cfg_file), allow_settings_change="the first pointer (test)"), TGT, s3=s3, get=data_cdn.cdn,
                           pointer_check=lambda base, rel: None, log=quiet) == 0
    assert s3.put_keys == [CONFIG_KEY] and s3.objects[CONFIG_KEY]["Body"] == cfg_file.read_bytes(), "the file's own bytes"


def test_a_dry_run_needs_the_extension_ids_the_live_check_will_need(setup, gate, monkeypatch):
    """publish-release and publish --config with a new pointer check a folder live, which needs
    _EXTENSION_IDS: without it, the dry run is refused as the run itself would be, before anything."""
    monkeypatch.delenv("EXAMPLECDN_EXTENSION_IDS", raising=False)
    p, rt = gate.p, same_models(gate.refs)
    for dry_run in (True, False):
        s3 = FakeS3()
        args = SimpleNamespace(**{**vars(setup.args), "dry_run": dry_run})
        with pytest.raises(Exception, match="EXAMPLECDN_EXTENSION_IDS is not set"):
            publish_release(p, args, TGT, s3=s3, node=node_ok, log=quiet, get=no_pointer, runtimes=rt)
        assert not s3.puts
    assert "EXAMPLECDN_EXTENSION_IDS is not set" in pointer_gate(p, BASE, gate.ptr, get=gate.off, runtimes=rt)
    assert pointer_gate(p, BASE, gate.ptr, get=gate.cdn, runtimes=rt) is None, "the live pointer again: no live check, no ids"
    cfg_file = setup.tmp / "pointer-config.json"
    cfg_file.write_text(json.dumps(CFG | {"release": gate.ptr}))
    s3 = FakeS3()
    with pytest.raises(Exception, match="EXAMPLECDN_EXTENSION_IDS is not set"):
        plan_or_publish(p, publish_args(config=str(cfg_file), dry_run=True), TGT, s3=s3, get=gate.off)
    assert not s3.puts
    monkeypatch.setenv("EXAMPLECDN_EXTENSION_IDS", "e" * 32)
    args = SimpleNamespace(**{**vars(setup.args), "set_pointer": True})
    assert publish_release(p, args, TGT, s3=FakeS3(), node=node_ok, log=quiet, get=no_pointer, runtimes=rt) == 0


def test_plan_runs_no_gate_and_writes_nothing(setup, data_cdn):
    cfg_file = setup.tmp / "plan-config.json"
    cfg_file.write_text(json.dumps(CFG | {"details": data_cdn.stale_entry}))
    s3 = FakeS3()
    assert plan_or_publish(data_cdn.p, publish_args(command="plan", config=str(cfg_file)), TGT, s3=s3,
                           get=lambda *a, **k: pytest.fail("plan fetched")) == 0
    assert not s3.puts


def test_publish_data_file_page_and_config(setup):
    p = product(PANEL_CONFIG, setup.tmp)
    details = details_file(setup.tmp, {"1": []})
    d = load_data_file(p, details)
    cfg_file = setup.tmp / "c.json"
    cfg_file.write_text(json.dumps(CFG | {"details": d.entry}))
    page = setup.tmp / "privacy.html"
    page.write_bytes(b"<!doctype html><p>policy</p>")
    s3 = FakeS3()
    only_settings = lambda url, **k: ((404, {}, b"") if url.split("?")[0].endswith(CONFIG_KEY)
                                      else pytest.fail("the gate fetched for the file this run publishes"))
    assert plan_or_publish(p, publish_args(config=str(cfg_file), data_files=[str(details)], page=str(page)), TGT, s3=s3,
                           get=only_settings, log=quiet) == 0
    assert s3.put_keys == [d.key, "privacy.html", CONFIG_KEY]
    other = setup.tmp / "c2.json"
    other.write_text(json.dumps(CFG))
    assert refused(lambda: plan_or_publish(p, publish_args(config=str(other), data_files=[str(details)]), TGT, s3=FakeS3()))
    assert refused(lambda: plan_or_publish(p, publish_args(), TGT, s3=FakeS3())), "nothing to do"
    assert refused(lambda: plan_or_publish(p, publish_args(catalog="c.json"), TGT, s3=FakeS3())), "--catalog needs --images"


def test_publish_art_with_the_index(setup):
    p = product(GEO_CONFIG, setup.tmp)
    images = setup.tmp / "images"
    images.mkdir()
    (images / "EX-001.jpg").write_bytes(b"\xff\xd8\xff\xe0" + b"x" * 10)
    catalog = setup.tmp / "catalog.json"
    catalog.write_text(json.dumps([{"id": "EX-001", "art": "EX-001.jpg"}, {"id": "EX-002", "art": None}]))
    s3 = FakeS3()
    args = publish_args(catalog=str(catalog), images=str(images), dry_run=True)
    assert plan_or_publish(p, args, TGT, s3=s3) == 0 and not s3.puts
    args.dry_run = False
    assert plan_or_publish(p, args, TGT, s3=s3, log=quiet) == 0
    assert s3.put_keys == ["art/EX-001.jpg", "art/index.json"]


# ------------------------------------------------------------ publish --config checks the release index
INDEX = f"{PREFIX}index.json"
NOT_LIVE = "ffffffffffffffff"


class UnreadableIndex(FakeS3):
    """A bucket whose release index cannot be read; `reads` counts the attempts."""
    reads = 0

    def get_object(self, *, Bucket, Key):
        if Key == INDEX:
            self.reads += 1
            raise RuntimeError("index read")
        return super().get_object(Bucket=Bucket, Key=Key)


@pytest.fixture
def move(setup):
    """A pointer move to RID by publish --config over the bucket `s3` holds; returns the call."""
    p = product(PANEL_CONFIG, setup.tmp)
    lr = load_local_release(p, setup.folder, setup.legal)
    block = pointer_block(lr, "0.3.0", None)
    cfg_file = setup.tmp / "previous.json"
    cfg_file.write_text(json.dumps(CFG | {"release": block}))

    def call(s3, dry_run=False, get=no_pointer, log=quiet):
        return plan_or_publish(p, publish_args(config=str(cfg_file), dry_run=dry_run, allow_settings_change="a rollback (test)"),
                               TGT, s3=s3, get=get,
                               pointer_check=lambda base, rel: None, log=log)
    return SimpleNamespace(p=p, block=block, call=call, cfg_file=cfg_file)


def upload_folder(setup, s3, **k):
    """publish-release without --config, as the older workflow did it."""
    args = release_args(setup.folder, setup.legal, None, dry_run=False, **k)
    assert pr(product(PANEL_CONFIG, setup.tmp), args, s3, setup.refs, verify_live=lambda *a, **k: 0) == 0


def index_of(s3) -> dict:
    return json.loads(s3.objects[INDEX]["Body"])["releases"]


def test_a_rollback_to_a_release_with_a_record_or_from_before_the_gate_needs_no_verdicts(setup, move):
    for entry, said in (({"publishedAt": "t", "bytes": {}, "refreshGate": {"at": "2026-11-01T00:00:00Z", "waived": True}},
                         f"refresh gate: release {RID} cleared 2026-11-01T00:00:00Z"),
                        ({"publishedAt": "t", "bytes": {}}, "recorded before the gate"),
                        (None, "recorded before the gate")):
        idx = {"schemaVersion": 1, "releases": {RID: entry} if entry else {}}
        s3 = FakeS3(objects={INDEX: (json.dumps(idx).encode(), {})})
        lines: list[str] = []
        assert move.call(s3, log=lines.append) == 0
        assert s3.put_keys == [CONFIG_KEY], "only config.json is written"
        assert any(said in line for line in lines)
    s3 = FakeS3()
    assert move.call(s3) == 0 and s3.put_keys == [CONFIG_KEY], "no index at all: before the gate"


@pytest.mark.parametrize("dry_run", [True, False])
def test_a_folder_uploaded_without_verdicts_cannot_be_pointed_at(setup, move, dry_run):
    s3 = FakeS3()
    upload_folder(setup, s3)
    assert index_of(s3)[RID]["refreshGate"] is None
    before, puts = dict(s3.objects), len(s3.puts)
    with pytest.raises(Refused, match="was uploaded without the refresh verdicts.*publish-release --config.*"
                                      "--verdict-r/--verdict-n.*--no-refresh-gate") as e:
        move.call(s3, dry_run=dry_run)
    assert "nothing written" in str(e.value) and len(s3.puts) == puts and s3.objects == before


def test_the_command_exits_3_for_such_a_move(setup, move, monkeypatch, capsys):
    import argparse

    from cardvision.cdn import commands, config as cdn_config, publish as publish_mod, target as target_mod
    s3 = FakeS3()
    upload_folder(setup, s3)
    monkeypatch.setattr(cdn_config, "load_cdn_config", lambda path: move.p)
    monkeypatch.setattr(target_mod, "target_from_env", lambda product, **k: TGT)
    monkeypatch.setattr(publish_mod, "r2_client", lambda t: s3)
    monkeypatch.setattr(publish_mod, "product_get", lambda product: no_pointer)
    monkeypatch.setattr(publish_mod, "pointer_gate", lambda *a, **k: None)
    parser = argparse.ArgumentParser()
    commands.add_arguments(parser)
    args = parser.parse_args(["publish", "--config", str(move.cfg_file)])
    puts = len(s3.puts)
    assert commands.run(args) == 3 and len(s3.puts) == puts
    assert "was uploaded without the refresh verdicts" in capsys.readouterr().err


def test_a_folder_uploaded_with_verdicts_can_be_pointed_at_and_the_log_names_them(setup, move, tmp_path):
    r, n = tmp_path / "VERDICT-R.json", tmp_path / "VERDICT-N.json"
    for path, gate in ((r, "R"), (n, "N")):
        path.write_text(json.dumps({"gate": gate, "rule": "1" * 64, "verdict": "PASS", "rehearsal": False,
                                   "candidate": {"releases": [RID]}}))
    s3 = FakeS3()
    upload_folder(setup, s3, verdict_r=str(r), verdict_n=str(n))
    rec = index_of(s3)[RID]["refreshGate"]
    assert rec["r"] == hashlib.sha256(r.read_bytes()).hexdigest() and rec["n"] == hashlib.sha256(n.read_bytes()).hexdigest()
    lines: list[str] = []
    puts = len(s3.puts)
    assert move.call(s3, log=lines.append) == 0
    assert [k for k, *_ in s3.puts[puts:]] == [CONFIG_KEY]
    cleared = [line for line in lines if line.startswith(f"refresh gate: release {RID} cleared {rec['at']}")]
    assert len(cleared) == 1, "the move says which verdicts cleared it"
    assert f"rule {rec['rule']}, R sha256 {rec['r']}, N sha256 {rec['n']}" in cleared[0]


def test_a_pointer_that_is_the_live_one_never_reads_the_index(setup, move):
    live = lambda url, **k: (200, {}, json.dumps(CFG | {"release": move.block}).encode()) if CONFIG_KEY in url else (404, {}, b"")  # noqa: E731
    s3 = UnreadableIndex()
    lines: list[str] = []
    assert move.call(s3, get=live, log=lines.append) == 0 and s3.put_keys == [CONFIG_KEY]
    assert s3.reads == 0 and not any("WARNING" in line for line in lines), "the index was never read"
    s3 = FakeS3()
    upload_folder(setup, s3)
    assert move.call(s3, get=live) == 0, "a null entry does not stop the live pointer being written again"


def test_an_unreadable_index_passes_a_pointer_move_with_a_warning(setup, move):
    s3 = UnreadableIndex()
    lines: list[str] = []
    assert move.call(s3, log=lines.append) == 0 and s3.put_keys == [CONFIG_KEY]
    assert s3.reads == 1
    warning = [line for line in lines if line.startswith("WARNING")]
    assert len(warning) == 1 and "index could not be read" in warning[0] and not warning[0].endswith("nothing written")


class CrashOnSecondIndexWrite(FakeS3):
    """The first write of the release index lands; the next one crashes (a run killed after the folder)."""
    writes = 0

    def put_object(self, *, Bucket, Key, **k):
        if Key == INDEX:
            self.writes += 1
            if self.writes > 1:
                raise RuntimeError("crash")
        return super().put_object(Bucket=Bucket, Key=Key, **k)


def test_a_crash_after_the_folder_still_leaves_the_state_so_the_pointer_move_refuses(setup, move):
    s3 = CrashOnSecondIndexWrite()
    args = release_args(setup.folder, setup.legal, None, dry_run=False)
    with pytest.raises(RuntimeError, match="crash"):
        pr(product(PANEL_CONFIG, setup.tmp), args, s3, setup.refs, verify_live=lambda *a, **k: 0)
    assert f"{PREFIX}{RID}/release.json" in s3.objects, "the folder is complete"
    assert index_of(s3)[RID] == {"refreshGate": None}, "and the state was written first"
    puts = len(s3.puts)
    with pytest.raises(Refused, match="was uploaded without the refresh verdicts"):
        move.call(s3)
    assert len(s3.puts) == puts


def test_a_record_made_against_another_live_release_warns_and_still_passes(setup, move):
    rec = {"at": "2026-11-01T00:00:00Z", "rule": "1" * 64, "r": "2" * 64, "n": None, "againstLive": "a" * 16}
    s3 = FakeS3(objects={INDEX: (json.dumps({"schemaVersion": 1, "releases": {RID: {"refreshGate": rec}}}).encode(), {})})
    live = lambda url, **k: (200, {}, json.dumps(CFG | {"release": {"id": "b" * 16}}).encode()) if CONFIG_KEY in url else (404, {}, b"")  # noqa: E731
    lines: list[str] = []
    assert move.call(s3, get=live, log=lines.append) == 0 and s3.put_keys == [CONFIG_KEY]
    assert (f"WARNING: release {RID} was cleared with R alone against release {'a' * 16}, "
            f"but the live release is {'b' * 16}: its new cards were not judged against it") in lines


def test_a_pointer_move_reads_the_live_config_once(setup, move, gate, monkeypatch):
    from cardvision.cdn import publish as publish_mod
    monkeypatch.setattr(publish_mod, "verify_release_live", lambda *a, **k: 0)
    monkeypatch.setattr(publish_mod, "load_runtimes", lambda product: same_models(setup.refs))
    urls: list[str] = []

    def counting(url, **k):
        urls.append(url)
        return gate.off(url, **k)
    args = publish_args(config=str(move.cfg_file), dry_run=True, allow_settings_change="a rollback (test)")
    assert plan_or_publish(move.p, args, TGT, s3=FakeS3(), get=counting, log=quiet) == 0
    assert sum(CONFIG_KEY in u for u in urls) == 1 and any(gate.ptr["path"] in u for u in urls), "the default pointer gate ran"


# ------------------------------------------------------------ derived art sets

TOOLTIP_SPEC = {"name": "tooltip", "width": 640, "format": "webp", "quality": 75}
TOOLTIP_URL = BASE + "/art/tooltip/{cardId}.webp"


def assert_phases(keys, phases):
    """Uploads within a phase run on several threads, so only the order of the phases is fixed."""
    at = 0
    for phase in phases:
        assert set(keys[at:at + len(phase)]) == phase and len(keys[at:at + len(phase)]) == len(phase), (keys, phase)
        at += len(phase)
    assert at == len(keys), keys


def derived_world(tmp, cards=("AB-001", "AB-002"), derived=(TOOLTIP_SPEC,)):
    """A product with a derived set, its catalog and pictures, and a settings file per switch."""
    import io

    from PIL import Image
    p = product({**PANEL_CONFIG, "art": {"derived": list(derived)}}, tmp)
    images = tmp / "images"
    images.mkdir()
    for card in cards:
        out = io.BytesIO()
        Image.new("RGB", (800, 1120), (10, 120, 200)).save(out, "JPEG")
        (images / f"{card}.jpg").write_bytes(out.getvalue())
    catalog = tmp / "catalog.json"
    catalog.write_text(json.dumps([{"id": c, "art": f"{c}.jpg"} for c in cards] + [{"id": "AB-999", "art": None}]))

    def settings(name, template=TOOLTIP_URL, as_fallback=False):
        src = {"id": "t", "template": template}
        cfg = CFG | ({"fallbacks": [src]} if as_fallback else {"primary": src, "fallbacks": [{"id": "full", "template": BASE + "/art/{art}"}]})
        path = tmp / name
        path.write_text(json.dumps(cfg))
        return str(path)
    return SimpleNamespace(p=p, images=str(images), catalog=str(catalog), settings=settings)


def test_publish_derives_uploads_and_switches_in_one_run_with_config_last(tmp_path):
    w = derived_world(tmp_path)
    s3 = FakeS3()
    args = publish_args(catalog=w.catalog, images=w.images, config=w.settings("switch.json"))
    assert plan_or_publish(w.p, args, TGT, s3=s3, log=quiet) == 0
    assert_phases(s3.put_keys, [{"art/AB-001.jpg", "art/AB-002.jpg"}, {"art/tooltip/AB-001.webp", "art/tooltip/AB-002.webp"},
                                {"art/index.json", "art/tooltip/index.json"}, {CONFIG_KEY}])


def test_a_dry_run_and_plan_write_nothing_and_list_the_set(tmp_path, capsys):
    w = derived_world(tmp_path)
    s3 = FakeS3()
    assert plan_or_publish(w.p, publish_args(catalog=w.catalog, images=w.images, dry_run=True), TGT, s3=s3, log=quiet) == 0
    assert not s3.puts
    out = capsys.readouterr().out
    assert "derived tooltip (webp q75, 640 px wide at most): 2 new, 0 to redo, 0 unchanged" in out
    assert plan_offline(w.p, publish_args(command="plan", catalog=w.catalog, images=w.images, offline=True)) == 0
    assert "derived tooltip" in capsys.readouterr().out
    assert refused(lambda: plan_offline(w.p, publish_args(command="plan", catalog=w.catalog, offline=True)))


def test_a_settings_publish_pointing_at_a_set_that_is_not_there_is_refused(tmp_path):
    w = derived_world(tmp_path)
    switch = w.settings("switch.json")
    for extra in ({}, {"dry_run": True}):
        s3 = FakeS3()
        assert refused(lambda: plan_or_publish(w.p, publish_args(config=switch, catalog=w.catalog, **extra), TGT, s3=s3)), extra
        assert not s3.puts
    s3 = FakeS3()
    assert refused(lambda: plan_or_publish(w.p, publish_args(config=switch), TGT, s3=s3)), "a switch needs --catalog"
    assert not s3.puts


def test_a_settings_publish_needs_the_whole_set_at_the_current_spec(tmp_path):
    w = derived_world(tmp_path)
    s3 = FakeS3()
    assert plan_or_publish(w.p, publish_args(catalog=w.catalog, images=w.images), TGT, s3=s3, log=quiet) == 0
    switch = w.settings("switch.json")
    s3.puts.clear()
    assert plan_or_publish(w.p, publish_args(config=switch, catalog=w.catalog), TGT, s3=s3, log=quiet) == 0, "complete: ok, catalog alone"
    assert s3.put_keys == [CONFIG_KEY]
    assert plan_or_publish(w.p, publish_args(config=w.settings("fb.json", as_fallback=True), catalog=w.catalog), TGT, s3=s3, log=quiet) == 0
    # a card the set lacks (one more card in the catalog)
    more = tmp_path / "more.json"
    more.write_text(json.dumps(json.loads(Path(w.catalog).read_text()) + [{"id": "AB-003", "art": "AB-003.jpg"}]))
    s3.puts.clear()
    assert refused(lambda: plan_or_publish(w.p, publish_args(config=switch, catalog=str(more)), TGT, s3=s3))
    assert not s3.puts
    # a set made at another spec
    other = product({**PANEL_CONFIG, "art": {"derived": [{**TOOLTIP_SPEC, "quality": 60}]}}, tmp_path)
    assert refused(lambda: plan_or_publish(other, publish_args(config=switch, catalog=w.catalog), TGT, s3=s3))
    assert not s3.puts
    # a settings file that does not use the set is not held up by it
    assert plan_or_publish(other, publish_args(config=str(setup_cfg(tmp_path))), TGT, s3=s3, log=quiet) == 0


def setup_cfg(tmp_path) -> Path:
    path = tmp_path / "plain.json"
    path.write_text(json.dumps(CFG))
    return path


def test_a_card_id_that_is_not_a_clean_file_name_refuses_the_whole_run(tmp_path):
    w = derived_world(tmp_path)
    Path(w.catalog).write_text(json.dumps([{"id": "AB/001", "art": "AB-001.jpg"}]))
    s3 = FakeS3()
    assert refused(lambda: plan_or_publish(w.p, publish_args(catalog=w.catalog, images=w.images), TGT, s3=s3))
    assert not s3.puts


def test_a_product_without_derived_sets_runs_as_before(tmp_path):
    w = derived_world(tmp_path, derived=())
    s3 = FakeS3()
    assert plan_or_publish(w.p, publish_args(catalog=w.catalog, images=w.images), TGT, s3=s3, log=quiet) == 0
    assert_phases(s3.put_keys, [{"art/AB-001.jpg", "art/AB-002.jpg"}, {"art/index.json"}])
    assert refused(lambda: plan_or_publish(w.p, publish_args(catalog=w.catalog, config=w.settings("s.json")), TGT, s3=FakeS3())), "--catalog needs --images"


def published(w, s3=None):
    s3 = s3 or FakeS3()
    assert plan_or_publish(w.p, publish_args(catalog=w.catalog, images=w.images), TGT, s3=s3, log=quiet) == 0
    s3.puts.clear()
    return s3


SPELLINGS = [
    BASE + "/art/tooltip/{cardId}.webp",
    BASE + "/art/./tooltip/{cardId}.webp",
    BASE + "/art/x/../tooltip/{cardId}.webp",
    BASE + "/art//tooltip/{cardId}.webp",
    BASE + "/art/%74ooltip/{cardId}.webp",
]
# a primary must start with the public base as configured; a fallback may spell the host another way
FALLBACK_ONLY = ["https://CDN.example.org/art/tooltip/{cardId}.webp", "https://cdn.example.org:443/art/tooltip/{cardId}.webp"]


@pytest.mark.parametrize("template, slot", [(t, "primary") for t in SPELLINGS] + [(t, "fallback") for t in SPELLINGS + FALLBACK_ONLY])
def test_every_spelling_of_a_template_under_a_set_is_gated(tmp_path, template, slot):
    w = derived_world(tmp_path)
    cfg = w.settings("c.json", template, as_fallback=slot == "fallback")
    s3 = FakeS3()
    assert refused(lambda: plan_or_publish(w.p, publish_args(config=cfg, catalog=w.catalog), TGT, s3=s3)), "set not published"
    assert not s3.puts
    published(w, s3)
    assert plan_or_publish(w.p, publish_args(config=cfg, catalog=w.catalog), TGT, s3=s3, log=quiet) == 0


@pytest.mark.parametrize("template", [
    BASE + "/art/tooltip/{printedId}.webp",
    BASE + "/art/tooltip/{art}",
    BASE + "/art/tooltip/{cardId}.png",
    BASE + "/art/tooltip/{cardId}.webp?v=2",
    BASE + "/art/tooltip/x/{cardId}.webp",
    BASE + "/art/tooltip/{cardId}.webp#x",
])
def test_a_template_under_a_set_must_be_exactly_its_file_pattern(tmp_path, template):
    w = derived_world(tmp_path)
    s3 = published(w)
    with pytest.raises(Refused, match="not exactly"):
        plan_or_publish(w.p, publish_args(config=w.settings("c.json", template), catalog=w.catalog), TGT, s3=s3)
    assert not s3.puts


def test_a_set_dropped_from_the_config_but_still_live_refuses_a_switch_to_it(tmp_path):
    w = derived_world(tmp_path)
    s3 = published(w)
    dropped = product({**PANEL_CONFIG}, tmp_path)
    cfg = w.settings("c.json")
    with pytest.raises(Refused, match="still live but no longer configured"):
        plan_or_publish(dropped, publish_args(config=cfg), TGT, s3=s3)
    assert not s3.puts
    # a folder that is only a folder of full art (no set index) is not a set
    assert plan_or_publish(dropped, publish_args(config=w.settings("o.json", BASE + "/art/other/{cardId}.webp")), TGT, s3=s3, log=quiet) == 0


def test_a_catalog_without_images_is_refused_unless_the_settings_point_at_a_set(tmp_path):
    w = derived_world(tmp_path)
    s3 = FakeS3()
    plain = str(setup_cfg(tmp_path))
    with pytest.raises(Refused, match="--catalog needs --images"):
        plan_or_publish(w.p, publish_args(config=plain, catalog=w.catalog), TGT, s3=s3)
    published(w, s3)
    assert plan_or_publish(w.p, publish_args(config=w.settings("c.json"), catalog=w.catalog), TGT, s3=s3, log=quiet) == 0


def test_the_card_id_and_duplicate_art_checks_apply_only_when_sets_are_configured(tmp_path):
    w = derived_world(tmp_path, derived=())
    Path(w.catalog).write_text(json.dumps([{"id": "AB/001", "art": "AB-001.jpg"}, {"id": "AB-002", "art": "AB-001.jpg"},
                                           {"id": "AB-002", "art": "AB-002.jpg"}]))
    assert plan_or_publish(w.p, publish_args(catalog=w.catalog, images=w.images), TGT, s3=FakeS3(), log=quiet) == 0


# publish-release --config goes through the same rule

def release_run(setup, w, cfg, s3, catalog=None, dry_run=False):
    args = release_args(setup.folder, setup.legal, Path(cfg), dry_run=dry_run, set_pointer=True)
    args.catalog = catalog
    return pr(w.p, args, s3, setup.refs, verify_live=lambda *a, **k: 0)


def test_publish_release_config_into_a_derived_set_needs_the_catalog_and_a_complete_set(setup):
    w = derived_world(setup.tmp)
    cfg = w.settings("c.json")
    for dry in (True, False):
        s3 = FakeS3()
        with pytest.raises(Refused, match="--catalog"):
            release_run(setup, w, cfg, s3, dry_run=dry)
        with pytest.raises(Refused, match="no index on the CDN"):
            release_run(setup, w, cfg, s3, catalog=w.catalog, dry_run=dry)
        assert not s3.puts, "nothing written"
    s3 = published(w)
    del s3.objects["art/tooltip/AB-002.webp"]
    idx = json.loads(s3.objects["art/tooltip/index.json"]["Body"])
    del idx["files"]["art/tooltip/AB-002.webp"]
    s3.objects["art/tooltip/index.json"]["Body"] = json.dumps(idx).encode()
    with pytest.raises(Refused, match="lacks 1 of 2"):
        release_run(setup, w, cfg, s3, catalog=w.catalog)
    assert not s3.puts
    s3 = published(w)
    idx = json.loads(s3.objects["art/tooltip/index.json"]["Body"])
    idx["specHash"] = "0" * 64
    s3.objects["art/tooltip/index.json"]["Body"] = json.dumps(idx).encode()
    with pytest.raises(Refused, match="another spec"):
        release_run(setup, w, cfg, s3, catalog=w.catalog)
    s3 = published(w)
    assert release_run(setup, w, cfg, s3, catalog=w.catalog) == 0 and CONFIG_KEY in s3.put_keys


def test_publish_release_catalog_without_a_derived_set_in_the_settings_is_refused(setup):
    w = derived_world(setup.tmp)
    with pytest.raises(Refused, match="--catalog on publish-release"):
        release_run(setup, w, setup.cfg_file, FakeS3(), catalog=w.catalog)


# ------------------------------------------------------------ the live-settings gate (a copy behind the live file)

TWO_KINDS = {**PANEL_CONFIG, "dataFiles": {
    "details": PANEL_CONFIG["dataFiles"]["details"],
    "detailsJa": {**PANEL_CONFIG["dataFiles"]["details"], "namePattern": "details-ja-<sha8>.json"}}}
OLD = {"id": "f" * 16, "path": f"{PREFIX}{'f' * 16}/release.json", "sha256": "1" * 64, "minimumExtensionVersion": "0.3.0"}
NEW = {"id": "e" * 16, "path": f"{PREFIX}{'e' * 16}/release.json", "sha256": "2" * 64, "minimumExtensionVersion": "0.3.0"}
EN_BYTES = json.dumps({"schemaVersion": 1, "cards": {"1": ["en"]}}).encode()
JA_BYTES = json.dumps({"schemaVersion": 1, "cards": {"1": ["ja"]}}).encode()
EN = {"path": f"data/details-{hashlib.sha256(EN_BYTES).hexdigest()[:8]}.json", "sha256": hashlib.sha256(EN_BYTES).hexdigest()}
JA = {"path": f"data/details-ja-{hashlib.sha256(JA_BYTES).hexdigest()[:8]}.json", "sha256": hashlib.sha256(JA_BYTES).hexdigest()}
LIVE = CFG | {"release": NEW, "details": EN, "detailsJa": JA}


def live_is(doc, status=200):
    """A CDN whose config.json is `doc` (bytes as they are), with both live data files, and nothing else."""
    body = doc if isinstance(doc, bytes) else json.dumps(doc).encode()
    files = {EN["path"]: EN_BYTES, JA["path"]: JA_BYTES}

    def get(url, **k):
        path = url.split("?")[0].removeprefix(BASE + "/")
        if path == CONFIG_KEY:
            return status, {}, body
        return (200, {}, files[path]) if path in files else (404, {}, b"")
    return get


def test_the_live_settings_gate(tmp_path):
    from cardvision.cdn.publish import live_settings_gate
    p = product(TWO_KINDS, tmp_path)
    gate = lambda cfg, live=LIVE, **k: live_settings_gate(p, BASE, json.dumps(cfg).encode(), get=k.pop("get", None) or live_is(live), **k)
    assert gate(LIVE) is None, "the live file itself"
    assert gate(LIVE | {"namesOnly": True}) is None, "an emergency namesOnly"
    assert gate(LIVE | {"fallbacks": [{"id": "x", "template": BASE + "/x/{art}"}], "updatedAt": "later"}) is None, "other fields may change"
    assert gate(LIVE, live=LIVE | {"detailsJa": None}) is None, "a new language"
    assert f"names release {OLD['id']}, but the live file names {NEW['id']}" in gate(LIVE | {"release": OLD}), "a copy behind the pointer"
    assert f"both name release {NEW['id']}" in gate(LIVE | {"release": {**NEW, "maximumExtensionVersion": "0.9.0"}})
    assert f"names release none, but the live file names {NEW['id']}" in gate({k: v for k, v in LIVE.items() if k != "release"})
    assert f"drops the live detailsJa entry ({JA['path']})" in gate({k: v for k, v in LIVE.items() if k != "detailsJa"})
    assert "drops the live detailsJa entry" in gate(LIVE | {"detailsJa": None}), "null drops it too"
    assert "changes the live details entry" in gate(LIVE | {"details": {**EN, "path": "data/details-cccccccc.json"}})
    assert "turns off the live namesOnly switch" in gate(LIVE, live=LIVE | {"namesOnly": True})
    assert "turns the geometric stage back on" in gate(LIVE, live=LIVE | {"geometric": False}), "a stage switched off"
    assert "turns the geometric stage back on" in gate(LIVE | {"geometric": None}, live=LIVE | {"geometric": False})
    assert gate(LIVE | {"geometric": False}, live=LIVE | {"geometric": False}) is None, "kept off"
    assert gate(LIVE | {"geometric": False}) is None, "switching it off is an emergency stop, like namesOnly"
    every = gate(CFG | {"release": OLD, "namesOnly": False}, live=LIVE | {"namesOnly": True})
    assert every.count("; ") >= 3 and "--allow-settings-change" in every, "every problem at once, and the way out"
    assert gate(LIVE, get=live_is(b"", 404)) is None, "no live file yet"
    assert gate(LIVE, get=live_is(b"not json")) is None and gate(LIVE, get=live_is(b"[1]")) is None, "nothing to keep"
    assert "HTTP 503" in gate(LIVE, get=live_is(b"", 503)), "the live file can't be read: refused, not passed"
    assert gate(LIVE | {"release": OLD}, check_release=False) is None, "publish-release sets the pointer itself"
    assert "drops" in gate(LIVE | {"detailsJa": None}, check_release=False), "and keeps the rest of the live file"
    assert "its releases list differs from the live one" in gate(LIVE | {"releases": [OLD]}, live=LIVE | {"releases": [NEW]})
    assert gate(LIVE | {"releases": [NEW]}, live=LIVE | {"releases": [NEW]}) is None
    assert gate(LIVE | {"releases": [OLD]}, live=LIVE | {"releases": [NEW]}, check_release=False) is None
    assert live_settings_gate(p, BASE, None, get=lambda *a, **k: pytest.fail("fetched")) is None, "no config: nothing to check"


def test_this_runs_own_data_file_may_replace_the_live_entry(tmp_path):
    from cardvision.cdn.publish import live_settings_gate
    p = product(TWO_KINDS, tmp_path)
    mine = load_data_file(p, details_file(tmp_path, {"1": []}))
    cfg = json.dumps(LIVE | {"details": mine.entry}).encode()
    assert live_settings_gate(p, BASE, cfg, [mine], get=live_is(LIVE)) is None
    assert "changes the live details entry" in live_settings_gate(p, BASE, cfg, [], get=live_is(LIVE))


def test_the_stale_copy_incident_replayed_through_publish(tmp_path, capsys):
    """A product's own copy of config.json, from before a card update moved the pointer and added a
    language: `publish --config` with it would move installs back and drop the language. The dry run
    refuses it and nothing is written; with --allow-settings-change it goes ahead, logged."""
    p = product(TWO_KINDS, tmp_path)
    stale = tmp_path / "config.json"
    stale.write_text(json.dumps(CFG | {"release": OLD, "details": EN, "namesOnly": True}))
    calls = []
    for dry_run in (True, False):
        s3 = FakeS3()
        with pytest.raises(Refused) as e:
            plan_or_publish(p, publish_args(config=str(stale), dry_run=dry_run), TGT, s3=s3, get=live_is(LIVE),
                            pointer_check=lambda base, rel: (calls.append(rel), None)[1])
        assert not s3.puts and "nothing written" in str(e.value)
        assert f"names release {OLD['id']}" in str(e.value) and "drops the live detailsJa entry" in str(e.value)
    logged = []
    s3 = FakeS3()
    args = publish_args(config=str(stale), allow_settings_change="  roll back to f-release, the e-release hides cards  ")
    assert plan_or_publish(p, args, TGT, s3=s3, get=live_is(LIVE), pointer_check=lambda base, rel: None,
                           log=logged.append) == 0
    assert s3.put_keys == [CONFIG_KEY]
    said = [line for line in logged if line.startswith("settings change allowed")]
    assert said and said[0].startswith("settings change allowed (roll back to f-release, the e-release hides cards): "
                                       "this config.json is behind the live one: it names release")


def test_publish_release_checks_everything_but_the_pointer(setup):
    """publish-release --set-pointer replaces the release block and publishes the rest of --config as
    given: a copy that drops a live language or undoes a live namesOnly is refused, before anything is
    written; a current copy moves the pointer."""
    p = product(TWO_KINDS, setup.tmp)
    live = LIVE | {"release": OLD}
    for stale, why in ((LIVE | {"detailsJa": None}, "drops the live detailsJa entry"),
                       (LIVE | {"namesOnly": False}, "turns off the live namesOnly switch")):
        setup.cfg_file.write_text(json.dumps(stale))
        on = live | {"namesOnly": True} if "namesOnly" in why else live
        for dry_run in (True, False):
            s3 = FakeS3()
            args = SimpleNamespace(**{**vars(setup.args), "set_pointer": True, "dry_run": dry_run})
            with pytest.raises(Refused, match=why):
                pr(p, args, s3, setup.refs, get=live_is(on), verify_live=lambda *a, **k: 0)
            assert not s3.puts and json.loads(setup.cfg_file.read_text()) == stale, "nothing written, the file untouched"
        args = SimpleNamespace(**{**vars(setup.args), "set_pointer": True, "allow_settings_change": "a deliberate switch (test)"})
        assert pr(p, args, FakeS3(), setup.refs, get=live_is(on)) == 0, "the override lets it through"
    setup.cfg_file.write_text(json.dumps(LIVE))
    s3 = FakeS3()
    args = SimpleNamespace(**{**vars(setup.args), "set_pointer": True, "dry_run": False})
    assert pr(p, args, s3, setup.refs, get=live_is(live), verify_live=lambda *a, **k: 0) == 0
    assert json.loads(s3.objects[CONFIG_KEY]["Body"])["release"]["id"] == RID, "a current copy moves the pointer"


@pytest.mark.parametrize("reason", ["", "   ", "two\nlines", "tab\there"])
def test_the_override_needs_a_one_line_reason(setup, reason):
    p = product(TWO_KINDS, setup.tmp)
    setup.cfg_file.write_text(json.dumps(LIVE))
    s3 = FakeS3()
    with pytest.raises(Refused, match="needs the reason"):
        plan_or_publish(p, publish_args(config=str(setup.cfg_file), allow_settings_change=reason), TGT, s3=s3,
                        get=live_is(LIVE), pointer_check=lambda base, rel: None)
    assert not s3.puts
    with pytest.raises(Refused, match="needs the reason"):
        pr(p, SimpleNamespace(**{**vars(setup.args), "set_pointer": True, "allow_settings_change": reason}), FakeS3(),
           setup.refs, get=live_is(LIVE))


def test_the_override_goes_with_a_settings_file(setup):
    p = product(TWO_KINDS, setup.tmp)
    page = setup.tmp / "privacy.html"
    page.write_bytes(b"<!doctype html><p>policy</p>")
    with pytest.raises(Refused, match="goes with --config"):
        plan_or_publish(p, publish_args(page=str(page), allow_settings_change="why"), TGT, s3=FakeS3(), get=live_is(LIVE))
    with pytest.raises(Refused, match="goes with --config"):
        pr(p, release_args(setup.folder, setup.legal, None, allow_settings_change="why"), FakeS3(), setup.refs,
           get=live_is(LIVE))


def test_the_command_line_takes_the_override(setup, monkeypatch, capsys):
    import argparse

    from cardvision.cdn import commands, config as cdn_config, publish as publish_mod, target as target_mod
    p = product(TWO_KINDS, setup.tmp)
    stale = setup.tmp / "stale.json"
    stale.write_text(json.dumps(LIVE | {"detailsJa": None}))
    s3 = FakeS3()
    monkeypatch.setattr(cdn_config, "load_cdn_config", lambda path: p)
    monkeypatch.setattr(target_mod, "target_from_env", lambda product, **k: TGT)
    monkeypatch.setattr(publish_mod, "r2_client", lambda t: s3)
    monkeypatch.setattr(publish_mod, "product_get", lambda product: live_is(LIVE))
    parser = argparse.ArgumentParser()
    commands.add_arguments(parser)
    assert commands.run(parser.parse_args(["publish", "--config", str(stale), "--dry-run"])) == 3 and not s3.puts
    assert "drops the live detailsJa entry" in capsys.readouterr().err
    args = parser.parse_args(["publish", "--config", str(stale), "--allow-settings-change", "drop Japanese (test)"])
    assert commands.run(args) == 0 and s3.put_keys == [CONFIG_KEY]
    assert "settings change allowed (drop Japanese (test))" in capsys.readouterr().out


def test_a_live_data_file_this_checkout_does_not_declare_is_kept(tmp_path):
    """A checkout that is behind has an old cdn.config.json too: a data file the live settings name
    is kept even when this product config does not declare its kind."""
    from cardvision.cdn.publish import live_settings_gate
    p = product(PANEL_CONFIG, tmp_path)  # declares `details` only
    gate = lambda cfg, live=LIVE: live_settings_gate(p, BASE, json.dumps(cfg).encode(), get=live_is(live))
    msg = gate({k: v for k, v in LIVE.items() if k != "detailsJa"})
    assert f"drops the live detailsJa entry ({JA['path']}), which this cdn.config.json does not declare" in msg
    assert "does not declare" in gate(LIVE | {"detailsJa": EN})
    assert gate(LIVE) is None, "kept as it is: passes"
    assert gate(CFG | {"release": NEW, "details": EN}, live=LIVE | {"update": {"path": "x", "sha256": "y"}, "other": 1}) is not None
    assert gate(CFG | {"release": NEW, "details": EN, "detailsJa": JA},
                live=LIVE | {"update": {"path": "x", "sha256": "y"}, "other": {"a": 1}}) is None, \
        "a reserved field or a field of another shape is not a data file"


def test_a_live_file_that_cannot_be_judged_says_why(tmp_path):
    from cardvision.cdn.publish import live_settings_gate
    p = product(TWO_KINDS, tmp_path)
    cfg = json.dumps(LIVE).encode()
    assert "the live details entry is not a data-file entry" in live_settings_gate(p, BASE, cfg, get=live_is(LIVE | {"details": "x"}))
    down = lambda url, **k: (0, {"x-error": "URLError: no route"}, b"")
    assert "(HTTP 0, URLError: no route)" in live_settings_gate(p, BASE, cfg, get=down)

    def boom(url, **k):
        raise RuntimeError("socket")
    with pytest.raises(Refused, match=r"cannot be read \(RuntimeError: socket\); nothing written"):
        live_settings_gate(p, BASE, cfg, get=boom)


def test_plan_does_not_take_the_override(setup):
    p = product(TWO_KINDS, setup.tmp)
    setup.cfg_file.write_text(json.dumps(LIVE))
    with pytest.raises(Refused, match="is for publish and publish-release"):
        plan_or_publish(p, publish_args(command="plan", config=str(setup.cfg_file), allow_settings_change="x"), TGT,
                        s3=FakeS3(), get=live_is(LIVE))


def test_a_settings_change_during_the_uploads_stops_before_config_json(tmp_path, setup):
    """The live file is read again just before config.json: a pointer another run moved while this
    one uploaded is not moved back."""
    moved = LIVE | {"release": OLD}
    reads = []

    def get(url, **k):
        if url.split("?")[0].endswith(CONFIG_KEY):
            reads.append(url)
            return live_is(LIVE if len(reads) == 1 else moved)(url)
        return live_is(LIVE)(url)
    p = product(TWO_KINDS, tmp_path)
    mine = load_data_file(p, details_file(tmp_path, {"2": []}))
    cfg_file = tmp_path / "current.json"
    cfg_file.write_text(json.dumps(LIVE | {"details": mine.entry}))
    s3, logged = FakeS3(), []
    args = publish_args(config=str(cfg_file), data_files=[str(tmp_path / mine.key.rsplit("/", 1)[1])])
    assert plan_or_publish(p, args, TGT, s3=s3, get=get, pointer_check=lambda b, r: None, log=logged.append) == 1
    assert s3.put_keys == [mine.key] and len(reads) == 2, "the data file went out, config.json did not"
    assert any("changed during this run" in line and "config.json NOT written" in line for line in logged)
    reads.clear()
    s3 = FakeS3()
    assert plan_or_publish(p, args, TGT, s3=s3, get=live_is(LIVE), pointer_check=lambda b, r: None, log=quiet) == 0
    assert s3.put_keys == [mine.key, CONFIG_KEY], "unchanged: config.json last"

    # publish-release: the folder, then the live file again, then config.json
    setup.cfg_file.write_text(json.dumps(LIVE))
    flipped = {"now": False}
    live_then = lambda url, **k: live_is(LIVE | {"namesOnly": True} if flipped["now"] else LIVE)(url)  # an emergency stop meanwhile
    s3, logged = FakeS3(), []
    args = SimpleNamespace(**{**vars(setup.args), "set_pointer": True, "dry_run": False})
    assert publish_release(p, args, TGT, s3=s3, node=node_ok, log=logged.append, get=live_then,
                           runtimes=same_models(setup.refs), verify_after=lambda b, s: 0,
                           verify_live=lambda *a, **k: (flipped.update(now=True), 0)[1]) == 1
    assert CONFIG_KEY not in s3.put_keys and json.loads(setup.cfg_file.read_text()) == LIVE, "neither config written"
    assert any("changed during this run" in line for line in logged)


def test_publish_release_replaces_a_live_entry_with_the_file_it_publishes(setup):
    p = product(TWO_KINDS, setup.tmp)
    setup.cfg_file.write_text(json.dumps(LIVE))
    newer = details_file(setup.tmp, {"3": []})
    s3 = FakeS3()
    args = SimpleNamespace(**{**vars(setup.args), "set_pointer": True, "dry_run": False, "data_files": [str(newer)]})
    assert pr(p, args, s3, setup.refs, get=live_is(LIVE), verify_live=lambda *a, **k: 0) == 0
    out = json.loads(s3.objects[CONFIG_KEY]["Body"])
    assert out["details"]["path"] == f"data/{newer.name}" and out["detailsJa"] == JA and out["release"]["id"] == RID


def test_a_failed_upload_before_config_json_still_stops_it(tmp_path):
    p = product(TWO_KINDS, tmp_path)
    mine = load_data_file(p, details_file(tmp_path, {"4": []}))
    cfg_file = tmp_path / "current.json"
    cfg_file.write_text(json.dumps(LIVE | {"details": mine.entry}))
    s3 = FakeS3(fail=[mine.key])
    args = publish_args(config=str(cfg_file), data_files=[str(tmp_path / mine.key.rsplit("/", 1)[1])])
    assert plan_or_publish(p, args, TGT, s3=s3, get=live_is(LIVE), pointer_check=lambda b, r: None, log=quiet) == 1
    assert CONFIG_KEY not in s3.put_keys


def test_the_override_is_not_undone_by_the_reread_before_config_json(setup):
    """With --allow-settings-change the differences were accepted: the read just before config.json
    does not refuse them again (a rollback with a data file, or any publish-release)."""
    p = product(TWO_KINDS, setup.tmp)
    stale = LIVE | {"detailsJa": None}
    setup.cfg_file.write_text(json.dumps(stale))
    s3 = FakeS3()
    args = SimpleNamespace(**{**vars(setup.args), "set_pointer": True, "dry_run": False,
                              "allow_settings_change": "drop Japanese on purpose (test)"})
    assert pr(p, args, s3, setup.refs, get=live_is(LIVE), verify_live=lambda *a, **k: 0) == 0
    assert json.loads(s3.objects[CONFIG_KEY]["Body"])["detailsJa"] is None
    mine = load_data_file(p, details_file(setup.tmp, {"5": []}))
    cfg_file = setup.tmp / "rollback.json"
    cfg_file.write_text(json.dumps(stale | {"release": OLD, "details": mine.entry}))
    s3 = FakeS3()
    args = publish_args(config=str(cfg_file), data_files=[str(setup.tmp / mine.key.rsplit("/", 1)[1])],
                        allow_settings_change="roll back (test)")
    assert plan_or_publish(p, args, TGT, s3=s3, get=live_is(LIVE), pointer_check=lambda b, r: None, log=quiet) == 0
    assert s3.put_keys == [mine.key, CONFIG_KEY]


def test_plan_or_publish_gates_new_entries_in_releases_array(tmp_path):
    p = product(TWO_KINDS, tmp_path)
    cfg_file = tmp_path / "with-releases.json"
    v2 = {**OLD, "minimumExtensionVersion": "0.5.0"}
    cfg_file.write_text(json.dumps(LIVE | {"releases": [NEW, v2]}))
    seen = []

    def check(base, rel):
        seen.append(rel)
        return "blocked v2" if rel["id"] == v2["id"] else None

    s3 = FakeS3()
    args = publish_args(config=str(cfg_file), dry_run=True, allow_settings_change="add v2 target")
    with pytest.raises(Refused, match="blocked v2"):
        plan_or_publish(p, args, TGT, s3=s3, get=live_is(LIVE), pointer_check=check, log=quiet)
    assert any(r["id"] == v2["id"] for r in seen) and not s3.puts
