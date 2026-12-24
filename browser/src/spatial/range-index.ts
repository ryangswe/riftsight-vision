// SPDX-License-Identifier: Apache-2.0
// Lazy HTTP 206 Range-sliced reader for `spatial.bin` (`CVSPAT\0\x01`).
// Downloads only the small header on open (~20-40 KB), fetches top-K candidate card slices
// (`768 B/card` for 8x8x48 @ 2-bit) on demand on a physical miss, and falls back transparently
// to a full SHA-256-verified 200 OK buffer when the server does not honor Range requests.

import { readResponseBytes } from "../response-bytes.js";
import {
  isSpatialIndex,
  parseSpatialHeader,
  parseSpatialIndex,
  spatialBankMismatch,
  spatialCardByteRange,
  type SpatialBits,
  type SpatialCardStore,
  type SpatialHeader,
  type SpatialScale,
} from "./index.js";

const DEFAULT_INITIAL_PROBE_BYTES = 65_536;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_CACHE_CARDS = 512;
const MAX_COALESCE_GAP_BYTES = 256;
const MAX_SPAN_BYTES = 65_536;
const MAX_HEADER_BYTES = 8 * 1024 * 1024;

export interface LazySpatialOptions {
  fetchFn?: typeof fetch;
  sha256Hex?: (bytes: ArrayBuffer) => Promise<string>;
  /** Expected SHA-256 of the full `spatial.bin` file (verified whenever a full 200 OK response is received). */
  expectedSha256?: string;
  /** Release bank SHA-256 + card IDs to verify binding on open. */
  bankSha256?: string;
  bankIds?: readonly string[];
  /** Size of the initial Range probe in bytes (default 64 KiB, covers header for ~2,500+ cards). */
  initialProbeBytes?: number;
  /** Per-request network timeout in ms (default 15 s). */
  timeoutMs?: number;
  /** Maximum card slices cached in memory in Range mode (default 512). */
  maxCacheCards?: number;
}

async function defaultSha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Parse total file length from an HTTP Content-Range header (`bytes START-END/TOTAL`). */
function parseContentRangeTotal(header: string | null): number | null {
  if (!header) return null;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(header.trim());
  if (!match || match[3] === "*") return null;
  const total = Number.parseInt(match[3]!, 10);
  return Number.isSafeInteger(total) && total >= 0 ? total : null;
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

interface ByteSpan {
  start: number;
  end: number;
  positions: number[];
}

function coalesceSpans(index: Pick<SpatialHeader, "payloadOffset" | "stride" | "cardIds">, positions: readonly number[]): ByteSpan[] {
  const sorted = [...new Set(positions)].filter((p) => Number.isInteger(p) && p >= 0 && p < index.cardIds.length).sort((a, b) => a - b);
  const spans: ByteSpan[] = [];
  for (const pos of sorted) {
    const r = spatialCardByteRange(index, pos);
    const prev = spans[spans.length - 1];
    if (prev && r.start - prev.end <= MAX_COALESCE_GAP_BYTES && r.end - prev.start <= MAX_SPAN_BYTES) {
      prev.end = r.end;
      prev.positions.push(pos);
    } else {
      spans.push({ start: r.start, end: r.end, positions: [pos] });
    }
  }
  return spans;
}

export class LazyRangeSpatialIndex implements SpatialCardStore {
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

  private readonly url: string;
  private readonly fetchFn: typeof fetch;
  private readonly sha256Hex: (bytes: ArrayBuffer) => Promise<string>;
  private readonly expectedSha256: string | undefined;
  private readonly timeoutMs: number;
  private readonly maxCacheCards: number;
  private eagerPayload: Uint8Array | null;
  private readonly cache = new Map<number, Uint8Array>();
  private _mode: "range" | "eager";
  private _fetchedBytes: number;
  private _rangeRequests: number;

  private constructor(
    url: string,
    meta: SpatialHeader,
    eagerPayload: Uint8Array | null,
    initialBytes: number,
    initialRangeRequests: number,
    opts: {
      fetchFn: typeof fetch;
      sha256Hex: (bytes: ArrayBuffer) => Promise<string>;
      expectedSha256?: string;
      timeoutMs: number;
      maxCacheCards: number;
    },
  ) {
    this.url = url;
    this.header = meta.header;
    this.formatVersion = meta.formatVersion;
    this.scales = meta.scales;
    this.cardIds = meta.cardIds;
    this.gridH = meta.gridH;
    this.gridW = meta.gridW;
    this.channels = meta.channels;
    this.bits = meta.bits;
    this.threshold = meta.threshold;
    this.channelMedian = meta.channelMedian;
    this.stride = meta.stride;
    this.payloadOffset = meta.payloadOffset;
    this.totalBytes = meta.totalBytes;
    this.bankSha256 = meta.bankSha256;
    this.artVersions = meta.artVersions;
    this.eagerPayload = eagerPayload;
    this._mode = eagerPayload !== null ? "eager" : "range";
    this._fetchedBytes = initialBytes;
    this._rangeRequests = initialRangeRequests;
    this.fetchFn = opts.fetchFn;
    this.sha256Hex = opts.sha256Hex;
    this.expectedSha256 = opts.expectedSha256;
    this.timeoutMs = opts.timeoutMs;
    this.maxCacheCards = opts.maxCacheCards;
  }

  get mode(): "range" | "eager" {
    return this._mode;
  }

  get fetchedBytes(): number {
    return this._fetchedBytes;
  }

  get rangeRequests(): number {
    return this._rangeRequests;
  }

  get cachedCards(): number {
    return this.eagerPayload !== null ? this.cardIds.length : this.cache.size;
  }

  private async fetchRange(start: number, endExclusive: number): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetchFn(this.url, {
        credentials: "omit",
        referrerPolicy: "no-referrer",
        headers: { Range: `bytes=${start}-${endExclusive - 1}` },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private cacheCard(pos: number, slice: Uint8Array): void {
    if (this.cache.has(pos)) return;
    if (this.cache.size >= this.maxCacheCards) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(pos, slice);
  }

  private seedTrailingCardsFromProbe(probe: Uint8Array): void {
    if (probe.byteLength <= this.payloadOffset) return;
    const avail = probe.byteLength - this.payloadOffset;
    const fullCards = Math.min(this.cardIds.length, Math.floor(avail / this.stride));
    for (let pos = 0; pos < fullCards; pos++) {
      const start = this.payloadOffset + pos * this.stride;
      this.cacheCard(pos, probe.slice(start, start + this.stride));
    }
  }

  /** Open a remote `spatial.bin` by probing only its header (with transparent 200 OK fallback). */
  static async open(url: string | URL, options: LazySpatialOptions = {}): Promise<LazyRangeSpatialIndex> {
    const href = typeof url === "string" ? url : url.href;
    const fetchFn = options.fetchFn ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
    const sha256Hex = options.sha256Hex ?? defaultSha256Hex;
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const initialProbeBytes = Math.max(4096, options.initialProbeBytes ?? DEFAULT_INITIAL_PROBE_BYTES);
    const maxCacheCards = Math.max(16, options.maxCacheCards ?? DEFAULT_MAX_CACHE_CARDS);

    const requestSpan = async (start: number, endExclusive: number): Promise<Response> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        return await fetchFn(href, {
          credentials: "omit",
          referrerPolicy: "no-referrer",
          headers: { Range: `bytes=${start}-${endExclusive - 1}` },
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
    };

    const firstRes = await requestSpan(0, initialProbeBytes);
    if (!firstRes.ok && firstRes.status !== 206) {
      throw new Error(`spatial index fetch failed with HTTP ${firstRes.status}`);
    }
    const firstBuf = await readResponseBytes(firstRes);
    const firstBytes = new Uint8Array(firstBuf);

    // Server ignored Range and returned the full file (200 OK): verify SHA-256 and parse eagerly.
    if (firstRes.status === 200) {
      if (options.expectedSha256 !== undefined) {
        const actual = await sha256Hex(firstBuf);
        if (actual !== options.expectedSha256) {
          throw new Error(`spatial index SHA-256 mismatch (expected ${options.expectedSha256.slice(0, 12)}, got ${actual.slice(0, 12)})`);
        }
      }
      const parsed = parseSpatialIndex(firstBytes);
      if (options.bankSha256 !== undefined) {
        const problem = spatialBankMismatch(parsed, options.bankSha256, options.bankIds ?? []);
        if (problem) throw new Error(problem);
      }
      return new LazyRangeSpatialIndex(href, parsed, parsed.payload, firstBytes.byteLength, 0, {
        fetchFn,
        sha256Hex,
        expectedSha256: options.expectedSha256,
        timeoutMs,
        maxCacheCards,
      });
    }

    if (firstRes.status !== 206) {
      throw new Error(`spatial index expected HTTP 206 or 200, got ${firstRes.status}`);
    }

    if (!isSpatialIndex(firstBytes) || firstBytes.byteLength < 12) {
      throw new Error("spatial index initial probe truncated or invalid magic");
    }
    const headerLen = new DataView(firstBytes.buffer, firstBytes.byteOffset, firstBytes.byteLength).getUint32(8, true);
    if (headerLen > MAX_HEADER_BYTES) {
      throw new Error(`spatial index header length ${headerLen} exceeds limit`);
    }
    const payloadOffset = 12 + headerLen;
    let headerChunk = firstBytes;
    let fetched = firstBytes.byteLength;
    let rangeReqs = 1;

    if (headerChunk.byteLength < payloadOffset) {
      const restRes = await requestSpan(headerChunk.byteLength, payloadOffset);
      if (restRes.status !== 206 && restRes.status !== 200) {
        throw new Error(`spatial index header continuation failed with HTTP ${restRes.status}`);
      }
      const restBuf = await readResponseBytes(restRes);
      const restBytes = new Uint8Array(restBuf);
      fetched += restBytes.byteLength;
      if (restRes.status === 200) {
        if (options.expectedSha256 !== undefined) {
          const actual = await sha256Hex(restBuf);
          if (actual !== options.expectedSha256) throw new Error("spatial index SHA-256 mismatch");
        }
        const parsed = parseSpatialIndex(restBytes);
        if (options.bankSha256 !== undefined) {
          const problem = spatialBankMismatch(parsed, options.bankSha256, options.bankIds ?? []);
          if (problem) throw new Error(problem);
        }
        return new LazyRangeSpatialIndex(href, parsed, parsed.payload, fetched, rangeReqs, {
          fetchFn,
          sha256Hex,
          expectedSha256: options.expectedSha256,
          timeoutMs,
          maxCacheCards,
        });
      }
      rangeReqs += 1;
      headerChunk = concatBytes(headerChunk, restBytes);
    }

    const meta = parseSpatialHeader(headerChunk);
    const totalFromServer = parseContentRangeTotal(firstRes.headers?.get?.("content-range") ?? null);
    if (totalFromServer !== null && totalFromServer !== meta.totalBytes) {
      throw new Error(`spatial index Content-Range total ${totalFromServer} != expected ${meta.totalBytes}`);
    }
    if (options.bankSha256 !== undefined) {
      const problem = spatialBankMismatch(meta, options.bankSha256, options.bankIds ?? []);
      if (problem) throw new Error(problem);
    }

    // If the entire file fit inside the initial probe, promote immediately to eager mode.
    if (headerChunk.byteLength === meta.totalBytes) {
      if (options.expectedSha256 !== undefined) {
        const fullBuf = headerChunk.buffer.slice(headerChunk.byteOffset, headerChunk.byteOffset + headerChunk.byteLength) as ArrayBuffer;
        const actual = await sha256Hex(fullBuf);
        if (actual !== options.expectedSha256) throw new Error("spatial index SHA-256 mismatch");
      }
      const parsed = parseSpatialIndex(headerChunk);
      return new LazyRangeSpatialIndex(href, parsed, parsed.payload, fetched, rangeReqs, {
        fetchFn,
        sha256Hex,
        expectedSha256: options.expectedSha256,
        timeoutMs,
        maxCacheCards,
      });
    }

    const index = new LazyRangeSpatialIndex(href, meta, null, fetched, rangeReqs, {
      fetchFn,
      sha256Hex,
      expectedSha256: options.expectedSha256,
      timeoutMs,
      maxCacheCards,
    });
    index.seedTrailingCardsFromProbe(headerChunk);
    return index;
  }

  async ensurePositions(positions: readonly number[]): Promise<void> {
    if (this.eagerPayload !== null) return;
    const missing = positions.filter((p) => Number.isInteger(p) && p >= 0 && p < this.cardIds.length && !this.cache.has(p));
    if (missing.length === 0) return;

    const spans = coalesceSpans(this, missing);
    await Promise.all(
      spans.map(async (span) => {
        if (this.eagerPayload !== null) return;
        const res = await this.fetchRange(span.start, span.end);
        if (res.status === 200) {
          const fullBuf = await readResponseBytes(res);
          this._fetchedBytes += fullBuf.byteLength;
          if (this.expectedSha256 !== undefined) {
            const actual = await this.sha256Hex(fullBuf);
            if (actual !== this.expectedSha256) throw new Error("spatial index SHA-256 mismatch on 200 fallback");
          }
          const parsed = parseSpatialIndex(new Uint8Array(fullBuf));
          this.eagerPayload = parsed.payload;
          this._mode = "eager";
          return;
        }
        if (res.status !== 206) {
          throw new Error(`spatial index Range fetch failed with HTTP ${res.status}`);
        }
        const buf = await readResponseBytes(res);
        const bytes = new Uint8Array(buf);
        const expectedLen = span.end - span.start;
        if (bytes.byteLength !== expectedLen) {
          throw new Error(`spatial index Range fetch returned ${bytes.byteLength} bytes, expected ${expectedLen}`);
        }
        this._fetchedBytes += bytes.byteLength;
        this._rangeRequests += 1;
        for (const pos of span.positions) {
          const r = spatialCardByteRange(this, pos);
          const rel = r.start - span.start;
          this.cacheCard(pos, bytes.slice(rel, rel + this.stride));
        }
      }),
    );
  }

  cardPayload(position: number): Uint8Array | null {
    if (!Number.isInteger(position) || position < 0 || position >= this.cardIds.length) return null;
    if (this.eagerPayload !== null) {
      const start = position * this.stride;
      return this.eagerPayload.subarray(start, start + this.stride);
    }
    return this.cache.get(position) ?? null;
  }
}
