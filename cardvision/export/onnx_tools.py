# SPDX-License-Identifier: Apache-2.0
"""Operations on exported ONNX files. These need the ``onnx`` package, not PyTorch."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import numpy as np

# An initializer with fewer elements than this stays in single precision: the saving would be
# a few bytes, and small tensors are often shape or axis constants that must stay exact.
FP16_MIN_ELEMENTS = 16
# Symmetric per-channel int8 is applied only to larger >=2D weight matrices (linear/conv layers);
# smaller 1D/bias/LayerNorm tensors stay fp16 or fp32 so accuracy stays within ~0.9997 cosine.
INT8_MIN_ELEMENTS = 1024
_FP16_MAX = float(np.finfo(np.float16).max)


def fp16_weights(source: str | Path, destination: str | Path) -> dict[str, int]:
    """Write a copy of a model whose weights are stored in half precision.

    Every float32 initializer of at least ``FP16_MIN_ELEMENTS`` elements is stored as float16
    and followed by a ``Cast`` back to float32 under the initializer's original name. Inputs,
    outputs and all arithmetic stay float32, so any runtime that runs the original runs the
    copy, and the file is about half the size. The outputs differ slightly from the original's,
    because the weights were rounded; measure the difference before relying on the copy.

    An initializer holding a value too large for float16 is left in float32.

    Returns ``{"converted": n, "kept": m}``, the number of initializers in each group.
    """
    import onnx
    from onnx import helper, numpy_helper

    model = onnx.load(str(source))
    graph = model.graph
    initializers, casts = [], []
    converted = kept = 0
    for initializer in list(graph.initializer):
        values = numpy_helper.to_array(initializer)
        fits = values.dtype == np.float32 and values.size >= FP16_MIN_ELEMENTS
        if fits:
            finite = values[np.isfinite(values)]
            fits = finite.size == 0 or float(np.abs(finite).max()) <= _FP16_MAX
        if fits:
            half_name = initializer.name + "__fp16"
            initializers.append(numpy_helper.from_array(values.astype(np.float16), half_name))
            casts.append(helper.make_node(
                "Cast", [half_name], [initializer.name], to=onnx.TensorProto.FLOAT, name=initializer.name + "__cast",
            ))
            converted += 1
        else:
            initializers.append(initializer)
            kept += 1
    del graph.initializer[:]
    graph.initializer.extend(initializers)
    nodes = list(graph.node)
    del graph.node[:]
    graph.node.extend(casts + nodes)
    onnx.checker.check_model(model)
    onnx.save(model, str(destination))
    return {"converted": converted, "kept": kept}


def _int8_quant_axis(graph: Any) -> dict[str, int]:
    """Map initializer name -> output-channel axis for MatMul/Gemm/Conv weights only.

    Leaves non-weight tensors (pos_embed, LayerNorm, biases, constant tables) out so they stay
    fp16/fp32 and box-regression/embedding accuracy stays intact.
    """
    axes: dict[str, int] = {}
    for node in graph.node:
        if node.op_type == "Conv" and len(node.input) >= 2:
            axes[node.input[1]] = 0
        elif node.op_type == "MatMul" and len(node.input) >= 2:
            axes[node.input[1]] = -1
        elif node.op_type == "Gemm" and len(node.input) >= 2:
            trans_b = 0
            for attr in node.attribute:
                if attr.name == "transB":
                    trans_b = int(attr.i)
            axes[node.input[1]] = 0 if trans_b else 1
    return axes


def int8_weights(source: str | Path, destination: str | Path) -> dict[str, int]:
    """Write a copy of a model whose large MatMul/Gemm/Conv weights are stored as per-channel int8.

    Every finite float32 ``MatMul``, ``Gemm``, or ``Conv`` weight initializer of at least 2
    dimensions and ``INT8_MIN_ELEMENTS`` elements is stored as symmetric per-output-channel
    ``int8`` plus a float32 scale, followed by ``Cast -> Mul`` back to float32 under the
    initializer's original name. Remaining float32 initializers of at least ``FP16_MIN_ELEMENTS``
    elements within float16 range are stored as float16 with ``Cast`` to float32.

    Because inputs, outputs, and all operators remain standard float32 (no ``MatMulInteger`` /
    ``DynamicQuantizeLinear``), the resulting model runs identically on WebGPU and WASM (~75%
    smaller than fp32, compatible with existing fp32 banks).

    Returns ``{"int8": n, "fp16": m, "kept": k}``.
    """
    import onnx
    from onnx import TensorProto, helper, numpy_helper

    model = onnx.load(str(source))
    graph = model.graph
    weight_axis = _int8_quant_axis(graph)
    initializers, dequants = [], []
    n_int8 = n_fp16 = n_kept = 0
    for initializer in list(graph.initializer):
        values = numpy_helper.to_array(initializer)
        finite_all = values.dtype == np.float32 and bool(np.isfinite(values).all())
        out_axis = weight_axis.get(initializer.name)
        if finite_all and out_axis is not None and values.ndim >= 2 and values.size >= INT8_MIN_ELEMENTS:
            ch_axis = out_axis % values.ndim
            reduce_axes = tuple(i for i in range(values.ndim) if i != ch_axis)
            max_abs = np.max(np.abs(values), axis=reduce_axes, keepdims=True)
            scale = np.where(max_abs > 0, max_abs / 127.0, 1.0).astype(np.float32)
            q = np.clip(np.round(values / scale), -127, 127).astype(np.int8)
            q_name = initializer.name + "__int8"
            s_name = initializer.name + "__scale"
            f_name = initializer.name + "__int8f"
            initializers.append(numpy_helper.from_array(q, q_name))
            initializers.append(numpy_helper.from_array(scale, s_name))
            dequants.append(helper.make_node(
                "Cast", [q_name], [f_name], to=TensorProto.FLOAT, name=initializer.name + "__cast",
            ))
            dequants.append(helper.make_node(
                "Mul", [f_name, s_name], [initializer.name], name=initializer.name + "__mul",
            ))
            n_int8 += 1
        elif (
            finite_all
            and values.size >= FP16_MIN_ELEMENTS
            and (values.size == 0 or float(np.abs(values).max()) <= _FP16_MAX)
        ):
            half_name = initializer.name + "__fp16"
            initializers.append(numpy_helper.from_array(values.astype(np.float16), half_name))
            dequants.append(helper.make_node(
                "Cast", [half_name], [initializer.name], to=TensorProto.FLOAT, name=initializer.name + "__cast",
            ))
            n_fp16 += 1
        else:
            initializers.append(initializer)
            n_kept += 1
    del graph.initializer[:]
    graph.initializer.extend(initializers)
    nodes = list(graph.node)
    del graph.node[:]
    graph.node.extend(dequants + nodes)
    onnx.checker.check_model(model)
    onnx.save(model, str(destination))
    return {"int8": n_int8, "fp16": n_fp16, "kept": n_kept}


def output_shape(path: str | Path) -> list[int | str]:
    """The declared shape of a model's first output; a dynamic axis is given by its name."""
    import onnx

    dims = onnx.load(str(path)).graph.output[0].type.tensor_type.shape.dim
    return [dim.dim_param if dim.dim_param else dim.dim_value for dim in dims]
