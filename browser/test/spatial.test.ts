// SPDX-License-Identifier: Apache-2.0
// Tests for `spatial.bin` binary parser, SpatialStage local-neighborhood MaxSim, and single-pass
// Pipeline integration (src/spatial/index.ts, src/spatial/stage.ts, src/pipeline.ts).

import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { rectOf } from "../src/boxes.js";
import type { FrameDetector } from "../src/detector/detector.js";
import { FOCUS_ONLY_OPTIONS, SPATIAL_OPTIONS, startHostCompute } from "../src/host/compute.js";
import { productConfigError, type ProductConfig } from "../src/host/config.js";
import { loadSpatial, type LoadedRelease } from "../src/load.js";
import type { WorkerReply, WorkerRequest } from "../src/messages.js";
import { hoverAt, Pipeline } from "../src/pipeline.js";
import { SessionCore } from "../src/session-core.js";
import {
  decodeSpatialCard,
  isSpatialIndex,
  normalizeSpatialChw,
  parseSpatialHeader,
  parseSpatialIndex,
  poolSpatialCells,
  SPATIAL_FORMAT_VERSION,
  SPATIAL_FORMAT_VERSION_V2,
  SPATIAL_KIND,
  SPATIAL_MAGIC_PREFIX,
  spatialCardByteRange,
  type SpatialBits,
} from "../src/spatial/index.js";
import { LazyRangeSpatialIndex } from "../src/spatial/range-index.js";
import { computeHandVisibilityMask } from "../src/spatial/mask.js";
import { HAND_CLASS } from "../src/detector/decode.js";
import type { BatchEmbedder } from "../src/embedder.js";
import type { EmbeddingBank } from "../src/bank.js";
import { DEFAULT_SPATIAL_CONFIG, parseSpatialConfig, spatialConfigProblems, SpatialStage } from "../src/spatial/stage.js";
import { createWorkerHost } from "../src/worker-host.js";
import { createWorkerSession, plainLoad, type WorkerLike } from "../src/worker-session.js";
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
    expect(after.timings.spatialMs).toBeGreaterThanOrEqual(0);
  });
});

function sha256Hex(buf: ArrayBuffer | Uint8Array): string {
  const view = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  return createHash("sha256").update(view).digest("hex");
}

function makeRangeFetch(files: Record<string, Uint8Array>, supportRange = true): {
  fetchFn: typeof fetch;
  calls: Array<{ url: string; range: string | null }>;
} {
  const calls: Array<{ url: string; range: string | null }> = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers);
    const range = headers.get("Range");
    calls.push({ url, range });
    const bytes = files[url];
    if (!bytes) return new Response(null, { status: 404 });
    if (supportRange && range) {
      const m = /^bytes=(\d+)-(\d+)$/.exec(range);
      if (m) {
        const start = Number.parseInt(m[1]!, 10);
        const end = Math.min(bytes.byteLength - 1, Number.parseInt(m[2]!, 10));
        const slice = bytes.slice(start, end + 1);
        return new Response(slice, {
          status: 206,
          headers: { "Content-Range": `bytes ${start}-${end}/${bytes.byteLength}` },
        });
      }
    }
    return new Response(bytes.slice(), { status: 200 });
  }) as typeof fetch;
  return { fetchFn, calls };
}

describe("LazyRangeSpatialIndex, loadSpatial, worker-host, and SessionCore/host-compute wiring", () => {
  it("loads only header over HTTP 206 Range and matches eager SpatialStage bit-for-bit", async () => {
    const channels = 16;
    const ids = Array.from({ length: 40 }, (_, i) => `CARD-${String(i).padStart(3, "0")}`);
    const feats = ids.map((_, i) => makeFeatureMap(1000 + i * 29, channels, 8, 8));
    const bin = buildSpatialBin(ids, feats, 8, 8, channels, 2);
    const bankSha = "a".repeat(64);
    const meta = parseSpatialHeader(bin);
    const hdrJson = new TextEncoder().encode(JSON.stringify({ ...meta.header, bankSha256: bankSha }));
    const boundBin = new Uint8Array(12 + hdrJson.byteLength + ids.length * meta.stride);
    boundBin.set(bin.subarray(0, 8), 0);
    new DataView(boundBin.buffer).setUint32(8, hdrJson.byteLength, true);
    boundBin.set(hdrJson, 12);
    boundBin.set(bin.subarray(meta.payloadOffset), 12 + hdrJson.byteLength);

    const url = "https://cdn.example/vision/releases/0123456789abcdef/spatial.bin";
    const { fetchFn, calls } = makeRangeFetch({ [url]: boundBin }, true);
    const lazy = await LazyRangeSpatialIndex.open(url, {
      fetchFn,
      sha256Hex: async (b) => sha256Hex(b),
      expectedSha256: sha256Hex(boundBin),
      bankSha256: bankSha,
      bankIds: ids,
      initialProbeBytes: 4096,
    });
    expect(lazy.mode).toBe("range");
    expect(lazy.fetchedBytes).toBeLessThan(boundBin.byteLength);
    expect(calls.length).toBeGreaterThanOrEqual(1);

    const eagerStage = new SpatialStage(parseSpatialIndex(boundBin));
    const lazyStage = new SpatialStage(lazy);
    const ranked = [
      { cardId: "CARD-035", cosine: 0.58 },
      { cardId: "CARD-036", cosine: 0.51 },
      { cardId: "CARD-020", cosine: 0.49 },
      { cardId: "CARD-025", cosine: 0.48 },
      { cardId: "CARD-039", cosine: 0.47 },
    ];
    const eagerRes = eagerStage.verifyFeatures(feats[35]!, ranked);
    const lazyRes = await lazyStage.verifyFeaturesAsync(feats[35]!, ranked);
    expect(lazyRes.candidates).toEqual(eagerRes.candidates);
    expect(lazy.fetchedBytes).toBeLessThan(boundBin.byteLength);

    // Second call on cached cards triggers zero additional HTTP requests.
    const reqsBefore = lazy.rangeRequests;
    await lazyStage.verifyFeaturesAsync(feats[35]!, ranked);
    expect(lazy.rangeRequests).toBe(reqsBefore);
  });

  it("falls back transparently to SHA-256-verified 200 OK and fails closed on SHA or shape mismatch", async () => {
    const channels = 16;
    const ids = ["C0", "C1", "C2"];
    const feats = ids.map((_, i) => makeFeatureMap(200 + i * 17, channels, 8, 8));
    const bin = buildSpatialBin(ids, feats, 8, 8, channels, 2);
    const url = "https://cdn.example/vision/releases/0123456789abcdef/spatial.bin";
    const settingsUrl = "https://cdn.example/vision/releases/0123456789abcdef/spatial.json";
    const settingsBytes = new TextEncoder().encode(JSON.stringify({ index: { path: "spatial.bin", sha256: sha256Hex(bin) } }));

    const { fetchFn } = makeRangeFetch({ [url]: bin, [settingsUrl]: settingsBytes }, false);
    const opened = await loadSpatial(
      { stageInputs: { bankSha256: "b".repeat(64), bankIds: ids, identities: new Map(), spatialShape: [16, 8, 8] } },
      settingsUrl,
      { fetchFn, sha256Hex: async (b) => sha256Hex(b) },
    );
    expect(opened.mode).toBe("eager");
    expect(opened.bytes).toBe(bin.byteLength);

    await expect(
      loadSpatial(
        { stageInputs: { bankSha256: "b".repeat(64), bankIds: ids, identities: new Map(), spatialShape: null } },
        settingsUrl,
        { fetchFn, sha256Hex: async (b) => sha256Hex(b) },
      ),
    ).rejects.toThrow(/does not expose a spatial output/);

    await expect(
      loadSpatial(
        { stageInputs: { bankSha256: "b".repeat(64), bankIds: ids, identities: new Map(), spatialShape: [48, 8, 8] } },
        settingsUrl,
        { fetchFn, sha256Hex: async (b) => sha256Hex(b) },
      ),
    ).rejects.toThrow(/shape/);

    await expect(
      loadSpatial(
        { stageInputs: { bankSha256: "b".repeat(64), bankIds: ids, identities: new Map(), spatialShape: [16, 8, 8] } },
        settingsUrl,
        { fetchFn, sha256Hex: async (b) => sha256Hex(b), settingsSha256: "f".repeat(64) },
      ),
    ).rejects.toThrow(/spatial settings SHA-256 mismatch/);

    // Pinning settingsSha256 must fail closed if a .bin URL is passed OR if a .json URL returns CVSPAT binary bytes.
    await expect(
      loadSpatial(
        { stageInputs: { bankSha256: "b".repeat(64), bankIds: ids, identities: new Map(), spatialShape: [16, 8, 8] } },
        url,
        { fetchFn, sha256Hex: async (b) => sha256Hex(b), settingsSha256: sha256Hex(settingsBytes) },
      ),
    ).rejects.toThrow(/settings document, not a binary index/);

    const spoofFetch = makeRangeFetch({ [settingsUrl]: bin }, false).fetchFn;
    await expect(
      loadSpatial(
        { stageInputs: { bankSha256: "b".repeat(64), bankIds: ids, identities: new Map(), spatialShape: [16, 8, 8] } },
        settingsUrl,
        { fetchFn: spoofFetch, sha256Hex: async (b) => sha256Hex(b), settingsSha256: sha256Hex(settingsBytes), indexSha256: sha256Hex(bin) },
      ),
    ).rejects.toThrow(/expected JSON settings document, got binary index/);

    await expect(
      LazyRangeSpatialIndex.open(url, {
        fetchFn,
        sha256Hex: async (b) => sha256Hex(b),
        expectedSha256: "0".repeat(64),
      }),
    ).rejects.toThrow(/SHA-256 mismatch/);
  });

  it("lists settings the parser would ignore, and loadSpatial warns about them but still opens the stage", async () => {
    const { embeddingTopK, maskedEmbeddingTopK, topKCells, topKFraction, neighborhoodRadius, belowAccept, sources, ...fusion } =
      DEFAULT_SPATIAL_CONFIG;
    const every = {
      schemaVersion: 1,
      kind: "spatial-stage",
      candidates: { embeddingTopK, maskedEmbeddingTopK },
      match: { topKCells, topKFraction, neighborhoodRadius },
      fusion,
      gate: { belowAccept, sources },
      index: { path: "spatial.bin", sha256: "a", bytes: 9 },
    };
    expect(spatialConfigProblems(every)).toEqual([]);
    for (const [raw, said] of [
      [[], "must be a JSON object"],
      [{ config: { penalty: 0.05 } }, "unknown key(s) config (settings go in candidates, match, fusion, gate)"],
      [{ index: "spatial.bin" }, "index must be an object"],
      [{ index: { file: "x" } }, "index has unknown key(s) file"],
      [{ index: { path: "x", sha256: 1 } }, "index.sha256 must be a string"],
      [{ index: { path: "x", bytes: "9" } }, "index.bytes must be a number"],
      [{ schemaVersion: 2 }, "schemaVersion must be 1"],
      [{ kind: "geometric-stage" }, "kind must be spatial-stage or spatial-settings"],
      [{ match: { topKCells: 1.5 } }, "match.topKCells must be a whole number"],
      [{ fusion: null }, "fusion must be an object"],
      [{ match: { penalty: 0.1 } }, "match has unknown key(s) penalty"],
      [{ fusion: { penalty: "0.05" } }, "fusion.penalty must be a number"],
      [{ fusion: { reorder: 1 } }, "fusion.reorder must be true or false"],
      [{ gate: { sources: "digital" } }, "gate.sources must be null or a list of strings"],
    ] as const) {
      const problems = spatialConfigProblems(raw);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain(said);
    }

    const ids = ["C0", "C1", "C2"];
    const bin = buildSpatialBin(ids, ids.map((_, i) => makeFeatureMap(200 + i * 17, 16, 8, 8)), 8, 8, 16, 2);
    const open = async (extra: object) => {
      const base = "https://cdn.example/vision/releases/0123456789abcdef";
      const settings = new TextEncoder().encode(JSON.stringify({ index: { path: "spatial.bin", sha256: sha256Hex(bin) }, ...extra }));
      const { fetchFn } = makeRangeFetch({ [`${base}/spatial.bin`]: bin, [`${base}/spatial.json`]: settings }, false);
      return loadSpatial(
        { stageInputs: { bankSha256: "b".repeat(64), bankIds: ids, identities: new Map(), spatialShape: [16, 8, 8] } },
        `${base}/spatial.json`,
        { fetchFn, sha256Hex: async (b) => sha256Hex(b) },
      );
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect((await open({ fusion: { penalty: 0.05 } })).stage.config.penalty).toBe(0.05);
      expect(warn).not.toHaveBeenCalled();
      expect((await open({ config: { penalty: 0.05 } })).stage.config.penalty).toBe(0);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]![0]).toContain("unknown key(s) config");
    } finally {
      warn.mockRestore();
    }
  });

  it("loads spatial stage in worker-host via load-spatial and splits/strips it in worker-session & host-compute", async () => {
    const channels = 16;
    const ids = ["A", "B", "C"];
    const feats = ids.map((_, i) => makeFeatureMap(300 + i * 11, channels, 8, 8));
    const bin = buildSpatialBin(ids, feats, 8, 8, channels, 2);
    const stage = new SpatialStage(parseSpatialIndex(bin));

    const replies: WorkerReply[] = [];
    let attached: SpatialStage | null = null;
    const fakePipeline = {
      get geometricStage() { return null; },
      get spatialStage() { return attached; },
      setGeometric() {},
      setSpatial(s: SpatialStage | null) { attached = s; },
      setTiltedRetry() {},
      takeGeometricFailure: () => null,
      takeSpatialFailure: () => null,
      takeTiltedFailure: () => null,
      analyze: async () => ({
        frame: { width: 100, height: 100 },
        boxes: [],
        hover: { selection: "accepted-nms" as const, cards: [] },
        tracks: { shown: false, cards: [] },
        discontinuity: false,
        retried: 0,
        embeddings: 0,
        timings: { detectorMs: 1, recognizeMs: 1, analyzeMs: 2 },
      }),
    };
    const openSpatialCalls: Array<{ url: string; opts: { settingsSha256?: string; indexSha256?: string; lazy?: boolean } }> = [];
    const host = createWorkerHost({
      post: (r) => replies.push(r),
      loadRelease: async () => ({
        release: {
          id: "0123456789abcdef",
          game: "toy",
          locale: "en",
          detector: { version: "d1", settings: { decode: { threshold: 0.3, nmsIou: 0.45, maxProposals: 80 }, minCropPx: 24 } },
          recognizer: { version: "r1" },
          bank: { cardCount: 3 },
          catalog: { cardCount: 3 },
          identity: { level: "name" },
          accept: { tau: 0.62, delta: 0.05, rotationRetry: false },
          hover: { selection: "accepted-nms", maxAgeMs: 2000 },
          runtime: { analysisWidth: { min: 720, max: 1920 }, ortWeb: "1.29.0" },
        } as unknown as LoadedRelease["release"],
        pipeline: fakePipeline as unknown as Pipeline,
        backend: { detector: "wasm", recognizer: "wasm" },
        cards: [],
        names: new Map(),
        stageInputs: { bankSha256: "c".repeat(64), bankIds: ids, identities: new Map(), spatialShape: [16, 8, 8] },
        dispose: async () => {},
      }),
      wasmPaths: "/",
      voteDevice: async () => null,
      openStage: async () => { throw new Error("unused"); },
      openSpatial: async (_loaded, url, opts) => {
        openSpatialCalls.push({ url, opts });
        return { stage, bytes: bin.byteLength, mode: "range" as const };
      },
      releaseDevice: () => {},
      readBitmap: () => null,
    });

    await host.handle({ kind: "load", releaseUrl: "release.json" });
    await host.handle({
      kind: "load-spatial",
      spatialUrl: "https://cdn.example/spatial.json",
      spatialSettingsSha256: "e".repeat(64),
      spatialIndexSha256: "d".repeat(64),
      spatialLazy: true,
    });
    expect(attached).toBe(stage);
    expect(openSpatialCalls).toEqual([
      {
        url: "https://cdn.example/spatial.json",
        opts: { settingsSha256: "e".repeat(64), indexSha256: "d".repeat(64), lazy: true },
      },
    ]);
    expect(replies.filter((r) => r.kind === "spatial-status")).toEqual([
      { kind: "spatial-status", state: "loading", reason: null, bytes: null },
      { kind: "spatial-status", state: "ready", reason: null, bytes: bin.byteLength, mode: "range" },
    ]);

    // Eager load also forwards spatialSettingsSha256 to openSpatial.
    const eagerCalls: Array<{ url: string; opts: { settingsSha256?: string; indexSha256?: string; lazy?: boolean } }> = [];
    const eagerHost = createWorkerHost({
      post: () => {},
      loadRelease: async () => ({
        release: {
          id: "0123456789abcdef",
          game: "toy",
          locale: "en",
          detector: { version: "d1", settings: { decode: { threshold: 0.3, nmsIou: 0.45, maxProposals: 80 }, minCropPx: 24 } },
          recognizer: { version: "r1" },
          bank: { cardCount: 3 },
          catalog: { cardCount: 3 },
          identity: { level: "name" },
          accept: { tau: 0.62, delta: 0.05, rotationRetry: false },
          hover: { selection: "accepted-nms", maxAgeMs: 2000 },
          runtime: { analysisWidth: { min: 720, max: 1920 }, ortWeb: "1.29.0" },
        } as unknown as LoadedRelease["release"],
        pipeline: fakePipeline as unknown as Pipeline,
        backend: { detector: "wasm", recognizer: "wasm" },
        cards: [],
        names: new Map(),
        stageInputs: { bankSha256: "c".repeat(64), bankIds: ids, identities: new Map(), spatialShape: [16, 8, 8] },
        dispose: async () => {},
      }),
      wasmPaths: "/",
      voteDevice: async () => null,
      openStage: async () => { throw new Error("unused"); },
      openSpatial: async (_loaded, url, opts) => {
        eagerCalls.push({ url, opts });
        return { stage, bytes: bin.byteLength, mode: "range" as const };
      },
      releaseDevice: () => {},
      readBitmap: () => null,
    });
    await eagerHost.handle({
      kind: "load",
      releaseUrl: "release.json",
      spatialUrl: "https://cdn.example/spatial.json",
      spatialSettingsSha256: "f".repeat(64),
      spatialIndexSha256: "d".repeat(64),
      spatialLazy: false,
    });
    expect(eagerCalls).toEqual([
      {
        url: "https://cdn.example/spatial.json",
        opts: { settingsSha256: "f".repeat(64), indexSha256: "d".repeat(64), lazy: false },
      },
    ]);

    const fullLoad = {
      kind: "load" as const,
      releaseUrl: "release.json",
      spatialUrl: "https://cdn.example/spatial.json",
      spatialSettingsSha256: "e".repeat(64),
      spatialIndexSha256: "d".repeat(64),
      spatialLazy: true,
    };
    expect(plainLoad(fullLoad)).toEqual({ kind: "load", releaseUrl: "release.json" });

    const sent: WorkerRequest[] = [];
    let worker: WorkerLike | null = null;
    const ws = createWorkerSession({
      createWorker: () => {
        worker = {
          postMessage: (m) => sent.push(m),
          terminate: () => {},
          onmessage: null,
          onerror: null,
        };
        return worker;
      },
      loadRequest: fullLoad,
      now: () => 0,
      spatialLoad: "pointer",
      focusOnly: true,
      tracks: false,
      tileMadThreshold: 4,
      capture: () => {},
    });
    expect(sent).toEqual([{ kind: "load", releaseUrl: "release.json" }]);
    worker!.onmessage?.({
      data: {
        kind: "release-status",
        ok: true,
        error: null,
        release: {
          id: "0123456789abcdef",
          game: "toy",
          locale: "en",
          detector: { version: "d1", ep: "wasm" },
          recognizer: { version: "r1", ep: "wasm" },
          bankCards: 3,
          catalogCards: 3,
          identityLevel: "name",
          decode: { threshold: 0.3, nmsIou: 0.45, maxProposals: 80, minCropPx: 24 },
          accept: { tau: 0.62, delta: 0.05, rotationRetry: false },
          hoverSelection: "accepted-nms",
          hoverMaxAgeMs: 2000,
          analysisWidth: { min: 720, max: 1920 },
          ortWeb: "1.29.0",
        },
        cards: [],
      },
    } as unknown as MessageEvent<WorkerReply>);
    ws.pointed();
    expect(sent[1]).toEqual({
      kind: "load-spatial",
      spatialUrl: "https://cdn.example/spatial.json",
      spatialSettingsSha256: "e".repeat(64),
      spatialIndexSha256: "d".repeat(64),
      spatialLazy: true,
    });
    ws.stop();

    const baseCfg: ProductConfig = {
      tag: "toy-tag",
      name: "Toy",
      sites: { youtube: true, twitch: false },
      dev: false,
      frames: { compute: "compute.html", view: "view.html" },
      outline: { edgeColor: "#fff", glowColor: "#000" },
      capabilities: { geometricStage: false },
    };
    expect(productConfigError(baseCfg)).toBeNull();
    expect(productConfigError({ ...baseCfg, capabilities: { geometricStage: false, spatialStage: true, focusOnly: true } })).toBeNull();
    expect(productConfigError({ ...baseCfg, capabilities: { geometricStage: false, spatialStage: "yes" } })).toMatch(/spatialStage/);

    const coreSent: WorkerRequest[] = [];
    const core = new SessionCore(
      { now: () => 100, toWorker: (r) => coreSent.push(r), capture: () => {} },
      { focusOnly: true, tracks: false, tileMadThreshold: 4, spatial: true },
    );
    expect(core.status().spatial).toEqual({ state: "loading", reason: null, bytes: null, mode: null });
    core.fromWorker({ kind: "spatial-status", state: "ready", reason: null, bytes: 1024, mode: "range" });
    expect(core.status().spatial).toEqual({ state: "ready", reason: null, bytes: 1024, mode: "range" });

    const win = {
      parent: { postMessage: () => {} },
      location: { ancestorOrigins: ["https://www.youtube.com"] },
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    await expect(
      startHostCompute({
        config: baseCfg,
        win,
        storage: { get: async () => ({}) },
        createWorker: () => ({ postMessage: () => {}, terminate: () => {}, onmessage: null, onerror: null }),
        loadRequest: () => fullLoad,
      }),
    ).rejects.toThrow(/no spatial stage/);
    expect(SPATIAL_OPTIONS).toEqual({ spatialLoad: "pointer" });
    expect(FOCUS_ONLY_OPTIONS).toEqual({ focusOnly: true, tracks: false, tileMadThreshold: 4 });
  });
});

/** Build a valid multi-scale `CVSPAT\0\x02` buffer (`4x4@2b + 8x8@1b`) from `[N, C, 16, 16]` maps. */
function buildSpatialBinV2(cardIds: string[], features16: Float32Array[], channels: number): Uint8Array {
  const norm16 = features16.map((f) => normalizeSpatialChw(f, channels, 16, 16));
  const c4 = norm16.map((n) => poolSpatialCells(n, 16, 16, 4, 4, channels));
  const c8 = norm16.map((n) => poolSpatialCells(n, 16, 16, 8, 8, channels));
  const stride4 = (16 * channels) / 4;
  const stride8 = (64 * channels) / 8;
  const cardStride = stride4 + stride8;
  const payload = new Uint8Array(cardIds.length * cardStride);

  for (let i = 0; i < cardIds.length; i++) {
    let dst = i * cardStride;
    // Scale 0: 4x4 @ 2-bit (threshold = 0.05)
    const cells4 = c4[i]!;
    for (let p = 0; p < 16; p++) {
      const base = p * channels;
      for (let b = 0; b < channels; b += 4) {
        let packed = 0;
        for (let k = 0; k < 4; k++) {
          const v = cells4[base + b + k]!;
          const code = v >= 0.05 ? 3 : v >= 0 ? 2 : v >= -0.05 ? 1 : 0;
          packed |= code << (k * 2);
        }
        payload[dst++] = packed;
      }
    }
    // Scale 1: 8x8 @ 1-bit (median = 0)
    const cells8 = c8[i]!;
    for (let p = 0; p < 64; p++) {
      const base = p * channels;
      for (let b = 0; b < channels; b += 8) {
        let byte = 0;
        for (let k = 0; k < 8; k++) {
          if (cells8[base + b + k]! > 0) byte |= 1 << (7 - k);
        }
        payload[dst++] = byte;
      }
    }
  }

  const headerObj = {
    kind: SPATIAL_KIND,
    version: SPATIAL_FORMAT_VERSION_V2,
    scales: [
      { grid: [4, 4], channels, bits: 2, threshold: 0.05, weight: 0.5 },
      { grid: [8, 8], channels, bits: 1, threshold: 0.05, weight: 0.5, channelMedian: new Array<number>(channels).fill(0) },
    ],
    layer: "patch_tokens",
    model: "univ-occ-v2",
    preprocessing: "dinov2_224",
    cardCount: cardIds.length,
    cardIds,
  };
  const headerBytes = new TextEncoder().encode(JSON.stringify(headerObj));
  const out = new Uint8Array(12 + headerBytes.byteLength + payload.byteLength);
  for (let i = 0; i < SPATIAL_MAGIC_PREFIX.length; i++) out[i] = SPATIAL_MAGIC_PREFIX.charCodeAt(i);
  out[7] = SPATIAL_FORMAT_VERSION_V2;
  new DataView(out.buffer).setUint32(8, headerBytes.byteLength, true);
  out.set(headerBytes, 12);
  out.set(payload, 12 + headerBytes.byteLength);
  return out;
}

describe("spatial.bin format v2 (multi-scale CVSPAT\\0\\x02)", () => {
  it("parses multi-scale header/payload, rescues 50% occluded queries via visibilityMask, and Range-fetches in 1 slice per card", async () => {
    const channels = 32;
    // Pad with 15 filler cards first so the total file > 4 KiB initial Range probe and target cards live past byte 4096.
    const fillerIds = Array.from({ length: 15 }, (_, i) => `FILL-${i}`);
    const targetIds = ["TRUE", "RIVAL", "D1", "D2", "D3"];
    const ids = [...fillerIds, ...targetIds];
    const feats16 = ids.map((_, i) => makeFeatureMap(500 + i * 91, channels, 16, 16));
    const bin = buildSpatialBinV2(ids, feats16, channels);

    const idx = parseSpatialIndex(bin);
    expect(idx.formatVersion).toBe(2);
    expect(idx.scales.length).toBe(2);
    expect(idx.scales[0]!.offset).toBe(0);
    expect(idx.scales[1]!.offset).toBe(idx.scales[0]!.stride);
    expect(idx.stride).toBe(idx.scales[0]!.stride + idx.scales[1]!.stride);

    // Query: TRUE (index 15) on top 6 rows (37.5%), RIVAL (index 16) occluding bottom 10 rows (62.5%).
    const query = feats16[16]!.slice();
    for (let c = 0; c < channels; c++) {
      for (let r = 0; r < 6; r++) {
        for (let col = 0; col < 16; col++) {
          const off = c * 256 + r * 16 + col;
          query[off] = feats16[15]![off]!;
        }
      }
    }
    const visMask = new Float32Array(256);
    for (let r = 0; r < 6; r++) for (let col = 0; col < 16; col++) visMask[r * 16 + col] = 1;

    const stage = new SpatialStage(idx, { ...DEFAULT_SPATIAL_CONFIG, embeddingTopK: 5, reorder: true, minEvidence: 0.01, fullEvidence: 0.5 });
    const ranked = targetIds.map((cardId) => ({ cardId, cosine: 0.5 }));
    const res = stage.verifyFeatures(query, ranked, 0, 16, 16, visMask);
    const byId = new Map(res.candidates.map((c) => [c.cardId, c]));
    expect(byId.get("TRUE")!.evidence).toBeGreaterThan(byId.get("RIVAL")!.evidence + 0.1);
    expect(byId.get("TRUE")!.fused).toBeGreaterThan(byId.get("RIVAL")!.fused);

    // LazyRangeSpatialIndex opens CVSPAT v2 in range mode and fetches all 5 target cards' multi-scale slices in 1 HTTP 206 Range request.
    let rangeCount = 0;
    const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
      const rangeHeader = (init?.headers as Record<string, string> | undefined)?.Range;
      const m = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader ?? "");
      if (!m) return new Response(bin.slice(), { status: 200 });
      rangeCount += 1;
      const start = Number.parseInt(m[1]!, 10);
      const end = Math.min(bin.byteLength - 1, Number.parseInt(m[2]!, 10));
      return new Response(bin.slice(start, end + 1), {
        status: 206,
        headers: { "Content-Range": `bytes ${start}-${end}/${bin.byteLength}` },
      });
    }) as typeof fetch;

    const lazy = await LazyRangeSpatialIndex.open("https://example.test/spatial_v2.bin", {
      fetchFn,
      initialProbeBytes: 4096,
    });
    expect(lazy.formatVersion).toBe(2);
    expect(lazy.mode).toBe("range");
    expect(lazy.scales.length).toBe(2);
    const beforeCardFetch = rangeCount;
    const lazyStage = new SpatialStage(lazy, { ...DEFAULT_SPATIAL_CONFIG, embeddingTopK: 5, reorder: true, minEvidence: 0.01, fullEvidence: 0.5 });
    const lazyRes = await lazyStage.verifyFeaturesAsync(query, ranked, 0, 16, 16, visMask);
    // All 5 contiguous target cards coalesce into 1 HTTP 206 Range request!
    expect(rangeCount - beforeCardFetch).toBe(1);
    expect(lazyRes.candidates.map((c) => c.evidence)).toEqual(res.candidates.map((c) => c.evidence));

    // loadSpatial accepts a 16x16 recognizer output against a 4x4+8x8 CVSPAT v2 index (lazy & eager),
    // and rejects a non-divisible recognizer grid (15x15).
    const makeLoaded = (spatialShape: readonly [number, number, number]) =>
      ({
        stageInputs: { bankSha256: "b".repeat(64), bankIds: ids, spatialShape },
      }) as unknown as LoadedRelease;
    const loadedLazy = await loadSpatial(makeLoaded([channels, 16, 16]), "https://example.test/spatial_v2.bin", {
      fetchFn,
      lazy: true,
    });
    expect(loadedLazy.stage.index.formatVersion).toBe(2);
    const loadedEager = await loadSpatial(makeLoaded([channels, 16, 16]), "https://example.test/spatial_v2.bin", {
      fetchFn,
      lazy: false,
    });
    expect(loadedEager.mode).toBe("eager");
    expect(loadedEager.stage.index.formatVersion).toBe(2);
    await expect(
      loadSpatial(makeLoaded([channels, 15, 15]), "https://example.test/spatial_v2.bin", { fetchFn, lazy: false }),
    ).rejects.toThrow(/incompatible with recognizer \[32, 15, 15\]/);
    await expect(
      loadSpatial(makeLoaded([channels, 15, 15]), "https://example.test/spatial_v2.bin", { fetchFn, lazy: true }),
    ).rejects.toThrow(/incompatible with recognizer \[32, 15, 15\]/);
  });

  it("auto-masks cls_hand occluders in Pipeline.analyze to rescue a 62.5% hand-occluded card", async () => {
    const channels = 32;
    const ids = ["TRUE", "RIVAL", "D1", "D2", "D3"];
    const feats16 = ids.map((_, i) => makeFeatureMap(900 + i * 73, channels, 16, 16));
    const bin = buildSpatialBinV2(ids, feats16, channels);
    const stage = new SpatialStage(parseSpatialIndex(bin), {
      ...DEFAULT_SPATIAL_CONFIG,
      embeddingTopK: 5,
      reorder: true,
      minEvidence: 0.01,
      fullEvidence: 0.25,
    });

    // Query spatial map has TRUE on top 6 rows (37.5%) and RIVAL on bottom 10 rows (62.5%).
    const queryMap = feats16[1]!.slice();
    for (let c = 0; c < channels; c++) {
      for (let r = 0; r < 6; r++) {
        for (let col = 0; col < 16; col++) {
          const off = c * 256 + r * 16 + col;
          queryMap[off] = feats16[0]![off]!;
        }
      }
    }

    // Verify computeHandVisibilityMask marks bottom 10 rows occluded (0) and top 6 rows visible (1).
    const faceBox = { x: 20, y: 20, width: 80, height: 160 };
    const handBox = { x: 10, y: 80, width: 100, height: 110 }; // covers y in [80, 180] = bottom 10/16 rows!
    const mask = computeHandVisibilityMask(faceBox, [{ aabb: handBox }], 16, 16);
    expect(mask).not.toBeNull();
    for (let r = 0; r < 16; r++) {
      for (let c = 0; c < 16; c++) {
        expect(mask![r * 16 + c]).toBe(r < 6 ? 1 : 0);
      }
    }

    // Wire a full Pipeline with a face detection + overlapping cls=2 hand detection.
    const dim = 4;
    const bank: EmbeddingBank = {
      version: 1,
      model: "test-vit",
      dim,
      tau: 0.62,
      preprocessing: "dinov2_224",
      ids,
      matrix: new Float32Array([
        1, 0, 0, 0,
        0, 1, 0, 0,
        0, 0, 1, 0,
        0, 0, 0, 1,
        -0.5, -0.5, 0.5, 0.5,
      ]),
    };
    const names = new Map(ids.map((id) => [id, id]));
    const makePipeline = (withHand: boolean) => {
      const detector: FrameDetector = {
        lastTimings: null,
        async propose() {
          const dets = [
            { aabb: faceBox, rect: { cx: 60, cy: 100, w: 80, h: 160, angle: 0 }, score: 0.95, cls: 0 },
          ];
          if (withHand) {
            dets.push({ aabb: handBox, rect: { cx: 60, cy: 135, w: 100, h: 110, angle: 0 }, score: 0.8, cls: HAND_CLASS });
          }
          return dets;
        },
      };
      // Ambiguous cosine embedding slightly leaning toward RIVAL (below tau=0.62) so SpatialStage runs.
      const embedder: BatchEmbedder = {
        async embedBatch(_b, count) {
          const out = new Float32Array(count * dim);
          for (let i = 0; i < count; i++) out.set([0.57, 0.59, 0.1, 0.1], i * dim);
          return out;
        },
        async embedBatchWithSpatial(_b, count) {
          const embeddings = new Float32Array(count * dim);
          const spatial = new Float32Array(count * channels * 256);
          for (let i = 0; i < count; i++) {
            embeddings.set([0.57, 0.59, 0.1, 0.1], i * dim);
            spatial.set(queryMap, i * channels * 256);
          }
          return { embeddings, spatial, channels, gridH: 16, gridW: 16 };
        },
      };
      return new Pipeline({
        detector,
        embedder,
        bank,
        names,
        classNames: ["face", "back", "hand"],
        accept: { tau: 0.62, delta: 0.05, rotationRetry: false },
        spatial: stage,
      });
    };

    const frame = { data: new Uint8ClampedArray(200 * 220 * 4).fill(128), width: 200, height: 220 };
    const withoutHand = await makePipeline(false).analyze(frame, 0);
    const withHand = await makePipeline(true).analyze(frame, 0);

    // Without cls_hand mask, RIVAL's 62.5% occluding patch dominates; WITH cls_hand mask, TRUE wins cleanly!
    expect(withoutHand.boxes[0]!.face!.topId).toBe("RIVAL");
    expect(withHand.boxes[0]!.face!.cardId).toBe("TRUE");
    expect(withHand.boxes[0]!.face!.accepted).toBe(true);

    // Tri-state abstain sentinel (< 15% visible) returns all-zeros mask and makes SpatialStage abstain cleanly
    const giantMask = computeHandVisibilityMask(faceBox, [{ aabb: { x: 0, y: 0, width: 400, height: 400 } }], 16, 16);
    expect(giantMask).not.toBeNull();
    expect(Array.from(giantMask!).every((v) => v === 0)).toBe(true);
    const abstained = stage.verifyFeatures(
      queryMap,
      ids.map((cardId) => ({ cardId, cosine: 0.55 })),
      0,
      16,
      16,
      giantMask,
    );
    expect(abstained.candidates.every((c) => c.evidence === 0 && c.fused === 0.55)).toBe(true);

    // Finding 4 regression: non-zero fine mask whose coarse blocks all fall below 75% visible abstains cleanly (no penalty!)
    const penStage = new SpatialStage(parseSpatialIndex(bin), {
      ...DEFAULT_SPATIAL_CONFIG,
      embeddingTopK: 5,
      penalty: 0.05,
      minRawScore: 0.2,
      minEvidence: 0.01,
      fullEvidence: 0.25,
    });
    const checker = new Float32Array(256);
    for (let r = 0; r < 16; r += 2) for (let c = 0; c < 16; c++) checker[r * 16 + c] = 1;
    const coarseAbstained = penStage.verifyFeatures(
      feats16[0]!,
      ids.map((cardId) => ({ cardId, cosine: 0.55 })),
      0,
      16,
      16,
      checker,
    );
    expect(coarseAbstained.candidates.every((c) => c.evidence === 0 && c.fused === 0.55)).toBe(true);

    // minRawScore OOB floor blocks boost and applies penalty on an out-of-bank query;
    // singleton median baseline stays positive for a real match.
    const floorStage = new SpatialStage(parseSpatialIndex(bin), {
      ...DEFAULT_SPATIAL_CONFIG,
      embeddingTopK: 5,
      minRawScore: 0.85,
      penalty: 0.05,
      minEvidence: 0.01,
      fullEvidence: 0.25,
    });
    const oobQuery = makeFeatureMap(99999, channels, 16, 16);
    const floored = floorStage.verifyFeatures(
      oobQuery,
      ids.map((cardId) => ({ cardId, cosine: 0.55 })),
      0,
      16,
      16,
    );
    expect(floored.candidates.every((c) => Math.abs(c.fused - 0.5) < 1e-6 && c.rawScore! < 0.85)).toBe(true);

    const singleStage = new SpatialStage(parseSpatialIndex(bin), {
      ...DEFAULT_SPATIAL_CONFIG,
      embeddingTopK: 1,
      baseline: "median",
      minEvidence: 0.01,
      fullEvidence: 0.2,
    });
    const single = singleStage.verifyFeatures(feats16[0]!, [{ cardId: "TRUE", cosine: 0.55 }], 0, 16, 16);
    expect(single.candidates[0]!.evidence).toBeGreaterThan(0.5);
  });
});
