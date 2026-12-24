# SPDX-License-Identifier: Apache-2.0
"""Expose an internal mid-layer spatial feature map on an exported ONNX recognizer.

Zero retraining and zero added weights: an ``Identity`` node aliases an already-computed 4D
feature map ``[batch, C, H, W]`` as a second graph output named ``spatial``. Existing callers
that request only ``embeddings`` (output 0) are unaffected; callers with a ``SpatialStage``
request ``["embeddings", "spatial"]`` in a single forward pass.
"""

from __future__ import annotations

import math
from pathlib import Path
from typing import Any

SPATIAL_OUTPUT = "spatial"
PATCH_TOKENS_OUTPUT = "patch_tokens"
SPATIAL_OUTPUTS = (SPATIAL_OUTPUT, PATCH_TOKENS_OUTPUT)
_PREFERRED_SPATIAL_SIDE = 8


def resolve_spatial_output(session: Any, spatial_output: str | None = None) -> tuple[str, str, int, int, int]:
    """Identify the recognizer session's spatial output tensor.

    Returns ``(output_name, layout, channels, grid_h, grid_w)`` where ``layout`` is ``"nchw"``
    for 4D ``[B, C, H, W]`` (CNN ``spatial``) or ``"npc"`` for 3D ``[B, H*W, C]`` (ViT
    ``patch_tokens`` with square grid ``H == W``).
    """
    outputs = session.get_outputs()
    by_name = {o.name: o for o in outputs}
    if spatial_output is not None:
        if spatial_output not in by_name:
            raise ValueError(
                f"recognizer model has no {spatial_output!r} output (outputs: {list(by_name)}); "
                "expose it with cardvision build-spatial --model-out"
            )
        meta = by_name[spatial_output]
    else:
        meta = next((by_name[name] for name in SPATIAL_OUTPUTS if name in by_name), None)
        if meta is None:
            raise ValueError(
                f"recognizer model has no spatial output ({SPATIAL_OUTPUTS}; outputs: {list(by_name)}); "
                "expose it with cardvision build-spatial --model-out"
            )
    shape = meta.shape
    if len(shape) == 4 and all(isinstance(d, int) and d > 0 for d in shape[1:]):
        return meta.name, "nchw", int(shape[1]), int(shape[2]), int(shape[3])
    if len(shape) == 3 and isinstance(shape[1], int) and shape[1] > 0 and isinstance(shape[2], int) and shape[2] > 0:
        side = math.isqrt(int(shape[1]))
        if side * side == int(shape[1]):
            return meta.name, "npc", int(shape[2]), side, side
    raise ValueError(
        f"{meta.name!r} output must have static [B, C, H, W] or square [B, S*S, C] shape, got {shape}"
    )


def _tensor_shapes(model: Any) -> dict[str, list[int]]:
    """Map tensor name to static integer dims (0 for dynamic dims) after ONNX shape inference."""
    import onnx

    inferred = onnx.shape_inference.infer_shapes(model)
    shapes: dict[str, list[int]] = {}
    for vi in (*inferred.graph.input, *inferred.graph.value_info, *inferred.graph.output):
        ttype = vi.type.tensor_type
        if not ttype.HasField("shape"):
            continue
        shapes[vi.name] = [int(dim.dim_value) if dim.dim_value else 0 for dim in ttype.shape.dim]
    return shapes


def _final_gap_input(model: Any) -> str | None:
    """Input tensor of the final GlobalAveragePool feeding the projection head (skipping SE blocks)."""
    producer = {out: node for node in model.graph.node for out in node.output}
    gemm = next((n for n in reversed(model.graph.node) if n.op_type in ("Gemm", "MatMul")), None)
    if gemm is not None:
        cur = producer.get(gemm.input[0])
        while cur is not None and cur.op_type in ("Flatten", "Reshape", "Squeeze", "Dropout"):
            cur = producer.get(cur.input[0])
        if cur is not None and cur.op_type == "GlobalAveragePool":
            return str(cur.input[0])
    gap = next((n for n in reversed(model.graph.node) if n.op_type == "GlobalAveragePool"), None)
    return str(gap.input[0]) if gap is not None else None


def find_spatial_layer(model: Any, layer: str | None = None) -> tuple[str, int, int, int]:
    """Locate ``(tensor_name, channels, height, width)`` for the recognizer's spatial feature map.

    When ``layer`` is omitted, prefers the last 4D feature map of spatial size ``8x8`` produced by
    an ``Add`` (residual block output) or activation/conv node right before the final stride-2
    downsample; on models with no ``8x8`` stage (such as tiny synthetic test models), falls back
    to the final ``GlobalAveragePool`` input tensor.
    """
    shapes = _tensor_shapes(model)
    if layer is not None:
        dims = shapes.get(layer)
        if dims is None or len(dims) != 4 or dims[1] <= 0 or dims[2] <= 0 or dims[3] <= 0:
            raise ValueError(f"layer {layer!r} was not found with a known 4D shape [B, C, H, W]")
        return layer, dims[1], dims[2], dims[3]

    # Prefer the last 8x8 residual Add output (e.g. MobileNetV3 features.8/Add_output_0 [B, 48, 8, 8]),
    # then any last 8x8 activation/Conv output whose channel count is compact (<= 128).
    preferred_add: tuple[str, int, int, int] | None = None
    preferred_any: tuple[str, int, int, int] | None = None
    for node in model.graph.node:
        for out in node.output:
            dims = shapes.get(out)
            if dims is None or len(dims) != 4:
                continue
            _, c, h, w = dims
            if h == _PREFERRED_SPATIAL_SIDE and w == _PREFERRED_SPATIAL_SIDE and c > 0:
                if node.op_type == "Add":
                    preferred_add = (out, c, h, w)
                elif node.op_type in ("HardSwish", "Relu", "Clip", "Conv", "BatchNormalization") and c <= 128:
                    preferred_any = (out, c, h, w)
    if preferred_add is not None:
        return preferred_add
    if preferred_any is not None:
        return preferred_any

    # Fallback: input of the final GlobalAveragePool (works on any ConvNet, including tiny toy models).
    gap_in = _final_gap_input(model)
    if gap_in is not None:
        dims = shapes.get(gap_in)
        if dims is not None and len(dims) == 4 and dims[1] > 0 and dims[2] > 0 and dims[3] > 0:
            return gap_in, dims[1], dims[2], dims[3]
    raise ValueError("could not locate a 4D spatial feature map [B, C, H, W] in this ONNX recognizer")


def expose_spatial_output(
    source: str | Path,
    destination: str | Path,
    *,
    layer: str | None = None,
) -> dict[str, Any]:
    """Write a copy of ``source`` exposing its mid-layer spatial feature map as output ``spatial``.

    Idempotent: if ``source`` already has a ``spatial`` output and no explicit ``layer`` override
    is requested, copies the validated model unchanged and returns its shape metadata.
    """
    import onnx
    from onnx import TensorProto, helper

    model = onnx.load(str(source))
    existing = next((o for o in model.graph.output if o.name == SPATIAL_OUTPUT), None)
    if existing is not None and layer is None:
        dims = [int(d.dim_value) if d.dim_value else 0 for d in existing.type.tensor_type.shape.dim]
        if len(dims) != 4 or dims[1] <= 0 or dims[2] <= 0 or dims[3] <= 0:
            raise ValueError(f"existing {SPATIAL_OUTPUT!r} output does not have static [B, C, H, W] shape")
        onnx.checker.check_model(model)
        Path(destination).parent.mkdir(parents=True, exist_ok=True)
        onnx.save(model, str(destination))
        return {"layer": SPATIAL_OUTPUT, "channels": dims[1], "grid": [dims[2], dims[3]]}

    if existing is not None:
        model.graph.output.remove(existing)
        for node in list(model.graph.node):
            if SPATIAL_OUTPUT in node.output:
                model.graph.node.remove(node)

    tensor_name, channels, height, width = find_spatial_layer(model, layer=layer)
    model.graph.node.append(helper.make_node("Identity", [tensor_name], [SPATIAL_OUTPUT], name="__spatial_identity"))
    model.graph.output.append(
        helper.make_tensor_value_info(SPATIAL_OUTPUT, TensorProto.FLOAT, ["batch", channels, height, width])
    )
    onnx.checker.check_model(model)
    Path(destination).parent.mkdir(parents=True, exist_ok=True)
    onnx.save(model, str(destination))
    return {"layer": tensor_name, "channels": channels, "grid": [height, width]}
