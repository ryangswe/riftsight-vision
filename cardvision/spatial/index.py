# SPDX-License-Identifier: Apache-2.0
"""Compact binary spatial-patch index (``spatial.bin``): ``CVSPAT\\0\\x01``.

Layout, format version 1 (mirroring ``cardvision.core.bank_binary``)::

    bytes 0-7    magic: ASCII "CVSPAT", 0x00, format version 0x01
    bytes 8-11   H, unsigned 32-bit little-endian integer
    next H bytes UTF-8 JSON header object
    the rest     cardCount fixed-size card payloads, in ``cardIds`` order

Each card payload holds ``H * W`` spatial cells of ``C`` channels quantized to ``bits`` bits per
channel (default ``bits=2``, symmetric 4-level ``{-3, -1, +1, +3}`` at ``threshold=0.14``: 768 bytes
per card for ``8x8x48`` = 1.12 MiB for 1,534 cards; ``bits=1`` is 384 bytes/card; ``bits=8`` is
3,072 bytes/card). Because every card has a fixed byte stride, remote clients can either download
the compact file whole or HTTP Range-fetch individual candidate cards at ``payload_start + i * stride``.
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
from cardvision.spatial.model import SPATIAL_OUTPUT

MAGIC_PREFIX = b"CVSPAT\x00"
FORMAT_VERSION = 1
MAGIC = MAGIC_PREFIX + bytes([FORMAT_VERSION])
SPATIAL_KIND = "spatial-index"
SUPPORTED_BITS = (1, 2, 8)
DEFAULT_BITS = 2
DEFAULT_Q2_THRESHOLD = 0.14
_HEADER_LENGTH = struct.Struct("<I")
_Q2_LEVELS = np.array([-3.0, -1.0, 1.0, 3.0], dtype=np.float32)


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
    """A decoded ``spatial.bin`` index holding compact quantized spatial feature maps."""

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

    @property
    def stride(self) -> int:
        return bytes_per_card(self.grid_h, self.grid_w, self.channels, self.bits)

    @property
    def bank_sha256(self) -> str | None:
        val = self.header.get("bankSha256")
        return val if isinstance(val, str) else None

    def card_cells(self, position: int) -> np.ndarray:
        """L2-normalized ``(H*W, C)`` float32 spatial cells for card ``position``."""
        return decode_card(
            self.payload,
            position * self.stride,
            grid_h=self.grid_h,
            grid_w=self.grid_w,
            channels=self.channels,
            bits=self.bits,
        )

    def card_bits_1(self, position: int) -> np.ndarray:
        """Raw packed 1-bit bytes ``(H*W, C//8)`` for card ``position`` (only when ``bits == 1``)."""
        if self.bits != 1:
            raise ValueError("card_bits_1 requires a 1-bit spatial index")
        start = position * self.stride
        return np.frombuffer(self.payload, dtype=np.uint8, count=self.stride, offset=start).reshape(
            self.grid_h * self.grid_w, self.channels // 8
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


def decode_spatial(body: bytes) -> SpatialIndex:
    """Decode and validate a ``spatial.bin`` binary payload."""
    body = bytes(body)
    if not is_spatial_index(body):
        raise ValueError("not a spatial index: file does not start with CVSPAT")
    if len(body) < len(MAGIC) + _HEADER_LENGTH.size:
        raise ValueError("spatial index is truncated before its header length")
    if body[len(MAGIC_PREFIX)] != FORMAT_VERSION:
        raise ValueError(f"unsupported spatial index format version {body[len(MAGIC_PREFIX)]} (expected {FORMAT_VERSION})")
    (header_len,) = _HEADER_LENGTH.unpack_from(body, len(MAGIC))
    start = len(MAGIC) + _HEADER_LENGTH.size
    if len(body) < start + header_len:
        raise ValueError("spatial index is truncated inside its header")
    try:
        header = json.loads(body[start : start + header_len].decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise ValueError("spatial index header is not valid UTF-8 JSON") from None
    if not isinstance(header, dict) or header.get("kind") != SPATIAL_KIND:
        raise ValueError(f"spatial index header is not a {SPATIAL_KIND!r} document")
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
    channels = header.get("channels")
    if not isinstance(channels, int) or isinstance(channels, bool) or channels <= 0:
        raise ValueError("spatial index channels must be a positive integer")
    card_ids = header.get("cardIds")
    if not isinstance(card_ids, list) or not all(isinstance(c, str) for c in card_ids):
        raise ValueError("spatial index header needs cardIds, a list of strings")
    if header.get("cardCount") != len(card_ids):
        raise ValueError(f"spatial index cardCount {header.get('cardCount')!r} != {len(card_ids)} cardIds")
    med_raw = header.get("channelMedian")
    channel_median: np.ndarray | None = None
    if med_raw is not None:
        if not isinstance(med_raw, list) or len(med_raw) != channels:
            raise ValueError(f"spatial index channelMedian must have length {channels}")
        channel_median = np.array(med_raw, dtype=np.float32)
    art_versions: dict[str, str] = {}
    if "artVs" in header:
        art_raw = header["artVs"]
        if not isinstance(art_raw, list) or len(art_raw) != len(card_ids):
            raise ValueError("spatial index artVs must match cardIds length")
        for cid, av in zip(card_ids, art_raw):
            if av is not None:
                art_versions[cid] = str(av)
    payload_offset = start + header_len
    payload = body[payload_offset:]
    expected = len(card_ids) * bytes_per_card(grid_h, grid_w, channels, bits)
    if len(payload) != expected:
        raise ValueError(f"spatial index payload has {len(payload)} bytes, expected {expected} for {len(card_ids)} cards")
    threshold = float(header.get("threshold", DEFAULT_Q2_THRESHOLD))
    return SpatialIndex(
        header=header,
        card_ids=tuple(card_ids),
        grid_h=grid_h,
        grid_w=grid_w,
        channels=channels,
        bits=int(bits),
        threshold=threshold,
        channel_median=channel_median,
        payload=payload,
        payload_offset=payload_offset,
        art_versions=art_versions,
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
    contract: str = FULL128,
    providers: Sequence[str] = DEFAULT_PROVIDERS,
    batch_size: int = 128,
    skip_missing_art: bool = False,
    progress: Callable[[int, int], None] | None = None,
) -> tuple[bytes, list[str]]:
    """Compute a ``spatial.bin`` index from card art using a spatial-enabled ONNX recognizer."""
    from PIL import Image

    from cardvision.evaluate.config import file_sha256

    session = create_session(model_path, providers=providers)
    out_names = [o.name for o in session.get_outputs()]
    if SPATIAL_OUTPUT not in out_names:
        raise ValueError(
            f"{Path(model_path).name} has no {SPATIAL_OUTPUT!r} output (outputs: {out_names}); "
            "pass --model-out to expose it automatically"
        )
    spatial_out = next(o for o in session.get_outputs() if o.name == SPATIAL_OUTPUT)
    shape = spatial_out.shape
    if len(shape) != 4 or not all(isinstance(d, int) and d > 0 for d in shape[1:]):
        raise ValueError(f"{SPATIAL_OUTPUT!r} output must have static [B, C, H, W] shape, got {shape}")
    _, channels, grid_h, grid_w = shape
    in_name = session.get_inputs()[0].name

    bank_sha256: str | None = None
    model_label = ""
    preprocessing: Any = contract
    art_versions_by_id: dict[str, str | None] = {}
    if bank_path is not None:
        bank_doc = read_bank_file(bank_path)
        bank_sha256 = file_sha256(bank_path)
        model_label = str(bank_doc.get("model", ""))
        preprocessing = bank_doc.get("preprocessing", contract)
        if isinstance(preprocessing, Mapping) and isinstance(preprocessing.get("id"), str):
            contract = preprocessing["id"]
        elif isinstance(preprocessing, str):
            contract = preprocessing
        card_order = list(dict.fromkeys(entry["cardId"] for entry in bank_doc["entries"]))
        for entry in bank_doc["entries"]:
            art_versions_by_id.setdefault(entry["cardId"], entry.get(ART_VERSION_KEY))
    else:
        card_order = [card.id for card in catalog.cards]

    art_map = {card.id: card.art for card in catalog.cards}
    art_root = Path(art_dir)
    prep = preprocessor(contract)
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
        (raw_spatial,) = session.run([SPATIAL_OUTPUT], {in_name: batch})
        chunks.append(normalize_spatial_chw(raw_spatial))
        if progress is not None:
            progress(min(start + batch_size, total), total)

    cells = np.concatenate(chunks, axis=0)
    body = encode_spatial(
        kept_ids,
        cells,
        grid=(grid_h, grid_w),
        layer=SPATIAL_OUTPUT,
        model=model_label,
        preprocessing=preprocessing,
        bank_sha256=bank_sha256,
        bits=bits,
        threshold=threshold,
        art_versions=art_vs,
    )
    return body, skipped
