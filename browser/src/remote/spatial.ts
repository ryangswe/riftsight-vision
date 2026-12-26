// SPDX-License-Identifier: Apache-2.0
// The zero-OpenCV spatial-patch stage (`spatial.bin`) under a remote release (rules S1-S3),
// parallel to geometric.ts:
//
//   S1 the pointer's `spatial` is absent or malformed, or the settings say `spatial: false`:
//      the remote release runs, with the spatial stage off.
//   S2 the stage's settings file (vision/releases/<id>/spatial.json) is fetched and checked: its
//      SHA-256 is the pointer's, it is JSON, and its `index.path` resolves on the settings origin
//      under /vision/releases/<16 hex>/spatial.bin or /vision/spatial/<16 hex>/spatial.bin.
//      Anything else: stage off.
//   S3 the worker checks the spatial index itself (CVSPAT header, bank binding, recognizer spatial
//      shape, and SHA-256 on full 200 OK loads); a refusal turns only the spatial stage off and
//      never fails the release.

import type { LoadRequest } from "./choose.js";
import { readResponseBytes } from "../response-bytes.js";

export interface SpatialPointer {
  path: string;
  sha256: string;
  indexSha256: string;
}

export type SpatialField = { kind: "absent" } | { kind: "malformed"; key: string } | { kind: "pointer"; spatial: SpatialPointer };

const ID = /^[0-9a-f]{16}$/;
const SHA256 = /^[0-9a-f]{64}$/;
/** Where a spatial index binary may live on the settings origin. */
export const SPATIAL_INDEX_PATH = /^\/vision\/(?:releases|spatial)\/[0-9a-f]{16}\/spatial(?:-[0-9a-f]{16})?\.bin$/;
export const SPATIAL_TIMEOUT_MS = 10_000;
/** The spatial settings JSON is a few hundred bytes; cap well above normal size. */
export const SPATIAL_MAX_BYTES = 256 * 1024;

const FETCH_OPTIONS: RequestInit = { credentials: "omit", referrerPolicy: "no-referrer", cache: "default" };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The `spatial` part of a settings file's `release` (or `releases[]` entry), as written. */
export function parseSpatialPointer(release: unknown): SpatialField {
  if (!isObject(release)) return { kind: "absent" };
  const raw = release.spatial;
  if (raw === null || raw === undefined) return { kind: "absent" };
  if (!isObject(raw)) return { kind: "malformed", key: "spatial" };
  const id = release.id;
  if (typeof id !== "string" || !ID.test(id)) return { kind: "malformed", key: "id" };
  const { path, sha256, indexSha256 } = raw;
  if (typeof path !== "string" || path !== `vision/releases/${id}/spatial.json`) return { kind: "malformed", key: "path" };
  if (typeof sha256 !== "string" || !SHA256.test(sha256)) return { kind: "malformed", key: "sha256" };
  if (typeof indexSha256 !== "string" || !SHA256.test(indexSha256)) return { kind: "malformed", key: "indexSha256" };
  return { kind: "pointer", spatial: { path, sha256, indexSha256 } };
}

export interface SpatialRemoteDeps {
  fetch: typeof fetch;
  sha256Hex(bytes: ArrayBuffer): Promise<string>;
  settingsUrl: string;
  timeoutMs?: number;
}

export type SpatialCheck =
  | { ok: true; url: string; settingsSha256: string; indexSha256: string }
  | { ok: false; reason: "spatial-setting" | "spatial-absent" | `spatial-malformed:${string}` | "spatial-unreachable" | "spatial-sha" | "spatial-shape" };

/** Rules S1 and S2: the spatial stage's part of a remote release load request, or why it is off. */
export async function checkRemoteSpatial(field: SpatialField, stageOn: boolean, deps: SpatialRemoteDeps): Promise<SpatialCheck> {
  if (!stageOn) return { ok: false, reason: "spatial-setting" };
  if (field.kind === "absent") return { ok: false, reason: "spatial-absent" };
  if (field.kind === "malformed") return { ok: false, reason: `spatial-malformed:${field.key}` };
  const s = field.spatial;
  const url = new URL(s.path, deps.settingsUrl).href;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? SPATIAL_TIMEOUT_MS);
  let bytes: ArrayBuffer;
  try {
    const response = await deps.fetch(url, { ...FETCH_OPTIONS, signal: controller.signal });
    if (!response.ok) return { ok: false, reason: "spatial-unreachable" };
    bytes = await readResponseBytes(response);
  } catch {
    return { ok: false, reason: "spatial-unreachable" };
  } finally {
    clearTimeout(timer);
  }
  if (bytes.byteLength > SPATIAL_MAX_BYTES || (await deps.sha256Hex(bytes)) !== s.sha256) return { ok: false, reason: "spatial-sha" };
  let settings: unknown;
  try {
    settings = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return { ok: false, reason: "spatial-shape" };
  }
  const index = isObject(settings) && isObject(settings.index) ? settings.index : null;
  if (!index || typeof index.path !== "string") return { ok: false, reason: "spatial-shape" };
  let indexUrl: URL;
  try {
    indexUrl = new URL(index.path, url);
  } catch {
    return { ok: false, reason: "spatial-shape" };
  }
  const settingsOrigin = new URL(deps.settingsUrl).origin;
  if (
    indexUrl.origin !== settingsOrigin ||
    indexUrl.username !== "" ||
    indexUrl.password !== "" ||
    indexUrl.search !== "" ||
    indexUrl.hash !== "" ||
    !SPATIAL_INDEX_PATH.test(indexUrl.pathname)
  ) {
    return { ok: false, reason: "spatial-shape" };
  }
  return { ok: true, url, settingsSha256: s.sha256, indexSha256: s.indexSha256 };
}

/** Bundled fallback request when falling back from a remote release: keeps bundled spatial only if
 *  the remote pointer named the same spatial index SHA-256 (or had none). */
export function spatialFallbackRequest(bundled: LoadRequest, field: SpatialField): LoadRequest {
  const pointerIndex = field.kind === "pointer" ? field.spatial.indexSha256 : null;
  if (bundled.spatialIndexSha256 !== undefined && (pointerIndex === null || pointerIndex === bundled.spatialIndexSha256)) {
    return bundled;
  }
  const { spatialUrl: _url, spatialSettingsSha256: _settingsSha, spatialIndexSha256: _sha, spatialLazy: _lazy, spatialWatchdog: _wd, ...plain } = bundled;
  return plain;
}

/** Log line for a remote release's spatial stage decision. */
export function spatialLine(name: string, pointer: string, check: SpatialCheck): string {
  return check.ok
    ? `[${name}] spatial source=remote reason=ok pointer=${pointer} index=${check.indexSha256.slice(0, 16)}`
    : `[${name}] spatial source=off reason=${check.reason} pointer=${pointer}`;
}
