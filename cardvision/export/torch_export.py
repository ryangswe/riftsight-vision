# SPDX-License-Identifier: Apache-2.0
"""Shared steps of the two exports: writing the ONNX file, running it, describing the result.

The ONNX file is written with PyTorch's TorchScript-based exporter. The published models were
exported with it, and the graph it produces is what the parity tolerances in this package were
set against. Where the installed PyTorch offers a choice of exporter, that one is requested
explicitly.

A note on reproducibility across machines: the same checkpoint exported on two CPU
architectures can give ONNX files whose outputs differ in the last bits, and the same ONNX
file can give slightly different outputs under different execution providers. The differences
are far below the tolerances here, but a score that sits exactly on a threshold can fall on
either side. The export report therefore records the machine it was made on.
"""

from __future__ import annotations

import hashlib
import inspect
import platform
import warnings
from pathlib import Path
from typing import Any

import numpy as np

from cardvision.core.onnx import create_session


class ParityError(RuntimeError):
    """The exported model's outputs differ from PyTorch's by more than the stated tolerance."""


def sha256_of(path: str | Path) -> str:
    """Hex SHA-256 of a file's bytes."""
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def file_record(path: str | Path) -> dict[str, Any]:
    """Name, size and SHA-256 of a written file, for the export report."""
    path = Path(path)
    return {"file": path.name, "bytes": path.stat().st_size, "sha256": sha256_of(path)}


def claim_outputs(paths: list[Path], overwrite: bool) -> None:
    """Create the output folder and refuse to replace existing files unless ``overwrite``."""
    existing = [path.name for path in paths if path.exists()]
    if existing and not overwrite:
        raise FileExistsError(f"refusing to overwrite {', '.join(existing)} (pass overwrite to replace them)")
    for path in paths:
        path.parent.mkdir(parents=True, exist_ok=True)


def export_onnx(
    model: Any,
    example: Any,
    path: str | Path,
    *,
    input_name: str,
    output_name: str,
    extra_outputs: tuple[str, ...] = (),
    opset: int,
    dynamic_batch: bool,
) -> None:
    """Write ``model`` as an ONNX file with one named input and one or more named outputs.

    ``example`` is a tensor of the input's shape. With ``dynamic_batch`` the first axis of the
    input and every output is left free; otherwise the example's shape is fixed in the graph.
    The file is validated with the ONNX checker before returning.
    """
    import onnx
    import torch

    output_names = [output_name, *extra_outputs]
    options: dict[str, Any] = {
        "input_names": [input_name],
        "output_names": output_names,
        "opset_version": opset,
        "do_constant_folding": True,
    }
    if dynamic_batch:
        axes: dict[str, dict[int, str]] = {input_name: {0: "batch"}}
        for name in output_names:
            axes[name] = {0: "batch"}
        options["dynamic_axes"] = axes
    if "dynamo" in inspect.signature(torch.onnx.export).parameters:
        options["dynamo"] = False
    with warnings.catch_warnings():
        # The TorchScript-based exporter announces its own deprecation on every call.
        warnings.simplefilter("ignore", DeprecationWarning)
        warnings.simplefilter("ignore", FutureWarning)
        torch.onnx.export(model, example, str(path), **options)
    exported = onnx.load(str(path))
    # PyTorch's TorchScript exporter can leave trailing output dims as symbolic strings
    # (e.g. ``Divembedding_dim_1`` or ``LayerNormalizationpatch_tokens_dim_1``) even when
    # the input spatial dimensions are fixed and only axis 0 is dynamic. Stamp the concrete
    # non-batch dimensions from the traced forward pass so downstream shape checks
    # (``output_width``, ``resolve_spatial_output``) see static integers.
    with torch.no_grad():
        traced = model(example)
    tensors = traced if isinstance(traced, (tuple, list)) else (traced,)
    start_axis = 1 if dynamic_batch else 0
    changed = False
    for vi, tensor in zip(exported.graph.output, tensors):
        if not hasattr(tensor, "shape"):
            continue
        dims = vi.type.tensor_type.shape.dim
        if len(dims) != len(tensor.shape):
            continue
        for axis in range(start_axis, len(tensor.shape)):
            expected = int(tensor.shape[axis])
            if dims[axis].dim_param or dims[axis].dim_value != expected:
                dims[axis].ClearField("dim_param")
                dims[axis].dim_value = expected
                changed = True
    if changed:
        onnx.save(exported, str(path))
    onnx.checker.check_model(exported)


def run_onnx(path: str | Path, batches: list[np.ndarray]) -> list[np.ndarray]:
    """Run each input array through an ONNX file on the CPU and return the first outputs."""
    session = create_session(path)
    name = session.get_inputs()[0].name
    return [session.run(None, {name: batch})[0] for batch in batches]


def run_onnx_all(path: str | Path, batches: list[np.ndarray]) -> list[list[np.ndarray]]:
    """Run each input array through an ONNX file on the CPU and return every output tensor."""
    session = create_session(path)
    name = session.get_inputs()[0].name
    return [list(session.run(None, {name: batch})) for batch in batches]


def environment() -> dict[str, str]:
    """The versions and the machine an export was made with, for the export report."""
    import onnx
    import onnxruntime
    import torch

    return {
        "machine": platform.machine(),
        "system": platform.system(),
        "python": platform.python_version(),
        "torch": torch.__version__,
        "onnx": onnx.__version__,
        "onnxruntime": onnxruntime.__version__,
    }
