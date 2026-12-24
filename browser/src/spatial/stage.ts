// SPDX-License-Identifier: Apache-2.0
// Pure-TypeScript mid-layer spatial-patch verifier backed by `spatial.bin`.
// Zero OpenCV, zero WebAssembly, zero second GPU device, and zero extra ONNX forward passes.
// In Python: cardvision/spatial/stage.py, whose math matches bit for bit.

import { EMBEDDING, median, type StageResult, type Verified } from "../geometric/fusion.js";
import { decodeSpatialCard, eagerSpatialStore, normalizeSpatialChw, type SpatialCardStore, type SpatialHeader, type SpatialIndex } from "./index.js";

const POPCNT_LUT = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  let x = i;
  let c = 0;
  while (x) {
    c += x & 1;
    x >>>= 1;
  }
  POPCNT_LUT[i] = c;
}

export interface SpatialConfig {
  readonly embeddingTopK: number;
  readonly topKCells: number;
  readonly neighborhoodRadius: number;
  readonly minEvidence: number;
  readonly fullEvidence: number;
  readonly weight: number;
  readonly penalty: number;
  readonly baseline: "median" | "none";
  readonly reorder: boolean;
  readonly belowAccept: boolean;
  readonly sources: readonly string[] | null;
}

export const DEFAULT_SPATIAL_CONFIG: Readonly<SpatialConfig> = Object.freeze({
  embeddingTopK: 5,
  topKCells: 32,
  neighborhoodRadius: 1,
  minEvidence: 0.032,
  fullEvidence: 0.09,
  weight: 0.1,
  penalty: 0.0,
  baseline: "median",
  reorder: false,
  belowAccept: true,
  sources: null,
});

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Parse a spatial settings JSON object into a validated `SpatialConfig`. */
export function parseSpatialConfig(raw: unknown): SpatialConfig {
  if (!isObj(raw)) throw new Error("spatial settings must be a JSON object");
  const cand = isObj(raw.candidates) ? raw.candidates : {};
  const match = isObj(raw.match) ? raw.match : {};
  const fusion = isObj(raw.fusion) ? raw.fusion : {};
  const gate = isObj(raw.gate) ? raw.gate : {};
  const baseline = fusion.baseline === undefined ? DEFAULT_SPATIAL_CONFIG.baseline : fusion.baseline;
  if (baseline !== "median" && baseline !== "none") {
    throw new Error(`spatial fusion.baseline must be "median" or "none", got ${String(baseline)}`);
  }
  const sources = Array.isArray(gate.sources) ? gate.sources.map(String) : null;
  const cfg: SpatialConfig = {
    embeddingTopK: typeof cand.embeddingTopK === "number" ? cand.embeddingTopK : DEFAULT_SPATIAL_CONFIG.embeddingTopK,
    topKCells: typeof match.topKCells === "number" ? match.topKCells : DEFAULT_SPATIAL_CONFIG.topKCells,
    neighborhoodRadius: typeof match.neighborhoodRadius === "number" ? match.neighborhoodRadius : DEFAULT_SPATIAL_CONFIG.neighborhoodRadius,
    minEvidence: typeof fusion.minEvidence === "number" ? fusion.minEvidence : DEFAULT_SPATIAL_CONFIG.minEvidence,
    fullEvidence: typeof fusion.fullEvidence === "number" ? fusion.fullEvidence : DEFAULT_SPATIAL_CONFIG.fullEvidence,
    weight: typeof fusion.weight === "number" ? fusion.weight : DEFAULT_SPATIAL_CONFIG.weight,
    penalty: typeof fusion.penalty === "number" ? fusion.penalty : DEFAULT_SPATIAL_CONFIG.penalty,
    baseline,
    reorder: typeof fusion.reorder === "boolean" ? fusion.reorder : DEFAULT_SPATIAL_CONFIG.reorder,
    belowAccept: typeof gate.belowAccept === "boolean" ? gate.belowAccept : DEFAULT_SPATIAL_CONFIG.belowAccept,
    sources,
  };
  if (cfg.embeddingTopK < 1 || cfg.topKCells < 1 || cfg.neighborhoodRadius < 0 || cfg.fullEvidence <= 0) {
    throw new Error("invalid spatial stage numeric settings");
  }
  return cfg;
}

function buildNeighbors(gridH: number, gridW: number, radius: number): number[][] {
  const out: number[][] = [];
  for (let r = 0; r < gridH; r++) {
    for (let c = 0; c < gridW; c++) {
      const nbrs: number[] = [];
      for (let nr = Math.max(0, r - radius); nr <= Math.min(gridH - 1, r + radius); nr++) {
        for (let nc = Math.max(0, c - radius); nc <= Math.min(gridW - 1, c + radius); nc++) {
          nbrs.push(nr * gridW + nc);
        }
      }
      out.push(nbrs);
    }
  }
  return out;
}

function globMatch(name: string, pattern: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[\\s\\S]*").replace(/\?/g, "[\\s\\S]");
  return new RegExp(`^(?:${escaped})$`).test(name);
}

const nowMs = (): number => (typeof performance !== "undefined" ? performance.now() : Date.now());

function isCardStore(value: SpatialIndex | SpatialCardStore): value is SpatialCardStore {
  return typeof (value as SpatialCardStore).cardPayload === "function";
}

export class SpatialStage {
  readonly index: SpatialHeader;
  readonly store: SpatialCardStore;
  private readonly position = new Map<string, number>();
  private readonly nbrs: number[][];
  private readonly cellsCount: number;
  private readonly topKCells: number;

  constructor(
    indexOrStore: SpatialIndex | SpatialCardStore,
    readonly config: SpatialConfig = DEFAULT_SPATIAL_CONFIG,
  ) {
    this.store = isCardStore(indexOrStore) ? indexOrStore : eagerSpatialStore(indexOrStore);
    this.index = this.store;
    this.store.cardIds.forEach((id, i) => this.position.set(id, i));
    this.cellsCount = this.store.gridH * this.store.gridW;
    this.topKCells = Math.min(config.topKCells, this.cellsCount);
    this.nbrs = buildNeighbors(this.store.gridH, this.store.gridW, config.neighborhoodRadius);
  }

  get reorder(): boolean {
    return this.config.reorder;
  }

  applies(sourceType: string | null, accepted: boolean): boolean {
    if (this.config.belowAccept && accepted) return false;
    if (this.config.sources === null) return true;
    return sourceType !== null && this.config.sources.some((pat) => globMatch(sourceType, pat));
  }

  fusedScore(cosine: number, evidence: number): number {
    if (evidence >= this.config.minEvidence) {
      return cosine + (this.config.weight * Math.min(evidence, this.config.fullEvidence)) / this.config.fullEvidence;
    }
    return cosine - this.config.penalty;
  }

  /**
   * Async variant of `verifyFeatures` that prefetches any uncached top-K candidate slices from a
   * lazy `SpatialCardStore` (e.g., `LazyRangeSpatialIndex`) before scoring. No extra work for an
   * eager `SpatialIndex`.
   */
  async verifyFeaturesAsync(
    spatialChw: Float32Array,
    ranked: ReadonlyArray<{ cardId: string; cosine: number }>,
    offset = 0,
  ): Promise<StageResult> {
    if (this.store.ensurePositions) {
      const seen = new Map<string, number>();
      for (const { cardId, cosine } of ranked) if (!seen.has(cardId)) seen.set(cardId, cosine);
      const chosen = [...seen.keys()].sort((a, b) => seen.get(b)! - seen.get(a)!).slice(0, this.config.embeddingTopK);
      const positions: number[] = [];
      for (const cid of chosen) {
        const pos = this.position.get(cid);
        if (pos !== undefined) positions.push(pos);
      }
      if (positions.length > 0) await this.store.ensurePositions(positions);
    }
    return this.verifyFeatures(spatialChw, ranked, offset);
  }

  /**
   * Verify the top-K ranked cards using a single crop's `[C, H, W]` spatial feature map
   * (starting at `offset` inside a batched Float32Array). Pure CPU, ~0.15 ms for K=5 on 8x8x48.
   */
  verifyFeatures(
    spatialChw: Float32Array,
    ranked: ReadonlyArray<{ cardId: string; cosine: number }>,
    offset = 0,
  ): StageResult {
    const t0 = nowMs();
    const { channels, gridH, gridW } = this.store;
    const queryCells = normalizeSpatialChw(spatialChw, channels, gridH, gridW, offset);
    const seen = new Map<string, number>();
    for (const { cardId, cosine } of ranked) if (!seen.has(cardId)) seen.set(cardId, cosine);
    const order = [...seen.keys()].sort((a, b) => seen.get(b)! - seen.get(a)!);
    const chosen = order.slice(0, this.config.embeddingTopK);

    const indexedIds: string[] = [];
    const payloads: Uint8Array[] = [];
    for (const cid of chosen) {
      const pos = this.position.get(cid);
      if (pos !== undefined) {
        const bytes = this.store.cardPayload(pos);
        if (bytes !== null) {
          indexedIds.push(cid);
          payloads.push(bytes);
        }
      }
    }

    const rawScores = this.scoreCandidates(queryCells, payloads);
    const rawMap = new Map<string, number>();
    indexedIds.forEach((cid, i) => rawMap.set(cid, rawScores[i]!));
    const base = this.config.baseline === "median" && rawScores.length > 0 ? median(rawScores) : 0;

    const candidates: Verified[] = chosen.map((cardId) => {
      const cosine = seen.get(cardId)!;
      const score = rawMap.get(cardId);
      if (score === undefined) {
        return { cardId, cosine, foundBy: EMBEDDING, votes: 0, matches: 0, inliers: 0, evidence: 0, fused: cosine, indexed: false };
      }
      const evidence = Math.max(0, score - base);
      return {
        cardId,
        cosine,
        foundBy: EMBEDDING,
        votes: 0,
        matches: this.cellsCount,
        inliers: Math.round(evidence * 1000),
        evidence,
        fused: this.fusedScore(cosine, evidence),
        indexed: true,
      };
    });
    const ms = Math.round((nowMs() - t0) * 1000) / 1000;
    return { candidates, cropKeypoints: this.cellsCount, ms };
  }

  private scoreCandidates(queryCells: Float32Array, payloads: readonly Uint8Array[]): number[] {
    const { gridH, gridW, channels, bits, channelMedian } = this.store;
    const p = this.cellsCount;
    const topK = this.topKCells;
    const out: number[] = [];

    if (bits === 1) {
      const bytesPerCell = channels >> 3;
      const qBits = new Uint8Array(p * bytesPerCell);
      for (let cell = 0; cell < p; cell++) {
        const qBase = cell * channels;
        const bBase = cell * bytesPerCell;
        for (let b = 0; b < bytesPerCell; b++) {
          let byte = 0;
          const c0 = b << 3;
          for (let k = 0; k < 8; k++) {
            const thresh = channelMedian ? channelMedian[c0 + k]! : 0;
            if (queryCells[qBase + c0 + k]! > thresh) byte |= 1 << (7 - k);
          }
          qBits[bBase + b] = byte;
        }
      }
      const halfC = channels / 2;
      const cellBest = new Float32Array(p);
      for (const cardBytes of payloads) {
        for (let cell = 0; cell < p; cell++) {
          const qb = cell * bytesPerCell;
          const nbrs = this.nbrs[cell]!;
          let minHam = channels;
          for (let ni = 0; ni < nbrs.length; ni++) {
            const cb = nbrs[ni]! * bytesPerCell;
            let ham = 0;
            for (let b = 0; b < bytesPerCell; b++) {
              ham += POPCNT_LUT[qBits[qb + b]! ^ cardBytes[cb + b]!]!;
            }
            if (ham < minHam) minHam = ham;
          }
          cellBest[cell] = 1 - minHam / halfC;
        }
        cellBest.sort();
        let sum = 0;
        for (let i = p - topK; i < p; i++) sum += cellBest[i]!;
        out.push(sum / topK);
      }
      return out;
    }

    const cellBest = new Float32Array(p);
    for (const cardBytes of payloads) {
      const cardCells = decodeSpatialCard(cardBytes, 0, gridH, gridW, channels, bits);
      for (let cell = 0; cell < p; cell++) {
        const qBase = cell * channels;
        const nbrs = this.nbrs[cell]!;
        let bestDot = -Infinity;
        for (let ni = 0; ni < nbrs.length; ni++) {
          const cBase = nbrs[ni]! * channels;
          let dot = 0;
          for (let c = 0; c < channels; c++) dot += queryCells[qBase + c]! * cardCells[cBase + c]!;
          if (dot > bestDot) bestDot = dot;
        }
        cellBest[cell] = bestDot;
      }
      cellBest.sort();
      let sum = 0;
      for (let i = p - topK; i < p; i++) sum += cellBest[i]!;
      out.push(sum / topK);
    }
    return out;
  }
}
