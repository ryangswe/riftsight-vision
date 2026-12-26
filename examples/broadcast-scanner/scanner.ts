// SPDX-License-Identifier: Apache-2.0
// Live OBS / co-stream "Newly Seen Cards" feed using `CardAppearanceScanner` (`@tabletopcv/core`).
// Typechecked in CI against the packed `@tabletopcv/core` tarball (`browser/test/pack-core.test.ts`).

import {
  analysisSize,
  CardAppearanceScanner,
  loadRelease,
  loadSpatial,
  type AppearanceEvent,
  type CardAppearance,
  type Frame,
  type LoadedRelease,
  type LoadOptions,
  type NormalizedRect,
  type ScanStepResult,
} from "@tabletopcv/core";

export interface BroadcastScannerConfig {
  /** URL of your game's pinned `release.json`. */
  releaseUrl: string;
  /** Optional URL of `spatial.json` (or `spatial.bin`) for occlusion/glare verification. */
  spatialUrl?: string;
  /** Optional ONNX Runtime Web asset paths (folder URL or split `{ mjs, wasm }` map). */
  wasmPaths?: LoadOptions["wasmPaths"];
  /** Optional known decklist card IDs used as a soft cosine prior (`allowlistMode: "boost"`). */
  decklistCardIds?: readonly string[];
  /** Normalized `[0..1]` overlay/facecam rectangles masked out before detection and recognition. */
  excludeRects?: readonly NormalizedRect[];
  /** Callback fired synchronously on every confirmed `appear`, `update`, or `disappear` event. */
  onEvent?: (event: AppearanceEvent) => void;
}

export interface BroadcastScannerHandle {
  readonly loaded: LoadedRelease;
  readonly scanner: CardAppearanceScanner;
  /** Push one RGBA frame at stream timestamp `tSec` (seconds). */
  pushFrame(frame: Frame, tSec: number): Promise<ScanStepResult>;
  /** Capture and push the current frame of a `<video>` element (e.g. capture card or WebRTC stream). */
  pushVideo(video: HTMLVideoElement, canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D, tSec: number): Promise<ScanStepResult | null>;
  /** Update the soft decklist prior between rounds without reloading models. */
  setDecklist(cardIds: readonly string[]): void;
  /** Update masked facecam/overlay exclusion regions dynamically. */
  setExcludeRects(rects: readonly NormalizedRect[]): void;
  /** Hide a card from `suggestions()` once an operator has aired or dismissed it. */
  suppressCard(cardId: string, cooldownSec?: number): void;
  /** Flush remaining active appearances at stream/round end. */
  finish(): readonly CardAppearance[];
  dispose(): Promise<void>;
}

export async function createBroadcastScanner(config: BroadcastScannerConfig): Promise<BroadcastScannerHandle> {
  const loaded = await loadRelease(config.releaseUrl, {
    ...(config.wasmPaths !== undefined ? { wasmPaths: config.wasmPaths } : {}),
  });

  if (config.spatialUrl) {
    const { stage } = await loadSpatial(loaded, config.spatialUrl);
    loaded.pipeline.setSpatial(stage);
  }

  // Default facecam + call-out overlay mask (top-right corner) if caller does not specify one.
  const excludeRects: readonly NormalizedRect[] = config.excludeRects ?? [
    { x: 0.78, y: 0.0, width: 0.22, height: 0.28 },
  ];

  const scanner = new CardAppearanceScanner(loaded.pipeline, {
    ...(config.decklistCardIds && config.decklistCardIds.length > 0
      ? {
          allowlist: config.decklistCardIds,
          allowlistMode: "boost",
          allowlistBoost: 0.06,
          expandIdentityGroups: true,
        }
      : {}),
    topK: 3,
    excludeRects,
    confirmFrames: 2,
    confirmWindowSec: 3.0,
    disappearAfterSec: 4.0,
    ...(config.onEvent ? { onEvent: config.onEvent } : {}),
  });

  return {
    loaded,
    scanner,
    pushFrame(frame, tSec) {
      return scanner.push(frame, tSec);
    },
    async pushVideo(video, canvas, ctx, tSec) {
      if (video.videoWidth === 0 || video.videoHeight === 0) return null;
      const size = analysisSize(video.videoWidth, video.videoHeight, loaded.release.runtime.analysisWidth);
      if (canvas.width !== size.width || canvas.height !== size.height) {
        canvas.width = size.width;
        canvas.height = size.height;
      }
      ctx.drawImage(video, 0, 0, size.width, size.height);
      const frame = ctx.getImageData(0, 0, size.width, size.height);
      return scanner.push(frame, tSec);
    },
    setDecklist(cardIds) {
      scanner.setAllowlist(
        cardIds.length > 0
          ? { allowlist: cardIds, allowlistMode: "boost", allowlistBoost: 0.06, expandIdentityGroups: true }
          : {},
      );
    },
    setExcludeRects(rects) {
      scanner.setExcludeRects(rects);
    },
    suppressCard(cardId, cooldownSec) {
      scanner.suppress(cardId, cooldownSec);
    },
    finish() {
      scanner.finish();
      return scanner.appearances();
    },
    async dispose() {
      await loaded.dispose();
    },
  };
}
