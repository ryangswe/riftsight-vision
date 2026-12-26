# SPDX-License-Identifier: Apache-2.0
"""Verify a crop's candidate cards using compact mid-layer spatial-patch local MaxSim.

Zero OpenCV, zero second GPU device, and zero extra ONNX forward passes: ``SpatialStage``
consumes the ``[C, H, W]`` spatial feature map returned alongside ``embeddings`` by a single
recognizer forward pass, compares each cell against the ``(2r+1)x(2r+1)`` local neighborhood of
the top-K candidate cards from ``spatial.bin``, averages the best ``topKCells`` (ignoring up to
50% occlusion or glare), subtracts the top-K rival median baseline, and fuses with the cosine.
"""

from __future__ import annotations

import fnmatch
import json
import math
import time
import warnings
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

from cardvision.spatial.index import (
    FORMAT_VERSION_V2,
    SpatialIndex,
    SpatialScale,
    bank_mismatch,
    is_spatial_index,
    normalize_spatial_chw,
    pool_spatial_cells,
    read_spatial_file,
)

EMBEDDING = "embedding"
_POPCNT_LUT = np.array([bin(i).count("1") for i in range(256)], dtype=np.uint8)


@dataclass(frozen=True)
class SpatialConfig:
    """Settings for ``SpatialStage``."""

    embedding_top_k: int = 5
    masked_embedding_top_k: int = 20
    top_k_cells: int = 32
    top_k_fraction: float = 0.5
    neighborhood_radius: int = 1
    min_evidence: float = 0.032
    full_evidence: float = 0.09
    min_raw_score: float = 0.0
    weight: float = 0.10
    penalty: float = 0.0
    baseline: str = "median"
    reorder: bool = False
    below_accept: bool = True
    sources: tuple[str, ...] | None = None
    index_path: Path | None = None
    index_sha256: str | None = None

    def to_json(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "kind": "spatial-stage",
            "candidates": {
                "embeddingTopK": self.embedding_top_k,
                "maskedEmbeddingTopK": self.masked_embedding_top_k,
            },
            "match": {
                "topKCells": self.top_k_cells,
                "topKFraction": self.top_k_fraction,
                "neighborhoodRadius": self.neighborhood_radius,
            },
            "fusion": {
                "minEvidence": self.min_evidence,
                "fullEvidence": self.full_evidence,
                "minRawScore": self.min_raw_score,
                "weight": self.weight,
                "penalty": self.penalty,
                "baseline": self.baseline,
                "reorder": self.reorder,
            },
            "gate": {"belowAccept": self.below_accept, "sources": list(self.sources) if self.sources is not None else None},
        }
        if self.index_path is not None or self.index_sha256 is not None:
            idx_obj: dict[str, Any] = {}
            if self.index_path is not None:
                idx_obj["path"] = str(self.index_path)
            if self.index_sha256 is not None:
                idx_obj["sha256"] = self.index_sha256
            out["index"] = idx_obj
        return out


_TOP_KEYS = ("schemaVersion", "kind", "index")
_KINDS = ("spatial-stage", "spatial-settings")
_INDEX_KEYS = {"path": "", "sha256": "", "bytes": 0}  # each with a value of its type


def _value_problem(value: Any, default: Any) -> str | None:
    if isinstance(default, bool):
        return None if isinstance(value, bool) else "must be true or false"
    if isinstance(default, (int, float)):
        try:
            finite = not isinstance(value, bool) and isinstance(value, (int, float)) and math.isfinite(value)
        except OverflowError:  # a whole number too large for a float
            finite = False
        if not finite:
            return "must be a number"
        return "must be a whole number" if isinstance(default, int) and value != int(value) else None
    if isinstance(default, str):
        return None if isinstance(value, str) else "must be a string"
    ok = value is None or (isinstance(value, list) and all(isinstance(v, str) for v in value))
    return None if ok else "must be null or a list of strings"


def spatial_config_problems(raw: Any) -> list[str]:
    """What ``parse_spatial_config`` would ignore or misread in a settings document.

    An unknown key or a setting under the wrong parent is not an error to the parsers: the
    default applies instead, silently. ``cardvision cdn`` refuses to publish a document with any
    of these problems; the loaders here and in the browser only warn, so a release that is already
    live keeps its spatial stage.
    """
    if not isinstance(raw, Mapping):
        return ["the settings must be a JSON object"]
    known = {k: v for k, v in SpatialConfig().to_json().items() if isinstance(v, dict)}
    problems: list[str] = []
    unknown = sorted(str(k) for k in raw if k not in known and k not in _TOP_KEYS)
    if unknown:
        problems.append(f"unknown key(s) {', '.join(unknown)} (settings go in {', '.join(known)})")
    if raw.get("schemaVersion", 1) != 1:
        problems.append("schemaVersion must be 1")
    if raw.get("kind", _KINDS[0]) not in _KINDS:
        problems.append(f"kind must be {' or '.join(_KINDS)}")
    for block, defaults in {"index": _INDEX_KEYS, **known}.items():
        if block not in raw:
            continue
        values = raw[block]
        if not isinstance(values, Mapping):
            problems.append(f"{block} must be an object")
            continue
        unknown = sorted(str(k) for k in values if k not in defaults)
        if unknown:
            problems.append(f"{block} has unknown key(s) {', '.join(unknown)} (expected {', '.join(defaults)})")
        for key, default in defaults.items():
            problem = _value_problem(values[key], default) if key in values else None
            if problem:
                problems.append(f"{block}.{key} {problem}")
    return problems


def parse_spatial_config(raw: Mapping[str, Any], base_dir: Path | None = None) -> SpatialConfig:
    """Parse a JSON settings object into a validated ``SpatialConfig``.

    Unknown keys are ignored here; ``spatial_config_problems`` lists them.
    """
    cand = raw.get("candidates", {})
    match = raw.get("match", {})
    fusion = raw.get("fusion", {})
    gate = raw.get("gate", {})
    idx = raw.get("index")
    index_path: Path | None = None
    index_sha256: str | None = None
    if isinstance(idx, Mapping):
        if isinstance(idx.get("path"), str):
            p = Path(idx["path"])
            index_path = (base_dir / p) if (base_dir is not None and not p.is_absolute()) else p
        if isinstance(idx.get("sha256"), str):
            index_sha256 = idx["sha256"]
    baseline = str(fusion.get("baseline", "median"))
    if baseline not in ("median", "none"):
        raise ValueError(f"spatial fusion.baseline must be 'median' or 'none', got {baseline!r}")
    sources_raw = gate.get("sources")
    sources = tuple(str(s) for s in sources_raw) if isinstance(sources_raw, list) else None
    cfg = SpatialConfig(
        embedding_top_k=int(cand.get("embeddingTopK", 5)),
        masked_embedding_top_k=int(cand.get("maskedEmbeddingTopK", 20)),
        top_k_cells=int(match.get("topKCells", 32)),
        top_k_fraction=float(match.get("topKFraction", 0.5)),
        neighborhood_radius=int(match.get("neighborhoodRadius", 1)),
        min_evidence=float(fusion.get("minEvidence", 0.032)),
        full_evidence=float(fusion.get("fullEvidence", 0.09)),
        min_raw_score=float(fusion.get("minRawScore", 0.0)),
        weight=float(fusion.get("weight", 0.10)),
        penalty=float(fusion.get("penalty", 0.0)),
        baseline=baseline,
        reorder=bool(fusion.get("reorder", False)),
        below_accept=bool(gate.get("belowAccept", True)),
        sources=sources,
        index_path=index_path,
        index_sha256=index_sha256,
    )
    if (
        cfg.embedding_top_k < 1
        or cfg.masked_embedding_top_k < 1
        or cfg.top_k_cells < 1
        or not (0.0 < cfg.top_k_fraction <= 1.0)
        or cfg.neighborhood_radius < 0
        or cfg.full_evidence <= 0
        or cfg.min_raw_score < 0.0
    ):
        raise ValueError("invalid spatial stage numeric settings")
    return cfg


def load_spatial_config(path: str | Path) -> SpatialConfig:
    """Load a spatial settings JSON file, or synthesize default settings pointing directly at a ``spatial.bin``."""
    p = Path(path)
    body = p.read_bytes()
    if is_spatial_index(body):
        from cardvision.evaluate.config import file_sha256

        return SpatialConfig(index_path=p, index_sha256=file_sha256(p))
    raw = json.loads(body.decode("utf-8"))
    if not isinstance(raw, Mapping):
        raise ValueError(f"{p.name}: expected a JSON object")
    problems = spatial_config_problems(raw)
    if problems:
        warnings.warn(f"{p.name}: these settings are not used as written: {'; '.join(problems)}", stacklevel=2)
    return parse_spatial_config(raw, base_dir=p.parent)


def _neighbors(grid_h: int, grid_w: int, radius: int) -> tuple[np.ndarray, ...]:
    out = []
    for r in range(grid_h):
        for c in range(grid_w):
            nbrs = [
                nr * grid_w + nc
                for nr in range(max(0, r - radius), min(grid_h, r + radius + 1))
                for nc in range(max(0, c - radius), min(grid_w, c + radius + 1))
            ]
            out.append(np.array(nbrs, dtype=np.int32))
    return tuple(out)


@dataclass(frozen=True)
class SpatialVerified:
    """One verified candidate from ``SpatialStage`` (JSON-compatible with ``GeometricStage``)."""

    card_id: str
    cosine: float
    found_by: str
    votes: int
    matches: int
    inliers: int
    evidence: float
    fused: float
    indexed: bool = True
    raw_score: float = 0.0

    def to_json(self) -> dict[str, Any]:
        return {
            "cardId": self.card_id,
            "cosine": round(self.cosine, 6),
            "foundBy": self.found_by,
            "votes": self.votes,
            "matches": self.matches,
            "inliers": self.inliers,
            "evidence": round(self.evidence, 6),
            "fused": round(self.fused, 6),
            "indexed": self.indexed,
            "rawScore": round(self.raw_score, 6),
        }


@dataclass(frozen=True)
class SpatialStageResult:
    candidates: tuple[SpatialVerified, ...]
    crop_keypoints: int
    ms: float = 0.0
    debug: dict[str, Any] | None = None


@dataclass(frozen=True)
class SpatialOutcome:
    top_id: str
    similarity: float
    margin: float
    accepted: bool
    result: SpatialStageResult

    def to_json(self) -> dict[str, Any]:
        return {
            "before": {
                "topId": self.top_id,
                "similarity": round(self.similarity, 6),
                "margin": round(self.margin, 6),
                "accepted": self.accepted,
            },
            "candidates": [found.to_json() for found in self.result.candidates],
        }


class SpatialStage:
    """Mid-layer spatial-patch verifier backed by ``spatial.bin``."""

    def __init__(self, config: SpatialConfig, index: SpatialIndex) -> None:
        self.config = config
        self.index = index
        self._position = {cid: pos for pos, cid in enumerate(index.card_ids)}
        self._scales = index.active_scales
        self._scale_nbrs = tuple(_neighbors(sc.grid_h, sc.grid_w, config.neighborhood_radius) for sc in self._scales)
        self._nbrs = self._scale_nbrs[-1]
        self._cells_count = self._scales[-1].grid_h * self._scales[-1].grid_w
        self._top_k_cells = min(config.top_k_cells, self._cells_count)
        self._weight_sum = sum(sc.weight for sc in self._scales)

    @classmethod
    def open(cls, path: str | Path, bank: str | Path | None = None) -> SpatialStage:
        """Open a spatial stage from a settings JSON file or directly from a ``spatial.bin``."""
        from cardvision.evaluate.config import file_sha256

        config = load_spatial_config(path)
        if config.index_path is None:
            raise ValueError(f"{Path(path).name}: index.path is required")
        if not config.index_path.is_file():
            raise FileNotFoundError(f"{config.index_path}: no such spatial index file")
        if config.index_sha256 is not None:
            actual = file_sha256(config.index_path)
            if actual != config.index_sha256:
                raise ValueError(
                    f"{config.index_path.name}: SHA-256 is {actual}, not the {config.index_sha256} pinned in {Path(path).name}"
                )
        index = read_spatial_file(config.index_path)
        if bank is not None:
            problem = bank_mismatch(index, bank)
            if problem is not None:
                raise ValueError(f"{config.index_path.name}: {problem}")
        return cls(config, index)

    def applies(self, source_type: str | None, accepted: bool) -> bool:
        if self.config.below_accept and accepted:
            return False
        if self.config.sources is None:
            return True
        return source_type is not None and any(fnmatch.fnmatchcase(source_type, pat) for pat in self.config.sources)

    def fused_score(self, cosine: float, evidence: float, raw_score: float | None = None) -> float:
        if evidence >= self.config.min_evidence and (raw_score is None or raw_score >= self.config.min_raw_score):
            return cosine + self.config.weight * min(evidence, self.config.full_evidence) / self.config.full_evidence
        return cosine - self.config.penalty

    def _pool_query_and_mask(
        self,
        query_cells: np.ndarray,
        visibility_mask: np.ndarray | None,
        src_h: int,
        src_w: int,
        dst_h: int,
        dst_w: int,
    ) -> tuple[np.ndarray, np.ndarray | None, bool]:
        """Pool query features and optional visibility mask to ``(dst_h, dst_w)``.

        Returns ``(pooled_cells, vis_flat_or_none, scale_supported)``. When a visibility mask is
        supplied:
        - fine sub-cells are masked-averaged (only visible cells contribute to coarse descriptors);
        - a coarse cell is marked visible only when at least 75% of its sub-cells are visible
          (50% when ``src == dst``);
        - if zero cells survive at this scale, ``scale_supported`` is ``False`` (the caller skips
          this scale instead of silently falling back to unmasked scoring).
        """
        if visibility_mask is None:
            return pool_spatial_cells(query_cells, src_h, src_w, dst_h, dst_w), None, True
        mask = np.asarray(visibility_mask, dtype=np.float32)
        if mask.shape == (src_h, src_w):
            grid = mask
        elif mask.shape == (src_h * src_w,):
            grid = mask.reshape(src_h, src_w)
        else:
            raise ValueError(f"visibility_mask shape {mask.shape} does not match spatial grid {src_h}x{src_w}")
        if src_h == dst_h and src_w == dst_w:
            flat = grid.reshape(-1) >= 0.5
            return query_cells, flat, bool(flat.any())

        step_h, step_w = src_h // dst_h, src_w // dst_w
        bin_grid = (grid >= 0.5).astype(np.float32)
        vis_blocks = bin_grid.reshape(dst_h, step_h, dst_w, step_w)
        vis_frac = vis_blocks.mean(axis=(1, 3))
        flat = vis_frac.reshape(-1) >= 0.75
        if not bool(flat.any()):
            return np.zeros((dst_h * dst_w, query_cells.shape[-1]), dtype=np.float32), flat, False
        c = query_cells.shape[-1]
        q4 = query_cells.reshape(dst_h, step_h, dst_w, step_w, c)
        weights = vis_blocks[:, :, :, :, None]
        w_sum = np.maximum(weights.sum(axis=(1, 3)), 1e-6)
        pooled = ((q4 * weights).sum(axis=(1, 3)) / w_sum).reshape(dst_h * dst_w, c)
        norms = np.linalg.norm(pooled, axis=-1, keepdims=True)
        pooled = np.where(norms > 1e-12, pooled / np.where(norms > 1e-12, norms, 1.0), 0.0).astype(np.float32)
        return pooled, flat, True

    def _score_scale(
        self,
        scale_index: int,
        scale: SpatialScale,
        query_cells: np.ndarray,
        positions: Sequence[int],
        vis_flat: np.ndarray | None,
    ) -> np.ndarray:
        k = len(positions)
        if k == 0:
            return np.zeros((0,), dtype=np.float32)
        p = scale.grid_h * scale.grid_w
        nbrs = self._scale_nbrs[scale_index]
        if scale.bits == 1:
            med = scale.channel_median
            q_bits = np.packbits(
                (query_cells > med[None, :] if med is not None else query_cells > 0).astype(np.uint8),
                axis=-1,
            )  # (P, C//8)
            cand_bits = np.stack([self.index.card_scale_bits_1(pos, scale_index) for pos in positions], axis=0)
            half_c = scale.channels / 2.0
            best = np.empty((k, p), dtype=np.float32)
            for cell in range(p):
                nbr = nbrs[cell]
                xor = np.bitwise_xor(q_bits[cell][None, None, :], cand_bits[:, nbr, :])
                ham = _POPCNT_LUT[xor].sum(axis=-1)
                best[:, cell] = 1.0 - ham.min(axis=1) / half_c
        else:
            cand_cells = np.stack([self.index.card_scale_cells(pos, scale_index) for pos in positions], axis=0)
            sim = np.einsum("pd,kcd->kpc", query_cells, cand_cells)  # (K, P, P)
            best = np.empty((k, p), dtype=np.float32)
            for cell in range(p):
                best[:, cell] = sim[:, cell, nbrs[cell]].max(axis=1)

        if self.index.format_version == FORMAT_VERSION_V2:
            top_k = max(1, min(p, int(round(p * self.config.top_k_fraction))))
        else:
            top_k = min(self.config.top_k_cells, p)
        if vis_flat is not None:
            visible = best[:, vis_flat]
            v_count = int(visible.shape[1])
            if v_count == 0:
                return np.zeros((k,), dtype=np.float32)
            # Proportional visible trimming keeps glare/fingertip-bleed protection even above 50% occlusion.
            vis_k = max(1, min(top_k, int(round(v_count * 0.75)))) if v_count >= 8 else v_count
            if v_count <= vis_k:
                return visible.mean(axis=1)
            return np.sort(visible, axis=1)[:, v_count - vis_k :].mean(axis=1)
        return np.sort(best, axis=1)[:, p - top_k :].mean(axis=1)

    def _raw_scores(
        self,
        query_cells: np.ndarray,
        positions: Sequence[int],
        *,
        src_h: int | None = None,
        src_w: int | None = None,
        visibility_mask: np.ndarray | None = None,
    ) -> tuple[np.ndarray, bool]:
        """Compute multi-scale trimmed/masked local-neighborhood MaxSim between query and candidates.

        Returns ``(scores, supported)`` where ``supported`` is ``False`` when every scale was
        skipped due to insufficient masked cell support (caller should abstain without penalizing).
        """
        if len(positions) == 0:
            return np.zeros((0,), dtype=np.float32), True
        qh = self.index.grid_h if src_h is None else src_h
        qw = self.index.grid_w if src_w is None else src_w
        if len(self._scales) == 1:
            sc = self._scales[0]
            q_s, vis_s, ok = self._pool_query_and_mask(query_cells, visibility_mask, qh, qw, sc.grid_h, sc.grid_w)
            if not ok:
                return np.zeros((len(positions),), dtype=np.float32), False
            return self._score_scale(0, sc, q_s, positions, vis_s), True
        total = np.zeros((len(positions),), dtype=np.float32)
        active_w = 0.0
        for idx, sc in enumerate(self._scales):
            q_s, vis_s, ok = self._pool_query_and_mask(query_cells, visibility_mask, qh, qw, sc.grid_h, sc.grid_w)
            if not ok:
                continue
            total += np.float32(sc.weight) * self._score_scale(idx, sc, q_s, positions, vis_s)
            active_w += sc.weight
        if active_w <= 0.0:
            return np.zeros((len(positions),), dtype=np.float32), False
        return (total / np.float32(active_w)).astype(np.float32), True

    def verify_features(
        self,
        spatial_chw: np.ndarray,
        ranked: Sequence[tuple[str, float]],
        *,
        visibility_mask: np.ndarray | None = None,
    ) -> SpatialStageResult:
        """Verify the top-K ranked cards using a single crop's ``(C, H, W)`` spatial map."""
        started = time.perf_counter()
        if spatial_chw.ndim != 3:
            raise ValueError(f"spatial map must be 3D (C, H, W), got shape {spatial_chw.shape}")
        c, src_h, src_w = spatial_chw.shape
        for sc in self._scales:
            if c != sc.channels or src_h % sc.grid_h != 0 or src_w % sc.grid_w != 0:
                raise ValueError(
                    f"spatial map shape {spatial_chw.shape} is incompatible with index scale "
                    f"({sc.channels}, {sc.grid_h}, {sc.grid_w})"
                )
        query_cells = normalize_spatial_chw(spatial_chw[None, ...])[0]
        seen: dict[str, float] = {}
        for cid, cos in ranked:
            seen.setdefault(cid, float(cos))
        order = sorted(seen, key=lambda cid: -seen[cid])

        mask_arr = np.asarray(visibility_mask, dtype=np.float32) if visibility_mask is not None else None
        if mask_arr is not None:
            if mask_arr.shape not in ((src_h, src_w), (src_h * src_w,)):
                raise ValueError(f"visibility_mask shape {mask_arr.shape} does not match spatial grid {src_h}x{src_w}")
            if not bool((mask_arr >= 0.5).any()):
                # Explicit insufficient-visibility sentinel (< min_visible_fraction) -> abstain safely!
                abstain = tuple(
                    SpatialVerified(cid, seen[cid], EMBEDDING, 0, 0, 0, 0.0, seen[cid], indexed=(cid in self._position), raw_score=0.0)
                    for cid in order[: self.config.embedding_top_k]
                )
                ms = round((time.perf_counter() - started) * 1000.0, 3)
                return SpatialStageResult(abstain, self._cells_count, ms)
            top_limit = max(self.config.embedding_top_k, self.config.masked_embedding_top_k)
        else:
            top_limit = self.config.embedding_top_k

        chosen = order[:top_limit]
        indexed_cids = [cid for cid in chosen if cid in self._position]
        positions = [self._position[cid] for cid in indexed_cids]
        raw, supported = self._raw_scores(query_cells, positions, src_h=src_h, src_w=src_w, visibility_mask=mask_arr)
        if not supported:
            # Every scale lacked visible masked cells (e.g., coarse 75% pooling dropped every block):
            # abstain safely without applying low_evidence_penalty.
            abstain = tuple(
                SpatialVerified(cid, seen[cid], EMBEDDING, 0, 0, 0, 0.0, seen[cid], indexed=(cid in self._position), raw_score=0.0)
                for cid in order[: self.config.embedding_top_k]
            )
            ms = round((time.perf_counter() - started) * 1000.0, 3)
            return SpatialStageResult(abstain, self._cells_count, ms)
        raw_map = {cid: float(val) for cid, val in zip(indexed_cids, raw)}
        if self.config.baseline == "median" and len(raw) > 0:
            baseline = self.config.min_raw_score if len(raw) == 1 else float(np.median(raw))
        else:
            baseline = 0.0
        results: list[SpatialVerified] = []
        for cid in chosen:
            cos = seen[cid]
            if cid not in raw_map:
                results.append(SpatialVerified(cid, cos, EMBEDDING, 0, 0, 0, 0.0, cos, indexed=False, raw_score=0.0))
                continue
            r_val = raw_map[cid]
            ev = max(0.0, r_val - baseline)
            results.append(
                SpatialVerified(
                    card_id=cid,
                    cosine=cos,
                    found_by=EMBEDDING,
                    votes=0,
                    matches=self._cells_count,
                    inliers=int(round(ev * 1000)),
                    evidence=ev,
                    fused=self.fused_score(cos, ev, r_val),
                    indexed=True,
                    raw_score=r_val,
                )
            )
        ms = round((time.perf_counter() - started) * 1000.0, 3)
        return SpatialStageResult(tuple(results), self._cells_count, ms)
