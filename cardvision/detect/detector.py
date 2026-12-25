# SPDX-License-Identifier: Apache-2.0
"""Run a detector model on a frame: letterbox, one model run, decode."""

from __future__ import annotations

from collections.abc import Sequence
from pathlib import Path
from typing import TYPE_CHECKING

import numpy as np

from cardvision.core.onnx import DEFAULT_PROVIDERS, create_session
from cardvision.detect.decode import (
    CLASS_NAMES,
    MAX_DETECTIONS,
    NMS_IOU,
    SCORE_THRESHOLD,
    Detection,
    best_quad_score,
    best_score,
    decode,
    decode_quad,
)
from cardvision.detect.letterbox import INPUT_HEIGHT, INPUT_WIDTH, PAD_VALUE, letterbox_bgr, to_input_tensor
from cardvision.detect.quad import QUAD_BOX_COLUMNS, QUAD_CLASS_NAMES

if TYPE_CHECKING:
    import onnxruntime as ort


def model_input_size(session: ort.InferenceSession) -> tuple[int, int]:
    """``(width, height)`` of the model's input, read from its declared shape.

    Falls back to 640 x 384 on an axis the model declares as dynamic.
    """
    shape = session.get_inputs()[0].shape
    height = shape[2] if len(shape) == 4 and isinstance(shape[2], int) else INPUT_HEIGHT
    width = shape[3] if len(shape) == 4 and isinstance(shape[3], int) else INPUT_WIDTH
    return width, height


def model_output_columns(session: ort.InferenceSession) -> int | None:
    """Column width of the model's output rows, or ``None`` if dynamic."""
    outputs = session.get_outputs()
    if not outputs:
        return None
    shape = outputs[0].shape
    if len(shape) == 3 and isinstance(shape[2], int):
        return int(shape[2])
    return None


class Detector:
    """A detector model and its operating point.

    The model takes one ``(1, 3, height, width)`` float32 tensor (see
    ``cardvision.detect.letterbox``) and returns either ``(1, anchors, 5 + classes)`` AABB rows
    or ``(1, anchors, 13 + classes)`` 4-corner quad rows (see ``cardvision.detect.decode``).
    """

    def __init__(
        self,
        session: ort.InferenceSession,
        *,
        threshold: float = SCORE_THRESHOLD,
        nms_iou: float = NMS_IOU,
        max_detections: int = MAX_DETECTIONS,
        pad: int = PAD_VALUE,
        quad_output: bool | None = None,
        classes: Sequence[str] | None = None,
        hand_threshold: float | None = None,
    ) -> None:
        self.session = session
        self.threshold = threshold
        self.hand_threshold = hand_threshold
        self.nms_iou = nms_iou
        self.max_detections = max_detections
        self.pad = pad
        self.input_name = session.get_inputs()[0].name
        self.input_width, self.input_height = model_input_size(session)
        out_cols = model_output_columns(session)
        if quad_output is None:
            self.quad_output = out_cols is not None and out_cols >= QUAD_BOX_COLUMNS + 2
        else:
            self.quad_output = quad_output
        if classes is not None:
            self.classes = tuple(classes)
        elif self.quad_output:
            n_cls = (out_cols - QUAD_BOX_COLUMNS) if out_cols is not None and out_cols > QUAD_BOX_COLUMNS else len(QUAD_CLASS_NAMES)
            self.classes = QUAD_CLASS_NAMES[:n_cls] if n_cls <= len(QUAD_CLASS_NAMES) else (*QUAD_CLASS_NAMES, *(str(i) for i in range(len(QUAD_CLASS_NAMES), n_cls)))
        else:
            self.classes = CLASS_NAMES

    @classmethod
    def open(cls, model_path: str | Path, *, providers: Sequence[str] = DEFAULT_PROVIDERS, **settings) -> Detector:
        """Open a detector ONNX file. ``settings`` are the keyword arguments of the constructor."""
        return cls(create_session(model_path, providers=providers), **settings)

    def raw(self, rgb: np.ndarray) -> tuple[np.ndarray, float]:
        """The model's rows for one RGB frame and the letterbox ratio."""
        canvas, ratio = letterbox_bgr(rgb, self.input_width, self.input_height, self.pad)
        rows = self.session.run(None, {self.input_name: to_input_tensor(canvas)})[0][0]
        return rows, ratio

    def _decode(self, rows: np.ndarray, ratio: float, threshold: float) -> list[Detection]:
        if self.quad_output:
            return decode_quad(
                rows,
                ratio,
                threshold,
                self.nms_iou,
                self.max_detections,
                classes=self.classes,
                hand_threshold=self.hand_threshold,
            )
        return decode(rows, ratio, threshold, self.nms_iou, self.max_detections)

    def look(self, rgb: np.ndarray, threshold: float | None = None) -> tuple[list[Detection], float]:
        """``detect`` and, from the same model run, the highest score of any row before the threshold.

        The detections are exactly those of ``detect``. The score tells a frame with nothing in
        it from one where the detector came close (``cardvision.detect.decode.best_score``).
        """
        rows, ratio = self.raw(rgb)
        found = self._decode(rows, ratio, self.threshold if threshold is None else threshold)
        best = best_quad_score(rows) if self.quad_output else best_score(rows)
        return found, best

    def detect(self, rgb: np.ndarray, threshold: float | None = None) -> list[Detection]:
        """Detections for one ``(H, W, 3)`` uint8 RGB frame, in that frame's pixels, best first.

        ``threshold`` overrides the detector's own for this call. Boxes are not clipped to the
        frame and none is dropped for being small; the caller decides what is worth cropping.
        """
        rows, ratio = self.raw(rgb)
        return self._decode(rows, ratio, self.threshold if threshold is None else threshold)
