# SPDX-License-Identifier: Apache-2.0
"""Local folder and live HTTPS verification for TabletopCV Game Pack v1 (``tabletopcv-pack.json``)."""

from __future__ import annotations

import json
import ssl
import urllib.error
import urllib.request
import zlib
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import urljoin

from cardvision.pack.build import PACK_MANIFEST_NAME
from cardvision.pack.schema import (
    PACK_MAX_BANK_BYTES,
    PACK_MAX_CATALOG_BYTES,
    PACK_MAX_MANIFEST_BYTES,
    PACK_MAX_SPATIAL_BYTES,
    PackErrorCode,
    PackIssue,
    pack_origins,
    select_pack_bank,
    validate_pack_bank_bytes,
    validate_pack_catalog,
    validate_pack_https_url,
    validate_pack_manifest,
    validate_pack_spatial_bytes,
)

MAX_HTTPS_REDIRECTS = 5
_STREAM_CHUNK_BYTES = 64 * 1024


@dataclass(frozen=True)
class FetchedResource:
    """One verified remote fetch result (for live verify and offline mock tests)."""

    url: str
    final_url: str
    status: int
    headers: Mapping[str, str]
    body: bytes


FetchFn = Callable[[str, int, str], FetchedResource]


@dataclass(frozen=True)
class PackVerifyReport:
    """Outcome of ``verify_local_pack`` or ``verify_remote_pack``."""

    ok: bool
    target: str
    mode: str | None
    pack_id: str | None
    origins: tuple[str, ...]
    checked_profiles: tuple[str, ...]
    issues: tuple[PackIssue, ...]

    def to_json(self) -> dict[str, Any]:
        return {
            "ok": self.ok,
            "target": self.target,
            "mode": self.mode,
            "packId": self.pack_id,
            "origins": list(self.origins),
            "checkedProfiles": list(self.checked_profiles),
            "issues": [i.to_json() for i in self.issues],
        }


class _FetchFailure(Exception):
    def __init__(self, issue: PackIssue) -> None:
        super().__init__(issue.message)
        self.issue = issue


def _ssl_context() -> ssl.SSLContext:
    try:
        import certifi

        return ssl.create_default_context(cafile=certifi.where())
    except ImportError:
        return ssl.create_default_context()


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[override]
        return None


def _read_decoded_capped(response: Any, *, max_bytes: int, path: str, expected_bytes: int | None) -> bytes:
    """Stream-read an HTTP response while counting decoded bytes against hard caps."""
    encoding = (response.headers.get("Content-Encoding") or "").strip().lower()
    decompressor = None
    if encoding == "gzip":
        decompressor = zlib.decompressobj(16 + zlib.MAX_WBITS)
    elif encoding == "deflate":
        decompressor = zlib.decompressobj()
    elif encoding not in ("", "identity"):
        raise _FetchFailure(PackIssue("FETCH_ERROR", path, f"unsupported Content-Encoding {encoding!r}"))

    hard_limit = min(max_bytes, expected_bytes) if expected_bytes is not None else max_bytes
    chunks: list[bytes] = []
    total = 0

    def _fail_cap(size_now: int) -> None:
        code: PackErrorCode = "BYTE_CAP_EXCEEDED" if size_now > max_bytes else "BYTE_MISMATCH"
        raise _FetchFailure(PackIssue(code, path, f"streamed decoded size exceeded limit {hard_limit} bytes"))

    while True:
        raw = response.read(_STREAM_CHUNK_BYTES)
        if not raw:
            break
        if decompressor is None:
            total += len(raw)
            if total > hard_limit:
                _fail_cap(total)
            chunks.append(raw)
        else:
            remaining = hard_limit - total
            piece = decompressor.decompress(raw, remaining + 1)
            total += len(piece)
            if total > hard_limit or decompressor.unconsumed_tail:
                _fail_cap(max(total, hard_limit + 1))
            if piece:
                chunks.append(piece)

    if decompressor is not None:
        remaining = hard_limit - total
        tail = decompressor.flush(remaining + 1)
        total += len(tail)
        if total > hard_limit:
            _fail_cap(total)
        if tail:
            chunks.append(tail)
    return b"".join(chunks)


def fetch_https_verified(
    url: str,
    *,
    max_bytes: int,
    path: str,
    expected_bytes: int | None = None,
    require_cors: bool = True,
    forbid_onnx: bool = True,
    timeout: float = 30.0,
) -> FetchedResource:
    """Fetch an HTTPS URL, validating every redirect hop, CORS ``*``, and decoded byte caps."""
    err = validate_pack_https_url(url, path=path, forbid_onnx=forbid_onnx)
    if err is not None:
        raise _FetchFailure(err)

    opener = urllib.request.build_opener(
        urllib.request.HTTPSHandler(context=_ssl_context()),
        _NoRedirectHandler(),
    )
    current = url
    for hop in range(MAX_HTTPS_REDIRECTS + 1):
        req = urllib.request.Request(
            current,
            headers={
                "User-Agent": "tabletopcv-pack-verify/1",
                "Accept-Encoding": "gzip, identity",
            },
        )
        try:
            resp = opener.open(req, timeout=timeout)
        except urllib.error.HTTPError as exc:
            if exc.code in (301, 302, 303, 307, 308):
                location = exc.headers.get("Location")
                exc.close()
                if not location:
                    raise _FetchFailure(PackIssue("FETCH_ERROR", path, f"HTTP {exc.code} redirect without Location")) from None
                if hop >= MAX_HTTPS_REDIRECTS:
                    raise _FetchFailure(PackIssue("FETCH_ERROR", path, f"exceeded {MAX_HTTPS_REDIRECTS} redirects")) from None
                next_url = urljoin(current, location)
                hop_err = validate_pack_https_url(next_url, path=path, forbid_onnx=forbid_onnx)
                if hop_err is not None:
                    raise _FetchFailure(
                        PackIssue(hop_err.code, path, f"unsafe redirect target {next_url!r}: {hop_err.message}")
                    ) from None
                current = next_url
                continue
            code = exc.code
            exc.close()
            raise _FetchFailure(PackIssue("FETCH_ERROR", path, f"HTTP {code}")) from None
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise _FetchFailure(PackIssue("FETCH_ERROR", path, f"network error: {exc}")) from None

        with resp:
            status = getattr(resp, "status", 200)
            if status != 200:
                raise _FetchFailure(PackIssue("FETCH_ERROR", path, f"HTTP {status}"))
            headers_lower = {k.lower(): v for k, v in resp.headers.items()}
            if require_cors:
                acao = headers_lower.get("access-control-allow-origin", "").strip()
                if acao != "*":
                    raise _FetchFailure(
                        PackIssue("CORS_MISSING", path, f"expected Access-Control-Allow-Origin: * (got {acao!r})")
                    )
            body = _read_decoded_capped(resp, max_bytes=max_bytes, path=path, expected_bytes=expected_bytes)
            return FetchedResource(
                url=url,
                final_url=current,
                status=status,
                headers=headers_lower,
                body=body,
            )

    raise _FetchFailure(PackIssue("FETCH_ERROR", path, f"exceeded {MAX_HTTPS_REDIRECTS} redirects"))


def _read_local_safe(folder: Path, filename: str, *, max_bytes: int, path: str) -> tuple[bytes | None, list[PackIssue]]:
    target = folder / filename
    if target.is_symlink():
        return None, [PackIssue("PATH_TRAVERSAL", path, f"{filename!r} is a symlink (forbidden in local packs)")]
    try:
        resolved = target.resolve()
        if resolved.parent != folder.resolve():
            return None, [PackIssue("PATH_TRAVERSAL", path, f"{filename!r} resolves outside pack folder")]
        if not resolved.is_file():
            return None, [PackIssue("ASSET_MISMATCH", path, f"missing file {filename!r}")]
        size = resolved.stat().st_size
        if size > max_bytes:
            return None, [PackIssue("BYTE_CAP_EXCEEDED", path, f"{filename!r} is {size} bytes, exceeding cap {max_bytes}")]
        return resolved.read_bytes(), []
    except OSError as exc:
        return None, [PackIssue("ASSET_MISMATCH", path, f"cannot read {filename!r}: {exc}")]


def verify_local_pack(
    target: Path,
    *,
    expected_pack_id: str | None = None,
    reserved_pack_ids: Iterable[str] | None = None,
    model_profile: str | None = None,
    allow_opt_in_art: bool = False,
    manifest_only: bool = False,
) -> PackVerifyReport:
    """Verify a local pack folder or manifest file on disk with zero network fallback."""
    resolved = target.resolve()
    manifest_path = (resolved / PACK_MANIFEST_NAME) if resolved.is_dir() else resolved
    folder = manifest_path.parent
    if not manifest_path.is_file():
        return PackVerifyReport(
            ok=False,
            target=str(target),
            mode=None,
            pack_id=None,
            origins=(),
            checked_profiles=(),
            issues=(PackIssue("INVALID_SCHEMA", "manifest", f"manifest file not found: {manifest_path}"),),
        )
    if manifest_path.is_symlink():
        return PackVerifyReport(
            ok=False,
            target=str(target),
            mode=None,
            pack_id=None,
            origins=(),
            checked_profiles=(),
            issues=(PackIssue("PATH_TRAVERSAL", "manifest", "manifest must not be a symlink"),),
        )
    raw_bytes = manifest_path.read_bytes()
    if len(raw_bytes) > PACK_MAX_MANIFEST_BYTES:
        return PackVerifyReport(
            ok=False,
            target=str(target),
            mode=None,
            pack_id=None,
            origins=(),
            checked_profiles=(),
            issues=(
                PackIssue(
                    "BYTE_CAP_EXCEEDED",
                    "manifest",
                    f"manifest is {len(raw_bytes)} bytes, exceeding cap {PACK_MAX_MANIFEST_BYTES}",
                ),
            ),
        )
    try:
        raw_doc = json.loads(raw_bytes.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        return PackVerifyReport(
            ok=False,
            target=str(target),
            mode=None,
            pack_id=None,
            origins=(),
            checked_profiles=(),
            issues=(PackIssue("INVALID_SCHEMA", "manifest", f"not valid UTF-8 JSON: {exc}"),),
        )

    res = validate_pack_manifest(
        raw_doc,
        expected_pack_id=expected_pack_id,
        reserved_pack_ids=reserved_pack_ids,
        expected_mode=(None if manifest_only else "local"),
        model_profile=model_profile,
        allow_opt_in_art=allow_opt_in_art,
    )
    if not res.ok or res.manifest is None:
        return PackVerifyReport(
            ok=False,
            target=str(target),
            mode=res.mode,
            pack_id=raw_doc.get("packId") if isinstance(raw_doc, Mapping) and isinstance(raw_doc.get("packId"), str) else None,
            origins=pack_origins(raw_doc) if isinstance(raw_doc, Mapping) else (),
            checked_profiles=(),
            issues=res.issues,
        )

    manifest = res.manifest
    origins = pack_origins(manifest)
    if manifest_only:
        return PackVerifyReport(
            ok=True,
            target=str(target),
            mode=res.mode,
            pack_id=manifest["packId"],
            origins=origins,
            checked_profiles=tuple(b["modelProfile"] for b in manifest["banks"]),
            issues=(),
        )

    issues: list[PackIssue] = []
    cat_ref = manifest["catalog"]
    cat_bytes, read_errs = _read_local_safe(folder, cat_ref["path"], max_bytes=PACK_MAX_CATALOG_BYTES, path="catalog")
    issues.extend(read_errs)
    card_ids: list[str] | None = None
    if cat_bytes is not None:
        cat_issues, card_ids = validate_pack_catalog(cat_bytes, cat_ref)
        issues.extend(cat_issues)

    banks_to_check = [select_pack_bank(manifest, model_profile)] if model_profile is not None else list(manifest["banks"])
    checked_profiles: list[str] = []
    for bank_ref in banks_to_check:
        profile = bank_ref["modelProfile"]
        checked_profiles.append(profile)
        bank_bytes, b_errs = _read_local_safe(folder, bank_ref["path"], max_bytes=PACK_MAX_BANK_BYTES, path=f"banks[{profile}]")
        issues.extend(b_errs)
        if bank_bytes is not None:
            issues.extend(validate_pack_bank_bytes(bank_bytes, bank_ref, catalog_card_ids=card_ids))
        if "spatialPath" in bank_ref:
            sp_bytes, s_errs = _read_local_safe(
                folder, bank_ref["spatialPath"], max_bytes=PACK_MAX_SPATIAL_BYTES, path=f"banks[{profile}].spatial"
            )
            issues.extend(s_errs)
            if sp_bytes is not None:
                issues.extend(validate_pack_spatial_bytes(sp_bytes, bank_ref))

    return PackVerifyReport(
        ok=len(issues) == 0,
        target=str(target),
        mode=res.mode,
        pack_id=manifest["packId"],
        origins=origins,
        checked_profiles=tuple(checked_profiles),
        issues=tuple(issues),
    )


def verify_remote_pack(
    manifest_url: str,
    *,
    expected_pack_id: str | None = None,
    reserved_pack_ids: Iterable[str] | None = None,
    model_profile: str | None = None,
    allow_opt_in_art: bool = False,
    require_cors: bool = True,
    timeout: float = 30.0,
    fetcher: FetchFn | None = None,
) -> PackVerifyReport:
    """Verify a live HTTPS Pack v1 URL (redirects, CORS ``*``, decoded byte caps, SHA-256, headers)."""
    def _fetch(url: str, max_bytes: int, path: str, expected_bytes: int | None = None) -> FetchedResource:
        if fetcher is not None:
            err = validate_pack_https_url(url, path=path)
            if err is not None:
                raise _FetchFailure(err)
            res = fetcher(url, max_bytes, path)
            final_err = validate_pack_https_url(res.final_url, path=path)
            if final_err is not None:
                raise _FetchFailure(final_err)
            if res.status != 200:
                raise _FetchFailure(PackIssue("FETCH_ERROR", path, f"HTTP {res.status}"))
            if require_cors:
                acao = {k.lower(): v for k, v in res.headers.items()}.get("access-control-allow-origin", "").strip()
                if acao != "*":
                    raise _FetchFailure(
                        PackIssue("CORS_MISSING", path, f"expected Access-Control-Allow-Origin: * (got {acao!r})")
                    )
            if len(res.body) > max_bytes:
                raise _FetchFailure(PackIssue("BYTE_CAP_EXCEEDED", path, f"{len(res.body)} bytes exceeds hard cap {max_bytes}"))
            return res
        return fetch_https_verified(
            url,
            max_bytes=max_bytes,
            path=path,
            expected_bytes=expected_bytes,
            require_cors=require_cors,
            timeout=timeout,
        )

    try:
        manifest_res = _fetch(manifest_url, PACK_MAX_MANIFEST_BYTES, "manifest")
    except _FetchFailure as fail:
        return PackVerifyReport(
            ok=False,
            target=manifest_url,
            mode="remote",
            pack_id=None,
            origins=(),
            checked_profiles=(),
            issues=(fail.issue,),
        )

    try:
        raw_doc = json.loads(manifest_res.body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        return PackVerifyReport(
            ok=False,
            target=manifest_url,
            mode="remote",
            pack_id=None,
            origins=(),
            checked_profiles=(),
            issues=(PackIssue("INVALID_SCHEMA", "manifest", f"not valid UTF-8 JSON: {exc}"),),
        )

    val = validate_pack_manifest(
        raw_doc,
        expected_pack_id=expected_pack_id,
        reserved_pack_ids=reserved_pack_ids,
        expected_mode="remote",
        model_profile=model_profile,
        allow_opt_in_art=allow_opt_in_art,
    )
    if not val.ok or val.manifest is None:
        return PackVerifyReport(
            ok=False,
            target=manifest_url,
            mode=val.mode,
            pack_id=raw_doc.get("packId") if isinstance(raw_doc, Mapping) and isinstance(raw_doc.get("packId"), str) else None,
            origins=pack_origins(raw_doc) if isinstance(raw_doc, Mapping) else (),
            checked_profiles=(),
            issues=val.issues,
        )

    manifest = val.manifest
    origins = pack_origins(manifest)
    issues: list[PackIssue] = []

    cat_ref = manifest["catalog"]
    card_ids: list[str] | None = None
    try:
        cat_res = _fetch(cat_ref["url"], PACK_MAX_CATALOG_BYTES, "catalog", expected_bytes=int(cat_ref["bytes"]))
        cat_issues, card_ids = validate_pack_catalog(cat_res.body, cat_ref)
        issues.extend(cat_issues)
    except _FetchFailure as fail:
        issues.append(fail.issue)

    banks_to_check = [select_pack_bank(manifest, model_profile)] if model_profile is not None else list(manifest["banks"])
    checked_profiles: list[str] = []
    for bank_ref in banks_to_check:
        profile = bank_ref["modelProfile"]
        checked_profiles.append(profile)
        try:
            bank_res = _fetch(bank_ref["url"], PACK_MAX_BANK_BYTES, f"banks[{profile}]", expected_bytes=int(bank_ref["bytes"]))
            issues.extend(validate_pack_bank_bytes(bank_res.body, bank_ref, catalog_card_ids=card_ids))
        except _FetchFailure as fail:
            issues.append(fail.issue)

        if "spatialUrl" in bank_ref:
            try:
                sp_res = _fetch(
                    bank_ref["spatialUrl"],
                    PACK_MAX_SPATIAL_BYTES,
                    f"banks[{profile}].spatial",
                    expected_bytes=int(bank_ref["spatialBytes"]),
                )
                issues.extend(validate_pack_spatial_bytes(sp_res.body, bank_ref))
            except _FetchFailure as fail:
                issues.append(fail.issue)

    return PackVerifyReport(
        ok=len(issues) == 0,
        target=manifest_url,
        mode="remote",
        pack_id=manifest["packId"],
        origins=origins,
        checked_profiles=tuple(checked_profiles),
        issues=tuple(issues),
    )
