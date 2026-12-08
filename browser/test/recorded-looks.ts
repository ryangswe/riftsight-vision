// SPDX-License-Identifier: Apache-2.0
// Recorded looks (test/fixtures/recorded-looks/*.json, made by scripts/record-looks.mjs) turned
// back into the pipeline's answers: one `FrameAnalysis` per look, as the worker would send it.
// A recording keeps numbers only, so the card id stands in for the name.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { hoverCardsOf } from "../src/hover-at.js";
import type { HoverSelection } from "../src/hover-layer.js";
import type { BoxResult, FaceResult, FrameAnalysis } from "../src/pipeline.js";

/** One box of a recorded look, as `record-looks.ts` wrote it. */
export interface RecordedBox {
  box: [number, number, number, number];
  score: number;
  cls: number;
  face: { cardId: string | null; topId: string; similarity: number; margin: number; kept: boolean } | null;
}

export interface RecordedLook {
  /** Seconds from the clip's start. */
  t: number;
  boxes: RecordedBox[];
}

export interface Recording {
  about: string;
  frame: { width: number; height: number };
  maxAgeMs: number;
  selection: HoverSelection;
  looks: RecordedLook[];
}

const here = dirname(fileURLToPath(import.meta.url));

export function loadRecording(name: "atlas" | "physical"): Recording {
  return JSON.parse(readFileSync(join(here, "fixtures", "recorded-looks", `${name}.json`), "utf-8")) as Recording;
}

/** The analysis the pipeline gave for a recorded look: its boxes with consistent face results
 *  (the id is the name; a card is named when its id is), and the hover layer the real
 *  `hoverCardsOf` builds from them under the recording's selection. */
export function analysisOf(recording: Recording, look: RecordedLook): FrameAnalysis {
  const boxes: BoxResult[] = look.boxes.map((b) => ({
    box: [...b.box],
    score: b.score,
    cls: b.cls,
    className: b.cls === 0 ? "face" : "back",
    face:
      b.face === null
        ? null
        : ({
            topId: b.face.topId,
            topName: b.face.topId,
            similarity: b.face.similarity,
            margin: b.face.margin,
            look: 0,
            retried: false,
            tauPassed: b.face.cardId !== null,
            accepted: b.face.cardId !== null,
            cardId: b.face.cardId,
            name: b.face.cardId,
            kept: b.face.kept,
          } satisfies FaceResult),
  }));
  const analysis: FrameAnalysis = {
    frame: { ...recording.frame },
    boxes,
    hover: { selection: recording.selection, cards: [] },
    tracks: { shown: false, cards: [] },
    discontinuity: false,
    retried: 0,
    embeddings: 0,
    timings: { detectorMs: 0, recognizeMs: 0, analyzeMs: 0 },
  };
  analysis.hover.cards = hoverCardsOf(analysis, recording.selection);
  return analysis;
}

/** The index of the look nearest to `clipSec` seconds into the clip. */
export function nearestLook(recording: Recording, clipSec: number): number {
  let best = 0;
  for (let i = 1; i < recording.looks.length; i += 1) {
    if (Math.abs(recording.looks[i]!.t - clipSec) < Math.abs(recording.looks[best]!.t - clipSec)) best = i;
  }
  return best;
}
