// SPDX-License-Identifier: Apache-2.0
// Nonce-bound private MessagePort handshake for Push Host v2 (content <-> compute iframe).
//
// Establishes a dedicated MessageChannel between the isolated content script and the hidden
// extension compute iframe without touching `location.ancestorOrigins` (works identically in
// Chromium and Firefox):
//   1. Content script generates a 128-bit CSPRNG nonce and sends `{ [tag]: "bind-nonce", nonce }`
//      over the injected extension runtime channel (`sendNonce`), which the browser delivers only
//      to extension contexts with an authenticated sender (`id`, `origin`/`url`).
//   2. Content script transfers `channel.port2` directly to the compute iframe via `postMessage`
//      at `frameOrigin` with `{ [tag]: "bind-port", nonce }`.
//   3. Compute iframe verifies `sender.id === ownExtensionId` and `allowedParentOrigin(origin)`,
//      matches `nonce` via `NoncePortBinder` against `event.source === win.parent` and
//      `event.origin === verifiedOrigin`, immediately removes both listeners, acknowledges binding
//      over the private port, and hands the port to `startPushHostCompute`.
//
// Zero extension API globals, zero model runtime, zero dynamic code (bundle-purity safe).

import { NoncePortBinder, type PrivatePort, type PushWorkerReq, type PushWorkerRes } from "../push-hover.js";
import type { ProductConfig } from "./config.js";
import { allowedParentOrigin } from "./site-policy.js";

/** 32 lowercase hex characters (128 bits of entropy). */
const NONCE_SHAPE = /^[0-9a-f]{32}$/;
/** Cap queued unconsumed nonces on an unbound compute iframe (multi-tab broadcast safety). */
const MAX_PENDING_NONCES = 32;
/** Retry schedule while waiting for the compute iframe to boot and acknowledge binding. */
const HANDSHAKE_DELAYS_MS = [50, 100, 200, 400, 800, 1_500] as const;
const MAX_HANDSHAKE_ATTEMPTS = 40;

/** Minimal `MessagePort` surface (native `MessagePort` or a test stand-in). */
export interface PushPortLike {
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
  start?(): void;
  close(): void;
}

/** Minimal `MessageChannel` surface (native `MessageChannel` or a test stand-in). */
export interface PushMessageChannel {
  readonly port1: PushPortLike;
  readonly port2: PushPortLike;
}

/** Out-of-band bind-nonce envelope delivered over the extension's internal runtime channel. */
export type PushNonceMessage = Record<string, unknown> & {
  readonly nonce: string;
  readonly fallback?: boolean;
};

/** Injected extension-runtime sender (e.g. wrapper around runtime.sendMessage). */
export type PushNonceSender = (message: PushNonceMessage) => unknown;

/** Minimal browser-authenticated message sender from runtime.onMessage. */
export interface PushRuntimeSender {
  readonly id?: string;
  readonly origin?: string;
  readonly url?: string;
}

/** Injected extension-runtime receiver in the compute iframe (zero extension globals here). */
export interface PushComputeRuntime {
  readonly ownExtensionId: string;
  addListener(fn: (message: unknown, sender: PushRuntimeSender) => void): void;
  removeListener(fn: (message: unknown, sender: PushRuntimeSender) => void): void;
}

/** Minimal compute iframe window surface (no `location.ancestorOrigins` needed). */
export interface PushComputeWindow {
  readonly parent: unknown;
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  addEventListener(type: "pagehide", listener: () => void): void;
  removeEventListener(type: "pagehide", listener: () => void): void;
}

export interface PushPortTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface PushPortClientEnv {
  tag: string;
  frame: () => Window | null;
  frameOrigin: string;
  sendNonce: PushNonceSender;
  onMessage: (res: PushWorkerRes) => void;
  /** True on crash-restart so the new compute iframe skips remote release choice. */
  bundledFallback?: boolean;
  onClose?: () => void;
  timers?: PushPortTimers;
  createChannel?: () => PushMessageChannel;
  randomNonce?: () => string;
}

export interface PushPortClient extends PrivatePort {
  /** Hint from iframe `load` event to attempt binding immediately instead of waiting for backoff. */
  notifyFrameLoad(): void;
  readonly bound: boolean;
}

export interface PushPortHostEnv {
  tag: string;
  config: Pick<ProductConfig, "sites" | "dev">;
  win: PushComputeWindow;
  runtime: PushComputeRuntime;
  onBound: (port: PushPortLike, parentOrigin: string, meta: { bundledFallback: boolean }) => void;
}

export interface PushPortHost {
  readonly bound: boolean;
  stop(): void;
}

const defaultTimers: PushPortTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Generate a 128-bit CSPRNG nonce as 32 lowercase hex characters. */
export function randomNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (typeof value === "object" || typeof value === "function") && value !== null && typeof (value as { then?: unknown }).then === "function";
}

function closeIfBitmap(value: unknown): void {
  if (typeof value === "object" && value !== null && typeof (value as { close?: unknown }).close === "function") {
    // Only close ImageBitmap-like objects (avoid accidentally closing non-bitmap handles).
    if ((typeof ImageBitmap !== "undefined" && value instanceof ImageBitmap) || "width" in value) {
      (value as { close(): void }).close();
    }
  }
}

function closeEventArtifacts(data: unknown, ports?: readonly PushPortLike[] | null): void {
  if (ports) {
    for (const p of ports) {
      try {
        p.close();
      } catch {
        // Ignore already-closed ports.
      }
    }
  }
  if (typeof data === "object" && data !== null) {
    for (const v of Object.values(data as Record<string, unknown>)) {
      closeIfBitmap(v);
    }
  }
}

/** True once the iframe has left its initial `about:blank` (cross-origin location throws, or matches `origin`). */
function frameAtOrigin(target: Window, origin: string): boolean {
  try {
    return target.location.origin === origin;
  } catch {
    return true;
  }
}

/** Extract the sender's origin from `sender.origin` (Chromium) or `sender.url` (Firefox). */
function originOfSender(sender: PushRuntimeSender | undefined): string | null {
  if (!sender) return null;
  if (typeof sender.origin === "string" && sender.origin.length > 0 && sender.origin !== "null") {
    return sender.origin;
  }
  if (typeof sender.url === "string" && sender.url.length > 0) {
    try {
      const parsed = new URL(sender.url).origin;
      return parsed && parsed !== "null" ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function isBoundAck(data: unknown, tag: string): boolean {
  return typeof data === "object" && data !== null && (data as Record<string, unknown>)[tag] === "push-bound";
}

function isPushWorkerRes(data: unknown): data is PushWorkerRes {
  if (typeof data !== "object" || data === null) return false;
  const kind = (data as { kind?: unknown }).kind;
  return kind === "ready" || kind === "answer" || kind === "ambient-answer" || kind === "crashed";
}

function postReq(port: PushPortLike, req: PushWorkerReq): void {
  const transfer: Transferable[] = [];
  if (req.kind === "identify" && typeof ImageBitmap !== "undefined" && req.bitmap instanceof ImageBitmap) {
    transfer.push(req.bitmap);
  }
  port.postMessage(req, transfer);
}

/**
 * Content-realm client side of the nonce-bound private port handshake.
 * Retries cleanly until the compute iframe boots and acknowledges the private port; once bound,
 * all worker traffic flows exclusively over the private `MessagePort` invisible to the host page.
 */
export function createPushPortClient(env: PushPortClientEnv): PushPortClient {
  const timers = env.timers ?? defaultTimers;
  const makeChannel = env.createChannel ?? ((): PushMessageChannel => new MessageChannel());
  const nextNonce = env.randomNonce ?? randomNonce;
  const bundledFallback = env.bundledFallback === true;

  let activePort: PushPortLike | null = null;
  let bound = false;
  let closed = false;
  let attempt = 0;
  let retryTimer: unknown = null;
  let attemptSeq = 0;
  const queued: PushWorkerReq[] = [];

  const clearRetry = (): void => {
    if (retryTimer !== null) {
      timers.clear(retryTimer);
      retryTimer = null;
    }
  };

  const closeActivePort = (): void => {
    if (!activePort) return;
    const p = activePort;
    activePort = null;
    p.onmessage = null;
    try {
      p.close();
    } catch {
      // Ignore already-closed ports.
    }
  };

  const scheduleRetry = (): void => {
    if (closed || bound || retryTimer !== null) return;
    if (attempt >= MAX_HANDSHAKE_ATTEMPTS) return;
    const delay = HANDSHAKE_DELAYS_MS[Math.min(attempt, HANDSHAKE_DELAYS_MS.length - 1)]!;
    retryTimer = timers.set(() => {
      retryTimer = null;
      tryBind();
    }, delay);
  };

  const markBound = (port: PushPortLike): void => {
    if (bound || closed || port !== activePort) return;
    bound = true;
    clearRetry();
    while (queued.length > 0 && !closed) {
      const req = queued.shift()!;
      try {
        postReq(port, req);
      } catch {
        if (req.kind === "identify") closeIfBitmap(req.bitmap);
      }
    }
  };

  const transferPort = (seq: number, nonce: string): void => {
    if (closed || bound || seq !== attemptSeq) return;
    const target = env.frame();
    if (!target || !frameAtOrigin(target, env.frameOrigin)) {
      scheduleRetry();
      return;
    }
    closeActivePort();
    const channel = makeChannel();
    const port1 = channel.port1;
    activePort = port1;
    port1.onmessage = (event) => {
      if (closed || port1 !== activePort) return;
      if (isBoundAck(event.data, env.tag)) {
        markBound(port1);
        return;
      }
      if (isPushWorkerRes(event.data)) {
        markBound(port1);
        env.onMessage(event.data);
      }
    };
    port1.start?.();
    try {
      target.postMessage({ [env.tag]: "bind-port", nonce }, env.frameOrigin, [channel.port2 as unknown as Transferable]);
    } catch {
      closeActivePort();
      scheduleRetry();
      return;
    }
    if (!bound) scheduleRetry();
  };

  const tryBind = (): void => {
    if (closed || bound) return;
    const target = env.frame();
    if (!target || !frameAtOrigin(target, env.frameOrigin)) {
      attempt += 1;
      scheduleRetry();
      return;
    }
    attempt += 1;
    const seq = ++attemptSeq;
    const nonce = nextNonce();
    const msg: PushNonceMessage = {
      [env.tag]: "bind-nonce",
      nonce,
      ...(bundledFallback ? { fallback: true } : {}),
    };
    let result: unknown;
    try {
      result = env.sendNonce(msg);
    } catch {
      scheduleRetry();
      return;
    }
    if (result === false) {
      scheduleRetry();
      return;
    }
    if (isPromiseLike(result)) {
      void Promise.resolve(result).then(
        (resolved) => {
          if (closed || bound || seq !== attemptSeq) return;
          if (resolved === false) {
            scheduleRetry();
            return;
          }
          transferPort(seq, nonce);
        },
        () => {
          if (!closed && !bound && seq === attemptSeq) scheduleRetry();
        },
      );
      return;
    }
    transferPort(seq, nonce);
  };

  tryBind();

  return {
    get bound() {
      return bound;
    },
    notifyFrameLoad() {
      if (closed || bound) return;
      clearRetry();
      tryBind();
    },
    post(req: PushWorkerReq): void {
      if (closed) {
        if (req.kind === "identify") closeIfBitmap(req.bitmap);
        return;
      }
      if (!bound || !activePort) {
        queued.push(req);
        return;
      }
      try {
        postReq(activePort, req);
      } catch {
        if (req.kind === "identify") closeIfBitmap(req.bitmap);
      }
    },
    close(): void {
      if (closed) return;
      closed = true;
      attemptSeq += 1;
      clearRetry();
      while (queued.length > 0) {
        const req = queued.shift()!;
        if (req.kind === "identify") closeIfBitmap(req.bitmap);
      }
      closeActivePort();
      env.onClose?.();
    },
  };
}

/**
 * Compute-realm host side of the nonce-bound private port handshake.
 * Authenticates the embedding page via extension IPC (`sender.id` + `sender.origin` / `sender.url`)
 * and binds a single private `MessagePort` using `NoncePortBinder`, removing both `window` and
 * `runtime` listeners immediately once bound.
 */
export function acceptPushPortHost(env: PushPortHostEnv): PushPortHost {
  const { tag, config, win, runtime } = env;
  const framed = (win.parent as unknown) !== win;
  if (!framed) {
    return {
      get bound() {
        return false;
      },
      stop() {},
    };
  }

  let bound = false;
  let stopped = false;
  const pending = new Map<string, { origin: string; bundledFallback: boolean }>();

  const detachListeners = (): void => {
    runtime.removeListener(onRuntimeMessage);
    win.removeEventListener("message", onWindowMessage);
  };

  const onRuntimeMessage = (message: unknown, sender: PushRuntimeSender): void => {
    if (bound || stopped) return;
    if (typeof message !== "object" || message === null) return;
    const raw = message as Record<string, unknown>;
    if (raw[tag] !== "bind-nonce") return;
    if (sender?.id !== runtime.ownExtensionId) return;
    const nonce = raw.nonce;
    if (typeof nonce !== "string" || !NONCE_SHAPE.test(nonce)) return;
    const senderOrigin = originOfSender(sender);
    if (senderOrigin === null || !allowedParentOrigin(senderOrigin, config)) return;
    if (pending.size >= MAX_PENDING_NONCES) {
      const oldest = pending.keys().next().value;
      if (oldest !== undefined) pending.delete(oldest);
    }
    pending.set(nonce, { origin: senderOrigin, bundledFallback: raw.fallback === true });
  };

  const onWindowMessage = (event: MessageEvent): void => {
    const rawPorts = (event.ports ?? []) as unknown as readonly PushPortLike[];
    if (bound || stopped) {
      closeEventArtifacts(event.data, rawPorts);
      return;
    }
    const isTrustedOk = event.isTrusted !== false;
    const raw = typeof event.data === "object" && event.data !== null ? (event.data as Record<string, unknown>) : null;
    if (!isTrustedOk || event.source !== win.parent || !raw || raw[tag] !== "bind-port") {
      closeEventArtifacts(event.data, rawPorts);
      return;
    }
    const nonce = raw.nonce;
    const candidate = typeof nonce === "string" ? pending.get(nonce) : undefined;
    const port = rawPorts.length > 0 ? rawPorts[0]! : null;
    if (!candidate || event.origin !== candidate.origin || !port) {
      closeEventArtifacts(event.data, rawPorts);
      return;
    }
    const binder = new NoncePortBinder<PushPortLike>(nonce as string);
    const accepted = binder.tryBind(nonce, port);
    if (!accepted) {
      closeEventArtifacts(event.data, rawPorts);
      return;
    }
    // Close any stray extra ports or bitmaps attached to the handshake message.
    if (rawPorts.length > 1) closeEventArtifacts(null, rawPorts.slice(1));
    closeEventArtifacts(event.data, null);

    bound = true;
    pending.clear();
    detachListeners();
    accepted.start?.();
    accepted.postMessage({ [tag]: "push-bound" });
    env.onBound(accepted, candidate.origin, { bundledFallback: candidate.bundledFallback });
  };

  runtime.addListener(onRuntimeMessage);
  win.addEventListener("message", onWindowMessage);

  return {
    get bound() {
      return bound;
    },
    stop() {
      if (stopped) return;
      stopped = true;
      pending.clear();
      detachListeners();
    },
  };
}
