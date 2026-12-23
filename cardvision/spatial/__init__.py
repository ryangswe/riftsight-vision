# SPDX-License-Identifier: Apache-2.0
"""Compact spatial-patch verification stage (``spatial.bin``): zero-retrain mid-layer feature
matching with no OpenCV or second GPU dependency."""

from cardvision.spatial.index import (
    FORMAT_VERSION,
    MAGIC,
    SPATIAL_KIND,
    SpatialIndex,
    bank_mismatch,
    build_spatial_index,
    decode_card,
    decode_spatial,
    encode_spatial,
    is_spatial_index,
    quantize_cards,
    read_spatial_bytes,
    read_spatial_file,
    spatial_card_byte_range,
)
from cardvision.spatial.model import SPATIAL_OUTPUT, expose_spatial_output, find_spatial_layer
from cardvision.spatial.stage import (
    SpatialConfig,
    SpatialStage,
    load_spatial_config,
    parse_spatial_config,
)

__all__ = [
    "FORMAT_VERSION",
    "MAGIC",
    "SPATIAL_KIND",
    "SPATIAL_OUTPUT",
    "SpatialConfig",
    "SpatialIndex",
    "SpatialStage",
    "bank_mismatch",
    "build_spatial_index",
    "decode_card",
    "decode_spatial",
    "encode_spatial",
    "expose_spatial_output",
    "find_spatial_layer",
    "is_spatial_index",
    "load_spatial_config",
    "parse_spatial_config",
    "quantize_cards",
    "read_spatial_bytes",
    "read_spatial_file",
    "spatial_card_byte_range",
]
