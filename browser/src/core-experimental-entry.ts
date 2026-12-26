// SPDX-License-Identifier: Apache-2.0
// Experimental primitives for `@cardvision/core/experimental`:
// Layer-2 persistent tabletop `BoardGraph`, multi-scale `SpatialStage` / `LazyRangeSpatialIndex`,
// hand visibility masking, and 4-corner quad geometry / Polygon NMS / homography warp.
//
// May evolve across minor releases before promotion to `@cardvision/core` (docs/stability.md).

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
  type ArchetypeCatalogOptions,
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
  isSpatialIndex,
  parseSpatialHeader,
  parseSpatialIndex,
  SPATIAL_FORMAT_VERSION,
  SPATIAL_FORMAT_VERSION_V2,
  SPATIAL_KIND,
  SPATIAL_MAGIC_PREFIX,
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
