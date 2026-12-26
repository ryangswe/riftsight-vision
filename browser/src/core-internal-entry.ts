// SPDX-License-Identifier: Apache-2.0
// Unstable internal helpers for `@cardvision/core/internal`:
// Low-level ONNX runners, raw tensor preprocessing, letterbox/resize, binary bank/spatial codecs,
// hover-layer math, and tilted retry utilities. No semver stability guarantee.

export { parseBank } from "./bank.js";
export { iou, nonMaxSuppression } from "./boxes.js";
export {
  CROP_SIG_LEN,
  CROP_SIG_SIDE,
  cropSignature16,
  cropSignatureMad,
  DEFAULT_CROP_MATCH_IOU,
} from "./crop-diff.js";
export {
  type DecodeSettings,
  decodeDetections,
  decodeQuadDetections,
  DEFAULT_DECODE,
  validBox,
  validQuadDetections,
} from "./detector/decode.js";
export { Detector, type DetectorSettings } from "./detector/detector.js";
export {
  DEFAULT_LETTERBOX,
  letterboxBgr,
  letterboxGeometry,
  type LetterboxSettings,
  toDetectorTensor,
} from "./detector/letterbox.js";
export {
  type BatchEmbedder,
  Embedder,
  type EmbedderSettings,
  PATCH_TOKENS_OUTPUT_NAME,
  SPATIAL_OUTPUT_NAME,
  type SpatialBatchResult,
} from "./embedder.js";
export { computeCardQuad, pointInConvexQuad, resolveHoveredCard } from "./hover-geometry.js";
export { HOVER_SELECTIONS, hoverOrder, resolveHover, selectHoverLayer } from "./hover-layer.js";
export {
  clampPackAccept,
  PACK_ACCEPT_BOUNDS,
  PACK_LIMITS,
  PACK_SCHEMA_VERSION,
  UNIVERSAL_MODEL_PROFILE,
  validatePackHttpsUrl,
  validatePackLocalPath,
} from "./pack.js";
export { parseIdentityGroups } from "./identity.js";
export { boxAverageRgb, PREPROCESSING, type PreprocessingContract, rotateTensor90, toContractTensor } from "./preprocess.js";
export {
  ACCEPTED_NMS_IOU,
  chooseLook,
  cropRgba,
  focusGroup,
  lookAccepted,
  recognizeFrame,
  type RecognizeSubsetOptions,
  type ScoredFrame,
  type ScoredProposal,
  type TiltedRun,
  tiltedOrder,
} from "./recognition.js";
export { resizeBilinearRgb } from "./resize.js";
export {
  decodeSpatialCard,
  DEFAULT_Q2_THRESHOLD,
  eagerSpatialStore,
  normalizeSpatialChw,
  poolSpatialCells,
  spatialBankMismatch,
  spatialBytesPerCard,
  spatialCardByteRange,
  spatialShapeMismatch,
} from "./spatial/index.js";
export { excludedTileMask, maxTileMadOf, TILE_COLS, TILE_ROWS, tileSignature } from "./tile-mad.js";
export {
  DEFAULT_TILTED_RETRY,
  estimateTilt,
  OUTLINE_MIN_TILT,
  outlineFromTilt,
  outlineRect,
  rectFromAabb,
  sampleRect,
  tiltedRects,
  type TiltedRetrySettings,
} from "./tilt.js";
