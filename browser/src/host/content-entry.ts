// SPDX-License-Identifier: Apache-2.0
// The content realm's one import of the shared hover host (experimental, not part of the public
// API). The capture control is not exported: the host owns it.

export type { ClientBox } from "../capture.js";
export type { FractionBox, ShownCard } from "../compute-messages.js";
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
export { HIDE_DELAY_MS, type HostContent, type HostContentEnv, startHostContent } from "./content.js";
export { type PushHostContentEnv, startPushHostContent } from "./push-content.js";
export {
  createPushPortClient,
  type PushMessageChannel,
  type PushNonceMessage,
  type PushNonceSender,
  type PushPortClient,
  type PushPortClientEnv,
  type PushPortLike,
  type PushPortTimers,
  randomNonce,
} from "./push-port.js";
export { pagePolicy } from "./site-policy.js";
export type { KeyValueStorage, StorageChanges } from "./settings-core.js";
export type { ViewAdapter, ViewFrame, ViewLayout } from "./view.js";
export type { ProductConfig } from "./config.js";
