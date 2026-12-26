# SPDX-License-Identifier: Apache-2.0
"""Build portable TabletopCV Game Pack v1 folders (``tabletopcv-pack.json``) from a ``try`` or ``release`` folder."""

from __future__ import annotations

import hashlib
import json
import re
import shutil
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from cardvision import release_assets
from cardvision.core.catalog import parse_catalog
from cardvision.pack.schema import (
    PACK_SCHEMA_VERSION,
    RESERVED_PACK_IDS,
    UNIVERSAL_MODEL_PROFILE,
    PackError,
    PackIssue,
    clamp_pack_accept,
    validate_pack_bank_bytes,
    validate_pack_catalog,
    validate_pack_https_url,
    validate_pack_local_path,
    validate_pack_manifest,
    validate_pack_spatial_bytes,
)

PACK_MANIFEST_NAME = "tabletopcv-pack.json"


@dataclass(frozen=True)
class BuiltPack:
    """Summary of a freshly built portable Pack v1 folder."""

    out_dir: Path
    manifest_path: Path
    manifest: dict[str, Any]
    copied_files: tuple[str, ...]


def resolve_release_dir(source: Path) -> Path:
    """Accept a ``release/`` folder, a ``release.json`` file, or a ``try`` output folder."""
    resolved = source.resolve()
    if resolved.is_file() and resolved.name == "release.json":
        return resolved.parent
    if (resolved / "release.json").is_file():
        return resolved
    nested = resolved / "release"
    if (nested / "release.json").is_file():
        return nested
    raise PackError(
        PackIssue(
            "INVALID_SCHEMA",
            "release",
            f"no release.json found in {source} (pass a release/ folder or cardvision try output folder)",
        )
    )


def slugify_pack_id(name: str) -> str:
    """Turn a free-form game name into a valid Pack v1 ``packId`` slug."""
    slug = re.sub(r"[^a-z0-9]+", "-", name.strip().lower()).strip("-")
    slug = re.sub(r"-{2,}", "-", slug)
    if len(slug) < 2:
        slug = f"{slug or 'game'}-pack"
    if len(slug) > 64:
        slug = slug[:64].rstrip("-")
        if len(slug) < 2:
            slug = "game-pack"
    if slug in RESERVED_PACK_IDS:
        slug = f"{slug[:59].rstrip('-')}-pack"
    return slug


def default_display_name(game: str) -> str:
    parts = [p for p in re.split(r"[-_\s]+", game.strip()) if p]
    if not parts:
        return "My Game"
    title = " ".join(p.capitalize() if p.islower() else p for p in parts)
    return title[:80]


def default_short_name(display_name: str) -> str:
    clean = display_name.strip()
    if len(clean) <= 24:
        return clean
    return clean[:24].rstrip()


def infer_model_profile(release_doc: Mapping[str, Any]) -> str:
    """Infer ``modelProfile`` from a ``release.json`` document."""
    rec = release_doc.get("recognizer")
    if not isinstance(rec, Mapping):
        return "custom-recognizer"
    prep = rec.get("preprocessing")
    prep_id = prep.get("id") if isinstance(prep, Mapping) else prep
    dim = rec.get("dim")
    rec_sha = rec.get("sha256")
    uni_rec_sha = next((a.sha256 for a in release_assets.ASSETS if a.name == release_assets.UNIVERSAL_RECOGNIZER_NAME), None)
    if rec_sha == uni_rec_sha or (prep_id == "dinov2_224" and dim == 384):
        return UNIVERSAL_MODEL_PROFILE
    version = str(rec.get("version") or "custom").strip().lower()
    slug = re.sub(r"[^a-z0-9._-]+", "-", version).strip("._-")
    if len(slug) < 2:
        slug = "custom-recognizer"
    if not slug[0].isalnum():
        slug = f"m-{slug}"
    return slug[:64]


def _sha256_and_bytes(path: Path) -> tuple[str, int]:
    data = path.read_bytes()
    return hashlib.sha256(data).hexdigest(), len(data)


def _find_spatial_file(release_dir: Path, explicit: Path | None) -> Path | None:
    if explicit is not None:
        p = explicit.resolve()
        if not p.is_file():
            raise PackError(PackIssue("INVALID_SCHEMA", "spatial", f"--spatial {explicit}: file not found"))
        return p
    direct = release_dir / "spatial.bin"
    if direct.is_file():
        return direct
    settings_path = release_dir / "spatial.json"
    if settings_path.is_file():
        try:
            doc = json.loads(settings_path.read_text(encoding="utf-8"))
            idx_path = doc.get("index", {}).get("path")
            if isinstance(idx_path, str):
                candidate = (release_dir / idx_path).resolve()
                if candidate.is_file() and candidate.parent == release_dir.resolve():
                    return candidate
        except (OSError, ValueError, AttributeError):
            pass
    return None


def _copy_if_needed(src: Path, dst: Path) -> bool:
    if src.resolve() == dst.resolve():
        return False
    shutil.copyfile(src, dst)
    return True


def build_pack(
    release_source: Path,
    out_dir: Path,
    *,
    base_url: str | None = None,
    pack_id: str | None = None,
    display_name: str | None = None,
    short_name: str | None = None,
    version: str | None = None,
    card_format: str = "standard",
    languages: Sequence[str] | None = None,
    model_profile: str | None = None,
    twitch_categories: Sequence[str] = (),
    youtube_title_patterns: Sequence[str] = (),
    homepage: str | None = None,
    license_id: str = "Apache-2.0",
    spatial_path: Path | None = None,
    overwrite: bool = False,
) -> BuiltPack:
    """Build a portable Pack v1 folder (``tabletopcv-pack.json`` + catalog + bank + optional spatial)."""
    release_dir = resolve_release_dir(release_source)
    release_json_path = release_dir / "release.json"
    try:
        release_doc = json.loads(release_json_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise PackError(PackIssue("INVALID_SCHEMA", "release.json", f"cannot read release.json: {exc}")) from None
    if not isinstance(release_doc, Mapping):
        raise PackError(PackIssue("INVALID_SCHEMA", "release.json", "release.json must be a JSON object"))

    # Locate catalog and bank inside release_dir (never copying .onnx files!).
    cat_rel = release_doc.get("catalog", {}).get("path") if isinstance(release_doc.get("catalog"), Mapping) else None
    bank_rel = release_doc.get("bank", {}).get("path") if isinstance(release_doc.get("bank"), Mapping) else None
    if not isinstance(cat_rel, str) or not isinstance(bank_rel, str):
        raise PackError(PackIssue("INVALID_SCHEMA", "release.json", "release.json must declare catalog.path and bank.path"))

    cat_src = (release_dir / cat_rel).resolve()
    bank_src = (release_dir / bank_rel).resolve()
    if not cat_src.is_file():
        raise PackError(PackIssue("INVALID_SCHEMA", "catalog", f"missing catalog file {cat_src}"))
    if not bank_src.is_file():
        raise PackError(PackIssue("INVALID_SCHEMA", "bank", f"missing bank file {bank_src}"))

    cat_name = cat_src.name
    bank_name = bank_src.name
    for fname, field_name in ((cat_name, "catalog.path"), (bank_name, "banks[0].path")):
        err = validate_pack_local_path(fname, path=field_name)
        if err is not None:
            raise PackError(err)

    spatial_src = _find_spatial_file(release_dir, spatial_path)
    spatial_name: str | None = None
    if spatial_src is not None:
        spatial_name = spatial_src.name
        err = validate_pack_local_path(spatial_name, path="banks[0].spatialPath")
        if err is not None:
            raise PackError(err)

    # Validate --base-url upfront if hosting remotely.
    normalized_base: str | None = None
    if base_url is not None:
        normalized_base = base_url if base_url.endswith("/") else base_url + "/"
        url_err = validate_pack_https_url(normalized_base + cat_name, path="base_url")
        if url_err is not None:
            raise PackError(url_err)

    out_resolved = out_dir.resolve()
    manifest_path = out_resolved / PACK_MANIFEST_NAME
    if manifest_path.exists() and not overwrite:
        raise PackError(
            PackIssue("INVALID_SCHEMA", "out", f"{manifest_path} already exists (pass --overwrite to replace)")
        )

    # Compute hashes and catalog card count.
    cat_bytes_raw = cat_src.read_bytes()
    cat_sha = hashlib.sha256(cat_bytes_raw).hexdigest()
    cat_size = len(cat_bytes_raw)
    try:
        parsed_cat = parse_catalog(json.loads(cat_bytes_raw.decode("utf-8")), source=cat_name)
    except Exception as exc:
        raise PackError(PackIssue("ASSET_MISMATCH", "catalog", f"invalid catalog: {exc}")) from None

    bank_sha, bank_size = _sha256_and_bytes(bank_src)
    spatial_sha: str | None = None
    spatial_size: int | None = None
    if spatial_src is not None:
        spatial_sha, spatial_size = _sha256_and_bytes(spatial_src)

    game = str(release_doc.get("game") or parsed_cat.game or "my-game")
    locale = str(release_doc.get("locale") or parsed_cat.locale or "en")
    rec_block = release_doc.get("recognizer", {})
    acc_block = release_doc.get("accept", {})
    release_id = str(release_doc.get("id") or "00000000")

    eff_pack_id = pack_id if pack_id is not None else slugify_pack_id(game)
    eff_display = display_name if display_name is not None else default_display_name(game)
    eff_short = short_name if short_name is not None else default_short_name(eff_display)
    eff_version = version if version is not None else f"1.0.0+{release_id[:8]}"
    eff_langs = list(languages) if languages else [locale]
    eff_profile = model_profile if model_profile is not None else infer_model_profile(release_doc)

    raw_tau = float(acc_block.get("tau", release_assets.UNIVERSAL_ACCEPT["tau"]))
    raw_delta = float(acc_block.get("delta", release_assets.UNIVERSAL_ACCEPT["delta"]))
    eff_tau, eff_delta = clamp_pack_accept(raw_tau, raw_delta)
    eff_rot = bool(acc_block.get("rotationRetry", True))

    catalog_entry: dict[str, Any] = {
        ("url" if normalized_base else "path"): (normalized_base + cat_name if normalized_base else cat_name),
        "sha256": cat_sha,
        "bytes": cat_size,
        "cardCount": len(parsed_cat.cards),
    }

    bank_entry: dict[str, Any] = {
        "modelProfile": eff_profile,
        "recognizerId": str(rec_block.get("version") or "unknown-recognizer"),
        "dim": int(rec_block.get("dim", 0)),
        ("url" if normalized_base else "path"): (normalized_base + bank_name if normalized_base else bank_name),
        "sha256": bank_sha,
        "bytes": bank_size,
        "acceptTau": round(eff_tau, 6),
        "acceptDelta": round(eff_delta, 6),
        "rotationRetry": eff_rot,
    }
    if spatial_name is not None and spatial_sha is not None and spatial_size is not None:
        bank_entry["spatialUrl" if normalized_base else "spatialPath"] = (
            normalized_base + spatial_name if normalized_base else spatial_name
        )
        bank_entry["spatialSha256"] = spatial_sha
        bank_entry["spatialBytes"] = spatial_size

    manifest: dict[str, Any] = {
        "schemaVersion": PACK_SCHEMA_VERSION,
        "packId": eff_pack_id,
        "displayName": eff_display,
        "shortName": eff_short,
        "version": eff_version,
        "cardFormat": card_format,
        "languages": eff_langs,
        "catalog": catalog_entry,
        "banks": [bank_entry],
        "art": {"mode": "namesOnly"},
        "streamMatchers": {
            "twitchCategories": list(twitch_categories),
            "youtubeTitlePatterns": list(youtube_title_patterns),
        },
        "homepage": homepage,
        "license": license_id,
    }

    # Validate manifest + all payloads BEFORE writing anything to out_dir.
    res = validate_pack_manifest(manifest, expected_mode=("remote" if normalized_base else "local"))
    if not res.ok:
        raise PackError(res.issues)

    cat_issues, card_ids = validate_pack_catalog(cat_bytes_raw, catalog_entry)
    if cat_issues:
        raise PackError(cat_issues)

    bank_issues = validate_pack_bank_bytes(bank_src.read_bytes(), bank_entry, catalog_card_ids=card_ids)
    if bank_issues:
        raise PackError(bank_issues)

    if spatial_src is not None:
        sp_issues = validate_pack_spatial_bytes(spatial_src.read_bytes(), bank_entry)
        if sp_issues:
            raise PackError(sp_issues)

    out_resolved.mkdir(parents=True, exist_ok=True)
    copied: list[str] = []
    if _copy_if_needed(cat_src, out_resolved / cat_name):
        copied.append(cat_name)
    if _copy_if_needed(bank_src, out_resolved / bank_name):
        copied.append(bank_name)
    if spatial_src is not None and spatial_name is not None:
        if _copy_if_needed(spatial_src, out_resolved / spatial_name):
            copied.append(spatial_name)

    manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return BuiltPack(
        out_dir=out_resolved,
        manifest_path=manifest_path,
        manifest=manifest,
        copied_files=tuple(copied),
    )


def write_pack_for_release(release_dir: Path, *, overwrite: bool = True) -> BuiltPack:
    """Emit a ready-to-import local ``tabletopcv-pack.json`` right beside ``release.json``."""
    return build_pack(release_dir, release_dir, overwrite=overwrite)
