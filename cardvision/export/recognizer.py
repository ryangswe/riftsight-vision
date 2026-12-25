# SPDX-License-Identifier: Apache-2.0
"""Export a recognizer: PyTorch module to ONNX, a half-precision-weights copy, and safetensors.

The exported graph takes ``crops``, a ``(batch, 3, S, S)`` float32 tensor prepared by the
model's preprocessing contract, and returns ``embeddings``, ``(batch, D)`` float32. The batch
axis is free. Opset 17.

Parity is checked on random inputs: each embedding the ONNX file produces must point the same
way as PyTorch's for the same input, to a cosine of at least ``MIN_COSINE``. The copy with
half-precision weights is held to ``MIN_COSINE_FP16``, which is looser because its weights
were rounded. An export that misses either bound raises ``ParityError`` and should not be used.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import numpy as np

from cardvision.core.preprocess import FULL128, input_size
from cardvision.export.checkpoint import save_safetensors
from cardvision.export.onnx_tools import fp16_weights, int8_weights, output_shape
from cardvision.export.torch_export import (
    ParityError,
    claim_outputs,
    environment,
    export_onnx,
    file_record,
    run_onnx_all,
)

INPUT_NAME = "crops"
OUTPUT_NAME = "embeddings"
OPSET = 17
MIN_COSINE = 0.9999
MIN_COSINE_FP16 = 0.999
MIN_COSINE_INT8 = 0.995
PARITY_SAMPLES = 16
PARITY_SEED = 0


def row_cosines(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    """Cosine similarity between corresponding rows of two ``(N, D)`` arrays, in float64."""
    a = np.asarray(a, dtype=np.float64)
    b = np.asarray(b, dtype=np.float64)
    return (a * b).sum(axis=1) / (np.linalg.norm(a, axis=1) * np.linalg.norm(b, axis=1))


def _tensor_cosine(a: np.ndarray, b: np.ndarray) -> float:
    af = np.asarray(a, dtype=np.float64).reshape(a.shape[0], -1)
    bf = np.asarray(b, dtype=np.float64).reshape(b.shape[0], -1)
    return float(row_cosines(af, bf).min())


def export_recognizer(
    model: Any,
    out_dir: str | Path,
    name: str = "recognizer",
    *,
    size: int | None = None,
    opset: int = OPSET,
    overwrite: bool = False,
    min_cosine: float = MIN_COSINE,
    min_cosine_fp16: float = MIN_COSINE_FP16,
    min_cosine_int8: float = MIN_COSINE_INT8,
    input_name: str = INPUT_NAME,
    output_name: str = OUTPUT_NAME,
    spatial_output: str | None = None,
    int8_weights_copy: bool = False,
    unit_range_inputs: bool = False,
) -> dict[str, Any]:
    """Export ``model`` (a ``torch.nn.Module`` with its weights loaded) into ``out_dir``.

    Writes ``<name>.onnx`` (float32), ``<name>-fp16w.onnx`` (half precision), optionally
    ``<name>-int8w.onnx`` (per-channel int8 weights when ``int8_weights_copy`` is true),
    ``<name>.safetensors`` (the weights alone) and ``<name>.export.json`` (the report, which is
    also returned). ``size`` defaults to ``full128`` (128 px). When ``spatial_output`` is given
    (e.g. ``"patch_tokens"`` for DINOv2), the model must return ``(embeddings, spatial)`` and
    both outputs are exported with dynamic batch axes and checked for parity.
    """
    import onnx
    import torch

    size = input_size(FULL128) if size is None else size
    out_dir = Path(out_dir)
    fp32 = out_dir / f"{name}.onnx"
    fp16 = out_dir / f"{name}-fp16w.onnx"
    int8_file = out_dir / f"{name}-int8w.onnx"
    weights = out_dir / f"{name}.safetensors"
    report_path = out_dir / f"{name}.export.json"
    claim_outputs(
        [fp32, fp16, *([int8_file] if int8_weights_copy else []), weights, report_path],
        overwrite,
    )

    model = model.to("cpu").eval()
    rng = np.random.default_rng(PARITY_SEED)
    if unit_range_inputs:
        samples = rng.uniform(0.0, 1.0, size=(PARITY_SAMPLES, 3, size, size)).astype(np.float32)
    else:
        samples = rng.standard_normal((PARITY_SAMPLES, 3, size, size)).astype(np.float32)
    with torch.no_grad():
        raw_ref = model(torch.from_numpy(samples))
    if spatial_output is not None:
        if not isinstance(raw_ref, (tuple, list)) or len(raw_ref) < 2:
            raise ValueError(
                f"spatial_output={spatial_output!r} requires the model to return (embedding, spatial), "
                f"got {type(raw_ref).__name__}"
            )
        reference = raw_ref[0].numpy()
        ref_spatial = raw_ref[1].numpy()
    else:
        reference = raw_ref.numpy() if not isinstance(raw_ref, (tuple, list)) else raw_ref[0].numpy()
        ref_spatial = None

    extra_outputs = (spatial_output,) if spatial_output is not None else ()
    export_onnx(
        model,
        torch.zeros(1, 3, size, size),
        fp32,
        input_name=input_name,
        output_name=output_name,
        extra_outputs=extra_outputs,
        opset=opset,
        dynamic_batch=True,
    )
    fp32_outs = run_onnx_all(fp32, [samples])[0]
    cosine = float(row_cosines(reference, fp32_outs[0]).min())
    if not cosine >= min_cosine:
        raise ParityError(f"{fp32.name}: lowest cosine against PyTorch is {cosine:.6f}, below {min_cosine}")
    spatial_cos_fp32 = _tensor_cosine(ref_spatial, fp32_outs[1]) if ref_spatial is not None else None
    if spatial_cos_fp32 is not None and not spatial_cos_fp32 >= min_cosine:
        raise ParityError(
            f"{fp32.name} ({spatial_output}): lowest spatial cosine is {spatial_cos_fp32:.6f}, below {min_cosine}"
        )

    converted = fp16_weights(fp32, fp16)
    fp16_outs = run_onnx_all(fp16, [samples])[0]
    cosine_fp16 = float(row_cosines(reference, fp16_outs[0]).min())
    if not cosine_fp16 >= min_cosine_fp16:
        raise ParityError(f"{fp16.name}: lowest cosine against PyTorch is {cosine_fp16:.6f}, below {min_cosine_fp16}")
    spatial_cos_fp16 = _tensor_cosine(ref_spatial, fp16_outs[1]) if ref_spatial is not None else None
    if spatial_cos_fp16 is not None and not spatial_cos_fp16 >= min_cosine_fp16:
        raise ParityError(
            f"{fp16.name} ({spatial_output}): lowest spatial cosine is {spatial_cos_fp16:.6f}, below {min_cosine_fp16}"
        )

    converted_int8 = None
    cosine_int8 = None
    spatial_cos_int8 = None
    if int8_weights_copy:
        converted_int8 = int8_weights(fp32, int8_file)
        int8_outs = run_onnx_all(int8_file, [samples])[0]
        cosine_int8 = float(row_cosines(reference, int8_outs[0]).min())
        if not cosine_int8 >= min_cosine_int8:
            raise ParityError(
                f"{int8_file.name}: lowest cosine against PyTorch is {cosine_int8:.6f}, below {min_cosine_int8}"
            )
        if ref_spatial is not None:
            spatial_cos_int8 = _tensor_cosine(ref_spatial, int8_outs[1])
            if not spatial_cos_int8 >= min_cosine_int8:
                raise ParityError(
                    f"{int8_file.name} ({spatial_output}): lowest spatial cosine is {spatial_cos_int8:.6f}, "
                    f"below {min_cosine_int8}"
                )

    tensors = save_safetensors(model.state_dict(), weights)

    parity: dict[str, Any] = {
        "inputs": f"{PARITY_SAMPLES} {'unit-range [0,1]' if unit_range_inputs else 'standard-normal'} tensors, seed {PARITY_SEED}",
        "measure": "lowest cosine between the PyTorch and ONNX Runtime embedding of one input",
        "fp32": {"minCosine": cosine, "required": min_cosine,
                 **({"spatialMinCosine": spatial_cos_fp32} if spatial_cos_fp32 is not None else {})},
        "fp16Weights": {"minCosine": cosine_fp16, "required": min_cosine_fp16,
                        **({"spatialMinCosine": spatial_cos_fp16} if spatial_cos_fp16 is not None else {})},
    }
    if int8_weights_copy:
        parity["int8Weights"] = {
            "minCosine": cosine_int8,
            "required": min_cosine_int8,
            **({"spatialMinCosine": spatial_cos_int8} if spatial_cos_int8 is not None else {}),
        }

    report: dict[str, Any] = {
        "kind": "recognizer",
        "input": {"name": input_name, "shape": ["batch", 3, size, size], "dtype": "float32"},
        "output": {"name": output_name, "shape": output_shape(fp32), "dtype": "float32"},
        "opset": opset,
        "fp32": file_record(fp32),
        "fp16Weights": {**file_record(fp16), **converted},
        "safetensors": {**file_record(weights), "tensors": tensors},
        "parity": parity,
        "environment": environment(),
    }
    if spatial_output is not None:
        m = onnx.load(str(fp32))
        sp_dims = [d.dim_param if d.dim_param else d.dim_value for d in m.graph.output[1].type.tensor_type.shape.dim]
        report["spatialOutput"] = {"name": spatial_output, "shape": sp_dims, "dtype": "float32"}
    if int8_weights_copy and converted_int8 is not None:
        report["int8Weights"] = {**file_record(int8_file), **converted_int8}
    report_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return report
