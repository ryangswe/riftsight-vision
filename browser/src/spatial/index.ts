// SPDX-License-Identifier: Apache-2.0
// Compact binary spatial-patch index (`spatial.bin`: `CVSPAT\0\x01`).
// In Python: cardvision/spatial/index.py, whose layout and quantization match bit for bit.

export const SPATIAL_MAGIC_PREFIX = "CVSPAT\0";
export const SPATIAL_FORMAT_VERSION = 1;
export const SPATIAL_KIND = "spatial-index";
export const DEFAULT_Q2_THRESHOLD = 0.14;

const Q2_LEVELS = new Float32Array([-3, -1, 1, 3]);

export type SpatialBits = 1 | 2 | 8;

export interface SpatialHeader {
  readonly header: Readonly<Record<string, unknown>>;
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

/** Parse and validate only the prefix + UTF-8 JSON header of a `spatial.bin` buffer.
 *  Allows HTTP 206 Range readers to inspect metadata and byte ranges without downloading payloads. */
export function parseSpatialHeader(bytes: Uint8Array): SpatialHeader {
  if (!isSpatialIndex(bytes)) throw new Error("not a spatial index: missing CVSPAT magic");
  if (bytes.byteLength < 12) throw new Error("spatial index truncated before header length");
  const version = bytes[SPATIAL_MAGIC_PREFIX.length]!;
  if (version !== SPATIAL_FORMAT_VERSION) {
    throw new Error(`unsupported spatial index format version ${version} (expected ${SPATIAL_FORMAT_VERSION})`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerLen = view.getUint32(8, true);
  const payloadOffset = 12 + headerLen;
  if (bytes.byteLength < payloadOffset) throw new Error("spatial index truncated inside header");
  let header: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(12, payloadOffset)));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("header must be a JSON object");
    header = parsed as Record<string, unknown>;
  } catch (error) {
    throw new Error(`spatial index header is not valid UTF-8 JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (header.kind !== SPATIAL_KIND) throw new Error(`spatial index kind must be "${SPATIAL_KIND}"`);
  const bits = header.bits;
  if (bits !== 1 && bits !== 2 && bits !== 8) throw new Error(`spatial index bits must be 1, 2, or 8, got ${String(bits)}`);
  const grid = header.grid;
  if (!Array.isArray(grid) || grid.length !== 2 || !grid.every((v) => typeof v === "number" && Number.isInteger(v) && v > 0)) {
    throw new Error("spatial index grid must be [height, width] positive integers");
  }
  const gridH = grid[0] as number;
  const gridW = grid[1] as number;
  const channels = header.channels;
  if (typeof channels !== "number" || !Number.isInteger(channels) || channels <= 0) {
    throw new Error("spatial index channels must be a positive integer");
  }
  const cardIds = header.cardIds;
  if (!Array.isArray(cardIds) || !cardIds.every((c) => typeof c === "string")) {
    throw new Error("spatial index cardIds must be a list of strings");
  }
  if (header.cardCount !== cardIds.length) {
    throw new Error(`spatial index cardCount ${String(header.cardCount)} != ${cardIds.length} cardIds`);
  }
  let channelMedian: Float32Array | null = null;
  if (header.channelMedian !== undefined && header.channelMedian !== null) {
    if (!Array.isArray(header.channelMedian) || header.channelMedian.length !== channels) {
      throw new Error(`spatial index channelMedian must have length ${channels}`);
    }
    channelMedian = Float32Array.from(header.channelMedian as number[]);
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
  const stride = spatialBytesPerCard(gridH, gridW, channels, bits);
  const totalBytes = payloadOffset + cardIds.length * stride;
  const threshold = typeof header.threshold === "number" && Number.isFinite(header.threshold) ? header.threshold : DEFAULT_Q2_THRESHOLD;
  const bankSha256 = typeof header.bankSha256 === "string" ? header.bankSha256 : null;
  return {
    header,
    cardIds: cardIds as string[],
    gridH,
    gridW,
    channels,
    bits,
    threshold,
    channelMedian,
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
