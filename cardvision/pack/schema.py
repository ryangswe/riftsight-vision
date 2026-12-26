# SPDX-License-Identifier: Apache-2.0
"""TabletopCV Game Pack v1 (``tabletopcv-pack.json``) validator, security rules, and helpers.

Mirrors ``browser/src/pack.ts`` with identical validation rules, bounds, and machine-readable
error codes so Python CLI tooling and browser/extension runtimes agree 100% on every valid and
hostile pack.
"""

from __future__ import annotations

import hashlib
import ipaddress
import json
import math
import re
import unicodedata
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from importlib import resources
from typing import Any, Literal
from urllib.parse import urlsplit

from cardvision.core import bank_binary
from cardvision.core.bank import decode_bank
from cardvision.core.catalog import CatalogError, parse_catalog
from cardvision.spatial import index as spatial_index

PACK_SCHEMA_VERSION = 1
UNIVERSAL_MODEL_PROFILE = "universal-v0.20"

PACK_MAX_MANIFEST_BYTES = 256 * 1024        # 256 KiB
PACK_MAX_CATALOG_BYTES = 15 * 1024 * 1024   # 15 MiB
PACK_MAX_BANK_BYTES = 50 * 1024 * 1024      # 50 MiB
PACK_MAX_SPATIAL_BYTES = 40 * 1024 * 1024   # 40 MiB

PACK_LIMITS: dict[str, int] = {
    "manifestBytes": PACK_MAX_MANIFEST_BYTES,
    "catalogBytes": PACK_MAX_CATALOG_BYTES,
    "bankBytes": PACK_MAX_BANK_BYTES,
    "spatialBytes": PACK_MAX_SPATIAL_BYTES,
}

PACK_ACCEPT_TAU_MIN = 0.40
PACK_ACCEPT_TAU_MAX = 0.95
PACK_ACCEPT_DELTA_MIN = 0.01
PACK_ACCEPT_DELTA_MAX = 0.30

PACK_MAX_BANKS = 8
PACK_MAX_LANGUAGES = 16
PACK_MAX_STREAM_MATCHERS = 10
PACK_MIN_MATCHER_LENGTH = 4
PACK_MAX_MATCHER_LENGTH = 80
PACK_MAX_URL_LENGTH = 2048
PACK_MAX_HOMEPAGE_LENGTH = 512

PackErrorCode = Literal[
    "UNKNOWN_SCHEMA_VERSION",
    "INVALID_SCHEMA",
    "FORBIDDEN_FIELD",
    "PACK_ID_SPOOF",
    "XSS_MARKUP",
    "UNSAFE_URL",
    "PATH_TRAVERSAL",
    "MIXED_URL_PATH",
    "FORBIDDEN_ONNX_ASSET",
    "UNSUPPORTED_ART_MODE",
    "STREAM_MATCHER_LIMIT",
    "ACCEPT_BOUNDS",
    "DUPLICATE_MODEL_PROFILE",
    "UNKNOWN_MODEL_PROFILE",
    "BYTE_CAP_EXCEEDED",
    "BYTE_MISMATCH",
    "BAD_SHA256",
    "ALLOCATION_BOMB",
    "ASSET_MISMATCH",
    "CORS_MISSING",
    "FETCH_ERROR",
]

_PACK_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$")
_VERSION_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$")
_LANG_RE = re.compile(r"^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$")
_MODEL_PROFILE_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{1,63}$")
_LOCAL_BASENAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
_SCHEME_PREFIX_RE = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*:")
_DANGEROUS_SCHEME_RE = re.compile(r"^\s*(?:javascript|vbscript|data)\s*:", re.IGNORECASE)
_TEXT_DANGEROUS_URI_RE = re.compile(r"\b(?:javascript|vbscript|data)\s*:", re.IGNORECASE)
_REGEX_WRAPPER_RE = re.compile(r"^/.+/[gimsuyd]*$")
_CONTROL_OR_BIDI_RE = re.compile(r"[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]")
_HTML_ANGLE_RE = re.compile(r"[<>]")
_INT_LABEL_RE = re.compile(r"^(?:0[xX][0-9a-fA-F]+|0[0-7]*|[0-9]+)$")

RESERVED_PACK_IDS = frozenset({
    "tabletopcv",
    "cardvision",
    "default",
    "system",
    "builtin",
    "__proto__",
    "constructor",
    "prototype",
})

_BLOCKED_HOST_SUFFIXES = (
    ".localhost",
    ".local",
    ".localdomain",
    ".internal",
    ".home.arpa",
    ".lan",
)

_TOP_KEYS = frozenset({
    "schemaVersion",
    "packId",
    "displayName",
    "shortName",
    "version",
    "cardFormat",
    "languages",
    "catalog",
    "banks",
    "art",
    "streamMatchers",
    "homepage",
    "license",
})
_CATALOG_KEYS = frozenset({"url", "path", "sha256", "bytes", "cardCount"})
_BANK_KEYS = frozenset({
    "modelProfile",
    "recognizerId",
    "dim",
    "url",
    "path",
    "sha256",
    "bytes",
    "spatialUrl",
    "spatialPath",
    "spatialSha256",
    "spatialBytes",
    "acceptTau",
    "acceptDelta",
    "rotationRetry",
})
_ART_KEYS = frozenset({"mode"})
_MATCHER_KEYS = frozenset({"twitchCategories", "youtubeTitlePatterns"})


@dataclass(frozen=True)
class PackIssue:
    """One structured validation or verification error."""

    code: PackErrorCode
    path: str
    message: str

    def to_json(self) -> dict[str, str]:
        return {"code": self.code, "path": self.path, "message": self.message}


class PackError(ValueError):
    """Raised when a pack fails validation, build, or verification."""

    def __init__(self, issues: Sequence[PackIssue] | PackIssue) -> None:
        self.issues: tuple[PackIssue, ...] = (issues,) if isinstance(issues, PackIssue) else tuple(issues)
        super().__init__("; ".join(f"[{i.code}] {i.path}: {i.message}" for i in self.issues))


@dataclass(frozen=True)
class PackValidationResult:
    """Result of validating a Pack v1 manifest or asset."""

    ok: bool
    mode: Literal["remote", "local"] | None
    issues: tuple[PackIssue, ...]
    manifest: dict[str, Any] | None = None

    @property
    def codes(self) -> tuple[PackErrorCode, ...]:
        return tuple(i.code for i in self.issues)


def load_pack_schema() -> dict[str, Any]:
    """Load the packaged Draft 2020-12 JSON Schema for ``tabletopcv-pack.json``."""
    raw = resources.files("cardvision.pack").joinpath("pack_schema.json").read_text(encoding="utf-8")
    return json.loads(raw)


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_finite_number(value: Any) -> bool:
    return not isinstance(value, bool) and isinstance(value, (int, float)) and math.isfinite(float(value))


def clamp_pack_accept(tau: float, delta: float) -> tuple[float, float]:
    """Clamp accept thresholds to safe client bounds."""
    clamped_tau = min(PACK_ACCEPT_TAU_MAX, max(PACK_ACCEPT_TAU_MIN, float(tau)))
    clamped_delta = min(PACK_ACCEPT_DELTA_MAX, max(PACK_ACCEPT_DELTA_MIN, float(delta)))
    return clamped_tau, clamped_delta


def _text_xss_problem(text: str) -> str | None:
    if _CONTROL_OR_BIDI_RE.search(text):
        return "contains control or bidi override characters"
    if _HTML_ANGLE_RE.search(text):
        return "contains HTML markup characters (< or >)"
    if _TEXT_DANGEROUS_URI_RE.search(text):
        return "contains a forbidden script/data URI scheme"
    return None


def _is_numeric_ipv4_host(host: str) -> bool:
    parts = host.split(".")
    if not (1 <= len(parts) <= 4):
        return False
    return all(bool(_INT_LABEL_RE.match(part)) for part in parts)


def _raw_url_has_path_traversal(url: str) -> bool:
    # Inspect raw path BEFORE URL normalization strips `/../` segments.
    scheme_end = url.find("://")
    if scheme_end < 0:
        return False
    after_scheme = url[scheme_end + 3 :]
    slash = after_scheme.find("/")
    if slash < 0:
        return False
    raw_path = after_scheme[slash:]
    for sep in ("?", "#"):
        cut = raw_path.find(sep)
        if cut >= 0:
            raw_path = raw_path[:cut]
    if "\\" in raw_path or "%5c" in raw_path.lower():
        return True
    for seg in raw_path.split("/"):
        if not seg:
            continue
        decoded_dots = re.sub(r"%2e", ".", seg, flags=re.IGNORECASE)
        if decoded_dots in (".", "..") or "%2f" in seg.lower():
            return True
    return False


def validate_pack_https_url(
    url: Any,
    *,
    path: str,
    max_length: int = PACK_MAX_URL_LENGTH,
    forbid_onnx: bool = True,
) -> PackIssue | None:
    """Validate an HTTPS URL against SSRF, raw IPs, local hosts, XSS schemes, traversal, and .onnx."""
    if not isinstance(url, str) or not url:
        return PackIssue("INVALID_SCHEMA", path, "must be a non-empty string")
    if len(url) > max_length:
        return PackIssue("INVALID_SCHEMA", path, f"URL exceeds maximum length {max_length}")
    if _CONTROL_OR_BIDI_RE.search(url) or _HTML_ANGLE_RE.search(url):
        return PackIssue("XSS_MARKUP", path, "URL contains forbidden control or HTML characters")
    if _DANGEROUS_SCHEME_RE.match(url):
        return PackIssue("XSS_MARKUP", path, "forbidden script/data URI scheme")
    if url != url.strip() or "\\" in url:
        return PackIssue("UNSAFE_URL", path, "URL contains leading/trailing whitespace or backslashes")
    try:
        parsed = urlsplit(url)
    except ValueError:
        return PackIssue("UNSAFE_URL", path, "malformed URL")
    if parsed.scheme.lower() != "https":
        return PackIssue("UNSAFE_URL", path, f"URL must use https: (got {parsed.scheme!r})")
    if parsed.username is not None or parsed.password is not None:
        return PackIssue("UNSAFE_URL", path, "URL must not embed credentials")
    if not parsed.netloc or not parsed.hostname:
        return PackIssue("UNSAFE_URL", path, "URL must include a hostname")

    # Reject raw IPv6 brackets or colons in hostname.
    netloc_host = parsed.netloc.split("@", 1)[-1]
    if netloc_host.startswith("[") or ":" in parsed.hostname:
        return PackIssue("UNSAFE_URL", path, "raw IPv6 hosts are forbidden")

    host = parsed.hostname.lower().rstrip(".")
    if not host:
        return PackIssue("UNSAFE_URL", path, "URL hostname is empty")
    try:
        ipaddress.ip_address(host)
        return PackIssue("UNSAFE_URL", path, "raw IP literal hosts are forbidden")
    except ValueError:
        pass
    if _is_numeric_ipv4_host(host):
        return PackIssue("UNSAFE_URL", path, "numeric IPv4 hosts are forbidden")
    if host == "localhost" or "." not in host or any(host.endswith(suffix) for suffix in _BLOCKED_HOST_SUFFIXES):
        return PackIssue("UNSAFE_URL", path, f"local or single-label host {host!r} is forbidden")

    if _raw_url_has_path_traversal(url):
        return PackIssue("PATH_TRAVERSAL", path, "URL path contains traversal segments")

    if forbid_onnx and parsed.path.lower().endswith(".onnx"):
        return PackIssue("FORBIDDEN_ONNX_ASSET", path, "Mode A packs may not reference .onnx model URLs")
    return None


def validate_pack_local_path(value: Any, *, path: str, forbid_onnx: bool = True) -> PackIssue | None:
    """Validate a local pack file reference: flat relative basename only, zero traversal or schemes."""
    if not isinstance(value, str) or not value:
        return PackIssue("INVALID_SCHEMA", path, "must be a non-empty relative filename")
    if _CONTROL_OR_BIDI_RE.search(value) or _HTML_ANGLE_RE.search(value):
        return PackIssue("XSS_MARKUP", path, "path contains forbidden control or HTML characters")
    if value != value.strip():
        return PackIssue("PATH_TRAVERSAL", path, "path must not have leading or trailing whitespace")
    if _SCHEME_PREFIX_RE.match(value):
        return PackIssue("PATH_TRAVERSAL", path, "local path must not carry a URI scheme or drive prefix")
    lower = value.lower()
    if (
        "/" in value
        or "\\" in value
        or value in (".", "..")
        or value.startswith(".")
        or ".." in value
        or "%2e" in lower
        or "%2f" in lower
        or "%5c" in lower
    ):
        return PackIssue("PATH_TRAVERSAL", path, "local pack path must be a plain relative basename without directories or traversal")
    if not _LOCAL_BASENAME_RE.match(value):
        return PackIssue("PATH_TRAVERSAL", path, "local pack filename contains unsupported characters")
    if forbid_onnx and lower.endswith(".onnx"):
        return PackIssue("FORBIDDEN_ONNX_ASSET", path, "Mode A packs may not reference .onnx model files")
    return None


def _check_safe_text(value: Any, *, path: str, min_len: int, max_len: int) -> PackIssue | None:
    if not isinstance(value, str):
        return PackIssue("INVALID_SCHEMA", path, "must be a string")
    xss = _text_xss_problem(value)
    if xss is not None:
        return PackIssue("XSS_MARKUP", path, xss)
    stripped = value.strip()
    if len(stripped) < min_len:
        return PackIssue("INVALID_SCHEMA", path, f"must have at least {min_len} non-whitespace character(s)")
    if len(value) > max_len:
        return PackIssue("INVALID_SCHEMA", path, f"must have at most {max_len} characters")
    return None


def _check_unknown_keys(obj: Mapping[str, Any], allowed: frozenset[str], path: str, issues: list[PackIssue]) -> None:
    for key in sorted(set(obj) - allowed):
        where = f"{path}.{key}" if path else key
        issues.append(PackIssue("FORBIDDEN_FIELD", where, f"unknown or forbidden field {key!r}"))


def _validate_ref_pair(
    obj: Mapping[str, Any],
    *,
    url_key: str,
    path_key: str,
    prefix: str,
    issues: list[PackIssue],
) -> Literal["remote", "local"] | None:
    has_url = url_key in obj
    has_path = path_key in obj
    if has_url and has_path:
        issues.append(PackIssue("MIXED_URL_PATH", prefix, f"cannot specify both {url_key!r} and {path_key!r}"))
        return None
    if not has_url and not has_path:
        issues.append(PackIssue("INVALID_SCHEMA", prefix, f"must specify either {url_key!r} or {path_key!r}"))
        return None
    if has_url:
        err = validate_pack_https_url(obj[url_key], path=f"{prefix}.{url_key}")
        if err is not None:
            issues.append(err)
        return "remote"
    err = validate_pack_local_path(obj[path_key], path=f"{prefix}.{path_key}")
    if err is not None:
        issues.append(err)
    return "local"


def _validate_sha_and_bytes(
    obj: Mapping[str, Any],
    *,
    sha_key: str,
    bytes_key: str,
    max_bytes: int,
    prefix: str,
    issues: list[PackIssue],
) -> None:
    sha = obj.get(sha_key)
    if not isinstance(sha, str) or not _HEX64_RE.match(sha):
        issues.append(PackIssue("INVALID_SCHEMA", f"{prefix}.{sha_key}", "must be 64 lowercase hex characters"))
    size = obj.get(bytes_key)
    if not _is_int(size) or size <= 0:
        issues.append(PackIssue("INVALID_SCHEMA", f"{prefix}.{bytes_key}", "must be a positive integer"))
    elif size > max_bytes:
        issues.append(
            PackIssue("BYTE_CAP_EXCEEDED", f"{prefix}.{bytes_key}", f"declared {size} bytes exceeds hard cap {max_bytes}")
        )


def validate_pack_manifest(
    raw: Any,
    *,
    expected_pack_id: str | None = None,
    reserved_pack_ids: Iterable[str] | None = None,
    expected_mode: Literal["remote", "local"] | None = None,
    model_profile: str | None = None,
    allow_opt_in_art: bool = False,
) -> PackValidationResult:
    """Validate a parsed ``tabletopcv-pack.json`` object against Pack v1 schema and security rules."""
    issues: list[PackIssue] = []
    if not isinstance(raw, Mapping):
        return PackValidationResult(
            ok=False,
            mode=None,
            issues=(PackIssue("INVALID_SCHEMA", "manifest", "manifest must be a JSON object"),),
        )

    # 1. Schema version (checked first so unknown versions always report UNKNOWN_SCHEMA_VERSION).
    if "schemaVersion" not in raw:
        issues.append(PackIssue("INVALID_SCHEMA", "schemaVersion", 'missing required field "schemaVersion"'))
    elif not _is_int(raw["schemaVersion"]) or raw["schemaVersion"] != PACK_SCHEMA_VERSION:
        issues.append(
            PackIssue(
                "UNKNOWN_SCHEMA_VERSION",
                "schemaVersion",
                f"unsupported schemaVersion {raw['schemaVersion']!r} (expected {PACK_SCHEMA_VERSION})",
            )
        )

    # 2. Strict top-level allowlist (blocks `details`, `release`, etc.).
    _check_unknown_keys(raw, _TOP_KEYS, "", issues)

    # 3. packId + spoof checks.
    pack_id = raw.get("packId")
    extra_reserved = frozenset(reserved_pack_ids) if reserved_pack_ids is not None else frozenset()
    if not isinstance(pack_id, str):
        issues.append(PackIssue("INVALID_SCHEMA", "packId", "must be a string"))
    elif pack_id in RESERVED_PACK_IDS or pack_id.lower() in RESERVED_PACK_IDS:
        issues.append(PackIssue("PACK_ID_SPOOF", "packId", f"packId {pack_id!r} is reserved"))
    elif not _PACK_ID_RE.match(pack_id):
        issues.append(PackIssue("PACK_ID_SPOOF", "packId", f"packId {pack_id!r} must be a lowercase ASCII slug (2..64 chars)"))
    else:
        if expected_pack_id is not None and pack_id != expected_pack_id:
            issues.append(
                PackIssue("PACK_ID_SPOOF", "packId", f"packId {pack_id!r} does not match expected {expected_pack_id!r}")
            )
        if pack_id in extra_reserved:
            issues.append(PackIssue("PACK_ID_SPOOF", "packId", f"packId {pack_id!r} collides with a reserved/installed pack"))

    # 4. Human-facing plain text fields.
    for key, max_len in (("displayName", 80), ("shortName", 24), ("license", 80)):
        if key not in raw:
            issues.append(PackIssue("INVALID_SCHEMA", key, f'missing required field "{key}"'))
        else:
            err = _check_safe_text(raw[key], path=key, min_len=1, max_len=max_len)
            if err is not None:
                issues.append(err)

    version = raw.get("version")
    if not isinstance(version, str) or not _VERSION_RE.match(version):
        issues.append(PackIssue("INVALID_SCHEMA", "version", "must be a non-empty version token (max 40 chars)"))

    card_format = raw.get("cardFormat")
    if card_format not in ("standard", "japanese"):
        issues.append(PackIssue("INVALID_SCHEMA", "cardFormat", 'must be "standard" or "japanese"'))

    languages = raw.get("languages")
    if not isinstance(languages, list) or not (1 <= len(languages) <= PACK_MAX_LANGUAGES):
        issues.append(PackIssue("INVALID_SCHEMA", "languages", f"must be a list of 1..{PACK_MAX_LANGUAGES} language tags"))
    else:
        seen_langs: set[str] = set()
        for idx, lang in enumerate(languages):
            if not isinstance(lang, str) or not _LANG_RE.match(lang):
                issues.append(PackIssue("INVALID_SCHEMA", f"languages[{idx}]", f"invalid language tag {lang!r}"))
            elif lang in seen_langs:
                issues.append(PackIssue("INVALID_SCHEMA", f"languages[{idx}]", f"duplicate language tag {lang!r}"))
            else:
                seen_langs.add(lang)

    # 5. Homepage (https: or null).
    if "homepage" not in raw:
        issues.append(PackIssue("INVALID_SCHEMA", "homepage", 'missing required field "homepage" (https URL or null)'))
    elif raw["homepage"] is not None:
        err = validate_pack_https_url(
            raw["homepage"],
            path="homepage",
            max_length=PACK_MAX_HOMEPAGE_LENGTH,
            forbid_onnx=False,
        )
        if err is not None:
            issues.append(err)

    # 6. Catalog block.
    modes_seen: set[Literal["remote", "local"]] = set()
    catalog = raw.get("catalog")
    if not isinstance(catalog, Mapping):
        issues.append(PackIssue("INVALID_SCHEMA", "catalog", "must be an object"))
    else:
        _check_unknown_keys(catalog, _CATALOG_KEYS, "catalog", issues)
        cat_mode = _validate_ref_pair(catalog, url_key="url", path_key="path", prefix="catalog", issues=issues)
        if cat_mode is not None:
            modes_seen.add(cat_mode)
        _validate_sha_and_bytes(
            catalog,
            sha_key="sha256",
            bytes_key="bytes",
            max_bytes=PACK_MAX_CATALOG_BYTES,
            prefix="catalog",
            issues=issues,
        )
        if "cardCount" in catalog:
            cc = catalog["cardCount"]
            if not _is_int(cc) or cc < 1 or cc > bank_binary.MAX_BANK_ENTRIES:
                issues.append(
                    PackIssue("INVALID_SCHEMA", "catalog.cardCount", f"must be an integer in 1..{bank_binary.MAX_BANK_ENTRIES}")
                )

    # 7. Banks[] keyed by modelProfile.
    banks = raw.get("banks")
    seen_profiles: set[str] = set()
    if not isinstance(banks, list) or not (1 <= len(banks) <= PACK_MAX_BANKS):
        issues.append(PackIssue("INVALID_SCHEMA", "banks", f"must be a list of 1..{PACK_MAX_BANKS} bank entries"))
    else:
        for idx, bank in enumerate(banks):
            prefix = f"banks[{idx}]"
            if not isinstance(bank, Mapping):
                issues.append(PackIssue("INVALID_SCHEMA", prefix, "must be an object"))
                continue
            _check_unknown_keys(bank, _BANK_KEYS, prefix, issues)
            profile = bank.get("modelProfile")
            if not isinstance(profile, str) or not _MODEL_PROFILE_RE.match(profile):
                issues.append(PackIssue("INVALID_SCHEMA", f"{prefix}.modelProfile", "invalid modelProfile identifier"))
            elif profile in seen_profiles:
                issues.append(PackIssue("DUPLICATE_MODEL_PROFILE", f"{prefix}.modelProfile", f"duplicate modelProfile {profile!r}"))
            else:
                seen_profiles.add(profile)

            rec_id = bank.get("recognizerId")
            rec_err = _check_safe_text(rec_id, path=f"{prefix}.recognizerId", min_len=1, max_len=128)
            if rec_err is not None:
                issues.append(rec_err)
            elif isinstance(rec_id, str) and rec_id.lower().endswith(".onnx"):
                issues.append(
                    PackIssue("FORBIDDEN_ONNX_ASSET", f"{prefix}.recognizerId", "recognizerId must be a model id, not an .onnx path")
                )

            dim = bank.get("dim")
            if not _is_int(dim) or dim < 1 or dim > bank_binary.MAX_BANK_DIM:
                issues.append(PackIssue("INVALID_SCHEMA", f"{prefix}.dim", f"must be an integer in 1..{bank_binary.MAX_BANK_DIM}"))

            bank_mode = _validate_ref_pair(bank, url_key="url", path_key="path", prefix=prefix, issues=issues)
            if bank_mode is not None:
                modes_seen.add(bank_mode)
            _validate_sha_and_bytes(
                bank,
                sha_key="sha256",
                bytes_key="bytes",
                max_bytes=PACK_MAX_BANK_BYTES,
                prefix=prefix,
                issues=issues,
            )

            spatial_keys_present = {k for k in ("spatialUrl", "spatialPath", "spatialSha256", "spatialBytes") if k in bank}
            if spatial_keys_present:
                sp_mode = _validate_ref_pair(
                    bank,
                    url_key="spatialUrl",
                    path_key="spatialPath",
                    prefix=prefix,
                    issues=issues,
                )
                if sp_mode is not None:
                    modes_seen.add(sp_mode)
                _validate_sha_and_bytes(
                    bank,
                    sha_key="spatialSha256",
                    bytes_key="spatialBytes",
                    max_bytes=PACK_MAX_SPATIAL_BYTES,
                    prefix=prefix,
                    issues=issues,
                )

            tau = bank.get("acceptTau")
            if not _is_finite_number(tau):
                issues.append(PackIssue("INVALID_SCHEMA", f"{prefix}.acceptTau", "must be a finite number"))
            elif not (PACK_ACCEPT_TAU_MIN <= float(tau) <= PACK_ACCEPT_TAU_MAX):
                issues.append(
                    PackIssue(
                        "ACCEPT_BOUNDS",
                        f"{prefix}.acceptTau",
                        f"acceptTau {tau} is outside safe bounds [{PACK_ACCEPT_TAU_MIN}, {PACK_ACCEPT_TAU_MAX}]",
                    )
                )

            delta = bank.get("acceptDelta")
            if not _is_finite_number(delta):
                issues.append(PackIssue("INVALID_SCHEMA", f"{prefix}.acceptDelta", "must be a finite number"))
            elif not (PACK_ACCEPT_DELTA_MIN <= float(delta) <= PACK_ACCEPT_DELTA_MAX):
                issues.append(
                    PackIssue(
                        "ACCEPT_BOUNDS",
                        f"{prefix}.acceptDelta",
                        f"acceptDelta {delta} is outside safe bounds [{PACK_ACCEPT_DELTA_MIN}, {PACK_ACCEPT_DELTA_MAX}]",
                    )
                )

            if "rotationRetry" in bank and not isinstance(bank["rotationRetry"], bool):
                issues.append(PackIssue("INVALID_SCHEMA", f"{prefix}.rotationRetry", "must be a boolean"))

    if len(modes_seen) > 1:
        issues.append(
            PackIssue("MIXED_URL_PATH", "manifest", "pack cannot mix remote HTTPS urls and local relative paths")
        )
    pack_mode: Literal["remote", "local"] | None = next(iter(modes_seen)) if len(modes_seen) == 1 else None
    if expected_mode is not None and pack_mode is not None and pack_mode != expected_mode:
        issues.append(
            PackIssue("MIXED_URL_PATH", "manifest", f"expected {expected_mode} pack references, got {pack_mode}")
        )

    # 8. Art block (namesOnly only in v1 unless explicit opt-in flag).
    art = raw.get("art")
    if not isinstance(art, Mapping):
        issues.append(PackIssue("INVALID_SCHEMA", "art", "must be an object"))
    else:
        _check_unknown_keys(art, _ART_KEYS, "art", issues)
        art_mode = art.get("mode")
        if not isinstance(art_mode, str):
            issues.append(PackIssue("INVALID_SCHEMA", "art.mode", "must be a string"))
        elif art_mode != "namesOnly":
            if not (allow_opt_in_art and art_mode == "optIn"):
                issues.append(
                    PackIssue(
                        "UNSUPPORTED_ART_MODE",
                        "art.mode",
                        f'art.mode {art_mode!r} is not allowed in v1 (expected "namesOnly")',
                    )
                )

    # 9. Stream matchers (<= 10 total, min length >= 4, NFKC + casefold plain substring only, no priority).
    matchers = raw.get("streamMatchers")
    if not isinstance(matchers, Mapping):
        issues.append(PackIssue("INVALID_SCHEMA", "streamMatchers", "must be an object"))
    else:
        _check_unknown_keys(matchers, _MATCHER_KEYS, "streamMatchers", issues)
        total_patterns = 0
        for field_name in ("twitchCategories", "youtubeTitlePatterns"):
            arr = matchers.get(field_name)
            if not isinstance(arr, list):
                issues.append(PackIssue("INVALID_SCHEMA", f"streamMatchers.{field_name}", "must be a list of strings"))
                continue
            total_patterns += len(arr)
            if len(arr) > PACK_MAX_STREAM_MATCHERS:
                issues.append(
                    PackIssue(
                        "STREAM_MATCHER_LIMIT",
                        f"streamMatchers.{field_name}",
                        f"at most {PACK_MAX_STREAM_MATCHERS} patterns allowed (got {len(arr)})",
                    )
                )
            seen_folded: set[str] = set()
            for idx, item in enumerate(arr):
                where = f"streamMatchers.{field_name}[{idx}]"
                if not isinstance(item, str):
                    issues.append(PackIssue("INVALID_SCHEMA", where, "pattern must be a string"))
                    continue
                xss = _text_xss_problem(item)
                if xss is not None:
                    issues.append(PackIssue("XSS_MARKUP", where, xss))
                    continue
                norm = unicodedata.normalize("NFKC", item).strip()
                if len(norm) < PACK_MIN_MATCHER_LENGTH:
                    issues.append(
                        PackIssue(
                            "STREAM_MATCHER_LIMIT",
                            where,
                            f"pattern must have at least {PACK_MIN_MATCHER_LENGTH} characters after NFKC normalization",
                        )
                    )
                    continue
                if len(norm) > PACK_MAX_MATCHER_LENGTH:
                    issues.append(
                        PackIssue(
                            "STREAM_MATCHER_LIMIT",
                            where,
                            f"pattern exceeds maximum length {PACK_MAX_MATCHER_LENGTH}",
                        )
                    )
                    continue
                if _REGEX_WRAPPER_RE.match(norm):
                    issues.append(
                        PackIssue("STREAM_MATCHER_LIMIT", where, "RegEx syntax is not allowed; use plain substring text")
                    )
                    continue
                folded = norm.casefold()
                if folded in seen_folded:
                    issues.append(PackIssue("STREAM_MATCHER_LIMIT", where, f"duplicate pattern {item!r}"))
                else:
                    seen_folded.add(folded)
        if total_patterns > PACK_MAX_STREAM_MATCHERS:
            issues.append(
                PackIssue(
                    "STREAM_MATCHER_LIMIT",
                    "streamMatchers",
                    f"combined stream matchers ({total_patterns}) exceed limit {PACK_MAX_STREAM_MATCHERS}",
                )
            )

    # 10. Optional requested modelProfile check.
    if model_profile is not None and isinstance(banks, list) and model_profile not in seen_profiles:
        avail = ", ".join(sorted(seen_profiles)) or "none"
        issues.append(
            PackIssue(
                "UNKNOWN_MODEL_PROFILE",
                "banks",
                f"pack has no bank for modelProfile {model_profile!r} (available: {avail})",
            )
        )

    return PackValidationResult(
        ok=len(issues) == 0,
        mode=pack_mode,
        issues=tuple(issues),
        manifest=dict(raw) if len(issues) == 0 else None,
    )


def select_pack_bank(manifest: Mapping[str, Any], model_profile: str) -> dict[str, Any]:
    """Return the bank entry matching ``model_profile``, or raise ``PackError(UNKNOWN_MODEL_PROFILE)``."""
    for entry in manifest.get("banks", ()):
        if isinstance(entry, Mapping) and entry.get("modelProfile") == model_profile:
            return dict(entry)
    avail = ", ".join(
        sorted(str(e.get("modelProfile")) for e in manifest.get("banks", ()) if isinstance(e, Mapping))
    ) or "none"
    raise PackError(
        PackIssue(
            "UNKNOWN_MODEL_PROFILE",
            "banks",
            f"pack has no bank for modelProfile {model_profile!r} (available: {avail})",
        )
    )


def pack_origins(manifest: Mapping[str, Any]) -> tuple[str, ...]:
    """Return every distinct ``https://host[:port]`` asset origin referenced by a Pack v1 manifest.

    Does not include ``homepage`` (which is informational, never fetched). Local folder packs return ``()``.
    """
    origins: list[str] = []
    seen: set[str] = set()

    def _add(url: Any) -> None:
        if not isinstance(url, str) or not url:
            return
        parsed = urlsplit(url)
        if parsed.scheme.lower() != "https" or not parsed.netloc:
            return
        origin = f"https://{parsed.netloc.lower()}"
        if origin not in seen:
            seen.add(origin)
            origins.append(origin)

    catalog = manifest.get("catalog")
    if isinstance(catalog, Mapping):
        _add(catalog.get("url"))
    for bank in manifest.get("banks", ()):
        if isinstance(bank, Mapping):
            _add(bank.get("url"))
            _add(bank.get("spatialUrl"))
    return tuple(origins)


def match_stream_title(
    matchers: Mapping[str, Sequence[str]],
    *,
    twitch_category: str | None = None,
    youtube_title: str | None = None,
) -> bool:
    """Deterministic NFKC + casefold plain substring match (zero RegEx)."""
    if twitch_category is not None:
        hay = unicodedata.normalize("NFKC", twitch_category).casefold()
        for pat in matchers.get("twitchCategories", ()):
            needle = unicodedata.normalize("NFKC", pat).strip().casefold()
            if len(needle) >= PACK_MIN_MATCHER_LENGTH and needle in hay:
                return True
    if youtube_title is not None:
        hay = unicodedata.normalize("NFKC", youtube_title).casefold()
        for pat in matchers.get("youtubeTitlePatterns", ()):
            needle = unicodedata.normalize("NFKC", pat).strip().casefold()
            if len(needle) >= PACK_MIN_MATCHER_LENGTH and needle in hay:
                return True
    return False


def _verify_size_and_hash(
    data: bytes,
    *,
    expected_bytes: int,
    expected_sha256: str,
    max_bytes: int,
    path: str,
) -> list[PackIssue]:
    issues: list[PackIssue] = []
    if len(data) > max_bytes:
        issues.append(PackIssue("BYTE_CAP_EXCEEDED", path, f"{len(data)} bytes exceeds hard cap {max_bytes}"))
        return issues
    if len(data) != expected_bytes:
        issues.append(PackIssue("BYTE_MISMATCH", path, f"got {len(data)} bytes, manifest declares {expected_bytes}"))
        return issues
    actual_sha = hashlib.sha256(data).hexdigest()
    if actual_sha != expected_sha256:
        issues.append(PackIssue("BAD_SHA256", path, f"sha256 {actual_sha} does not match manifest {expected_sha256}"))
        return issues
    return issues


def validate_pack_catalog(
    data: bytes,
    catalog_ref: Mapping[str, Any],
) -> tuple[list[PackIssue], list[str] | None]:
    """Verify catalog bytes (cap, size, SHA-256, catalog schema, card text XSS checks)."""
    issues = _verify_size_and_hash(
        data,
        expected_bytes=int(catalog_ref["bytes"]),
        expected_sha256=str(catalog_ref["sha256"]),
        max_bytes=PACK_MAX_CATALOG_BYTES,
        path="catalog",
    )
    if issues:
        return issues, None
    try:
        raw = json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        return [PackIssue("ASSET_MISMATCH", "catalog", f"catalog is not valid UTF-8 JSON: {exc}")], None
    try:
        catalog = parse_catalog(raw, source="catalog.json")
    except CatalogError as exc:
        return [PackIssue("ASSET_MISMATCH", "catalog", f"invalid catalog: {exc}")], None

    declared_count = catalog_ref.get("cardCount")
    if declared_count is not None and len(catalog.cards) != declared_count:
        issues.append(
            PackIssue("ASSET_MISMATCH", "catalog.cardCount", f"catalog has {len(catalog.cards)} cards, manifest declares {declared_count}")
        )

    card_ids: list[str] = []
    for idx, card in enumerate(catalog.cards):
        id_xss = _text_xss_problem(card.id)
        if id_xss is not None:
            issues.append(PackIssue("XSS_MARKUP", f"catalog.cards[{idx}].id", id_xss))
        name_xss = _text_xss_problem(card.name)
        if name_xss is not None:
            issues.append(PackIssue("XSS_MARKUP", f"catalog.cards[{idx}].name", name_xss))
        card_ids.append(card.id)
    return issues, (card_ids if not issues else None)


def validate_pack_bank_bytes(
    data: bytes,
    bank_ref: Mapping[str, Any],
    *,
    catalog_card_ids: Iterable[str] | None = None,
) -> list[PackIssue]:
    """Verify bank bytes (cap, size, SHA-256, pre-allocation binary header checks, dim/model parity)."""
    issues = _verify_size_and_hash(
        data,
        expected_bytes=int(bank_ref["bytes"]),
        expected_sha256=str(bank_ref["sha256"]),
        max_bytes=PACK_MAX_BANK_BYTES,
        path="bank",
    )
    if issues:
        return issues

    if bank_binary.is_binary_bank(data):
        try:
            doc = bank_binary.decode(data)
        except ValueError as exc:
            return [PackIssue("ALLOCATION_BOMB", "bank", f"binary bank rejected: {exc}")]
        try:
            bank_card_ids, matrix = decode_bank(doc)
        except ValueError as exc:
            return [PackIssue("ASSET_MISMATCH", "bank", f"bank vectors invalid: {exc}")]
    else:
        try:
            doc = json.loads(data.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            return [PackIssue("ASSET_MISMATCH", "bank", f"bank is neither binary CVBANK nor valid JSON: {exc}")]
        if not isinstance(doc, Mapping) or doc.get("kind") != bank_binary.BANK_KIND:
            return [PackIssue("ASSET_MISMATCH", "bank", "JSON bank has wrong kind")]
        dim_raw = doc.get("dim")
        entries_raw = doc.get("entries")
        if (
            not _is_int(dim_raw)
            or dim_raw <= 0
            or dim_raw > bank_binary.MAX_BANK_DIM
            or not isinstance(entries_raw, list)
            or len(entries_raw) == 0
            or len(entries_raw) > bank_binary.MAX_BANK_ENTRIES
        ):
            return [PackIssue("ALLOCATION_BOMB", "bank", "JSON bank exceeds pre-allocation bounds")]
        try:
            bank_card_ids, matrix = decode_bank(doc)
        except ValueError as exc:
            return [PackIssue("ASSET_MISMATCH", "bank", f"JSON bank invalid: {exc}")]

    bank_dim = int(matrix.shape[1]) if matrix.ndim == 2 and matrix.shape[0] > 0 else int(doc.get("dim", 0))
    expected_dim = int(bank_ref["dim"])
    if bank_dim != expected_dim or int(doc.get("dim", 0)) != expected_dim:
        issues.append(PackIssue("ASSET_MISMATCH", "bank.dim", f"bank dim {bank_dim} != manifest {expected_dim}"))
    expected_rec = str(bank_ref["recognizerId"])
    if doc.get("model") != expected_rec:
        issues.append(
            PackIssue("ASSET_MISMATCH", "bank.recognizerId", f"bank model {doc.get('model')!r} != manifest {expected_rec!r}")
        )
    if catalog_card_ids is not None:
        cat_set = set(catalog_card_ids)
        missing = [cid for cid in bank_card_ids if cid not in cat_set]
        if missing:
            issues.append(
                PackIssue("ASSET_MISMATCH", "bank", f"{len(set(missing))} bank card id(s) missing from catalog (e.g. {missing[0]!r})")
            )
    return issues


def validate_pack_spatial_bytes(
    data: bytes,
    bank_ref: Mapping[str, Any],
) -> list[PackIssue]:
    """Verify spatial.bin bytes (cap, size, SHA-256, pre-allocation header bounds, bankSha256 binding)."""
    issues = _verify_size_and_hash(
        data,
        expected_bytes=int(bank_ref["spatialBytes"]),
        expected_sha256=str(bank_ref["spatialSha256"]),
        max_bytes=PACK_MAX_SPATIAL_BYTES,
        path="spatial",
    )
    if issues:
        return issues
    try:
        parsed = spatial_index.decode_spatial(data)
    except ValueError as exc:
        return [PackIssue("ALLOCATION_BOMB", "spatial", f"spatial index rejected: {exc}")]
    bank_sha = parsed.header.get("bankSha256")
    if isinstance(bank_sha, str) and bank_sha != bank_ref["sha256"]:
        issues.append(
            PackIssue(
                "ASSET_MISMATCH",
                "spatial.bankSha256",
                f"spatial bankSha256 {bank_sha[:12]} does not match bank {str(bank_ref['sha256'])[:12]}",
            )
        )
    return issues
