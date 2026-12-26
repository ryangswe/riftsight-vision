// SPDX-License-Identifier: Apache-2.0
// Which release a page loads, once, when its compute frame starts (docs/remote-releases.md, "Load
// sequence"): the settings in effect are read once; rules 1-5 (pointer.ts) need no network; a
// remote release is then fetched and checked (remote-load.ts), and its card facts are built from
// the catalog it hands the worker. Anything that fails gives the bundled release.

import type { WorkerRequest } from "../messages.js";
import type { CardTable } from "./card-table.js";
import {
  addSkip,
  clearFailure,
  clearStaleSkip,
  decide,
  parsePointer,
  parsePointers,
  rankPointers,
  readSkips,
  recordPostPreparingFailure,
  SKIP_KEY,
  type SkipEntry,
  type SkipStorage,
} from "./pointer.js";
import type { ReleasePointer } from "./pointer.js";
import { loadRemoteRelease, type RemoteLoadDeps } from "./remote-load.js";

/** The runtime worker's `load` request. */
export type LoadRequest = Extract<WorkerRequest, { kind: "load" }>;

/** What `chooseRelease` decided for this page. */
export type RemoteReleaseChoice =
  | {
      source: "bundled";
      reason: string;
      pointer: ReleasePointer | null;
      downloaded: number;
      ms: number;
      /** The bundled request to use instead of the page's own (a fallback from a remote release
       *  may load it with the geometric stage off, geometric.ts). */
      request?: LoadRequest;
    }
  | {
      source: "remote";
      pointer: ReleasePointer;
      /** The load request with the release's files. */
      request: LoadRequest;
      /** The bundled request a fallback from this release uses (rules 10-11). */
      fallback?: LoadRequest;
      /** The card facts of that release's catalog, built before the load (docs/remote-releases.md, "Card facts"). */
      facts: CardTable;
      reused: number;
      downloaded: number;
      ms: number;
    };

/** One decision, for the log line (docs/remote-releases.md, "Logging"). */
export interface ReleaseDecision {
  source: "remote" | "bundled";
  reason: string;
  pointer: string | null;
  reused: number;
  downloaded: number;
  ms: number;
}

export interface ChooseDeps extends Omit<RemoteLoadDeps, "onDownloading"> {
  storage: SkipStorage;
  /** The settings in effect: their `release` field as written. */
  readReleaseField(): Promise<unknown>;
  /** Optional version-targeted `releases[]` field from the settings in effect. When provided,
   *  `parsePointers` picks the highest matching `minimumExtensionVersion` for `running` and
   *  falls back to `readReleaseField()`. */
  readReleasesField?(): Promise<unknown>;
  /** Optional capability flag: set `true` when the browser/device has a usable WebGPU adapter
   *  so `requiresWebGpu: true` pointers in `releases[]` (or `release`) are eligible. Defaults to `false`. */
  webGpuAvailable?: boolean;
  /** The running extension's version. */
  running: string;
  now(): number;
  /** The bundled release's request (wasmPaths reused for a remote load). */
  bundled: LoadRequest;
  /** The card facts table for a catalog (the build's rule). */
  buildCardTable(catalog: unknown): CardTable;
}

/** The bundled release's id, from its document inside the extension. */
async function bundledId(deps: ChooseDeps): Promise<string> {
  const response = await deps.fetch(deps.extensionUrl("release/release.json"));
  const doc = (await response.json()) as { id?: unknown };
  if (typeof doc.id !== "string") throw new Error("the bundled release has no id");
  return doc.id;
}

export async function chooseRelease(deps: ChooseDeps, hooks: { onDownloading(): void }): Promise<RemoteReleaseChoice> {
  const t0 = deps.now();
  const ms = (): number => Math.round(deps.now() - t0);
  const releaseRaw = await deps.readReleaseField();
  const releasesRaw = deps.readReleasesField ? await deps.readReleasesField() : undefined;
  const webGpuAvailable = deps.webGpuAvailable === true;
  const settings = { release: releaseRaw, releases: releasesRaw };
  const primaryField = deps.readReleasesField
    ? parsePointers(settings, deps.running, { webGpuAvailable })
    : parsePointer(releaseRaw);
  const ranked = deps.readReleasesField
    ? rankPointers(settings, deps.running, { webGpuAvailable })
    : primaryField.kind === "pointer"
      ? [{ pointer: primaryField.pointer, raw: releaseRaw }]
      : [];

  const nowMs = Date.now();
  let skips: SkipEntry[] = await readSkips(deps.storage, nowMs);
  if (skips.length > 0) {
    if (ranked.length <= 1) {
      const kept = await clearStaleSkip(deps.storage, primaryField, skips[0]!);
      skips = kept ? [kept] : [];
    } else {
      const kept = skips.filter((s) => ranked.some((r) => r.pointer.id === s.id && r.pointer.sha256 === s.sha256));
      if (kept.length !== skips.length) {
        if (kept.length === 0) await deps.storage.remove(SKIP_KEY);
        else await deps.storage.set({ [SKIP_KEY]: kept.length === 1 ? kept[0]! : kept });
      }
      skips = kept;
    }
  }

  const currentBundledId = await bundledId(deps);
  if (ranked.length === 0) {
    const d = decide({
      field: primaryField,
      running: deps.running,
      bundledId: currentBundledId,
      skip: skips[0] ?? null,
      webGpuAvailable,
    });
    return { source: "bundled", reason: d.source === "bundled" ? d.reason : "absent", pointer: d.pointer, downloaded: 0, ms: ms() };
  }

  let totalDownloaded = 0;
  let lastReason = "absent";
  let lastPointer: ReleasePointer | null = ranked[0]!.pointer;

  for (let i = 0; i < ranked.length; i += 1) {
    const cand = ranked[i]!.pointer;
    const hasFallback = i + 1 < ranked.length;
    const candSkip = skips.find((s) => s.id === cand.id && s.sha256 === cand.sha256) ?? null;
    const d = decide({
      field: { kind: "pointer", pointer: cand },
      running: deps.running,
      bundledId: currentBundledId,
      skip: candSkip,
      webGpuAvailable,
    });
    if (d.source === "bundled") {
      lastReason = d.reason;
      lastPointer = d.pointer;
      // Only cascade past a skipped/incompatible higher tier; if top tier matches bundled, use bundled directly.
      if (hasFallback && (d.reason.startsWith("skipped:") || d.reason === "webgpu-required")) {
        continue;
      }
      return { source: "bundled", reason: d.reason, pointer: d.pointer, downloaded: totalDownloaded, ms: ms() };
    }

    const loaded = await loadRemoteRelease(d.pointer, { ...deps, onDownloading: hooks.onDownloading });
    totalDownloaded += loaded.downloaded;
    if (!loaded.ok) {
      if (loaded.record) skips = await addSkip(deps.storage, { id: d.pointer.id, sha256: d.pointer.sha256, reason: loaded.reason, at: Date.now() });
      lastReason = loaded.reason;
      lastPointer = d.pointer;
      if (hasFallback) continue;
      return { source: "bundled", reason: loaded.reason, pointer: d.pointer, downloaded: totalDownloaded, ms: ms() };
    }
    // The facts are built now, from the very bytes the worker gets (docs/remote-releases.md, "Card facts"); the frame adopts
    // them only if the worker confirms this release.
    let facts: CardTable;
    try {
      facts = deps.buildCardTable(JSON.parse(await loaded.catalog.text()));
    } catch {
      lastReason = "catalog-unreadable";
      lastPointer = d.pointer;
      if (hasFallback) continue;
      return { source: "bundled", reason: "catalog-unreadable", pointer: d.pointer, downloaded: totalDownloaded, ms: ms() };
    }
    const request: LoadRequest = {
      kind: "load",
      releaseUrl: "release.json",
      files: loaded.files,
      ...(deps.bundled.wasmPaths !== undefined ? { wasmPaths: deps.bundled.wasmPaths } : {}),
    };
    return {
      source: "remote",
      pointer: d.pointer,
      request,
      facts,
      reused: loaded.reused,
      downloaded: totalDownloaded,
      ms: ms(),
    };
  }

  return { source: "bundled", reason: lastReason, pointer: lastPointer, downloaded: totalDownloaded, ms: ms() };
}

/** Record a release not to try again for 24 h (docs/remote-releases.md, "The skip-list"). */
export async function recordSkip(storage: SkipStorage, pointer: ReleasePointer, reason: string): Promise<void> {
  await addSkip(storage, { id: pointer.id, sha256: pointer.sha256, reason, at: Date.now() });
}

/** Record one post-preparing runtime refusal and skip-list the pointer once consecutive refusals hit the threshold. */
export async function recordRuntimeFailure(
  storage: SkipStorage,
  pointer: ReleasePointer,
  reason: string,
): Promise<{ count: number; skipped: boolean }> {
  return recordPostPreparingFailure(storage, pointer, reason, Date.now());
}

/** Clear consecutive post-preparing refusal history after a remote release loads cleanly. */
export async function clearRuntimeFailure(storage: SkipStorage, pointer: Pick<ReleasePointer, "id" | "sha256">): Promise<void> {
  await clearFailure(storage, pointer, Date.now());
}

/** The log line of one decision (docs/remote-releases.md, "Logging"): no page, channel, video, frame or card. */
export function decisionLine(name: string, d: { source: string; reason: string; pointer: string | null; reused: number; downloaded: number; ms: number }, bundled: string): string {
  return `[${name}] release source=${d.source} reason=${d.reason} pointer=${d.pointer ?? "-"} bundled=${bundled} reused=${d.reused}/5 downloaded=${d.downloaded} ms=${d.ms}`;
}
