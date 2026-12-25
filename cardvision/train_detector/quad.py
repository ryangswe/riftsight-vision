# SPDX-License-Identifier: Apache-2.0
"""Native 4-corner quad detector training for YOLOX-S (960x544) & YOLOX-Nano (640x384).

Supports 3 classes (``face``, ``back``, ``hand``) with:
  - an 8-channel scale-invariant corner branch (``head.quad_preds``) decoded in-graph to
    letterbox canvas pixels (``13 + C`` columns: ``cx, cy, w, h, x0..y3, obj, cls_*``);
  - 180-degree permutation-invariant Smooth-L1 corner loss (4-way for near-square or hand quads)
    plus enclosing-AABB GIoU auxiliary loss;
  - ignore-region objectness masking (unlabeled real cards on hand-bootstrap frames are never
    penalized while positive hands receive full supervision) and per-image ``hand_supervised``
    class-loss masking;
  - 3D projective homography, anisotropic aspect jitter (covering Standard 63x88 mm and
    Japanese 59x86 mm TCG aspect ratios), photometric gamma/blur/JPEG, and 4-tile Mosaic;
  - arbitrary weighted multi-stream TOML/JSON recipes (multi-TCG real + composite + hand +
    negative streams) so one config can train a universal cross-game quad detector.

PyTorch, OpenCV, and YOLOX are imported lazily only when training or building the model so
config parsing, geometry, and CLI help work in the base install without PyTorch.
"""

from __future__ import annotations

import copy
import json
import math
import os
import random
import time
import urllib.request
from collections.abc import Callable, Mapping
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

import numpy as np

from cardvision.detect.quad import QUAD_CLASS_NAMES
from cardvision.train_detector.model import CACHE_ENV, PRETRAINED_SHA256 as NANO_PRETRAINED_SHA256

QUAD_NUM_CLASSES = len(QUAD_CLASS_NAMES)
QUAD_RECORD_FORMAT = "cardvision-train-detector-quad"
QUAD_RECORD_VERSION = 1

QUAD_ARCHS: dict[str, dict[str, Any]] = {
    "yolox-s": {
        "exp_name": "yolox-s",
        "input_w": 960,
        "input_h": 544,
        "url": "https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/yolox_s.pth",
        "ckpt_name": "yolox_s.pth",
        "sha256": None,
    },
    "yolox-nano": {
        "exp_name": "yolox-nano",
        "input_w": 640,
        "input_h": 384,
        "url": "https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/yolox_nano.pth",
        "ckpt_name": "yolox_nano.pth",
        "sha256": NANO_PRETRAINED_SHA256,
    },
}


# --------------------------------------------------------------------------- config
@dataclass(frozen=True)
class QuadStreamSpec:
    """One weighted training stream in a quad detector recipe."""

    name: str
    jsonl: str
    weight: float = 1.0
    root: str | None = None
    hand_supervised: bool = True
    has_cards: bool = True


@dataclass(frozen=True)
class QuadAugment:
    """Projective homography, aspect jitter, photometric, and Mosaic settings."""

    mosaic_prob: float = 0.45
    tilt_prob: float = 0.55
    max_tilt_deg: float = 45.0
    scale_range: tuple[float, float] = (0.66, 1.36)
    aspect_jitter_prob: float = 0.45
    aspect_range: tuple[float, float] = (0.80, 1.25)
    perspective_prob: float = 0.45
    perspective_x: float = 3.0e-4
    perspective_y: float = 4.0e-4
    flip_prob: float = 0.50
    gamma_prob: float = 0.30
    gamma_range: tuple[float, float] = (0.68, 1.48)
    blur_prob: float = 0.18
    jpeg_prob: float = 0.25
    no_augment_share: float = 0.10
    max_targets: int = 120


@dataclass(frozen=True)
class QuadOptimizer:
    """SGD/AdamW learning rate, schedule, and EMA settings."""

    name: str = "adamw"
    lr: float = 4.0e-4
    momentum: float = 0.9
    weight_decay: float = 1.0e-4
    warmup_steps: int = 120
    final_lr_ratio: float = 0.05
    ema_decay: float = 0.999
    grad_clip: float = 10.0


@dataclass(frozen=True)
class QuadTrainConfig:
    """Validated recipe for ``cardvision train-detector --quad``."""

    arch: str = "yolox-s"
    input_w: int = 960
    input_h: int = 544
    num_classes: int = QUAD_NUM_CLASSES
    seed: int = 2026
    steps: int = 3500
    batch_size: int = 16
    workers: int = 4
    init: str | None = None
    quad_loss_weight: float = 8.0
    quad_giou_weight: float = 2.0
    ignore_overlap: float = 0.5
    streams: tuple[QuadStreamSpec, ...] = ()
    augment: QuadAugment = field(default_factory=QuadAugment)
    optimizer: QuadOptimizer = field(default_factory=QuadOptimizer)

    @property
    def no_augment_from(self) -> int:
        return max(0, int(round(self.steps * (1.0 - self.augment.no_augment_share))))

    def to_json(self) -> dict[str, Any]:
        return asdict(self)


def _read_toml_or_json(path: Path) -> dict[str, Any]:
    text = path.read_text(encoding="utf-8")
    if path.suffix.lower() == ".json":
        raw = json.loads(text)
    else:
        try:
            import tomllib
        except ImportError:
            import tomli as tomllib  # type: ignore[no-redef]
        raw = tomllib.loads(text)
    if not isinstance(raw, dict):
        raise ValueError(f"{path}: quad training config must be a table/object")
    return raw


def parse_quad_config(raw: Mapping[str, Any], *, base_dir: Path | None = None) -> QuadTrainConfig:
    """Parse and validate a quad training config mapping."""
    arch = str(raw.get("arch", "yolox-s"))
    if arch not in QUAD_ARCHS:
        raise ValueError(f"unsupported quad arch {arch!r}; expected one of {sorted(QUAD_ARCHS)}")
    arch_info = QUAD_ARCHS[arch]
    input_w = int(raw.get("input_w", arch_info["input_w"]))
    input_h = int(raw.get("input_h", arch_info["input_h"]))
    if input_w < 64 or input_h < 64 or input_w % 32 != 0 or input_h % 32 != 0:
        raise ValueError(f"input_w ({input_w}) and input_h ({input_h}) must be positive multiples of 32")
    num_classes = int(raw.get("num_classes", QUAD_NUM_CLASSES))
    if num_classes < 2:
        raise ValueError(f"num_classes must be >= 2, got {num_classes}")
    steps = int(raw.get("steps", 3500))
    batch_size = int(raw.get("batch_size", 16))
    if steps < 1 or batch_size < 1:
        raise ValueError("steps and batch_size must be positive integers")

    def _resolve(p: str | None) -> str | None:
        if p is None or base_dir is None:
            return p
        path = Path(p)
        return str(path if path.is_absolute() else (base_dir / path))

    raw_streams = raw.get("streams", [])
    streams: list[QuadStreamSpec] = []
    if isinstance(raw_streams, Mapping):
        items = [{"name": k, **v} for k, v in raw_streams.items()]
    elif isinstance(raw_streams, list):
        items = list(raw_streams)
    else:
        raise ValueError("streams must be a list or mapping of stream specifications")
    for idx, item in enumerate(items):
        if not isinstance(item, Mapping):
            raise ValueError(f"streams[{idx}] must be an object")
        jsonl = item.get("jsonl")
        if not isinstance(jsonl, str) or not jsonl:
            raise ValueError(f"streams[{idx}] requires a non-empty 'jsonl' path")
        weight = float(item.get("weight", 1.0))
        if not math.isfinite(weight) or weight <= 0.0:
            raise ValueError(f"streams[{idx}].weight must be positive, got {weight!r}")
        streams.append(
            QuadStreamSpec(
                name=str(item.get("name", f"stream_{idx}")),
                jsonl=_resolve(jsonl) or jsonl,
                weight=weight,
                root=_resolve(item.get("root")) if item.get("root") is not None else None,
                hand_supervised=bool(item.get("hand_supervised", True)),
                has_cards=bool(item.get("has_cards", True)),
            )
        )
    if not streams:
        raise ValueError("quad detector config requires at least one entry in 'streams'")

    aug_raw = raw.get("augment") or {}
    if not isinstance(aug_raw, Mapping):
        raise ValueError("augment must be a mapping")
    aug = QuadAugment(
        mosaic_prob=float(aug_raw.get("mosaic_prob", 0.45)),
        tilt_prob=float(aug_raw.get("tilt_prob", 0.55)),
        max_tilt_deg=float(aug_raw.get("max_tilt_deg", 45.0)),
        scale_range=(
            float((aug_raw.get("scale_range") or (0.66, 1.36))[0]),
            float((aug_raw.get("scale_range") or (0.66, 1.36))[1]),
        ),
        aspect_jitter_prob=float(aug_raw.get("aspect_jitter_prob", 0.45)),
        aspect_range=(
            float((aug_raw.get("aspect_range") or (0.80, 1.25))[0]),
            float((aug_raw.get("aspect_range") or (0.80, 1.25))[1]),
        ),
        perspective_prob=float(aug_raw.get("perspective_prob", 0.45)),
        perspective_x=float(aug_raw.get("perspective_x", 3.0e-4)),
        perspective_y=float(aug_raw.get("perspective_y", 4.0e-4)),
        flip_prob=float(aug_raw.get("flip_prob", 0.50)),
        gamma_prob=float(aug_raw.get("gamma_prob", 0.30)),
        gamma_range=(
            float((aug_raw.get("gamma_range") or (0.68, 1.48))[0]),
            float((aug_raw.get("gamma_range") or (0.68, 1.48))[1]),
        ),
        blur_prob=float(aug_raw.get("blur_prob", 0.18)),
        jpeg_prob=float(aug_raw.get("jpeg_prob", 0.25)),
        no_augment_share=float(aug_raw.get("no_augment_share", 0.10)),
        max_targets=int(aug_raw.get("max_targets", 120)),
    )

    opt_raw = raw.get("optimizer") or {}
    if not isinstance(opt_raw, Mapping):
        raise ValueError("optimizer must be a mapping")
    opt_name = str(opt_raw.get("name", "adamw")).lower()
    if opt_name not in ("adamw", "sgd"):
        raise ValueError(f"optimizer.name must be 'adamw' or 'sgd', got {opt_name!r}")
    opt = QuadOptimizer(
        name=opt_name,
        lr=float(opt_raw.get("lr", 4.0e-4)),
        momentum=float(opt_raw.get("momentum", 0.9)),
        weight_decay=float(opt_raw.get("weight_decay", 1.0e-4)),
        warmup_steps=int(opt_raw.get("warmup_steps", 120)),
        final_lr_ratio=float(opt_raw.get("final_lr_ratio", 0.05)),
        ema_decay=float(opt_raw.get("ema_decay", 0.999)),
        grad_clip=float(opt_raw.get("grad_clip", 10.0)),
    )

    init_raw = raw.get("init")
    init_val = None if init_raw is None else (
        str(init_raw) if str(init_raw) == "random" else _resolve(str(init_raw))
    )

    return QuadTrainConfig(
        arch=arch,
        input_w=input_w,
        input_h=input_h,
        num_classes=num_classes,
        seed=int(raw.get("seed", 2026)),
        steps=steps,
        batch_size=batch_size,
        workers=int(raw.get("workers", 4)),
        init=init_val,
        quad_loss_weight=float(raw.get("quad_loss_weight", 8.0)),
        quad_giou_weight=float(raw.get("quad_giou_weight", 2.0)),
        ignore_overlap=float(raw.get("ignore_overlap", 0.5)),
        streams=tuple(streams),
        augment=aug,
        optimizer=opt,
    )


def load_quad_config(path: str | Path) -> QuadTrainConfig:
    """Load and validate a TOML or JSON quad detector recipe from ``path``."""
    p = Path(path)
    return parse_quad_config(_read_toml_or_json(p), base_dir=p.parent)


# --------------------------------------------------------------------------- geometry & augmentation
def canonicalize_quad_np(pts: np.ndarray, *, is_card: bool = True) -> tuple[np.ndarray, float]:
    """Clockwise winding + short-edge-first canonicalization returning ``(quad_4x2, short/long ratio)``."""
    pts = np.asarray(pts, dtype=np.float32).reshape(4, 2).copy()
    x, y = pts[:, 0], pts[:, 1]
    area2 = float(np.sum(x * np.roll(y, -1) - np.roll(x, -1) * y))
    if area2 < 0.0:
        pts = pts[::-1].copy()
    e01 = float(np.hypot(*(pts[1] - pts[0])))
    e12 = float(np.hypot(*(pts[2] - pts[1])))
    e23 = float(np.hypot(*(pts[3] - pts[2])))
    e30 = float(np.hypot(*(pts[0] - pts[3])))
    m02 = 0.5 * (e01 + e23)
    m13 = 0.5 * (e12 + e30)
    if is_card and m13 < m02:
        pts = np.roll(pts, -1, axis=0)
        s_len, l_len = m13, m02
    else:
        s_len, l_len = min(m02, m13), max(m02, m13)
    return pts, s_len / max(1e-6, l_len)


def build_projective_matrix(
    w: int,
    h: int,
    out_w: int,
    out_h: int,
    rng: random.Random,
    aug: QuadAugment = QuadAugment(),
) -> np.ndarray:
    """3x3 projective homography: rotation + scale + aspect jitter + flip + 3D tilt + translation."""
    base_scale = min(out_h / h, out_w / w)
    if rng.random() < aug.tilt_prob:
        angle = rng.choice([0.0, 90.0, 180.0, 270.0]) + rng.uniform(-aug.max_tilt_deg, aug.max_tilt_deg)
    else:
        angle = rng.uniform(-18.0, 18.0)
    scale = base_scale * rng.uniform(aug.scale_range[0], aug.scale_range[1])
    aspect_x = rng.uniform(aug.aspect_range[0], aug.aspect_range[1]) if rng.random() < aug.aspect_jitter_prob else 1.0
    sx = scale * math.sqrt(aspect_x)
    sy = scale / math.sqrt(aspect_x)
    flip_x = -1.0 if rng.random() < aug.flip_prob else 1.0
    tx = rng.uniform(-0.10, 0.10) * out_w
    ty = rng.uniform(-0.10, 0.10) * out_h

    cx_s, cy_s = w * 0.5, h * 0.5
    cx_d, cy_d = out_w * 0.5 + tx, out_h * 0.5 + ty

    t_src = np.array([[1, 0, -cx_s], [0, 1, -cy_s], [0, 0, 1]], dtype=np.float64)
    rad = math.radians(angle)
    ca, sa = math.cos(rad), math.sin(rad)
    rot = np.array([[ca, -sa, 0], [sa, ca, 0], [0, 0, 1]], dtype=np.float64)
    scl = np.array([[flip_x * sx, 0, 0], [0, sy, 0], [0, 0, 1]], dtype=np.float64)

    proj = np.eye(3, dtype=np.float64)
    if rng.random() < aug.perspective_prob:
        proj[2, 0] = rng.uniform(-aug.perspective_x, aug.perspective_x) * (960.0 / out_w)
        proj[2, 1] = rng.uniform(-aug.perspective_y, aug.perspective_y) * (544.0 / out_h)

    t_dst = np.array([[1, 0, cx_d], [0, 1, cy_d], [0, 0, 1]], dtype=np.float64)
    return (t_dst @ proj @ rot @ scl @ t_src).astype(np.float32)


def transform_points_homography(pts: np.ndarray, h_mat: np.ndarray) -> np.ndarray:
    """Apply a ``(3, 3)`` projective homography to ``(N, 2)`` points (pure NumPy)."""
    arr = np.asarray(pts, dtype=np.float64).reshape(-1, 2)
    ones = np.ones((arr.shape[0], 1), dtype=np.float64)
    hom = np.concatenate([arr, ones], axis=1) @ np.asarray(h_mat, dtype=np.float64).T
    denom = np.where(np.abs(hom[:, 2:3]) < 1e-12, 1e-12, hom[:, 2:3])
    return (hom[:, :2] / denom).astype(np.float32)


def random_photometric(img_bgr: np.ndarray, rng: random.Random, aug: QuadAugment = QuadAugment()) -> np.ndarray:
    """Photometric exposure, white balance, gamma, blur, and JPEG jitter."""
    import cv2

    out = img_bgr.astype(np.float32)
    alpha = rng.uniform(0.68, 1.30)
    beta = rng.uniform(-22.0, 22.0)
    gains = np.array([rng.uniform(0.88, 1.12) for _ in range(3)], dtype=np.float32)
    out = np.clip(out * alpha * gains + beta, 0, 255)
    if rng.random() < aug.gamma_prob:
        gamma = rng.uniform(aug.gamma_range[0], aug.gamma_range[1])
        out = np.clip(((out / 255.0) ** gamma) * 255.0, 0, 255)
    out_u8 = out.astype(np.uint8)
    if rng.random() < aug.blur_prob:
        k = rng.choice([3, 5])
        out_u8 = cv2.GaussianBlur(out_u8, (k, k), 0)
    if rng.random() < aug.jpeg_prob:
        q = rng.randint(42, 88)
        ok, enc = cv2.imencode(".jpg", out_u8, [int(cv2.IMWRITE_JPEG_QUALITY), q])
        if ok:
            dec = cv2.imdecode(enc, cv2.IMREAD_COLOR)
            if dec is not None:
                out_u8 = dec
    return out_u8


def fetch_quad_pretrained(arch: str, *, download: bool = False) -> Path:
    """Return cached COCO-pretrained YOLOX checkpoint path for ``arch`` (downloads only if ``download=True``)."""
    if arch not in QUAD_ARCHS:
        raise ValueError(f"unsupported quad arch {arch!r}")
    info = QUAD_ARCHS[arch]
    cache_root = Path(os.environ.get(CACHE_ENV, Path.home() / ".cache" / "cardvision"))
    dest = cache_root / info["ckpt_name"]
    if not dest.is_file():
        if not download:
            raise FileNotFoundError(
                f"{dest}: pretrained {arch} weights not found (pass --download-pretrained to fetch from {info['url']})"
            )
        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_suffix(".tmp")
        urllib.request.urlretrieve(info["url"], tmp)
        os.replace(tmp, dest)
    expected_sha = info.get("sha256")
    if expected_sha is not None:
        from cardvision.train_detector.sources import file_sha256

        actual = file_sha256(dest)
        if actual != expected_sha:
            raise ValueError(f"{dest}: SHA-256 is {actual}, expected {expected_sha}")
    return dest


# --------------------------------------------------------------------------- PyTorch model & head
def _giou_loss_xyxy(pred: Any, target: Any) -> Any:
    import torch

    ix0 = torch.maximum(pred[:, 0], target[:, 0])
    iy0 = torch.maximum(pred[:, 1], target[:, 1])
    ix1 = torch.minimum(pred[:, 2], target[:, 2])
    iy1 = torch.minimum(pred[:, 3], target[:, 3])
    inter = (ix1 - ix0).clamp(min=0) * (iy1 - iy0).clamp(min=0)
    pa = (pred[:, 2] - pred[:, 0]).clamp(min=0) * (pred[:, 3] - pred[:, 1]).clamp(min=0)
    ta = (target[:, 2] - target[:, 0]).clamp(min=0) * (target[:, 3] - target[:, 1]).clamp(min=0)
    union = (pa + ta - inter).clamp(min=1e-6)
    iou = inter / union
    cx0 = torch.minimum(pred[:, 0], target[:, 0])
    cy0 = torch.minimum(pred[:, 1], target[:, 1])
    cx1 = torch.maximum(pred[:, 2], target[:, 2])
    cy1 = torch.maximum(pred[:, 3], target[:, 3])
    c_area = ((cx1 - cx0).clamp(min=0) * (cy1 - cy0).clamp(min=0)).clamp(min=1e-6)
    return 1.0 - (iou - (c_area - union) / c_area)


def _ignore_anchor_mask_xyxy(
    ignore_boxes: Any,
    anchor_cx: Any,
    anchor_cy: Any,
    predicted: Any,
    overlap: float = 0.5,
) -> Any:
    import torch

    if ignore_boxes.numel() == 0:
        return torch.zeros_like(anchor_cx, dtype=torch.bool)
    ix0 = ignore_boxes[:, 0][None]
    iy0 = ignore_boxes[:, 1][None]
    ix1 = ignore_boxes[:, 2][None]
    iy1 = ignore_boxes[:, 3][None]
    inside = (
        (anchor_cx[:, None] >= ix0)
        & (anchor_cx[:, None] <= ix1)
        & (anchor_cy[:, None] >= iy0)
        & (anchor_cy[:, None] <= iy1)
    ).any(1)
    px0 = (predicted[:, 0] - predicted[:, 2] / 2)[:, None]
    py0 = (predicted[:, 1] - predicted[:, 3] / 2)[:, None]
    px1 = (predicted[:, 0] + predicted[:, 2] / 2)[:, None]
    py1 = (predicted[:, 1] + predicted[:, 3] / 2)[:, None]
    sw = (torch.minimum(px1, ix1) - torch.maximum(px0, ix0)).clamp(min=0)
    sh = (torch.minimum(py1, iy1) - torch.maximum(py0, iy0)).clamp(min=0)
    area = ((px1 - px0).clamp(min=0) * (py1 - py0).clamp(min=0)).clamp(min=1e-6)
    return inside | ((sw * sh) / area >= overlap).any(1)


def compute_quad_corner_loss(
    pred_quads: Any,
    target_quads: Any,
    diag: Any,
    is_square_or_hand: Any,
) -> Any:
    """Permutation-invariant Smooth-L1 corner loss normalized by GT box diagonal.

    Cards use 2-way (0/180 deg) invariance; hands and near-square cards use 4-way invariance.
    Returns per-anchor loss vector of shape ``(N,)``.
    """
    import torch
    import torch.nn.functional as F

    p_norm = pred_quads / diag
    g0 = target_quads / diag
    g180 = torch.cat([g0[:, 4:8], g0[:, 0:4]], dim=1)
    l0 = F.smooth_l1_loss(p_norm, g0, beta=0.05, reduction="none").mean(dim=1)
    l180 = F.smooth_l1_loss(p_norm, g180, beta=0.05, reduction="none").mean(dim=1)
    best = torch.minimum(l0, l180)
    if bool(is_square_or_hand.any()):
        g90 = torch.cat([g0[:, 2:8], g0[:, 0:2]], dim=1)
        g270 = torch.cat([g0[:, 6:8], g0[:, 0:6]], dim=1)
        l90 = F.smooth_l1_loss(p_norm, g90, beta=0.05, reduction="none").mean(dim=1)
        l270 = F.smooth_l1_loss(p_norm, g270, beta=0.05, reduction="none").mean(dim=1)
        best4 = torch.minimum(best, torch.minimum(l90, l270))
        best = torch.where(is_square_or_hand, best4, best)
    return best


def build_yolox_quad(
    arch: str = "yolox-s",
    num_classes: int = QUAD_NUM_CLASSES,
    *,
    pretrained_path: Path | None = None,
    quad_loss_weight: float = 8.0,
    quad_giou_weight: float = 2.0,
    ignore_overlap: float = 0.5,
    trust_checkpoint: bool = False,
) -> Any:
    """Construct YOLOX-S or YOLOX-Nano with a 4-corner ``QuadIgnoreHead``."""
    if arch not in QUAD_ARCHS:
        raise ValueError(f"unsupported quad arch {arch!r}; expected one of {sorted(QUAD_ARCHS)}")
    import torch
    import torch.nn as nn
    import torch.nn.functional as F

    from cardvision.export.detector import YOLOX_INSTALL, YoloxMissing

    try:
        from yolox.exp import get_exp
        from yolox.models.yolo_head import YOLOXHead
    except ImportError as error:
        raise YoloxMissing(
            f"the quad detector is built with the YOLOX package ({error}). "
            f"Install the train extra first, then: {YOLOX_INSTALL}"
        ) from None

    class QuadIgnoreHead(YOLOXHead):
        def __init__(self, base: YOLOXHead) -> None:
            nn.Module.__init__(self)
            self.__dict__.update(base.__dict__)
            self._modules.update(base._modules)
            self._parameters.update(base._parameters)
            self._buffers.update(base._buffers)
            in_ch = base.reg_preds[0].in_channels
            self.quad_preds = nn.ModuleList(
                [nn.Conv2d(in_ch, 8, kernel_size=1, stride=1, padding=0) for _ in base.reg_preds]
            )
            init_bias = torch.tensor([-0.55, -0.78, 0.55, -0.78, 0.55, 0.78, -0.55, 0.78], dtype=torch.float32)
            for layer in self.quad_preds:
                nn.init.normal_(layer.weight, mean=0.0, std=0.01)
                with torch.no_grad():
                    layer.bias.copy_(init_bias)
            self.ignore_boxes: list[torch.Tensor] | None = None
            self.hand_supervised: list[bool] | None = None
            self.quad_loss_weight: float = quad_loss_weight
            self.quad_giou_weight: float = quad_giou_weight
            self.ignore_overlap: float = ignore_overlap

        def forward(self, xin, labels=None, imgs=None):
            outputs = []
            origin_preds = []
            quad_raw_list = []
            x_shifts = []
            y_shifts = []
            expanded_strides = []

            for k, (cls_conv, reg_conv, stride_this_level, x) in enumerate(
                zip(self.cls_convs, self.reg_convs, self.strides, xin)
            ):
                x = self.stems[k](x)
                cls_feat = cls_conv(x)
                cls_output = self.cls_preds[k](cls_feat)

                reg_feat = reg_conv(x)
                reg_output = self.reg_preds[k](reg_feat)
                obj_output = self.obj_preds[k](reg_feat)
                quad_raw = self.quad_preds[k](reg_feat)

                if self.training:
                    output = torch.cat([reg_output, obj_output, cls_output], 1)
                    output, grid = self.get_output_and_grid(output, k, stride_this_level, xin[0].type())
                    x_shifts.append(grid[:, :, 0])
                    y_shifts.append(grid[:, :, 1])
                    expanded_strides.append(
                        torch.zeros(1, grid.shape[1]).fill_(stride_this_level).type_as(xin[0])
                    )
                    if self.use_l1:
                        bsz = reg_output.shape[0]
                        hsize, wsize = reg_output.shape[-2:]
                        reg_o = reg_output.view(bsz, 1, 4, hsize, wsize)
                        reg_o = reg_o.permute(0, 1, 3, 4, 2).reshape(bsz, -1, 4)
                        origin_preds.append(reg_o.clone())
                    quad_raw_list.append(quad_raw.flatten(2).permute(0, 2, 1))
                    outputs.append(output)
                else:
                    _, _, hsize, wsize = reg_output.shape
                    yv, xv = torch.meshgrid(
                        [
                            torch.arange(hsize, device=reg_output.device),
                            torch.arange(wsize, device=reg_output.device),
                        ],
                        indexing="ij",
                    )
                    grid_xy = torch.stack((xv, yv), 2).reshape(1, -1, 2).to(dtype=reg_output.dtype)
                    reg_flat = reg_output.flatten(2).permute(0, 2, 1)
                    cxcy = (reg_flat[..., :2] + grid_xy) * float(stride_this_level)
                    wh = torch.exp(reg_flat[..., 2:4].clamp(-10.0, 10.0)) * float(stride_this_level)
                    half_diag = 0.5 * torch.sqrt(wh[..., 0:1] ** 2 + wh[..., 1:2] ** 2 + 1e-4)
                    q_flat = quad_raw.flatten(2).permute(0, 2, 1)
                    quad_px = cxcy.repeat(1, 1, 4) + q_flat * half_diag
                    obj_sig = obj_output.sigmoid().flatten(2).permute(0, 2, 1)
                    cls_sig = cls_output.sigmoid().flatten(2).permute(0, 2, 1)
                    outputs.append(torch.cat([cxcy, wh, quad_px, obj_sig, cls_sig], dim=-1))

            if self.training:
                quad_raw_all = torch.cat(quad_raw_list, dim=1).float()
                out_cat = torch.cat(outputs, 1).float()
                orig_f32 = [o.float() for o in origin_preds] if self.use_l1 else origin_preds
                dev_type = "cuda" if xin[0].is_cuda else "cpu"
                with torch.amp.autocast(dev_type, enabled=False):
                    return self.get_quad_losses(
                        imgs, x_shifts, y_shifts, expanded_strides, labels.float(),
                        out_cat, orig_f32, quad_raw_all, dtype=torch.float32,
                    )
            return torch.cat(outputs, dim=1)

        def get_quad_losses(
            self, imgs, x_shifts, y_shifts, expanded_strides, labels, outputs, origin_preds, quad_raw_all, dtype
        ):
            bbox_preds = outputs[:, :, :4]
            obj_preds = outputs[:, :, 4:5]
            cls_preds = outputs[:, :, 5:]
            cxcy = bbox_preds[:, :, :2]
            wh = bbox_preds[:, :, 2:4].clamp(min=1.0, max=4096.0)
            half_diag = 0.5 * torch.sqrt(wh[:, :, 0:1] ** 2 + wh[:, :, 1:2] ** 2 + 1e-4)
            quad_preds_px = cxcy.repeat(1, 1, 4) + quad_raw_all * half_diag

            nlabel = (labels[:, :, 1:5].sum(dim=2) > 0).sum(dim=1)
            total_num_anchors = outputs.shape[1]
            x_shifts = torch.cat(x_shifts, 1)
            y_shifts = torch.cat(y_shifts, 1)
            expanded_strides = torch.cat(expanded_strides, 1)
            if self.use_l1:
                origin_preds = torch.cat(origin_preds, 1)
            anchor_cx = (x_shifts[0] + 0.5) * expanded_strides[0]
            anchor_cy = (y_shifts[0] + 0.5) * expanded_strides[0]

            cls_targets, reg_targets, l1_targets, obj_targets, fg_masks, obj_weights = [], [], [], [], [], []
            cls_hand_masks, quad_targets_list, quad_square_list, quad_diag_list = [], [], [], []
            num_fg = 0.0

            for batch_idx in range(outputs.shape[0]):
                num_gt = int(nlabel[batch_idx])
                h_sup = True if self.hand_supervised is None else bool(self.hand_supervised[batch_idx])
                if num_gt == 0:
                    cls_target = outputs.new_zeros((0, self.num_classes))
                    reg_target = outputs.new_zeros((0, 4))
                    l1_target = outputs.new_zeros((0, 4))
                    obj_target = outputs.new_zeros((total_num_anchors, 1))
                    fg_mask = outputs.new_zeros(total_num_anchors).bool()
                    quad_target = outputs.new_zeros((0, 8))
                    quad_sq = outputs.new_zeros((0,), dtype=torch.bool)
                    quad_diag = outputs.new_ones((0, 1))
                    cls_hm = outputs.new_ones((0, self.num_classes))
                else:
                    gt_bboxes = labels[batch_idx, :num_gt, 1:5]
                    gt_classes = labels[batch_idx, :num_gt, 0]
                    gt_quads = labels[batch_idx, :num_gt, 5:13]
                    gt_sq = labels[batch_idx, :num_gt, 13] > 0.5
                    (
                        gt_matched_classes,
                        fg_mask,
                        pred_ious_this_matching,
                        matched_gt_inds,
                        num_fg_img,
                    ) = self.get_assignments(
                        batch_idx, num_gt, gt_bboxes, gt_classes, bbox_preds[batch_idx],
                        expanded_strides, x_shifts, y_shifts, cls_preds, obj_preds,
                    )
                    num_fg += num_fg_img
                    cls_target = (
                        F.one_hot(gt_matched_classes.to(torch.int64), self.num_classes)
                        * pred_ious_this_matching.unsqueeze(-1)
                    )
                    obj_target = fg_mask.unsqueeze(-1)
                    reg_target = gt_bboxes[matched_gt_inds]
                    quad_target = gt_quads[matched_gt_inds]
                    quad_sq = gt_sq[matched_gt_inds]
                    quad_diag = torch.sqrt(reg_target[:, 2:3] ** 2 + reg_target[:, 3:4] ** 2).clamp(min=16.0)
                    cls_hm = outputs.new_ones((int(fg_mask.sum()), self.num_classes))
                    if not h_sup and self.num_classes > 2:
                        cls_hm[:, 2] = 0.0
                    if self.use_l1:
                        l1_target = self.get_l1_target(
                            outputs.new_zeros((int(num_fg_img), 4)),
                            reg_target,
                            expanded_strides[0][fg_mask],
                            x_shifts=x_shifts[0][fg_mask],
                            y_shifts=y_shifts[0][fg_mask],
                        )

                obj_w = outputs.new_ones((total_num_anchors, 1))
                if self.ignore_boxes is not None:
                    ign = self.ignore_boxes[batch_idx]
                    if ign.numel() > 0:
                        ign_mask = _ignore_anchor_mask_xyxy(
                            ign, anchor_cx, anchor_cy, bbox_preds[batch_idx].detach(), self.ignore_overlap
                        )
                        obj_w[ign_mask & (~fg_mask)] = 0.0

                cls_targets.append(cls_target)
                cls_hand_masks.append(cls_hm)
                reg_targets.append(reg_target)
                obj_targets.append(obj_target.to(dtype))
                obj_weights.append(obj_w.to(dtype))
                fg_masks.append(fg_mask)
                quad_targets_list.append(quad_target)
                quad_square_list.append(quad_sq)
                quad_diag_list.append(quad_diag)
                if self.use_l1:
                    l1_targets.append(l1_target)

            cls_targets_t = torch.cat(cls_targets, 0)
            cls_hm_t = torch.cat(cls_hand_masks, 0)
            reg_targets_t = torch.cat(reg_targets, 0)
            obj_targets_t = torch.cat(obj_targets, 0)
            obj_weights_t = torch.cat(obj_weights, 0)
            fg_masks_t = torch.cat(fg_masks, 0)
            quad_targets_t = torch.cat(quad_targets_list, 0)
            quad_sq_t = torch.cat(quad_square_list, 0)
            quad_diag_t = torch.cat(quad_diag_list, 0)
            if self.use_l1:
                l1_targets_t = torch.cat(l1_targets, 0)

            num_fg = max(num_fg, 1.0)
            loss_iou = self.iou_loss(bbox_preds.view(-1, 4)[fg_masks_t], reg_targets_t).sum() / num_fg
            loss_obj = (self.bcewithlog_loss(obj_preds.view(-1, 1), obj_targets_t) * obj_weights_t).sum() / num_fg
            loss_cls = (
                self.bcewithlog_loss(cls_preds.view(-1, self.num_classes)[fg_masks_t], cls_targets_t) * cls_hm_t
            ).sum() / num_fg
            loss_l1 = (
                self.l1_loss(origin_preds.view(-1, 4)[fg_masks_t], l1_targets_t).sum() / num_fg
                if self.use_l1
                else outputs.new_tensor(0.0)
            )

            pred_q = quad_preds_px.view(-1, 8)[fg_masks_t]
            if pred_q.numel() > 0:
                loss_quad = compute_quad_corner_loss(pred_q, quad_targets_t, quad_diag_t, quad_sq_t).sum() / num_fg
                pq4 = pred_q.view(-1, 4, 2)
                gq4 = quad_targets_t.view(-1, 4, 2)
                pred_xyxy = torch.stack(
                    [pq4[:, :, 0].min(1).values, pq4[:, :, 1].min(1).values,
                     pq4[:, :, 0].max(1).values, pq4[:, :, 1].max(1).values],
                    dim=1,
                )
                gt_xyxy = torch.stack(
                    [gq4[:, :, 0].min(1).values, gq4[:, :, 1].min(1).values,
                     gq4[:, :, 0].max(1).values, gq4[:, :, 1].max(1).values],
                    dim=1,
                )
                loss_qgiou = _giou_loss_xyxy(pred_xyxy, gt_xyxy).sum() / num_fg
            else:
                loss_quad = outputs.new_tensor(0.0)
                loss_qgiou = outputs.new_tensor(0.0)

            reg_weight = 5.0
            total = (
                reg_weight * loss_iou
                + loss_obj
                + loss_cls
                + loss_l1
                + self.quad_loss_weight * loss_quad
                + self.quad_giou_weight * loss_qgiou
            )
            return total, loss_iou, loss_obj, loss_cls, loss_quad, loss_qgiou

    exp = get_exp(None, QUAD_ARCHS[arch]["exp_name"])
    exp.num_classes = num_classes
    model = exp.get_model()
    model.head = QuadIgnoreHead(model.head)

    if pretrained_path is not None and pretrained_path.is_file():
        from cardvision.export.checkpoint import load_checkpoint, state_dict_of

        sd = state_dict_of(load_checkpoint(pretrained_path, trust=trust_checkpoint))
        own = model.state_dict()
        is_quad_ckpt = any(k.startswith("head.quad_preds.") for k in sd)
        for k, v in sd.items():
            if k in own and own[k].shape == v.shape and (is_quad_ckpt or not k.startswith("head.cls_preds.")):
                own[k] = v
        model.load_state_dict(own, strict=True)
    return model


# --------------------------------------------------------------------------- multi-stream dataset & trainer
def _load_stream_records(spec: QuadStreamSpec) -> list[dict[str, Any]]:
    path = Path(spec.jsonl)
    if not path.is_file():
        raise FileNotFoundError(f"stream {spec.name!r}: manifest not found at {path}")
    root = Path(spec.root) if spec.root is not None else path.parent
    out: list[dict[str, Any]] = []
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line:
            continue
        rec = json.loads(line)
        img_path = Path(rec["image"])
        rec["_abs_image"] = str(img_path if img_path.is_absolute() else (root / img_path))
        rec["_hand_supervised"] = bool(rec.get("hand_supervised", spec.hand_supervised))
        rec["_has_cards"] = bool(rec.get("has_cards", spec.has_cards))
        out.append(rec)
    if not out:
        raise ValueError(f"stream {spec.name!r}: {path} has zero rows")
    return out


def _quad_collate(batch: list[tuple[Any, Any, Any, bool]]) -> tuple[Any, Any, list[Any], list[bool]]:
    import torch

    imgs = torch.stack([b[0] for b in batch], dim=0)
    targets = torch.stack([b[1] for b in batch], dim=0)
    ignores = [b[2] for b in batch]
    hand_sups = [b[3] for b in batch]
    return imgs, targets, ignores, hand_sups


def train_quad(
    config: QuadTrainConfig,
    out_dir: str | Path,
    *,
    init: str | Path | None = None,
    download_pretrained: bool = False,
    trust_checkpoint: bool = False,
    device: str = "auto",
    overwrite: bool = False,
    config_sha256: str | None = None,
    log: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Train a 3-class 4-corner quad YOLOX detector and save ``last.pth``, ``run.json``, and ``metrics.json``."""
    import cv2
    import torch
    from torch.utils.data import DataLoader, Dataset

    from cardvision.train_detector.model import RANDOM_INIT, learning_rate
    from cardvision.train_detector.trainer import (
        CHECKPOINT_NAME,
        DIVERGED_NAME,
        LOG_NAME,
        METRICS_NAME,
        RUN_RECORD,
        Diverged,
        choose_device,
    )

    say = log if log is not None else (lambda _line: None)
    out_dir = Path(out_dir)
    if (out_dir / CHECKPOINT_NAME).exists() and not overwrite:
        raise FileExistsError(f"{out_dir} already holds {CHECKPOINT_NAME}; pass --overwrite to replace it")

    chosen = choose_device(device)
    dev = torch.device(chosen)
    stream_rows = [(spec, _load_stream_records(spec)) for spec in config.streams]
    weights = [spec.weight for spec, _ in stream_rows]
    weight_sum = sum(weights)
    probs = [w / weight_sum for w in weights]

    random.seed(config.seed)
    np.random.seed(config.seed)
    torch.manual_seed(config.seed)

    named_init = init if init is not None else config.init
    ckpt_path: Path | None
    if named_init is None:
        ckpt_path = fetch_quad_pretrained(config.arch, download=download_pretrained)
    elif str(named_init) == RANDOM_INIT:
        ckpt_path = None
    else:
        ckpt_path = Path(named_init)
        if not ckpt_path.is_file():
            raise FileNotFoundError(f"{ckpt_path}: init checkpoint not found")

    model = build_yolox_quad(
        arch=config.arch,
        num_classes=config.num_classes,
        pretrained_path=ckpt_path,
        quad_loss_weight=config.quad_loss_weight,
        quad_giou_weight=config.quad_giou_weight,
        ignore_overlap=config.ignore_overlap,
        trust_checkpoint=trust_checkpoint,
    ).to(dev)
    ema = copy.deepcopy(model).eval()
    for p in ema.parameters():
        p.requires_grad_(False)

    opt_cfg = config.optimizer
    if opt_cfg.name == "sgd":
        optimizer: torch.optim.Optimizer = torch.optim.SGD(
            model.parameters(), lr=opt_cfg.lr, momentum=opt_cfg.momentum,
            weight_decay=opt_cfg.weight_decay, nesterov=True,
        )
    else:
        optimizer = torch.optim.AdamW(model.parameters(), lr=opt_cfg.lr, weight_decay=opt_cfg.weight_decay)

    class _QuadDataset(Dataset):
        def __init__(self) -> None:
            self.total = config.steps * config.batch_size
            self.no_aug_idx = config.no_augment_from * config.batch_size
            self.aug = config.augment

        def __len__(self) -> int:
            return self.total

        def _read_sample(self, rec: dict[str, Any]) -> tuple[np.ndarray, list[dict[str, Any]], list[list[float]]]:
            img = cv2.imread(rec["_abs_image"], cv2.IMREAD_COLOR)
            if img is None:
                raise FileNotFoundError(f"failed to decode training image {rec['_abs_image']}")
            boxes = rec.get("targets") if "targets" in rec else rec.get("boxes", [])
            ignores = rec.get("ignores") if "ignores" in rec else rec.get("ignore_boxes", [])
            return img, boxes, ignores

        def _project_sample(
            self,
            rec: dict[str, Any],
            rng: random.Random,
            *,
            use_aug: bool,
        ) -> tuple[np.ndarray, list[tuple[int, np.ndarray, bool]], list[list[float]]]:
            img, raw_boxes, raw_ignores = self._read_sample(rec)
            h, w = img.shape[:2]
            ow, oh = config.input_w, config.input_h
            if use_aug:
                h_mat = build_projective_matrix(w, h, ow, oh, rng, self.aug)
                canvas = cv2.warpPerspective(
                    img, h_mat, (ow, oh),
                    flags=cv2.INTER_LINEAR,
                    borderMode=cv2.BORDER_CONSTANT,
                    borderValue=(114, 114, 114),
                )
                canvas = random_photometric(canvas, rng, self.aug)
            else:
                ratio = min(oh / h, ow / w)
                nw, nh = int(round(w * ratio)), int(round(h * ratio))
                canvas = np.full((oh, ow, 3), 114, dtype=np.uint8)
                canvas[:nh, :nw] = cv2.resize(img, (nw, nh), interpolation=cv2.INTER_LINEAR)
                h_mat = np.array([[ratio, 0, 0], [0, ratio, 0], [0, 0, 1]], dtype=np.float32)

            min_short = max(9.0, 12.0 * (ow / 960.0))
            targets: list[tuple[int, np.ndarray, bool]] = []
            ign_out: list[list[float]] = []
            for b in raw_boxes:
                cls = int(b.get("cls", 0))
                if cls < 0 or cls >= config.num_classes:
                    continue
                if "quad" in b and b["quad"] is not None:
                    q_src = np.asarray(b["quad"], dtype=np.float32).reshape(4, 2)
                else:
                    bx, by, bw, bh = [float(v) for v in b["box"]]
                    q_src = np.array([[bx, by], [bx + bw, by], [bx + bw, by + bh], [bx, by + bh]], dtype=np.float32)
                q_dst = transform_points_homography(q_src, h_mat)
                if not np.all(np.isfinite(q_dst)):
                    continue
                x0, y0 = float(q_dst[:, 0].min()), float(q_dst[:, 1].min())
                x1, y1 = float(q_dst[:, 0].max()), float(q_dst[:, 1].max())
                cx0, cy0 = max(0.0, x0), max(0.0, y0)
                cx1, cy1 = min(float(ow), x1), min(float(oh), y1)
                orig_area = max(1.0, (x1 - x0) * (y1 - y0))
                in_area = max(0.0, cx1 - cx0) * max(0.0, cy1 - cy0)
                if in_area <= 0.0:
                    continue
                vis_frac = in_area / orig_area
                short_side = min(cx1 - cx0, cy1 - cy0)
                if vis_frac < 0.40 or short_side < min_short:
                    if in_area > 48.0:
                        ign_out.append([cx0, cy0, cx1, cy1])
                    continue
                is_card = cls != 2
                q_canon, ratio_sl = canonicalize_quad_np(q_dst, is_card=is_card)
                is_sq = (not is_card) or (ratio_sl >= 0.88)
                targets.append((cls, q_canon, is_sq))

            for ig in raw_ignores:
                if len(ig) == 4:
                    ix0, iy0, ix1, iy1 = [float(v) for v in ig]
                    ic = np.array([[ix0, iy0], [ix1, iy0], [ix1, iy1], [ix0, iy1]], dtype=np.float32)
                    idst = transform_points_homography(ic, h_mat)
                    if not np.all(np.isfinite(idst)):
                        continue
                    nx0 = float(np.clip(idst[:, 0].min(), 0.0, ow - 1))
                    ny0 = float(np.clip(idst[:, 1].min(), 0.0, oh - 1))
                    nx1 = float(np.clip(idst[:, 0].max(), 0.0, ow - 1))
                    ny1 = float(np.clip(idst[:, 1].max(), 0.0, oh - 1))
                    if (nx1 - nx0) > 4.0 and (ny1 - ny0) > 4.0:
                        ign_out.append([nx0, ny0, nx1, ny1])
            return canvas, targets, ign_out

        def _mosaic(
            self, rng: random.Random
        ) -> tuple[np.ndarray, list[tuple[int, np.ndarray, bool]], list[list[float]], bool]:
            ow, oh = config.input_w, config.input_h
            yc = rng.randint(int(oh * 0.32), int(oh * 0.68))
            xc = rng.randint(int(ow * 0.32), int(ow * 0.68))
            canvas = np.full((oh, ow, 3), 114, dtype=np.uint8)
            all_t: list[tuple[int, np.ndarray, bool]] = []
            all_i: list[list[float]] = []
            hand_sup = True
            min_short = max(9.0, 12.0 * (ow / 960.0))
            for dx0, dy0, dx1, dy1 in ((0, 0, xc, yc), (xc, 0, ow, yc), (0, yc, xc, oh), (xc, yc, ow, oh)):
                s_idx = rng.choices(range(len(stream_rows)), weights=probs, k=1)[0]
                _, rows = stream_rows[s_idx]
                rec = rows[rng.randrange(len(rows))]
                hand_sup = hand_sup and bool(rec["_hand_supervised"])
                tile_img, tile_t, tile_i = self._project_sample(rec, rng, use_aug=True)
                tw, th = dx1 - dx0, dy1 - dy0
                sx0 = rng.randint(0, max(0, ow - tw))
                sy0 = rng.randint(0, max(0, oh - th))
                canvas[dy0:dy1, dx0:dx1] = tile_img[sy0 : sy0 + th, sx0 : sx0 + tw]
                ox, oy = float(dx0 - sx0), float(dy0 - sy0)
                for cls, q, is_sq in tile_t:
                    q_sh = q.copy()
                    q_sh[:, 0] += ox
                    q_sh[:, 1] += oy
                    x0, y0 = float(q_sh[:, 0].min()), float(q_sh[:, 1].min())
                    x1, y1 = float(q_sh[:, 0].max()), float(q_sh[:, 1].max())
                    cx0, cy0 = max(float(dx0), x0), max(float(dy0), y0)
                    cx1, cy1 = min(float(dx1), x1), min(float(dy1), y1)
                    orig_a = max(1.0, (x1 - x0) * (y1 - y0))
                    in_a = max(0.0, cx1 - cx0) * max(0.0, cy1 - cy0)
                    if in_a <= 0.0:
                        continue
                    if (in_a / orig_a) < 0.40 or min(cx1 - cx0, cy1 - cy0) < min_short:
                        if in_a > 48.0:
                            all_i.append([cx0, cy0, cx1, cy1])
                        continue
                    all_t.append((cls, q_sh, is_sq))
                for ix0, iy0, ix1, iy1 in tile_i:
                    nx0, ny0 = max(float(dx0), ix0 + ox), max(float(dy0), iy0 + oy)
                    nx1, ny1 = min(float(dx1), ix1 + ox), min(float(dy1), iy1 + oy)
                    if (nx1 - nx0) > 4.0 and (ny1 - ny0) > 4.0:
                        all_i.append([nx0, ny0, nx1, ny1])
            return canvas, all_t, all_i, hand_sup

        def __getitem__(self, idx: int):
            rng = random.Random(config.seed * 1_000_003 + idx * 7919)
            use_aug = idx < self.no_aug_idx
            if use_aug and rng.random() < self.aug.mosaic_prob:
                canvas, targets, ign, hand_sup = self._mosaic(rng)
            else:
                s_idx = rng.choices(range(len(stream_rows)), weights=probs, k=1)[0]
                _, rows = stream_rows[s_idx]
                rec = rows[rng.randrange(len(rows))]
                canvas, targets, ign = self._project_sample(rec, rng, use_aug=use_aug)
                hand_sup = bool(rec["_hand_supervised"])

            max_t = self.aug.max_targets
            t_arr = np.zeros((max_t, 14), dtype=np.float32)
            for k, (cls, q, is_sq) in enumerate(targets[:max_t]):
                x0, x1 = float(q[:, 0].min()), float(q[:, 0].max())
                y0, y1 = float(q[:, 1].min()), float(q[:, 1].max())
                t_arr[k, 0] = float(cls)
                t_arr[k, 1:5] = [0.5 * (x0 + x1), 0.5 * (y0 + y1), x1 - x0, y1 - y0]
                t_arr[k, 5:13] = q.reshape(8)
                t_arr[k, 13] = 1.0 if is_sq else 0.0

            img_t = torch.from_numpy(np.ascontiguousarray(canvas.transpose(2, 0, 1), dtype=np.float32))
            ign_t = torch.tensor(ign, dtype=torch.float32) if ign else torch.zeros((0, 4), dtype=torch.float32)
            return img_t, torch.from_numpy(t_arr), ign_t, hand_sup

    out_dir.mkdir(parents=True, exist_ok=True)
    record = {
        "format": QUAD_RECORD_FORMAT,
        "formatVersion": QUAD_RECORD_VERSION,
        "arch": config.arch,
        "quad": True,
        "input": [config.input_w, config.input_h],
        "classes": config.num_classes,
        "seed": config.seed,
        "steps": config.steps,
        "config": config.to_json(),
        "configSha256": config_sha256,
        "init": str(ckpt_path) if ckpt_path is not None else RANDOM_INIT,
        "streams": {spec.name: {"count": len(rows), "weight": spec.weight} for spec, rows in stream_rows},
        "device": chosen,
    }
    (out_dir / RUN_RECORD).write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")

    loader = DataLoader(
        _QuadDataset(),
        batch_size=config.batch_size,
        shuffle=False,
        num_workers=config.workers,
        collate_fn=_quad_collate,
        drop_last=True,
        pin_memory=dev.type == "cuda",
    )

    use_amp = dev.type == "cuda"
    amp_dtype = torch.bfloat16 if (use_amp and torch.cuda.is_bf16_supported()) else torch.float16
    scaler = torch.amp.GradScaler("cuda", enabled=use_amp and amp_dtype == torch.float16)

    losses: list[float] = []
    started = time.time()
    model.train()
    say(f"training quad {config.arch} ({config.input_w}x{config.input_h}) for {config.steps} steps on {chosen}")

    with open(out_dir / LOG_NAME, "w", encoding="utf-8") as log_file:
        for step, (imgs, targets, ignores, hand_sups) in enumerate(loader):
            lr = learning_rate(step, opt_cfg.lr, opt_cfg.warmup_steps, config.no_augment_from, opt_cfg.final_lr_ratio)
            for pg in optimizer.param_groups:
                pg["lr"] = lr
            model.head.use_l1 = step >= config.no_augment_from
            model.head.ignore_boxes = [ig.to(dev) for ig in ignores]
            model.head.hand_supervised = hand_sups
            imgs = imgs.to(dev, non_blocking=True)
            targets = targets.to(dev, non_blocking=True)

            optimizer.zero_grad(set_to_none=True)
            with torch.amp.autocast(dev.type, dtype=amp_dtype, enabled=use_amp):
                out = model(imgs, targets)
            loss = out["total_loss"] if isinstance(out, dict) else out[0]
            if not torch.isfinite(loss):
                (out_dir / DIVERGED_NAME).write_text(json.dumps({"step": step + 1}) + "\n", encoding="utf-8")
                raise Diverged(f"quad detector loss diverged at step {step + 1}")
            if scaler.is_enabled():
                scaler.scale(loss).backward()
                scaler.unscale_(optimizer)
                torch.nn.utils.clip_grad_norm_(model.parameters(), opt_cfg.grad_clip)
                scaler.step(optimizer)
                scaler.update()
            else:
                loss.backward()
                torch.nn.utils.clip_grad_norm_(model.parameters(), opt_cfg.grad_clip)
                optimizer.step()

            decay = opt_cfg.ema_decay * (1.0 - math.exp(-(step + 1) / 200.0))
            with torch.no_grad():
                msd = model.state_dict()
                for k, v in ema.state_dict().items():
                    if v.dtype.is_floating_point:
                        v.mul_(decay).add_(msd[k].detach(), alpha=1.0 - decay)
                    else:
                        v.copy_(msd[k])

            loss_val = float(loss.detach())
            losses.append(loss_val)
            log_file.write(json.dumps({"step": step + 1, "lr": lr, "total_loss": loss_val}) + "\n")
            log_file.flush()
            if step < 2 or (step + 1) % 50 == 0 or step + 1 == config.steps:
                say(f"step {step + 1}/{config.steps}  lr {lr:.6f}  loss {loss_val:.4f}")

    summary = {
        "arch": config.arch,
        "quad": True,
        "input": [config.input_w, config.input_h],
        "classes": config.num_classes,
        "steps": len(losses),
        "firstLoss": losses[0],
        "lastLoss": losses[-1],
        "wallMinutes": round((time.time() - started) / 60.0, 2),
        "device": chosen,
    }
    ckpt_tmp = out_dir / (CHECKPOINT_NAME + ".tmp")
    torch.save(
        {
            "model": {k: v.detach().cpu() for k, v in ema.state_dict().items()},
            "raw": {k: v.detach().cpu() for k, v in model.state_dict().items()},
            "arch": config.arch,
            "quad": True,
            "input": [config.input_w, config.input_h],
            "num_classes": config.num_classes,
            "summary": summary,
            "config": config.to_json(),
        },
        ckpt_tmp,
    )
    os.replace(ckpt_tmp, out_dir / CHECKPOINT_NAME)
    (out_dir / METRICS_NAME).write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    return summary
