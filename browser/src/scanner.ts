// SPDX-License-Identifier: Apache-2.0
// Debounced card-appearance scanner and video-scan primitive (game-agnostic).
//
// Shared by live stream suggestion rails (e.g., broadcast co-stream "Newly Seen Cards") and
// offline VOD indexers. Reuses `TileMadGate` (with overlay/facecam `excludeRects` masking) and
// `CropDiffCache` (via `Pipeline.analyze(..., { reuseCropDiff: true })`) so static scenes do
// zero detector/recognizer work and unchanged cards on active scenes are not re-embedded.

import type { Frame } from "./detector/detector.js";
import { DISCONTINUITY_FORWARD_SEC, type FrameAnalysis, isDiscontinuity, type Pipeline } from "./pipeline.js";
import type { AllowlistOptions } from "./recognizer.js";
import { DEFAULT_TILE_MAD_THRESHOLD, TileMadGate } from "./tile-mad.js";

/** Normalized `[0..1]` rectangle on the video frame. */
export interface NormalizedRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** One timestamped normalized box observation inside a confirmed card appearance. */
export interface AppearanceBox {
  tSec: number;
  box: NormalizedRect;
  score: number;
}

/** One debounced appearance interval of a confirmed card. */
export interface CardAppearance {
  cardId: string;
  name: string | null;
  tFirstSec: number;
  tLastSec: number;
  /** Number of non-static frames in which this card was sighted during this interval. */
  sightings: number;
  bestScore: number;
  /** Latest normalized `[0..1]` box for quick UI consumption. */
  box: NormalizedRect;
  /** Bounded sample of timestamped boxes for VOD indexing and replay. */
  boxes: AppearanceBox[];
  /** True while the card has not disappeared (or finished). */
  active: boolean;
}

export type AppearanceEventKind = "appear" | "update" | "disappear";

export interface AppearanceEvent {
  kind: AppearanceEventKind;
  appearance: CardAppearance;
}

export interface ScannerOptions extends AllowlistOptions {
  /** When > 0, populate `FaceResult.topK` on each returned `FrameAnalysis`. */
  topK?: number;
  /** Normalized `[0..1]` overlay/facecam exclusion rects filtered before recognition and masked in `TileMadGate`. */
  excludeRects?: readonly NormalizedRect[];
  /** Minimum fraction of a face box's area intersecting an `excludeRect` to ignore it. Default `0.5`. */
  excludeOverlap?: number;
  /** Accepted sightings required within `confirmWindowSec` before emitting `"appear"`. Default `2`. */
  confirmFrames?: number;
  /** Sliding window (seconds) in which `confirmFrames` sightings must occur. Default `3.0`. */
  confirmWindowSec?: number;
  /** Absence duration (seconds) on non-static frames before closing an active appearance. Default `4.0`. */
  disappearAfterSec?: number;
  /** Default suppression cooldown (seconds) applied by `suppress(cardId)`. Default `0` (suppress until cleared). */
  cooldownSec?: number;
  /** 8x6 Tile-Max MAD threshold (0..255). Set `<= 0` to disable static-frame skipping. Default `3.0`. */
  tileMadThreshold?: number;
  /** True reuses `Pipeline`'s 16x16 crop-diff cache across non-static frames. Default `true`. */
  reuseCropDiff?: boolean;
  /** Maximum box samples stored per appearance interval (bounds memory on long streams). Default `16`. */
  maxBoxesPerAppearance?: number;
  /** Forward jump (seconds) treated as a seek discontinuity. Default `5`. */
  discontinuityForwardSec?: number;
  /** Optional listener invoked synchronously for every `appear` / `update` / `disappear` event. */
  onEvent?: (event: AppearanceEvent) => void;
}

export interface ScanStepResult {
  analysis: FrameAnalysis | null;
  staticSkipped: boolean;
  events: readonly AppearanceEvent[];
  active: readonly CardAppearance[];
  suggestions: readonly CardAppearance[];
}

interface PendingSighting {
  tSec: number;
  name: string | null;
  score: number;
  box: NormalizedRect;
}

interface ActiveRecord {
  appearance: CardAppearance;
  lastSeenNonStaticSec: number;
  seenOnLastAnalyzedFrame: boolean;
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

function normalizeBox(raw: readonly [number, number, number, number], width: number, height: number): NormalizedRect {
  const [x, y, w, h] = raw;
  return {
    x: clamp01(x / width),
    y: clamp01(y / height),
    width: clamp01(w / width),
    height: clamp01(h / height),
  };
}

function appendBoundedBox(boxes: AppearanceBox[], entry: AppearanceBox, limit: number): void {
  const cap = Math.max(3, limit);
  boxes.push(entry);
  if (boxes.length <= cap) return;
  // Preserve first sighting (index 0), best-scoring sighting, and newest sightings.
  let bestIdx = 0;
  for (let i = 1; i < boxes.length; i++) {
    if (boxes[i]!.score > boxes[bestIdx]!.score) bestIdx = i;
  }
  const removeIdx = bestIdx === 1 ? 2 : 1;
  boxes.splice(removeIdx, 1);
}

function cloneAppearance(a: CardAppearance): CardAppearance {
  return {
    cardId: a.cardId,
    name: a.name,
    tFirstSec: a.tFirstSec,
    tLastSec: a.tLastSec,
    sightings: a.sightings,
    bestScore: a.bestScore,
    box: { ...a.box },
    boxes: a.boxes.map((b) => ({ tSec: b.tSec, score: b.score, box: { ...b.box } })),
    active: a.active,
  };
}

/**
 * Stateful debounced card-appearance scanner over a sequence of frames.
 * Push frames live with `push(frame, tSec)` or consume an entire video with `scanVideo()`.
 */
export class CardAppearanceScanner {
  private allowlistOpts: AllowlistOptions;
  private topK: number | undefined;
  private excludeRects: NormalizedRect[];
  private readonly excludeOverlap: number;
  private readonly confirmFrames: number;
  private readonly confirmWindowSec: number;
  private readonly disappearAfterSec: number;
  private readonly cooldownSec: number;
  private readonly tileMadThreshold: number;
  private readonly reuseCropDiff: boolean;
  private readonly maxBoxesPerAppearance: number;
  private readonly discontinuityForwardSec: number;
  private readonly onEvent?: (event: AppearanceEvent) => void;

  private readonly tileGate: TileMadGate | null;
  private readonly activeMap = new Map<string, ActiveRecord>();
  private readonly pendingMap = new Map<string, PendingSighting[]>();
  private readonly suppressedUntil = new Map<string, number>();
  private readonly allAppearances: CardAppearance[] = [];
  private lastTSec: number | null = null;
  private hasAnalyzed = false;
  private configDirty = false;

  constructor(
    private readonly pipeline: Pipeline,
    options: ScannerOptions = {},
  ) {
    this.allowlistOpts = {
      ...(options.allowlist !== undefined ? { allowlist: options.allowlist } : {}),
      ...(options.expandIdentityGroups !== undefined ? { expandIdentityGroups: options.expandIdentityGroups } : {}),
      ...(options.allowlistMode !== undefined ? { allowlistMode: options.allowlistMode } : {}),
      ...(options.allowlistBoost !== undefined ? { allowlistBoost: options.allowlistBoost } : {}),
    };
    this.topK = options.topK;
    this.excludeRects = (options.excludeRects ?? []).map((r) => ({ ...r }));
    this.excludeOverlap = options.excludeOverlap ?? 0.5;
    this.confirmFrames = Math.max(1, Math.floor(options.confirmFrames ?? 2));
    this.confirmWindowSec = Math.max(0, options.confirmWindowSec ?? 3.0);
    this.disappearAfterSec = Math.max(0, options.disappearAfterSec ?? 4.0);
    this.cooldownSec = Math.max(0, options.cooldownSec ?? 0);
    this.tileMadThreshold = options.tileMadThreshold ?? DEFAULT_TILE_MAD_THRESHOLD;
    this.reuseCropDiff = options.reuseCropDiff !== false;
    this.maxBoxesPerAppearance = Math.max(3, Math.floor(options.maxBoxesPerAppearance ?? 16));
    this.discontinuityForwardSec = options.discontinuityForwardSec ?? DISCONTINUITY_FORWARD_SEC;
    if (options.onEvent) this.onEvent = options.onEvent;
    this.tileGate = this.tileMadThreshold > 0 ? new TileMadGate(this.tileMadThreshold) : null;
  }

  /** Replace the active allowlist / prior options (marks the next frame dirty so static skip will re-evaluate). */
  setAllowlist(opts: AllowlistOptions): void {
    this.allowlistOpts = {
      ...(opts.allowlist !== undefined ? { allowlist: opts.allowlist } : {}),
      ...(opts.expandIdentityGroups !== undefined ? { expandIdentityGroups: opts.expandIdentityGroups } : {}),
      ...(opts.allowlistMode !== undefined ? { allowlistMode: opts.allowlistMode } : {}),
      ...(opts.allowlistBoost !== undefined ? { allowlistBoost: opts.allowlistBoost } : {}),
    };
    this.configDirty = true;
  }

  /** Replace normalized `[0..1]` overlay/facecam exclusion rectangles. */
  setExcludeRects(rects: readonly NormalizedRect[]): void {
    this.excludeRects = rects.map((r) => ({ ...r }));
    this.configDirty = true;
  }

  /** Suppress `cardId` from `suggestions()` for `durationSec` seconds (defaults to `cooldownSec`; `<= 0` suppresses until cleared). */
  suppress(cardId: string, durationSec?: number, nowSec?: number): void {
    const dur = durationSec ?? this.cooldownSec;
    const base = nowSec ?? this.lastTSec ?? 0;
    this.suppressedUntil.set(cardId, dur > 0 ? base + dur : Infinity);
  }

  /** Clear suppression for one `cardId`, or for all cards when omitted. */
  clearSuppression(cardId?: string): void {
    if (cardId === undefined) this.suppressedUntil.clear();
    else this.suppressedUntil.delete(cardId);
  }

  /** Reset a single card's active/pending/suppression state so its next sightings re-emit `"appear"`. */
  resetCard(cardId: string): void {
    const existing = this.activeMap.get(cardId);
    if (existing) {
      existing.appearance.active = false;
      this.activeMap.delete(cardId);
    }
    this.pendingMap.delete(cardId);
    this.suppressedUntil.delete(cardId);
  }

  /** Currently visible confirmed card appearances. */
  active(): CardAppearance[] {
    return [...this.activeMap.values()].map((r) => cloneAppearance(r.appearance));
  }

  /** Active, non-suppressed confirmed appearances ordered newest-first (then highest score), for live suggestion rails. */
  suggestions(maxCount?: number, nowSec?: number): CardAppearance[] {
    const t = nowSec ?? this.lastTSec ?? 0;
    const list: CardAppearance[] = [];
    for (const [cardId, rec] of this.activeMap) {
      const until = this.suppressedUntil.get(cardId);
      if (until !== undefined) {
        if (t < until) continue;
        this.suppressedUntil.delete(cardId);
      }
      list.push(cloneAppearance(rec.appearance));
    }
    list.sort((a, b) => b.tFirstSec - a.tFirstSec || b.bestScore - a.bestScore || (a.cardId < b.cardId ? -1 : 1));
    return maxCount !== undefined && maxCount >= 0 ? list.slice(0, maxCount) : list;
  }

  /** Every confirmed appearance interval observed since creation / last `reset()`, sorted by `tFirstSec`. */
  appearances(): CardAppearance[] {
    return this.allAppearances
      .map(cloneAppearance)
      .sort((a, b) => a.tFirstSec - b.tFirstSec || (a.cardId < b.cardId ? -1 : 1));
  }

  /** End all currently active appearances (e.g., at EOF of a VOD) and return the complete appearance list. */
  finish(): CardAppearance[] {
    const events: AppearanceEvent[] = [];
    this.closeAllActive(events);
    return this.appearances();
  }

  /** Reset all scanner state and caches. */
  reset(): void {
    this.activeMap.clear();
    this.pendingMap.clear();
    this.suppressedUntil.clear();
    this.allAppearances.length = 0;
    this.lastTSec = null;
    this.hasAnalyzed = false;
    this.configDirty = false;
    this.tileGate?.reset();
    this.pipeline.reset();
  }

  /** Push one video frame at timestamp `tSec` (seconds). */
  async push(frame: Frame, tSec: number, overrides?: Partial<AllowlistOptions & { topK?: number }>): Promise<ScanStepResult> {
    const events: AppearanceEvent[] = [];
    const discontinuity = isDiscontinuity(this.lastTSec, tSec, this.discontinuityForwardSec);
    if (discontinuity) {
      this.closeAllActive(events);
      this.pendingMap.clear();
      this.tileGate?.reset();
      this.hasAnalyzed = false;
    }
    this.lastTSec = tSec;

    const hasOverride = overrides !== undefined && Object.keys(overrides).length > 0;
    const hasPendingVerification = this.pendingMap.size > 0;
    let hasMissedActive = false;
    for (const rec of this.activeMap.values()) {
      if (!rec.seenOnLastAnalyzedFrame) {
        hasMissedActive = true;
        break;
      }
    }
    let checkedSig: Uint8Array | null = null;
    if (this.tileGate !== null && !this.configDirty && !hasOverride) {
      const checked = this.tileGate.check(frame, this.excludeRects);
      checkedSig = checked.signature;
      if (checked.staticFrame && this.hasAnalyzed && !hasPendingVerification && !hasMissedActive) {
        // Static scene with no pending sightings or recently missed active cards:
        // skip detector & recognizer while keeping verified active cards alive.
        for (const rec of this.activeMap.values()) {
          rec.appearance.tLastSec = tSec;
          rec.lastSeenNonStaticSec = tSec;
        }
        return {
          analysis: null,
          staticSkipped: true,
          events,
          active: this.active(),
          suggestions: this.suggestions(undefined, tSec),
        };
      }
    }

    const effAllowlist = overrides && "allowlist" in overrides ? overrides.allowlist : this.allowlistOpts.allowlist;
    const effExpand = overrides?.expandIdentityGroups ?? this.allowlistOpts.expandIdentityGroups;
    const effMode = overrides?.allowlistMode ?? this.allowlistOpts.allowlistMode;
    const effBoost = overrides?.allowlistBoost ?? this.allowlistOpts.allowlistBoost;
    const effTopK = overrides?.topK ?? this.topK;

    const analysis = await this.pipeline.analyze(frame, tSec, {
      tracks: false,
      discontinuityForwardSec: this.discontinuityForwardSec,
      reuseCropDiff: this.reuseCropDiff,
      ...(this.excludeRects.length > 0 ? { excludeRects: this.excludeRects, excludeOverlap: this.excludeOverlap } : {}),
      ...(effAllowlist !== undefined ? { allowlist: effAllowlist } : {}),
      ...(effExpand !== undefined ? { expandIdentityGroups: effExpand } : {}),
      ...(effMode !== undefined ? { allowlistMode: effMode } : {}),
      ...(effBoost !== undefined ? { allowlistBoost: effBoost } : {}),
      ...(effTopK !== undefined ? { topK: effTopK } : {}),
    });

    if (this.tileGate !== null) {
      const sig = checkedSig ?? this.tileGate.check(frame, this.excludeRects).signature;
      this.tileGate.commit(sig, frame.width, frame.height);
    }
    this.hasAnalyzed = true;
    this.configDirty = false;

    // Collect highest-scoring accepted sighting per cardId on this frame.
    const seen = new Map<string, { name: string | null; score: number; box: NormalizedRect }>();
    const { width, height } = analysis.frame;
    for (const b of analysis.boxes) {
      const f = b.face;
      if (!f || !f.accepted || f.cardId === null) continue;
      const prev = seen.get(f.cardId);
      if (prev && prev.score >= f.similarity) continue;
      seen.set(f.cardId, {
        name: f.name,
        score: f.similarity,
        box: normalizeBox(b.box, width, height),
      });
    }

    // 1. Update active cards or advance pending sightings toward confirmation.
    for (const [cardId, hit] of seen) {
      const activeRec = this.activeMap.get(cardId);
      if (activeRec) {
        const app = activeRec.appearance;
        app.tLastSec = tSec;
        app.sightings += 1;
        if (hit.score > app.bestScore) app.bestScore = hit.score;
        app.box = hit.box;
        appendBoundedBox(app.boxes, { tSec, box: hit.box, score: hit.score }, this.maxBoxesPerAppearance);
        activeRec.lastSeenNonStaticSec = tSec;
        activeRec.seenOnLastAnalyzedFrame = true;
        this.emit(events, "update", app);
        continue;
      }

      const list = this.pendingMap.get(cardId) ?? [];
      const minTime = tSec - this.confirmWindowSec;
      const fresh = list.filter((s) => s.tSec >= minTime);
      fresh.push({ tSec, name: hit.name, score: hit.score, box: hit.box });
      if (fresh.length >= this.confirmFrames) {
        this.pendingMap.delete(cardId);
        let bestScore = fresh[0]!.score;
        const boxes: AppearanceBox[] = [];
        for (const s of fresh) {
          if (s.score > bestScore) bestScore = s.score;
          appendBoundedBox(boxes, { tSec: s.tSec, box: s.box, score: s.score }, this.maxBoxesPerAppearance);
        }
        const app: CardAppearance = {
          cardId,
          name: hit.name,
          tFirstSec: fresh[0]!.tSec,
          tLastSec: tSec,
          sightings: fresh.length,
          bestScore,
          box: hit.box,
          boxes,
          active: true,
        };
        this.activeMap.set(cardId, { appearance: app, lastSeenNonStaticSec: tSec, seenOnLastAnalyzedFrame: true });
        this.allAppearances.push(app);
        this.emit(events, "appear", app);
      } else {
        this.pendingMap.set(cardId, fresh);
      }
    }

    // 2. Mark absent active cards as missed (blocking static-skip stretch) and expire past disappearAfterSec.
    for (const [cardId, rec] of [...this.activeMap.entries()]) {
      if (seen.has(cardId)) continue;
      rec.seenOnLastAnalyzedFrame = false;
      if (tSec - rec.lastSeenNonStaticSec >= this.disappearAfterSec) {
        rec.appearance.active = false;
        this.activeMap.delete(cardId);
        this.emit(events, "disappear", rec.appearance);
      }
    }

    // 3. Prune expired pending sightings.
    const minPendingTime = tSec - this.confirmWindowSec;
    for (const [cardId, list] of [...this.pendingMap.entries()]) {
      if (seen.has(cardId)) continue;
      const kept = list.filter((s) => s.tSec >= minPendingTime);
      if (kept.length === 0) this.pendingMap.delete(cardId);
      else this.pendingMap.set(cardId, kept);
    }

    return {
      analysis,
      staticSkipped: false,
      events,
      active: this.active(),
      suggestions: this.suggestions(undefined, tSec),
    };
  }

  private closeAllActive(events: AppearanceEvent[]): void {
    for (const [cardId, rec] of [...this.activeMap.entries()]) {
      rec.appearance.active = false;
      this.activeMap.delete(cardId);
      this.emit(events, "disappear", rec.appearance);
    }
  }

  private emit(events: AppearanceEvent[], kind: AppearanceEventKind, app: CardAppearance): void {
    const ev: AppearanceEvent = { kind, appearance: cloneAppearance(app) };
    events.push(ev);
    this.onEvent?.(ev);
  }
}

/**
 * Scan a video or frame sequence and return debounced `CardAppearance[]` records sorted by
 * `tFirstSec` (shared offline VOD indexing helper).
 */
export async function scanVideo(
  pipeline: Pipeline,
  frames: AsyncIterable<{ frame: Frame; tSec: number }> | Iterable<{ frame: Frame; tSec: number }>,
  options: ScannerOptions = {},
): Promise<CardAppearance[]> {
  const scanner = new CardAppearanceScanner(pipeline, options);
  for await (const item of frames) {
    await scanner.push(item.frame, item.tSec);
  }
  return scanner.finish();
}
