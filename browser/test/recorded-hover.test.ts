// SPDX-License-Identifier: Apache-2.0
// The hover session on recorded looks: what the pipeline really answered, look by look, on a Rift
// Atlas game and on a tournament table filmed from above (test/fixtures/recorded-looks), replayed
// through the real session core, scheduler and `hoverAt`. Hand-made answers are tidy: a still card
// has one box to the float, a card is never missed once and seen again, a neighbor never covers
// the pointer for one look. These recordings have all of that, and the reading hold's rules
// (`READING_HOLD`) are checked against it.
//
// A fake worker answers each frame request with the look nearest the request's video time. The
// recordings are 30 s long with a look every 0.5 s, and a resting pointer is looked at about once
// a second, so which looks the session sees depends on when its first look starts: a test that
// needs one particular look says which clip time makes the session ask for it (and checks the
// look was in fact answered). The pointer trembles by a pixel every second where a test needs
// looks to keep coming (analysis stops 10 s after the last pointer activity).
import { describe, expect, it } from "vitest";

import { hoverAt } from "../src/hover-at.js";
import type { WorkerReply, WorkerRequest } from "../src/messages.js";
import type { FrameAnalysis } from "../src/pipeline.js";
import { READING_HOLD, SessionCore, type SessionCoreOptions, type Shown } from "../src/session-core.js";
import { analysisOf, loadRecording, nearestLook, type Recording } from "./recorded-looks.js";

/** The video's time at the clip's start: a clip's own seconds are never the media time. */
const BASE = 100;
const TICK_MS = 250;

type FrameRequest = Extract<WorkerRequest, { kind: "frame" }>;

/** A session over a recorded clip. */
class ClipReplay {
  clock = 1_000;
  /** Media time in seconds. */
  media: number;
  playing = true;
  readonly core: SessionCore;
  /** What the core published through `onShown`, with the clip time of each. */
  readonly shown: Array<{ clip: number; card: Shown | null }> = [];
  /** Every frame request the worker got; `look` is the recorded look that answered it, null when
   *  the worker reused its newest analysis (`reuseOf`). */
  readonly requests: Array<{ request: FrameRequest; look: number | null; clip: number }> = [];
  private readonly analyses: FrameAnalysis[];
  private readonly pending: number[] = [];
  private lastAnalyzed: { requestId: number; analysis: FrameAnalysis } | null = null;

  constructor(
    readonly rec: Recording,
    startClip: number,
    options: SessionCoreOptions,
  ) {
    this.media = BASE + startClip;
    this.analyses = rec.looks.map((l) => analysisOf(rec, l));
    this.core = new SessionCore(
      {
        now: () => this.clock,
        toWorker: (request) => this.worker(request),
        capture: (requestId) => void this.pending.push(requestId),
        onShown: (card) => void this.shown.push({ clip: this.clip, card }),
        mediaTimeNow: () => this.media,
      },
      options,
    );
    this.core.fromWorker({
      kind: "release-status", ok: true, error: null, cards: [],
      release: {
        id: "recorded", game: "riftbound", locale: "en", detector: { version: "d", ep: "wasm" }, recognizer: { version: "r", ep: "wasm" },
        bankCards: 1, catalogCards: 1, identityLevel: "name", decode: { threshold: 0.3, nmsIou: 0.45, maxProposals: 80, minCropPx: 24 },
        accept: { tau: 0.62, delta: 0.05 }, hoverSelection: rec.selection, hoverMaxAgeMs: rec.maxAgeMs, analysisWidth: { min: 720, max: 1920 }, ortWeb: "1.29.0",
      },
    } as unknown as WorkerReply);
  }

  /** Seconds into the clip. */
  get clip(): number {
    return this.media - BASE;
  }

  /** The recorded looks the worker analyzed (not reused), in order. */
  get looks(): number[] {
    return this.requests.flatMap((r) => (r.look === null ? [] : [r.look]));
  }

  private worker(request: WorkerRequest): void {
    if (request.kind !== "frame") return;
    const { envelope, videoTimeSec } = request;
    let analysis: FrameAnalysis;
    let look: number | null = null;
    if (request.reuseOf !== undefined && this.lastAnalyzed?.requestId === request.reuseOf) {
      analysis = { ...this.lastAnalyzed.analysis, reused: true };
    } else {
      look = nearestLook(this.rec, videoTimeSec - BASE);
      analysis = this.analyses[look]!;
      this.lastAnalyzed = { requestId: envelope.requestId, analysis };
    }
    this.requests.push({ request, look, clip: videoTimeSec - BASE });
    // The reply comes back at once: what is under test is the session's policy, not the round trip.
    this.core.fromWorker({
      kind: "frame-result", envelope, videoTimeSec, width: this.rec.frame.width, height: this.rec.frame.height, workerMs: 5, analysis,
    });
  }

  /** Answer the captures the core asked for with the picture on screen now. */
  private service(): void {
    while (this.pending.length > 0) {
      const requestId = this.pending.shift()!;
      const bitmap = { width: this.rec.frame.width, height: this.rec.frame.height, close() {} } as unknown as ImageBitmap;
      this.core.frame(requestId, bitmap, this.media);
    }
  }

  /** The pointer at (x, y), in pixels of the recorded frame. */
  pointerAt(x: number, y: number): void {
    this.core.pointer(x / this.rec.frame.width, y / this.rec.frame.height, this.media);
    this.service();
  }

  /** Time passes by `ms`, in driver ticks; a playing video presents a frame each tick. */
  advance(ms: number, each?: (replay: ClipReplay) => void): void {
    for (let spent = 0; spent < ms; spent += TICK_MS) {
      this.clock += TICK_MS;
      if (this.playing) {
        this.media += TICK_MS / 1000;
        this.core.presented(this.media);
      }
      this.core.tick();
      this.service();
      each?.(this);
    }
  }

  /** Play `ms` with the pointer resting at (x, y) but for a one-pixel tremor each second. */
  playTrembling(x: number, y: number, ms: number): void {
    let ticks = 0;
    this.advance(ms, (replay) => {
      ticks += 1;
      if (ticks % 4 === 0) replay.pointerAt(x + (ticks % 8 === 0 ? 1 : -1), y);
    });
  }
}

const atlas = loadRecording("atlas");
const physical = loadRecording("physical");

/** Which card a look names at (x, y), by the real hit test. */
const namedAt = (rec: Recording, look: number, x: number, y: number): string | null => hoverAt(analysisOf(rec, rec.looks[look]!), x, y).cardId;

/** Card ids of the messages, `null` for a message that shows nothing. */
const cardIds = (replay: ClipReplay): Array<string | null> => replay.shown.map((m) => m.card?.cardId ?? null);

describe("the reading hold on recorded looks", () => {
  // The big card at (732, 406) on the Atlas board: named by looks 0 to 4, missed by look 5, and
  // gone from there for good (it moved into the hand). The spot (816, 523) is its center.
  it("1. keeps the outline hidden once the card has left, however long no look comes", () => {
    const [x, y] = [816, 523];
    for (let look = 0; look <= 4; look += 1) expect(namedAt(atlas, look, x, y), `look ${look}`).toBe("VEN-083");
    for (let look = 6; look < atlas.looks.length; look += 1) expect(namedAt(atlas, look, x, y), `look ${look}`).toBeNull();

    const replay = new ClipReplay(atlas, 0, { hold: READING_HOLD });
    replay.pointerAt(x, y);
    // The pointer rests: looks stop 10 s after its last move, and the newest answer ages out
    // (hover max age, 2 s) while the video plays on to 25 s.
    replay.advance(25_000);

    const held = replay.shown.map((m) => m.card?.held === true);
    const first = held.indexOf(true);
    expect(first, "the outline is hidden once looks show the card gone").toBeGreaterThan(0);
    const lastLook = replay.requests.at(-1)!.clip;
    expect(replay.clip - lastLook, "the kept card outlives the hover's max age").toBeGreaterThan(atlas.maxAgeMs / 1000 * 2);
    // `held` may be set once and never comes off again: no message after it shows the card
    // without the mark, and the kept card is still the one shown at the end.
    expect(held.slice(first), `held across the messages ${JSON.stringify(replay.shown.map((m) => [m.clip, m.card?.cardId, m.card?.held]))}`).not.toContain(false);
    expect(new Set(cardIds(replay))).toEqual(new Set(["VEN-083"]));
    expect(replay.core.shown()).toMatchObject({ cardId: "VEN-083", held: true });
  });

  // A card on the Atlas hand fan, beside others that overlap it in every look.
  it("2. keeps its memory of overlapping cards bounded however often shown() is read", () => {
    const [x, y] = [490, 670];
    const replay = new ClipReplay(atlas, 3.5, { hold: READING_HOLD });
    // What the hold remembers about the cards overlapping the kept one (its private state: the
    // size of that list is the only way to see that it does not grow).
    const memory = (): number => {
      const held = (replay.core as unknown as { held: { reading?: { neighbors: unknown[] }; neighbors?: unknown[] } | null }).held;
      return (held?.reading?.neighbors ?? held?.neighbors ?? []).length;
    };
    replay.pointerAt(x, y);
    const sizes: number[] = [];
    // A host reads shown() several times per tick; here 200 times.
    replay.advance(8_000, (r) => {
      for (let i = 0; i < 200; i += 1) r.core.shown();
      sizes.push(memory());
    });
    expect(replay.looks.length, "several looks were taken").toBeGreaterThan(3);
    expect(new Set(cardIds(replay))).toEqual(new Set(["VEN-083"]));
    expect(Math.min(...sizes), "the fan overlaps the kept card").toBeGreaterThan(0);
    expect(Math.max(...sizes), `memory after each tick: ${sizes.join(",")}`).toBeLessThanOrEqual(16);
    expect(sizes.at(-1), "no growth with more reads").toBe(sizes[8]);
  });

  describe("3. keeps the card while the pointer rests", () => {
    // Table scene: VEN-038 lies at (785, 310). VEN-058 lies above it, its box reaching down to
    // y 312 (named in look 24, the one look that lists it as overlapping), and slides down onto
    // the spot in looks 28 and later after VEN-038 is lifted. The pointer sits where both boxes
    // meet and only trembles, so the card that slid under it must not replace the kept one.
    it("a card slides under it while it trembles", () => {
      const [x, y] = [808, 311];
      const replay = new ClipReplay(physical, 0, { hold: READING_HOLD });
      replay.pointerAt(x, y);
      replay.playTrembling(x, y, 22_000);
      expect(namedAt(physical, 0, x, y)).toBe("VEN-038");
      expect(namedAt(physical, 24, x, y)).toBe("VEN-038");
      expect(namedAt(physical, 28, x, y), "the card that slid in").toBe("VEN-058");
      expect(replay.looks, "the session saw both looks").toEqual(expect.arrayContaining([24, 28]));
      expect(new Set(cardIds(replay))).toEqual(new Set(["VEN-038"]));
      expect(replay.core.shown()).toMatchObject({ cardId: "VEN-038", held: true });
    });

    // Atlas: OGN-232 at (1018, 500) beside the big card preview the game shows over the board
    // (SFD-167 and SFD-206, looks 15 to 17, the same box). Look 47 shows another big card, VEN-083,
    // in that box and over the pointer: a new card landing where an old neighbor was. The session
    // must see an odd look (start at 6.5 s, one look a second) to see look 47. This guards the
    // outcome, with two rules in play: a remembered neighbor matches a new card only by card as
    // well as box, and the previews have long been forgotten by look 47 (the hold remembers the
    // overlapping cards of its last few sightings). Loosening either rule alone still passes here;
    // the session-core tests pin each one.
    it("a new card lands where an old neighbor was", () => {
      const [x, y] = [1024, 502];
      expect(namedAt(atlas, 13, x, y)).toBe("OGN-232");
      expect(namedAt(atlas, 47, x, y)).toBe("VEN-083");
      const replay = new ClipReplay(atlas, 6.5, { hold: READING_HOLD });
      replay.pointerAt(x, y);
      replay.playTrembling(x, y, 18_000);
      expect(replay.looks, "the session saw the previews and the landing").toEqual(expect.arrayContaining([15, 17, 47]));
      expect(new Set(cardIds(replay))).toEqual(new Set(["OGN-232"]));
      expect(replay.core.shown()).toMatchObject({ cardId: "OGN-232" });
    });
  });

  describe("6. one look that misses the kept card", () => {
    // Table scene: SFD-R02 lies at (975, 215). Some looks name another card, RAD-R02, in its box
    // (looks 3, 7, 12 and 19), and each time the next look names SFD-R02 again. Looks 24 and 26
    // then miss it two in a row. The session sees the even looks (start at 0, one a second): 12 is
    // the single miss, 24 and 26 the double.
    const [x, y] = [1012, 268];
    it("does not set held, and sets it after two in a row", () => {
      const replay = new ClipReplay(physical, 0, { hold: READING_HOLD });
      replay.pointerAt(x, y);
      replay.playTrembling(x, y, 11_500);
      const answered = replay.looks;
      const misses = answered.filter((look) => namedAt(physical, look, x, y) !== "SFD-R02");
      expect(misses, "a look that names another card at the kept card's spot").toContain(12);
      for (let i = 1; i < answered.length; i += 1) expect(misses.includes(answered[i - 1]!) && misses.includes(answered[i]!), `looks ${answered[i - 1]} and ${answered[i]}`).toBe(false);
      expect(replay.shown.map((m) => m.card?.held), "held while the card is only missed once").not.toContain(true);
      expect(new Set(cardIds(replay))).toEqual(new Set(["SFD-R02"]));

      // The rest of the clip: looks 24 and 26 miss it in a row, and now held is set.
      replay.playTrembling(x, y, 3_000);
      expect(namedAt(physical, 24, x, y)).not.toBe("SFD-R02");
      expect(namedAt(physical, 26, x, y)).toBeNull();
      expect(replay.looks).toEqual(expect.arrayContaining([24, 26]));
      expect(replay.core.shown()).toMatchObject({ cardId: "SFD-R02", held: true });
    });
  });
});

describe("the session's reports on recorded looks", () => {
  // OGN-120 lies still at (345, 283) for the whole clip. Each look finds its box a little
  // different: 60 different boxes, an edge never more than 3 px (under 5 % of the card) from
  // where the first look put it.
  it("5. reports a still card once although every look's box differs", () => {
    const [x, y] = [400, 346];
    const track = physical.looks.map((l) => l.boxes.find((b) => b.face?.cardId === "OGN-120")!.box);
    expect(new Set(track.map((b) => b.join())).size, "the recorded wobble").toBeGreaterThan(40);
    for (const b of track) for (let k = 0; k < 4; k += 1) expect(Math.abs(b[k]! - track[0]![k]!)).toBeLessThan(0.05 * (k % 2 === 0 ? b[2] : b[3]));
    for (let look = 0; look < physical.looks.length; look += 1) expect(namedAt(physical, look, x, y), `look ${look}`).toBe("OGN-120");

    const replay = new ClipReplay(physical, 0, { hold: READING_HOLD });
    replay.pointerAt(x, y);
    replay.playTrembling(x, y, 29_000);
    expect(replay.looks.length, "looks taken").toBeGreaterThan(20);
    expect(replay.shown.map((m) => [m.card?.cardId, m.card?.held])).toEqual([["OGN-120", undefined]]);
  });

  // A paused picture is one recorded look held still (look 2 of the Atlas clip), and the stage
  // is asked for but not ready yet (loading).
  it("4. analyzes a paused picture once when the geometric stage is not ready", () => {
    const replay = new ClipReplay(atlas, 1, { hold: READING_HOLD, geometricScope: "focus", geometric: true });
    replay.playing = false;
    replay.core.presented(replay.media);
    replay.pointerAt(816, 523);
    replay.advance(12_000, (r) => {
      if (Math.round(r.clock / TICK_MS) % 8 === 0) r.pointerAt(817, 523);
    });
    const kinds = replay.requests.map((r) => (r.request.reuseOf !== undefined ? "reused" : r.request.geometricScope === "focus" ? "focus" : "full"));
    expect(kinds.length, "the picture was looked at again").toBeGreaterThanOrEqual(3);
    expect(kinds.slice(0, 3)).toEqual(["focus", "reused", "reused"]);
    expect(replay.looks, "one analysis of the picture").toEqual([2]);
    expect(replay.core.shown()).toMatchObject({ cardId: "VEN-083" });
  });
});
