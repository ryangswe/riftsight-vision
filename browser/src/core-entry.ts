// SPDX-License-Identifier: Apache-2.0
// Standalone game-agnostic vision core (`@cardvision/core`).
//
// Decoupled from browser-extension hosts (`host-*`), capture polling (`capture-control`,
// `compute-frame`), remote release management, store packaging, layout registration, and
// OpenCV.js — ready for web apps (e.g., broadcast co-streamers, deck scanners, VOD indexers),
// workers, and Node.

export {
  analyzeFrame,
  type LoadedRelease,
  type LoadOptions,
  type LoadProgress,
  type LoadTimings,
  loadRelease,
  loadSpatial,
  type ModelLoadTimings,
  ReleaseError,
  type SpatialLoadOptions,
} from "./load.js";
export { configureOrt, ortWebVersion, type SessionSetup } from "./ort.js";
export {
  type AmbientMode,
  type AnalyzeOptions,
  type BoxResult,
  DISCONTINUITY_BACK_SEC,
  DISCONTINUITY_FORWARD_SEC,
  type DroppedBoxReason,
  type DroppedBoxResult,
  type FaceResult,
  type FrameAnalysis,
  hoverAt,
  hoverCardsOf,
  isDiscontinuity,
  Pipeline,
  type PipelineOptions,
} from "./pipeline.js";
export {
  type AppearanceBox,
  type AppearanceEvent,
  type AppearanceEventKind,
  type CardAppearance,
  CardAppearanceScanner,
  type NormalizedRect,
  type ScannerOptions,
  type ScanStepResult,
  scanVideo,
} from "./scanner.js";
export {
  type AcceptRule,
  type AllowlistMode,
  type AllowlistOptions,
  DEFAULT_ACCEPT,
  DEFAULT_ALLOWLIST_BOOST,
  EmbeddingRecognizer,
  NO_OTHER_IDENTITY,
  type PooledMatch,
  type ScoredMatch,
  type TopKCandidate,
} from "./recognizer.js";
export {
  ACCEPTED_NMS_IOU,
  chooseLook,
  cropRgba,
  focusGroup,
  lookAccepted,
  type Orientation,
  recognizeFrame,
  type RecognizeSubsetOptions,
  type ScoredFrame,
  type ScoredProposal,
  type TiltedEvidence,
  type TiltedRun,
  tiltedOrder,
} from "./recognition.js";
export {
  CROP_SIG_LEN,
  CROP_SIG_SIDE,
  CropDiffCache,
  cropSignature16,
  cropSignatureMad,
  DEFAULT_CROP_DIFF_THRESHOLD,
  DEFAULT_CROP_MATCH_IOU,
} from "./crop-diff.js";
export {
  DEFAULT_TILE_MAD_THRESHOLD,
  excludedTileMask,
  maxTileMadOf,
  type NormalizedTileRect,
  TILE_COLS,
  TILE_ROWS,
  TileMadGate,
  type TileMadResult,
  tileSignature,
} from "./tile-mad.js";
export {
  BoardGraph,
  boardTrackHintsFromStep,
  boxCoverFrac,
  boxIou,
  DEFAULT_BOARD_GRAPH_CONFIG,
  DETECTOR_HAND_CLASS,
  observationsFromAnalysis,
  solveAssignment,
  solveGatedAssignment,
  trackSnapshotToJson,
  type BoardCandidate,
  type BoardGraphConfig,
  type BoardObservation,
  type BoardStepOptions,
  type BoardStepResult,
  type BoardTrackInspectorHint,
  type BoardTrackState,
  type PixelBox,
  type TrackProvenance,
  type TrackSnapshot,
  type ZonePrior,
} from "./board-graph.js";
export { type AABB, type Candidate, iou, nonMaxSuppression, type Point, type Quad, type Rect } from "./boxes.js";
export { type EmbeddingBank, parseBank } from "./bank.js";
export { analysisSize, captureFrame, type FrameSource, MAX_ANALYSIS_WIDTH, MIN_ANALYSIS_WIDTH } from "./capture.js";
export { BACK_CLASS, type DecodeSettings, decodeDetections, decodeQuadDetections, DEFAULT_DECODE, FACE_CLASS, HAND_CLASS, validBox, validQuadDetections } from "./detector/decode.js";
export { Detector, type DetectorSettings, type Frame, type FrameDetector } from "./detector/detector.js";
export { DEFAULT_LETTERBOX, letterboxBgr, letterboxGeometry, type LetterboxSettings, toDetectorTensor } from "./detector/letterbox.js";
export {
  canonicalizeQuad,
  isConvexQuad,
  pointInQuad,
  polygonArea,
  QUAD_BOX_COLUMNS,
  QUAD_CORNER_COLUMNS,
  quadAabb,
  quadCoverFrac,
  quadIou,
  quadNms,
  quadRect,
  quadTiltDeg,
  solveHomography,
  warpQuadRgba,
} from "./detector/quad.js";
export {
  type BatchEmbedder,
  Embedder,
  type EmbedderSettings,
  PATCH_TOKENS_OUTPUT_NAME,
  SPATIAL_OUTPUT_NAME,
  type SpatialBatchResult,
} from "./embedder.js";
export {
  decodeSpatialCard,
  DEFAULT_Q2_THRESHOLD,
  eagerSpatialStore,
  isSpatialIndex,
  normalizeSpatialChw,
  parseSpatialHeader,
  parseSpatialIndex,
  poolSpatialCells,
  SPATIAL_FORMAT_VERSION,
  SPATIAL_FORMAT_VERSION_V2,
  SPATIAL_KIND,
  SPATIAL_MAGIC_PREFIX,
  spatialBankMismatch,
  spatialBytesPerCard,
  spatialCardByteRange,
  spatialShapeMismatch,
  type SpatialBits,
  type SpatialCardStore,
  type SpatialHeader,
  type SpatialIndex,
  type SpatialScale,
} from "./spatial/index.js";
export { LazyRangeSpatialIndex, type LazySpatialOptions } from "./spatial/range-index.js";
export {
  computeHandVisibilityMask,
  DEFAULT_MIN_VISIBLE_FRACTION,
  type OccluderRegion,
  type VisibilityMaskOptions,
} from "./spatial/mask.js";
export { DEFAULT_SPATIAL_CONFIG, parseSpatialConfig, type SpatialConfig, SpatialStage } from "./spatial/stage.js";
export { computeCardQuad, type LayerCard, type NormalizedBounds, pointInConvexQuad, resolveHoveredCard } from "./hover-geometry.js";
export { HOVER_SELECTIONS, type HoverOutcome, type HoverSelection, hoverOrder, resolveHover, selectHoverLayer } from "./hover-layer.js";
export { type IdentityDisplay, type IdentityGroups, IdentityMap, type IdentityRule, parseIdentityGroups } from "./identity.js";
export { boxAverageRgb, PREPROCESSING, type PreprocessingContract, rotateTensor90, toContractTensor } from "./preprocess.js";
export { EXECUTION_PROVIDERS, type ExecutionProvider } from "./providers.js";
export { type CatalogCard, loadReleaseData, parseRelease, type ReleaseData, type VisionRelease } from "./release.js";
export { resizeBilinearRgb } from "./resize.js";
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
