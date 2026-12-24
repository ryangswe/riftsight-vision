// SPDX-License-Identifier: Apache-2.0
// Push Host v2: the content realm.
//
// Replaces the cross-frame capture polling loop (`createCaptureControl` + `lifecycleStep`) with:
//   - one `PushHoverController` state machine (pointer authority, hold, cadence, idle unload,
//     1-restart crash fallback, optional Phase-2 ambient idle scheduling),
//   - `attachVideoFrameCounter` (`requestVideoFrameCallback`) so still video frames trigger ZERO
//     extra grabs and switching between cards uses zero-capture `hover-cached`, and
//   - `createPushPortClient` for a nonce-bound private `MessagePort` to the compute iframe.
//
// Zero extension API globals, zero model runtime, zero dynamic code (bundle-purity safe).

import { type AnalysisWidth, type ClientBox, fractionIn } from "../capture.js";
import { type FractionBox, MAX_FRAME_SIDE, type ShownCard } from "../compute-messages.js";
import { createSourceCanvas, type GrabDeps, grabFrame, type SourceCanvas } from "../page-capture.js";
import type { AmbientMode } from "../pipeline.js";
import {
  type AmbientCard,
  attachVideoFrameCounter,
  DEFAULT_PUSH_LIMITS,
  type GrabbedFrame,
  type PushBox,
  type PushHoverCard,
  PushHoverController,
  type PushLimits,
  type VideoFrameSource,
} from "../push-hover.js";
import { HIDE_DELAY_MS, type HostContent, type HostContentEnv } from "./content.js";
import { CardOutline, outlinePlace } from "./outline.js";
import type { StorageChange } from "./settings-core.js";
import { type PagePolicy, pagePolicy } from "./site-policy.js";
import { createSwitches, ENABLED_KEY } from "./switches.js";
import { createVideoPick, pictureOf } from "./video-pick.js";
import { createViewFrame, FRAME_STYLE, fromViewFrame, mountHost, type ViewFrame, viewFrameHandle } from "./view.js";
import { createPushPortClient, type PushMessageChannel, type PushNonceSender, type PushPortClient } from "./push-port.js";

export interface PushHostContentEnv extends HostContentEnv {
  /** Out-of-band extension runtime sender for the bind nonce (e.g. wrapper around runtime.sendMessage). */
  sendNonce: PushNonceSender;
  /** Ambient overlay strategy. Default `"off"`. */
  ambientMode?: AmbientMode;
  /** Called with detector face boxes when `ambientMode` is `"boxes"` or `"recognized-idle"`. */
  onAmbientBoxes?: (boxes: readonly PushBox[]) => void;
  /** Called with incrementally recognized off-pointer cards when `ambientMode === "recognized-idle"`. */
  onAmbientCards?: (cards: readonly AmbientCard[]) => void;
  /** Optional overrides for `PushHoverController` limits (grace, linger, cadence, idleUnloadMs, ...). */
  limits?: Partial<PushLimits>;
  /** Optional `grabFrame` overrides (useful in tests). */
  grab?: GrabDeps;
  /** Optional `MessageChannel` factory (useful in tests). */
  createChannel?: () => PushMessageChannel;
}

type Changes = Record<string, StorageChange | undefined>;

interface ViewSlot {
  element: HTMLIFrameElement;
  handle: ViewFrame;
}

const defaultTimers = {
  set: (fn: () => void, ms: number): unknown => setTimeout(fn, ms),
  clear: (handle: unknown): void => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

const DEFAULT_ANALYSIS_WIDTH: AnalysisWidth = { min: 720, max: 1920 };
const MAX_IDLE_POLL_MS = 5_000;

function toShownCard(card: PushHoverCard): ShownCard {
  return {
    cardId: card.cardId,
    name: card.name,
    ...(card.releaseId !== undefined ? { releaseId: card.releaseId } : {}),
    box: { ...card.box },
    others: card.others.map((b) => ({ ...b })),
    ...(card.rotation !== undefined && card.localWidth !== undefined && card.localHeight !== undefined
      ? { rotation: card.rotation, localWidth: card.localWidth, localHeight: card.localHeight }
      : {}),
    ...(card.held ? { held: true as const } : {}),
  };
}

/**
 * Start Push Host v2 in the video page's content script.
 * Keeps the exact `HostContent` handle and `ViewAdapter` / `CardOutline` contract while replacing
 * the legacy polling capture control with `PushHoverController` + private `MessagePort`.
 */
export function startPushHostContent(env: PushHostContentEnv): HostContent {
  const { config, win, doc, view: adapter } = env;
  const now = env.now ?? ((): number => performance.now());
  const timers = env.timers ?? defaultTimers;
  const origin = env.extensionUrl("").replace(/\/$/, "");
  const switches = createSwitches(env.storage, env.storageChanges);
  const idleUnloadMs = env.limits?.idleUnloadMs ?? DEFAULT_PUSH_LIMITS.idleUnloadMs;
  const idleCheckIntervalMs = Math.max(50, Math.min(MAX_IDLE_POLL_MS, Math.floor(idleUnloadMs / 4)));

  let stopped = false;
  let enabled = true;
  let switchHeard = false;
  let keepCardHeard = false;
  let unloadedIdle = false;
  let analysisWidth: AnalysisWidth = { ...DEFAULT_ANALYSIS_WIDTH };

  let followed: HTMLVideoElement | null = null;
  let sourceCanvas: SourceCanvas = createSourceCanvas();
  let lastPlayingTime: number | null = null;
  let presentedFrameId = 0;
  let detachFrameCounter: (() => void) | null = null;
  let detachVideoListeners: (() => void) | null = null;
  let resizeObserver: ResizeObserver | null = null;

  let computeFrame: HTMLIFrameElement | null = null;
  let portClient: PushPortClient | null = null;
  let viewSlot: ViewSlot | null = null;
  let outline: CardOutline | null = null;
  let frameVisible = false;
  let shown: ShownCard | null = null;
  let displayed: ShownCard | null = null;
  let hideTimer: unknown = null;
  let idleTimer: unknown = null;
  let layoutFrame: number | null = null;
  let layoutPending = false;

  const pick = createVideoPick({ doc, now, onChange: (video) => follow(video) });

  function policyNow(): PagePolicy {
    try {
      return pagePolicy(new URL(win.location.href), config);
    } catch {
      return { active: false };
    }
  }

  // ------------------------------------------------------------------ frames & view
  function removeCompute(): void {
    computeFrame?.remove();
    computeFrame = null;
    portClient = null;
  }

  function makeCompute(): HTMLIFrameElement {
    const frame = doc.createElement("iframe");
    frame.setAttribute("aria-hidden", "true");
    frame.tabIndex = -1;
    frame.style.cssText = `${FRAME_STYLE}width:1px;height:1px;left:-10px;top:-10px;opacity:0;pointer-events:none;`;
    frame.src = env.extensionUrl(config.frames.compute);
    doc.documentElement.appendChild(frame);
    computeFrame = frame;
    return frame;
  }

  function dropView(): void {
    if (!viewSlot) return;
    viewSlot.element.remove();
    viewSlot = null;
    frameVisible = false;
    outline?.remove();
    outline = null;
    adapter.detach();
  }

  function makeView(): void {
    const host = mountHost(doc);
    const element = createViewFrame(doc, host, env.extensionUrl(config.frames.view), adapter.look);
    viewSlot = { element, handle: viewFrameHandle(element, origin) };
    frameVisible = false;
    outline?.remove();
    outline = new CardOutline(host, config);
    adapter.attach(viewSlot.handle);
  }

  function ensureView(): void {
    if (!viewSlot?.element.isConnected) {
      dropView();
      makeView();
    }
  }

  function removeFrames(): void {
    clearHide();
    stopIdleTimer();
    shown = null;
    displayed = null;
    removeCompute();
    dropView();
  }

  // ------------------------------------------------------------------ idle check timer
  function stopIdleTimer(): void {
    if (idleTimer !== null) {
      timers.clear(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleIdleCheck(): void {
    if (stopped || idleTimer !== null || controller.state.worker !== "ready") return;
    idleTimer = timers.set(() => {
      idleTimer = null;
      if (stopped) return;
      controller.checkIdle();
      if (controller.state.worker === "ready") scheduleIdleCheck();
    }, idleCheckIntervalMs);
  }

  // ------------------------------------------------------------------ card & outline
  function clearHide(): void {
    if (hideTimer !== null) {
      timers.clear(hideTimer);
      hideTimer = null;
    }
  }

  function setVisible(visible: boolean): void {
    frameVisible = visible;
    if (viewSlot) viewSlot.element.style.visibility = visible ? "visible" : "hidden";
  }

  function showCard(card: ShownCard): void {
    const video = followed;
    if (!video || !enabled || stopped) return;
    ensureView();
    const picture = pictureOf(video);
    const toBox = (b: FractionBox): ClientBox => ({
      left: picture.left + b.x * picture.width,
      top: picture.top + b.y * picture.height,
      width: b.width * picture.width,
      height: b.height * picture.height,
    });
    const layout = {
      picture,
      card: toBox(card.box),
      others: (card.others ?? []).map(toBox),
      viewport: { width: win.innerWidth, height: win.innerHeight },
      minTop: video.getBoundingClientRect().top,
      visible: frameVisible,
    };
    displayed = card;
    const ready = adapter.show(card, layout);
    setVisible(ready);
    if (outline && !outline.element.isConnected) {
      outline = new CardOutline(viewSlot?.element.parentElement ?? mountHost(doc), config);
    }
    outline?.show(ready ? outlinePlace(picture, card, video.videoWidth > 0 && video.videoHeight > 0) : null);
  }

  function hideCard(): void {
    setVisible(false);
    if (displayed !== null) adapter.hide();
    displayed = null;
    outline?.hide();
  }

  function updateCard(): void {
    const card = shown;
    if (card && followed && enabled && !stopped) {
      clearHide();
      showCard(card);
      return;
    }
    if (displayed === null || hideTimer !== null) return;
    hideTimer = timers.set(() => {
      hideTimer = null;
      if (shown && followed && enabled && !stopped) return;
      hideCard();
    }, HIDE_DELAY_MS);
  }

  function showAgain(): void {
    const card = displayed;
    displayed = null;
    if (card && followed) showCard(card);
  }

  // ------------------------------------------------------------------ push controller
  const scheduleIdle = (run: () => void): (() => void) => {
    const ric = (win as Window & { requestIdleCallback?: (cb: () => void) => number; cancelIdleCallback?: (id: number) => void }).requestIdleCallback;
    const cic = (win as Window & { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback;
    if (typeof ric === "function") {
      const id = ric(run);
      return () => cic?.(id);
    }
    const handle = timers.set(run, 16);
    return () => timers.clear(handle);
  };

  const grabDeps: GrabDeps = {
    createCanvas: () => doc.createElement("canvas"),
    createImageBitmap: (canvas) => win.createImageBitmap(canvas),
    ...env.grab,
  };

  const controller = new PushHoverController({
    now,
    ...(env.limits ? { limits: env.limits } : {}),
    hold: "shown",
    ambientMode: env.ambientMode ?? "off",
    grabFrame: (): Promise<GrabbedFrame | null> | null => {
      const video = followed;
      if (stopped || !enabled || !video || !video.isConnected || !policyNow().active) return null;
      const frameIdSnapshot = presentedFrameId;
      return grabFrame({ video, source: sourceCanvas, lastPlayingTime }, analysisWidth, grabDeps).then((result) => {
        if (result.kind !== "frame") return null;
        if (stopped || !enabled || video !== followed || !video.isConnected || !policyNow().active) {
          result.bitmap.close();
          return null;
        }
        // Prefer requestVideoFrameCallback's monotonic counter; fall back to mediaTime-derived id
        // when paused or when RVFC has not fired yet so still frames still hit hover-cached.
        const fid = frameIdSnapshot > 0 ? frameIdSnapshot : Math.max(1, Math.round(result.mediaTime * 1000) + 1);
        if (presentedFrameId === 0) presentedFrameId = fid;
        return { bitmap: result.bitmap, frameId: fid };
      });
    },
    spawnWorker: (bundledFallback, onMessage) => {
      unloadedIdle = false;
      removeCompute();
      const frame = makeCompute();
      ensureView();
      const client = createPushPortClient({
        tag: config.tag,
        frame: () => (computeFrame === frame ? frame.contentWindow : null),
        frameOrigin: origin,
        sendNonce: env.sendNonce,
        bundledFallback,
        timers,
        ...(env.createChannel ? { createChannel: env.createChannel } : {}),
        onMessage,
        onClose: () => {
          if (computeFrame === frame) removeCompute();
        },
      });
      portClient = client;
      frame.addEventListener("load", () => {
        if (portClient === client) client.notifyFrameLoad();
      });
      return client;
    },
    onReady: (range) => {
      if (range && Number.isFinite(range.min) && Number.isFinite(range.max) && range.min > 0 && range.max >= range.min) {
        const max = Math.min(Math.round(range.max), MAX_FRAME_SIDE);
        analysisWidth = { min: Math.min(Math.round(range.min), max), max };
      }
      scheduleIdleCheck();
    },
    onIdle: () => {
      unloadedIdle = true;
      removeFrames();
    },
    onError: (reason) => {
      stopIdleTimer();
      console.warn(`${config.name}: the card recognition model did not load (${reason}).`);
    },
    onShown: (card) => {
      shown = card ? toShownCard(card) : null;
      updateCard();
    },
    ...(env.onAmbientBoxes ? { onAmbientBoxes: env.onAmbientBoxes } : {}),
    ...(env.onAmbientCards ? { onAmbientCards: env.onAmbientCards } : {}),
    scheduleIdle,
  });

  // ------------------------------------------------------------------ video following
  function follow(video: HTMLVideoElement | null): void {
    if (video === followed) return;
    detachFrameCounter?.();
    detachFrameCounter = null;
    detachVideoListeners?.();
    detachVideoListeners = null;
    resizeObserver?.disconnect();
    resizeObserver = null;

    const prev = followed;
    followed = video;
    sourceCanvas = createSourceCanvas();
    lastPlayingTime = null;
    presentedFrameId = 0;

    if (prev !== null) controller.onDiscontinuity();
    if (!video) return;

    detachFrameCounter = attachVideoFrameCounter(video as unknown as VideoFrameSource, (frames, mediaTimeSec) => {
      if (stopped || video !== followed) return;
      lastPlayingTime = mediaTimeSec;
      presentedFrameId = frames;
      controller.onVideoFrame(frames);
    });

    const onSeeking = (): void => {
      if (stopped || video !== followed) return;
      controller.onDiscontinuity();
    };
    const onEmptied = (): void => {
      if (stopped || video !== followed) return;
      sourceCanvas = createSourceCanvas();
      lastPlayingTime = null;
      presentedFrameId = 0;
      controller.onDiscontinuity();
    };
    const onLoadedData = (): void => {
      if (stopped || video !== followed) return;
      presentedFrameId += 1;
      controller.onVideoFrame(presentedFrameId);
    };
    const onTimeUpdate = (): void => {
      if (stopped || video !== followed) return;
      if (!video.paused && !video.ended) lastPlayingTime = video.currentTime;
    };
    video.addEventListener("seeking", onSeeking);
    video.addEventListener("emptied", onEmptied);
    video.addEventListener("loadeddata", onLoadedData);
    video.addEventListener("timeupdate", onTimeUpdate);
    detachVideoListeners = () => {
      video.removeEventListener("seeking", onSeeking);
      video.removeEventListener("emptied", onEmptied);
      video.removeEventListener("loadeddata", onLoadedData);
      video.removeEventListener("timeupdate", onTimeUpdate);
    };

    const Observer = (win as Window & typeof globalThis).ResizeObserver;
    if (typeof Observer === "function") {
      resizeObserver = new Observer(() => onLayout());
      resizeObserver.observe(video);
    }
  }

  function detachVideo(): void {
    if (followed !== null) follow(null);
    pick.clear();
  }

  // ------------------------------------------------------------------ page events
  function onLayout(): void {
    if (stopped || displayed === null || layoutPending) return;
    layoutPending = true;
    const handle = win.requestAnimationFrame(() => {
      layoutPending = false;
      layoutFrame = null;
      if (displayed && followed) showCard(displayed);
    });
    if (layoutPending) layoutFrame = handle;
  }

  const onScroll = (event: Event): void => {
    const target = event.target as (Node & { contains?: (node: Node) => boolean }) | null;
    if (target === doc || target === doc.documentElement || target === doc.body || target === doc.scrollingElement) {
      onLayout();
      return;
    }
    if (followed && typeof target?.contains === "function" && target.contains(followed)) onLayout();
  };

  const onPointer = (event: Event): void => {
    const e = event as PointerEvent;
    if (stopped || !enabled || e.isTrusted !== true) return;
    const policy = policyNow();
    if (!policy.active) {
      controller.onLeave();
      detachVideo();
      return;
    }
    const video = pick.current();
    const frac = video ? fractionIn(pictureOf(video), e.clientX, e.clientY) : null;
    if (!frac) {
      controller.onLeave();
      return;
    }
    controller.onPointer({
      isTrusted: true,
      x: frac.x,
      y: frac.y,
      touch: e.pointerType === "touch",
    });
  };

  const onLeaveEvent = (): void => {
    if (stopped) return;
    controller.onLeave();
  };

  const onPlaying = (event: Event): void => {
    if (stopped || !enabled || event.isTrusted !== true) return;
    if (policyNow().active) pick.onPlaying(event);
  };

  const onVisibility = (): void => {
    if (doc.visibilityState === "hidden") controller.onLeave();
  };

  const onFullscreen = (): void => {
    if (stopped || !viewSlot) return;
    viewSlot.element.remove();
    viewSlot = null;
    makeView();
    showAgain();
  };

  const onMessage = (event: Event): void => {
    const e = event as MessageEvent;
    if (stopped || !viewSlot || !fromViewFrame(e, viewSlot.element, origin)) return;
    if (adapter.message(e.data)) updateCard();
  };

  // ------------------------------------------------------------------ switches
  function applyEnabled(on: boolean): void {
    if (stopped || on === enabled) return;
    enabled = on;
    if (!on) {
      unloadedIdle = false;
      controller.stop();
      removeFrames();
      detachVideo();
    }
  }

  const onStorage = (changes: Changes, area: string): void => {
    if (area !== "local" || !(ENABLED_KEY in changes)) return;
    switchHeard = true;
    applyEnabled(changes[ENABLED_KEY]?.newValue !== false);
  };

  // ------------------------------------------------------------------ start
  const capture = { capture: true, passive: true } as const;
  win.addEventListener("pointermove", onPointer, capture);
  win.addEventListener("pointerdown", onPointer, capture);
  win.addEventListener("pointercancel", onLeaveEvent, capture);
  win.addEventListener("blur", onLeaveEvent);
  win.addEventListener("message", onMessage);
  doc.addEventListener("pointerleave", onLeaveEvent);
  doc.addEventListener("playing", onPlaying, capture);
  doc.addEventListener("visibilitychange", onVisibility);
  doc.addEventListener("fullscreenchange", onFullscreen);
  win.addEventListener("resize", onLayout, { passive: true });
  doc.addEventListener("scroll", onScroll, capture);

  env.storageChanges.addListener(onStorage);
  const stopKeepCard = switches.watch({
    keepCard: (on) => {
      keepCardHeard = true;
      controller.setHold(on ? "reading" : "shown");
    },
  });
  void switches.enabled().then(
    (on) => {
      if (!switchHeard) applyEnabled(on);
    },
    () => {},
  );
  void switches.keepCard().then(
    (on) => {
      if (!stopped && !keepCardHeard && on) controller.setHold("reading");
    },
    () => {},
  );

  return {
    relayout: onLayout,
    get state() {
      if (stopped || !enabled) return "off";
      if (controller.state.worker === "ready" || controller.state.worker === "loading") return "live";
      if (unloadedIdle) return "idle";
      return "waiting";
    },
    stop() {
      if (stopped) return;
      stopped = true;
      win.removeEventListener("pointermove", onPointer, capture);
      win.removeEventListener("pointerdown", onPointer, capture);
      win.removeEventListener("pointercancel", onLeaveEvent, capture);
      win.removeEventListener("blur", onLeaveEvent);
      win.removeEventListener("message", onMessage);
      doc.removeEventListener("pointerleave", onLeaveEvent);
      doc.removeEventListener("playing", onPlaying, capture);
      doc.removeEventListener("visibilitychange", onVisibility);
      doc.removeEventListener("fullscreenchange", onFullscreen);
      win.removeEventListener("resize", onLayout);
      doc.removeEventListener("scroll", onScroll, capture);
      env.storageChanges.removeListener(onStorage);
      stopKeepCard();
      controller.stop();
      removeFrames();
      if (layoutFrame !== null) win.cancelAnimationFrame(layoutFrame);
      layoutFrame = null;
      layoutPending = false;
      detachVideo();
    },
  };
}
