// SPDX-License-Identifier: Apache-2.0
// Tests for PushHoverController, NoncePortBinder, and attachVideoFrameCounter (src/push-hover.ts).

import { describe, expect, it } from "vitest";

import type { AmbientMode } from "../src/pipeline.js";
import {
  attachVideoFrameCounter,
  NoncePortBinder,
  PushHoverController,
  type AmbientCard,
  type PrivatePort,
  type PushBox,
  type PushHoldMode,
  type PushHoverCard,
  type PushWorkerReq,
  type PushWorkerRes,
} from "../src/push-hover.js";

const CARD_A: PushHoverCard = { cardId: "A", name: "Card A", box: { x: 0.1, y: 0.1, width: 0.2, height: 0.3 }, others: [] };
const CARD_B: PushHoverCard = { cardId: "B", name: "Card B", box: { x: 0.5, y: 0.1, width: 0.2, height: 0.3 }, others: [] };

function harness(options: { hold?: PushHoldMode; ambientMode?: AmbientMode } = {}) {
  let clock = 0;
  let frameId = 1;
  let grabs = 0;
  let spawns = 0;
  let lastFallback = false;
  let closedCount = 0;
  const sent: PushWorkerReq[] = [];
  const shownLog: Array<PushHoverCard | null> = [];
  const ambientBoxesLog: Array<readonly PushBox[]> = [];
  const ambientCardsLog: Array<readonly AmbientCard[]> = [];
  const idleQueue: Array<{ run: () => void; cancelled: boolean }> = [];
  let emit!: (r: PushWorkerRes) => void;

  const ctrl = new PushHoverController({
    now: () => clock,
    hold: options.hold ?? "shown",
    ambientMode: options.ambientMode ?? "off",
    grabFrame: () => {
      grabs += 1;
      return { bitmap: { id: grabs }, frameId };
    },
    spawnWorker: (fallback, onMsg) => {
      spawns += 1;
      lastFallback = fallback;
      emit = onMsg;
      const port: PrivatePort = {
        post: (m) => sent.push(m),
        close: () => {
          closedCount += 1;
        },
      };
      return port;
    },
    onShown: (c) => shownLog.push(c),
    onAmbientBoxes: (b) => ambientBoxesLog.push(b),
    onAmbientCards: (c) => ambientCardsLog.push(c),
    scheduleIdle: (run) => {
      const task = { run, cancelled: false };
      idleQueue.push(task);
      return () => {
        task.cancelled = true;
      };
    },
  });

  return {
    ctrl,
    advance: (ms: number) => {
      clock += ms;
    },
    setFrame: (id: number) => {
      frameId = id;
      ctrl.onVideoFrame(id);
    },
    emit: (r: PushWorkerRes) => emit(r),
    runNextIdle: () => {
      const next = idleQueue.shift();
      if (next && !next.cancelled) next.run();
      return next;
    },
    get grabs() {
      return grabs;
    },
    get spawns() {
      return spawns;
    },
    get lastFallback() {
      return lastFallback;
    },
    get closedCount() {
      return closedCount;
    },
    sent,
    shownLog,
    ambientBoxesLog,
    ambientCardsLog,
    idleQueue,
  };
}

describe("NoncePortBinder", () => {
  it("rejects wrong nonces, empty expected nonces, null ports, and replays after binding", () => {
    const empty = new NoncePortBinder("");
    const port: PrivatePort = { post: () => {}, close: () => {} };
    expect(empty.tryBind("", port)).toBeNull();

    const binder = new NoncePortBinder("secret-nonce-123");
    expect(binder.tryBind("wrong", port)).toBeNull();
    expect(binder.tryBind(123, port)).toBeNull();
    expect(binder.tryBind("secret-nonce-123", null)).toBeNull();
    expect(binder.isBound).toBe(false);

    expect(binder.tryBind("secret-nonce-123", port)).toBe(port);
    expect(binder.isBound).toBe(true);
    expect(binder.tryBind("secret-nonce-123", port)).toBeNull();
  });
});

describe("PushHoverController", () => {
  it("ignores untrusted pointer events", () => {
    const h = harness();
    h.ctrl.onPointer({ isTrusted: false, x: 0.2, y: 0.2, touch: false });
    expect(h.spawns).toBe(0);
    expect(h.grabs).toBe(0);
  });

  it("handles cold start, slow-start grant past 10s grace, and 60s max rest cap", () => {
    const h = harness();
    h.ctrl.onPointer({ isTrusted: true, x: 0.2, y: 0.2, touch: false });
    expect(h.spawns).toBe(1);
    expect(h.grabs).toBe(0);
    h.advance(15_000);
    h.emit({ kind: "ready" });
    expect(h.grabs).toBe(1);
    expect(h.sent[0]).toMatchObject({ kind: "identify", ambientMode: "off" });

    // Answer finds nothing -> next video frame must NOT capture again (grant spent).
    h.emit({ kind: "answer", seq: 1, frameId: 1, card: null, boxAtPoint: false });
    h.advance(1_000);
    h.setFrame(2);
    expect(h.grabs).toBe(1);

    // Past 60s cap even slow start is denied.
    const h2 = harness();
    h2.ctrl.onPointer({ isTrusted: true, x: 0.2, y: 0.2, touch: false });
    h2.advance(61_000);
    h2.emit({ kind: "ready" });
    expect(h2.grabs).toBe(0);
  });

  it("switches from Card A to Card B on a still frame with ZERO extra grabs, and avoids redundant same-point queries", () => {
    const h = harness();
    h.ctrl.onPointer({ isTrusted: true, x: 0.2, y: 0.2, touch: false });
    h.emit({ kind: "ready" });
    expect(h.grabs).toBe(1);
    h.emit({ kind: "answer", seq: 1, frameId: 1, card: CARD_A, boxAtPoint: true });
    expect(h.shownLog.at(-1)?.cardId).toBe("A");

    // Identical pointer move on same cached frame does not spam worker.
    h.ctrl.onPointer({ isTrusted: true, x: 0.2, y: 0.2, touch: false });
    expect(h.sent).toHaveLength(1);

    // Move to Card B on same frame -> zero-capture hover-cached.
    h.advance(100);
    h.ctrl.onPointer({ isTrusted: true, x: 0.6, y: 0.2, touch: false });
    expect(h.grabs).toBe(1);
    expect(h.sent.at(-1)).toMatchObject({ kind: "hover-cached", frameId: 1, point: { x: 0.6, y: 0.2 } });
    h.emit({ kind: "answer", seq: 2, frameId: 1, card: CARD_B, boxAtPoint: true });
    expect(h.shownLog.at(-1)?.cardId).toBe("B");

    // Leave clears shown; re-entering at same coordinate queries hover-cached again.
    h.ctrl.onLeave();
    expect(h.ctrl.state.shown).toBeNull();
    h.ctrl.onPointer({ isTrusted: true, x: 0.6, y: 0.2, touch: false });
    expect(h.sent.at(-1)?.kind).toBe("hover-cached");
  });

  it("queries hover-cached immediately on playing-video pointer moves within cadenceMs, without extra grabs or stalling", () => {
    const h = harness({ ambientMode: "recognized-idle" });
    h.ctrl.onPointer({ isTrusted: true, x: 0.2, y: 0.2, touch: false });
    h.emit({ kind: "ready" });
    expect(h.grabs).toBe(1);
    expect(h.sent[0]).toMatchObject({ kind: "identify", frameId: 1, point: { x: 0.2, y: 0.2 } });

    // Pointer moves to Card B WHILE initial identify for Card A is still in flight on a playing video!
    h.advance(30);
    h.setFrame(2);
    h.ctrl.onPointer({ isTrusted: true, x: 0.6, y: 0.2, touch: false });
    h.advance(30);
    h.setFrame(3);
    h.emit({ kind: "answer", seq: 1, frameId: 1, card: CARD_A, boxAtPoint: true, pendingAmbient: 2 });

    // Must immediately dispatch hover-cached for Card B against cached frame 1 (NOT wait for 500 ms cadence)!
    expect(h.grabs).toBe(1);
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]).toMatchObject({ kind: "hover-cached", frameId: 1, point: { x: 0.6, y: 0.2 } });
    h.emit({ kind: "answer", seq: 2, frameId: 1, card: CARD_B, boxAtPoint: true, pendingAmbient: 1 });
    expect(h.shownLog.at(-1)?.cardId).toBe("B");

    // Subsequent video frames within cadenceMs while pointer rests on Card B do NOT spam hover-cached or grab.
    h.advance(100);
    h.setFrame(6);
    h.advance(100);
    h.setFrame(9);
    expect(h.grabs).toBe(1);
    expect(h.sent).toHaveLength(2);

    // Moving back to Card A at t=300 ms (< 500 ms cadence) immediately hits hover-cached with 0 extra grabs!
    h.advance(40);
    h.setFrame(10);
    h.ctrl.onPointer({ isTrusted: true, x: 0.2, y: 0.2, touch: false });
    expect(h.grabs).toBe(1);
    expect(h.sent).toHaveLength(3);
    expect(h.sent[2]).toMatchObject({ kind: "hover-cached", frameId: 1, point: { x: 0.2, y: 0.2 } });
    h.emit({ kind: "answer", seq: 3, frameId: 1, card: CARD_A, boxAtPoint: true, pendingAmbient: 0 });
    expect(h.shownLog.at(-1)?.cardId).toBe("A");

    // Once cadenceMs (500 ms) elapses, the next playing video frame triggers a fresh identify capture.
    h.advance(250);
    h.setFrame(18);
    expect(h.grabs).toBe(2);
    expect(h.sent).toHaveLength(4);
    expect(h.sent[3]).toMatchObject({ kind: "identify", frameId: 18, point: { x: 0.2, y: 0.2 } });
  });

  it("supports ambientMode boxes and recognized-idle with immediate pointer preemption", () => {
    const hBoxes = harness({ ambientMode: "boxes" });
    hBoxes.ctrl.onPointer({ isTrusted: true, x: 0.2, y: 0.2, touch: false });
    hBoxes.emit({ kind: "ready" });
    hBoxes.emit({
      kind: "answer",
      seq: 1,
      frameId: 1,
      card: CARD_A,
      boxAtPoint: true,
      ambientBoxes: [CARD_A.box, CARD_B.box],
      pendingAmbient: 0,
    });
    expect(hBoxes.ambientBoxesLog).toEqual([[CARD_A.box, CARD_B.box]]);
    expect(hBoxes.idleQueue).toHaveLength(0);

    // recognized-idle publishes tooltip first, then schedules ambient-step, and cancels it on pointer move!
    const hIdle = harness({ ambientMode: "recognized-idle" });
    hIdle.ctrl.onPointer({ isTrusted: true, x: 0.2, y: 0.2, touch: false });
    hIdle.emit({ kind: "ready" });
    expect(hIdle.sent[0]).toMatchObject({ kind: "identify", ambientMode: "recognized-idle" });
    hIdle.emit({
      kind: "answer",
      seq: 1,
      frameId: 1,
      card: CARD_A,
      boxAtPoint: true,
      ambientBoxes: [CARD_A.box, CARD_B.box],
      pendingAmbient: 2,
    });
    expect(hIdle.shownLog.at(-1)?.cardId).toBe("A");
    expect(hIdle.idleQueue).toHaveLength(1);

    // Pointer moves BEFORE idle runs -> scheduled ambient task is cancelled and Phase-1 hover-cached fires immediately!
    hIdle.ctrl.onPointer({ isTrusted: true, x: 0.6, y: 0.2, touch: false });
    expect(hIdle.idleQueue[0]!.cancelled).toBe(true);
    expect(hIdle.sent.at(-1)).toMatchObject({ kind: "hover-cached", point: { x: 0.6, y: 0.2 } });
    hIdle.emit({ kind: "answer", seq: 2, frameId: 1, card: CARD_B, boxAtPoint: true, pendingAmbient: 1 });
    expect(hIdle.shownLog.at(-1)?.cardId).toBe("B");

    // Now let idle run -> sends ambient-step, receives ambient-answer, updates ambientCards!
    hIdle.runNextIdle(); // cancelled one
    hIdle.runNextIdle(); // fresh one scheduled after seq 2
    expect(hIdle.sent.at(-1)).toMatchObject({ kind: "ambient-step", frameId: 1 });
    expect(hIdle.ctrl.state.ambientInFlight).toBe(true);
    // Pointer move while ambient-step is in flight queues immediate follow-up when slice lands.
    hIdle.ctrl.onPointer({ isTrusted: true, x: 0.2, y: 0.2, touch: false });
    hIdle.emit({
      kind: "ambient-answer",
      seq: 3,
      frameId: 1,
      ambientCards: [{ cardId: "A", name: "Card A", box: CARD_A.box }],
      pendingAmbient: 0,
    });
    expect(hIdle.ambientCardsLog.at(-1)).toHaveLength(1);
    expect(hIdle.sent.at(-1)).toMatchObject({ kind: "hover-cached", point: { x: 0.2, y: 0.2 } });
  });

  it("enforces SHOWN_HOLD, READING_HOLD, discontinuity reset, idle unload, crash fallback, and stop()", () => {
    const h = harness({ hold: "shown" });
    h.ctrl.onPointer({ isTrusted: true, x: 0.2, y: 0.2, touch: false });
    h.emit({ kind: "ready" });
    h.emit({ kind: "answer", seq: 1, frameId: 1, card: CARD_A, boxAtPoint: true });
    h.advance(600);
    h.setFrame(2);
    h.emit({ kind: "answer", seq: 2, frameId: 2, card: null, boxAtPoint: false });
    expect(h.ctrl.state.shown?.cardId).toBe("A");
    h.advance(600);
    h.setFrame(3);
    h.emit({ kind: "answer", seq: 3, frameId: 3, card: null, boxAtPoint: false });
    expect(h.ctrl.state.shown).toBeNull();

    // READING_HOLD marks held after 2 misses and stops captures past grace.
    const hr = harness({ hold: "reading" });
    hr.ctrl.onPointer({ isTrusted: true, x: 0.2, y: 0.2, touch: false });
    hr.emit({ kind: "ready" });
    hr.emit({ kind: "answer", seq: 1, frameId: 1, card: CARD_A, boxAtPoint: true });
    hr.advance(600);
    hr.setFrame(2);
    hr.emit({ kind: "answer", seq: 2, frameId: 2, card: null, boxAtPoint: false });
    hr.advance(600);
    hr.setFrame(3);
    hr.emit({ kind: "answer", seq: 3, frameId: 3, card: null, boxAtPoint: false });
    expect(hr.ctrl.state.shown?.held).toBe(true);
    const grabsBefore = hr.grabs;
    hr.advance(11_000);
    hr.setFrame(4);
    expect(hr.grabs).toBe(grabsBefore);
    hr.ctrl.onDiscontinuity();
    expect(hr.ctrl.state.shown).toBeNull();
    expect(hr.ctrl.state.cachedFrameId).toBeNull();

    // Idle unload + resume without consuming restart budget, then 1 crash restart, then failed.
    const hi = harness();
    hi.ctrl.onPointer({ isTrusted: true, x: 0.2, y: 0.2, touch: false });
    hi.emit({ kind: "ready" });
    hi.emit({ kind: "answer", seq: 1, frameId: 1, card: null, boxAtPoint: false });
    hi.advance(600_000);
    hi.ctrl.checkIdle();
    expect(hi.ctrl.state.worker).toBe("idle");
    expect(hi.ctrl.state.restarts).toBe(0);

    hi.ctrl.onPointer({ isTrusted: true, x: 0.2, y: 0.2, touch: false });
    hi.emit({ kind: "ready" });
    expect(hi.spawns).toBe(2);
    expect(hi.lastFallback).toBe(false);

    hi.emit({ kind: "crashed", reason: "oom" });
    expect(hi.spawns).toBe(3);
    expect(hi.lastFallback).toBe(true);
    expect(hi.ctrl.state.restarts).toBe(1);
    hi.emit({ kind: "ready" });
    hi.emit({ kind: "crashed", reason: "oom2" });
    expect(hi.ctrl.state.worker).toBe("failed");

    hi.ctrl.stop();
    expect(hi.ctrl.state.worker).toBe("idle");
  });

  it("supports async Promise grabFrame and closes stale bitmaps if leave or stop races with capture", async () => {
    let clock = 0;
    const sent: PushWorkerReq[] = [];
    let emit!: (r: PushWorkerRes) => void;
    let resolveGrab!: (v: { bitmap: { id: number; close: () => void }; frameId: number } | null) => void;
    let closed = 0;
    const readyWidths: Array<{ min: number; max: number } | undefined> = [];
    let idleFired = 0;

    const ctrl = new PushHoverController({
      now: () => clock,
      grabFrame: () =>
        new Promise((resolve) => {
          resolveGrab = resolve;
        }),
      spawnWorker: (_fallback, onMsg) => {
        emit = onMsg;
        return { post: (m) => sent.push(m), close: () => {} };
      },
      onReady: (w) => readyWidths.push(w),
      onIdle: () => {
        idleFired += 1;
      },
      onShown: () => {},
    });

    ctrl.onPointer({ isTrusted: true, x: 0.2, y: 0.2, touch: false });
    emit({ kind: "ready", analysisWidth: { min: 640, max: 1280 } });
    expect(readyWidths).toEqual([{ min: 640, max: 1280 }]);
    expect(ctrl.state.inFlight).toBe(true);
    expect(sent).toHaveLength(0);

    // Leave before async grab settles -> bitmap must be closed and NEVER posted!
    ctrl.onLeave();
    resolveGrab({ bitmap: { id: 1, close: () => { closed += 1; } }, frameId: 1 });
    await Promise.resolve();
    expect(closed).toBe(1);
    expect(sent).toHaveLength(0);
    expect(ctrl.state.inFlight).toBe(false);

    // Re-enter -> async grab resolves cleanly and posts identify!
    ctrl.onPointer({ isTrusted: true, x: 0.3, y: 0.4, touch: false });
    resolveGrab({ bitmap: { id: 2, close: () => { closed += 1; } }, frameId: 2 });
    await Promise.resolve();
    expect(closed).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ kind: "identify", frameId: 2, point: { x: 0.3, y: 0.4 } });

    // Answer clears inFlight, then idle unload triggers onIdle.
    emit({ kind: "answer", seq: 1, frameId: 2, card: null, boxAtPoint: false });
    clock += 600_000;
    ctrl.checkIdle();
    expect(idleFired).toBe(1);
  });

  it("switches hold mode via setHold without restarting worker and republishes moved card boxes", () => {
    const h = harness({ hold: "shown" });
    h.ctrl.onPointer({ isTrusted: true, x: 0.2, y: 0.2, touch: false });
    h.emit({ kind: "ready" });
    h.emit({ kind: "answer", seq: 1, frameId: 1, card: CARD_A, boxAtPoint: true });
    expect(h.shownLog).toHaveLength(1);

    // Card shifts slightly on next frame -> onShown republishes updated box.
    h.advance(600);
    h.setFrame(2);
    const shifted: PushHoverCard = { ...CARD_A, box: { x: 0.15, y: 0.1, width: 0.2, height: 0.3 } };
    h.emit({ kind: "answer", seq: 2, frameId: 2, card: shifted, boxAtPoint: true });
    expect(h.shownLog).toHaveLength(2);
    expect(h.shownLog.at(-1)?.box.x).toBe(0.15);

    // Switching hold clears shown card without respawning worker.
    h.ctrl.setHold("reading");
    expect(h.spawns).toBe(1);
    expect(h.ctrl.state.shown).toBeNull();
  });
});

describe("attachVideoFrameCounter", () => {
  it("subscribes to requestVideoFrameCallback, emits frame counts, and cancels cleanly", () => {
    let savedCb: ((now: number, meta: { presentedFrames: number; mediaTime: number }) => void) | null = null;
    let nextHandle = 1;
    const cancelled: number[] = [];
    const seen: Array<[number, number]> = [];
    const detach = attachVideoFrameCounter(
      {
        requestVideoFrameCallback: (cb) => {
          savedCb = cb;
          return nextHandle++;
        },
        cancelVideoFrameCallback: (h) => cancelled.push(h),
      },
      (frames, t) => seen.push([frames, t]),
    );
    savedCb!(10, { presentedFrames: 7, mediaTime: 0.25 });
    expect(seen).toEqual([[7, 0.25]]);
    detach();
    expect(cancelled).toEqual([2]);
    // No-op when absent.
    expect(() => attachVideoFrameCounter({}, () => {})()).not.toThrow();
  });
});
