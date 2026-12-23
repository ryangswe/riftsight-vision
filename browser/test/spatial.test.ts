// SPDX-License-Identifier: Apache-2.0
// Tests for `spatial.bin` binary parser, SpatialStage local-neighborhood MaxSim, and single-pass
// Pipeline integration (src/spatial/index.ts, src/spatial/stage.ts, src/pipeline.ts).

import { describe, expect, it } from "vitest";

import { rectOf } from "../src/boxes.js";
import type { FrameDetector } from "../src/detector/detector.js";
import { hoverAt, Pipeline } from "../src/pipeline.js";
import {
  decodeSpatialCard,
  isSpatialIndex,
  normalizeSpatialChw,
  parseSpatialIndex,
  SPATIAL_FORMAT_VERSION,
  SPATIAL_KIND,
  SPATIAL_MAGIC_PREFIX,
  spatialCardByteRange,
  type SpatialBits,
} from "../src/spatial/index.js";
import { DEFAULT_SPATIAL_CONFIG, parseSpatialConfig, SpatialStage } from "../src/spatial/stage.js";
import { solidFrame } from "./support.js";

/** Build a valid `CVSPAT\0\x01` buffer from `[N, C, H, W]` features matching Python `encode_spatial`. */
function buildSpatialBin(
  cardIds: string[],
  features: Float32Array[],
  gridH: number,
  gridW: number,
  channels: number,
  bits: SpatialBits,
  threshold = 0.14,
): Uint8Array {
  const cells = gridH * gridW;
  const normCards = features.map((f) => normalizeSpatialChw(f, channels, gridH, gridW));
  let channelMedian: number[] | undefined;
  let bytesPerCard: number;
  const chunks: Uint8Array[] = [];

  if (bits === 2) {
    bytesPerCard = (cells * channels) / 4;
    for (const card of normCards) {
      const buf = new Uint8Array(bytesPerCard);
      let dst = 0;
      for (let p = 0; p < cells; p++) {
        const base = p * channels;
        for (let b = 0; b < channels; b += 4) {
          let packed = 0;
          for (let k = 0; k < 4; k++) {
            const v = card[base + b + k]!;
            const code = v >= threshold ? 3 : v >= 0 ? 2 : v >= -threshold ? 1 : 0;
            packed |= code << (k * 2);
          }
          buf[dst++] = packed;
        }
      }
      chunks.push(buf);
    }
  } else if (bits === 1) {
    bytesPerCard = (cells * channels) / 8;
    channelMedian = new Array<number>(channels).fill(0);
    for (const card of normCards) {
      const buf = new Uint8Array(bytesPerCard);
      let dst = 0;
      for (let p = 0; p < cells; p++) {
        const base = p * channels;
        for (let b = 0; b < channels; b += 8) {
          let byte = 0;
          for (let k = 0; k < 8; k++) {
            if (card[base + b + k]! > 0) byte |= 1 << (7 - k);
          }
          buf[dst++] = byte;
        }
      }
      chunks.push(buf);
    }
  } else {
    bytesPerCard = cells * channels;
    for (const card of normCards) {
      const buf = new Int8Array(bytesPerCard);
      for (let i = 0; i < buf.length; i++) {
        buf[i] = Math.max(-127, Math.min(127, Math.round(card[i]! * 127)));
      }
      chunks.push(new Uint8Array(buf.buffer));
    }
  }

  const headerObj: Record<string, unknown> = {
    kind: SPATIAL_KIND,
    version: SPATIAL_FORMAT_VERSION,
    bits,
    grid: [gridH, gridW],
    channels,
    layer: "mid8",
    model: "test",
    preprocessing: "full128",
    threshold,
    cardCount: cardIds.length,
    cardIds,
    ...(channelMedian ? { channelMedian } : {}),
  };
  const headerBytes = new TextEncoder().encode(JSON.stringify(headerObj));
  const total = 12 + headerBytes.byteLength + cardIds.length * bytesPerCard;
  const out = new Uint8Array(total);
  for (let i = 0; i < SPATIAL_MAGIC_PREFIX.length; i++) out[i] = SPATIAL_MAGIC_PREFIX.charCodeAt(i);
  out[7] = SPATIAL_FORMAT_VERSION;
  new DataView(out.buffer).setUint32(8, headerBytes.byteLength, true);
  out.set(headerBytes, 12);
  let off = 12 + headerBytes.byteLength;
  for (const ch of chunks) {
    out.set(ch, off);
    off += ch.byteLength;
  }
  return out;
}

/** Deterministic pseudo-random spatial map `[C, H, W]`. */
function makeFeatureMap(seed: number, channels: number, gridH: number, gridW: number): Float32Array {
  const out = new Float32Array(channels * gridH * gridW);
  let s = seed >>> 0;
  for (let i = 0; i < out.length; i++) {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    out[i] = (s / 0xffffffff) * 2 - 1;
  }
  return out;
}

describe("spatial.bin codec & SpatialStage", () => {
  for (const bits of [1, 2, 8] as const) {
    it(`round-trips ${bits}-bit spatial.bin, computes exact Range offsets, and rescues a 1-cell-shifted card`, () => {
      const channels = 16;
      const gridH = 8;
      const gridW = 8;
      const ids = ["C0", "C1", "C2", "C3", "C4"];
      const feats = ids.map((_, i) => makeFeatureMap(100 + i * 37, channels, gridH, gridW));
      const bin = buildSpatialBin(ids, feats, gridH, gridW, channels, bits);

      expect(isSpatialIndex(bin)).toBe(true);
      const index = parseSpatialIndex(bin);
      expect(index.bits).toBe(bits);
      expect(index.cardIds).toEqual(ids);
      expect(index.stride).toBe((gridH * gridW * channels * bits) / 8);

      const range2 = spatialCardByteRange(index, 2);
      expect(range2.end - range2.start).toBe(index.stride);
      const decodedFromSlice = decodeSpatialCard(bin.subarray(range2.start, range2.end), 0, gridH, gridW, channels, bits);
      const decodedFromIndex = decodeSpatialCard(index.payload, 2 * index.stride, gridH, gridW, channels, bits);
      expect(decodedFromSlice).toEqual(decodedFromIndex);

      // Shift C2 horizontally by +1 cell; 3x3 local neighborhood MaxSim still yields strong evidence!
      const shifted = new Float32Array(feats[2]!.length);
      for (let c = 0; c < channels; c++) {
        for (let r = 0; r < gridH; r++) {
          for (let col = 0; col < gridW; col++) {
            const srcCol = (col + gridW - 1) % gridW;
            shifted[c * 64 + r * 8 + col] = feats[2]![c * 64 + r * 8 + srcCol]!;
          }
        }
      }
      const stage = new SpatialStage(index, DEFAULT_SPATIAL_CONFIG);
      const res = stage.verifyFeatures(shifted, [
        { cardId: "C2", cosine: 0.58 },
        { cardId: "C0", cosine: 0.50 },
        { cardId: "C1", cosine: 0.49 },
        { cardId: "C3", cosine: 0.48 },
        { cardId: "C4", cosine: 0.47 },
      ]);
      const c2 = res.candidates.find((c) => c.cardId === "C2")!;
      const c0 = res.candidates.find((c) => c.cardId === "C0")!;
      expect(c2.evidence).toBeGreaterThan(0.2);
      expect(c2.fused).toBeGreaterThan(0.62);
      expect(c0.evidence).toBeLessThan(0.05);
    });
  }

  it("refuses malformed binary headers and parses settings JSON cleanly", () => {
    expect(isSpatialIndex(new Uint8Array([1, 2, 3]))).toBe(false);
    expect(() => parseSpatialIndex(new TextEncoder().encode("NOTSPATIAL"))).toThrow(/CVSPAT/);
    expect(parseSpatialConfig({ fusion: { baseline: "none", weight: 0.12 }, gate: { sources: ["physical*"] } })).toMatchObject({
      baseline: "none",
      weight: 0.12,
      sources: ["physical*"],
    });
    expect(() => parseSpatialConfig({ fusion: { baseline: "bogus" } })).toThrow(/baseline/);
  });

  it("rescues a below-accept face inside Pipeline in one single forward pass (zero OpenCV, focusOnly compatible)", async () => {
    const channels = 16;
    const ids = ["A", "B", "C", "D", "E"];
    const feats = ids.map((_, i) => makeFeatureMap(500 + i * 19, channels, 8, 8));
    const bin = buildSpatialBin(ids, feats, 8, 8, channels, 2);
    const stage = new SpatialStage(parseSpatialIndex(bin));

    const matrix = new Float32Array(25);
    for (let i = 0; i < 5; i++) matrix[i * 5 + i] = 1;
    const boxA = { aabb: { x: 10, y: 10, width: 60, height: 84 }, rect: rectOf({ x: 10, y: 10, width: 60, height: 84 }), score: 0.9, cls: 0 };
    let plainCalls = 0;
    let spatialCalls = 0;
    const pipeline = new Pipeline({
      detector: { lastTimings: null, propose: async () => [boxA] } as unknown as FrameDetector,
      embedder: {
        embedBatch: async (_d: Float32Array, n: number) => {
          plainCalls += 1;
          const out = new Float32Array(n * 5);
          for (let i = 0; i < n; i++) out.set([0.58, 0.45, 0.44, 0.43, 0.42], i * 5);
          return out;
        },
        embedBatchWithSpatial: async (_d: Float32Array, n: number) => {
          spatialCalls += 1;
          const embeddings = new Float32Array(n * 5);
          const spatial = new Float32Array(n * channels * 64);
          for (let i = 0; i < n; i++) {
            embeddings.set([0.58, 0.45, 0.44, 0.43, 0.42], i * 5);
            spatial.set(feats[0]!, i * channels * 64);
          }
          return { embeddings, spatial, channels, gridH: 8, gridW: 8 };
        },
      },
      bank: { ids, matrix, dim: 5, version: 1, model: "fake", preprocessing: "full128", tau: null },
      names: new Map([["A", "Alder"], ["B", "Birch"], ["C", "Cedar"], ["D", "Dogwood"], ["E", "Elm"]]),
      accept: { tau: 0.62, delta: 0.05, rotationRetry: false },
      now: () => 0,
      minCropPx: 1,
    });

    const frame = solidFrame(160, 120, [20, 20, 20]);
    // Without spatial stage: cosine 0.58 < tau 0.62 -> not accepted!
    const before = await pipeline.analyze(frame, 1.0, { focus: { x: 40, y: 50 }, focusOnly: true, tracks: false });
    expect(hoverAt(before, 40, 50).cardId).toBeNull();
    expect(plainCalls).toBe(1);

    // Attach spatial stage -> single forward pass rescues A above tau 0.62!
    pipeline.setSpatial(stage);
    expect(pipeline.spatialStage).toBe(stage);
    const after = await pipeline.analyze(frame, 1.5, { focus: { x: 40, y: 50 }, focusOnly: true, tracks: false });
    expect(spatialCalls).toBe(1);
    expect(plainCalls).toBe(1);
    expect(hoverAt(after, 40, 50)?.cardId).toBe("A");
    expect(after.boxes[0]!.face!.geometric?.before.accepted).toBe(false);
    expect(after.boxes[0]!.face!.accepted).toBe(true);
  });
});
