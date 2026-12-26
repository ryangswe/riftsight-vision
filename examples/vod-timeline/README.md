<!-- SPDX-License-Identifier: Apache-2.0 -->

# Match VOD timeline extractor (`@tabletopcv/core` + `BoardGraph`)

Minimal TypeScript starter that turns a sequence of sampled match VOD frames into a canonical,
JSON-serializable match timeline using:

- `@tabletopcv/core` (`loadRelease`, optional `loadSpatial`, `analyzeFrame`, `toFrameEvidence` /
  `FrameEvidenceV1`).
- `@tabletopcv/core/experimental` (`BoardGraph` with `recordHistory: true`,
  `observationsFromAnalysis`, `trackSnapshotToJson`, and `consolidateBidirectional()` to backfill
  cards that were initially occluded or blurry and identified later in the same shot).

## Use it

```bash
npm install @tabletopcv/core
```

Feed any ordered async iterable or array of `{ frame, tSec }` frames (from browser `<video>`
seeking, WebCodecs `VideoDecoder`, or decoded frames in Node.js) into `extractVodTimeline`. The
returned `VodTimelineJson` object serializes straight to `JSON.stringify(...)` with both causal
`FrameEvidenceV1` per-frame records and bidirectionally consolidated board tracks.

`timeline.ts` is typechecked by `browser/test/pack-core.test.ts` against the packed
`@tabletopcv/core` tarball on every CI run.
