// SPDX-License-Identifier: Apache-2.0
// Match VOD timeline extractor producing `FrameEvidenceV1` + bidirectionally backfilled
// `BoardGraph` tracks (`@tabletopcv/core` + `@tabletopcv/core/experimental`).
// Typechecked in CI against the packed `@tabletopcv/core` tarball (`browser/test/pack-core.test.ts`).

import {
  analyzeFrame,
  FRAME_EVIDENCE_SCHEMA_VERSION,
  loadRelease,
  loadSpatial,
  toFrameEvidence,
  type Frame,
  type FrameEvidenceV1,
  type LoadOptions,
} from "@tabletopcv/core";
import {
  BoardGraph,
  observationsFromAnalysis,
  trackSnapshotToJson,
  type BoardGraphConfig,
} from "@tabletopcv/core/experimental";

export interface TimestampedFrame {
  readonly frame: Frame;
  readonly tSec: number;
}

export interface VodTimelineConfig {
  /** URL of your game's pinned `release.json`. */
  releaseUrl: string;
  /** Optional URL of `spatial.json` (or `spatial.bin`) for occlusion/glare verification. */
  spatialUrl?: string;
  /** Optional ONNX Runtime Web asset paths (omit under Node.js). */
  wasmPaths?: LoadOptions["wasmPaths"];
  /** Optional known decklist card IDs applied as a soft prior in both recognition and `BoardGraph`. */
  decklistCardIds?: readonly string[];
  /** Optional overrides for `BoardGraph` (`recordHistory` is forced `true` for VOD consolidation). */
  boardGraph?: Omit<BoardGraphConfig, "recordHistory">;
}

export interface VodTimelineJson {
  readonly schemaVersion: typeof FRAME_EVIDENCE_SCHEMA_VERSION;
  readonly game: string;
  readonly releaseId: string;
  /** Causal per-frame `FrameEvidenceV1` records (cards, hands, live tracks, timings). */
  readonly frames: readonly FrameEvidenceV1[];
  /** Offline bidirectionally backfilled tracks keyed by 0-based frame index. */
  readonly consolidatedTracks: Readonly<Record<string, readonly Record<string, unknown>[]>>;
}

export async function extractVodTimeline(
  frames: AsyncIterable<TimestampedFrame> | Iterable<TimestampedFrame>,
  config: VodTimelineConfig,
): Promise<VodTimelineJson> {
  const loaded = await loadRelease(config.releaseUrl, {
    ...(config.wasmPaths !== undefined ? { wasmPaths: config.wasmPaths } : {}),
  });

  try {
    if (config.spatialUrl) {
      const { stage } = await loadSpatial(loaded, config.spatialUrl);
      loaded.pipeline.setSpatial(stage);
    }

    const graph = new BoardGraph({
      ...config.boardGraph,
      ...(config.decklistCardIds && config.decklistCardIds.length > 0
        ? { decklistIdentities: config.decklistCardIds }
        : {}),
      recordHistory: true,
    });

    const evidence: FrameEvidenceV1[] = [];
    for await (const { frame, tSec } of frames) {
      const analysis = await analyzeFrame(loaded, frame, tSec, {
        topK: 5,
        tracks: false,
        ...(config.decklistCardIds && config.decklistCardIds.length > 0
          ? {
              allowlist: config.decklistCardIds,
              allowlistMode: "boost",
              allowlistBoost: 0.06,
              expandIdentityGroups: true,
            }
          : {}),
      });
      // `observationsFromAnalysis` preserves hand boxes (`cls === HAND_CLASS`) and 4-corner quads,
      // which `BoardGraph.step` uses automatically for hand-occlusion and Z-stack tracking.
      const observations = observationsFromAnalysis(analysis);
      const step = graph.step(tSec, observations, frame, {
        frameSize: [frame.width, frame.height],
      });
      evidence.push(toFrameEvidence(analysis, tSec, step));
    }

    // Backfill card identities retroactively across earlier occluded/blurry frames in the same shot.
    const consolidated = graph.consolidateBidirectional();
    const consolidatedTracks: Record<string, Record<string, unknown>[]> = {};
    for (const [frameIndex, snaps] of consolidated.entries()) {
      consolidatedTracks[String(frameIndex)] = snaps.map((s) => trackSnapshotToJson(s));
    }

    return {
      schemaVersion: FRAME_EVIDENCE_SCHEMA_VERSION,
      game: loaded.release.game,
      releaseId: loaded.release.id,
      frames: evidence,
      consolidatedTracks,
    };
  } finally {
    await loaded.dispose();
  }
}
