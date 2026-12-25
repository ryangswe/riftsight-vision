# SPDX-License-Identifier: Apache-2.0
"""Native DINOv2-Small spatial recognizer (``dinov2_224`` contract) & occlusion-robust trainer.

Matches the shipped ``universal_dinov2_s_spatial.onnx`` contract:
  - input: ``image`` ``[batch, 3, 224, 224]`` float32 in ``[0, 1]`` (ImageNet RGB mean/std
    applied inside the graph);
  - output 0: ``embedding`` ``[batch, dim]`` float32 L2-normalized (default ``dim=256``);
  - output 1 (when ``return_spatial=True``): ``patch_tokens`` ``[batch, 256, C]`` float32
    (16x16 spatial patch grid fed into ``cardvision build-spatial`` / ``SpatialStage`` v2).

Supports Apache-2.0 ``dinov2_vits14`` (via ``timm`` or ``torch.hub``) as well as a lightweight
zero-download ``patch_vit_tiny`` pure-PyTorch ViT for offline unit and export tests.
"""

from __future__ import annotations

import json
import math
import os
import time
from collections.abc import Callable, Mapping
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

import numpy as np

from cardvision.core.preprocess import DINOV2_224, DINOV2_224_SIZE

DINOV2_BACKBONES = ("dinov2_vits14", "patch_vit_tiny")
IMAGENET_MEAN = (0.485, 0.456, 0.406)
IMAGENET_STD = (0.229, 0.224, 0.225)
DEFAULT_DINOV2_DIM = 256


@dataclass(frozen=True)
class DinoV2TrainConfig:
    """Validated recipe for occlusion-robust ``dinov2_224`` recognizer training."""

    backbone: str = "dinov2_vits14"
    dim: int = DEFAULT_DINOV2_DIM
    contract: str = DINOV2_224
    pretrained: bool = True
    freeze_blocks: int = 6
    epochs: int = 12
    batch_size: int = 64
    lr: float = 1.0e-4
    weight_decay: float = 1.0e-4
    warmup_epochs: int = 1
    arcface_scale: float = 32.0
    arcface_margin: float = 0.20
    occlusion_prob: float = 0.50
    occlusion_area_range: tuple[float, float] = (0.10, 0.45)
    seed: int = 2026
    catalog: str = ""
    art: str = ""

    def to_json(self) -> dict[str, Any]:
        return asdict(self)


def parse_dinov2_config(raw: Mapping[str, Any], *, base_dir: Path | None = None) -> DinoV2TrainConfig:
    """Parse and validate a ``dinov2_224`` recognizer recipe mapping."""
    model_raw = raw.get("model") if isinstance(raw.get("model"), Mapping) else {}
    opt_raw = raw.get("optimizer") if isinstance(raw.get("optimizer"), Mapping) else {}
    loss_raw = raw.get("loss") if isinstance(raw.get("loss"), Mapping) else {}
    data_raw = raw.get("data") if isinstance(raw.get("data"), Mapping) else {}
    aug_raw = raw.get("augment") if isinstance(raw.get("augment"), Mapping) else {}

    backbone = str(model_raw.get("backbone", raw.get("backbone", "dinov2_vits14")))
    if backbone not in DINOV2_BACKBONES:
        raise ValueError(f"unsupported recognizer backbone {backbone!r}; expected one of {DINOV2_BACKBONES}")
    dim = int(model_raw.get("dim", raw.get("dim", DEFAULT_DINOV2_DIM)))
    if dim < 8:
        raise ValueError(f"dim must be >= 8, got {dim}")
    contract = str(raw.get("contract", DINOV2_224))
    if contract != DINOV2_224:
        raise ValueError(f"DINOv2 recognizer requires contract={DINOV2_224!r}, got {contract!r}")

    def _resolve(val: Any) -> str:
        if not val:
            return ""
        p = Path(str(val))
        return str(p if (p.is_absolute() or base_dir is None) else (base_dir / p))

    occ_range = aug_raw.get("occlusion_area_range", (0.10, 0.45))
    return DinoV2TrainConfig(
        backbone=backbone,
        dim=dim,
        contract=contract,
        pretrained=bool(model_raw.get("pretrained", raw.get("pretrained", True))),
        freeze_blocks=int(model_raw.get("freeze_blocks", raw.get("freeze_blocks", 6))),
        epochs=int(raw.get("epochs", 12)),
        batch_size=int(raw.get("batch", raw.get("batch_size", 64))),
        lr=float(opt_raw.get("lr", 1.0e-4)),
        weight_decay=float(opt_raw.get("weight_decay", 1.0e-4)),
        warmup_epochs=int(opt_raw.get("warmup_epochs", 1)),
        arcface_scale=float(loss_raw.get("arcface_scale", 32.0)),
        arcface_margin=float(loss_raw.get("arcface_margin", 0.20)),
        occlusion_prob=float(aug_raw.get("occlusion_prob", 0.50)),
        occlusion_area_range=(float(occ_range[0]), float(occ_range[1])),
        seed=int(raw.get("seed", 2026)),
        catalog=_resolve(data_raw.get("catalog", "")),
        art=_resolve(data_raw.get("art", "")),
    )


def apply_occlusion_cutout(
    batch: np.ndarray,
    rng: np.random.Generator,
    *,
    prob: float = 0.50,
    area_range: tuple[float, float] = (0.10, 0.45),
) -> np.ndarray:
    """Apply random rectangular/edge occlusions to a ``(B, 3, H, W)`` float32 ``[0, 1]`` batch.

    Models fingers, hands, and stacked overlapping cards during occlusion-robust ViT training.
    """
    out = np.array(batch, dtype=np.float32, copy=True)
    if out.ndim != 4 or prob <= 0.0:
        return out
    bsz, _, h, w = out.shape
    lo, hi = area_range
    for i in range(bsz):
        if rng.random() >= prob:
            continue
        target_area = rng.uniform(lo, hi) * h * w
        aspect = rng.uniform(0.35, 2.8)
        oh = max(4, min(h, int(round(math.sqrt(target_area * aspect)))))
        ow = max(4, min(w, int(round(math.sqrt(target_area / aspect)))))
        y0 = int(rng.integers(0, max(1, h - oh + 1)))
        x0 = int(rng.integers(0, max(1, w - ow + 1)))
        fill = rng.uniform(0.05, 0.85, size=(3, 1, 1)).astype(np.float32)
        out[i, :, y0 : y0 + oh, x0 : x0 + ow] = fill
    return out


def build_dinov2_encoder(
    backbone: str = "dinov2_vits14",
    dim: int = DEFAULT_DINOV2_DIM,
    *,
    pretrained: bool = False,
    return_spatial: bool = True,
) -> Any:
    """Build a ``DinoV2SpatialEncoder`` (``dinov2_vits14`` or offline ``patch_vit_tiny``)."""
    import torch
    import torch.nn as nn
    import torch.nn.functional as F

    if backbone not in DINOV2_BACKBONES:
        raise ValueError(f"unsupported backbone {backbone!r}; expected one of {DINOV2_BACKBONES}")

    class _PatchViTTiny(nn.Module):
        """Lightweight pure-PyTorch 16x16 patch encoder matching DINOv2's (cls, patch_tokens) API."""

        embed_dim = 32

        def __init__(self) -> None:
            super().__init__()
            self.patch_embed = nn.Conv2d(3, self.embed_dim, kernel_size=14, stride=14)
            self.norm = nn.LayerNorm(self.embed_dim)
            self.mlp = nn.Sequential(
                nn.Linear(self.embed_dim, self.embed_dim),
                nn.GELU(),
                nn.Linear(self.embed_dim, self.embed_dim),
            )

        def forward_features_tokens(self, x: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
            # (B, 3, 224, 224) -> (B, C, 16, 16) -> (B, 256, C)
            tokens = self.patch_embed(x).flatten(2).transpose(1, 2)
            tokens = self.norm(tokens + self.mlp(tokens))
            cls_tok = tokens.mean(dim=1)
            return cls_tok, tokens

    class _TimmDinoV2Adapter(nn.Module):
        def __init__(self, use_pretrained: bool) -> None:
            super().__init__()
            try:
                import timm

                self.vit = timm.create_model(
                    "vit_small_patch14_dinov2.lvd142m",
                    pretrained=use_pretrained,
                    num_classes=0,
                    img_size=DINOV2_224_SIZE,
                )
                self.embed_dim = int(self.vit.embed_dim)
                self._backend = "timm"
            except ImportError:
                if not use_pretrained:
                    raise RuntimeError(
                        "dinov2_vits14 requires `timm` (`pip install timm`) or `pretrained=True` with torch.hub"
                    ) from None
                self.vit = torch.hub.load("facebookresearch/dinov2", "dinov2_vits14")
                self.embed_dim = int(self.vit.embed_dim)
                self._backend = "hub"

        def forward_features_tokens(self, x: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
            if self._backend == "timm":
                feats = self.vit.forward_features(x)
                n_prefix = getattr(self.vit, "num_prefix_tokens", 1)
                return feats[:, 0, :], feats[:, n_prefix:, :]
            out = self.vit.forward_features(x)
            return out["x_norm_clstoken"], out["x_norm_patchtokens"]

    class DinoV2SpatialEncoder(nn.Module):
        """``dinov2_224`` encoder with built-in ImageNet norm and optional ``patch_tokens`` output."""

        def __init__(self) -> None:
            super().__init__()
            self.backbone_name = backbone
            self.return_spatial = return_spatial
            self.backbone = _PatchViTTiny() if backbone == "patch_vit_tiny" else _TimmDinoV2Adapter(pretrained)
            self.embed_dim = int(self.backbone.embed_dim)
            self.proj = nn.Linear(self.embed_dim, dim)
            self.register_buffer("rgb_mean", torch.tensor(IMAGENET_MEAN, dtype=torch.float32).view(1, 3, 1, 1))
            self.register_buffer("rgb_std", torch.tensor(IMAGENET_STD, dtype=torch.float32).view(1, 3, 1, 1))

        def forward(self, image: torch.Tensor):
            x = (image - self.rgb_mean) / self.rgb_std
            cls_tok, patch_tokens = self.backbone.forward_features_tokens(x)
            emb = F.normalize(self.proj(cls_tok), dim=-1)
            if self.return_spatial:
                return emb, patch_tokens
            return emb

    return DinoV2SpatialEncoder()


def train_dinov2_recognizer(
    config: DinoV2TrainConfig,
    out_dir: str | Path,
    *,
    device: str | None = None,
    overwrite: bool = False,
    log: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Fine-tune a ``DinoV2SpatialEncoder`` with ArcFace + synthetic occlusion cutouts."""
    import torch
    import torch.nn as nn
    import torch.nn.functional as F
    from PIL import Image

    from cardvision.core.catalog import load_catalog
    from cardvision.core.device import pick_device
    from cardvision.core.preprocess import dinov2_224

    say = log if log is not None else (lambda _line: None)
    out_dir = Path(out_dir)
    best_path = out_dir / "best.pt"
    last_path = out_dir / "last.pt"
    if (best_path.exists() or last_path.exists()) and not overwrite:
        raise FileExistsError(f"{out_dir} already holds recognizer checkpoints; pass --overwrite to replace")
    if not config.catalog or not config.art:
        raise ValueError("DINOv2 training config requires [data] catalog and art paths")

    catalog = load_catalog(config.catalog)
    art_root = Path(config.art)
    samples: list[tuple[np.ndarray, int]] = []
    class_to_idx: dict[str, int] = {}
    for card in catalog.cards:
        if not card.art:
            continue
        p = art_root / card.art
        if not p.is_file():
            continue
        label = card.name if catalog.identity == "name" else card.id
        cls_id = class_to_idx.setdefault(label, len(class_to_idx))
        rgb = np.asarray(Image.open(p).convert("RGB"))
        samples.append((dinov2_224(rgb), cls_id))
    if not samples:
        raise ValueError(f"no readable card art images found under {art_root} for catalog {config.catalog}")

    chosen = device or pick_device(allow_mps=True)
    dev = torch.device(chosen)
    torch.manual_seed(config.seed)
    rng = np.random.default_rng(config.seed)

    model = build_dinov2_encoder(
        backbone=config.backbone,
        dim=config.dim,
        pretrained=config.pretrained,
        return_spatial=False,
    ).to(dev)
    vit_mod = getattr(model.backbone, "vit", None)
    if vit_mod is not None and config.freeze_blocks > 0:
        for attr in ("patch_embed", "pos_embed", "cls_token"):
            part = getattr(vit_mod, attr, None)
            if isinstance(part, nn.Module):
                for p in part.parameters():
                    p.requires_grad_(False)
            elif isinstance(part, nn.Parameter):
                part.requires_grad_(False)
        blocks = getattr(vit_mod, "blocks", None)
        if blocks is not None:
            for blk in list(blocks)[: config.freeze_blocks]:
                for p in blk.parameters():
                    p.requires_grad_(False)
    num_classes = len(class_to_idx)
    arc_weight = nn.Parameter(F.normalize(torch.randn(num_classes, config.dim, device=dev), dim=-1))
    trainable_params = [p for p in model.parameters() if p.requires_grad] + [arc_weight]
    optimizer = torch.optim.AdamW(
        trainable_params,
        lr=config.lr,
        weight_decay=config.weight_decay,
    )

    out_dir.mkdir(parents=True, exist_ok=True)
    started = time.time()
    best_loss = float("inf")
    epoch_losses: list[float] = []
    n_samples = len(samples)

    for epoch in range(config.epochs):
        if config.warmup_epochs > 0 and epoch < config.warmup_epochs:
            lr_now = config.lr * (epoch + 1) / config.warmup_epochs
        else:
            span = max(1, config.epochs - config.warmup_epochs)
            prog = (epoch - config.warmup_epochs) / span
            lr_now = config.lr * 0.5 * (1.0 + math.cos(math.pi * min(1.0, prog)))
        for pg in optimizer.param_groups:
            pg["lr"] = max(lr_now, config.lr * 0.01)
        order = rng.permutation(n_samples)
        model.train()
        running = 0.0
        steps = 0
        for start in range(0, n_samples, config.batch_size):
            batch_idx = order[start : start + config.batch_size]
            imgs_np = np.stack([samples[int(i)][0] for i in batch_idx], axis=0)
            imgs_np = apply_occlusion_cutout(
                imgs_np,
                rng,
                prob=config.occlusion_prob,
                area_range=config.occlusion_area_range,
            )
            labels = torch.tensor([samples[int(i)][1] for i in batch_idx], dtype=torch.long, device=dev)
            imgs = torch.from_numpy(imgs_np).to(dev)

            optimizer.zero_grad(set_to_none=True)
            embs = model(imgs)
            w_norm = F.normalize(arc_weight, dim=-1)
            cos = F.linear(embs, w_norm).clamp(-1.0 + 1e-6, 1.0 - 1e-6)
            theta = torch.acos(cos)
            target_logits = torch.cos(theta + config.arcface_margin)
            one_hot = F.one_hot(labels, num_classes).to(cos.dtype)
            logits = (one_hot * target_logits + (1.0 - one_hot) * cos) * config.arcface_scale
            loss = F.cross_entropy(logits, labels)
            loss.backward()
            optimizer.step()
            running += float(loss.detach())
            steps += 1

        mean_loss = running / max(1, steps)
        epoch_losses.append(mean_loss)
        say(f"epoch {epoch + 1}/{config.epochs}  loss {mean_loss:.4f}")
        state = {"model": {k: v.detach().cpu() for k, v in model.state_dict().items()},
                 "backbone": config.backbone, "dim": config.dim, "contract": config.contract}
        torch.save(state, last_path)
        if mean_loss < best_loss:
            best_loss = mean_loss
            torch.save(state, best_path)

    summary = {
        "backbone": config.backbone,
        "dim": config.dim,
        "contract": config.contract,
        "classes": num_classes,
        "samples": n_samples,
        "epochs": config.epochs,
        "firstLoss": epoch_losses[0],
        "lastLoss": epoch_losses[-1],
        "bestLoss": best_loss,
        "wallSeconds": round(time.time() - started, 2),
        "device": chosen,
    }
    (out_dir / "run.json").write_text(
        json.dumps({"config": config.to_json(), "summary": summary}, indent=2) + "\n",
        encoding="utf-8",
    )
    return summary
