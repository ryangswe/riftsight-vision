// SPDX-License-Identifier: Apache-2.0
// The compute realm's one import of the shared hover host (experimental, not part of the public API).

export { DRIVER_TICK_MS } from "../frame-scheduler.js";
export type { AmbientMode } from "../pipeline.js";
export {
  type AmbientCard,
  attachVideoFrameCounter,
  DEFAULT_PUSH_LIMITS,
  NoncePortBinder,
  type PrivatePort,
  type PushBox,
  type PushControllerDeps,
  type PushControllerState,
  type PushHoldMode,
  type PushHoverCard,
  PushHoverController,
  type PushLimits,
  type PushWorkerReq,
  type PushWorkerRes,
  type VideoFrameSource,
} from "../push-hover.js";
export type { ProductConfig } from "./config.js";
export {
  type ComputeFrame,
  FOCUS_ONLY_OPTIONS,
  GEOMETRIC_OPTIONS,
  type HostCompute,
  type HostComputeEnv,
  type LoadRequest,
  type ReleaseInEffect,
  SPATIAL_OPTIONS,
  startHostCompute,
  STANDARD_PRESET,
  type WorkerLike,
} from "./compute.js";
export { type PushHostCompute, type PushHostComputeEnv, startPushHostCompute } from "./push-compute.js";
export {
  acceptPushPortHost,
  type PushComputeRuntime,
  type PushComputeWindow,
  type PushPortHost,
  type PushPortHostEnv,
  type PushPortLike,
  type PushRuntimeSender,
} from "./push-port.js";
export { createSettingsCore } from "./settings-core.js";
