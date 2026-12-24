# SPDX-License-Identifier: Apache-2.0
"""Reference inference: from an image or a video to boxes and names.

``Pipeline`` runs the detector and the recognizer on a frame. Around it are the frame readers
(``frames``), the pictures (``render``, ``contact_sheet``), the prefill writer for the labeling
tool (``prefill``) and the command line (``cli``).
"""

from cardvision.infer.contact_sheet import ArtLibrary, SheetRow, contact_sheet, sheet_paths, sheet_rows, write_contact_sheet
from cardvision.infer.frames import (
    MAX_ANALYSIS_WIDTH,
    MIN_ANALYSIS_WIDTH,
    Frame,
    VideoSupportMissing,
    analysis_frame,
    analysis_size,
    expand_inputs,
    is_video,
    read_frames,
    read_video,
)
from cardvision.infer.inspector import (
    classify_card_reason,
    inspect_frame_record,
    reconstruct_model_input_rgb,
    write_frame_inspection,
)
from cardvision.infer.pipeline import (
    Card,
    DroppedBox,
    FrameResult,
    Pipeline,
    card_json,
    dropped_box_json,
    frame_box,
    reported_box,
)
from cardvision.infer.prefill import prefill_box, prefill_flag, prefill_record, write_prefill
from cardvision.infer.render import annotate, write_annotated, write_crops, write_frame
from cardvision.infer.scanner import (
    AppearanceBox,
    AppearanceEvent,
    CardAppearance,
    CardAppearanceScanner,
    ScannerOptions,
    ScanStep,
    scan_video,
)

__all__ = [
    "MAX_ANALYSIS_WIDTH",
    "MIN_ANALYSIS_WIDTH",
    "AppearanceBox",
    "AppearanceEvent",
    "ArtLibrary",
    "Card",
    "CardAppearance",
    "CardAppearanceScanner",
    "DroppedBox",
    "Frame",
    "FrameResult",
    "Pipeline",
    "ScanStep",
    "ScannerOptions",
    "SheetRow",
    "VideoSupportMissing",
    "analysis_frame",
    "analysis_size",
    "annotate",
    "card_json",
    "classify_card_reason",
    "contact_sheet",
    "dropped_box_json",
    "expand_inputs",
    "frame_box",
    "inspect_frame_record",
    "is_video",
    "prefill_box",
    "prefill_flag",
    "prefill_record",
    "read_frames",
    "read_video",
    "reconstruct_model_input_rgb",
    "reported_box",
    "scan_video",
    "sheet_paths",
    "sheet_rows",
    "write_annotated",
    "write_contact_sheet",
    "write_crops",
    "write_frame",
    "write_frame_inspection",
]
