# SPDX-License-Identifier: Apache-2.0
"""The card detector: its input contract, its output decode and a runner.

``letterbox`` turns a frame into the model's input, ``decode`` turns the model's rows into
boxes, and ``Detector`` does both around one model run. Only NumPy, Pillow and ONNX Runtime are
needed.
"""

from cardvision.detect.decode import (
    CLASS_NAMES,
    MAX_DETECTIONS,
    NMS_IOU,
    SCORE_THRESHOLD,
    Detection,
    best_quad_score,
    best_score,
    class_name,
    corner_boxes,
    decode,
    decode_quad,
    iou_one_to_many,
    nms,
    scores_and_classes,
)
from cardvision.detect.detector import Detector, model_input_size, model_output_columns
from cardvision.detect.letterbox import (
    INPUT_HEIGHT,
    INPUT_WIDTH,
    PAD_VALUE,
    letterbox_bgr,
    letterbox_ratio,
    letterbox_size,
    to_input_tensor,
)
from cardvision.detect.quad import (
    QUAD_BOX_COLUMNS,
    QUAD_CLASS_NAMES,
    QUAD_CORNER_COLUMNS,
    Point,
    Quad,
    canonicalize_quad,
    point_in_quad,
    polygon_area,
    quad_aabb,
    quad_iou,
    quad_nms,
    quad_tilt_deg,
    solve_homography,
    warp_quad_rgb,
)

__all__ = [
    "CLASS_NAMES",
    "INPUT_HEIGHT",
    "INPUT_WIDTH",
    "MAX_DETECTIONS",
    "NMS_IOU",
    "PAD_VALUE",
    "QUAD_BOX_COLUMNS",
    "QUAD_CLASS_NAMES",
    "QUAD_CORNER_COLUMNS",
    "SCORE_THRESHOLD",
    "Detection",
    "Detector",
    "Point",
    "Quad",
    "best_quad_score",
    "best_score",
    "canonicalize_quad",
    "class_name",
    "corner_boxes",
    "decode",
    "decode_quad",
    "iou_one_to_many",
    "letterbox_bgr",
    "letterbox_ratio",
    "letterbox_size",
    "model_input_size",
    "model_output_columns",
    "nms",
    "point_in_quad",
    "polygon_area",
    "quad_aabb",
    "quad_iou",
    "quad_nms",
    "quad_tilt_deg",
    "scores_and_classes",
    "solve_homography",
    "to_input_tensor",
    "warp_quad_rgb",
]
