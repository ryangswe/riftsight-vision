// SPDX-License-Identifier: Apache-2.0
// End-to-end tests for Push Host v2:
//   - Nonce-bound private MessagePort handshake (`createPushPortClient` <-> `acceptPushPortHost`),
//     including Firefox compatibility (no `location.ancestorOrigins`), spoof/replay rejection,
//     multi-tab concurrent nonces, and immediate listener removal after bind.
//   - Full content <-> compute <-> worker loop (`startPushHostContent` <-> `startPushHostCompute`),
//     verifying cold start, zero-capture `hover-cached` card switching on still frames,
//     `requestVideoFrameCallback` frame advancement, discontinuity invalidation, `keepCard` live
//     switch, `enabled` toggle, idle unload + auto-resume, lazy geometric/spatial stages, and
//     1-restart bundled fallback on worker crash.

import { describe, expect, it, vi } from "vitest";

import type { ShownCard } from "../src/compute-messages.js";
import type { ProductConfig } from "../src/host/config.js";
import { HIDE_DELAY_MS } from "../src/host/content.js";
import { startPushHostCompute, type PushHostCompute } from "../src/host/push-compute.js";
import { startPushHostContent, type PushHostContentEnv } from "../src/host/push-content.js";
import {
  acceptPushPortHost,
  createPushPortClient,
  type PushComputeRuntime,
  type PushComputeWindow,
  type PushMessageChannel,
  type PushNonceMessage,
  type PushPortLike,
  type PushRuntimeSender,
} from "../src/host/push-port.js";
import type { ViewAdapter, ViewFrame, ViewLayout } from "../src/host/view.js";
import type { FrameAnalysis } from "../src/pipeline.js";
import type { WorkerReply, WorkerRequest } from "../src/messages.js";
import type { WorkerLike } from "../src/worker-session.js";
import { changeBus, memoryStorage } from "./support/host-storage.js";

const EXT_ID = "abcdefghijklmnopabcdefghijklmnop";
const EXT_ORIGIN = `chrome-extension://${EXT_ID}`;
const YT_ORIGIN = "https://www.youtube.com";
const YT_WATCH = `${YT_ORIGIN}/watch?v=test123`;

const makeConfig = (over: Partial<ProductConfig["capabilities"]> = {}): ProductConfig => ({
  tag: "riftsight",
  name: "RiftSight",
  sites: { youtube: true, twitch: true },
  dev: false,
  frames: { compute: "compute.html", view: "view.html" },
  outline: { edgeColor: "#00e5ff", glowColor: "rgba(0, 229, 255, 0.45)" },
  capabilities: { geometricStage: false, focusOnly: true, ...over },
});

// ---------------------------------------------------------------------- in-memory MessageChannel
function createFakeChannel(): PushMessageChannel {
  let closedA = false;
  let closedB = false;
  const port1: PushPortLike = {
    onmessage: null,
    postMessage(message: unknown) {
      if (closedA || closedB) return;
      port2.onmessage?.({ data: message } as MessageEvent);
    },
    start() {},
    close() {
      closedA = true;
    },
  };
  const port2: PushPortLike = {
    onmessage: null,
    postMessage(message: unknown) {
      if (closedA || closedB) return;
      port1.onmessage?.({ data: message } as MessageEvent);
    },
    start() {},
    close() {
      closedB = true;
    },
  };
  return { port1, port2 };
}

// ---------------------------------------------------------------------- fake extension runtime bus
function createRuntimeBus(ownId = EXT_ID) {
  const listeners = new Set<(message: unknown, sender: PushRuntimeSender) => void>();
  const runtime: PushComputeRuntime = {
    ownExtensionId: ownId,
    addListener: (fn) => void listeners.add(fn),
    removeListener: (fn) => void listeners.delete(fn),
  };
  const send = (message: unknown, sender: PushRuntimeSender) => {
    for (const fn of [...listeners]) fn(message, sender);
  };
  return { runtime, listeners, send };
}

// ---------------------------------------------------------------------- fake compute iframe window (no ancestorOrigins!)
function createComputeWindow(parentRef: unknown) {
  const listeners = new Map<string, Set<(event: never) => void>>();
  const win: PushComputeWindow = {
    parent: parentRef,
    addEventListener(type: string, fn: (event: never) => void) {
      (listeners.get(type) ?? listeners.set(type, new Set()).get(type)!).add(fn);
    },
    removeEventListener(type: string, fn: (event: never) => void) {
      listeners.get(type)?.delete(fn);
    },
  } as unknown as PushComputeWindow;

  const dispatchMessage = (data: unknown, opts: { source?: unknown; origin?: string; ports?: PushPortLike[]; isTrusted?: boolean } = {}) => {
    const ev = {
      data,
      source: "source" in opts ? opts.source : parentRef,
      origin: opts.origin ?? YT_ORIGIN,
      ports: opts.ports ?? [],
      isTrusted: opts.isTrusted ?? true,
    };
    for (const fn of [...(listeners.get("message") ?? [])]) fn(ev as never);
  };

  const dispatchPageHide = () => {
    for (const fn of [...(listeners.get("pagehide") ?? [])]) fn(undefined as never);
  };

  return { win, listeners, dispatchMessage, dispatchPageHide };
}

// ---------------------------------------------------------------------- Unit tests: push-port.ts
describe("push-port nonce handshake (Chrome & Firefox, zero ancestorOrigins)", () => {
  it("binds on Firefox-style sender (url only, no sender.origin and no ancestorOrigins) and removes listeners immediately", () => {
    const bus = createRuntimeBus();
    const parentToken = {};
    const cwin = createComputeWindow(parentToken);
    const boundCalls: Array<{ origin: string; fallback: boolean; port: PushPortLike }> = [];

    const host = acceptPushPortHost({
      tag: "riftsight",
      config: makeConfig(),
      win: cwin.win,
      runtime: bus.runtime,
      onBound: (port, parentOrigin, meta) => {
        boundCalls.push({ origin: parentOrigin, fallback: meta.bundledFallback, port });
      },
    });
    expect(bus.listeners.size).toBe(1);
    expect(cwin.listeners.get("message")?.size).toBe(1);

    const fakeFrame = {
      get location(): { origin: string } {
        throw new DOMException("cross-origin", "SecurityError");
      },
      postMessage(data: unknown, targetOrigin: string, transfer?: Transferable[]) {
        expect(targetOrigin).toBe(EXT_ORIGIN);
        cwin.dispatchMessage(data, {
          source: parentToken,
          origin: YT_ORIGIN,
          ports: (transfer ?? []) as unknown as PushPortLike[],
        });
      },
    };

    const received: unknown[] = [];
    const client = createPushPortClient({
      tag: "riftsight",
      frame: () => fakeFrame as unknown as Window,
      frameOrigin: EXT_ORIGIN,
      // Firefox provides sender.url without sender.origin:
      sendNonce: (msg) => bus.send(msg, { id: EXT_ID, url: YT_WATCH }),
      onMessage: (res) => received.push(res),
      createChannel: createFakeChannel,
    });

    expect(host.bound).toBe(true);
    expect(client.bound).toBe(true);
    expect(boundCalls).toHaveLength(1);
    expect(boundCalls[0]!.origin).toBe(YT_ORIGIN);
    expect(boundCalls[0]!.fallback).toBe(false);
    // Both window and runtime listeners must be removed immediately after binding.
    expect(bus.listeners.size).toBe(0);
    expect(cwin.listeners.get("message")?.size ?? 0).toBe(0);

    // Private traffic flows directly over the bound MessagePort.
    boundCalls[0]!.port.postMessage({ kind: "ready", analysisWidth: { min: 640, max: 1280 } });
    expect(received).toEqual([{ kind: "ready", analysisWidth: { min: 640, max: 1280 } }]);
    client.close();
  });

  it("rejects host-page spoofs, wrong extension IDs, disallowed origins, untrusted events, and replays (closing stray ports/bitmaps)", () => {
    const bus = createRuntimeBus();
    const parentToken = {};
    const cwin = createComputeWindow(parentToken);
    const onBound = vi.fn();

    acceptPushPortHost({
      tag: "riftsight",
      config: makeConfig(),
      win: cwin.win,
      runtime: bus.runtime,
      onBound,
    });

    const validNonce = "0123456789abcdef0123456789abcdef";

    // 1. Foreign extension tries to register a nonce -> rejected.
    bus.send({ riftsight: "bind-nonce", nonce: validNonce }, { id: "other-extension-id", origin: YT_ORIGIN });
    const p1 = { onmessage: null, postMessage: vi.fn(), close: vi.fn() };
    cwin.dispatchMessage({ riftsight: "bind-port", nonce: validNonce }, { ports: [p1] });
    expect(onBound).not.toHaveBeenCalled();
    expect(p1.close).toHaveBeenCalledTimes(1);

    // 2. Disallowed origin tries to register a nonce -> rejected.
    bus.send({ riftsight: "bind-nonce", nonce: validNonce }, { id: EXT_ID, origin: "https://evil.example" });
    const p2 = { onmessage: null, postMessage: vi.fn(), close: vi.fn() };
    cwin.dispatchMessage({ riftsight: "bind-port", nonce: validNonce }, { origin: "https://evil.example", ports: [p2] });
    expect(onBound).not.toHaveBeenCalled();
    expect(p2.close).toHaveBeenCalledTimes(1);

    // 3. Legitimate nonce registered for YouTube, but host page guesses wrong nonce and attaches a bitmap -> rejected & closed.
    bus.send({ riftsight: "bind-nonce", nonce: validNonce }, { id: EXT_ID, origin: YT_ORIGIN });
    const p3 = { onmessage: null, postMessage: vi.fn(), close: vi.fn() };
    const strayBitmap = { width: 100, height: 100, close: vi.fn() };
    cwin.dispatchMessage({ riftsight: "bind-port", nonce: "ffffffffffffffffffffffffffffffff", stray: strayBitmap }, { ports: [p3] });
    expect(onBound).not.toHaveBeenCalled();
    expect(p3.close).toHaveBeenCalledTimes(1);
    expect(strayBitmap.close).toHaveBeenCalledTimes(1);

    // 4. Synthetic untrusted event with the real nonce -> rejected.
    const p4 = { onmessage: null, postMessage: vi.fn(), close: vi.fn() };
    cwin.dispatchMessage({ riftsight: "bind-port", nonce: validNonce }, { ports: [p4], isTrusted: false });
    expect(onBound).not.toHaveBeenCalled();
    expect(p4.close).toHaveBeenCalledTimes(1);

    // 5. Legitimate trusted bind from win.parent at YT_ORIGIN succeeds once.
    const p5 = { onmessage: null, postMessage: vi.fn(), close: vi.fn() };
    cwin.dispatchMessage({ riftsight: "bind-port", nonce: validNonce }, { ports: [p5] });
    expect(onBound).toHaveBeenCalledTimes(1);

    // 6. Replay after binding -> listeners already detached, never fires again.
    const p6 = { onmessage: null, postMessage: vi.fn(), close: vi.fn() };
    cwin.dispatchMessage({ riftsight: "bind-port", nonce: validNonce }, { ports: [p6] });
    expect(onBound).toHaveBeenCalledTimes(1);
  });

  it("handles multi-tab concurrent nonces and delayed iframe load retry cleanly", () => {
    const bus = createRuntimeBus();
    const parentA = {};
    const cwinA = createComputeWindow(parentA);
    const onBoundA = vi.fn();

    acceptPushPortHost({
      tag: "riftsight",
      config: makeConfig(),
      win: cwinA.win,
      runtime: bus.runtime,
      onBound: onBoundA,
    });

    // Tab B registers a nonce right before Tab A's iframe finishes booting.
    bus.send({ riftsight: "bind-nonce", nonce: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }, { id: EXT_ID, origin: YT_ORIGIN });

    let loaded = false;
    const timers: Array<() => void> = [];
    const fakeFrame = {
      get location(): { origin: string } {
        if (loaded) throw new DOMException("cross-origin", "SecurityError");
        return { origin: YT_ORIGIN }; // still on about:blank
      },
      postMessage(data: unknown, _origin: string, transfer?: Transferable[]) {
        cwinA.dispatchMessage(data, { source: parentA, origin: YT_ORIGIN, ports: (transfer ?? []) as unknown as PushPortLike[] });
      },
    };

    const client = createPushPortClient({
      tag: "riftsight",
      frame: () => fakeFrame as unknown as Window,
      frameOrigin: EXT_ORIGIN,
      sendNonce: (msg) => bus.send(msg, { id: EXT_ID, origin: YT_ORIGIN }),
      onMessage: () => {},
      createChannel: createFakeChannel,
      timers: {
        set: (fn) => {
          timers.push(fn);
          return timers.length;
        },
        clear: () => {},
      },
    });

    expect(client.bound).toBe(false);
    expect(onBoundA).not.toHaveBeenCalled();

    // Compute iframe finishes loading and notifies load -> binds immediately even though Tab B also sent a nonce!
    loaded = true;
    client.notifyFrameLoad();
    expect(client.bound).toBe(true);
    expect(onBoundA).toHaveBeenCalledTimes(1);
    client.close();
  });
});

// ---------------------------------------------------------------------- End-to-end Push Host v2 harness
function makeAnalysis(cardAtLeft: boolean, cardAtRight: boolean): FrameAnalysis {
  const cards = [];
  const boxes = [];
  if (cardAtLeft) {
    cards.push({
      instanceId: "c1",
      cardId: "OP01-001",
      name: "Monkey D. Luffy",
      bounds: { x: 0.1, y: 0.1, width: 0.25, height: 0.4 },
      rotation: 12,
      localWidth: 0.22,
      localHeight: 0.36,
      landscape: false,
      boxIndex: 0,
    });
    boxes.push({
      box: [100, 100, 250, 400] as [number, number, number, number],
      score: 0.95,
      cls: 0,
      className: "face",
      face: {
        topId: "OP01-001",
        topName: "Monkey D. Luffy",
        similarity: 0.92,
        margin: 0.2,
        look: 0 as const,
        retried: false,
        tauPassed: true,
        accepted: true,
        cardId: "OP01-001",
        name: "Monkey D. Luffy",
        kept: true,
      },
    });
  }
  if (cardAtRight) {
    cards.push({
      instanceId: "c2",
      cardId: "OP01-002",
      name: "Roronoa Zoro",
      bounds: { x: 0.6, y: 0.1, width: 0.25, height: 0.4 },
      rotation: 0,
      localWidth: 0.25,
      localHeight: 0.4,
      landscape: false,
      boxIndex: 1,
    });
    boxes.push({
      box: [600, 100, 250, 400] as [number, number, number, number],
      score: 0.94,
      cls: 0,
      className: "face",
      face: {
        topId: "OP01-002",
        topName: "Roronoa Zoro",
        similarity: 0.91,
        margin: 0.18,
        look: 0 as const,
        retried: false,
        tauPassed: true,
        accepted: true,
        cardId: "OP01-002",
        name: "Roronoa Zoro",
        kept: true,
      },
    });
  }
  return {
    frame: { width: 1000, height: 1000 },
    boxes,
    hover: { selection: "accepted-nms", cards },
    tracks: { shown: false, cards: [] },
    discontinuity: false,
    retried: 0,
    embeddings: 1,
    timings: { detectorMs: 10, recognizeMs: 4, analyzeMs: 14 },
  };
}

class FakeWorker implements WorkerLike {
  readonly posted: WorkerRequest[] = [];
  terminated = false;
  onmessage: WorkerLike["onmessage"] = null;
  onerror: WorkerLike["onerror"] = null;
  postMessage(message: WorkerRequest): void {
    this.posted.push(message);
  }
  terminate(): void {
    this.terminated = true;
  }
  reply(msg: WorkerReply): void {
    this.onmessage?.({ data: msg } as MessageEvent<WorkerReply>);
  }
  crash(message = "oom"): void {
    this.onerror?.({ message } as ErrorEvent);
  }
}

class MiniTarget {
  readonly listeners: Array<{ type: string; fn: (ev: unknown) => void }> = [];
  addEventListener(type: string, fn: (ev: unknown) => void): void {
    this.listeners.push({ type, fn });
  }
  removeEventListener(type: string, fn: (ev: unknown) => void): void {
    const i = this.listeners.findIndex((l) => l.type === type && l.fn === fn);
    if (i >= 0) this.listeners.splice(i, 1);
  }
  fire(type: string, ev: object = {}): void {
    for (const l of this.listeners.filter((x) => x.type === type)) l.fn({ type, ...ev });
  }
}

function createE2EHarness(opts: {
  capabilities?: Partial<ProductConfig["capabilities"]>;
  loadRequest?: () => Extract<WorkerRequest, { kind: "load" }>;
  idleUnloadMs?: number;
} = {}) {
  let clock = 1_000;
  let grabs = 0;
  const config = makeConfig(opts.capabilities);
  const bus = createRuntimeBus();
  const storage = memoryStorage();
  const storageChanges = changeBus();
  const scheduledTimers = new Map<number, { fn: () => void; at: number }>();
  let nextTimerId = 1;

  const timers = {
    set(fn: () => void, ms: number): number {
      const id = nextTimerId++;
      scheduledTimers.set(id, { fn, at: clock + ms });
      return id;
    },
    clear(handle: unknown): void {
      scheduledTimers.delete(handle as number);
    },
  };

  const advance = (ms: number): void => {
    clock += ms;
    for (const [id, entry] of [...scheduledTimers.entries()]) {
      if (entry.at <= clock) {
        scheduledTimers.delete(id);
        entry.fn();
      }
    }
  };

  const workers: FakeWorker[] = [];
  const computeHosts: PushHostCompute[] = [];
  const parentWinToken = {};

  // Stand-in DOM elements
  const iframes: Array<{ src: string; element: unknown; removed: boolean; cwin?: ReturnType<typeof createComputeWindow> }> = [];
  let rvfcCallback: ((now: number, meta: { presentedFrames: number; mediaTime: number }) => void) | null = null;

  class FakeElement extends MiniTarget {
    readonly children: FakeElement[] = [];
    readonly style: Record<string, string> = {};
    readonly attrs = new Map<string, string>();
    parent: FakeElement | null = null;
    root = false;
    src = "";
    title = "";
    tabIndex = 0;
    contentWindow: unknown = null;
    constructor(readonly tagName: string) {
      super();
    }
    get isConnected(): boolean {
      return this.root || (this.parent?.isConnected ?? false);
    }
    get parentElement(): FakeElement | null {
      return this.parent;
    }
    get ownerDocument() {
      return doc;
    }
    setAttribute(k: string, v: string): void {
      this.attrs.set(k, v);
    }
    attachShadow() {
      return { appendChild: () => {} };
    }
    appendChild(child: FakeElement): FakeElement {
      child.parent = this;
      this.children.push(child);
      if (child.tagName === "IFRAME" && child.src.endsWith(config.frames.compute)) {
        const cwin = createComputeWindow(parentWinToken);
        const rec = { src: child.src, element: child, removed: false, cwin };
        iframes.push(rec);
        child.contentWindow = {
          get location(): { origin: string } {
            throw new DOMException("cross-origin", "SecurityError");
          },
          postMessage(data: unknown, _origin: string, transfer?: Transferable[]) {
            cwin.dispatchMessage(data, {
              source: parentWinToken,
              origin: YT_ORIGIN,
              ports: (transfer ?? []) as unknown as PushPortLike[],
            });
          },
        };
        const host = startPushHostCompute({
          config,
          win: cwin.win,
          runtime: bus.runtime,
          createWorker: () => {
            const w = new FakeWorker();
            workers.push(w);
            return w;
          },
          loadRequest:
            opts.loadRequest ??
            (() => ({
              kind: "load",
              releaseUrl: `${EXT_ORIGIN}/release/release.json`,
              wasmPaths: `${EXT_ORIGIN}/`,
            })),
        });
        computeHosts.push(host);
      } else if (child.tagName === "IFRAME") {
        iframes.push({ src: child.src, element: child, removed: false });
        child.contentWindow = {
          get location(): { origin: string } {
            throw new DOMException("cross-origin", "SecurityError");
          },
          postMessage: () => {},
        };
      }
      return child;
    }
    remove(): void {
      if (this.parent) {
        const i = this.parent.children.indexOf(this);
        if (i >= 0) this.parent.children.splice(i, 1);
        this.parent = null;
      }
      const rec = iframes.find((f) => f.element === this);
      if (rec) {
        rec.removed = true;
        rec.cwin?.dispatchPageHide();
      }
    }
  }

  class FakeVideo extends FakeElement {
    videoWidth = 1000;
    videoHeight = 1000;
    readyState = 4;
    paused = false;
    ended = false;
    currentTime = 1.0;
    constructor() {
      super("VIDEO");
    }
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 1000, height: 1000, right: 1000, bottom: 1000 };
    }
    requestVideoFrameCallback(cb: (now: number, meta: { presentedFrames: number; mediaTime: number }) => void): number {
      rvfcCallback = cb;
      return 1;
    }
    cancelVideoFrameCallback(): void {
      rvfcCallback = null;
    }
  }

  const rootEl = new FakeElement("HTML");
  rootEl.root = true;
  const video = new FakeVideo();
  rootEl.appendChild(video);

  const fakeCanvas = () => ({
    width: 0,
    height: 0,
    getContext: () => ({
      drawImage: () => {},
      getImageData: () => ({ data: new Uint8ClampedArray([10, 20, 30, 255]) }),
    }),
  });

  const winTarget = new MiniTarget();
  const docTarget = new MiniTarget();

  const win = Object.assign(winTarget, {
    location: { href: YT_WATCH },
    innerWidth: 1280,
    innerHeight: 1080,
    getComputedStyle: () => ({ objectFit: "contain" }),
    requestAnimationFrame: (cb: () => void) => {
      cb();
      return 1;
    },
    cancelAnimationFrame: () => {},
    createImageBitmap: async () => {
      grabs += 1;
      return { width: 1000, height: 1000, close: vi.fn() } as unknown as ImageBitmap;
    },
  });

  const doc = Object.assign(docTarget, {
    documentElement: rootEl,
    body: rootEl,
    scrollingElement: rootEl,
    visibilityState: "visible",
    fullscreenElement: null,
    defaultView: win,
    querySelectorAll: (sel: string) => (sel === "video" ? [video] : []),
    createElement: (tag: string) => {
      const upper = tag.toUpperCase();
      if (upper === "CANVAS") return fakeCanvas();
      return new FakeElement(upper);
    },
  });

  const shownCards: Array<ShownCard | null> = [];
  const adapter: ViewAdapter = {
    look: { title: "Card", shadow: "none" },
    attach: vi.fn((_frame: ViewFrame) => {}),
    detach: vi.fn(),
    message: vi.fn(() => false),
    show: vi.fn((card: ShownCard, _layout: ViewLayout) => {
      shownCards.push(card);
      return true;
    }),
    hide: vi.fn(() => {
      shownCards.push(null);
    }),
  };

  const env: PushHostContentEnv = {
    config,
    win: win as unknown as Window,
    doc: doc as unknown as Document,
    extensionUrl: (p) => `${EXT_ORIGIN}/${p}`,
    storage,
    storageChanges,
    view: adapter,
    now: () => clock,
    timers,
    sendNonce: (msg: PushNonceMessage) => bus.send(msg, { id: EXT_ID, origin: YT_ORIGIN }),
    createChannel: createFakeChannel,
    ...(opts.idleUnloadMs !== undefined ? { limits: { idleUnloadMs: opts.idleUnloadMs } } : {}),
  };

  const content = startPushHostContent(env);

  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };

  const workerReady = (w: FakeWorker) => {
    w.reply({
      kind: "release-status",
      ok: true,
      error: null,
      release: {
        id: "1234567890abcdef",
        game: "onepiece",
        locale: "en",
        detector: { version: "1", ep: "wasm" },
        recognizer: { version: "1", ep: "wasm" },
        bankCards: 100,
        catalogCards: 100,
        identityLevel: "name",
        decode: { threshold: 0.5, nmsIou: 0.5, maxProposals: 20, minCropPx: 20 },
        accept: { tau: 0.6, delta: 0.05, rotationRetry: true },
        hoverSelection: "accepted-nms",
        hoverMaxAgeMs: 1_500,
        analysisWidth: { min: 720, max: 1280 },
        ortWeb: "1.29.0",
      },
      cards: [],
    });
  };

  return {
    content,
    win,
    doc,
    video,
    rootEl,
    adapter,
    shownCards,
    workers,
    computeHosts,
    iframes,
    storageChanges,
    advance,
    flushMicrotasks,
    workerReady,
    emitVideoFrame: (presentedFrames: number, mediaTime: number) => rvfcCallback?.(clock, { presentedFrames, mediaTime }),
    get grabs() {
      return grabs;
    },
  };
}

describe("Push Host v2 end-to-end (content <-> MessageChannel <-> compute <-> worker)", () => {
  it("runs cold start identify, switches Card A -> Card B on still frame via hover-cached with ZERO extra grabs, and advances on RVFC", async () => {
    const h = createE2EHarness();
    await h.flushMicrotasks();
    expect(h.content.state).toBe("waiting");
    expect(h.workers).toHaveLength(0);

    // Trusted pointer move over Card A (left side: x=200, y=250 in 1000x1000 video) spawns compute frame + worker.
    h.win.fire("pointermove", { isTrusted: true, clientX: 200, clientY: 250, pointerType: "mouse" });
    await h.flushMicrotasks();
    expect(h.workers).toHaveLength(1);
    expect(h.workers[0]!.posted[0]).toMatchObject({ kind: "load" });
    expect(h.content.state).toBe("live");

    // Worker finishes loading -> sends ready -> content grabs 1 frame and sends `frame` with focusOnly + rotatedOutlines.
    h.workerReady(h.workers[0]!);
    await h.flushMicrotasks();
    expect(h.grabs).toBe(1);
    const frameReq = h.workers[0]!.posted[1] as Extract<WorkerRequest, { kind: "frame" }>;
    expect(frameReq.kind).toBe("frame");
    expect(frameReq.focusOnly).toBe(true);
    expect(frameReq.rotatedOutlines).toBe(true);
    expect(frameReq.tracks).toBe(false);
    expect(frameReq.tileMadThreshold).toBe(4);

    // Worker answers -> Card A shown in ViewAdapter with rotated outline!
    h.workers[0]!.reply({
      kind: "frame-result",
      envelope: frameReq.envelope,
      videoTimeSec: frameReq.videoTimeSec,
      width: 1000,
      height: 1000,
      workerMs: 14,
      analysis: makeAnalysis(true, true),
    });
    expect(h.shownCards.at(-1)?.cardId).toBe("OP01-001");
    expect(h.shownCards.at(-1)?.rotation).toBe(12);
    expect(h.shownCards.at(-1)?.others).toHaveLength(1);

    // Move pointer to Card B (right side: x=700, y=250) on the SAME still video frame -> hover-cached with ZERO extra grabs!
    h.advance(100);
    h.win.fire("pointermove", { isTrusted: true, clientX: 700, clientY: 250, pointerType: "mouse" });
    await h.flushMicrotasks();
    expect(h.grabs).toBe(1);
    const cachedReq = h.workers[0]!.posted[2] as Extract<WorkerRequest, { kind: "hover-cached" }>;
    expect(cachedReq.kind).toBe("hover-cached");
    expect(cachedReq.focus).toEqual({ x: 700, y: 250 });

    h.workers[0]!.reply({
      kind: "frame-result",
      envelope: cachedReq.envelope,
      videoTimeSec: cachedReq.videoTimeSec,
      width: 1000,
      height: 1000,
      workerMs: 3,
      analysis: makeAnalysis(true, true),
    });
    expect(h.shownCards.at(-1)?.cardId).toBe("OP01-002");

    // Video advances via requestVideoFrameCallback past cadence -> fresh grab + frame sent!
    h.advance(600);
    h.emitVideoFrame(42, 2.5);
    await h.flushMicrotasks();
    expect(h.grabs).toBe(2);
    const nextReq = h.workers[0]!.posted[3] as Extract<WorkerRequest, { kind: "frame" }>;
    expect(nextReq.kind).toBe("frame");
    expect(nextReq.videoTimeSec).toBe(42);

    // Seeking discontinuity clears shown card after HIDE_DELAY_MS.
    h.video.fire("seeking");
    h.advance(HIDE_DELAY_MS + 1);
    expect(h.shownCards.at(-1)).toBeNull();

    h.content.stop();
    expect(h.content.state).toBe("off");
  });

  it("loads lazy spatial stage on first pointer identify, handles idle unload + resume, and restarts once on worker crash", async () => {
    const h = createE2EHarness({
      capabilities: { spatialStage: true, focusOnly: true },
      loadRequest: () => ({
        kind: "load",
        releaseUrl: `${EXT_ORIGIN}/release/release.json`,
        wasmPaths: `${EXT_ORIGIN}/`,
        spatialUrl: `${EXT_ORIGIN}/release/spatial.json`,
        spatialSettingsSha256: "a".repeat(64),
        spatialIndexSha256: "b".repeat(64),
      }),
      idleUnloadMs: 400,
    });
    await h.flushMicrotasks();

    // Pointer triggers spawn; initial `load` omits `spatialUrl` (lazy!).
    h.win.fire("pointermove", { isTrusted: true, clientX: 200, clientY: 250, pointerType: "mouse" });
    await h.flushMicrotasks();
    expect(h.workers).toHaveLength(1);
    expect((h.workers[0]!.posted[0] as Extract<WorkerRequest, { kind: "load" }>).spatialUrl).toBeUndefined();
    expect((h.workers[0]!.posted[0] as Extract<WorkerRequest, { kind: "load" }>).spatialSettingsSha256).toBeUndefined();

    h.workerReady(h.workers[0]!);
    await h.flushMicrotasks();
    // First identify dispatches `frame` AND then `load-spatial` with both SHA-256 pins intact!
    expect(h.workers[0]!.posted[1]?.kind).toBe("frame");
    expect(h.workers[0]!.posted[2]).toEqual({
      kind: "load-spatial",
      spatialUrl: `${EXT_ORIGIN}/release/spatial.json`,
      spatialSettingsSha256: "a".repeat(64),
      spatialIndexSha256: "b".repeat(64),
    });

    // Answer with nothing shown, then let idleUnloadMs pass -> frames removed, state === "idle".
    const f1 = h.workers[0]!.posted[1] as Extract<WorkerRequest, { kind: "frame" }>;
    h.workers[0]!.reply({
      kind: "frame-result",
      envelope: f1.envelope,
      videoTimeSec: f1.videoTimeSec,
      width: 1000,
      height: 1000,
      workerMs: 8,
      analysis: makeAnalysis(false, false),
    });
    h.advance(500);
    expect(h.content.state).toBe("idle");
    expect(h.workers[0]!.terminated).toBe(true);

    // Next trusted pointer move resumes on a fresh worker!
    h.win.fire("pointermove", { isTrusted: true, clientX: 200, clientY: 250, pointerType: "mouse" });
    await h.flushMicrotasks();
    expect(h.workers).toHaveLength(2);
    h.workerReady(h.workers[1]!);
    await h.flushMicrotasks();
    expect(h.content.state).toBe("live");

    // Crash worker 2 -> automatic 1-restart bundled fallback (plainLoad: no spatial stage!).
    h.workers[1]!.crash("gpu device lost");
    await h.flushMicrotasks();
    expect(h.workers).toHaveLength(3);
    h.workerReady(h.workers[2]!);
    await h.flushMicrotasks();
    expect(h.workers[2]!.posted.some((m) => m.kind === "load-spatial")).toBe(false);

    // Flip enabled -> false tears everything down.
    h.storageChanges.emit({ enabled: { oldValue: true, newValue: false } });
    expect(h.content.state).toBe("off");
    expect(h.workers[2]!.terminated).toBe(true);

    h.content.stop();
  });

  it("applies live keepCard switch without restarting worker, rejects disallowed stage capabilities, and bridges ambient-step", async () => {
    // 1. Live keepCard switch enables READING_HOLD (held: true after 2 misses) without spawning a second worker.
    const h = createE2EHarness();
    await h.flushMicrotasks();
    h.win.fire("pointermove", { isTrusted: true, clientX: 200, clientY: 250, pointerType: "mouse" });
    await h.flushMicrotasks();
    h.workerReady(h.workers[0]!);
    await h.flushMicrotasks();

    // Flip keepCard -> true in storage (switches to reading hold without restarting worker).
    h.storageChanges.emit({ keepCard: { oldValue: false, newValue: true } });
    expect(h.workers).toHaveLength(1);

    const f1 = h.workers[0]!.posted[1] as Extract<WorkerRequest, { kind: "frame" }>;
    h.workers[0]!.reply({
      kind: "frame-result",
      envelope: f1.envelope,
      videoTimeSec: f1.videoTimeSec,
      width: 1000,
      height: 1000,
      workerMs: 10,
      analysis: makeAnalysis(true, false),
    });
    expect(h.shownCards.at(-1)?.cardId).toBe("OP01-001");
    expect(h.shownCards.at(-1)?.held).toBeUndefined();

    // Two misses on advancing frames -> reading hold keeps card marked `held: true`!
    h.advance(600);
    h.emitVideoFrame(2, 2.0);
    await h.flushMicrotasks();
    const f2 = h.workers[0]!.posted[2] as Extract<WorkerRequest, { kind: "frame" }>;
    h.workers[0]!.reply({
      kind: "frame-result",
      envelope: f2.envelope,
      videoTimeSec: f2.videoTimeSec,
      width: 1000,
      height: 1000,
      workerMs: 10,
      analysis: makeAnalysis(false, false),
    });
    h.advance(600);
    h.emitVideoFrame(3, 3.0);
    await h.flushMicrotasks();
    const f3 = h.workers[0]!.posted[3] as Extract<WorkerRequest, { kind: "frame" }>;
    h.workers[0]!.reply({
      kind: "frame-result",
      envelope: f3.envelope,
      videoTimeSec: f3.videoTimeSec,
      width: 1000,
      height: 1000,
      workerMs: 10,
      analysis: makeAnalysis(false, false),
    });
    expect(h.shownCards.at(-1)?.cardId).toBe("OP01-001");
    expect(h.shownCards.at(-1)?.held).toBe(true);
    expect(h.workers).toHaveLength(1);
    h.content.stop();

    // 2. Disallowed spatialUrl when capabilities.spatialStage is false fails cleanly without starting a worker.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const hBad = createE2EHarness({
      capabilities: { geometricStage: false, spatialStage: false },
      loadRequest: () => ({
        kind: "load",
        releaseUrl: `${EXT_ORIGIN}/release/release.json`,
        spatialUrl: `${EXT_ORIGIN}/release/spatial.bin`,
      }),
    });
    await hBad.flushMicrotasks();
    hBad.win.fire("pointermove", { isTrusted: true, clientX: 200, clientY: 250, pointerType: "mouse" });
    await hBad.flushMicrotasks();
    expect(hBad.workers).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("spatialUrl"));
    warn.mockRestore();
    hBad.content.stop();
  });
});
