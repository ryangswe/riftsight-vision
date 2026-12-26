// SPDX-License-Identifier: Apache-2.0
// The remote release pointer: the field's rules, the decision before any fetch (rules 1-5), the
// skip-list (rule 2.1), and what a worker refusal means for it (rule 10).
import { describe, expect, it } from "vitest";

import {
  clearFailure,
  clearStaleSkip,
  compareVersions,
  decide,
  FAILURE_KEY,
  parsePointer,
  parsePointers,
  rankPointers,
  readFailures,
  readSkip,
  readSkips,
  recordPostPreparingFailure,
  refusalRecorded,
  type ReleasePointer,
  selectPointerRaw,
  SKIP_KEY,
  SKIP_TTL_MS,
  type SkipStorage,
  writeSkip,
} from "../src/remote/pointer.js";

const ID = "0123456789abcdef";
const SHA = "a".repeat(64);
const ok = { id: ID, path: `vision/releases/${ID}/release.json`, sha256: SHA, minimumExtensionVersion: "0.3.0" };

function memory(initial: Record<string, unknown> = {}): SkipStorage & { data: Record<string, unknown> } {
  const data = { ...initial };
  return {
    data,
    get: async (k: string) => (k in data ? { [k]: data[k] } : {}),
    set: async (items: Record<string, unknown>) => void Object.assign(data, items),
    remove: async (k: string) => void delete data[k],
  };
}

describe("compareVersions", () => {
  it.each([
    ["0.1.0", "0.2.0", -1],
    ["0.10.0", "0.9.9", 1],
    ["1.0.0", "1.0.0", 0],
    ["1.0", "1.0.0", 0],
    ["1.0.0.1", "1.0.0", 1],
  ])("%s vs %s", (a, b, d) => expect(compareVersions(a, b)).toBe(d));
});

describe("parsePointer", () => {
  it("reads a well-formed field, with or without a maximum or requiresWebGpu; unknown keys and `geometric` are ignored", () => {
    expect(parsePointer(ok)).toEqual({ kind: "pointer", pointer: { ...ok, maximumExtensionVersion: null } });
    expect(parsePointer({ ...ok, maximumExtensionVersion: "0.5.0", geometric: { path: "x" }, later: 1 })).toEqual({
      kind: "pointer",
      pointer: { ...ok, maximumExtensionVersion: "0.5.0" },
    });
    expect(parsePointer({ ...ok, requiresWebGpu: true })).toEqual({
      kind: "pointer",
      pointer: { ...ok, maximumExtensionVersion: null, requiresWebGpu: true },
    });
    expect(parsePointer({ ...ok, requiresWebGpu: false })).toEqual({
      kind: "pointer",
      pointer: { ...ok, maximumExtensionVersion: null },
    });
  });

  it("treats null and a missing field as absent", () => {
    expect(parsePointer(null)).toEqual({ kind: "absent" });
    expect(parsePointer(undefined)).toEqual({ kind: "absent" });
  });

  it.each([
    ["not an object", [ok], "release"],
    ["an id that is not 16 hex", { ...ok, id: "0123456789ABCDEF" }, "id"],
    ["another folder", { ...ok, path: "vision/releases/ffffffffffffffff/release.json" }, "path"],
    ["a path with ..", { ...ok, path: `vision/releases/${ID}/../x/release.json` }, "path"],
    ["another host", { ...ok, path: `https://evil.example/vision/releases/${ID}/release.json` }, "path"],
    ["a query", { ...ok, path: `vision/releases/${ID}/release.json?x=1` }, "path"],
    ["an encoded dot", { ...ok, path: `vision/releases/${ID}/%2e%2e/release.json` }, "path"],
    ["a short sha256", { ...ok, sha256: "abc" }, "sha256"],
    ["no minimum version", { id: ok.id, path: ok.path, sha256: ok.sha256 }, "minimumExtensionVersion"],
    ["a malformed maximum", { ...ok, maximumExtensionVersion: "1.0" }, "maximumExtensionVersion"],
    ["a non-boolean requiresWebGpu", { ...ok, requiresWebGpu: "true" }, "requiresWebGpu"],
    ["a numeric requiresWebGpu", { ...ok, requiresWebGpu: 1 }, "requiresWebGpu"],
    ["a null requiresWebGpu", { ...ok, requiresWebGpu: null }, "requiresWebGpu"],
  ])("refuses %s", (_, raw, key) => {
    expect(parsePointer(raw)).toEqual({ kind: "malformed", key });
  });
});

describe("parsePointers (version-targeted releases[] with singular fallback)", () => {
  const ID_B = "1111111111111111";
  const ID_C = "2222222222222222";
  const ptr = (id: string, min: string, max?: string) => ({
    id,
    path: `vision/releases/${id}/release.json`,
    sha256: SHA,
    minimumExtensionVersion: min,
    ...(max !== undefined ? { maximumExtensionVersion: max } : {}),
  });

  it("picks the highest matching minimumExtensionVersion within [min, max)", () => {
    const releases = [ptr(ID, "0.3.0", "0.5.0"), ptr(ID_B, "0.4.0", "0.8.0"), ptr(ID_C, "0.8.0")];
    expect(parsePointers({ releases }, "0.3.5")).toMatchObject({ kind: "pointer", pointer: { id: ID } });
    expect(parsePointers({ releases }, "0.4.9")).toMatchObject({ kind: "pointer", pointer: { id: ID_B } });
    expect(parsePointers({ releases }, "0.8.0")).toMatchObject({ kind: "pointer", pointer: { id: ID_C } });
  });

  it("falls back to singular release when releases[] is absent, empty, or has no version match", () => {
    const fallback = ptr(ID, "0.3.0");
    const newer = [ptr(ID_C, "0.9.0")];
    expect(parsePointers({ release: fallback }, "0.3.0")).toMatchObject({ kind: "pointer", pointer: { id: ID } });
    expect(parsePointers({ release: fallback, releases: [] }, "0.3.0")).toMatchObject({ kind: "pointer", pointer: { id: ID } });
    expect(parsePointers({ release: fallback, releases: newer }, "0.4.0")).toMatchObject({ kind: "pointer", pointer: { id: ID } });
    expect(parsePointers({ releases: newer }, "0.4.0")).toEqual({ kind: "absent" });
  });

  it("reports malformed releases[] cleanly while tolerating an unrelated sibling entry", () => {
    expect(parsePointers({ releases: ok }, "0.3.0")).toEqual({ kind: "malformed", key: "releases" });
    expect(parsePointers({ releases: [{ ...ok, sha256: "bad" }] }, "0.3.0")).toEqual({ kind: "malformed", key: "releases[0].sha256" });
    expect(parsePointers({ releases: [ok, { ...ok, sha256: "bad" }] }, "0.3.0")).toMatchObject({ kind: "pointer", pointer: { id: ID } });
  });

  it("gates requiresWebGpu pointers on webGpuAvailable and prefers WebGPU on equal minimumExtensionVersion", () => {
    const wasmPtr = ptr(ID, "0.5.0");
    const gpuPtr = { ...ptr(ID_B, "0.5.0"), requiresWebGpu: true, spatial: { path: `vision/releases/${ID_B}/spatial.json` } };

    // Fail-safe default (omitted or false): skips WebGPU tier and picks WASM fallback regardless of array order.
    expect(parsePointers({ releases: [wasmPtr, gpuPtr] }, "0.5.0")).toMatchObject({ kind: "pointer", pointer: { id: ID } });
    expect(parsePointers({ releases: [gpuPtr, wasmPtr] }, "0.5.0", { webGpuAvailable: false })).toMatchObject({ kind: "pointer", pointer: { id: ID } });
    expect(selectPointerRaw({ releases: [gpuPtr, wasmPtr] }, "0.5.0", { webGpuAvailable: false })).toBe(wasmPtr);

    // WebGPU confirmed: prefers WebGPU tier on equal minimumExtensionVersion regardless of array order.
    expect(parsePointers({ releases: [wasmPtr, gpuPtr] }, "0.5.0", { webGpuAvailable: true })).toMatchObject({ kind: "pointer", pointer: { id: ID_B, requiresWebGpu: true } });
    expect(parsePointers({ releases: [gpuPtr, wasmPtr] }, "0.5.0", { webGpuAvailable: true })).toMatchObject({ kind: "pointer", pointer: { id: ID_B, requiresWebGpu: true } });
    expect(selectPointerRaw({ releases: [gpuPtr, wasmPtr] }, "0.5.0", { webGpuAvailable: true })).toBe(gpuPtr);

    // T5: tier-first ordering — a newer non-WebGPU patch (0.6.0) must NOT demote an eligible WebGPU tier (0.5.0);
    // retire an older GPU tier via maximumExtensionVersion instead.
    const newerWasm = ptr(ID_C, "0.6.0");
    expect(parsePointers({ releases: [gpuPtr, newerWasm] }, "0.6.0", { webGpuAvailable: true })).toMatchObject({ kind: "pointer", pointer: { id: ID_B, requiresWebGpu: true } });
    expect(rankPointers({ releases: [gpuPtr, newerWasm] }, "0.6.0", { webGpuAvailable: true }).map((r) => r.pointer.id)).toEqual([ID_B, ID_C]);
    const retiredGpu = { ...gpuPtr, maximumExtensionVersion: "0.6.0" };
    expect(parsePointers({ releases: [retiredGpu, newerWasm] }, "0.6.0", { webGpuAvailable: true })).toMatchObject({ kind: "pointer", pointer: { id: ID_C } });

    // Only a WebGPU entry and no fallback -> absent when WebGPU is unavailable.
    expect(parsePointers({ releases: [gpuPtr] }, "0.5.0")).toEqual({ kind: "absent" });
  });
});

describe("decide (rules 1-5)", () => {
  const pointer = (over = {}) => parsePointer({ ...ok, ...over });
  const base = { running: "0.3.0", bundledId: "ffffffffffffffff", skip: null };

  it("1: no field is the bundled release", () => {
    expect(decide({ ...base, field: { kind: "absent" } })).toEqual({ source: "bundled", reason: "absent", pointer: null });
  });
  it("2: a malformed field is the bundled release, with the key", () => {
    expect(decide({ ...base, field: parsePointer({ ...ok, id: "x" }) })).toMatchObject({ source: "bundled", reason: "malformed:id" });
  });
  it("2b: requiresWebGpu returns bundled (webgpu-required) unless webGpuAvailable is true", () => {
    const gpuField = pointer({ requiresWebGpu: true });
    expect(decide({ ...base, field: gpuField })).toMatchObject({ source: "bundled", reason: "webgpu-required" });
    expect(decide({ ...base, field: gpuField, webGpuAvailable: false })).toMatchObject({ source: "bundled", reason: "webgpu-required" });
    expect(decide({ ...base, field: gpuField, webGpuAvailable: true })).toMatchObject({ source: "remote", pointer: { id: ID, requiresWebGpu: true } });
  });
  it("3: a version below the minimum, or at or above the maximum, is the bundled release", () => {
    expect(decide({ ...base, running: "0.2.1", field: pointer() })).toMatchObject({ source: "bundled", reason: "version" });
    expect(decide({ ...base, running: "0.5.0", field: pointer({ maximumExtensionVersion: "0.5.0" }) })).toMatchObject({ source: "bundled", reason: "version" });
    expect(decide({ ...base, running: "0.4.9", field: pointer({ maximumExtensionVersion: "0.5.0" }) })).toMatchObject({ source: "remote" });
  });
  it("4: the bundled id downloads nothing", () => {
    expect(decide({ ...base, bundledId: ID, field: pointer() })).toMatchObject({ source: "bundled", reason: "same-as-bundled" });
  });
  it("5: a skip entry for the same (id, sha256) is the bundled release; another sha256 is tried", () => {
    const skip = { id: ID, sha256: SHA, reason: "doc-sha", at: 0 };
    expect(decide({ ...base, skip, field: pointer() })).toMatchObject({ source: "bundled", reason: "skipped:doc-sha" });
    expect(decide({ ...base, skip: { ...skip, sha256: "b".repeat(64) }, field: pointer() })).toMatchObject({ source: "remote" });
  });
});

describe("the skip-list (rule 2.1)", () => {
  it("keeps an entry for 24 h, then deletes it on read; a malformed or future entry is deleted too", async () => {
    const s = memory();
    await writeSkip(s, { id: ID, sha256: SHA, reason: "doc-sha", at: 1000 });
    expect(await readSkip(s, 1000 + SKIP_TTL_MS - 1)).toMatchObject({ id: ID });
    expect(await readSkip(s, 1000 + SKIP_TTL_MS)).toBeNull();
    expect(SKIP_KEY in s.data).toBe(false);
    const m = memory({ [SKIP_KEY]: { id: 3 } });
    expect(await readSkip(m, 0)).toBeNull();
    expect(SKIP_KEY in m.data).toBe(false);
    const f = memory({ [SKIP_KEY]: { id: ID, sha256: SHA, reason: "x", at: 5000 } });
    expect(await readSkip(f, 1000)).toBeNull();
  });

  it("is cleared when the field goes, or names another (id, sha256): a later rollback to it is retried", async () => {
    const entry = { id: ID, sha256: SHA, reason: "doc-sha", at: 0 };
    const s = memory({ [SKIP_KEY]: entry });
    expect(await clearStaleSkip(s, parsePointer(ok), entry)).toEqual(entry);
    expect(await clearStaleSkip(s, parsePointer({ ...ok, sha256: "b".repeat(64) }), entry)).toBeNull();
    expect(SKIP_KEY in s.data).toBe(false);
    const t = memory({ [SKIP_KEY]: entry });
    expect(await clearStaleSkip(t, { kind: "absent" }, entry)).toBeNull();
  });

  it("records a worker refusal before 'preparing', plus deterministic WebGPU/OOM or repeated post-preparing failures (rule 10, A3)", () => {
    expect(refusalRecorded("bank: sha256 of bank.json does not match the release", false)).toBe(true);
    expect(refusalRecorded("detector: the model did not initialize", true)).toBe(false);
    expect(refusalRecorded("detector: WebGPU shader compilation failed", true)).toBe(true);
    expect(refusalRecorded("detector: shader compilation failed", true)).toBe(true);
    expect(refusalRecorded("detector: shader compile error", true)).toBe(true);
    expect(refusalRecorded("detector: GPU device lost during compile", true)).toBe(true);
    expect(refusalRecorded("detector: the model did not initialize", true, { requiresWebGpu: true, consecutiveFailures: 2 })).toBe(true);
    expect(refusalRecorded("unexpected: TypeError: x", false)).toBe(false);
    expect(refusalRecorded("the worker did not start (boom)", false)).toBe(false);
    expect(refusalRecorded("unexpected error while loading (x)", false)).toBe(false);
  });

  it("tracks consecutive post-preparing failures in storage, promotes at threshold, clears on ready, and ignores frame/unexpected errors", async () => {
    const gpuPtr: ReleasePointer = {
      id: ID,
      path: `vision/releases/${ID}/release.json`,
      sha256: SHA,
      minimumExtensionVersion: "1.6.0",
      maximumExtensionVersion: null,
      requiresWebGpu: true,
    };
    const wasmPtr: ReleasePointer = {
      id: "1111222233334444",
      path: "vision/releases/1111222233334444/release.json",
      sha256: "b".repeat(64),
      minimumExtensionVersion: "1.4.2",
      maximumExtensionVersion: null,
    };
    const s = memory();

    // unexpected: and frame-level errors do not increment or skip.
    expect(await recordPostPreparingFailure(s, gpuPtr, "unexpected: boom", 1_000)).toEqual({ count: 0, skipped: false });
    expect(await recordPostPreparingFailure(s, gpuPtr, "the worker did not start (oom)", 1_000)).toEqual({ count: 0, skipped: false });
    expect(await recordPostPreparingFailure(s, gpuPtr, "unexpected error while loading (x)", 1_000)).toEqual({ count: 0, skipped: false });
    expect(await readFailures(s, 1_000)).toEqual([]);

    // WebGPU pointer skips on 2nd consecutive post-preparing refusal without disturbing a sibling tier's counter.
    expect(await recordPostPreparingFailure(s, wasmPtr, "detector: generic init error", 900)).toEqual({ count: 1, skipped: false });
    expect(await recordPostPreparingFailure(s, gpuPtr, "detector: the model did not initialize", 1_000)).toEqual({ count: 1, skipped: false });
    expect(await readFailures(s, 1_500)).toEqual([
      { id: wasmPtr.id, sha256: wasmPtr.sha256, count: 1, at: 900 },
      { id: gpuPtr.id, sha256: gpuPtr.sha256, count: 1, at: 1_000 },
    ]);
    expect(await readSkips(s, 1_500)).toEqual([]);

    expect(await recordPostPreparingFailure(s, gpuPtr, "detector: the model did not initialize", 2_000)).toEqual({ count: 2, skipped: true });
    expect(await readFailures(s, 2_000)).toEqual([{ id: wasmPtr.id, sha256: wasmPtr.sha256, count: 1, at: 900 }]);
    expect(await readSkips(s, 2_000)).toEqual([{ id: gpuPtr.id, sha256: gpuPtr.sha256, reason: "runtime:detector: the model did not initialize", at: 2_000 }]);

    // Non-WebGPU pointer needs 3 consecutive failures, and clearFailure resets the streak on clean load.
    expect(await recordPostPreparingFailure(s, wasmPtr, "detector: generic init error", 4_000)).toEqual({ count: 2, skipped: false });
    await clearFailure(s, wasmPtr, 4_500);
    expect(await readFailures(s, 4_500)).toEqual([]);

    expect(await recordPostPreparingFailure(s, wasmPtr, "detector: generic init error", 5_000)).toEqual({ count: 1, skipped: false });
    expect(await recordPostPreparingFailure(s, wasmPtr, "detector: generic init error", 6_000)).toEqual({ count: 2, skipped: false });
    expect(await recordPostPreparingFailure(s, wasmPtr, "detector: generic init error", 7_000)).toEqual({ count: 3, skipped: true });
    expect(await readSkips(s, 7_000)).toHaveLength(2);

    // Bounded to MAX_SKIP_ENTRIES (4) oldest-evicted when distinct pointers fail.
    const capped = memory();
    for (let i = 0; i < 5; i += 1) {
      await recordPostPreparingFailure(
        capped,
        { ...wasmPtr, id: `${String(i).repeat(16)}` },
        "detector: generic init error",
        10_000 + i,
      );
    }
    expect((await readFailures(capped, 10_100)).map((e) => e.id)).toEqual([
      "1".repeat(16),
      "2".repeat(16),
      "3".repeat(16),
      "4".repeat(16),
    ]);

    // Malformed, future, and TTL-expired failure entries are pruned on read.
    const dirty = memory({
      [FAILURE_KEY]: [
        { id: "bad", sha256: SHA, count: 0, at: 100 },
        { id: "old", sha256: SHA, count: 1, at: 0 },
        { id: "fut", sha256: SHA, count: 1, at: SKIP_TTL_MS + 5_000 },
        { id: wasmPtr.id, sha256: wasmPtr.sha256, count: 1, at: SKIP_TTL_MS - 1_000 },
      ],
    });
    expect(await readFailures(dirty, SKIP_TTL_MS)).toEqual([{ id: wasmPtr.id, sha256: wasmPtr.sha256, count: 1, at: SKIP_TTL_MS - 1_000 }]);
  });
});
