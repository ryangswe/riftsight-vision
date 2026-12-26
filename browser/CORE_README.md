<!-- SPDX-License-Identifier: Apache-2.0 -->

# `@tabletopcv/core`

Standalone, game-agnostic trading-card detection, recognition, allowlist/topK scoring,
spatial-patch verification, and debounced video appearance scanning for browsers, Web Workers,
and Node.js — powered by ONNX Runtime Web.

This package is the decoupled vision core of
[TabletopCV](https://tabletop.cv) ([ryangswe/tabletopcv](https://github.com/ryangswe/tabletopcv)).
It carries no browser-extension host, capture-polling, remote-release, store-packaging, or
OpenCV.js dependencies.

## Install

```bash
npm install @tabletopcv/core
```

`@tabletopcv/core` pins the exact matching `onnxruntime-web` runtime in `dependencies` so your
bundler and Node.js resolve a single copy of ONNX Runtime Web alongside its `.wasm` binaries and
TypeScript declarations.

## Entry points (3-tier stability surface)

- **`@tabletopcv/core`** — Stable public surface (WebGPU + CPU WebAssembly via
  `onnxruntime-web/all`, using `ort-wasm-simd-threaded.jsep.{mjs,wasm}`): release loading
  (`loadRelease`, `loadSpatial`, `parseRelease`), `Pipeline` / `analyzeFrame` / `hoverAt`,
  canonical `FrameEvidenceV1` / `toFrameEvidence`, `EmbeddingRecognizer`, `CardAppearanceScanner`,
  `scanVideo`, `TileMadGate`, and `CropDiffCache`.
- **`@tabletopcv/core/wasm`** — Same stable public surface compiled for CPU WebAssembly only
  (`onnxruntime-web/wasm`, using `ort-wasm-simd-threaded.{mjs,wasm}` — roughly half the `.wasm`
  binary size).
- **`@tabletopcv/core/experimental`** — Opt-in Layer-2 persistent tabletop `BoardGraph`,
  multi-scale `SpatialStage` / `LazyRangeSpatialIndex`, `computeHandVisibilityMask`, and 4-corner
  quad geometry (`quadIou`, `quadNms`, `warpQuadRgba`). May evolve across minor releases before
  promotion to `@tabletopcv/core`.
- **`@tabletopcv/core/internal`** — Low-level ONNX runners, raw preprocessing/letterbox/decode
  helpers, binary bank/spatial codecs, and tilted-retry utilities. Unstable; no semver promise.

## Usage

### Load a release and analyze frames

```ts
import { loadRelease, analyzeFrame, CardAppearanceScanner } from "@tabletopcv/core";

const loaded = await loadRelease("https://example.com/vision/release.json", {
  // In a browser, point to the folder hosting ONNX Runtime's .mjs/.wasm files,
  // or split them when your static host has a per-file size cap (e.g. 25 MiB):
  wasmPaths: {
    mjs: "/ort/ort-wasm-simd-threaded.jsep.mjs",
    wasm: "https://cdn.example.com/ort/ort-wasm-simd-threaded.jsep.wasm",
  },
});

const frameAnalysis = await analyzeFrame(loaded, frame, videoTimeSec, {
  allowlist: deckCardIds,
  allowlistMode: "boost",
  topK: 3,
  excludeRects: [{ x: 0, y: 0, width: 0.2, height: 0.25 }],
});
```

### Debounced card appearance scanning (`CardAppearanceScanner`)

```ts
import { CardAppearanceScanner } from "@tabletopcv/core";

const scanner = new CardAppearanceScanner(loaded.pipeline, {
  allowlist: deckCardIds,
  allowlistMode: "boost",
  confirmFrames: 2,
  confirmWindowSec: 3.0,
  disappearAfterSec: 4.0,
  excludeRects: [{ x: 0.78, y: 0.0, width: 0.22, height: 0.28 }],
  onEvent(event) {
    console.log(event.kind, event.appearance.cardId, event.appearance.name);
  },
});

const step = await scanner.push(frame, videoTimeSec);
// step.suggestions -> confirmed active cards not suppressed by the user
// scanner.suppress(cardId) / scanner.resetCard(cardId) / scanner.finish()
```

### Choosing `allowlistMode`: `"boost"` vs `"filter"`

- **Prefer `allowlistMode: "boost"` (default `allowlistBoost: 0.06`) for decklists and match priors.**
  Soft boost adds a small cosine prior to expected cards — lifting recall under glare and partial
  occlusion while still recognizing unexpected, sideboard, token, or mis-entered off-list cards.
- **Reserve `allowlistMode: "filter"` for strictly closed sets** where off-list cards cannot appear
  (hard filtering masks every unlisted card out and fails closed if the list is empty or unmatched).

### WASM-only entry

```ts
import { loadRelease, CardAppearanceScanner } from "@tabletopcv/core/wasm";
```

## License

Apache-2.0. See `LICENSE`, `NOTICE`, `PROVENANCE.md`, and `TRADEMARK.md` in this package and
[ryangswe/tabletopcv](https://github.com/ryangswe/tabletopcv).
