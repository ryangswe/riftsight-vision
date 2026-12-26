// SPDX-License-Identifier: Apache-2.0
// Compact binary spatial-patch index (`spatial.bin`: `CVSPAT\0\x01` and multi-scale `CVSPAT\0\x02`).
// In Python: cardvision/spatial/index.py, whose layout and quantization match bit for bit.

export const SPATIAL_MAGIC_PREFIX = "CVSPAT\0";
export const SPATIAL_FORMAT_VERSION = 1;
export const SPATIAL_FORMAT_VERSION_V2 = 2;
export const SPATIAL_KIND = "spatial-index";
export const DEFAULT_Q2_THRESHOLD = 0.14;

/** Pre-allocation bounds preventing untrusted spatial headers from triggering huge allocations. */
export const MAX_SPATIAL_HEADER_BYTES = 16 * 1024 * 1024;
export const MAX_SPATIAL_CARDS = 250_000;
export const MAX_SPATIAL_SCALES = 8;
export const MAX_SPATIAL_GRID_SIDE = 64;
export const MAX_SPATIAL_CHANNELS = 4096;
export const MAX_SPATIAL_STRIDE = 1024 * 1024;
export const MAX_SPATIAL_TOTAL_BYTES = 512 * 1024 * 1024;

const Q2_LEVELS = new Float32Array([-3, -1, 1, 3]);

export type SpatialBits = 1 | 2 | 8;

export interface SpatialScale {
  readonly gridH: number;
  readonly gridW: number;
  readonly channels: number;
  readonly bits: SpatialBits;
  readonly threshold: number;
  readonly weight: number;
  readonly channelMedian: Float32Array | null;
  /** Byte offset of this scale inside one card's contiguous payload record. */
  readonly offset: number;
  /** Byte size of this scale for one card. */
  readonly stride: number;
}

export interface SpatialHeader {
  readonly header: Readonly<Record<string, unknown>>;
  readonly formatVersion: 1 | 2;
  readonly scales: readonly SpatialScale[];
  readonly cardIds: readonly string[];
  readonly gridH: number;
  readonly gridW: number;
  readonly channels: number;
  readonly bits: SpatialBits;
  readonly threshold: number;
  readonly channelMedian: Float32Array | null;
  readonly stride: number;
  readonly payloadOffset: number;
  readonly totalBytes: number;
  readonly bankSha256: string | null;
  readonly artVersions: ReadonlyMap<string, string>;
}

export interface SpatialIndex extends SpatialHeader {
  readonly payload: Uint8Array;
}

/** Synchronous or lazy-async provider of per-card quantized spatial payloads. */
export interface SpatialCardStore extends SpatialHeader {
  /** Ensure the requested card positions are loaded locally (no-op for eager indices;
   *  HTTP 206 Range fetch for `LazyRangeSpatialIndex`). */
  ensurePositions?(positions: readonly number[]): Promise<void>;
  /** Raw quantized card payload (`stride` bytes) for `position`, or null if not loaded. */
  cardPayload(position: number): Uint8Array | null;
}

/** Wrap an eager `SpatialIndex` as a `SpatialCardStore` with zero payload copies. */
export function eagerSpatialStore(index: SpatialIndex): SpatialCardStore {
  return {
    ...index,
    cardPayload(position: number): Uint8Array | null {
      if (!Number.isInteger(position) || position < 0 || position >= index.cardIds.length) return null;
      const start = position * index.stride;
      return index.payload.subarray(start, start + index.stride);
    },
  };
}

/** Whether a spatial index header matches the release's bank (`bankSha256` and card IDs).
 *  Returns a human-readable mismatch reason, or null when compatible. */
export function spatialBankMismatch(
  header: Pick<SpatialHeader, "bankSha256" | "cardIds">,
  bankSha256: string,
  bankIds: readonly string[],
): string | null {
  if (header.bankSha256 !== null && header.bankSha256 !== bankSha256) {
    return `spatial index bankSha256 ${header.bankSha256.slice(0, 12)} does not match bank ${bankSha256.slice(0, 12)}`;
  }
  const indexSet = new Set(header.cardIds);
  let covered = 0;
  for (const id of bankIds) if (indexSet.has(id)) covered += 1;
  if (bankIds.length > 0 && covered === 0) {
    return "spatial index shares no card ids with the release bank";
  }
  return null;
}

/** Whether a spatial index header is compatible with a recognizer's `[C, H, W]` spatial output.
 *  - v1 (`CVSPAT\0\x01`): requires exact `[C, H, W]` equality.
 *  - v2 (`CVSPAT\0\x02`): every scale must match `C` and evenly divide `[H, W]` (matching `poolSpatialCells`).
 *  Returns a human-readable mismatch reason, or null when compatible. */
export function spatialShapeMismatch(
  header: Pick<SpatialHeader, "formatVersion" | "scales" | "channels" | "gridH" | "gridW">,
  shape: readonly [number, number, number],
): string | null {
  const [c, h, w] = shape;
  if (header.formatVersion === SPATIAL_FORMAT_VERSION) {
    if (c !== header.channels || h !== header.gridH || w !== header.gridW) {
      return `spatial index shape [${header.channels}, ${header.gridH}, ${header.gridW}] != recognizer [${shape.join(", ")}]`;
    }
    return null;
  }
  for (const sc of header.scales) {
    if (sc.channels !== c || h < sc.gridH || w < sc.gridW || h % sc.gridH !== 0 || w % sc.gridW !== 0) {
      return `spatial index scale [${sc.channels}, ${sc.gridH}, ${sc.gridW}] is incompatible with recognizer [${shape.join(", ")}]`;
    }
  }
  return null;
}

/** Whether `bytes` begins with the `CVSPAT\0` spatial-index magic. */
export function isSpatialIndex(bytes: Uint8Array): boolean {
  if (bytes.byteLength < SPATIAL_MAGIC_PREFIX.length) return false;
  for (let i = 0; i < SPATIAL_MAGIC_PREFIX.length; i++) {
    if (bytes[i] !== SPATIAL_MAGIC_PREFIX.charCodeAt(i)) return false;
  }
  return true;
}

/** Exact byte stride of one card payload. */
export function spatialBytesPerCard(gridH: number, gridW: number, channels: number, bits: SpatialBits): number {
  const totalVals = gridH * gridW * channels;
  if ((totalVals * bits) % 8 !== 0) {
    throw new Error(`spatial grid ${gridH}x${gridW}x${channels} at ${bits} bits is not byte-aligned`);
  }
  return (totalVals * bits) / 8;
}

/** Inclusive-start, exclusive-end byte range in the `spatial.bin` file for HTTP Range fetches. */
export function spatialCardByteRange(
  index: Pick<SpatialIndex, "payloadOffset" | "stride" | "cardIds">,
  position: number,
): { start: number; end: number } {
  if (!Number.isInteger(position) || position < 0 || position >= index.cardIds.length) {
    throw new RangeError(`spatial card position ${position} out of range (0..${index.cardIds.length - 1})`);
  }
  const start = index.payloadOffset + position * index.stride;
  return { start, end: start + index.stride };
}

/** Convert `[C, H, W]` spatial features (starting at `offset`) into L2-normalized `[H*W, C]` cells. */
export function normalizeSpatialChw(
  chw: Float32Array,
  channels: number,
  gridH: number,
  gridW: number,
  offset = 0,
): Float32Array {
  const cells = gridH * gridW;
  const out = new Float32Array(cells * channels);
  for (let p = 0; p < cells; p++) {
    let sumSq = 0;
    const base = p * channels;
    for (let c = 0; c < channels; c++) {
      const v = chw[offset + c * cells + p]!;
      out[base + c] = v;
      sumSq += v * v;
    }
    const inv = 1 / Math.max(Math.sqrt(sumSq), 1e-8);
    for (let c = 0; c < channels; c++) out[base + c] = out[base + c]! * inv;
  }
  return out;
}

/** Average-pool L2-normalized `[srcH*srcW, channels]` cells to `[dstH*dstW, channels]` unit cells.
 *  Matches Python `cardvision.spatial.index.pool_spatial_cells`. */
export function poolSpatialCells(
  cells: Float32Array,
  srcH: number,
  srcW: number,
  dstH: number,
  dstW: number,
  channels: number,
): Float32Array {
  if (srcH === dstH && srcW === dstW) return cells;
  if (dstH <= 0 || dstW <= 0 || srcH % dstH !== 0 || srcW % dstW !== 0) {
    throw new Error(`cannot pool spatial grid ${srcH}x${srcW} evenly to ${dstH}x${dstW}`);
  }
  const stepH = srcH / dstH;
  const stepW = srcW / dstW;
  const invCount = 1 / (stepH * stepW);
  const out = new Float32Array(dstH * dstW * channels);
  for (let dr = 0; dr < dstH; dr++) {
    for (let dc = 0; dc < dstW; dc++) {
      const dstBase = (dr * dstW + dc) * channels;
      for (let sr = dr * stepH; sr < (dr + 1) * stepH; sr++) {
        for (let sc = dc * stepW; sc < (dc + 1) * stepW; sc++) {
          const srcBase = (sr * srcW + sc) * channels;
          for (let c = 0; c < channels; c++) {
            out[dstBase + c] = Math.fround(out[dstBase + c]! + cells[srcBase + c]!);
          }
        }
      }
      let sumSq = 0;
      for (let c = 0; c < channels; c++) {
        const v = Math.fround(out[dstBase + c]! * invCount);
        out[dstBase + c] = v;
        sumSq += v * v;
      }
      const inv = 1 / Math.max(Math.sqrt(sumSq), 1e-8);
      for (let c = 0; c < channels; c++) out[dstBase + c] = out[dstBase + c]! * inv;
    }
  }
  return out;
}

/** Decode one quantized card payload into L2-normalized `[H*W, C]` float32 cells. */
export function decodeSpatialCard(
  payload: Uint8Array,
  offset: number,
  gridH: number,
  gridW: number,
  channels: number,
  bits: SpatialBits,
): Float32Array {
  const cells = gridH * gridW;
  const stride = spatialBytesPerCard(gridH, gridW, channels, bits);
  if (offset < 0 || offset + stride > payload.byteLength) {
    throw new RangeError(`spatial card payload truncated at offset ${offset} (need ${stride} bytes)`);
  }
  const out = new Float32Array(cells * channels);
  if (bits === 2) {
    const bytesPerCell = channels >> 2;
    let src = offset;
    for (let p = 0; p < cells; p++) {
      const dstBase = p * channels;
      let sumSq = 0;
      for (let b = 0; b < bytesPerCell; b++) {
        const packed = payload[src++]!;
        const v0 = Q2_LEVELS[packed & 3]!;
        const v1 = Q2_LEVELS[(packed >> 2) & 3]!;
        const v2 = Q2_LEVELS[(packed >> 4) & 3]!;
        const v3 = Q2_LEVELS[(packed >> 6) & 3]!;
        const d = dstBase + (b << 2);
        out[d] = v0;
        out[d + 1] = v1;
        out[d + 2] = v2;
        out[d + 3] = v3;
        sumSq += v0 * v0 + v1 * v1 + v2 * v2 + v3 * v3;
      }
      const inv = 1 / Math.max(Math.sqrt(sumSq), 1e-8);
      for (let c = 0; c < channels; c++) out[dstBase + c] = out[dstBase + c]! * inv;
    }
    return out;
  }
  if (bits === 1) {
    const bytesPerCell = channels >> 3;
    const inv = 1 / Math.sqrt(channels);
    let src = offset;
    for (let p = 0; p < cells; p++) {
      const dstBase = p * channels;
      for (let b = 0; b < bytesPerCell; b++) {
        const packed = payload[src++]!;
        const d = dstBase + (b << 3);
        for (let k = 0; k < 8; k++) {
          out[d + k] = (packed & (1 << (7 - k))) !== 0 ? inv : -inv;
        }
      }
    }
    return out;
  }
  // bits === 8 (signed int8)
  const signed = new Int8Array(payload.buffer, payload.byteOffset + offset, cells * channels);
  for (let p = 0; p < cells; p++) {
    const base = p * channels;
    let sumSq = 0;
    for (let c = 0; c < channels; c++) {
      const v = signed[base + c]!;
      out[base + c] = v;
      sumSq += v * v;
    }
    const inv = 1 / Math.max(Math.sqrt(sumSq), 1e-8);
    for (let c = 0; c < channels; c++) out[base + c] = out[base + c]! * inv;
  }
  return out;
}

function parseScaleEntry(raw: unknown, offset: number): SpatialScale {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("spatial index v2 scale entry must be an object");
  }
  const obj = raw as Record<string, unknown>;
  const bits = obj.bits;
  if (bits !== 1 && bits !== 2 && bits !== 8) {
    throw new Error(`spatial index scale bits must be 1, 2, or 8, got ${String(bits)}`);
  }
  const grid = obj.grid;
  if (!Array.isArray(grid) || grid.length !== 2 || !grid.every((v) => typeof v === "number" && Number.isInteger(v) && v > 0)) {
    throw new Error("spatial index scale grid must be [height, width] positive integers");
  }
  const gridH = grid[0] as number;
  const gridW = grid[1] as number;
  if (gridH > MAX_SPATIAL_GRID_SIDE || gridW > MAX_SPATIAL_GRID_SIDE) {
    throw new Error(`spatial index scale grid ${gridH}x${gridW} exceeds maximum ${MAX_SPATIAL_GRID_SIDE}x${MAX_SPATIAL_GRID_SIDE}`);
  }
  const channels = obj.channels;
  if (typeof channels !== "number" || !Number.isInteger(channels) || channels <= 0 || channels > MAX_SPATIAL_CHANNELS) {
    throw new Error(`spatial index scale channels must be an integer in 1..${MAX_SPATIAL_CHANNELS}`);
  }
  const weight = obj.weight === undefined ? 1 : obj.weight;
  if (typeof weight !== "number" || !Number.isFinite(weight) || weight <= 0) {
    throw new Error(`spatial index scale weight must be a positive finite number, got ${String(weight)}`);
  }
  let channelMedian: Float32Array | null = null;
  if (obj.channelMedian !== undefined && obj.channelMedian !== null) {
    if (
      !Array.isArray(obj.channelMedian) ||
      obj.channelMedian.length !== channels ||
      !obj.channelMedian.every((v) => typeof v === "number" && Number.isFinite(v))
    ) {
      throw new Error(`spatial index scale channelMedian must be ${channels} finite numbers`);
    }
    channelMedian = Float32Array.from(obj.channelMedian as number[]);
  }
  const threshold = typeof obj.threshold === "number" && Number.isFinite(obj.threshold) ? obj.threshold : DEFAULT_Q2_THRESHOLD;
  const stride = spatialBytesPerCard(gridH, gridW, channels, bits);
  if (stride > MAX_SPATIAL_STRIDE) {
    throw new Error(`spatial index scale stride ${stride} exceeds maximum ${MAX_SPATIAL_STRIDE}`);
  }
  return { gridH, gridW, channels, bits, threshold, weight, channelMedian, offset, stride };
}

/** Parse and validate only the prefix + UTF-8 JSON header of a `spatial.bin` buffer (v1 or v2).
 *  Allows HTTP 206 Range readers to inspect metadata and byte ranges without downloading payloads. */
export function parseSpatialHeader(bytes: Uint8Array): SpatialHeader {
  if (!isSpatialIndex(bytes)) throw new Error("not a spatial index: missing CVSPAT magic");
  if (bytes.byteLength < 12) throw new Error("spatial index truncated before header length");
  const version = bytes[SPATIAL_MAGIC_PREFIX.length]!;
  if (version !== SPATIAL_FORMAT_VERSION && version !== SPATIAL_FORMAT_VERSION_V2) {
    throw new Error(`unsupported spatial index format version ${version} (expected ${SPATIAL_FORMAT_VERSION} or ${SPATIAL_FORMAT_VERSION_V2})`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerLen = view.getUint32(8, true);
  if (headerLen > MAX_SPATIAL_HEADER_BYTES) {
    throw new Error(`spatial index header length ${headerLen} exceeds maximum ${MAX_SPATIAL_HEADER_BYTES}`);
  }
  const payloadOffset = 12 + headerLen;
  if (headerLen > bytes.byteLength - 12) throw new Error("spatial index truncated inside header");
  let header: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(12, payloadOffset)));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("header must be a JSON object");
    header = parsed as Record<string, unknown>;
  } catch (error) {
    throw new Error(`spatial index header is not valid UTF-8 JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (header.kind !== SPATIAL_KIND) throw new Error(`spatial index kind must be "${SPATIAL_KIND}"`);
  const cardIds = header.cardIds;
  if (!Array.isArray(cardIds) || !cardIds.every((c) => typeof c === "string")) {
    throw new Error("spatial index cardIds must be a list of strings");
  }
  if (cardIds.length > MAX_SPATIAL_CARDS) {
    throw new Error(`spatial index has ${cardIds.length} cards, exceeding maximum ${MAX_SPATIAL_CARDS}`);
  }
  if (header.cardCount !== cardIds.length) {
    throw new Error(`spatial index cardCount ${String(header.cardCount)} != ${cardIds.length} cardIds`);
  }
  const artVersions = new Map<string, string>();
  if (header.artVs !== undefined) {
    if (!Array.isArray(header.artVs) || header.artVs.length !== cardIds.length) {
      throw new Error("spatial index artVs must match cardIds length");
    }
    for (let i = 0; i < cardIds.length; i++) {
      const av = header.artVs[i];
      if (typeof av === "string") artVersions.set(cardIds[i] as string, av);
    }
  }

  const scales: SpatialScale[] = [];
  if (version === SPATIAL_FORMAT_VERSION) {
    const bits = header.bits;
    if (bits !== 1 && bits !== 2 && bits !== 8) throw new Error(`spatial index bits must be 1, 2, or 8, got ${String(bits)}`);
    const grid = header.grid;
    if (!Array.isArray(grid) || grid.length !== 2 || !grid.every((v) => typeof v === "number" && Number.isInteger(v) && v > 0)) {
      throw new Error("spatial index grid must be [height, width] positive integers");
    }
    const gridH = grid[0] as number;
    const gridW = grid[1] as number;
    if (gridH > MAX_SPATIAL_GRID_SIDE || gridW > MAX_SPATIAL_GRID_SIDE) {
      throw new Error(`spatial index grid ${gridH}x${gridW} exceeds maximum ${MAX_SPATIAL_GRID_SIDE}x${MAX_SPATIAL_GRID_SIDE}`);
    }
    const channels = header.channels;
    if (typeof channels !== "number" || !Number.isInteger(channels) || channels <= 0 || channels > MAX_SPATIAL_CHANNELS) {
      throw new Error(`spatial index channels must be an integer in 1..${MAX_SPATIAL_CHANNELS}`);
    }
    let channelMedian: Float32Array | null = null;
    if (header.channelMedian !== undefined && header.channelMedian !== null) {
      if (
        !Array.isArray(header.channelMedian) ||
        header.channelMedian.length !== channels ||
        !header.channelMedian.every((v) => typeof v === "number" && Number.isFinite(v))
      ) {
        throw new Error(`spatial index channelMedian must be ${channels} finite numbers`);
      }
      channelMedian = Float32Array.from(header.channelMedian as number[]);
    }
    const threshold = typeof header.threshold === "number" && Number.isFinite(header.threshold) ? header.threshold : DEFAULT_Q2_THRESHOLD;
    const strideS = spatialBytesPerCard(gridH, gridW, channels, bits);
    if (strideS > MAX_SPATIAL_STRIDE) {
      throw new Error(`spatial index stride ${strideS} exceeds maximum ${MAX_SPATIAL_STRIDE}`);
    }
    scales.push({ gridH, gridW, channels, bits, threshold, weight: 1, channelMedian, offset: 0, stride: strideS });
  } else {
    const rawScales = header.scales;
    if (!Array.isArray(rawScales) || rawScales.length === 0 || rawScales.length > MAX_SPATIAL_SCALES) {
      throw new Error(`spatial index v2 header needs 1..${MAX_SPATIAL_SCALES} scales`);
    }
    let off = 0;
    for (const rawSc of rawScales) {
      const sc = parseScaleEntry(rawSc, off);
      scales.push(sc);
      off += sc.stride;
    }
  }

  const stride = scales.reduce((sum, sc) => sum + sc.stride, 0);
  if (stride > MAX_SPATIAL_STRIDE) {
    throw new Error(`spatial index stride ${stride} exceeds maximum ${MAX_SPATIAL_STRIDE}`);
  }
  const totalBytes = payloadOffset + cardIds.length * stride;
  if (!Number.isSafeInteger(totalBytes) || totalBytes > MAX_SPATIAL_TOTAL_BYTES) {
    throw new Error(`spatial index totalBytes ${totalBytes} exceeds maximum ${MAX_SPATIAL_TOTAL_BYTES}`);
  }
  const bankSha256 = typeof header.bankSha256 === "string" ? header.bankSha256 : null;
  const primary = scales[scales.length - 1]!;
  return {
    header,
    formatVersion: version,
    scales,
    cardIds: cardIds as string[],
    gridH: primary.gridH,
    gridW: primary.gridW,
    channels: primary.channels,
    bits: primary.bits,
    threshold: primary.threshold,
    channelMedian: primary.channelMedian,
    stride,
    payloadOffset,
    totalBytes,
    bankSha256,
    artVersions,
  };
}

/** Parse and validate a complete `spatial.bin` binary buffer. */
export function parseSpatialIndex(bytes: Uint8Array): SpatialIndex {
  const meta = parseSpatialHeader(bytes);
  const payload = bytes.subarray(meta.payloadOffset);
  const expected = meta.cardIds.length * meta.stride;
  if (payload.byteLength !== expected) {
    throw new Error(`spatial index payload has ${payload.byteLength} bytes, expected ${expected}`);
  }
  return { ...meta, payload };
}
