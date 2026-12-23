// SPDX-License-Identifier: Apache-2.0
// Optional external-board layout registration entrypoint (built to dist/layout.js).
// Products that only run card hover never need to load or vendor this bundle.

export {
  type Box,
  compatible,
  correspondences,
  type Correspondence,
  fitFrame,
  fitFrameDetail,
  type FitParams,
  type FrameFitOutcome,
  iou as layoutIoU,
  type Layout,
  type LayoutCard,
  LAYOUT_FIT_DEFAULTS,
  layoutExtent,
  type Observation,
  placementDistance,
  project,
  type Region,
  toRegion,
  type Transform,
} from "./layout-fit.js";
export { classifyAccept, classifyHitbox, coverage, exitLatency, fitError, type Hitbox, type TruthCard } from "./layout-metrics.js";
export {
  clockUsable,
  FIDUCIAL_POINTS,
  type LayoutCandidate,
  type LayoutRecording,
  latestOffered,
  offeredCandidates,
  type ProbeScheduler,
  readLayoutRecording,
  recordingSource,
  type Replay,
  replayRecording,
  sceneAt,
  timedFrames,
  truthCandidate,
  truthUsable,
} from "./layout-recording.js";
export {
  type Display,
  type FrameInput,
  type LayoutConfig,
  layoutConfigError,
  LayoutRegistration,
  type LayoutSource,
  RATIO_POOL_SIZE,
  type State as LayoutState,
  suppressedInstances,
  type Verdict,
} from "./layout-state.js";
export { MismatchMonitor, MONITOR_DEFAULTS } from "./mismatch-monitor.js";
