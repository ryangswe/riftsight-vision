// SPDX-License-Identifier: Apache-2.0
// Standalone game-agnostic vision core (`@cardvision/core` — stable public surface).
//
// Decoupled from browser-extension hosts (`host-*`), capture polling (`capture-control`,
// `compute-frame`), remote release management, store packaging, layout registration, and
// OpenCV.js — ready for web apps, broadcast co-streamers, deck scanners, VOD indexers,
// workers, and Node.
//
// Experimental Layer-2/Spatial/Quad primitives live under `@cardvision/core/experimental`;
// low-level codecs and preprocessing helpers live under `@cardvision/core/internal`.

export {
  analyzeFrame,
  type LoadedRelease,
  type LoadOptions,
  type LoadProgress,
  type LoadTimings,
  loadRelease,
  loadSpatial,
  type ModelLoadTimings,
  recognizeImage,
  type RecognizeImageOptions,
  type RecognizeImageSource,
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
  type EvidenceCardV1,
  type EvidenceHandV1,
  type EvidenceTrackV1,
  FRAME_EVIDENCE_SCHEMA_VERSION,
  type FrameEvidenceMeta,
  type FrameEvidenceV1,
  toFrameEvidence,
} from "./frame-evidence.js";
export {
  fetchVerifiedPackBytes,
  type FetchVerifiedPackOptions,
  matchStreamTitle,
  type PackBankEntry,
  type PackCardFormat,
  type PackCatalogRef,
  type PackErrorCode,
  type PackIssue,
  type PackManifestV1,
  type PackMode,
  packOrigins,
  type PackStreamMatchers,
  type PackValidateOptions,
  type PackValidationResult,
  selectPackBank,
  validatePackBankBytes,
  validatePackCatalog,
  validatePackManifest,
  validatePackSpatialBytes,
} from "./pack.js";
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
export { CropDiffCache, DEFAULT_CROP_DIFF_THRESHOLD } from "./crop-diff.js";
export { DEFAULT_TILE_MAD_THRESHOLD, type NormalizedTileRect, TileMadGate, type TileMadResult } from "./tile-mad.js";
export { type AABB, type Candidate, type Point, type Quad, type Rect } from "./boxes.js";
export { type EmbeddingBank } from "./bank.js";
export { analysisSize, captureFrame, type FrameSource, MAX_ANALYSIS_WIDTH, MIN_ANALYSIS_WIDTH } from "./capture.js";
export { BACK_CLASS, FACE_CLASS, HAND_CLASS } from "./detector/decode.js";
export { type Frame, type FrameDetector } from "./detector/detector.js";
export { type LayerCard, type NormalizedBounds } from "./hover-geometry.js";
export { type HoverOutcome, type HoverSelection } from "./hover-layer.js";
export { type IdentityDisplay, type IdentityGroups, IdentityMap, type IdentityRule } from "./identity.js";
export { type Orientation, type TiltedEvidence } from "./recognition.js";
export { EXECUTION_PROVIDERS, type ExecutionProvider } from "./providers.js";
export {
  type CatalogCard,
  loadReleaseData,
  parseRelease,
  type ReleaseCalibration,
  type ReleaseData,
  type VisionRelease,
} from "./release.js";
