// SPDX-License-Identifier: Apache-2.0
// Record what the pipeline answers, look by look, on frames cut from a real video, so that tests
// can replay a recording's jittering boxes and missed looks through the hover session
// (test/recorded-looks.test.ts). The models run on ONNX Runtime Web's WebAssembly backend under
// Node, as `agreement.ts` runs them.
//
// Usage: node scripts/record-looks.mjs JOB.json > RECORDING.json
//
//   JOB.json  {"release": "<path of a release document>", "source": {...},
//              "frames": [{"t": <seconds into the clip>, "rgba": "<path of raw RGBA bytes>",
//                          "width": W, "height": H}]}
//
// Each frame is analyzed alone (the pipeline is reset before it), so any look can answer any
// request in any order. A recording keeps numbers only: the frame size, each box with its
// detector score and, for a face, the card id the accept rule named (or none), the best row's
// id, the score, the margin and whether the box was kept. Card names are left out; the replay
// uses the id in their place. `source` is copied as it is: what the frames were cut from.

import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

import { analyzeFrame, loadRelease } from "../src/load.js";
import { fetchFile } from "./files.js";

interface Job {
  release: string;
  source: Record<string, unknown>;
  frames: Array<{ t: number; rgba: string; width: number; height: number }>;
}

const round = (value: number, places: number): number => Number(value.toFixed(places));

async function main(): Promise<void> {
  const jobPath = process.argv[2];
  if (!jobPath) throw new Error("usage: node scripts/record-looks.mjs JOB.json");
  const job = JSON.parse(await readFile(jobPath, "utf-8")) as Job;
  const loaded = await loadRelease(pathToFileURL(job.release), { providers: ["wasm"], deps: { fetchFn: fetchFile } });
  const looks = [];
  let frame: { width: number; height: number } | null = null;
  for (const f of job.frames) {
    const data = new Uint8ClampedArray(await readFile(f.rgba));
    if (data.length !== f.width * f.height * 4) throw new Error(`${f.rgba}: expected ${f.width * f.height * 4} bytes, found ${data.length}`);
    loaded.pipeline.reset();
    const analysis = await analyzeFrame(loaded, { data, width: f.width, height: f.height });
    frame ??= analysis.frame;
    if (analysis.frame.width !== frame.width || analysis.frame.height !== frame.height) throw new Error(`${f.rgba}: every frame must have one size`);
    looks.push({
      t: round(f.t, 3),
      boxes: analysis.boxes.map((b) => ({
        box: b.box.map((v) => round(v, 1)),
        score: round(b.score, 4),
        cls: b.cls,
        face:
          b.face === null
            ? null
            : {
                cardId: b.face.cardId,
                topId: b.face.topId,
                similarity: round(b.face.similarity, 4),
                margin: round(b.face.margin, 4),
                kept: b.face.kept,
              },
      })),
    });
  }
  await loaded.dispose();
  process.stdout.write(
    `${JSON.stringify({ release: loaded.release.id, selection: loaded.release.hover.selection, maxAgeMs: loaded.release.hover.maxAgeMs, source: job.source, frame, looks })}\n`,
  );
}

main().catch((error: unknown) => {
  process.stderr.write(`record-looks: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
