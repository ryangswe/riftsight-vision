// SPDX-License-Identifier: Apache-2.0
// Parity test suite for TabletopCV Game Pack v1 (`browser/src/pack.ts` vs `tests/fixtures/packs/cases.json`),
// streaming HTTPS fetch verification, binary parser allocation-bomb hardening, and `recognizeImage()`.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { MAX_BANK_HEADER_BYTES, parseBankBinary, type EmbeddingBank } from "../src/bank.js";
import type { Candidate } from "../src/boxes.js";
import type { Frame, FrameDetector } from "../src/detector/detector.js";
import type { BatchEmbedder } from "../src/embedder.js";
import { FRAME_EVIDENCE_SCHEMA_VERSION } from "../src/frame-evidence.js";
import { recognizeImage, type LoadedRelease } from "../src/load.js";
import {
  clampPackAccept,
  fetchVerifiedPackBytes,
  matchStreamTitle,
  PACK_ACCEPT_BOUNDS,
  PACK_LIMITS,
  packOrigins,
  validatePackBankBytes,
  validatePackCatalog,
  validatePackManifest,
  validatePackSpatialBytes,
  type PackIssue,
  type PackManifestV1,
} from "../src/pack.js";
import { Pipeline } from "../src/pipeline.js";
import { MAX_SPATIAL_HEADER_BYTES, parseSpatialHeader } from "../src/spatial/index.js";

const CASES_PATH = fileURLToPath(new URL("../../tests/fixtures/packs/cases.json", import.meta.url));

function sha256HexSync(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function encodeFp16OneZero(dim: number): Uint8Array {
  // IEEE 754 fp16 1.0 = 0x3c00 little-endian -> [0x00, 0x3c]
  const out = new Uint8Array(dim * 2);
  out[0] = 0x00;
  out[1] = 0x3c;
  return out;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function u32le(n: number): Uint8Array {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setUint32(0, n, true);
  return new Uint8Array(buf);
}

interface RawCase {
  id: string;
  expect: "valid" | "invalid";
  expectedMode?: "local" | "remote";
  expectedErrorCode?: string;
  base?: string;
  options?: { modelProfile?: string; expectedPackId?: string; reservedPackIds?: string[] };
  manifest?: Record<string, unknown>;
  patch?: Record<string, unknown>;
  catalog?: { game: string; locale: string; cards: Array<{ id: string; name: string; art: string | null }> };
  catalogPatch?: Record<string, unknown>;
  bankSpec?: { format: "bin" | "json"; dim: number; model: string; preprocessing: string; cardIds: string[] };
  bankPatch?: Record<string, unknown>;
  spatialSpec?: { cardIds: string[]; grid: [number, number]; channels: number; bits: 1 | 2 | 8; bindBankSha256?: boolean };
  spatialPatch?: Record<string, unknown>;
  duplicateBank?: boolean;
}

function buildBankBytes(spec: NonNullable<RawCase["bankSpec"]>, patch: Record<string, unknown>): Uint8Array {
  const enc = new TextEncoder();
  const magic = new Uint8Array([0x43, 0x56, 0x42, 0x41, 0x4e, 0x4b, 0x00, 0x01]);
  if (patch.rawBomb === "huge-header-len") {
    return concatBytes(magic, u32le(0x7fffffff), enc.encode("{}"));
  }
  if (patch.rawBomb === "huge-dim-count") {
    const hdr = enc.encode(
      JSON.stringify({
        kind: "embedding-bank",
        version: 1,
        model: spec.model,
        dim: 999_999,
        preprocessing: spec.preprocessing,
        dtype: "fp16",
        entryCount: spec.cardIds.length,
        cardIds: spec.cardIds,
      }),
    );
    return concatBytes(magic, u32le(hdr.byteLength), hdr, new Uint8Array(16));
  }

  const row = encodeFp16OneZero(spec.dim);
  if (spec.format === "json") {
    const vecB64 = Buffer.from(row).toString("base64");
    return enc.encode(
      JSON.stringify({
        kind: "embedding-bank",
        version: 1,
        model: spec.model,
        dim: spec.dim,
        preprocessing: spec.preprocessing,
        dtype: "fp16",
        entryCount: spec.cardIds.length,
        entries: spec.cardIds.map((cardId) => ({ cardId, vec: vecB64 })),
      }),
    );
  }
  const hdr = enc.encode(
    JSON.stringify({
      kind: "embedding-bank",
      version: 1,
      model: spec.model,
      dim: spec.dim,
      preprocessing: spec.preprocessing,
      dtype: "fp16",
      entryCount: spec.cardIds.length,
      cardIds: spec.cardIds,
    }),
  );
  const payload = new Uint8Array(spec.cardIds.length * row.byteLength);
  for (let i = 0; i < spec.cardIds.length; i += 1) payload.set(row, i * row.byteLength);
  return concatBytes(magic, u32le(hdr.byteLength), hdr, payload);
}

function buildSpatialBytes(
  spec: NonNullable<RawCase["spatialSpec"]>,
  bankSha256: string,
  patch: Record<string, unknown>,
): Uint8Array {
  const enc = new TextEncoder();
  const magic = new Uint8Array([0x43, 0x56, 0x53, 0x50, 0x41, 0x54, 0x00, 0x01]);
  if (patch.rawBomb === "huge-header-len") {
    return concatBytes(magic, u32le(0x7fffffff), enc.encode("{}"));
  }
  if (patch.rawBomb === "huge-grid-channels") {
    const hdr = enc.encode(
      JSON.stringify({
        kind: "spatial-index",
        version: 1,
        grid: [512, 512],
        channels: 8192,
        bits: 2,
        cardCount: spec.cardIds.length,
        cardIds: spec.cardIds,
        bankSha256,
      }),
    );
    return concatBytes(magic, u32le(hdr.byteLength), hdr, new Uint8Array(16));
  }
  const [gridH, gridW] = spec.grid;
  const stride = (gridH * gridW * spec.channels * spec.bits) / 8;
  const hdrObj: Record<string, unknown> = {
    kind: "spatial-index",
    version: 1,
    grid: spec.grid,
    channels: spec.channels,
    bits: spec.bits,
    layer: "patch_tokens",
    cardCount: spec.cardIds.length,
    cardIds: spec.cardIds,
  };
  if (patch.wrongBankSha256) hdrObj.bankSha256 = "0".repeat(64);
  else if (spec.bindBankSha256) hdrObj.bankSha256 = bankSha256;
  const hdr = enc.encode(JSON.stringify(hdrObj));
  const payload = new Uint8Array(spec.cardIds.length * stride);
  return concatBytes(magic, u32le(hdr.byteLength), hdr, payload);
}

function materializeCases(): Array<{
  id: string;
  expect: "valid" | "invalid";
  expectedMode?: "local" | "remote";
  expectedErrorCode?: string;
  options: NonNullable<RawCase["options"]>;
  manifest: Record<string, unknown>;
  catalogBytes: Uint8Array;
  bankBytes: Uint8Array;
  spatialBytes: Uint8Array | null;
}> {
  const parsed = JSON.parse(readFileSync(CASES_PATH, "utf-8")) as { cases: RawCase[] };
  const byId = new Map(parsed.cases.map((c) => [c.id, c]));
  const enc = new TextEncoder();

  return parsed.cases.map((rawCase) => {
    const merged: RawCase = rawCase.base
      ? {
          ...structuredClone(byId.get(rawCase.base)!),
          ...structuredClone(rawCase),
        }
      : structuredClone(rawCase);
    const manifest = structuredClone(
      rawCase.base ? byId.get(rawCase.base)!.manifest! : rawCase.manifest!,
    );
    if (rawCase.patch) Object.assign(manifest, structuredClone(rawCase.patch));
    const catDoc = structuredClone(merged.catalog!);
    const catPatch = rawCase.catalogPatch ?? {};
    if (typeof catPatch.overrideCardName === "string") {
      catDoc.cards[0]!.name = catPatch.overrideCardName;
    }
    const catalogBytes = enc.encode(JSON.stringify(catDoc));
    const catSha = sha256HexSync(catalogBytes);

    const bankPatch = rawCase.bankPatch ?? {};
    const bankBytes = buildBankBytes(merged.bankSpec!, bankPatch);
    const bankSha = sha256HexSync(bankBytes);

    let spatialBytes: Uint8Array | null = null;
    let spatialSha: string | null = null;
    if (merged.spatialSpec) {
      spatialBytes = buildSpatialBytes(merged.spatialSpec, bankSha, rawCase.spatialPatch ?? {});
      spatialSha = sha256HexSync(spatialBytes);
    }

    const catRef = manifest.catalog as Record<string, unknown>;
    if (catRef.sha256 === "<AUTO_CATALOG_SHA256>") catRef.sha256 = catPatch.tamperSha256 ? "f".repeat(64) : catSha;
    if (catRef.bytes === -1) catRef.bytes = catalogBytes.byteLength;
    if (catPatch.overrideDeclaredBytes !== undefined) catRef.bytes = catPatch.overrideDeclaredBytes;
    if (catPatch.overridePath !== undefined) catRef.path = catPatch.overridePath;
    if (catPatch.overrideUrl !== undefined) catRef.url = catPatch.overrideUrl;

    const banks = manifest.banks as Array<Record<string, unknown>>;
    const bankRef = banks[0]!;
    if (bankRef.sha256 === "<AUTO_BANK_SHA256>") bankRef.sha256 = bankPatch.tamperSha256 ? "a".repeat(64) : bankSha;
    if (bankRef.bytes === -1) bankRef.bytes = bankBytes.byteLength;
    if (typeof bankPatch.declaredBytesDelta === "number") bankRef.bytes = bankBytes.byteLength + bankPatch.declaredBytesDelta;
    if (bankPatch.overrideDeclaredBytes !== undefined) bankRef.bytes = bankPatch.overrideDeclaredBytes;
    if (bankPatch.overridePath !== undefined) bankRef.path = bankPatch.overridePath;
    if (bankPatch.overrideUrl !== undefined) bankRef.url = bankPatch.overrideUrl;
    if (bankPatch.switchToUrl !== undefined) {
      delete bankRef.path;
      bankRef.url = bankPatch.switchToUrl;
    }
    if (bankPatch.overrideAcceptTau !== undefined) bankRef.acceptTau = bankPatch.overrideAcceptTau;

    if (spatialBytes && spatialSha) {
      if (bankRef.spatialSha256 === "<AUTO_SPATIAL_SHA256>") bankRef.spatialSha256 = spatialSha;
      if (bankRef.spatialBytes === -1) bankRef.spatialBytes = spatialBytes.byteLength;
    }
    if (rawCase.duplicateBank) {
      banks.push(structuredClone(bankRef));
    }

    return {
      id: rawCase.id,
      expect: rawCase.expect,
      expectedMode: merged.expectedMode,
      expectedErrorCode: rawCase.expectedErrorCode,
      options: rawCase.options ?? merged.options ?? {},
      manifest,
      catalogBytes,
      bankBytes,
      spatialBytes,
    };
  });
}

describe("Pack v1 shared valid + hostile parity fixture suite", () => {
  const cases = materializeCases();

  for (const c of cases) {
    it(c.id, async () => {
      const val = validatePackManifest(c.manifest, {
        ...(c.options.expectedPackId !== undefined ? { expectedPackId: c.options.expectedPackId } : {}),
        ...(c.options.reservedPackIds !== undefined ? { reservedPackIds: c.options.reservedPackIds } : {}),
        ...(c.options.modelProfile !== undefined ? { modelProfile: c.options.modelProfile } : {}),
      });
      const issues: PackIssue[] = [...val.issues];
      if (val.ok && val.manifest) {
        const catRes = await validatePackCatalog(c.catalogBytes, val.manifest.catalog);
        issues.push(...catRes.issues);
        const bankRef = val.manifest.banks[0]!;
        issues.push(
          ...(await validatePackBankBytes(c.bankBytes, bankRef, {
            ...(catRes.cardIds ? { catalogCardIds: catRes.cardIds } : {}),
          })),
        );
        if (c.spatialBytes) {
          issues.push(...(await validatePackSpatialBytes(c.spatialBytes, bankRef)));
        }
      }

      if (c.expect === "valid") {
        expect(issues).toEqual([]);
        expect(val.mode).toBe(c.expectedMode);
      } else {
        const codes = issues.map((i) => i.code);
        expect(codes, `${c.id}: got ${JSON.stringify(issues)}`).toContain(c.expectedErrorCode);
      }
    });
  }

  it("extracts distinct consent-card origins, matches NFKC stream titles without RegEx, and clamps accept bounds", () => {
    const remote = cases.find((c) => c.id === "valid-starforge-remote-japanese-pack")!;
    const local = cases.find((c) => c.id === "valid-toy-local-pack")!;
    expect(packOrigins(remote.manifest as unknown as PackManifestV1)).toEqual([
      "https://cdn.example.com",
      "https://huggingface.co",
    ]);
    expect(packOrigins(local.manifest as unknown as PackManifestV1)).toEqual([]);

    const matchers = (remote.manifest as unknown as PackManifestV1).streamMatchers;
    expect(matchStreamTitle(matchers, { twitchCategory: "Ｓｔａｒｆｏｒｇｅ tcg" })).toBe(true);
    expect(matchStreamTitle(matchers, { youtubeTitle: "Round 3: STARFORGE FINALS VOD" })).toBe(true);
    expect(matchStreamTitle(matchers, { youtubeTitle: "Chess Championship" })).toBe(false);

    expect(clampPackAccept(0.01, -1)).toEqual({
      acceptTau: PACK_ACCEPT_BOUNDS.tauMin,
      acceptDelta: PACK_ACCEPT_BOUNDS.deltaMin,
    });
    expect(clampPackAccept(1.5, 0.9)).toEqual({
      acceptTau: PACK_ACCEPT_BOUNDS.tauMax,
      acceptDelta: PACK_ACCEPT_BOUNDS.deltaMax,
    });

    // Also verify mDNS .local host rejection dynamically.
    const dotLocalManifest = structuredClone(remote.manifest);
    (dotLocalManifest.catalog as Record<string, unknown>).url = "https://printer." + "local/catalog.json";
    const dotLocalVal = validatePackManifest(dotLocalManifest);
    expect(dotLocalVal.ok).toBe(false);
    expect(dotLocalVal.issues.map((i) => i.code)).toContain("UNSAFE_URL");
  });
});

describe("Binary parser pre-allocation hardening & fetchVerifiedPackBytes", () => {
  it("rejects header-length bombs in parseBankBinary and parseSpatialHeader before allocating", () => {
    const bankBomb = concatBytes(
      new Uint8Array([0x43, 0x56, 0x42, 0x41, 0x4e, 0x4b, 0x00, 0x01]),
      u32le(MAX_BANK_HEADER_BYTES + 1),
      new TextEncoder().encode("{}"),
    );
    expect(parseBankBinary(bankBomb)).toBeNull();

    const spatialBomb = concatBytes(
      new Uint8Array([0x43, 0x56, 0x53, 0x50, 0x41, 0x54, 0x00, 0x01]),
      u32le(MAX_SPATIAL_HEADER_BYTES + 1),
      new TextEncoder().encode("{}"),
    );
    expect(() => parseSpatialHeader(spatialBomb)).toThrow(/exceeds maximum/);
  });

  it("allows HTTPS CDN redirects, aborts streamed byte-cap overflows, blocks unsafe redirects, and checks CORS", async () => {
    const payload = new Uint8Array([1, 2, 3, 4, 5, 6]);
    const sha = sha256HexSync(payload);

    const makeResp = (finalUrl: string, chunks: Uint8Array[], headers: Record<string, string> = { "access-control-allow-origin": "*" }): Response => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const ch of chunks) controller.enqueue(ch);
          controller.close();
        },
      });
      const resp = new Response(stream, { status: 200, headers });
      Object.defineProperty(resp, "url", { value: finalUrl });
      return resp;
    };

    // Valid Hugging Face resolve -> us.aws.cdn.hf.co redirect.
    const ok = await fetchVerifiedPackBytes("https://huggingface.co/example/p/resolve/main/bank.bin", "bank", {
      maxBytes: PACK_LIMITS.bankBytes,
      expectedBytes: payload.byteLength,
      expectedSha256: sha,
      requireCorsWildcard: true,
      fetchFn: async () => makeResp("https://us.aws.cdn.hf.co/blobs/abc", [payload.subarray(0, 3), payload.subarray(3)]),
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.finalUrl).toBe("https://us.aws.cdn.hf.co/blobs/abc");
      expect(ok.bytes).toEqual(payload);
    }

    // Unsafe redirect downgrade to http: or 127.0.0.1 is rejected before reading.
    const ssrf = await fetchVerifiedPackBytes("https://huggingface.co/example/p/resolve/main/bank.bin", "bank", {
      maxBytes: PACK_LIMITS.bankBytes,
      fetchFn: async () => makeResp("https://127.0.0.1/secret", [payload]),
    });
    expect(ssrf.ok).toBe(false);
    if (!ssrf.ok) expect(ssrf.issue.code).toBe("UNSAFE_URL");

    // Missing Access-Control-Allow-Origin: * fails when requireCorsWildcard is true.
    const noCors = await fetchVerifiedPackBytes("https://cdn.example.com/bank.bin", "bank", {
      maxBytes: PACK_LIMITS.bankBytes,
      requireCorsWildcard: true,
      fetchFn: async () => makeResp("https://cdn.example.com/bank.bin", [payload], {}),
    });
    expect(noCors.ok).toBe(false);
    if (!noCors.ok) expect(noCors.issue.code).toBe("CORS_MISSING");

    // Streamed decoded bytes exceeding maxBytes aborts immediately.
    const big = await fetchVerifiedPackBytes("https://cdn.example.com/bank.bin", "bank", {
      maxBytes: 4,
      fetchFn: async () => makeResp("https://cdn.example.com/bank.bin", [new Uint8Array(3), new Uint8Array(3)]),
    });
    expect(big.ok).toBe(false);
    if (!big.ok) expect(big.issue.code).toBe("BYTE_CAP_EXCEEDED");
  });
});

describe("recognizeImage() ergonomic single-image helper", () => {
  it("returns canonical FrameEvidenceV1 with releaseId/recognizerId and zero temporal track state", async () => {
    const bank: EmbeddingBank = {
      version: 1,
      model: "universal-dinov2-s-spatial",
      dim: 4,
      tau: 0.62,
      preprocessing: "full128",
      ids: ["CARD-A", "CARD-B"],
      matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0]),
    };
    const names = new Map([
      ["CARD-A", "Alpha"],
      ["CARD-B", "Beta"],
    ]);
    const cand: Candidate = {
      aabb: { x: 10, y: 10, width: 40, height: 50 },
      rect: { cx: 30, cy: 35, w: 40, h: 50, angle: 0 },
      score: 0.94,
      cls: 0,
    };
    const detector: FrameDetector = { lastTimings: null, async propose() { return [cand]; } };
    const embedder: BatchEmbedder = {
      async embedBatch(_batch, count) {
        const out = new Float32Array(count * 4);
        for (let i = 0; i < count; i += 1) out[i * 4] = 1;
        return out;
      },
    };
    const pipeline = new Pipeline({
      detector,
      embedder,
      bank,
      names,
      accept: { tau: 0.62, delta: 0.05, rotationRetry: false },
      minCropPx: 20,
    });
    const fakeLoaded = {
      pipeline,
      release: {
        id: "0123456789abcdef",
        recognizer: { version: "universal-dinov2-s-spatial" },
        runtime: { analysisWidth: { min: 720, max: 1920 } },
      },
    } as unknown as Pick<LoadedRelease, "release" | "pipeline">;

    const frame: Frame = { data: new Uint8ClampedArray(100 * 100 * 4), width: 100, height: 100 };
    const ev = await recognizeImage(fakeLoaded, frame, { topK: 2 });
    expect(ev.schemaVersion).toBe(FRAME_EVIDENCE_SCHEMA_VERSION);
    expect(ev.releaseId).toBe("0123456789abcdef");
    expect(ev.recognizerId).toBe("universal-dinov2-s-spatial");
    expect(ev.tSec).toBe(0);
    expect(ev.tracks).toEqual([]);
    expect(ev.cards).toHaveLength(1);
    expect(ev.cards[0]!.accepted).toBe(true);
    expect(ev.cards[0]!.cardId).toBe("CARD-A");
    expect(ev.cards[0]!.name).toBe("Alpha");
    expect(ev.cards[0]!.trackId).toBeNull();
    expect(ev.cards[0]!.trackState).toBeNull();
    expect(ev.cards[0]!.provenance).toBeNull();
    expect(ev.cards[0]!.topK).toHaveLength(2);

    // Rejects invalid frame dimensions cleanly.
    await expect(recognizeImage(fakeLoaded, { data: new Uint8ClampedArray(0), width: 0, height: 0 })).rejects.toThrow(
      /positive dimensions/,
    );
  });
});
