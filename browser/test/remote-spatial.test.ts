// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { selectPointerRaw } from "../src/remote/pointer.js";
import {
  checkRemoteSpatial,
  parseSpatialPointer,
  spatialFallbackRequest,
  spatialLine,
} from "../src/remote/spatial.js";

const sha256 = (data: Uint8Array | ArrayBuffer): string =>
  createHash("sha256").update(data instanceof Uint8Array ? data : new Uint8Array(data)).digest("hex");

const ID = "0123456789abcdef";
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

describe("remote spatial pointer (rules S1-S3)", () => {
  it("parses valid spatial blocks and refuses malformed paths or hashes", () => {
    expect(parseSpatialPointer(null)).toEqual({ kind: "absent" });
    expect(parseSpatialPointer({ id: ID })).toEqual({ kind: "absent" });
    expect(
      parseSpatialPointer({
        id: ID,
        spatial: { path: `vision/releases/${ID}/spatial.json`, sha256: SHA_A, indexSha256: SHA_B },
      }),
    ).toEqual({
      kind: "pointer",
      spatial: { path: `vision/releases/${ID}/spatial.json`, sha256: SHA_A, indexSha256: SHA_B },
    });
    expect(
      parseSpatialPointer({
        id: ID,
        spatial: { path: "vision/releases/other/spatial.json", sha256: SHA_A, indexSha256: SHA_B },
      }),
    ).toEqual({ kind: "malformed", key: "path" });
    expect(
      parseSpatialPointer({
        id: ID,
        spatial: { path: `vision/releases/${ID}/spatial.json`, sha256: "short", indexSha256: SHA_B },
      }),
    ).toEqual({ kind: "malformed", key: "sha256" });
  });

  it("checks settings SHA-256 and enforces same-origin spatial.bin path", async () => {
    const settingsUrl = "https://cdn.example/config.json";
    const docBytes = new TextEncoder().encode(JSON.stringify({ index: { path: "spatial.bin" } }));
    const docSha = sha256(docBytes);
    const field = parseSpatialPointer({
      id: ID,
      spatial: { path: `vision/releases/${ID}/spatial.json`, sha256: docSha, indexSha256: SHA_B },
    });

    const okFetch = (async () => new Response(docBytes.slice(), { status: 200 })) as unknown as typeof fetch;
    const ok = await checkRemoteSpatial(field, true, {
      fetch: okFetch,
      sha256Hex: async (b) => sha256(b),
      settingsUrl,
    });
    expect(ok).toEqual({
      ok: true,
      url: `https://cdn.example/vision/releases/${ID}/spatial.json`,
      settingsSha256: docSha,
      indexSha256: SHA_B,
    });
    expect(spatialLine("toy", ID, ok)).toContain("source=remote reason=ok");

    // Disabled by setting
    const off = await checkRemoteSpatial(field, false, {
      fetch: okFetch,
      sha256Hex: async (b) => sha256(b),
      settingsUrl,
    });
    expect(off).toEqual({ ok: false, reason: "spatial-setting" });
    expect(spatialLine("toy", ID, off)).toContain("reason=spatial-setting");

    // Cross-origin index.path is refused
    const badHost = new TextEncoder().encode(JSON.stringify({ index: { path: "https://evil.example/vision/releases/0123456789abcdef/spatial.bin" } }));
    const badField = parseSpatialPointer({
      id: ID,
      spatial: { path: `vision/releases/${ID}/spatial.json`, sha256: sha256(badHost), indexSha256: SHA_B },
    });
    const badRes = await checkRemoteSpatial(badField, true, {
      fetch: (async () => new Response(badHost.slice(), { status: 200 })) as unknown as typeof fetch,
      sha256Hex: async (b) => sha256(b),
      settingsUrl,
    });
    expect(badRes).toEqual({ ok: false, reason: "spatial-shape" });
  });

  it("selectPointerRaw retrieves the winning releases[] object including its spatial sub-block", () => {
    const oldRel = { id: "1111111111111111", path: "vision/releases/1111111111111111/release.json", sha256: SHA_A, minimumExtensionVersion: "0.8.0" };
    const newRel = {
      id: ID,
      path: `vision/releases/${ID}/release.json`,
      sha256: SHA_B,
      minimumExtensionVersion: "0.9.0",
      spatial: { path: `vision/releases/${ID}/spatial.json`, sha256: SHA_A, indexSha256: SHA_B },
    };
    const raw = selectPointerRaw({ release: oldRel, releases: [oldRel, newRel] }, "0.9.3");
    expect(parseSpatialPointer(raw)).toEqual({
      kind: "pointer",
      spatial: { path: `vision/releases/${ID}/spatial.json`, sha256: SHA_A, indexSha256: SHA_B },
    });

    const bundled = {
      kind: "load" as const,
      releaseUrl: "release/release.json",
      spatialUrl: "release/spatial.json",
      spatialSettingsSha256: SHA_B,
      spatialIndexSha256: SHA_A,
    };
    expect(spatialFallbackRequest(bundled, parseSpatialPointer(raw))).toEqual({ kind: "load", releaseUrl: "release/release.json" });
    expect(spatialFallbackRequest(bundled, { kind: "absent" })).toEqual(bundled);
  });
});
