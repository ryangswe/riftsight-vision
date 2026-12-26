# SPDX-License-Identifier: Apache-2.0
"""Compact binary spatial-patch index (``spatial.bin``): ``CVSPAT\\0\\x01`` and ``CVSPAT\\0\\x02``.

Layout, format version 1 (mirroring ``cardvision.core.bank_binary``)::

    bytes 0-7    magic: ASCII "CVSPAT", 0x00, format version 0x01
    bytes 8-11   H, unsigned 32-bit little-endian integer
    next H bytes UTF-8 JSON header object
    the rest     cardCount fixed-size card payloads, in ``cardIds`` order

Layout, format version 2 (``CVSPAT\\0\\x02`` — multi-scale contiguous per-card stride)::

    bytes 0-7    magic: ASCII "CVSPAT", 0x00, format version 0x02
    bytes 8-11   H, unsigned 32-bit little-endian integer
    next H bytes UTF-8 JSON header object with ``scales`` array
    the rest     cardCount contiguous fixed-stride card records; card ``i`` holds
                 ``scale_0[i] || scale_1[i] || ...`` so one HTTP 206 Range fetch retrieves
                 all scales of a candidate card.
"""

from __future__ import annotations

import json
import struct
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

from cardvision.core.bank import ART_VERSION_KEY
from cardvision.core.bank_binary import read_bank_file
from cardvision.core.catalog import Catalog
from cardvision.core.onnx import DEFAULT_PROVIDERS, create_session
from cardvision.core.preprocess import FULL128, preprocessor
from cardvision.spatial.model import SPATIAL_OUTPUT, resolve_spatial_output

MAGIC_PREFIX = b"CVSPAT\x00"
FORMAT_VERSION = 1
FORMAT_VERSION_V2 = 2
SUPPORTED_FORMAT_VERSIONS = (FORMAT_VERSION, FORMAT_VERSION_V2)
MAGIC = MAGIC_PREFIX + bytes([FORMAT_VERSION])
MAGIC_V2 = MAGIC_PREFIX + bytes([FORMAT_VERSION_V2])
SPATIAL_KIND = "spatial-index"
SUPPORTED_BITS = (1, 2, 8)
DEFAULT_BITS = 2
DEFAULT_Q2_THRESHOLD = 0.14
DEFAULT_DINOV2_Q2_THRESHOLD = 0.05
_HEADER_LENGTH = struct.Struct("<I")
_Q2_LEVELS = np.array([-3.0, -1.0, 1.0, 3.0], dtype=np.float32)

# Pre-allocation bounds mirroring browser/src/spatial/index.ts.
MAX_SPATIAL_HEADER_BYTES = 16 * 1024 * 1024
MAX_SPATIAL_CARDS = 250_000
MAX_SPATIAL_SCALES = 8
MAX_SPATIAL_GRID_SIDE = 64
MAX_SPATIAL_CHANNELS = 4096
MAX_SPATIAL_STRIDE = 1024 * 1024
MAX_SPATIAL_TOTAL_BYTES = 512 * 1024 * 1024


@dataclass(frozen=True)
class SpatialScaleSpec:
    """Configuration of one scale inside a ``CVSPAT\\0\\x02`` multi-scale spatial index."""

    grid_h: int
    grid_w: int
    bits: int = DEFAULT_BITS
    threshold: float = DEFAULT_Q2_THRESHOLD
    weight: float = 1.0


@dataclass(frozen=True)
class SpatialScale:
    """Decoded metadata and per-card byte slice for one scale of a ``SpatialIndex``."""

    grid_h: int
    grid_w: int
    channels: int
    bits: int
    threshold: float
    weight: float
    channel_median: np.ndarray | None
    offset: int
    stride: int


# Empirically measured multi-scale presets for ViT / DINOv2-Small (384-d patch tokens):
#   dinov2:         4x4 @ 2b + 8x8 @ 1b  (4,608 B/card; 6.6 MB / 1,432 cards; 69 KB / 15-cand Range)
#   dinov2-hq:      4x4 @ 2b + 16x16 @ 1b (13,824 B/card; 19.8 MB / 1,432 cards; 207 KB / 15-cand Range)
#   dinov2-compact: 8x8 @ 1b              (3,072 B/card; 4.4 MB / 1,432 cards; 46 KB / 15-cand Range)
SPATIAL_PRESETS: dict[str, tuple[SpatialScaleSpec, ...]] = {
    "dinov2": (
        SpatialScaleSpec(4, 4, bits=2, threshold=DEFAULT_DINOV2_Q2_THRESHOLD, weight=0.5),
        SpatialScaleSpec(8, 8, bits=1, threshold=DEFAULT_DINOV2_Q2_THRESHOLD, weight=0.5),
    ),
    "dinov2-hq": (
        SpatialScaleSpec(4, 4, bits=2, threshold=DEFAULT_DINOV2_Q2_THRESHOLD, weight=0.5),
        SpatialScaleSpec(16, 16, bits=1, threshold=DEFAULT_DINOV2_Q2_THRESHOLD, weight=0.5),
    ),
    "dinov2-compact": (
        SpatialScaleSpec(8, 8, bits=1, threshold=DEFAULT_DINOV2_Q2_THRESHOLD, weight=1.0),
    ),
}


def parse_scales_spec(spec: str) -> tuple[SpatialScaleSpec, ...]:
    """Parse ``"4x4:2:0.5:0.05,8x8:1:0.5"`` into validated ``SpatialScaleSpec`` items.

    Each comma-separated entry is ``HxW:BITS[:WEIGHT[:THRESHOLD]]``.
    """
    parts = [p.strip() for p in spec.split(",") if p.strip()]
    if not parts:
        raise ValueError("scales spec must name at least one scale (e.g. '4x4:2:0.5:0.05,8x8:1:0.5')")
    out: list[SpatialScaleSpec] = []
    for raw in parts:
        fields = raw.split(":")
        if len(fields) < 2 or len(fields) > 4:
            raise ValueError(f"invalid scale {raw!r}; expected HxW:BITS[:WEIGHT[:THRESHOLD]]")
        dims = fields[0].lower().split("x")
        if len(dims) != 2:
            raise ValueError(f"invalid scale grid {fields[0]!r}; expected HxW (e.g. 4x4)")
        grid_h, grid_w = int(dims[0]), int(dims[1])
        bits = int(fields[1])
        weight = float(fields[2]) if len(fields) >= 3 and fields[2] else 1.0
        threshold = float(fields[3]) if len(fields) >= 4 and fields[3] else DEFAULT_Q2_THRESHOLD
        if grid_h <= 0 or grid_w <= 0:
            raise ValueError(f"scale grid must be positive, got {grid_h}x{grid_w}")
        if bits not in SUPPORTED_BITS:
            raise ValueError(f"scale bits {bits!r} must be one of {SUPPORTED_BITS}")
        if not np.isfinite(weight) or weight <= 0:
            raise ValueError(f"scale weight must be positive, got {weight!r}")
        if not np.isfinite(threshold) or threshold <= 0:
            raise ValueError(f"scale threshold must be positive, got {threshold!r}")
        out.append(SpatialScaleSpec(grid_h=grid_h, grid_w=grid_w, bits=bits, threshold=threshold, weight=weight))
    return tuple(out)


def pool_spatial_cells(
    cells: np.ndarray,
    src_h: int,
    src_w: int,
    dst_h: int,
    dst_w: int,
) -> np.ndarray:
    """Average-pool L2-normalized ``(..., src_h*src_w, C)`` cells to ``(..., dst_h*dst_w, C)`` unit cells."""
    arr = np.asarray(cells, dtype=np.float32)
    if src_h == dst_h and src_w == dst_w:
        return arr
    if dst_h <= 0 or dst_w <= 0 or src_h % dst_h != 0 or src_w % dst_w != 0:
        raise ValueError(f"cannot pool spatial grid {src_h}x{src_w} evenly to {dst_h}x{dst_w}")
    step_h = src_h // dst_h
    step_w = src_w // dst_w
    lead = arr.shape[:-2]
    c = arr.shape[-1]
    reshaped = arr.reshape(*lead, dst_h, step_h, dst_w, step_w, c)
    pooled = reshaped.mean(axis=(-4, -2), dtype=np.float32).reshape(*lead, dst_h * dst_w, c)
    norms = np.linalg.norm(pooled, axis=-1, keepdims=True)
    return (pooled / np.maximum(norms, np.float32(1e-8))).astype(np.float32)


def is_spatial_index(body: bytes) -> bool:
    """Whether ``body`` begins with the ``CVSPAT\\0`` binary spatial-index magic."""
    return bytes(body[:len(MAGIC_PREFIX)]) == MAGIC_PREFIX


def bytes_per_card(grid_h: int, grid_w: int, channels: int, bits: int) -> int:
    """Exact payload byte count for one card."""
    if bits not in SUPPORTED_BITS:
        raise ValueError(f"unsupported spatial bits {bits!r}; expected one of {SUPPORTED_BITS}")
    total_vals = grid_h * grid_w * channels
    if (total_vals * bits) % 8 != 0:
        raise ValueError(f"grid {grid_h}x{grid_w} x {channels} channels at {bits} bits is not byte-aligned")
    return (total_vals * bits) // 8


def normalize_spatial_chw(features: np.ndarray) -> np.ndarray:
    """Convert ``(N, C, H, W)`` float32 feature maps into L2-normalized ``(N, H*W, C)`` cells."""
    arr = np.asarray(features, dtype=np.float32)
    if arr.ndim != 4:
        raise ValueError(f"expected 4D [N, C, H, W] spatial features, got shape {arr.shape}")
    n, c, h, w = arr.shape
    cells = np.ascontiguousarray(arr.transpose(0, 2, 3, 1)).reshape(n, h * w, c)
    norms = np.linalg.norm(cells, axis=-1, keepdims=True)
    return cells / np.maximum(norms, 1e-8)


def quantize_cards(
    cells: np.ndarray,
    *,
    bits: int = DEFAULT_BITS,
    threshold: float = DEFAULT_Q2_THRESHOLD,
    channel_median: np.ndarray | None = None,
) -> tuple[bytes, np.ndarray | None]:
    """Quantize L2-normalized ``(N, H*W, C)`` float32 cells into packed payload bytes.

    Returns ``(payload_bytes, channel_median_used)``.
    """
    arr = np.asarray(cells, dtype=np.float32)
    if arr.ndim != 3:
        raise ValueError(f"expected [N, P, C] cells, got shape {arr.shape}")
    n, p, c = arr.shape
    if bits == 2:
        if c % 4 != 0:
            raise ValueError(f"2-bit quantization requires channels divisible by 4, got {c}")
        codes = np.where(arr >= threshold, 3, np.where(arr >= 0.0, 2, np.where(arr >= -threshold, 1, 0))).astype(np.uint8)
        codes = codes.reshape(n, p, c // 4, 4)
        packed = (
            codes[..., 0]
            | (codes[..., 1] << 2)
            | (codes[..., 2] << 4)
            | (codes[..., 3] << 6)
        ).astype(np.uint8)
        return np.ascontiguousarray(packed).tobytes(), None
    if bits == 1:
        if c % 8 != 0:
            raise ValueError(f"1-bit quantization requires channels divisible by 8, got {c}")
        med = (
            np.median(arr.reshape(-1, c), axis=0).astype(np.float32)
            if channel_median is None
            else np.asarray(channel_median, dtype=np.float32)
        )
        packed = np.packbits((arr > med[None, None, :]).astype(np.uint8), axis=-1)
        return np.ascontiguousarray(packed).tobytes(), med
    if bits == 8:
        q = np.clip(np.round(arr * 127.0), -127.0, 127.0).astype(np.int8)
        return np.ascontiguousarray(q).tobytes(), None
    raise ValueError(f"unsupported spatial bits {bits!r}; expected one of {SUPPORTED_BITS}")


def decode_card(
    payload: bytes | memoryview,
    offset: int,
    *,
    grid_h: int,
    grid_w: int,
    channels: int,
    bits: int,
) -> np.ndarray:
    """Decode one card from packed bytes into L2-normalized ``(H*W, C)`` float32 cells."""
    p = grid_h * grid_w
    stride = bytes_per_card(grid_h, grid_w, channels, bits)
    chunk = memoryview(payload)[offset : offset + stride]
    if len(chunk) != stride:
        raise ValueError(f"card payload truncated: expected {stride} bytes, got {len(chunk)}")
    if bits == 2:
        raw = np.frombuffer(chunk, dtype=np.uint8).reshape(p, channels // 4)
        c0 = raw & 3
        c1 = (raw >> 2) & 3
        c2 = (raw >> 4) & 3
        c3 = (raw >> 6) & 3
        codes = np.stack((c0, c1, c2, c3), axis=-1).reshape(p, channels)
        vals = _Q2_LEVELS[codes]
    elif bits == 1:
        raw = np.frombuffer(chunk, dtype=np.uint8).reshape(p, channels // 8)
        unpacked = np.unpackbits(raw, axis=-1)
        vals = np.where(unpacked > 0, 1.0, -1.0).astype(np.float32)
    elif bits == 8:
        vals = np.frombuffer(chunk, dtype=np.int8).reshape(p, channels).astype(np.float32)
    else:
        raise ValueError(f"unsupported spatial bits {bits!r}")
    norms = np.linalg.norm(vals, axis=-1, keepdims=True)
    return vals / np.maximum(norms, 1e-8)


@dataclass(frozen=True)
class SpatialIndex:
    """A decoded ``spatial.bin`` index (format v1 single-scale or format v2 multi-scale)."""

    header: dict[str, Any]
    card_ids: tuple[str, ...]
    grid_h: int
    grid_w: int
    channels: int
    bits: int
    threshold: float
    channel_median: np.ndarray | None
    payload: bytes
    payload_offset: int
    art_versions: Mapping[str, str]
    format_version: int = FORMAT_VERSION
    scales: tuple[SpatialScale, ...] = ()

    @property
    def active_scales(self) -> tuple[SpatialScale, ...]:
        if self.scales:
            return self.scales
        v1_stride = bytes_per_card(self.grid_h, self.grid_w, self.channels, self.bits)
        return (
            SpatialScale(
                grid_h=self.grid_h,
                grid_w=self.grid_w,
                channels=self.channels,
                bits=self.bits,
                threshold=self.threshold,
                weight=1.0,
                channel_median=self.channel_median,
                offset=0,
                stride=v1_stride,
            ),
        )

    @property
    def stride(self) -> int:
        if self.scales:
            return sum(s.stride for s in self.scales)
        return bytes_per_card(self.grid_h, self.grid_w, self.channels, self.bits)

    @property
    def bank_sha256(self) -> str | None:
        val = self.header.get("bankSha256")
        return val if isinstance(val, str) else None

    def card_cells(self, position: int) -> np.ndarray:
        """L2-normalized ``(H*W, C)`` float32 spatial cells for card ``position`` (primary/last scale)."""
        sc = self.active_scales[-1]
        return decode_card(
            self.payload,
            position * self.stride + sc.offset,
            grid_h=sc.grid_h,
            grid_w=sc.grid_w,
            channels=sc.channels,
            bits=sc.bits,
        )

    def card_scale_cells(self, position: int, scale_index: int) -> np.ndarray:
        """L2-normalized ``(H*W, C)`` float32 spatial cells for one scale of card ``position``."""
        sc = self.active_scales[scale_index]
        return decode_card(
            self.payload,
            position * self.stride + sc.offset,
            grid_h=sc.grid_h,
            grid_w=sc.grid_w,
            channels=sc.channels,
            bits=sc.bits,
        )

    def card_bits_1(self, position: int) -> np.ndarray:
        """Raw packed 1-bit bytes ``(H*W, C//8)`` for card ``position`` (only when ``bits == 1``)."""
        if self.bits != 1:
            raise ValueError("card_bits_1 requires a 1-bit spatial index")
        sc = self.active_scales[-1]
        start = position * self.stride + sc.offset
        return np.frombuffer(self.payload, dtype=np.uint8, count=sc.stride, offset=start).reshape(
            sc.grid_h * sc.grid_w, sc.channels // 8
        )

    def card_scale_bits_1(self, position: int, scale_index: int) -> np.ndarray:
        """Raw packed 1-bit bytes ``(H*W, C//8)`` for one 1-bit scale of card ``position``."""
        sc = self.active_scales[scale_index]
        if sc.bits != 1:
            raise ValueError(f"card_scale_bits_1 requires a 1-bit scale (got {sc.bits}-bit)")
        start = position * self.stride + sc.offset
        return np.frombuffer(self.payload, dtype=np.uint8, count=sc.stride, offset=start).reshape(
            sc.grid_h * sc.grid_w, sc.channels // 8
        )


def spatial_card_byte_range(index: SpatialIndex, position: int) -> tuple[int, int]:
    """Inclusive-start, exclusive-end file byte offsets for HTTP Range fetching card ``position``."""
    if position < 0 or position >= len(index.card_ids):
        raise IndexError(f"card position {position} out of range (0..{len(index.card_ids) - 1})")
    start = index.payload_offset + position * index.stride
    return start, start + index.stride


def encode_spatial(
    card_ids: Sequence[str],
    cells: np.ndarray,
    *,
    grid: tuple[int, int],
    layer: str,
    model: str = "",
    preprocessing: Mapping[str, Any] | str = FULL128,
    bank_sha256: str | None = None,
    bits: int = DEFAULT_BITS,
    threshold: float = DEFAULT_Q2_THRESHOLD,
    art_versions: Sequence[str | None] | None = None,
) -> bytes:
    """Encode ``(N, H*W, C)`` L2-normalized spatial cells into ``spatial.bin`` bytes."""
    grid_h, grid_w = int(grid[0]), int(grid[1])
    arr = np.asarray(cells, dtype=np.float32)
    if arr.ndim != 3 or arr.shape[0] != len(card_ids) or arr.shape[1] != grid_h * grid_w:
        raise ValueError(f"cells shape {arr.shape} does not match {len(card_ids)} cards on {grid_h}x{grid_w}")
    channels = int(arr.shape[2])
    payload, med = quantize_cards(arr, bits=bits, threshold=threshold)
    header: dict[str, Any] = {
        "kind": SPATIAL_KIND,
        "version": FORMAT_VERSION,
        "bits": int(bits),
        "grid": [grid_h, grid_w],
        "channels": channels,
        "layer": layer,
        "model": model,
        "preprocessing": preprocessing,
        "threshold": float(threshold),
        "cardCount": len(card_ids),
        "cardIds": list(card_ids),
    }
    if bank_sha256 is not None:
        header["bankSha256"] = bank_sha256
    if med is not None:
        header["channelMedian"] = [round(float(x), 6) for x in med]
    if art_versions is not None and any(v is not None for v in art_versions):
        header["artVs"] = list(art_versions)
    header_bytes = json.dumps(header, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return MAGIC + _HEADER_LENGTH.pack(len(header_bytes)) + header_bytes + payload


def encode_spatial_v2(
    card_ids: Sequence[str],
    scale_cells: Sequence[tuple[SpatialScaleSpec, np.ndarray]],
    *,
    layer: str,
    model: str = "",
    preprocessing: Mapping[str, Any] | str = FULL128,
    bank_sha256: str | None = None,
    art_versions: Sequence[str | None] | None = None,
) -> bytes:
    """Encode multi-scale L2-normalized spatial cells into ``CVSPAT\\0\\x02`` bytes.

    Each card occupies one contiguous fixed-stride slice ``scale_0[i] || scale_1[i] || ...`` so
    HTTP 206 Range clients retrieve every scale for a candidate card in a single request.
    """
    if not scale_cells:
        raise ValueError("encode_spatial_v2 requires at least one scale")
    n_cards = len(card_ids)
    scale_headers: list[dict[str, Any]] = []
    per_scale_bytes: list[tuple[bytes, int]] = []
    for spec, raw_cells in scale_cells:
        arr = np.asarray(raw_cells, dtype=np.float32)
        if arr.ndim != 3 or arr.shape[0] != n_cards or arr.shape[1] != spec.grid_h * spec.grid_w:
            raise ValueError(
                f"scale {spec.grid_h}x{spec.grid_w}: cells shape {arr.shape} does not match {n_cards} cards"
            )
        if not np.isfinite(spec.weight) or spec.weight <= 0:
            raise ValueError(f"scale weight must be positive, got {spec.weight!r}")
        channels = int(arr.shape[2])
        payload_s, med = quantize_cards(arr, bits=spec.bits, threshold=spec.threshold)
        stride_s = bytes_per_card(spec.grid_h, spec.grid_w, channels, spec.bits)
        entry: dict[str, Any] = {
            "grid": [int(spec.grid_h), int(spec.grid_w)],
            "channels": channels,
            "bits": int(spec.bits),
            "threshold": float(spec.threshold),
            "weight": float(spec.weight),
        }
        if med is not None:
            entry["channelMedian"] = [round(float(x), 6) for x in med]
        scale_headers.append(entry)
        per_scale_bytes.append((payload_s, stride_s))

    # Interleave payloads per card: card i -> scale_0[i] || scale_1[i] || ...
    card_stride = sum(s for _, s in per_scale_bytes)
    payload = bytearray(n_cards * card_stride)
    dst = 0
    for i in range(n_cards):
        for buf_s, stride_s in per_scale_bytes:
            src0 = i * stride_s
            payload[dst : dst + stride_s] = buf_s[src0 : src0 + stride_s]
            dst += stride_s

    header: dict[str, Any] = {
        "kind": SPATIAL_KIND,
        "version": FORMAT_VERSION_V2,
        "scales": scale_headers,
        "layer": layer,
        "model": model,
        "preprocessing": preprocessing,
        "cardCount": n_cards,
        "cardIds": list(card_ids),
    }
    if bank_sha256 is not None:
        header["bankSha256"] = bank_sha256
    if art_versions is not None and any(v is not None for v in art_versions):
        header["artVs"] = list(art_versions)
    header_bytes = json.dumps(header, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return MAGIC_V2 + _HEADER_LENGTH.pack(len(header_bytes)) + header_bytes + bytes(payload)


def _parse_scale_entry(raw: Any, offset: int) -> SpatialScale:
    if not isinstance(raw, Mapping):
        raise ValueError("spatial index v2 scale entry must be an object")
    bits = raw.get("bits")
    if bits not in SUPPORTED_BITS or isinstance(bits, bool):
        raise ValueError(f"spatial index scale bits {bits!r} must be one of {SUPPORTED_BITS}")
    grid = raw.get("grid")
    if (
        not isinstance(grid, list)
        or len(grid) != 2
        or not all(isinstance(v, int) and not isinstance(v, bool) and v > 0 for v in grid)
    ):
        raise ValueError("spatial index scale grid must be [height, width] positive integers")
    grid_h, grid_w = int(grid[0]), int(grid[1])
    if grid_h > MAX_SPATIAL_GRID_SIDE or grid_w > MAX_SPATIAL_GRID_SIDE:
        raise ValueError(
            f"spatial index scale grid {grid_h}x{grid_w} exceeds maximum {MAX_SPATIAL_GRID_SIDE}x{MAX_SPATIAL_GRID_SIDE}"
        )
    channels = raw.get("channels")
    if not isinstance(channels, int) or isinstance(channels, bool) or channels <= 0 or channels > MAX_SPATIAL_CHANNELS:
        raise ValueError(f"spatial index scale channels must be an integer in 1..{MAX_SPATIAL_CHANNELS}")
    weight_raw = raw.get("weight", 1.0)
    if isinstance(weight_raw, bool) or not isinstance(weight_raw, (int, float)) or not np.isfinite(weight_raw) or float(weight_raw) <= 0:
        raise ValueError(f"spatial index scale weight must be a positive finite number, got {weight_raw!r}")
    med_raw = raw.get("channelMedian")
    channel_median: np.ndarray | None = None
    if med_raw is not None:
        if (
            not isinstance(med_raw, list)
            or len(med_raw) != channels
            or not all(not isinstance(v, bool) and isinstance(v, (int, float)) and np.isfinite(v) for v in med_raw)
        ):
            raise ValueError(f"spatial index scale channelMedian must be {channels} finite numbers")
        channel_median = np.array(med_raw, dtype=np.float32)
    threshold = float(raw.get("threshold", DEFAULT_Q2_THRESHOLD))
    stride = bytes_per_card(grid_h, grid_w, channels, int(bits))
    if stride > MAX_SPATIAL_STRIDE:
        raise ValueError(f"spatial index scale stride {stride} exceeds maximum {MAX_SPATIAL_STRIDE}")
    return SpatialScale(
        grid_h=grid_h,
        grid_w=grid_w,
        channels=channels,
        bits=int(bits),
        threshold=threshold,
        weight=float(weight_raw),
        channel_median=channel_median,
        offset=offset,
        stride=stride,
    )


def decode_spatial(body: bytes) -> SpatialIndex:
    """Decode and validate a ``spatial.bin`` binary payload (format v1 or v2)."""
    body = bytes(body)
    if not is_spatial_index(body):
        raise ValueError("not a spatial index: file does not start with CVSPAT")
    if len(body) < len(MAGIC) + _HEADER_LENGTH.size:
        raise ValueError("spatial index is truncated before its header length")
    fmt_ver = body[len(MAGIC_PREFIX)]
    if fmt_ver not in SUPPORTED_FORMAT_VERSIONS:
        raise ValueError(
            f"unsupported spatial index format version {fmt_ver} (expected one of {SUPPORTED_FORMAT_VERSIONS})"
        )
    (header_len,) = _HEADER_LENGTH.unpack_from(body, len(MAGIC))
    start = len(MAGIC) + _HEADER_LENGTH.size
    if header_len > MAX_SPATIAL_HEADER_BYTES:
        raise ValueError(f"spatial index header length {header_len} exceeds maximum {MAX_SPATIAL_HEADER_BYTES}")
    if len(body) - start < header_len:
        raise ValueError("spatial index is truncated inside its header")
    try:
        header = json.loads(body[start : start + header_len].decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise ValueError("spatial index header is not valid UTF-8 JSON") from None
    if not isinstance(header, dict) or header.get("kind") != SPATIAL_KIND:
        raise ValueError(f"spatial index header is not a {SPATIAL_KIND!r} document")
    card_ids = header.get("cardIds")
    if not isinstance(card_ids, list) or not all(isinstance(c, str) for c in card_ids):
        raise ValueError("spatial index header needs cardIds, a list of strings")
    if len(card_ids) > MAX_SPATIAL_CARDS:
        raise ValueError(f"spatial index has {len(card_ids)} cards, exceeding maximum {MAX_SPATIAL_CARDS}")
    if header.get("cardCount") != len(card_ids):
        raise ValueError(f"spatial index cardCount {header.get('cardCount')!r} != {len(card_ids)} cardIds")
    art_versions: dict[str, str] = {}
    if "artVs" in header:
        art_raw = header["artVs"]
        if not isinstance(art_raw, list) or len(art_raw) != len(card_ids):
            raise ValueError("spatial index artVs must match cardIds length")
        for cid, av in zip(card_ids, art_raw):
            if av is not None:
                art_versions[cid] = str(av)

    scales: list[SpatialScale] = []
    if fmt_ver == FORMAT_VERSION:
        bits = header.get("bits")
        if bits not in SUPPORTED_BITS or isinstance(bits, bool):
            raise ValueError(f"spatial index bits {bits!r} must be one of {SUPPORTED_BITS}")
        grid = header.get("grid")
        if (
            not isinstance(grid, list)
            or len(grid) != 2
            or not all(isinstance(v, int) and not isinstance(v, bool) and v > 0 for v in grid)
        ):
            raise ValueError("spatial index grid must be [height, width] positive integers")
        grid_h, grid_w = int(grid[0]), int(grid[1])
        if grid_h > MAX_SPATIAL_GRID_SIDE or grid_w > MAX_SPATIAL_GRID_SIDE:
            raise ValueError(
                f"spatial index grid {grid_h}x{grid_w} exceeds maximum {MAX_SPATIAL_GRID_SIDE}x{MAX_SPATIAL_GRID_SIDE}"
            )
        channels = header.get("channels")
        if not isinstance(channels, int) or isinstance(channels, bool) or channels <= 0 or channels > MAX_SPATIAL_CHANNELS:
            raise ValueError(f"spatial index channels must be an integer in 1..{MAX_SPATIAL_CHANNELS}")
        med_raw = header.get("channelMedian")
        channel_median: np.ndarray | None = None
        if med_raw is not None:
            if (
                not isinstance(med_raw, list)
                or len(med_raw) != channels
                or not all(not isinstance(v, bool) and isinstance(v, (int, float)) and np.isfinite(v) for v in med_raw)
            ):
                raise ValueError(f"spatial index channelMedian must be {channels} finite numbers")
            channel_median = np.array(med_raw, dtype=np.float32)
        threshold = float(header.get("threshold", DEFAULT_Q2_THRESHOLD))
        stride_s = bytes_per_card(grid_h, grid_w, channels, int(bits))
        if stride_s > MAX_SPATIAL_STRIDE:
            raise ValueError(f"spatial index stride {stride_s} exceeds maximum {MAX_SPATIAL_STRIDE}")
        scales.append(
            SpatialScale(
                grid_h=grid_h,
                grid_w=grid_w,
                channels=channels,
                bits=int(bits),
                threshold=threshold,
                weight=1.0,
                channel_median=channel_median,
                offset=0,
                stride=stride_s,
            )
        )
    else:
        raw_scales = header.get("scales")
        if not isinstance(raw_scales, list) or len(raw_scales) == 0 or len(raw_scales) > MAX_SPATIAL_SCALES:
            raise ValueError(f"spatial index v2 header needs 1..{MAX_SPATIAL_SCALES} scales")
        off = 0
        for raw_sc in raw_scales:
            sc = _parse_scale_entry(raw_sc, off)
            scales.append(sc)
            off += sc.stride

    payload_offset = start + header_len
    payload = body[payload_offset:]
    card_stride = sum(sc.stride for sc in scales)
    if card_stride > MAX_SPATIAL_STRIDE:
        raise ValueError(f"spatial index stride {card_stride} exceeds maximum {MAX_SPATIAL_STRIDE}")
    expected = len(card_ids) * card_stride
    if payload_offset + expected > MAX_SPATIAL_TOTAL_BYTES:
        raise ValueError(f"spatial index totalBytes {payload_offset + expected} exceeds maximum {MAX_SPATIAL_TOTAL_BYTES}")
    if len(payload) != expected:
        raise ValueError(f"spatial index payload has {len(payload)} bytes, expected {expected} for {len(card_ids)} cards")
    primary = scales[-1]
    return SpatialIndex(
        header=header,
        card_ids=tuple(card_ids),
        grid_h=primary.grid_h,
        grid_w=primary.grid_w,
        channels=primary.channels,
        bits=primary.bits,
        threshold=primary.threshold,
        channel_median=primary.channel_median,
        payload=payload,
        payload_offset=payload_offset,
        art_versions=art_versions,
        format_version=fmt_ver,
        scales=tuple(scales),
    )


def read_spatial_bytes(body: bytes) -> SpatialIndex:
    return decode_spatial(body)


def read_spatial_file(path: str | Path) -> SpatialIndex:
    p = Path(path)
    try:
        return decode_spatial(p.read_bytes())
    except ValueError as error:
        raise ValueError(f"{p.name}: {error}") from None


def bank_mismatch(index: SpatialIndex, bank_path: str | Path) -> str | None:
    """Why ``index`` does not match ``bank_path``, or ``None`` when they agree."""
    from cardvision.evaluate.config import file_sha256

    actual_sha = file_sha256(bank_path)
    if index.bank_sha256 is not None and index.bank_sha256 != actual_sha:
        return f"spatial index bankSha256 {index.bank_sha256[:12]} does not match {Path(bank_path).name} ({actual_sha[:12]})"
    doc = read_bank_file(bank_path)
    bank_ids = list(dict.fromkeys(entry["cardId"] for entry in doc["entries"]))
    missing = [cid for cid in bank_ids if cid not in set(index.card_ids)]
    if missing:
        return f"spatial index is missing {len(missing)} bank card(s), e.g. {missing[:3]}"
    return None


def _resolve_art_image(art_dir: Path, card_id: str, art_rel: str | None) -> Path | None:
    candidates: list[Path] = []
    if art_rel:
        candidates.append(art_dir / art_rel)
        candidates.append(art_dir / Path(art_rel).name)
    for ext in (".webp", ".png", ".jpg", ".jpeg"):
        candidates.append(art_dir / f"{card_id}{ext}")
    for cand in candidates:
        if cand.is_file():
            return cand
    return None


def build_spatial_index(
    model_path: str | Path,
    catalog: Catalog,
    art_dir: str | Path,
    *,
    bank_path: str | Path | None = None,
    bits: int = DEFAULT_BITS,
    threshold: float = DEFAULT_Q2_THRESHOLD,
    scales: Sequence[SpatialScaleSpec] | None = None,
    preset: str | None = None,
    contract: str | None = None,
    providers: Sequence[str] = DEFAULT_PROVIDERS,
    batch_size: int = 128,
    skip_missing_art: bool = False,
    progress: Callable[[int, int], None] | None = None,
) -> tuple[bytes, list[str]]:
    """Compute a ``spatial.bin`` index from card art using a spatial-enabled ONNX recognizer.

    Supports both CNN 4D ``spatial`` ``[B, C, H, W]`` and ViT 3D ``patch_tokens`` ``[B, S*S, C]``.
    Passing ``scales`` or ``preset`` writes a multi-scale ``CVSPAT\\0\\x02`` index; omitting both
    writes a single-scale ``CVSPAT\\0\\x01`` index for full backward compatibility.
    """
    from PIL import Image

    from cardvision.evaluate.config import file_sha256

    if scales is not None and preset is not None:
        raise ValueError("pass either scales or preset, not both")
    resolved_scales: tuple[SpatialScaleSpec, ...] | None = None
    if preset is not None:
        if preset not in SPATIAL_PRESETS:
            raise ValueError(f"unknown spatial preset {preset!r} (known: {sorted(SPATIAL_PRESETS)})")
        resolved_scales = SPATIAL_PRESETS[preset]
    elif scales is not None:
        resolved_scales = tuple(scales)

    session = create_session(model_path, providers=providers)
    spatial_name, layout, channels, grid_h, grid_w = resolve_spatial_output(session)
    in_name = session.get_inputs()[0].name

    if resolved_scales is not None:
        for sc in resolved_scales:
            if grid_h % sc.grid_h != 0 or grid_w % sc.grid_w != 0:
                raise ValueError(
                    f"scale {sc.grid_h}x{sc.grid_w} does not evenly divide model spatial grid {grid_h}x{grid_w}"
                )

    bank_sha256: str | None = None
    model_label = ""
    chosen_contract = FULL128 if contract is None else contract
    preprocessing: Any = chosen_contract
    art_versions_by_id: dict[str, str | None] = {}
    if bank_path is not None:
        bank_doc = read_bank_file(bank_path)
        bank_sha256 = file_sha256(bank_path)
        model_label = str(bank_doc.get("model", ""))
        preprocessing = bank_doc.get("preprocessing", chosen_contract)
        if contract is None:
            if isinstance(preprocessing, Mapping) and isinstance(preprocessing.get("id"), str):
                chosen_contract = preprocessing["id"]
            elif isinstance(preprocessing, str):
                chosen_contract = preprocessing
        card_order = list(dict.fromkeys(entry["cardId"] for entry in bank_doc["entries"]))
        for entry in bank_doc["entries"]:
            art_versions_by_id.setdefault(entry["cardId"], entry.get(ART_VERSION_KEY))
    else:
        card_order = [card.id for card in catalog.cards]

    art_map = {card.id: card.art for card in catalog.cards}
    art_root = Path(art_dir)
    prep = preprocessor(chosen_contract)
    kept_ids: list[str] = []
    art_vs: list[str | None] = []
    skipped: list[str] = []
    tensors: list[np.ndarray] = []

    for cid in card_order:
        img_path = _resolve_art_image(art_root, cid, art_map.get(cid))
        if img_path is None:
            if skip_missing_art and bank_path is None:
                skipped.append(cid)
                continue
            raise FileNotFoundError(f"card {cid!r}: image not found under {art_root}")
        rgb = np.asarray(Image.open(img_path).convert("RGB"), dtype=np.uint8)
        tensors.append(prep(rgb))
        kept_ids.append(cid)
        art_vs.append(art_versions_by_id.get(cid))

    if not kept_ids:
        raise ValueError("no cards to index")

    chunks: list[np.ndarray] = []
    total = len(tensors)
    for start in range(0, total, batch_size):
        batch = np.ascontiguousarray(np.stack(tensors[start : start + batch_size]))
        (raw_spatial,) = session.run([spatial_name], {in_name: batch})
        if layout == "npc":
            arr = np.asarray(raw_spatial, dtype=np.float32)
            norms = np.linalg.norm(arr, axis=-1, keepdims=True)
            chunks.append(arr / np.maximum(norms, np.float32(1e-8)))
        else:
            chunks.append(normalize_spatial_chw(raw_spatial))
        if progress is not None:
            progress(min(start + batch_size, total), total)

    cells = np.concatenate(chunks, axis=0)
    if resolved_scales is not None:
        scale_inputs = [
            (sc, pool_spatial_cells(cells, grid_h, grid_w, sc.grid_h, sc.grid_w))
            for sc in resolved_scales
        ]
        body = encode_spatial_v2(
            kept_ids,
            scale_inputs,
            layer=spatial_name,
            model=model_label,
            preprocessing=preprocessing,
            bank_sha256=bank_sha256,
            art_versions=art_vs,
        )
        return body, skipped

    body = encode_spatial(
        kept_ids,
        cells,
        grid=(grid_h, grid_w),
        layer=spatial_name,
        model=model_label,
        preprocessing=preprocessing,
        bank_sha256=bank_sha256,
        bits=bits,
        threshold=threshold,
        art_versions=art_vs,
    )
    return body, skipped
