// SPDX-License-Identifier: Apache-2.0
// The remote release pointer (docs/remote-releases.md, "The pointer"): which release a page loads.
//
// The settings file may name a release published on the settings host, under
// vision/releases/<id>/. A qualifying install loads it instead of the release bundled in the
// extension; anything wrong with it, at any step, loads the bundled one. This file holds the rules
// that need no network (rules 1-5) and the skip-list (docs/remote-releases.md, "Rules 1 to 5" and
// "The skip-list"); remote-load.ts fetches and checks the files (rules 6-9b), and the product's
// compute frame handles the worker's answer (rules 10-12).

/** Compare two `x.y.z` versions (a manifest may also say `x.y` or `x.y.z.w`); missing parts are 0. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

export interface ReleasePointer {
  id: string;
  path: string;
  sha256: string;
  minimumExtensionVersion: string;
  maximumExtensionVersion: string | null;
  requiresWebGpu?: boolean;
}

export interface SelectPointerOptions {
  /** Whether the running browser/device has a usable WebGPU adapter. Defaults to `false` so
   *  `requiresWebGpu: true` pointers are never selected unless capability is explicitly confirmed. */
  webGpuAvailable?: boolean;
}

export type PointerField =
  | { kind: "absent" }
  | { kind: "malformed"; key: string }
  | { kind: "pointer"; pointer: ReleasePointer };

const ID = /^[0-9a-f]{16}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const VERSION = /^\d+\.\d+\.\d+$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The `release` field of the settings file, as written (null or undefined: absent). Unknown keys
 *  inside it are ignored; `geometric` is read by geometric.ts and is ignored here. */
export function parsePointer(raw: unknown): PointerField {
  if (raw === null || raw === undefined) return { kind: "absent" };
  if (!isObject(raw)) return { kind: "malformed", key: "release" };
  const { id, path, sha256, minimumExtensionVersion: min, maximumExtensionVersion: max, requiresWebGpu } = raw;
  if (typeof id !== "string" || !ID.test(id)) return { kind: "malformed", key: "id" };
  // Exactly this path, so always the settings host's own folder for this id.
  if (typeof path !== "string" || path !== `vision/releases/${id}/release.json`) return { kind: "malformed", key: "path" };
  if (typeof sha256 !== "string" || !SHA256.test(sha256)) return { kind: "malformed", key: "sha256" };
  if (typeof min !== "string" || !VERSION.test(min)) return { kind: "malformed", key: "minimumExtensionVersion" };
  if (max !== undefined && (typeof max !== "string" || !VERSION.test(max))) return { kind: "malformed", key: "maximumExtensionVersion" };
  if (requiresWebGpu !== undefined && typeof requiresWebGpu !== "boolean") return { kind: "malformed", key: "requiresWebGpu" };
  return {
    kind: "pointer",
    pointer: {
      id,
      path,
      sha256,
      minimumExtensionVersion: min,
      maximumExtensionVersion: typeof max === "string" ? max : null,
      ...(requiresWebGpu === true ? { requiresWebGpu: true } : {}),
    },
  };
}

export interface RankedPointer {
  pointer: ReleasePointer;
  raw: unknown;
}

function isBetterPointer(candidate: ReleasePointer, current: ReleasePointer | null, preferWebGpuTier: boolean): boolean {
  if (current === null) return true;
  if (preferWebGpuTier) {
    const candGpu = candidate.requiresWebGpu === true ? 1 : 0;
    const curGpu = current.requiresWebGpu === true ? 1 : 0;
    if (candGpu !== curGpu) return candGpu > curGpu;
  }
  const cmp = compareVersions(candidate.minimumExtensionVersion, current.minimumExtensionVersion);
  if (cmp !== 0) return cmp > 0;
  const candGpu = candidate.requiresWebGpu === true ? 1 : 0;
  const curGpu = current.requiresWebGpu === true ? 1 : 0;
  if (candGpu !== curGpu) return candGpu > curGpu;
  return true;
}

interface CollectedPointers {
  bestGpu: RankedPointer | null;
  bestWasm: RankedPointer | null;
  sawMalformed: string | null;
  listMalformed: boolean;
}

function isEligibleForRunning(p: ReleasePointer, running: string, webGpuAvailable: boolean): boolean {
  if (p.requiresWebGpu === true && !webGpuAvailable) return false;
  if (compareVersions(running, p.minimumExtensionVersion) < 0) return false;
  if (p.maximumExtensionVersion !== null && compareVersions(running, p.maximumExtensionVersion) >= 0) return false;
  return true;
}

function collectEligiblePointers(
  settings: { release?: unknown; releases?: unknown },
  running: string,
  webGpuAvailable: boolean,
): CollectedPointers {
  const list = settings.releases;
  let bestGpu: RankedPointer | null = null;
  let bestWasm: RankedPointer | null = null;
  let sawMalformed: string | null = null;

  if (list !== undefined && list !== null) {
    if (!Array.isArray(list)) {
      return { bestGpu: null, bestWasm: null, sawMalformed: "releases", listMalformed: true };
    }
    for (let i = 0; i < list.length; i += 1) {
      const parsed = parsePointer(list[i]);
      if (parsed.kind === "malformed") {
        sawMalformed ??= `releases[${i}].${parsed.key}`;
        continue;
      }
      if (parsed.kind !== "pointer") continue;
      const p = parsed.pointer;
      if (!isEligibleForRunning(p, running, webGpuAvailable)) continue;
      if (p.requiresWebGpu === true) {
        if (isBetterPointer(p, bestGpu?.pointer ?? null, false)) bestGpu = { pointer: p, raw: list[i] };
      } else if (isBetterPointer(p, bestWasm?.pointer ?? null, false)) {
        bestWasm = { pointer: p, raw: list[i] };
      }
    }
  }

  return { bestGpu, bestWasm, sawMalformed, listMalformed: false };
}

/**
 * Return eligible remote pointers in strict preference order for cascading remote selection:
 * when `webGpuAvailable` is true, the best matching `requiresWebGpu: true` tier comes first
 * (regardless of whether a non-WebGPU entry has a higher `minimumExtensionVersion` — retire an
 * older GPU tier with `maximumExtensionVersion`), followed by the best matching non-WebGPU
 * fallback tier from `releases[]` (or singular `release`).
 */
export function rankPointers(
  settings: { release?: unknown; releases?: unknown },
  running: string,
  options: SelectPointerOptions = {},
): RankedPointer[] {
  const webGpuAvailable = options.webGpuAvailable === true;
  const collected = collectEligiblePointers(settings, running, webGpuAvailable);
  if (collected.listMalformed) return [];
  const ranked: RankedPointer[] = [];
  if (webGpuAvailable && collected.bestGpu !== null) ranked.push(collected.bestGpu);
  if (collected.bestWasm !== null) {
    ranked.push(collected.bestWasm);
  } else {
    const single = parsePointer(settings.release);
    if (single.kind === "pointer" && isEligibleForRunning(single.pointer, running, webGpuAvailable)) {
      const dup = ranked.some((r) => r.pointer.id === single.pointer.id && r.pointer.sha256 === single.pointer.sha256);
      if (!dup) ranked.push({ pointer: single.pointer, raw: settings.release });
    }
  }
  return ranked;
}

/** Parse an optional `releases[]` version-targeted array (falling back to singular `release`)
 *  and return the top-ranked pointer for `running` extension version: when `webGpuAvailable` is
 *  true, eligible `requiresWebGpu: true` tiers outrank non-WebGPU tiers, and within each tier the
 *  highest `minimumExtensionVersion` (then last entry) wins. Falls back to `release` when
 *  `releases` is absent, empty, or has no eligible entry. */
export function parsePointers(
  settings: { release?: unknown; releases?: unknown },
  running: string,
  options: SelectPointerOptions = {},
): PointerField {
  const webGpuAvailable = options.webGpuAvailable === true;
  const collected = collectEligiblePointers(settings, running, webGpuAvailable);
  if (collected.listMalformed) return { kind: "malformed", key: "releases" };
  let matched: ReleasePointer | null = null;
  if (webGpuAvailable && collected.bestGpu !== null) {
    matched = collected.bestGpu.pointer;
  } else if (collected.bestWasm !== null) {
    matched = collected.bestWasm.pointer;
  }
  if (matched !== null) return { kind: "pointer", pointer: matched };
  if (settings.release === undefined || settings.release === null) {
    const list = settings.releases;
    return collected.sawMalformed !== null && Array.isArray(list) && list.length > 0
      ? { kind: "malformed", key: collected.sawMalformed }
      : { kind: "absent" };
  }
  return parsePointer(settings.release);
}

/** Return the raw release object chosen by `parsePointers(settings, running, options)` so callers
 *  can read stage sub-blocks (`geometric`, `spatial`) from whichever `releases[]` entry (or `release`) won. */
export function selectPointerRaw(
  settings: { release?: unknown; releases?: unknown },
  running: string,
  options: SelectPointerOptions = {},
): unknown {
  const webGpuAvailable = options.webGpuAvailable === true;
  const collected = collectEligiblePointers(settings, running, webGpuAvailable);
  if (!collected.listMalformed) {
    if (webGpuAvailable && collected.bestGpu !== null) return collected.bestGpu.raw;
    if (collected.bestWasm !== null) return collected.bestWasm.raw;
  }
  return settings.release;
}

// ------------------------------------------------------------------ the skip-list ("The skip-list")

/** One release that failed in a way that will fail again (a bad document or file, a refusal by
 *  the runtime before it prepared the models): it is not tried again for SKIP_TTL_MS. */
export interface SkipEntry {
  id: string;
  sha256: string;
  reason: string;
  /** When it was recorded, ms since the epoch. */
  at: number;
}

export const SKIP_KEY = "releaseSkip";
export const FAILURE_KEY = "releaseFailures";
export const SKIP_TTL_MS = 24 * 60 * 60 * 1000;

/** Persistent counter of consecutive post-preparing runtime refusals for one `(id, sha256)` pointer. */
export interface FailureEntry {
  id: string;
  sha256: string;
  count: number;
  /** When the most recent refusal was recorded, ms since the epoch. */
  at: number;
}

/** The part of an extension's own local storage used here. */
export interface SkipStorage {
  get(keys: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string): Promise<void>;
}

function skipShape(value: unknown): SkipEntry | null {
  if (!isObject(value)) return null;
  const { id, sha256, reason, at } = value;
  if (typeof id !== "string" || typeof sha256 !== "string" || typeof reason !== "string" || typeof at !== "number" || !Number.isFinite(at)) return null;
  return { id, sha256, reason, at };
}

/** Read all valid skip entries in effect (supports both legacy single-object and multi-tier array
 *  storage under `SKIP_KEY`). Expired, future, or malformed entries are pruned on read. */
export async function readSkips(storage: SkipStorage, now: number): Promise<SkipEntry[]> {
  const raw = (await storage.get(SKIP_KEY))[SKIP_KEY];
  if (raw === undefined) return [];
  const rawList = Array.isArray(raw) ? raw : [raw];
  const valid: SkipEntry[] = [];
  const seen = new Set<string>();
  let dirty = false;
  for (const item of rawList) {
    const entry = skipShape(item);
    if (!entry || now - entry.at >= SKIP_TTL_MS || entry.at > now) {
      dirty = true;
      continue;
    }
    const key = `${entry.id}:${entry.sha256}`;
    if (seen.has(key)) {
      dirty = true;
      continue;
    }
    seen.add(key);
    valid.push(entry);
  }
  if (valid.length === 0) {
    await storage.remove(SKIP_KEY);
    return [];
  }
  if (dirty) {
    await storage.set({ [SKIP_KEY]: valid.length === 1 ? valid[0]! : valid });
  }
  return valid;
}

/** The primary skip entry in effect, or null. An entry 24 h old or more, from the future, or
 *  malformed is deleted on read. */
export async function readSkip(storage: SkipStorage, now: number): Promise<SkipEntry | null> {
  const entries = await readSkips(storage, now);
  return entries[0] ?? null;
}

/** Record a release not to try again; replaces any prior entry. */
export async function writeSkip(storage: SkipStorage, entry: SkipEntry): Promise<void> {
  await storage.set({ [SKIP_KEY]: entry });
}

const MAX_SKIP_ENTRIES = 4;

/** Add or refresh one skip entry while preserving other live entries (for multi-tier cascades so
 *  two failing remote tiers do not overwrite each other and ping-pong). */
export async function addSkip(storage: SkipStorage, entry: SkipEntry, now = entry.at): Promise<SkipEntry[]> {
  const existing = await readSkips(storage, now);
  const next = existing.filter((e) => !(e.id === entry.id && e.sha256 === entry.sha256));
  next.push(entry);
  while (next.length > MAX_SKIP_ENTRIES) next.shift();
  await storage.set({ [SKIP_KEY]: next.length === 1 ? next[0]! : next });
  return next;
}

// ------------------------------------------------------------------ the decision (rules 1-5)

export type Decision =
  | { source: "bundled"; reason: string; pointer: ReleasePointer | null }
  | { source: "remote"; pointer: ReleasePointer };

export interface DecideInput {
  field: PointerField;
  /** The running extension's version (manifest). */
  running: string;
  /** The bundled release's id. */
  bundledId: string;
  /** The skip entry in effect (readSkip), or null. */
  skip: SkipEntry | null;
  /** Whether the browser/device has a usable WebGPU adapter (default false). */
  webGpuAvailable?: boolean;
}

/** Which release to load, before anything is fetched. */
export function decide({ field, running, bundledId, skip, webGpuAvailable = false }: DecideInput): Decision {
  if (field.kind === "absent") return { source: "bundled", reason: "absent", pointer: null };
  if (field.kind === "malformed") return { source: "bundled", reason: `malformed:${field.key}`, pointer: null };
  const p = field.pointer;
  if (p.requiresWebGpu === true && !webGpuAvailable) return { source: "bundled", reason: "webgpu-required", pointer: p };
  if (compareVersions(running, p.minimumExtensionVersion) < 0) return { source: "bundled", reason: "version", pointer: p };
  if (p.maximumExtensionVersion !== null && compareVersions(running, p.maximumExtensionVersion) >= 0) return { source: "bundled", reason: "version", pointer: p };
  if (p.id === bundledId) return { source: "bundled", reason: "same-as-bundled", pointer: p };
  if (skip && skip.id === p.id && skip.sha256 === p.sha256) return { source: "bundled", reason: `skipped:${skip.reason}`, pointer: p };
  return { source: "remote", pointer: p };
}

/**
 * The skip-list's clearing: the entry goes when the field is absent, or when the pointer names another
 * (id, sha256), so that a later move back to the skipped release is tried again. Returns the entry
 * still in effect.
 */
export async function clearStaleSkip(storage: SkipStorage, field: PointerField, skip: SkipEntry | null): Promise<SkipEntry | null> {
  if (!skip) return null;
  const keep = field.kind === "pointer" && field.pointer.id === skip.id && field.pointer.sha256 === skip.sha256;
  if (keep || field.kind === "malformed") return skip;
  await storage.remove(SKIP_KEY);
  return null;
}

// ------------------------------------------------------------------ what the worker's refusal means

/** Reasons from the frame itself, never the runtime's verdict on the files: not recorded. */
const FRAME_REASONS = [/^the worker did not start/, /^unexpected error while loading/];

/** Deterministic WebGPU adapter / shader / GPU-OOM refusals after `preparing` that should still
 *  be skip-listed so a broken GPU tier falls back to Tier-2 WASM instead of crash-looping. */
const DETERMINISTIC_GPU_REFUSAL = /\b(webgpu|gpu\s*adapter|device[- ]?lost|wgsl|shader\s*compil\w*|out\s*of\s*memory|oom)\b/i;

export interface RefusalRecordedOptions {
  /** Whether the refusing release pointer has `requiresWebGpu: true`. */
  requiresWebGpu?: boolean;
  /** Number of consecutive post-preparing refusals observed for this `(id, sha256)` pointer. */
  consecutiveFailures?: number;
}

/** Whether a worker refusal reason is a runtime/model refusal (not a catch-all or frame error). */
export function isTrackableRefusal(reason: string): boolean {
  return !reason.startsWith("unexpected:") && !FRAME_REASONS.some((re) => re.test(reason));
}

/**
 * Whether a worker refusal (rule 10) goes on the skip-list:
 * - Never for the runtime's catch-all (`unexpected:`) or the frame's own errors.
 * - Always for refusals before the worker said it was preparing the models (files/bindings judged).
 * - After `sawPreparing`, only for deterministic WebGPU/GPU-OOM errors or repeated consecutive
 *   refusals (`>= 2` on WebGPU pointers, `>= 3` otherwise) so broken GPU models stop crash-looping.
 */
export function refusalRecorded(
  reason: string,
  sawPreparing: boolean,
  options: RefusalRecordedOptions = {},
): boolean {
  if (!isTrackableRefusal(reason)) return false;
  if (!sawPreparing) return true;
  if (DETERMINISTIC_GPU_REFUSAL.test(reason)) return true;
  const failures = options.consecutiveFailures ?? 0;
  if (options.requiresWebGpu === true && failures >= 2) return true;
  if (failures >= 3) return true;
  return false;
}

function failureShape(value: unknown): FailureEntry | null {
  if (!isObject(value)) return null;
  const { id, sha256, count, at } = value;
  if (
    typeof id !== "string" ||
    typeof sha256 !== "string" ||
    typeof count !== "number" ||
    !Number.isInteger(count) ||
    count < 1 ||
    typeof at !== "number" ||
    !Number.isFinite(at)
  ) {
    return null;
  }
  return { id, sha256, count, at };
}

/** Read all live post-preparing refusal counters (`FAILURE_KEY`), pruning expired/future/malformed entries. */
export async function readFailures(storage: SkipStorage, now: number): Promise<FailureEntry[]> {
  const raw = (await storage.get(FAILURE_KEY))[FAILURE_KEY];
  if (raw === undefined) return [];
  const rawList = Array.isArray(raw) ? raw : [raw];
  const valid: FailureEntry[] = [];
  const seen = new Set<string>();
  let dirty = false;
  for (const item of rawList) {
    const entry = failureShape(item);
    if (!entry || now - entry.at >= SKIP_TTL_MS || entry.at > now) {
      dirty = true;
      continue;
    }
    const key = `${entry.id}:${entry.sha256}`;
    if (seen.has(key)) {
      dirty = true;
      continue;
    }
    seen.add(key);
    valid.push(entry);
  }
  if (valid.length === 0) {
    await storage.remove(FAILURE_KEY);
    return [];
  }
  if (dirty) {
    await storage.set({ [FAILURE_KEY]: valid.length === 1 ? valid[0]! : valid });
  }
  return valid;
}

/**
 * Increment the persisted post-preparing refusal counter for `(pointer.id, pointer.sha256)` and
 * promote the pointer to the skip-list once `refusalRecorded` reaches its threshold (`>= 2` for
 * `requiresWebGpu: true`, `>= 3` otherwise, or immediately for deterministic GPU/OOM errors).
 * Ignores `unexpected:` catch-alls and frame-level errors.
 */
export async function recordPostPreparingFailure(
  storage: SkipStorage,
  pointer: ReleasePointer,
  reason: string,
  now = Date.now(),
): Promise<{ count: number; skipped: boolean }> {
  if (!isTrackableRefusal(reason)) {
    return { count: 0, skipped: false };
  }
  const existing = await readFailures(storage, now);
  const prev = existing.find((e) => e.id === pointer.id && e.sha256 === pointer.sha256);
  const count = (prev?.count ?? 0) + 1;
  const skipped = refusalRecorded(reason, true, {
    requiresWebGpu: pointer.requiresWebGpu === true,
    consecutiveFailures: count,
  });
  const rest = existing.filter((e) => !(e.id === pointer.id && e.sha256 === pointer.sha256));
  if (skipped) {
    await addSkip(storage, { id: pointer.id, sha256: pointer.sha256, reason: `runtime:${reason.slice(0, 120)}`, at: now }, now);
    if (rest.length === 0) await storage.remove(FAILURE_KEY);
    else await storage.set({ [FAILURE_KEY]: rest.length === 1 ? rest[0]! : rest });
    return { count, skipped: true };
  }
  rest.push({ id: pointer.id, sha256: pointer.sha256, count, at: now });
  while (rest.length > MAX_SKIP_ENTRIES) rest.shift();
  await storage.set({ [FAILURE_KEY]: rest.length === 1 ? rest[0]! : rest });
  return { count, skipped: false };
}

/** Clear any persisted post-preparing refusal counter once `(pointer.id, pointer.sha256)` loads cleanly. */
export async function clearFailure(
  storage: SkipStorage,
  pointer: Pick<ReleasePointer, "id" | "sha256">,
  now = Date.now(),
): Promise<void> {
  const existing = await readFailures(storage, now);
  const rest = existing.filter((e) => !(e.id === pointer.id && e.sha256 === pointer.sha256));
  if (rest.length === existing.length) return;
  if (rest.length === 0) await storage.remove(FAILURE_KEY);
  else await storage.set({ [FAILURE_KEY]: rest.length === 1 ? rest[0]! : rest });
}
