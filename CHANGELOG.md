<!-- SPDX-License-Identifier: Apache-2.0 -->

# Changelog

All notable changes to this project are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project follows the
versioning rule in [docs/stability.md](docs/stability.md). Before 1.0, a minor version may
break the public surface; this file names each break and how to migrate.

## [Unreleased]

### Added

- **Site polish, adaptive dark mode, and opt-in community showcase scaffolding (`site/`):**
  - Alternated subtle Holo Violet + Rose radial washes and solid raised surfaces across `/` sections, removed the divider line directly under the hero stage, top-aligned proof ledger rows without row underlines, switched the site contact address to the support address, and added a data-driven opt-in community projects slot (`COMMUNITY_PROJECTS`) with a quiet invite line.
  - Added CSP-safe light/dark mode (`color-scheme: light dark`, synchronous `/theme-init.js`, and header Sun/Moon toggle synced via `localStorage` and cross-tab `storage` events with zero inline `<script>` tags).
- **TabletopCV brand system (Holo Violet + Rose), `og-image.png`, self-hosted variable fonts, and `--media` deploy pipeline (`site/`, `.github/banner.svg`, `browser/demo/`, `labeler/`):**
  - Replaced legacy `.github/banner.svg` with TabletopCV's Apache-2.0 vector banner in the brand palette (`#F7F4FA` Warm Paper, `#0E0D14` dark stage, `#C4B5FD` Lock Violet, `#FF6B9D` Hold Rose, `#5CE1E6` Rotated Cyan) and documented shared tokens in `site/tokens.json` and `site/public/brand.css`.
  - Bundled self-hosted Latin variable `.woff2` fonts (`Bricolage Grotesque`, `Inter`, `Martian Mono`) at build time into `site/dist/fonts/` with SIL OFL 1.1 notices in `site/dist/notices.txt`, plus build-time `site/dist/favicon.svg` and `1200×630` `site/dist/og-image.png` rendered via `@resvg/resvg-wasm` (zero binary assets committed to git).
  - Redesigned `/` with the centered Lock-on hero, right-rail paper pop-out card, visible `Built on TabletopCV` strip, plain-English proof ledger, and optional `--media <dir>` deploy-time injection for real match stills, card art thumbnails, and the `0:54` Hero Reel.
  - Unified `/demo/`, `/inspect/`, and `labeler/theme.css` on the brand palette's dark camera stage tokens (retiring legacy `#7c3aed` purple glow), added `2.2×` dark casing + heavy top edge + white outer selection ring in `browser/demo/inspect.ts`, and ordered real `One Piece` models first on `tabletop.cv/demo/`.
- **TabletopCV showcase site & hosted Cloudflare Workers demo (`site/`):**
  - Added Cloudflare Workers Static Assets project (`site/wrangler.jsonc`, `site/worker/index.ts`, `site/build.mjs`, `site/README.md`) serving the showcase landing page (`site/public/`), hosted `/demo/` (via `browser/scripts/pages.mjs`), and hosted `/inspect/`.
  - Streams `onnxruntime-web`'s `26.51 MiB` `ort-wasm-simd-threaded.jsep.wasm` sequentially from `<14 MiB` static chunks (`/_chunks/manifest.json`) via `TransformStream` to stay strictly under Cloudflare Workers Static Assets' 25 MiB per-asset limit without an external CDN or extra bucket, enforces `301` redirects from secondary domains (`www.tabletop.cv`, `tabletopcv.com`, `www.tabletopcv.com`) to `https://tabletop.cv`, and sets route-scoped CSP and security headers.
  - Added unit and end-to-end build/streaming verification tests in `browser/test/site-worker.test.ts`.
- **Hosted `/inspect/` presets & local spatial auto-attach (`browser/demo/inspect.ts`):**
  - Automatically attaches local `spatial.json` + `spatial.bin` when opening a `tabletopcv try` release folder in the inspector, adds a clear WebAssembly CPU fallback status note when WebGPU is unavailable, and supports opt-in hosted quick-load presets via `<meta name="tabletopcv-inspect-presets">`.

### Fixed

- **Spatial settings in the wrong place are no longer ignored in silence:** a `spatial.json` with an
  unknown key, or with its settings outside `candidates`, `match`, `fusion` and `gate`, ran on the
  defaults and said nothing. `cardvision cdn publish-release --spatial` now
  refuses such a file and names the key. Loading one, in Python or with `loadSpatial` in the
  browser, still works as before but warns, so releases that are already live keep their spatial
  stage. New: `cardvision.spatial.spatial_config_problems` for publishers with their own tool.
- **A `spatial.json` that names another `spatial.bin` is refused at publish:** when its
  `index.sha256` or `index.bytes` does not match the file that ships with it,
  `cardvision cdn publish-release --spatial` now stops before any upload. It used to publish, and a
  loader that checks the hash then refused the index.

## [0.21.0] - 2026-12-26

First **TabletopCV** release (`ryangswe/tabletopcv`, PyPI `tabletopcv`, npm `@tabletopcv/core`,
<https://tabletop.cv>): upgrades `fetch-weights` / `try` / `next` defaults from the legacy `v0.1.0`
Riftbound bundle to the universal zero-shot `v0.20.0` weights (`universal_dinov2_s_spatial.onnx` +
4-corner quad YOLOX), adds three CI-typechecked `@tabletopcv/core` starter recipes under
`examples/`, and lands remote spatial settings SHA-256 pinning plus consecutive post-`preparing`
refusal tracking.

**Changes that may need action:** The PyPI distribution is now `tabletopcv` (installing both
`tabletopcv` and `cardvision` commands; `import cardvision` stays unchanged), and the standalone
npm package is now `@tabletopcv/core` (replacing `@cardvision/core`). `fetch-weights` now downloads
the universal `v0.20.0` weights by default (~33.4 MB, 4 files); pass `--release v0.1.0` to fetch
the legacy Riftbound bundle.

### Added

- **Three copy-pasteable `@tabletopcv/core` starter recipes (`examples/`):**
  - `examples/web-hover/` — interactive hover overlay on `<video>` using `loadRelease`, `loadSpatial`, `captureFrame`, `analyzeFrame`, `hoverAt`, and split `{ mjs, wasm }` `wasmPaths`.
  - `examples/broadcast-scanner/` — live OBS / co-stream card feed using `CardAppearanceScanner`, `allowlistMode: "boost"`, `excludeRects`, and suppression callbacks.
  - `examples/vod-timeline/` — match VOD timeline JSON export using `toFrameEvidence` (`FrameEvidenceV1`) and `@tabletopcv/core/experimental` `BoardGraph` with `recordHistory: true` bidirectional backfill.
  - Strict consumer `tsc --noEmit` verification of all three starter recipes wired into `browser/test/pack-core.test.ts`.
- **Universal `v0.20.0` front-door defaults (`cardvision fetch-weights`, `cardvision try`, `cardvision next`):**
  - Upgraded `cardvision/release_assets.py` and `cardvision fetch-weights` defaults from the legacy `v0.1.0` Riftbound bundle to the universal zero-shot `v0.20.0` weights (`universal_dinov2_s_spatial.onnx`, `yolox_s_quad_v3_960x544-int8w.onnx`, `yolox_nano_quad_v3_640x384-fp16w.onnx`, `SHA256SUMS`; ~33.4 MB), preserving `--release v0.1.0` for legacy compatibility.
  - Updated `cardvision try` (with `--detector-tier quad-s|quad-nano`) to auto-detect universal `v0.20.0` weights and build a `dinov2_224` binary bank (`bank.bin`), multi-scale `spatial.bin` v2 (`--preset dinov2`) + `spatial.json`, and a 4-corner quad `release.json`, then run `infer --spatial` automatically.
  - Updated `cardvision next` to recognize pinned `v0.20.0` `SHA256SUMS` downloads alongside legacy `release.json` folders, and updated `cardvision/try_game/report.py` to read `accept` from `release/release.json` when `release/accept.json` is absent.
- **Persistent consecutive post-`preparing` refusal tracking (`browser/src/remote/`, `worker-session`, `host/compute`, `host/push-compute`):**
  - Added `FAILURE_KEY`, `readFailures`, `recordPostPreparingFailure`, `clearFailure` (and `choose.ts` wrappers `recordRuntimeFailure`, `clearRuntimeFailure`) to persist bounded, 24 h-expiring consecutive post-`preparing` refusal counters per `(id, sha256)` pointer and automatically promote repeat failures into `SKIP_KEY` (`>= 2` for `requiresWebGpu: true`, `>= 3` otherwise, ignoring `unexpected:` and frame-level errors).
  - Added optional `recordFailure` and `onRemoteReady` hooks on `WorkerSessionEnv`, `ComputeFrameEnv`, `HostComputeEnv["release"]`, and `PushHostComputeEnv["release"]` so extensions can persist consecutive non-deterministic post-`preparing` refusals and clear counters once a remote release loads cleanly.

### Changed

- **Renamed repository and distribution packages to TabletopCV (`ryangswe/tabletopcv`, PyPI `tabletopcv`, npm `@tabletopcv/core`):**
  - Updated `pyproject.toml` distribution name to `tabletopcv` while exposing both `tabletopcv` and `cardvision` console scripts (keeping the `cardvision` Python import path backward-compatible for downstream consumers).
  - Updated standalone browser core packaging (`browser/scripts/pack-core.mjs`, `browser/CORE_README.md`, `.github/workflows/publish-npm.yml`) to `@tabletopcv/core` (`homepage: https://tabletop.cv`).
  - Updated GitHub repository guards, OIDC release workflows (`release.yml`, `publish.yml`, `publish-npm.yml`, `dependabot-auto-merge.yml`, `scorecard.yml`, `quickstart.yml`), issue links, notices, and docs URLs to `ryangswe/tabletopcv` and `https://tabletop.cv`.

### Fixed

- **Remote spatial settings SHA-256 pinning & WebGPU fallback routing (`browser/src/`):**
  - Wired optional `spatialSettingsSha256` end-to-end through `SessionOptions`, `WorkerRequest` (`load` / `load-spatial`), `worker-host` (`openSpatial` -> `loadSpatial`), `worker-session` (`plainLoad`, `splitSpatial`, `suspend`), `host/push-compute` (`splitSpatial`), and `spatialFallbackRequest` (preserving `checkRemoteSpatial`'s `{ ok, url, indexSha256 }` return shape for downstream callers, which already hold `field.spatial.sha256` from `parseSpatialPointer`). Hardened `loadSpatial` to fail closed if `settingsSha256` is pinned on a `.bin` URL or if a settings URL responds with raw `CVSPAT` binary bytes.
  - Treated `"webgpu-required"` as a pre-fetch fallback in `chosenBeforeFetch` so non-WebGPU browsers falling back to the bundled release keep their bundled verification stage.
  - Forwarded `{ requiresWebGpu: t.pointer.requiresWebGpu === true }` into `refusalRecorded` in `worker-session` and `host/push-compute` (aligning callers with `RefusalRecordedOptions` ahead of future consecutive-failure tracking).

## [0.20.0] - 2026-12-25

Consolidated universal-TCG vision milestone preparing the pre-1.0 API freeze: native 4-corner quad
detection (`13 + C` columns, Polygon NMS, pure projective homography warp), occlusion-aware
`SpatialStage` auto-masking & `minRawScore` OOB floor, hardened Layer-2/3 `BoardGraph` (hand
occlusion, decklist & zone soft priors, face↔back flip resets, structured `MISSING` /
`OCCLUDED_BY` snapshots), dual-tier `requiresWebGpu` remote selection & Tier-1 → Tier-2 cascade,
native quad YOLOX & `DINOv2-S` spatial trainers/exporters, canonical `FrameEvidenceV1`, optional
`release.json` `calibration` / `handThreshold` metadata, and the 3-tier `@cardvision/core` API
split. Existing 2-class AABB, `full128`, and `spatial.bin` v1 (`CVSPAT\0\x01`) releases and
`PROTOCOL_VERSION` 2 remain fully backward-compatible.

**Changes that may need action:** `@cardvision/core` now splits its exports across three tiers:
stable `.` / `./wasm` (`<= 45` exports), `@cardvision/core/experimental` (`BoardGraph`,
`SpatialStage`, `LazyRangeSpatialIndex`, `computeHandVisibilityMask`, quad geometry), and
`@cardvision/core/internal` (low-level codecs, runners, preprocessing). Consumers importing
`BoardGraph`, `SpatialStage`, quad helpers, or low-level internals from `@cardvision/core` should
update those import paths to `@cardvision/core/experimental` or `@cardvision/core/internal`.

### Added

- **3-tier `@cardvision/core` API freeze, canonical `FrameEvidenceV1`, & optional `release.json` `calibration` metadata (Phase 4):**
  - Split `@cardvision/core` into three explicit entry tiers: lean stable `@cardvision/core` & `@cardvision/core/wasm` (`<= 45` exports including `loadRelease`, `loadSpatial`, `Pipeline`, `analyzeFrame`, `hoverAt`, `toFrameEvidence` / `FrameEvidenceV1`, `EmbeddingRecognizer`, `CardAppearanceScanner`, `TileMadGate`, `CropDiffCache`), `@cardvision/core/experimental` (`BoardGraph`, `SpatialStage`, `LazyRangeSpatialIndex`, `computeHandVisibilityMask`, quad geometry), and `@cardvision/core/internal` (low-level codecs, runners, preprocessing).
  - Added canonical `FrameEvidenceV1` / `toFrameEvidence(analysis, tSec, boardStep?)` bridging per-frame detections, hands, and Layer-2 tracks into one versioned consumer contract.
  - Added optional `calibration` block (`tau`, `delta`, `minRawScore`, `handThreshold`) and optional `detector.decode.handThreshold` in `release.json` (validated identically in Python and browser runtimes, leaving legacy release hashes untouched).
  - Updated `docs/stability.md`, `PROVENANCE.md` (pinning upstream `yolox_s.pth` SHA-256 and `dinov2_vits14` Apache-2.0 lineage), `docs/release-files.md`, and `browser/CORE_README.md`.
- **Runtime hardening across quad geometry, `SpatialStage`, `BoardGraph`, and dual-tier remote selection (`cardvision/` & `browser/src/`):**
  - **Quad geometry & decode:** added `is_convex_quad` / `isConvexQuad` and `quad_cover_frac` / `quadCoverFrac`, bowtie radial repair in `quad_iou` / `quadIou`, convexity + homography denominator guards in `point_in_quad` / `warp_quad_rgb` (and TS mirrors), separate `max_hand_detections` / `maxHandProposals` cap in Polygon NMS, and per-class `hand_threshold` / `handThreshold` filtering.
  - **Spatial verification & hand masking:** tri-state visibility mask (`None`/`null` = no overlap, all-zeros = insufficient-visibility abstain sentinel), masked coarse pooling (`>= 75%` subcell visibility + visible-only average + skip unsupported scales with weight renormalization), proportional visible-cell trimming, `min_raw_score` / `minRawScore` OOB floor gate, `masked_embedding_top_k` / `maskedEmbeddingTopK`, singleton `median` baseline guard, and complete `SpatialConfig.to_json()` round-trip.
  - **`BoardGraph` Layer-2 & Layer-3 hardening:** dummy-padded `solve_gated_assignment` / `solveGatedAssignment`, in-place face↔back flip identity resets & `include_backs` / `includeBacks`, twin wrong-lock challenger escape hatch (`>= 3` obs over `>= 0.4s`), `MISSING` state + structured `occludedByTrackIds` / `occlusionReasons` / `provenance` / `rawConfidence` / `quad` / `cls` / `schemaVersion: 1`, `replacement_clear_sec` slot-replacement grace, `confirmed: false` on pre-birth buried backfill, `dt`-normalized `velFrac`, capped stacked prior boost (`max_total_prior_boost`) + raw visual floor (`min_raw_sim_for_lock`), `reset_match_memory()` + discontinuity memory clear, reusable `160×90` downsampled luma buffers, and polygon cover fraction when quads are present (bit-exact Python↔TS parity).
  - **Dual-tier remote selection & cascade:** unified pointer selection with `rankPointers`, tier-first `requiresWebGpu` ranking when WebGPU is available, automatic Tier-1 WebGPU → Tier-2 WASM remote cascade in `chooseRelease`, multi-tier skip storage, and optional `refusalRecorded` (`{ requiresWebGpu, consecutiveFailures }`) skip-listing of deterministic WebGPU/OOM or repeated post-`preparing` refusals.

- **Dual-tier `requiresWebGpu` remote release pointers (`browser/src/remote/` & `cardvision cdn`):**
  - Added optional boolean `requiresWebGpu` on `ReleasePointer` (`parsePointer`, `parsePointers`, `selectPointerRaw`, `decide`, `chooseRelease`) so products can target a WebGPU release tier alongside a WASM fallback in `releases[]` (fail-safe: `requiresWebGpu: true` pointers are skipped unless `webGpuAvailable: true` is passed, with equal-version ties preferring the WebGPU tier).
  - Added `--requires-webgpu` to `cardvision cdn publish-release` and `requiresWebGpu` validation in `cardvision.cdn.settings`.
- **Vision Debug Inspector `cls_hand` & `BoardGraph` decklist prior wiring (`browser/demo/inspect.*`):**
  - Counted `cls_hand` detections separately from card backs in `FrameInspectionSummary.hands`, wired the Inspector's boost allowlist directly into `BoardGraph.setDecklistPrior(...)`, and surfaced live `Hands`, `BoardGraph` (`V/H/M`), and `OCCLUDED_BY (HAND)` badges.
- **`BoardGraph` `cls_hand` (`cls == 2`) occlusion & Layer-3 decklist / spatial zone soft priors (Python, `@cardvision/core`, & CLI):**
  - Partitioned detector `cls == 2` (`DETECTOR_HAND_CLASS`) boxes (and optional explicit `hand_boxes` / `handBoxes`) as physical occluders rather than card tracks: hands covering a card penalize crop quality, freeze locked track belief (`OCCLUDED_BY(["HAND"])`), and keep stationary hand-covered cards alive up to `max_hand_occluded_sec`.
  - Added Layer-3 soft priors to `BoardGraph` (`decklist_identities` / `decklist_boost` / `decklist_offlist_penalty`, normalized-coordinate `ZonePrior` seat/zone boosts, and hot-swap `set_decklist_prior` / `set_zone_priors` / `setDecklistPrior` / `setZonePriors` methods) plus CLI flags `--board-decklist`, `--board-decklist-boost`, and `--board-zone-priors` with bit-exact Python↔TypeScript parity.
- **4-corner quad detector support, Polygon NMS, and pure projective homography warp (Python, `@cardvision/core`, & Vision Debug Inspector):**
  - Strictly additive `13 + C` quad detector output contract (`cx, cy, w, h, x0..y3, obj, cls_*`, optional `cls_hand` and `nms.polygon: true`) under `arm: "yolox"`, leaving existing 2-class AABB releases and hashes untouched.
  - Pure-NumPy (`cardvision/detect/quad.py`) and pure-TypeScript (`browser/src/detector/quad.ts`) 4-corner canonicalization, Sutherland–Hodgman Polygon NMS (keeping hands separate from card suppression), and 8×8 projective homography crop rectification (`warp_quad_rgb` / `warpQuadRgba`, zero OpenCV dependency).
  - Updated `Detector`, `Pipeline`, `recognizeFrame`, `release.py`/`release.ts`, Python `inspect_frame_record`, and the Vision Debug Inspector (4-corner polygon overlays, exact `pointInQuad` hit-testing, and de-skewed `quad-warp` Crop Trio).
- **Occlusion-aware `SpatialStage` auto-masking, `cardvision infer --spatial`, & static-frame focus re-verification (Python & `@cardvision/core`):**
  - Added bit-exact `compute_hand_visibility_mask` (`cardvision/spatial/mask.py`) and `computeHandVisibilityMask` (`browser/src/spatial/mask.ts`) projecting `cls == 2` (`HAND_CLASS`) occluder boxes/quads through the card's rectified homography and chosen `0..3` rotation into the spatial patch grid, automatically wired into `Pipeline` / `Recognizer` / `recognizeFrame` when `SpatialStage` is active, with top-K trimming preserved inside visible cells on light occlusions.
  - Added `--spatial S.json` to `cardvision infer` so CLI runs can attach `spatial.bin` v1/v2 directly.
  - Fixed static-frame `TileMadGate` and `hoverCached` caching in `browser/src/pipeline.ts` so moving pointer `focus` onto a previously `tiltedSkipped` card immediately evicts and retries it.
- **Native 4-corner quad detector & DINOv2-Small spatial recognizer training and export (`train_detector/quad.py`, `train_recognizer/dinov2.py`, `export/`):**
  - Added `cardvision/train_detector/quad.py` and `cardvision train-detector --quad [--arch yolox-s|yolox-nano]` supporting 3-class (`face`, `back`, `hand`) 4-corner quad YOLOX training (`QuadIgnoreHead`, 4-way cyclic Smooth-L1 corner loss + convexity hinge + enclosing-AABB GIoU, shared clamped fp32 decode, ignore-region objectness & per-target Mosaic `hand_supervised` masking, strict `has_cards=False` ignore enforcement, virtual-camera 3D pitch homography with cheirality guard, glare/HSV/motion-blur photometric augs, tile-clipped overflow-safe Mosaic, periodic checkpoints + optional `val_jsonl` validation, and weighted multi-stream recipes).
  - Added `cardvision/train_recognizer/dinov2.py` and `cardvision train-recognizer --backbone dinov2_vits14` (`dinov2_224` contract with built-in ImageNet normalization, occlusion cutout training, and dual `(embedding, patch_tokens)` output).
  - Extended `cardvision export detector` (`--quad`, `--arch`, `--width`, `--height`, `--int8-weights`) and `cardvision export recognizer` (`--backbone`, `--dim`, `--spatial-output`, `--int8-weights`) with full PyTorch↔ONNX parity verification for quad coordinates, spatial patch tokens, and per-channel `int8w` exports.

## [0.19.0] - 2026-12-24

Vision Admin/Debug Inspector (wide stage, live hover card preview, zoom/pan, `CropDiffCache` live
mode, and Python `--inspect-out` trace export), opt-in Layer-2 persistent tabletop `BoardGraph`
(Python, `@cardvision/core`, CLI `--board-graph` / `--bidirectional`, and Inspector toggle),
canonical artwork deduplication (`build-bank --dedupe-canonical`), the `dinov2_224` preprocessing
contract, WebGPU/WASM-safe per-channel weight-only `int8w` ONNX compression (`convert-release
--weights int8w`), and multi-scale `spatial.bin` v2 (`CVSPAT\0\x02`) with ViT `patch_tokens` and
partial-occlusion visibility masks. Nothing is removed or renamed, `full128` and `spatial.bin` v1
(`CVSPAT\0\x01`) releases and `CardAppearanceScanner` / `scanVideo` continue to work unchanged, and
the two-frame contract's `PROTOCOL_VERSION` stays 2. No action is needed to upgrade.

### Added

- **Vision Debug Inspector wide layout, live hover card preview, zoom/pan & fast live caching (`browser/demo/inspect.*`):**
  - Redesigned the Inspector to a full-width video stage (`76dvh`) with a flat, non-scrolling
    horizontal detail dock below (optional **Dock right** toggle `D`), eliminating nested
    scrollbars and crop/table clipping; locked stage aspect ratio + `containedMediaRect` mapping
    so overlay outlines stay pixel-aligned at every viewport aspect ratio and zoom level.
  - Added a live floating **Hover card** preview (showing reference card art, status, similarity,
    margin, and `BoardGraph` track state right beside hovered outlines without clicking),
    pointer-anchored zoom (`100%–400%`) & 2D drag-pan, keyboard shortcuts
    (`+`/`-`/`0`/`D`/`[`/`]`/`Space`), and a **Labels** density selector (`Compact` default).
  - Added a **Fast live (reuse unchanged crops)** toggle (`CropDiffCache` + static-frame `TileMadGate`
    and adaptive chained playback loop) so live video playback only re-embeds changed cards while manual
    **Analyze frame** / **Re-analyze frozen frame** runs a fresh full pass.
- **Layer-2 persistent tabletop `BoardGraph` (opt-in Python, `@cardvision/core`, CLI, & Inspector):**
  - Strictly additive, opt-in cross-frame tabletop tracker (`cardvision/infer/board_graph.py` and
    `browser/src/board-graph.ts`, exported from `@cardvision/core` with zero DOM/OpenCV/extension
    dependencies) leaving `CardAppearanceScanner` and `scanVideo` untouched.
  - Tracks persistent physical card slots (`TENTATIVE`, `VISIBLE`, `MOVING`, `OCCLUDED_BY`,
    `REMOVED`) using exact Kuhn–Munkres assignment, motion/aspect-flip debounce, a Z-Stack
    Appearance Gate (stacking a new card pushes the buried card to `OCCLUDED_BY` instead of
    overwriting it), a Z-Unstack Cycle Resolver, seek-discontinuity resets, bounded live-broadcast
    memory by default, and opt-in offline bidirectional VOD propagation (`recordHistory: true`).
  - Added `cardvision infer --board-graph` and `--bidirectional` (with fail-fast guards on invalid
    flag combinations) plus a live **Board memory (`BoardGraph`)** toggle in the Admin/Debug
    Inspector (`browser/demo/inspect.html`).
- **`dinov2_224` preprocessing contract (bit-exact Python + TypeScript parity):**
  - Pools crops to `224x224` with `POOL_V2` and scales in float32 to `[0, 1]` (matching exported
    DINOv2 ONNX graphs with in-graph ImageNet mean/std normalization) without changing `full128`.
  - Exposed via `cardvision build-bank --contract dinov2_224`, auto-propagated into `build-release`,
    denormalized accurately in the Admin/Debug Inspector, and pinned by SHA-256 fixtures in
    `browser/test/fixtures/contract.json`.
- **WebGPU/WASM-safe per-channel weight-only `int8w` ONNX compression (`convert-release --weights int8w`):**
  - Stores large `MatMul`/`Gemm`/`Conv` weights as per-output-channel `int8` with `Cast -> Mul`
    back to float32 (and smaller tensors as `fp16`), shrinking DINOv2-Small from 83.4 MB to 21.3 MB
    (18.8 MB gzipped) with ~0.9996 cosine fidelity and zero bank rebuild.
- **Multi-scale `spatial.bin` format v2 (`CVSPAT\0\x02`) and ViT `patch_tokens` support:**
  - Keeps `CVSPAT\0\x01` readable unchanged while adding contiguous per-card multi-scale payloads
    (1 HTTP 206 Range request per candidate in `LazyRangeSpatialIndex`), presets
    (`--preset dinov2` for `4x4@2b + 8x8@1b`, `dinov2-hq`, `dinov2-compact`), custom `--scales`,
    3D `[B, S*S, C]` `patch_tokens` auto-detection in Python & browser `Embedder`, and optional
    per-cell visibility masks for partial-occlusion verification.
- **Canonical artwork deduplication in `cardvision build-bank` (`--dedupe-canonical`, `--dedupe-sim`):**
  - Collapses identical-artwork printings sharing the same catalog identity (matching `artV` or
    prototype cosine `>= --dedupe-sim`, default `0.94`) into one unit-normalized canonical
    prototype while preserving genuinely distinct alternate-art printings as separate rows.
  - Records collapsed variant IDs in top-level `bank["dedupe"]` metadata (preserving `bank.bin`
    binary round-trip, `verify-release`, `identity-groups`, and additive `--base` `check-refresh`
    guarantees byte-for-byte).
- **Vision Admin/Debug Inspector (opt-in local dev workstation & Python trace export):**
  - **Browser Debug Inspector (`browser/demo/inspect.html`, `browser/demo/inspect.ts`,
    `browser/demo/inspector-core.ts`, `browser/demo/inspect.css`):** Built strictly into
    `browser/dist/demo/` (excluded from `@cardvision/core`, extension bundles, and hosted
    GitHub Pages builds). Visualizes raw detector boxes, dropped `excluded_rect` / `too_small`
    boxes, rotated outlines, exact side-by-side raw vs. preprocessed ONNX model-input crop
    reconstruction, Top-5 bank matches with pre-boost cosine & boost delta, spatial/geometric
    stage evidence, track states, and explicit rejection reasons, with live tuning controls for
    allowlists, boost priors, `excludeRects`, and threshold previews.
  - **Opt-in trace hooks (TypeScript & Python):**
    - `TopKCandidate.rawSimilarity` / `TopKCandidate.boostDelta` (and Python
      `Candidate.raw_similarity` / `Candidate.boost_delta`, serialized as `rawSimilarity` /
      `boostDelta`) populated only when `topK` is requested and `allowlistMode: "boost"` boosts a
      candidate.
    - `AnalyzeOptions.includeDroppedBoxes` / `Pipeline.analyze(..., include_dropped_boxes=True)`
      attaching `droppedBoxes` (`excluded_rect` / `too_small`) without altering `boxes` or
      default hot-path payloads.
  - **Python inspector (`cardvision/infer/inspector.py`, `cardvision infer --inspect-out DIR`):**
    Writes schema-aligned per-frame `inspection.jsonl` and exact raw + preprocessed ONNX
    model-input crop PNG thumbnails into an external work folder outside the repository.

## [0.18.1] - 2026-12-24

Standalone `@cardvision/core` npm packaging (`browser/scripts/pack-core.mjs`, `npm run pack:core`,
and isolated tarball consumer smoke tests), tokenless GitHub Actions OIDC npm publishing
(`.github/workflows/publish-npm.yml`), and documentation updates recommending `allowlistMode: "boost"`
for decklists and match priors. Nothing is removed or renamed, no model, release document, or
recognizer decision changes, and the two-frame contract's `PROTOCOL_VERSION` stays 2. No action is
needed to upgrade.

### Added

- **Standalone `@cardvision/core` npm packaging and OIDC publish workflow:**
  - `browser/scripts/pack-core.mjs` (`npm run pack:core`) stages a standalone publishable
    `@cardvision/core` package in `browser/dist/npm-core/` (version synced from `pyproject.toml`,
    exact `onnxruntime-web` pin kept external in `dependencies`, `.` and `./wasm` ESM exports,
    isolated consumer declarations without `@webgpu/types`, license/notice files, and
    `browser/CORE_README.md`) without changing `cardvision-browser` or `npm run vendor`.
  - `browser/test/pack-core.test.ts` packs a real `.tgz`, verifies strict consumer `tsc` with
    `types: []` and `@ts-expect-error` probes, and checks Node ESM imports of both
    `@cardvision/core` and `@cardvision/core/wasm`.
  - `.github/workflows/publish-npm.yml` provides manual-dispatch dry-run packing and tag-gated
    npm Trusted Publishing (OIDC with `--provenance` and post-publish install verification, zero
    static `NPM_TOKEN` secret).

### Changed

- Documented `allowlistMode: "boost"` (`0.06`) as the recommended mode over `"filter"` for
  decklists and match priors in `browser/CORE_README.md` and `cardvision infer --allowlist-mode`
  help text, and documented `@cardvision/core` npm releases in `RELEASING.md`.

## [0.18.0] - 2026-12-24

Candidate-set restriction (`allowlist` and `topK`), debounced card-appearance scanning
(`CardAppearanceScanner` and `scanVideo` / `cardvision infer --scan`), the standalone
`@cardvision/core` browser entry with split `{ mjs, wasm }` `wasmPaths`, Browser Push Host v2
(`startPushHostContent`, `startPushHostCompute`, `push-port`), conditional R2 / S3 `If-Match`
index writes, and a unified zero-dependency JSON Schema validator. Nothing is removed or renamed,
existing extension hosts and single-output models continue to work unchanged, and the two-frame
contract's `PROTOCOL_VERSION` stays 2. Changes that may need action:

- `cardvision cdn` now threads read ETags into conditional `If-Match` writes for
  `vision/releases/index.json`, `art/index.json`, and derived art indices, refusing with a
  non-zero exit when an index changed concurrently on the bucket (HTTP 412 / `PreconditionFailed`).
  Re-run the command to re-read and merge cleanly.

### Added

- **Candidate-set restriction (`allowlist`), opt-in `topK`, and `excludeRects` (browser and Python):**
  - `EmbeddingRecognizer` (TypeScript `browser/src/recognizer.ts`) and `Recognizer` (Python
    `cardvision/recognize/recognizer.py`) support optional candidate-set restriction (`allowlist`
    with `expandIdentityGroups` defaulting to `true`, `allowlistMode`: `"filter"` or `"boost"`,
    `allowlistBoost` defaulting to `0.06`, fail-closed on empty/unmatched filter) and opt-in
    distinct-identity `topK` with score margins (`TopKCandidate` / `best_identities`).
  - `Pipeline.analyze`, `analyzeFrame`, worker requests, and `cardvision infer` add pre-recognition
    normalized `excludeRects` filtering (`--exclude-rect`, repeatable), `--allowlist`,
    `--allowlist-mode`, `--allowlist-boost`, `--no-expand-identities`, and `--top-k`, plus
    zero-detector `hoverCached` scoring overrides in the browser pipeline.
- **Debounced `CardAppearanceScanner` and `scanVideo` (browser and Python):**
  - `browser/src/scanner.ts` (`CardAppearanceScanner`, `scanVideo`, `ScannerOptions`,
    `CardAppearance`, `AppearanceEvent`, `ScanStepResult`) and `cardvision/infer/scanner.py`
    (`CardAppearanceScanner`, `scan_video`, `ScannerOptions`, `CardAppearance`,
    `AppearanceEvent`, `ScanStep`) combine `TileMadGate` (with `excludeRects` tile masking via
    `excludedTileMask`) and `CropDiffCache` with temporal confirmation/disappearance debouncing
    (`confirmFrames`, `confirmWindowSec`, `disappearAfterSec`), suppression/reset controls
    (`suppress`, `clearSuppression`, `resetCard`), `active` / `suggestions` / `appearances`
    snapshots, and bounded per-appearance box history.
  - `cardvision infer --scan` runs `CardAppearanceScanner` over video inputs with
    `--confirm-frames`, `--confirm-window`, and `--disappear-after`.
- **Standalone `@cardvision/core` bundle and split `wasmPaths`:**
  - `browser/src/core-entry.ts` builds to `dist/core.js`, `dist/wasm/core.js`, and `dist/core.d.ts`
    with zero extension-host, capture-polling, remote-release, or OpenCV.js dependencies (checked
    by `realm-check.mjs` and `bundle-purity.test.ts`), exposed via `browser/package.json` `exports`
    (`./core`, `./wasm/core`, `./worker`, `./wasm/worker`) and vendored via
    `npm run vendor -- --core`.
  - `LoadOptions.wasmPaths` widens to accept `string | { mjs?: string; wasm?: string }`, letting
    hosts with per-file size caps serve the ONNX Runtime `.mjs` glue same-origin while loading the
    `.wasm` binary from object storage / R2.
- **Browser Push Host v2 (experimental):**
  - `startPushHostContent` (`browser/src/host/push-content.ts`), `startPushHostCompute`
    (`browser/src/host/push-compute.ts`), and `createPushPortClient` / `acceptPushPortHost`
    (`browser/src/host/push-port.ts`) replace the 250 ms polling capture loop and
    `location.ancestorOrigins` with a nonce-bound private `MessagePort` authenticated via
    extension IPC (Chrome and Firefox compatible), driven by `PushHoverController` and
    `attachVideoFrameCounter` with async `grabFrame`, live `keepCard` hold switching, zero-capture
    hover-cached card switches, and lazy geometric/spatial stages.

### Changed

- **Conditional R2 / S3 index writes (`cardvision cdn`):** `put_index_conditional`
  (`cardvision/cdn/target.py`) threads read ETags through `vision/releases/index.json`,
  `art/index.json`, and derived art indices and fails closed with `Refused` on HTTP 412 /
  `PreconditionFailed` instead of overwriting concurrent updates.
- **Unified JSON Schema validator (`cardvision/core/json_schema.py`):** consolidates the two
  duplicated zero-dependency Draft 2020-12 subset validators in `cardvision/data/schema.py` and
  `cardvision/refresh/verdict.py` into one shared module.

## [0.17.0] - 2026-12-23

A leaner, faster browser runtime and a compact zero-OpenCV verification stage: focus-only pointer
recognition (`focusOnly`), 8×6 Tile-Max MAD static-frame skipping, 16×16 crop-diff caching,
`PushHoverController`, a single `jsep.wasm` ONNX Runtime Web binary (`-13.3 MiB` under
`--runtime all`), FP16 weight conversion (`convert-release --weights fp16`), version-targeted
`releases[]` CDN pointers, shared viewer-language helpers (`viewerLanguage`, `languageName`), and
the experimental `spatial.bin` mid-layer spatial-patch booster (`cardvision build-spatial`, lazy
HTTP 206 Range loading in the browser, worker/session/host wiring, and `cardvision cdn` support).
Nothing is removed or renamed, existing single-output models and OpenCV geometric indices continue
to work unchanged, and the two-frame contract's `PROTOCOL_VERSION` stays 2. Changes that may need
action:

- `--runtime all` now copies only `ort-wasm-simd-threaded.jsep.{mjs,wasm}` for both WebGPU and
  CPU WebAssembly (dropping the separate non-JSEP `ort-wasm-simd-threaded.{mjs,wasm}` pair). An
  extension build or package check that hard-codes both WASM file names should read `ort.files`
  from `cardvision-vendor.json` or list only the `jsep` pair.

### Added

- **Zero-OpenCV `spatial.bin` spatial-patch booster (experimental):**
  - `cardvision build-spatial` exposes the recognizer's mid-layer 8×8 feature map via a zero-weight
    `Identity` output (`spatial`) and writes a compact binary index (`spatial.bin`, magic
    `CVSPAT\0\x01`, 1/2/8-bit quantization; 768 B/card at 2-bit for 8×8×48) plus `spatial.json`.
  - `cardvision evaluate` / `evaluate compare` accept `--spatial` / `--other-spatial`, and
    `cardvision cdn publish-release` accepts `--spatial` / `--spatial-index` (with optional
    `"spatial": true` in `cdn.config.json` and `release.spatial` / `spatial: false` kill switch).
  - Browser runtime (`browser/src/spatial/`): `parseSpatialHeader`, `parseSpatialIndex`,
    `LazyRangeSpatialIndex` (HTTP 206 Range slicing with transparent SHA-256-verified 200 OK
    fallback), `SpatialStage`, `loadSpatial`, `Embedder.embedBatchWithSpatial`, and
    `Pipeline.setSpatial` — zero OpenCV.js, zero second WebGPU device, and zero extra ONNX forward
    passes.
  - Worker, session, remote-release, and shared hover host wiring: `load`/`load-spatial` worker
    requests, `spatial-status` replies, `remote-release.js` `parseSpatialPointer` /
    `checkRemoteSpatial` / `spatialFallbackRequest` / `selectPointerRaw`, and optional
    `ProductConfig.capabilities.spatialStage` (`SPATIAL_OPTIONS`, lazy load on earliest pointer).
- **Focus-only hover, static-frame Tile-MAD, crop-diff cache, and push-hover controller:**
  - `Pipeline.analyze` supports `focusOnly`, `ambientMode` (`"off"` | `"boxes"` | `"recognized-idle"`),
    `tracks`, `tileMadThreshold` (`TileMadGate` 8×6 Tile-Max MAD static skip), `hoverCached()`,
    and `stepAmbientIdle()` (`CropDiffCache` 16×16 luma signatures).
  - `SessionCore`, `createWorkerSession`, `createSession`, and `startHostCompute` support optional
    `focusOnly`, `tracks`, `tileMadThreshold`, and `ProductConfig.capabilities.focusOnly`
    (`FOCUS_ONLY_OPTIONS`).
  - `PushHoverController` and `NoncePortBinder` exported from `cardvision.js`, `compute-session.js`,
    `host-content.js`, and `host-compute.js`.
- **Single-`jsep.wasm` runtime, FP16 weight conversion, and version-targeted `releases[]` pointers:**
  - `--runtime all` ships only `ort-wasm-simd-threaded.jsep.{mjs,wasm}` for both WebGPU and CPU
    WASM (dropping the duplicate 13.3 MiB non-JSEP WASM binary).
  - `cardvision convert-release --weights fp16` converts ONNX float32 initializers to FP16 weights
    with FP32 compute I/O.
  - `parsePointers` (`browser/src/remote/pointer.ts`) and `cardvision cdn` support version-targeted
    `releases[]` arrays alongside singular `release`.
- `viewerLanguage` and `languageName` in the browser package (`browser/src/language.ts`): the
  viewer-language rule of the languages recipe as one tested function (a stored choice wins, else the
  browser's whole language list on the base subtag, else the catalog's language), and a language's
  name in its own language. The recipe ([docs/languages.md](docs/languages.md)) points to them and
  notes that a cards file is kept apart from the details file and that the offered list may be a
  product's interface languages.
- The languages recipe ([docs/languages.md](docs/languages.md)): before a language's pictures ship,
  check that they are that language's edition and not another edition's under translated names;
  and crop pictures served with a transparent margin to the card before comparing artwork.

## [0.16.1] - 2026-12-08

Fixes for failures part way through: a refresh verdict left from an earlier run, a CDN upload or
check that fails or stalls, a crash while a file is written, a download that stalls or ends early,
and a killed worker. Also a shown card's `others` that left out a card of another height, and new
browser tests that replay recorded looks. Nothing is removed or renamed, no model, release document
or recognizer decision changes, and the contract's `PROTOCOL_VERSION` stays 2. Changes that may need
action:

- `cdn publish-release` checks a refresh verdict's new `candidate.releases` field. It refuses a
  verdict that names another release, several releases, or a judged run that recorded no release
  id, which is what `evaluate hover` records when it is given model files instead of `--release`:
  run it with `--release`. A verdict without the field, such as one your own tool writes, is still
  accepted, with a warning. To have it checked, write `"candidate": {"releases": ["<release id>"]}`
  (see Fixed).
- `train-detector` and `train-recognizer` refuse a composites folder with no `manifest.json`, or
  whose `labels.jsonl` was changed after `make-composites` wrote it. Generate the scenes again
  (see Fixed).
- `cardvision infer` on a video that reads short of its reported length prints a note on standard
  error. A script that treats any output there as a failure should look for the exit code instead
  (see Fixed).
- The lock files move to opencv-python-headless 5.1 and ml_dtypes 0.7, among other updates;
  ONNX Runtime and NumPy are unchanged.

### Changed

- The browser tests replay recorded looks through the hover session: what the pipeline answered,
  look by look, on 30 s of a Rift Atlas game and 30 s of a tournament table filmed from above
  (`browser/test/fixtures/recorded-looks/`, numbers only), with their few-pixel box wobble and
  single missed looks. `test/recorded-hover.test.ts` checks the reading hold's mark, memory and
  card switching, one analysis of a paused picture before the stage is ready, and the report
  dead-band against them. `scripts/record-looks.mjs` records such a file from frames of a video.
- The workflow templates `store-release.yml`, `extension-release.yml` and `store-status.yml` give
  every job a deadline (`timeout-minutes`): 30 minutes for the build (as `store-check.yml`'s job,
  which does the same work), 40 for the upload (counted from the approval; the upload itself waits up
  to 15 minutes for addons.mozilla.org and 5 for the Chrome Web Store), 20 for the daily status
  check, 15 for the release job and 10 for attaching to the release. A
  stalled download or upload no longer holds a job for GitHub's six-hour default. A product that
  copied the templates can add the same lines; a test checks that every template job has one.
- The workflows' ffmpeg install step runs with `set -euo pipefail`, so an ffmpeg or ffprobe binary
  that cannot run fails the step instead of passing it and failing in a later one.
- `vendor` says, when OpenCV.js is not in `dist/`, to build it with
  `node scripts/build-opencv.mjs --work FOLDER` and then `npm run build`, which copies it into
  `dist/`, or to vendor with `--no-opencv`. It used to ask only for the toolkit build, which copies
  OpenCV.js only once it has been built.
- `tests/shard_seconds.json` has new per-file seconds, so the test parts are balanced again.

### Fixed

- `cardvision refresh verdict` removes the folder's old `VERDICT-R.json` or `VERDICT-N.json` before it
  judges, so a run that stops early no longer leaves an earlier PASS behind. A verdict now records
  `candidate.releases`, the release id the judged runs name (an added field; `null` stands for a run
  that recorded no id), and the command prints it on its last line. `cdn publish-release` refuses a
  verdict that carries `candidate` but names another release than the one being published, several,
  or a run with no id. A verdict without `candidate` (written by another tool or an earlier
  version) is accepted as before, with a warning that the gate cannot check it is for this release;
  a tool that writes verdicts can add `"candidate": {"releases": ["<release id>"]}`.
- `cdn publish-release --set-pointer` writes the settings file after `config.json` is uploaded, not
  before. A failed upload leaves your copy as it was, and the log says so.
- `cdn publish` with a settings file or an index that fails to upload now ends with the usual
  `FAILED ... Re-run to retry.` message and a failure exit, instead of a traceback. This covers
  the art index, the derived-set indexes and `config.json`.
- The Node check of a release folder on the CDN (`cdn verify-release-live`, and the check
  `cdn publish-release` runs after the upload) gives up after 10 minutes. It then says the check
  changed nothing, to run `cdn verify-release-live --candidate ID` again, and, for a
  `publish-release` run, that the folder is uploaded and `config.json` was not written, so run
  `publish-release` again to finish.
- `cdn verify` and `verify-release-live` treat a response cut off part way (an incomplete read) as an
  unreachable address, with the usual message, instead of a traceback.
- `cardvision pack-features` writes the shards first and the manifest last, each file through a
  temporary name, so a write that stops part way never leaves a manifest that names shards that are
  not there.
- `cardvision infer --prefill-out` writes the pre-fill file under a temporary name and renames it
  when the run finishes, so a run that fails no longer leaves a partial pre-fill that the labeling
  tool would load. An earlier file of that name stays as it was.
- `cardvision infer` on a video that stops reading well short of the frame count and duration the
  file reports: it now prints one note on standard error (where it stopped and what the file
  claimed) and processes the frames it read, with the same exit code as before. A damaged file does
  this, and so does a healthy one that was cut without re-encoding or whose audio is longer than its
  video, so the note is not an error.
- `cardvision train-detector` saves `last.pth` under a temporary name and renames it over the old one
  when the save is complete. A run that fails while saving, or earlier, no longer deletes the
  checkpoint of the run it was replacing with `--overwrite`; after such a failure the old `last.pth`
  stays beside the `run.json` and log of the new run.
- The labeler writes `meta.json` before `frames.jsonl` when it saves, so a failure between the two
  writes can no longer leave a set marked blind beside frames that used a pre-fill.
- `cardvision make-composites --workers N`: when a worker process is killed (for example when the
  system runs out of memory), the command stops with an error that says so instead of waiting
  forever.
- Downloads that read a link (`build-bank` and the contact sheet of `infer` fetching card images,
  `import-catalog --download`, `fetch-textures`) stop reading a body that takes longer than an
  overall deadline, which a per-read timeout did not catch. `build-bank` and `infer` also stop at
  50 MB per image; `import-catalog` keeps its own 5 MB limit. A body that ends before the length the
  server promised is reported as cut short. `fetch-weights` uses the same code.
- `fetch-textures` and the download of the public pretrained weights for `train-detector` report a
  reply that is cut off in the middle like any other failed download, instead of ending in a
  traceback.
- `store-upload.mjs upload`: when the Chrome Web Store is still processing an upload after the last
  status check, the error says so instead of saying the upload "ended in IN_PROGRESS". It is not a
  failure, but nothing was submitted for review: wait a few minutes and run the upload again, which
  is refused while the store is still processing and then finishes.
- The labeler answers a save it could not write (a full disk, a folder that can't be written) with
  an error that gives the reason, instead of closing the connection, which the page reported as
  "the server did not answer". Any other failure while handling a change the page sends gets an
  error answer too; the terminal still shows the traceback.
- `train-detector` and `train-recognizer` refuse a `make-composites` folder whose run did not
  finish, instead of training on the scenes it got to. `make-composites` writes `labels.jsonl` scene
  by scene and `manifest.json` last; both trainers now need the manifest and check the labels'
  SHA-256 against it, as `evaluate` already did. `make-composites --overwrite` removes the old
  `manifest.json` before it starts, so a replacing run that stops early no longer leaves the earlier
  run's manifest beside the new, shorter labels. A folder `make-composites` finished reads as before.
- A shown card's `others` no longer leaves out a card whose box has the shown card's top-left
  corner and width but another height. Boxes were compared on x, y and width only, so such a card
  counted as the shown card itself, and a host could place the tooltip over it. Focus scope's
  overlap groups compared faces the same way and now compare all four sides too.

## [0.16.0] - 2026-12-07

A WebAssembly-only build of the browser runtime, Python 3.14, four more hover browser test
checks with a timings baseline, a store check on every pull request, and a check that keeps
`cardvision cdn` from publishing a settings file that is behind the live one. The browser
runtime's source is unchanged (the new build is made from the same source), no model, release
document or recognizer decision changes, and the contract's `PROTOCOL_VERSION` stays 2. Changes
that may need action:

- `cardvision cdn publish --config` and `publish-release --config` refuse a settings file that is
  behind the live `config.json`. Publish from a fresh copy of the live file; a rollback now passes
  `--allow-settings-change "REASON"` (see Changed).
- `vendor --harness` copies the harness's declarations too. When a product next vendors, it removes
  `@ts-expect-error` from those imports and drops any `--unmanaged` rule that names one of the new
  files (see Changed).
- The lock files move to NumPy 2.3.2, and Python 3.14 installs ONNX Runtime 1.24.1.

### Added

- A WebAssembly-only build of the browser runtime, `dist/wasm/`: `cardvision.js` and `worker.js`
  built on ONNX Runtime Web's `onnxruntime-web/wasm` entry, beside the one ONNX Runtime file they
  load, about half the size of the default's. `npm run vendor -- --runtime wasm` vendors it under
  the usual names, for a page whose host limits the size of one file. Its models run on WebAssembly
  only (the geometric stage still uses WebGPU where the browser has it). The default
  build and its files are unchanged, and the agreement test checks the new build gives the same
  answers. A vendored manifest's `options` now records `runtime` (`all` or `wasm`); one without it
  reads as `all`. The check, the stand-alone one included, now also requires the ONNX Runtime pin
  and the runtime option to match the files the folder's `worker.js` loads.
- Python 3.14 is supported and tested in CI, beside 3.11, 3.12 and 3.13. The lock files move to
  NumPy 2.3.2 for every version, and pick ONNX Runtime by Python version: 3.11 to 3.13 keep
  1.23.2, and 3.14 uses 1.24.1, the first release with 3.14 builds, whose only macOS build is
  Apple silicon on macOS 14 or later. The supported ranges in `pyproject.toml` are unchanged.
- `docs/hover-coverage.md`: each hover-spec clause with its unit tests, browser checks and pending
  parts, generated with the spec's index; the spec check now fails when a clause is left with no
  test.
- Hover browser test options for a product's own diagnostics: `--art-delay-ms` holds each card
  picture's answer from the stand-in, as a far CDN would (recorded in `measuredOn`; such a run is
  never used with or as a `--baseline`); a product module's `tooltipDebugGlobal` gives
  `counts.artAfterShownMs` (per slot, the card shown to its picture on screen); and a compute
  debug record's `prefetched` list gives `counts.prefetched`.
- Four hover browser test checks (`browser/harness/`), from steps the maintainers did by hand
  before each release: `paused-names-each` (each card of a paused picture is named with its
  picture within 1 s), `arrives-under-rest` (a card that comes back, with no seek, under a
  pointer resting on its empty place, within 3 s: the clip's slot C takes a new `back` time, and
  a module without one gets the check as unsupported),
  `still-card-no-blink` and `still-outline-steady` (with keep-card off, over a 16.5 s rest a
  still card's tooltip never blinks out, and its outline and tooltip move only as a new report of
  the card does). A product module may set the limits (`limits.pausedMs`, `limits.arrivalMs`).
- The hover browser test renders its clip with libvpx's real-time setting, about 8 times faster
  for the same quality where the cards are, which more than makes up for the time the new checks
  add.
- The hover browser test writes `timings.json`, its measured times by name, beside `report.json`.
  `--baseline <timings.json>` fails a run whose time is slower than factor × saved + slack
  (`baseline` in the product module; 2 and 250 ms by default), so a product that keeps its last
  release's file sees a slower build in CI. Save the file from a passing CI run of the release; a
  failed run's file is refused.

- `store-upload.mjs check --pull-request release|released` and the template
  `browser/templates/store-check.yml`, the store check on every pull request. In `release` (the
  version is not tagged yet, or the pull request changes its release file, notes or runtime row)
  everything is checked, but a "before upload" address that is not live yet is a warning, since it
  is published after the merge. In `released` (the tag exists) only the version is read from the
  release file; the packages are still built, linted and checked against the committed
  permissions, and a permission change since the tag or a runtime row that no longer matches is a
  warning for the next version. A pull request after a release is no longer red for what describes
  that release. See [docs/store-uploads.md](docs/store-uploads.md#checking-a-pull-request).
  The template's `BEFORE_ON_PULL_REQUEST: fail`, with the job as a required status check, keeps a
  version pull request from merging until its "before upload" addresses are live, for a product
  whose merge makes the release tag.

### Changed

- `cardvision cdn publish --config` and `publish-release --config` compare the settings file with
  the live `config.json` before anything is written, a dry run included, and refuse a file that is
  behind it. `publish` refuses one whose `release` block differs from the live one. Both refuse one
  that drops a live data file's entry or changes it to a file the run does not publish (a field
  shaped like a data-file entry counts even when this `cdn.config.json` does not declare its
  kind), that turns off a live `namesOnly: true`, or that turns a live `geometric: false` back on.
  Card updates change the live file on their own, so a product's own copy of it can be behind, and
  publishing it would move installs back to an older release or drop a language. When other files
  go out first, the live file is read again just before `config.json`, which is not written (exit
  1) if another run changed it meanwhile (not with the override below).
  **Migration:** publish from a fresh copy of the live file. A rollback, or another deliberate
  switch, now passes `--allow-settings-change "REASON"` (one line, logged with what it lets
  through); see "Rolling back" in `docs/cdn.md` and the rollback in `playbooks/refresh-set.md`.
- `RELEASING.md` states two standing rules: a red downstream canary is fixed in the toolkit, never
  by asking a product to change (a breaking change needs the maintainer's explicit approval), and
  the browser page API (`loadRelease`, `createSession`, `analyzeFrame`, `hoverAt` and their face
  results) changes only by addition.
- The downstream canary can follow a product's branch: a `CANARY_TARGETS` entry names `branch`
  instead of a fixed `sha`, and each run tests that branch's current commit.
- `vendor --harness` also copies the harness's `.d.mts` declarations. When a product next vendors,
  it removes `@ts-expect-error` from imports of the modules that now have declarations, and drops
  any `--unmanaged` rule that names one of these files. `hover-browser.mjs`, `rollback-check.mjs`
  and `serve.mjs` have no declarations.

### Fixed

- The rollback check draws a card that leaves and comes back (`places.C.back`) as the hover
  browser test does, and renders its clip as fast: both now render it with `harness/clip.mjs`.
- The quickstart's Linux check runs on Ubuntu 24.04, the Ubuntu the quickstart names, not on
  GitHub's newest image.
- `store-release.yml` and `store-check.yml` pass `--runtimes` only when `store/record-facts.json`
  exists too. A product with a `cdn/RUNTIMES.json` but no facts file was refused for naming no
  model release, which on a version pull request made the store check red.

## [0.15.0] - 2026-11-17

The shared hover host, the hover test harness, release on merge with release records and a
daily store status check, and the map of the hover path, as release candidate 0.15.0rc1 built them
(listed below), unchanged. Coming from 0.14.x, read that candidate's "Changes that may need
action". New in this release: **derived art sets**, below, which change nothing for a product that
does not list one. No model, release document or recognizer decision changes, and the contract's
`PROTOCOL_VERSION` stays 2.

### Added

- `cardvision cdn publish` can make smaller copies of a product's card pictures. A product lists
  sets in `art.derived` of its `cdn.config.json` (name, width, WebP, quality); `publish` makes each
  one from the same `--images`, uploads it as `art/<name>/<cardId>.webp` with an index of its own,
  and redoes only the cards whose source or set changed. A settings file may point `primary` at a
  set only when the set lists every catalog card, so a product can show the smaller picture and
  keep the full one as the fallback; `publish-release --config` takes `--catalog` for the same check,
  and `verify` fails when the live settings point at a missing, stale or incomplete set. `plan` and
  `publish --dry-run` cover the sets, and `art/index.json` is unchanged. See [docs/cdn.md](docs/cdn.md#derived-art-sets).

## [0.15.0rc1] - 2026-11-16

A release candidate, because products will build on what it adds before it is final. It brings
the shared hover host, an experimental layer that does the work around the runtime for a product's
extension, with a toy fixture extension and a browser test job for it; the hover test harness
in the toolkit; a release-on-merge workflow, release records and a daily status check for a
product's store releases; and a map of the hover path. The five runtime files change only by the
slow-start fix below. Changes that may need action:

- A rest that already had its slow-start picture no longer gets a second one after the compute
  frame's worker restarts. A product's privacy page that counts the pictures needs no change.
- `npm run vendor -- --node-tools` now also copies `node/realm-check.mjs` and
  `node/release-decide.mjs`, so a product's vendored folder lists two more files.
- `store-upload.mjs check` refuses more than before: notes to reviewers over 3000 characters, and
  a workflow in which a job that names an environment has no permissions of its own or could get
  write permission. A product that copied `store-release.yml` earlier updates its `check` step to
  scan `extension-release.yml` too.

### Added

- A shared hover host, in `browser/src/host/`: the code a product's extension needs around the
  runtime to show hovers on YouTube and Twitch, so a product supplies a config and a view adapter
  instead. It is experimental and not part of the public API
  ([docs/stability.md](docs/stability.md#experimental)); its types are frozen, and no product
  calls it yet. Its parts:
  - Build and packaging: three self-contained files, `dist/host-content.js`, `dist/host-compute.js`
    and `dist/host-settings.js`, with declaration shims, built beside the runtime without changing
    any of its five files. `npm run vendor -- --host` vendors them; the option is recorded in the
    manifest's options and checked. `productConfigError` checks a raw product config (types,
    required and unknown keys, the tag by the messages' own rule, extension paths for the two
    frames, colors, booleans) and names the field that is wrong.
  - The lifecycle, `browser/src/host/lifecycle.ts`: a pure reducer that decides when the two frames
    are made and removed, from the switch, a trusted `playing`, a trusted pointer over the picture,
    the tab coming to the front, the capture control's idle removal and make, and keep-card flips.
    It holds the rules of S-A1, S-A2, S-A6 to S-A8, S-A10, S-B11, S-G5, S-H1 and S-H3 of
    [docs/hover-spec.md](docs/hover-spec.md): a switch-on, the start-up read included, is a fresh
    start; a hidden tab owes its load until it comes to the front with the main video playing; a
    flip during the start-up read wins.
  - The content realm: `startHostContent` in `browser/src/host/content.ts`, with the view frame
    handle in `browser/src/host/view.ts`. It follows the main video, wires the capture control,
    makes and removes the two frames as the lifecycle reducer says, and shows the card through the
    product's view adapter, which gets only a handle that places the view frame and posts to it,
    the layout, the shown card and the data of messages already checked. Every trusted `playing`
    picks the main video again; a pointer off an active page stops following it, and the next
    pointer back on one picks at once. Any write of the switch is applied when it differs from the
    state in effect, and a change during the start-up read wins (S-H1). A frame the page removed is
    made again, alone (S-A10); after full screen or a view frame the page removed, the card on
    show is shown in the new frame at once.
  - The compute realm: `startHostCompute` in `browser/src/host/compute.ts` starts the compute frame
    with the standard options of [docs/hover-spec.md](docs/hover-spec.md) (`STANDARD_PRESET`, and
    `GEOMETRIC_OPTIONS` for a product whose releases can carry a geometric stage). It checks the
    embedding page's origin before it asks for the load request, takes the hold from the keep-card
    switch (the reading hold when the value cannot be read), refuses a load request with geometric
    fields when the product has no such stage and a shorter idle unload outside a development
    build, and owns the driver tick and the stop on page hide.
  - Settings and switches: `createSettingsCore` reads the settings in effect and refreshes them at
    most once an hour, keeping the last good copy; `createSwitches` reads the on switch and the
    keep-card switch, calls back for real flips only, and lets a flip that arrives during the
    start-up read win over the read's answer (S-H1). The stored key names and value shapes are
    pinned by a test.
  - Site policy: `pagePolicy` says whether hovers run on a page and whether its video loads at play
    or at the earliest pointer, and `allowedParentOrigin` says which parents may frame the compute
    page. One route table covers YouTube and Twitch as [S-G1 to S-G3](docs/hover-spec.md) set
    them, with the seven Twitch side pages and one shared reserved list. Its test reads the address
    tables and examples out of the spec, so a spec edit that breaks a row fails the test.
  - Outline and video pick: the outline element and its placement (S-F1, S-F3, S-F4), and the
    main-video pick (S-G4). A turned outline is always drawn turned, with no upright-box fallback,
    because the toolkit cuts a card's box to the picture before it works out the turn; a property
    test with a seeded generator shows it stays inside the picture for boxes at each edge and
    corner. A held card has no outline. The main video is picked again on trusted `playing` events
    and, at most once a second, on moves.
  - Delivery checks: realm marks and a clean-consumer type check. `browser/scripts/realm-marks.mjs`
    lists string literals that say a module's code is in a built file; `test/realm-marks.test.ts`
    proves each occurs once in every output that holds its module and nowhere else.
    `node/realm-check.mjs` (built from `browser/node/realm-check.ts`, vendored with
    `--node-tools`) counts the marks in a product's built files and fails, naming the mark and the
    file, when one occurs twice in a single file (a content script that bundles the capture entry
    beside the host's content file, for example); a test builds that toy bundle.
    `test/host-types-consumer.test.ts` vendors the host into an empty folder, type-checks an
    adapter and a compute entry that import only the declaration shims under `strict`, and uses
    `@ts-expect-error` probes to show the types did not collapse to `any`. The declarations reach
    `types/ort.d.ts`, so without `skipLibCheck` a product that does not install `onnxruntime-web`
    sees one missing-module error there; the test pins that.
  - A toy fixture extension, `browser/fixture-extension/` (built by
    `browser/scripts/build-fixture.mjs` against the built host files): an unpacked Manifest V3
    extension with the strict extension-page policy, a small view adapter and a view frame that
    measures itself; recognition is simulated by the toy release's stand-in models and its art is
    the toy game's colored shapes. The "Host browser test" job in
    `.github/workflows/browser.yml` runs the hover browser test on it in a pinned Chrome for
    Testing, then `browser/harness/rollback-check.mjs` (one build, then another on the same
    profile: frames at play, the card's picture, the viewer's switches kept; the two builds must
    differ in manifest version, and each session first checks which one is running).
  - Documentation: a guide for product authors in
    [docs/extension-session.md](docs/extension-session.md#the-shared-hover-host) (the three files,
    the view adapter, what the host owns, the realm check, the fixture and the harness), the
    host's files in [docs/hover-map.md](docs/hover-map.md#1d-the-shared-hover-host), and the
    host's tests as the `Test:` lines of the clauses S-A2, S-A7, S-A8, S-A10, S-F1, S-F3, S-G1 to
    S-G5 and S-H1 to S-H3. S-A10 says that only the missing frame is made again, and that a card on
    show also makes the tooltip frame again when it is shown or placed again (a new card, a
    scroll, a resize, a full-screen change or the product's `relayout()`), also on an event the
    page dispatches; S-H1 that a write applies only when the state it reads as differs from the
    state in effect: removing a value that reads as on changes nothing, and removing a stored
    `false` turns the switch on. Both state what the host does.
- The browser test harness for hover behavior, `browser/harness/` (vendored with `npm run vendor
  -- --harness`, an option recorded in the manifest and checked): the shared test, its check list
  with the hover-spec clause of each check, the NetLog network scope and a local video page. What
  is specific to one product is a module given with `--product <file>`;
  `browser/harness/example/product.mjs` shows its fields, including an `unsupported` list (a check
  its stand-in cannot support, listed with its reason in the run's output and in `report.json`)
  and `expectedFail`, which `when` narrows (to the S-A10 part of `frames-at-play`, say). The test
  fails on any content-security-policy violation in any page, frame or worker
  (`harness/console-watch.mjs`), counts refused `postMessage` calls and reports the time from the
  compute page's load to the first message from the page. `frames-at-play` (S-A1) removes both
  frames as a page script would, makes up `playing` events on the playing video and expects no
  frames, then plays for real and expects them back (S-A10). `on-while-playing-loads` (S-A7) has a
  second tab playing behind the first when hovers are switched on, and expects no frames there
  until it comes to the front, then both. A product's run may fail either check where its build
  does not yet follow these clauses. `test/hover-harness.test.ts` pins the check list and its
  clauses.
- An advisory downstream check, `.github/workflows/canary.yml` ("Downstream canary"), with its helper
  `browser/scripts/canary.mjs`. For each product listed in the repository variable
  `CANARY_TARGETS` (repository, pinned commit, vendor folder, the product's own check commands) it
  builds the runtime of the pull request's merge commit (or of `main` on a push), vendors it into
  the product with the options the product's manifest records, and runs the product's checks. It is
  not a required check, reads no secret, and is a neutral skip when the variable is empty. A
  passing run saves a marker in the Actions cache, so a re-run of the same files and products is
  skipped and cites the earlier run.
- `browser/templates/extension-release.yml` releases an extension when its version is merged: on a
  push to the main branch, when the version in `package.json` has no tag, `store/releases/<version>.json`
  exists and the changelog has a dated section for it (`## [1.2.0] - 2026-11-13`), the workflow
  creates the tag and the GitHub release (the section is the notes) and starts `store-release.yml`
  on the tag with `upload` set, which still waits for the `store` environment's approval. A
  pre-release version with a release file is refused, since store versions are numeric, and so is
  a version lower than the newest final tag. A re-run does only what is missing, and the tags are
  read with the workflow's token, so a private repository works. The decision is the new Node tool
  `node/release-decide.mjs`, vendored with `--node-tools`. `store-release.yml`'s `check` step also
  scans `.github/workflows/extension-release.yml` when the file exists; a product that copied the
  template earlier updates that step (see
  [docs/store-uploads.md](docs/store-uploads.md#release-on-merge)).
- `store-upload.mjs check` writes a release record, `--record-out FILE.json`, as JSON and Markdown
  (`FILE.md`): versions, package hashes, a digest of each package's unpacked files, the vendored
  toolkit's commit (`--vendor-manifest`), the permission surface, the Firefox lint counts, the
  commit's check runs (`--ci-results`), the bundled model release and a product's own facts
  (`--facts`). `--runtimes` checks the model release against the version's row of the product's
  runtime table. It refuses a record whose text names a credential, a denied word or a path on a
  machine. `--load-unpacked-zip` adds a package for people who load the extension unpacked. A new
  `assets` command collects the packages, the record and `SHA256SUMS` for a GitHub release, never
  the Firefox source archive. `browser/templates/store-release.yml` has a `release-assets` job
  that runs on a tag push, or on a dispatch that ticks `attach` (the merge workflow's dispatch
  does), with `contents: write`, no store access and a per-tag concurrency group. It lists the
  release's assets and refuses to replace them when it cannot, or when a `SHA256SUMS` already there
  differs; `SHA256SUMS` goes up first. The template's actions are now pinned to full commits.
  `check` also refuses a workflow in which a job that names an environment has no permissions of
  its own, or write permission could reach it, or whose jobs it cannot read. See
  [docs/store-uploads.md](docs/store-uploads.md).
- `store-upload.mjs status` is a daily check that needs no credential: it compares the newest
  release file's version with the version the Chrome Web Store's update service and the
  addons.mozilla.org add-on API show the public, and with the release file's new optional
  `expect` entries (addresses that must hold a repository file's bytes, such as a live settings
  file). A version still in review passes with a note, as does an add-on waiting for its initial
  review once the previous run's versions are read. It fails on a store that shows a newer version,
  a version that went back since the previous run, a version that was public and now is not (a
  takedown), an address that differs, or a store that cannot be read. A 401 or 403 from the add-on
  API counts as no public version, a 429 or a server error is retried after 30 seconds and then 2
  minutes, and each read times out after 20 seconds. `browser/templates/store-status.yml` runs it
  daily with `contents: read` and no environment. See
  [docs/store-uploads.md](docs/store-uploads.md#the-daily-status-check).
- [docs/hover-map.md](docs/hover-map.md) maps the browser runtime's hover path in three layers:
  the frames and their messages, the decision points (may a picture be taken, is a look asked for,
  what is shown) and two flows as sequence diagrams. Each element names its code and the clauses of
  [docs/hover-spec.md](docs/hover-spec.md) it carries out. `tests/test_hover_map.py` checks that
  every named file and symbol exists, every clause exists and every covered file is anchored. It
  checks names, not behavior. The overview of the frames is laid out top to bottom, the card-shown
  diagram is split into the fresh card, the shown hold and the reading hold, and "How to read it"
  says how the diagrams are drawn, so they read well on GitHub.

### Changed

- `tests/release_prepare.py` also sets `CITATION.cff`: its `version` and its `date-released`, to
  the date of the version commit. It refuses a `CITATION.cff` with no `date-released` line.

### Fixed

- A resting mouse now gets at most one slow-start picture per rest. When the compute frame's
  worker restarted under a pointer that had not moved, the frame became ready a second time and the
  content script granted a second picture after the 10 seconds. A rest now gets one picture after
  the 10 seconds because of a grant, for a frame connected before the rest, one that was ready
  inside the 10 seconds and a late one. It is counted when the picture is delivered: a grant that
  lapses unspent or is dropped by a seek, or a capture that takes no picture, does not use it up.
  A trusted move begins a new rest. The rest of the one-picture rule is unchanged.
- The store-upload tool now refuses notes to reviewers longer than addons.mozilla.org accepts
  (3000 characters, counted as code points, without the license comment). Before, the limit was
  met only after the Chrome package was submitted and the Firefox version existed, and the
  notes then could not be set, nor could a re-run set them. `check` and the upload's prechecks
  name the file, its length and the limit, before anything is uploaded. An upload to Chrome alone
  does not read the Firefox notes.

## [0.14.1] - 2026-11-14

A patch release with one fix to the browser runtime's slow start: a resting mouse's card is
named when the compute frame connects late. If no frame was connected when the mouse came to
rest, the first frame to connect during that rest gets its one picture, however late; a frame the
page makes again during the same rest still gets none. Changes that may need action:

- Vendor the page and frame code together. The page now tells a new frame how long the pointer
  has rested (the optional `restedMs` field of `pointer`); an older frame ignores the field and
  treats the message as a move.
- A frame that becomes ready inside the 10-second window now opens its one-picture grant too, so
  a failed capture's prompt retry can land a little after the window ends. It is still one
  picture.

`PROTOCOL_VERSION` stays 2. The hover spec's open clauses are settled in this release's docs
(S-A8, S-F3, S-G3; they change in a product release). No model, release document or recognizer
decision changes.

### Fixed

- A card under a resting mouse is now named when the compute frame connects late. A page whose
  model loads slowly, such as a new tab, could miss the one picture a resting pointer is owed:
  the pointer had rested longer than the 10-second window when the frame connected, so the frame
  never learned of it. The first frame to connect now is told that the pointer rests, and takes its
  one picture when ready, up to 60 seconds after the last move. A frame made again during the same
  rest gets none. A frame that became ready in the last moments of the 10 seconds now also gets
  its picture when the capture request arrives just after them. The page-to-frame `pointer`
  message has an optional `restedMs` field; messages without it work as before.

## [0.14.0] - 2026-11-14

The browser runtime paces looks to keep an answer within its lifetime, holds looks back while a
retry waits (except a move or tap onto a different card), and takes one picture when a slow model
finishes loading under a resting mouse. Its code is release candidate 0.14.0rc2's, unchanged; a
product shipped that candidate to both browser stores with no regression. The changes that may
need action are under 0.14.0rc1 and 0.14.0rc2. Since rc2, only release and store tooling changed,
listed below. `PROTOCOL_VERSION` stays 2, and no model, release document or recognizer decision
changes.

### Added

- The store release workflow template has a `precheck_only` option: with `upload`, the upload
  job signs in to both stores and reads their state, then uploads nothing. Docs:
  [docs/store-uploads.md](docs/store-uploads.md).
- `tests/release_prepare.py --version X` prepares the version commit of a release: it moves the
  Unreleased entries under the new version and date, rewrites the compare links and sets the five
  places that name the version, and refuses a version that is not greater, an empty Unreleased
  section (except for a final whose candidates are in the changelog) and a dirty tree. `--check`
  prints the planned changes and writes nothing. The Publish workflow now also installs the
  version it just uploaded from the index in a fresh environment.
- The tests that check how this repository is maintained (license lines, the changelog, the
  version's places, its own workflows) are marked `maintainer`. A fork can run the rest with
  `python -m pytest -m "not maintainer"`. The README has a Forking section, and the Publish
  workflow's install check reads the project's name from `pyproject.toml`.

### Changed

- The store release workflow template lints the Firefox package with web-ext 10.8.0 (was
  8.10.0). A product that copied the template keeps its own version until it updates its
  `store/lint-baseline.json` with it.

### Fixed

- `CITATION.cff` names the current version and its release date (it still said 0.3.0).

## [0.14.0rc2] - 2026-11-13

A second release candidate. It changes one rule from 0.14.0rc1: a pointer move or tap onto a
different card no longer waits for a retry's back-off. Every other look still waits. Change that
may need action:

- A host that relied on 0.14.0rc1's "no look of any kind while a retry waits" should expect a look
  from a move or tap onto a different card during the back-off, at most one at a time, with the
  250 ms gap and, on a playing picture, the re-look spacing.

### Changed

- A pointer move or tap onto a different card now starts a look even while a retry waits out its
  back-off (250, 500, 1000, then every 2000 ms), whether or not the picture is stale. On a playing
  picture it still keeps the re-look spacing from the last look's start (500 ms on WebGPU, 1000 ms
  on WebAssembly), never later than the same move gets with no retry waiting; a move held back by
  it, the 250 ms gap or a look in flight is asked again at each tick until it starts.
  In 0.14.0rc1 it waited for the retry; in 0.13.0 any move over a stale picture could start a
  look past it. Now a move within one card waits for the retry, as do the cadence on a playing
  video, repeats of a picture, reading looks, a cut, a load that ends and a re-look with the
  pointer at rest. The card is the face box under the pointer in the newest analyzed answer; with
  no answer yet (or one older than the hover max age), the pointer must be more than 4 % of the
  picture from where the last look started (`NEW_CARD_DISTANCE`). The 250 ms gap between pointer-started looks, the re-look spacing
  on a playing picture and one look in flight still hold. A move does not reset the back-off, and
  a look it starts that comes back unanswered moves the back-off to its next step.
  `PROTOCOL_VERSION` and the session options do not change.

## [0.14.0rc1] - 2026-11-13

A release candidate, because products rely on the timing it changes. The browser runtime paces
looks to keep an answer within its lifetime instead of by the measured share alone, holds every
look back while a retry waits, gives a reading card a deadline under `SHOWN_HOLD`, and takes one
picture when a slow model finishes loading under a resting mouse. Also in this release: vendor
tooling that copies the runtime from one commit with a checked manifest, the hover spec with its
generated index, and a slow-clock model of the scheduling. Changes that may need action:

- The compute frame now posts its `ready` status before the capture request a load asks for. A
  host that expected the request first should not rely on the order.
- On a slower computer, looks a viewer waits on are no longer paced, so a pointer sweeping across
  cards keeps the worker busier than before; keep-fresh looks stay paced.
- With pacing off, the focus re-look of a playing picture is spaced by the fast cadence (500 ms on
  WebGPU, 1000 ms on WebAssembly) instead of 250 ms.
- A product's privacy page that states the capture windows should add the one-picture slow start.

`PROTOCOL_VERSION` stays 2; the new `rate` field is optional. No model, release document or
recognizer decision changes.

### Added

- `npm run vendor -- --into FOLDER` and `npm run vendor-check -- FOLDER` (in `browser/`): copy the built runtime, its TypeScript declarations, ONNX Runtime and OpenCV.js files, license texts and the hover spec from one commit into a product's folder, with one manifest of the commit, the ONNX Runtime pin and each file's SHA-256; and check the folder against it and, when this checkout is at that commit, against its build. The folder also gets a stand-alone `cardvision-vendor-check.mjs` (Node built-ins only) that repeats the checks except the build comparison. A run refuses to delete files it did not put in the folder and restores the previous folder if it fails. `npm run build` now writes `dist/types/`, the entry `.d.ts` files and `dist/build-info.json`. Nothing under `browser/src` changes.
- `npm run slow-clock` (in `browser/`): a deterministic model of the look scheduling on a virtual
  clock, with a stand-in worker whose analysis time, picture delay and playback rate are
  parameters. Test tooling only; nothing under `browser/src` changes.
- Docs: `docs/hover-spec.md`, a draft spec of how card hovers behave, as numbered clauses with
  their tests, and `docs/hover-spec.json`, its generated index (`python tests/support_hover_spec.py`;
  a test fails when the two differ). Clauses a product host changes in its next release are
  marked so.
- Browser runtime: a slow start. When the compute frame's model finishes loading while a mouse
  still rests over the picture past its grace period, within `MAX_REST_MS` of the last trusted
  move, the frame asks for one look and the content script gives one picture for it (a failed
  capture's prompt retry is part of that picture). A card it finds keeps showing under the usual
  rules; if it finds none, nothing more is taken until the pointer moves. A tap gets no such
  picture, and an unspent grant lapses after `SLOW_START_GRANT_MS` or at a seek. The compute frame
  now posts its `ready` status before the capture a load asks for. `slowStartAllowed`,
  `SLOW_START_GRANT_MS` and `SLOW_START_RETRY_MS` are exported from `page-capture.js`.
- Browser runtime: the playback rate. The `pointer` and `presented` messages take an optional
  `rate`, the video's `playbackRate`, which `createCaptureControl` sends; the compute frame keeps it
  when it is a finite number, clamped to `MIN_PLAYBACK_RATE` to `MAX_PLAYBACK_RATE`.
  `PROTOCOL_VERSION` stays 2: a side that does not send it still works. `SessionCoreDeps.playbackRate`
  and `WorkerSessionEnv.playbackRate` (optional) let a host that reads its video's rate give it;
  `createSession` does.

### Changed

- Browser runtime: budgeted pacing. The look a pointer move asks for over a stale picture now
  starts when the newest look's picture is older than max(400, B × rate) ms, where
  B = max(F, min(P, L - R - M)): F the fast cadence, P the paced wait, L the answer's lifetime
  (`hover.maxAgeMs` over the playback rate), R the median recent round trip and M one driver tick.
  So the answer stays on screen for its lifetime, where the paced wait alone could leave the card
  unnamed until the next cadence look. Looks a viewer waits on are no longer paced: the look when
  a load ends asks at once (or as soon as a waiting retry is due), and the focus re-look of a
  playing picture is spaced by the fast cadence from start to start instead of by the
  measured-pacing spacing. With pacing off that spacing moves from 250 ms to the fast cadence
  (500 ms on WebGPU, 1000 ms on WebAssembly). Keep-fresh looks (the
  empty-spot rest, reading looks, `"always-on"` looks and retries that are not prompt) stay paced.
  Under `SHOWN_HOLD`, the reading wait of a resting pointer is at most L + `maxMs` - R - M once a
  round trip is known, so a card that stays where it is keeps showing between two looks. B is wall
  time and is compared with video age as B times the playback rate. Without a rate from the host or
  the messages, the session measures it from the video times it is sent, over continuous play
  only (a pause, a stall or a seek starts the measure over).
- Browser runtime: the back-off holds on every path. While the retry of an unanswered look waits
  out its back-off, no look of any kind starts: the cadence on a playing video, a pointer move over
  a stale picture, a cut and the end of a load used to be able to start one sooner.
- Docs: the rule that a product's own load triggers must not make the compute frame while
  `control.frameRemoved` is true now says that the viewer turning the product's hovers back on is
  not one of those triggers. It is the viewer's own choice, so the product may make the frame at
  once, on a playing video, as a hover would. No code changes.

### Fixed

- `loadWhen` ignores a `playing` event a page script dispatches (not trusted); it makes the frame
  at the browser's own `playing` event.

## [0.13.0] - 2026-11-12

The browser runtime waits less before a tooltip. The compute frame looks when
the pointer comes back to a picture instead of at the next cadence, and in focus scope a pointer on
a card the newest look left unverified on a playing video is looked at at once. The geometric
stage can load when the viewer first points at the picture instead of with the release. A new
reading hold keeps a shown card while the pointer stays on it, and `npm run hover-speed` times the
first tooltip on the two-frame path. Two changes may need action:

- `WorkerRequest` has a new `load-stage` variant and `WorkerSession` a new `pointed()` method.
  Code that switches over `WorkerRequest` exhaustively, or fakes a `WorkerSession`, needs to
  handle them. A host that runs `createWorkerSession` directly with `geometricLoad: "pointer"`
  calls `session.pointed()` on each pointer over the picture.
- `startComputeFrame` now asks for no picture while the pointer is off it (`entryLook`, on by
  default). Pass `entryLook: false` to keep the previous behavior. With `idleUnloadMs`, the idle
  unload can come up to about the 10 s grace period sooner after the pointer leaves.

No message between the two frames is added, and `PROTOCOL_VERSION` stays 2. No model or release
document changes.

### Added

- Browser: `npm run hover-speed`, a report-only harness that times the first tooltip on the
  two-frame path. It serves a page from 127.0.0.1 that plays a clip, with a stand-in content
  script and, on a second local origin, the compute frame with the real worker on a release, and
  moves the pointer through the browser's input. Its scenarios are a cold first hover (H1), a
  first hover after the frame was made at play (H2), a slow paused point (H2P), a return to a
  playing video after a gap (H5) and, when named with `--scenarios H6`, a later new card while
  playing (H6). Every hover is a row with an outcome (`match`, `wrong`, `miss` or `timeout`), and
  none leaves the denominator. It fails (exit code 1) only on its hard gates: a picture request
  before a trusted pointer was over the picture, a picture delivered for a request made while
  capture was not allowed, two requests outstanding, a request off loopback, or an incomplete
  report; `--expect-entry-look` adds the look-on-entry gates. Elapsed times are reported, never
  judged. See [browser/README.md](browser/README.md#measuring-hover-speed).
- Browser: `scripts/idle-unload-memory.mjs` can load the geometric stage (`--geometric PATH`,
  with `--gpu 1` for WebGPU) and pass `--geometric-load start|pointer`; each ready reading then
  waits for the stage to settle. The report adds `readyReadsChecked`, `stage` and `stageLog`.
- Browser: `startComputeFrame({ geometricLoad: "pointer" })` (type `GeometricLoad`; also an option
  of `createWorkerSession`) loads the geometric stage when the viewer points at the picture
  instead of with the release. The worker loads the release without the stage, and the first
  `pointer` message has it load the stage, by a new worker request, `load-stage`, once the release
  is ready (a `pointer` that arrived while it loaded counts); after an idle unload the stage waits
  for a new `pointer` again, and one that resumes the frame counts. A frame made when a video
  plays then neither downloads nor holds the stage's index until the viewer points at it, and the
  looks until the stage is ready run without it. A look in flight when the stage is asked for is
  answered without it. No message is added between the two frames and `PROTOCOL_VERSION` stays 2.
  The default, `"start"`, sends the worker the same messages as before. A host that runs
  `createWorkerSession` directly with `"pointer"` calls `session.pointed()` on each pointer over
  the picture; otherwise the stage never loads. Two public types grow, which matters for code that
  switches over them exhaustively or fakes them: `WorkerRequest` has a `load-stage` variant, and
  `WorkerSession` has `pointed()`.
- Docs: [When to make the frame](docs/extension-session.md#when-to-make-the-frame) recommends
  making the compute frame when the video plays, so the load comes before the first hover. It
  covers the idle clock, the cold hover after an unload, `control.frameRemoved`, the `playing`
  event `loadWhen` waits for, and that a frame made at play holds no capture authority. Tests
  cover that: no `capture` request in pointer mode before a pointer, and a `capture` request with
  no pointer authority refused with `NOT_POINTING`.
- Browser: a reading hold, `hold: READING_HOLD` (`ShownHold.untilPointerLeaves`). A shown card
  stays while the pointer stays on the area where it was seen, with no time limit, so a viewer
  can finish reading it after a player has moved the card. A card laid on its spot later, or one
  that slides under a pointer at rest, does not replace it, and a cut does not end it; an
  overlapping card that was already there, which the pointer moves onto, does. The pointer leaving
  the area or the picture, a seek or a new source ends it. While it lasts, `shown` carries `held:
  true` once two analyses in a row show the card gone (`misses`; one look that misses a card
  still there does not blink its outline; on a still picture one look is enough), or once no
  recent analysis is left and none is coming, until an analysis sees it again, so a host can
  hide its outline and keep the tooltip. While the pointer rests past its grace period on a card
  it shows, nothing is analyzed. It remembers the overlapping cards of the last 3 looks that saw
  the kept card, at most 16. Off unless a host passes it; `SHOWN_HOLD` is unchanged.
- Browser: `FrameAnalysis` faces carry `tiltedSkipped: true` when the tilted retry would have tried
  them but its cap (`maxFacesPerFrame`) left them out on that frame, in any scope. A focus-scope
  session with a ready stage looks again when the pointer moves onto one.
- Browser: `FrameAnalysis.reused` (`true` on a reused analysis), the frame request's optional
  `reuseOf` and `Pipeline.reuse`.

### Changed

- Browser: in focus scope (`geometricScope: "focus"`) with the geometric stage ready, an active
  pointer on a face the newest analysis left unverified gets a look at once on a playing video
  too, with the pointer there, instead of waiting for the next cadence look. Before, that relook
  was limited to a still picture. It is checked on the `pointer` message, on a look's reply and on
  each tick, so a pointer that lands during a look in flight and rests gets its look when that
  look returns. It keeps every existing bound: one look in flight, at least
  `HOVER_TRIGGER_MIN_GAP_MS` since the last look of any kind (or, with `measuredPacing`, the
  median measured analysis time divided by the share, if longer, from the first measured
  analysis and at most 4000 ms:
  `FrameScheduler.setRelookSpacingMs`, `MeasuredPacer.spacingMs`), the retry back-off, a refused
  capture, the pointer's grace period, the page's gate and the `entryLook` rule. A still
  picture, scope `"all"`, a session with no stage or a stage still loading, and the `"always-on"`
  mode are unchanged, and no answer changes. `FrameScheduler.relookDue` takes an optional third
  argument, the picture's video time, which allows the playing case. No message is added;
  `PROTOCOL_VERSION` stays 2. See
  [docs/extension-session.md](docs/extension-session.md#an-unverified-face-on-a-playing-video).
- Browser: a look on pointer entry. In pointer mode, the compute frame (`startComputeFrame`) asks
  for no picture while the pointer is off it, from a `leave` until the next `pointer`. A pointer
  that comes back to a picture whose newest look is stale (the existing rule, in video time) gets
  a look on that `pointer` message instead of waiting for the cadence, and a load that ends with
  the pointer active over the picture asks at once instead of at the next tick. The content
  script no longer refuses a `capture` at every cadence after the pointer leaves. A look in flight
  at the leave, the retry back-off, the hover spacing, the 2 s empty-spot gap and the reading hold
  are unchanged, and so is the `"always-on"` mode. The repeats of a still picture wait while the
  pointer is off and run when it returns (before, they were asked for and refused). A slow,
  buffering or long-cadence video may still wait for the cadence. With `idleUnloadMs`, the idle
  unload can come up to about the 10 s grace period sooner after a leave, because the asks the
  page refused, which counted as activity, are no longer made. Pass `entryLook: false` to
  `startComputeFrame` to turn it off. A `SessionCore` or a `createWorkerSession` made directly has
  it off unless given `entryLook: true`. No message is added; `PROTOCOL_VERSION` stays 2. See
  [docs/extension-session.md](docs/extension-session.md#pointer-entry).
- Browser demo: on a still picture the panels show the times of the analysis its repeats reuse,
  and the quickstart's sample now reads `frames analyzed: 1` (a still picture is analyzed once).
- Browser: the geometric stage copies its index to the GPU 4 MiB at a time and waits for the
  queue after each piece, instead of in one write. Chrome kept the staging memory of the whole
  write in both the page and the GPU process. With a 62.6 MiB index in headless Chrome, the page
  is about 45 MB lighter and the GPU process about 25 MB lighter once the stage is ready, and the
  stage is ready as quickly as before. The bytes on the GPU and every answer are unchanged.
- Browser: in pointer mode, a repeat of a still picture whose newest result has no unverified
  face and whose video time has not moved is no longer analyzed again. The session sends the
  worker the picture with `reuseOf`, the request number of the newest analyzed look, and the
  worker feeds that look's detections to the tracker and the temporal gate again, in
  milliseconds, if nothing that changes an answer happened since (no reset, and the stage and
  the tilted retry neither set, removed nor failed); otherwise it analyzes the picture. The
  track layer fills on a paused picture as before, a paused hover is one analysis in scope "all"
  (two in focus scope) instead of three, and a picture whose time changed is analyzed. A reused
  reply is not counted in `status().frames` and not recorded for measured pacing, and reports
  `retried: 0` and `embeddings: 0`. In focus scope the reuse waits for the full pass. Always-on and
  layout modes are unchanged. `npm run user-wait` counts reused replies apart (`reusedFrames`).
- Browser: in focus scope, the repeats of a look on a picture that is really still verify
  every face the stage applies to: no `geometricScope` is sent. A picture counts as
  still when the repeat's captured picture has the same video time as the previous look's (same
  seek generation and source), whatever events were reported. When the pointer has moved onto a card the newest result did
  not verify, that repeat is a focus look at the pointer first, and the full pass follows.
  After that repeat, a move to another card is named at once with no new look; a move to a card
  not yet verified waits for the repeat in flight (nothing shows there meanwhile) and queues no
  extra look. Playing video, scope "all" and a session with no stage are unchanged. With the
  stage ready, the full pass still sends the pointer (`focus`, without the scope) so that a capped
  tilted retry (`maxFacesPerFrame`) takes the faces holding it first. A face the cap left out is
  marked `tiltedSkipped`, and a pointer moving onto it asks for a look there, which retries the
  pointer's faces with no cap.
- With `whenIdle`, a page-wide pointer move (`intent: "page"`) no longer rebuilds a dropped compute
  frame; only a trusted move or tap over the video does. Rebuilding on any page move cost more than
  it saved for viewers who don't hover. `intent` still reloads the worker of a frame that was kept.
- In pointer mode, a pointer that rests where the newest look found no card is now looked at once
  every 2 seconds instead of at the fast rate. In the 10-second grace period that is about 5
  looks, against about 20 on WebGPU with fast analyses and 10 on WebAssembly, which saves most of
  the analysis time spent on an empty spot after the pointer leaves a card. A card that arrives
  under the resting pointer shows up to about 1.5 seconds later than before on WebGPU (1 second
  on WebAssembly), and at most about 2 seconds plus one analysis after it arrives. A move over the
  picture, a card found at the pointer, a seek, a new source or a cut returns to the fast rate at
  once; the pointer leaving the picture does not. Nothing changes outside pointer mode or while a
  card shows.
- The browser runtime reads release, manifest and shard bytes through `blob().arrayBuffer()` when
  the response has `blob()`, because in Chrome `Response.arrayBuffer()` in a worker leaves about 1.5
  times the file size resident after garbage collection (about 27 MB on a mid-size release) and
  `blob().arrayBuffer()` leaves nothing; the bytes and their size and SHA-256 checks are unchanged.

### Fixed

- Browser: `npm run hover-speed` and `scripts/idle-unload-memory.mjs` serve each file with its
  size (`content-length`). Sent without it, a release file sometimes never finished reaching the
  compute frame's worker in headless Chrome, and the load waited until the run timed out ("timed
  out waiting for the frame to be ready").
- Browser: `scripts/idle-unload-memory.mjs` took its `ready` reading after the unload with its own
  defaults (`--idle-ms 3000`, `--settle-ms 4000`), so a ready frame was under-reported, and the
  README's statement that the toy release cannot show the drop was wrong. The default `--idle-ms`
  is now 15000; an `--idle-ms` below `--settle-ms` plus 4500 is refused, and a ready reading not
  taken on a ready frame ends the run with exit code 2. The README now gives the toy release's
  figures with the machine and the command.
- Browser: a shown card is no longer reported again (`onShown`, the `shown` message) when a new
  look finds the same card's box a few pixels off. Each look's box for a still card differs a
  little, and a host that placed its tooltip and outline from every report moved them every look
  or two. A card is now reported again when it changes, when `held` changes, or when an edge of
  its box or its outline's sides have moved more than 5 % of the card's size (or its tilt more
  than 2 degrees) since the last report; small moves add up, so a card that moves is still
  followed. An upright card counts as turned 0 degrees, and tilts are compared modulo 90
  degrees, so a card near 1 or 45 degrees is not reported on every look either.
- Browser: in focus scope, a look made before the geometric stage is ready (still loading, or off
  for want of WebGPU) counts as a full analysis, so a paused picture is analyzed once there, not
  twice. The worker already analyzed every face of such a look.
- Browser: a frame whose analysis failed in the worker (`analysis-failed`, a model or GPU error) is
  looked at again after the usual back-off, as a busy one is. When it was the last repeat of a
  paused picture, nothing looked again before, and the card stayed hidden until the video moved.
  `no-release` and `no-2d-context` are still not retried. In pointer mode the retries end with the
  pointer's grace period; in always-on mode a model that keeps failing is asked again every 2 s, as
  a busy worker is.
- `npm run user-wait`: a rest can carry `pauseAfterPreviousBeginMs` to start that long after the
  previous rest began, so a pause with no seek comes at about the same clip time however fast the
  previous rest answered. Each rest line has `timing` (the video's time at the pause, seek, begin,
  move and end) and `pointer`. `--record-frames` also records `polled` (every change of what
  `atPointer()` returned) and `frames` (each answered frame's request, and the boxes at the
  pointer with whole faces); without it the run measures as before.
- `npm run user-wait`: a rest can carry `moveAfterMs` to wait after its seek before the pointer
  moves (the wait still counts from the move).
- `npm run user-wait`: a rest's `analyses` now includes the analysis that produced its answer; it
  was recorded by a 20 ms timer and could land after the rest's record was read. A rest can carry
  `holdMs` to keep reading after the answer, and each rest line has `shown`, the timeline of the
  card named at the pointer (`atMs`, `cardId`).

## [0.12.0] - 2026-11-11

The browser runtime can verify only the cards at the pointer, which cuts the geometric stage's
time on a busy table, and can unload its compute frame when idle and load it when the video plays.
Merging a version raise now tags and releases it. Two changes need action:

- The compute-frame protocol is at version 2. A product vendors the content-script and
  compute-frame halves of this version together; a mismatch is reported as a version error, as
  before.
- `cardvision cdn publish --config` refuses to point at a release uploaded without the refresh
  verdicts, so upload new releases with `publish-release --config` and their verdicts. Releases
  from before this version still pass, with a note, so a rollback stays one command.

Both new browser options are off by default. No model, release document or recognizer decision
changes.

### Added

- The compute frame can end its worker when idle: the `idleUnloadMs` option of `startComputeFrame`
  (off by default) ends the worker after that long with no pointer over the picture, no `intent`,
  no card shown and no analysis in flight, reports the new status `idle`, and loads the same
  release again on the next `pointer` or the new `intent` message. It is not a crash, so the
  restart stays available. The object `startComputeFrame` returns has a `state` that reads `idle`
  while idle. The content script's `createCaptureControl({ intent: "page" })` sends `intent` on a
  trusted pointer move anywhere in the page, at most once a second, while the video plays, and the
  helper `loadWhen(video, "play", make)` lets a product make the frame at play. With
  `createCaptureControl({ whenIdle: { remove, make } })` the page drops the whole frame on `idle`
  (freeing its renderer as well, about 90 MB on a real release) and makes a new one on the next
  trusted pointer move or tap over the video, or an `intent` moment; `control.frameRemoved` tells
  a product the frame is dropped, so it does not remake it on its own triggers meanwhile. See
  [docs/extension-session.md](docs/extension-session.md).
- Browser: the session option `geometricScope: "focus"` (default `"all"`) makes the geometric
  stage verify only the faces at the pointer on each analysis: the boxes holding the pointer and
  the boxes joined to them by overlaps the suppression acts on. A face the stage applies to and
  did not verify is not named until an analysis verifies it, and nothing is named at a point whose
  overlapping faces include one (a held tooltip ends there). A release's tilted retry takes the
  whole group, with no per-frame cap. `others` is "all"'s exactly when no face is unverified;
  otherwise every face of a group with an unverified face is listed first, past `maxOtherBoxes`.
  On a paused or unchanged picture, a pointer that reaches an unverified face makes the session
  look again with the pointer there: at most once per 250 ms, only once repeats and retries have
  finished, never after a refused capture, and not after the pointer's 10 s grace period. It needs
  `mode: "pointer"` and is refused with another mode; it works in `createSession` and in the
  extension compute frame (`startComputeFrame`) with no new message. With the option off nothing
  changes and no `focus` is sent; with no stage (none set, or one removed after a failure) the
  frame is analyzed exactly as with the option off. Also in `browser/`: `npm run user-wait` takes
  `--gpu`, `--geometric FILE` and `--geometric-scope all|focus`, rests can carry `"pause": true`,
  and the report records the backend, the stage's state, the median, 90th percentile and largest
  number of crops verified per analysis, and each rest's analyses (also with `--load-on-hover`);
  the scoring page has a development check, `?focusCheck`, that compares focus-scope answers with
  full ones. See `browser/README.md`, "Verifying the faces at the pointer".
- A push to `main` that raises the version now tags it, publishes the GitHub release with the
  changelog section as its notes (a release candidate as a pre-release) and starts the Publish
  workflow, which still waits for the maintainer's approval. It refuses, and creates nothing,
  when the section is missing, the version is on the package index or the index cannot be asked,
  or a higher version is already tagged. `RELEASING.md` has the steps that remain.
- The labeller's optional `--probe`: in the center pass, each frame with a card marker also
  takes a card height in frame pixels (Alt/Option+drag) and a camera angle class (keys 7, 8, 9),
  kept in `probes.json` beside the labels. The label rows and the manifest export don't change.
- `npm run user-wait --load-on-hover` measures a first hover with the load included. The session
  is not opened before the rests: rest 1 starts its clock when the pointer comes to rest and
  creates the session then, so its wait includes the release fetch, the runtime's start-up, the
  models' compile and the first analysis. Its line records the load (`readyMs`) and what came
  after it (`afterReadyMs`). The wrapper slows the load as it slows an analysis, and the report
  gives the raw and the emulated load; it is an estimate. Not with `--correction` or
  `--measured-pacing`.
- `cardvision cdn publish-geo --series` and `verify-geo --series` (with `--folder`, `--manifest`
  and `--new-series`) publish a geometric index as a series: only the content-named shards the
  folder lacks are uploaded, then the manifest, and nothing is overwritten, so a returning user
  downloads a card set's new shards instead of the whole index. A folder with a flat index is
  refused; a new series needs `--new-series` and an empty folder, and an append needs a folder
  that already holds at least one of the manifest's shards. The
  run prints the shard bytes uploaded against the manifest's total, and what a returning browser downloads.
- `cardvision refresh check --packed MANIFEST [--base-packed MANIFEST]`: with `--base-packed`, a
  new P4 check that the candidate's packed `shards` and `cards` begin with the base's, entry for
  entry. Without the flags the check is unchanged.

### Changed

- The compute-frame protocol is at version 2 (`PROTOCOL_VERSION`): a new `idle` status state and
  a new `intent` message. A product vendors the content-script and compute-frame halves together;
  a mismatch is reported as a version error. With neither `idleUnloadMs` nor `intent` set,
  behavior is unchanged.
- `cardvision cdn publish --config` now refuses a pointer to a release that was uploaded without the
  refresh verdicts (exit 3, a dry run too). `publish-release` records in each release's index
  entry whether it cleared the refresh gate (an optional `refreshGate` key; `schemaVersion` stays
  1), and the pointer move reads that record. The record is written before the release's files,
  so an upload that stops part-way still counts as uncleared, and an upload whose release index
  cannot be written stops before any file is uploaded. Releases from before this change, and an
  unreadable index, pass with a note or a warning, so a rollback is still one command. Verdict
  options given to `publish-release` without `--config` are now read and recorded; before, they
  were ignored.

### Fixed

- The labeller's Enter and Space never skip an unanswered point or card; in the names and
  check-names searches, Enter picks only a card you chose; an erased search counts as untouched
  again; and arrow keys count for the card they were pressed on.
- `npm run user-wait --cold` measures a cold first hover again: 0.11.0 ran its 5 settle analyses
  before the rests in every run, cold ones too, so the models had analyzed before the first rest.
  Only warm runs settle now, and the report's `analysis.pacerSettle` gives 0 for a cold run.

## [0.11.0] - 2026-11-10

A card update with no new cards can now be published on the replay verdict alone, and the
browser runtime can pace its analysis from the time analyses take on the computer it runs on.
A new harness in `browser/` measures how long a viewer waits for the right name, which is how
the pacing was judged. Nothing in the public surface breaks: both new options are off unless
asked for, and the contract's `PROTOCOL_VERSION` stays 2. No model, release document or
recognizer decision changes.

### Added

- `cardvision cdn publish-release --config` accepts `--verdict-r` alone for a card update with no
  new cards (for example, only official renames), where gate N has nothing to judge. The tool
  decides, not the operator: after it reads the live release and before it writes anything, it
  checks that the candidate's catalog has no card id the live catalog lacks. New cards, or a live
  catalog that cannot be read, refuse the run; `--verdict-n` alone stays refused.
- `cardvision refresh verdict newcard` on a folder for a candidate with no new cards (an empty
  `catalog.json` from `refresh subset --new-vs`, no scenes) ends INVALID with the note
  `no new cards: gate N has nothing to judge`, instead of `unreadable input`.
- `npm run user-wait` in `browser/` measures how long a viewer waits for the right name: it plays
  a clip in a headless Chrome with the built runtime, rests the pointer where a script says, and
  reports per rest the time until `session.atPointer()` returns the expected card, with the median
  and 90th percentile. The slowdown (a Chrome CPU throttle on the page, plus a wrapper that slows
  the analysis worker, corrected for the throttle's own effect on the worker's speed) is emulated
  and the report gives the factors it measured. `--scenes` swaps the cards on a toy table just
  before each rest, so a rest waits for a new analysis, and each line says how many ran; on a
  video clip a rest's `atSec` seeks to a new picture (the local server answers range requests,
  so a seek can land past what the browser has buffered). Runs are warm by default (3 analysis
  cycles); `--cold` measures a cold first hover. It needs `puppeteer-core`, which is not a
  dependency (install it with `--prefix` and name that folder in `PUPPETEER_CORE_DIR`).
- Session option `measuredPacing` (`true` or `{ share }`, off by default) paces the wait between
  cadence analyses from the measured analysis time: the median of the last 5 analyses' `workerMs`
  divided by the share (default 0.25), never shorter than the fixed rate for the mode and
  backend. It is at most 4000 ms while the pointer is active, 8000 ms in always-on mode, and
  `hover.maxAgeMs` + 5000 ms - 250 ms (6750 ms by default) while the pointer rests on a tooltip.
  The fixed rate applies until 3 analyses have been measured; the repeats of a still picture are
  unchanged. Learned within the session and never stored. `npm run user-wait` takes
  `--measured-pacing` and `--share`, records them in the report with the share of the run's time
  spent analyzing, and starts the rests after 5 analyses at the emulated speed in every run.
  `--correction C` reuses a measured correction, so a paced run and an unpaced one emulate the
  same computer (a correction measured with pacing on can differ, and the run warns).

## [0.10.1] - 2026-11-10

0.10.0's outlines of tilted cards reached the hit test but not the shown card, so a caller could
only draw the upright box around a turned hover area. This release adds the outline to the shown
card. Nothing in the public surface breaks: the new fields are optional, and the contract's
`PROTOCOL_VERSION` stays 2. No model, release document or recognizer decision changes.

### Fixed

- With `rotatedOutlines`, the shown card now carries its outline: `session.at()`, `atPointer()`,
  the session core's shown card and the compute frame's `shown` message (`ShownCard`) add
  optional `rotation`, `localWidth` and `localHeight` when the card is turned, so a caller can
  draw the outline the hit test uses instead of the upright box. Upright cards and sessions
  without the option carry none of them, and a content-side parser drops a malformed outline and
  keeps the card. `PROTOCOL_VERSION` stays 1, and 0.10.0's parser ignores the fields.
- A shown card is reported again when only its outline changes (the same card and box, turned
  or upright), so a drawn outline follows the card.

## [0.10.0] - 2026-11-10

`cardvision cdn publish-release --config` checks the **refresh verdicts** before it moves a
pointer, and it keeps the release index; the browser runtime gives **outlines of tilted cards**;
and store uploads run from the **account holder's own machine**. It is release candidate
0.10.0rc1, listed below it, unchanged. A product published a card update with that candidate,
with no regression. The one break, and how to migrate, are under 0.10.0rc1's Changed. No model,
release document or recognizer decision changes, and the contract's `PROTOCOL_VERSION` stays 2.

### Changed

- The version only: apart from the version and this section, nothing differs from 0.10.0rc1.

## [0.10.0rc1] - 2026-11-09

A release candidate, because one change breaks the public surface: `cardvision cdn
publish-release --config` now checks the refresh verdicts before it moves a pointer (under Changed,
with how to migrate). Also in this release: outlines of tilted cards, store uploads from the
account holder's own machine, two fixes (the release index, and a bundled release that fails to
load), and project practices (bug-pattern lint in CI, Python 3.13, hash-pinned installs, pinned
workflow steps). No model, release document or recognizer decision changes, and the contract's
`PROTOCOL_VERSION` stays 2.

### Added

- `outline_rect(crop, width, height)` and `outline_from_tilt(tilt, width, height)` in
  `cardvision.recognize`, and `outlineRect`, `outlineFromTilt` and `OUTLINE_MIN_TILT` in the
  browser runtime: a card's outline `(tilt, w, h)` in pixels from the shipped crop of its detector
  box, from the tilted retry's tilt estimate and rectangle solve at scale 1. It is the box itself
  under 1 degree and when the solve is not exact. Fixtures in the contract's `tilt` section
  (`outlines`) hold both sides to the same answers.
- The browser session's `rotatedOutlines` option (also `Pipeline.analyze`'s and a worker frame
  request's): each named card in `hover` and `tracks` takes its outline's `rotation`,
  `localWidth` and `localHeight`; `bounds` stays the box. Cards not named, upright cards and
  sides that cannot be solved exactly keep their box
  ([browser/README.md](browser/README.md#outlines-of-tilted-cards)).
- Store uploads (experimental) from the account holder's own machine: `upload` takes
  `CWS_SERVICE_ACCOUNT_KEY_FILE`, a service account's JSON key, in place of `CWS_ACCESS_TOKEN` and
  mints the Chrome Web Store token itself, and `--env-file` reads the store credentials from a
  file of `KEY=VALUE` lines (the environment wins). Both files must be mode 600 or
  stricter; nothing printed holds a key, a token or a secret
  ([docs/store-uploads.md](docs/store-uploads.md#a-private-repository)).

### Changed

- **Breaking:** `cardvision cdn publish-release` checks the refresh verdicts before it moves a
  pointer. A run with `--config` needs `--verdict-r VERDICT-R.json --verdict-n VERDICT-N.json`
  (each a PASS of its own gate, with `rehearsal` present and false, under the same rule) or
  `--no-refresh-gate "REASON"` for a release that is not a gated card refresh, such as a first
  release or new models. Otherwise it refuses before anything is fetched or written, a dry run
  included. The log names each verdict file with its SHA-256. Before, it read neither file, so a
  failed or rehearsal candidate could be published with the pointer moved. To migrate, add the two
  verdicts from the card-update playbook's steps 4 and 5 to the release command (step 6.5), or
  `--no-refresh-gate` with the reason. `publish-release` without `--config` and
  `publish --config` are unchanged: `publish --config` with a new pointer (meant for a rollback)
  is not gated.
- CI now lints for bug patterns only. Python code is checked with ruff (rules in `pyproject.toml`,
  version pinned in `requirements-lint.txt`), and the browser runtime with oxlint's type-aware rules
  (`npm run lint`, `browser/.oxlintrc.json`). No behavior changes.
- Store uploads (experimental): the workflow template's upload job does not run on a private
  repository (`!github.event.repository.private`). Its approval is the `store` environment's
  required reviewer, which GitHub offers on private repositories only under GitHub Enterprise;
  without one a release tag would upload unapproved. A private repository keeps the build job and
  uploads its checked packages by hand or locally
  ([docs/store-uploads.md](docs/store-uploads.md#a-private-repository)).
- Releases come in batches: changes collect on `main` and go out together when they add up to
  something worth installing, and a release candidate comes first only for a release that breaks
  the public surface or changes behavior people rely on ([RELEASING.md](RELEASING.md)). The next
  release's GitHub milestone shows what it will hold.
- Python 3.13 is supported and tested in CI, beside 3.11 and 3.12. A written policy says when a
  Python version joins and leaves ([docs/stability.md](docs/stability.md#supported-versions)).
- Every GitHub Actions step is pinned to a full commit, and an OpenSSF Scorecard check runs
  weekly (its badge is in the README).
- `requirements-lock.txt` carries the SHA-256 of every file of each pinned version, so
  `pip install -r requirements-lock.txt` checks what it downloads. The publish workflow installs
  its build tools from `requirements-publish.txt`, pinned the same way, in place of the newest
  `build` and `twine`.
- The languages recipe ([docs/languages.md](docs/languages.md)): the browser's languages are the
  default, and an extension may offer a card language setting over them; `viewerLanguage` takes
  the choice and walks the whole of `navigator.languages`.

### Fixed

- `cardvision cdn publish-release` reads the release index (`vision/releases/index.json`, the
  tool's own record) before it uploads anything. An index that cannot be read, for any reason but
  "no such key", or that is not a JSON object with a `releases` object, refuses the run with
  nothing written. Before, any failed read started a fresh index, which then replaced every
  earlier entry. A run after a crash that finds every file already uploaded now adds the release
  to the index; before, the index was written only when something was uploaded. In the library,
  `write_release_index` called without the index read first now raises `Refused` on such a read,
  where it started a fresh index.
- The browser session turns recognition off for good when the bundled release fails to load,
  whether its worker stops before loading or answers that the release did not load (the first
  worker's or the restarted one's). The worker is ended, so its runtime's memory goes with it, and
  `WorkerSession.stopped` is true; the status stays "failed" with the same error. Before, the
  session stayed on with a failed core: the driver kept ticking it, an extension's compute frame
  kept passing it frames, and after a failed load the worker was never ended. A remote release
  that fails still falls back to the bundled one, as before.

## [0.9.1] - 2026-11-03

A dry run of store uploads on a real extension release found two gaps; the release now passes as
it is, its Chrome zip's folder and its tag names unchanged. Experimental, as in 0.9.0.
Nothing else changes: no model, release document, layout or recognizer decision, and the
contract's `PROTOCOL_VERSION` stays 2.

### Changed

- `store-upload.mjs check` reads a Chrome package's `manifest.json` from one top-level folder
  when the zip's root has none (the Chrome Web Store dashboard accepts both); a Firefox package still needs
  it at the root, and is refused otherwise.
- The workflow template takes the tag's prefix from `TAG_PREFIX` (`v` by default): the version,
  `--tag-prefix` and the previous release's tag follow it, so tags such as `extension-v1.2.3` work.
  The previous release is now the newest earlier tag of that prefix that is not a pre-release.

### Added

- `check --lint REPORT --lint-baseline FILE`: the Firefox package's `web-ext lint --output json`
  report fails on any error and on any warning not in the product's
  `store/lint-baseline.json`, by rule and file; the template runs it with a pinned linter
  version, and its `store/` folder has an empty baseline. A product that copied the 0.9.0
  template copies the new one and adds `store/lint-baseline.json`, listing the warnings of its
  last release after reading them.

## [0.9.0] - 2026-11-03

The browser runtime's **layout registration**, for a product that already knows the board from
another source, as release candidates 0.9.0rc1 to 0.9.0rc4 built it (listed below), unchanged:
where the board sits in the picture, when the placement can be trusted, the aspect prior and its
pooled correction, and a placement that returns after a stretch without card faces only when the
picture confirms it ([browser/README.md](browser/README.md#layout-registration)). New in this
release: **store uploads from a workflow**, below. No model, release document or recognizer
decision changes, and the contract's `PROTOCOL_VERSION` stays 2.

### Added

- `browser/dist/node/store-upload.mjs` and the workflow template
  `browser/templates/store-release.yml`: an extension release uploaded to the Chrome Web Store
  (API v2) and addons.mozilla.org (API v5) from a workflow, after the store account's holder approves it
  on the run page ([docs/store-uploads.md](docs/store-uploads.md)). `check`, the build job's step
  with no store access, refuses a version mismatch, a permission change not acknowledged, a
  "before upload" address that is not live, and a workflow that names a CDN credential. `upload`
  checks every store first (a Chrome submission pending review or a Firefox version awaiting
  review stops it before anything is sent), then uploads the packages the build job checked,
  with the Firefox source archive and notes. Experimental.

## [0.9.0rc4] - 2026-11-02

Layout registration brings a placement back after a stretch without card faces only when the
picture shows it is still right. While no faces show, the picture can change unobserved (a
break screen, a rescale); 0.9.0rc3 then redrew the placement on the first analysis with faces,
whatever it found, until a later fit contradicted it. No model, release document or recognizer
decision changes, and the contract's `PROTOCOL_VERSION` stays 2.

### Changed

- From `no-faces`, the hold continues (`held`, `fitted`) only on a verified fit compatible with
  the confirmed placement; a fit that completes a run confirms it as before (row 9), and an
  incompatible one contradicts it (row 5). Any other analysis (insufficient, no two names
  agreeing, ambiguous, no layout, or no faces without a layout to hide) ends the hold: the
  placement is dropped and the page shows `today`, or `vision` if the generation is
  contradicted (row 12; an ambiguous frame reports row 8). The hold's clock still runs while the
  page is hidden; a return under row 10 keeps it, and a confirmation (row 9) starts a new one,
  as always.

## [0.9.0rc3] - 2026-11-02

Layout registration learns a source's small stretch. A capture can show a picture a few percent
taller or wider than its pixels; within the aspect prior's tolerance, 0.9.0rc2 placed such a
board in the bare proportions, a few pixels off at its far edge. The registration now pools a
correction from its verified fits and places the board as the picture shows it. A stretch
beyond the tolerance still does not confirm, and without the aspect prior nothing changes. No
model, release document or recognizer decision changes, and the contract's `PROTOCOL_VERSION`
stays 1.

### Added

- A verified fit under the aspect prior reports `boardRatio`: the per-axis refit's sy / sx over
  its inliers, divided by the aspect-implied ratio.
- `fitFrame` and `fitFrameDetail` take a fifth argument, `ratioScale` (1 by default): the
  refit uses the aspect-implied ratio times it. The test of each proposal and the board test
  still judge against the bare ratio. With the aspect prior, a value that is not a positive
  number makes no placement; without it, the argument is ignored.
- `LayoutRegistration` pools the correction: the median `boardRatio` of the last
  `RATIO_POOL_SIZE` (15) verified fits of the generation, clamped to 1 ± `scaleRatioTol`, and 1
  until two are pooled. The stretch belongs to the source, so the pool outlives layout changes
  and starts again only on `reset` and `eligibilityLost`. Whenever it changes, the confirmed
  placement and the run's latest fit are refit with it from the correspondences they were made
  from; nothing else changes until the next analysis. The verdict's `diagnostics.ratioScale` is
  the correction in force.

## [0.9.0rc2] - 2026-11-01

Layout registration gains an optional **aspect prior**, for a product that knows its layout's
proportions: a placement then keeps them, so a few inliers can no longer agree on a stretched
placement whose far edge is far off ([browser/README.md](browser/README.md#layout-registration)).
A layout without an `aspect`, or an analysis without the frame's, behaves exactly as in
0.9.0rc1. The recording reader also checks a scene's true region against its solves. Nothing
else changes: no model, release document or recognizer decision, and the contract's
`PROTOCOL_VERSION` stays 2.

### Added

- `Layout.aspect`, the layout's width / height in pixels, and `FrameInput.frameAspect` (the
  fourth argument of `fitFrame` and `fitFrameDetail`), the frame's. With both, a proposal whose
  sy / sx is off the layout's proportions by more than `scaleRatioTol` is set aside, the refit
  has one scale (`refitAspect`), by least squares in pixels, and a frame that passes every
  other test must also keep the proportions as a board: the per-axis refit over its inliers.
  An aspect that is not a positive number makes no placement.
- `LayoutConfig.scaleRatioTol`, optional (above 0, at most 0.25; 0.03 when absent), and
  `LAYOUT_FIT_DEFAULTS.scaleRatioTol`.
- The insufficient reason `"aspect"`: the board test failed, or no proposal left can win while
  two names agree on a set-aside one. It does not count as a frame in which no two names agree,
  so a stretched picture falls back to `today`, not to `vision`; names that agree on nothing are
  still zero inliers.
- `FitDetail.aspectRejected`: the proposals the prior set aside.
- The recording reader reads a candidate layout's `aspect`, and replay passes the recording's
  frame aspect with every analysis.

### Changed

- `truthUsable` also compares a scene's `truth.region` with each solve: a region more than 2 px
  from a solve at any of the five fiducial points makes the truth unusable.
- `InsufficientReason` has a sixth value, `"aspect"`; code that switches over it exhaustively
  needs a case for it.

## [0.9.0rc1] - 2026-11-01

The browser runtime gains **layout registration**, for a product that already knows the board
from another source: it finds where that board sits in the picture from the cards the
recognizer names, decides when the placement can be trusted, and keeps deciding as frames
arrive ([browser/README.md](browser/README.md#layout-registration)). Nothing changes for a
product that does not use it: no model, release document or recognizer decision changes, and
the contract's `PROTOCOL_VERSION` stays 2.

### Added

- `browser/src/layout-fit.ts`: one frame's fit (`fitFrame`, `fitFrameDetail`): the
  correspondences (`correspondences`), the best supported placement, a least-squares refit, the
  verified, ambiguous and insufficient outcomes; the geometry (`project`, `toRegion`,
  `layoutExtent`, `compatible`, `placementDistance`) and `LAYOUT_FIT_DEFAULTS`.
- `browser/src/layout-state.ts`: `LayoutRegistration`, the verdict across frames (`fitted`,
  `today`, `vision`, `hidden`) with its precedence table, the hold, the freshness, generations,
  and the instances not to draw (`suppressedInstances`); `LayoutConfig`, which has no defaults
  (but for an optional `ambiguityMin`, 2 when absent) and is checked when the registration is
  made (`layoutConfigError`); the `LayoutSource`
  interface a product implements.
- `browser/src/mismatch-monitor.ts`: `MismatchMonitor`, whether the layout describes the
  picture at all, with an `exclude` predicate for card types every layout shares
  (`MONITOR_DEFAULTS`).
- `browser/src/layout-metrics.ts`: `fitError`, `classifyAccept`, `classifyHitbox`, `coverage`,
  `exitLatency`.
- `browser/src/layout-recording.ts`: the `layout-recording/1` reader (`readLayoutRecording`)
  with its causal rule (`offeredCandidates`, `truthCandidate`), whether a frame's clock or a
  scene's truth can be used (`clockUsable`, `truthUsable`), and `replayRecording`, which replays
  a recording through a scheduler and the state machine.
- The scheduler's `"layout"` analysis mode: a probe every product-set interval whatever the
  pointer does, one analysis per picture while paused, with pointer-driven analysis on top when
  the product asks for it (`FrameScheduler`'s `probeIntervalMs`, `setProbeIntervalMs`,
  `setPointerAnalysis`; the `"probe"` analysis state).
- `browser/test/fixtures/layout-contract.json`, the contract cases, built by
  `browser/scripts/layout-contract.mjs` with hand-written expectations, and
  `browser/test/fixtures/layout-shared-cases.json`, cases from a second implementation of the
  same definition.

### Changed

- `AnalysisMode` has a third value, `"layout"`, and `AnalysisState` a fifth, `"probe"`. A
  session runs only the first two modes: its `mode` option is now typed `SessionMode`
  (`"pointer" | "always-on"`, as before). Code that switches over `AnalysisState` exhaustively
  needs a case for `"probe"`.

## [0.8.0] - 2026-11-01

A release may turn on the **tilted retry**, which gives a face crop that is still not accepted a
second look along its card's estimated tilt. It is release candidate 0.8.0rc1, listed below it,
unchanged. One paragraph of documentation is added: how to choose the release block's
`budgetMs` from the retry's measured time ([docs/how-it-works.md](docs/how-it-works.md#the-tilted-retry)).
Nothing in the public surface breaks. The contract's `PROTOCOL_VERSION` stays 2. The released
models are unchanged: release `201478a00d6ef6ba`, which does not turn the retry on.

### Added

- Documentation: choosing `budgetMs` (`docs/how-it-works.md`, "The tilted retry", and a pointer
  from `browser/README.md`). The default stays 1500 ms.

## [0.8.0rc1] - 2026-11-01

A release may turn on the **tilted retry**: a face crop that is still not accepted after the
turned looks (and after the geometric stage, if any) gets its card's tilt estimated from the
crop's edges, and three straightened rectangles of the frame get one look each. It is off
unless a release document has the new optional `tiltedRetry` block, so a release without it
behaves exactly as before. The accept rule is unchanged, and no model or weight changes. The
contract's `PROTOCOL_VERSION` stays 2. The released models are unchanged: release
`201478a00d6ef6ba`, which does not turn the retry on.

### Added

- `cardvision.recognize.tilt` (Python) and `browser/src/tilt.ts`: `estimate_tilt` /
  `estimateTilt`, `rect_from_aabb` / `rectFromAabb`, `sample_rect` / `sampleRect`, and the
  release block's settings, `TiltedRetry` / `TiltedRetrySettings` (`scales`, default 0.95, 1.0
  and 1.05; `maxFacesPerFrame`, default 8; `budgetMs`, default 1500). The two sides do the same
  arithmetic, including a gradient's direction taken in 64 bits and rounded to 32 (NumPy's
  32-bit arctangent is not correctly rounded on every platform), and give the same tilt and the
  same rectangles to the byte; the browser's tests check them against the Python package's
  answers (the `tilt` section of `browser/test/fixtures/contract.json`).
- The release document's optional `tiltedRetry` block, checked by `verify-release` and by the
  browser runtime, and written by `build-release` from a `tiltedRetry` key in its `--settings`
  file. A runtime older than 0.8.0 refuses a release that has the block.
- `Recognizer(..., tilted=)` and `Recognizer.recognize(crops, frame=, boxes=, tilted=)`: with
  the frame and the boxes the crops were cut from, every crop still not accepted gets the
  retry; `tilted=False` skips it for one call. `Recognition.tilted` (`TiltedOutcome`: the tilt,
  the scale that named the card or none, and the answer before) and
  `Recognition.named_by_tilt`. `Pipeline.analyze(..., tilted=)` passes the analysis frame
  and the boxes. `cardvision infer` prints `tilted` for a face it was tried on.
- In the browser: `Pipeline.analyze(frame, time, { tilted, focus })` (`AnalyzeOptions`), the
  frame request's `tilted` and `focus`, `FaceResult.tilted`, `timings.tiltedMs`,
  `ScoredProposal.tilted`, `tiltedOrder`, the release status's `release.tiltedRetry`, the
  worker's `tilted-status` reply (`TiltedStatus`) when it turns the retry off for the session
  (a failure during a frame, or over `budgetMs` on two frames in a row), the load request's
  `tiltedWatchdog`, and the session status's `tilted`. The session passes no focus yet. The
  scoring page turns the retry's watchdog off, and stops a run if the retry fails.
- Evaluation: `cardvision evaluate crops` counts named crops by look, with the tilted retry
  apart (`byLook`, and a line in the report); a crop's listing line and an evidence file's
  faces carry `tilted`; a face a rectangle named enters the `accepted-nms` suppression with
  the turned looks.

### Changed

- `Recognizer.looks` and `Recognizer.decide`, and so `cardvision calibrate`, refuse a
  recognizer with the tilted retry, as they refuse one with the geometric stage: the retry
  needs the frame.

## [0.7.0] - 2026-10-31

A release load reports where its time went, so that an extension can see why the first card is
slow on some machine without a patched build. It is release candidate 0.7.0rc2, listed below
it, which split reading the files from fetching them and the providers that failed from the one
that worked; that candidate built on 0.7.0rc1. One sentence of documentation is added: the
load's total also holds the short steps between its parts. Nothing in the public surface breaks.
The contract's `PROTOCOL_VERSION` stays 2. The released models are unchanged: release
`201478a00d6ef6ba`.

### Added

- `loadRelease` reports where a load's time went, in whole ms: `LoadedRelease.timings`
  (`LoadTimings`): `startedAtMs`; `filesMs`, fetching and reading the release document, then
  fetching the files it pins and checking their sizes and SHA-256; `readMs`, reading those
  files (decoding the bank, parsing the catalog and the identity groups, checking that they
  belong together); `recognizer` and `detector` (`ModelLoadTimings`: `createMs`, `firstRunMs`,
  `failedProvidersMs` and `totalMs`); and `totalMs`. `Embedder.setup` and `Detector.setup`
  (`SessionSetup`) hold a model's create and first run. All exported from
  `browser/src/index.ts`.
- The worker passes the timings on in the release status (`release.loadTimings`, optional), so
  an extension reads them in the compute frame (`frame.core?.status().release?.loadTimings`).
  Measured only; nothing decides on them, and nothing in them leaves the compute frame.
- `ReleaseLoadOptions.onFetched`, for `loadReleaseData`: called once every pinned file is
  fetched and checked, before any is read. Advisory: what it throws is ignored.

## [0.7.0rc2] - 2026-10-31

From running 0.7.0rc1 in the first extension: the timings now tell reading the files apart from
fetching them, and the providers that failed apart from the one that worked. No break from
0.6.2; rc1's `filesMs` narrows.

### Changed

- `LoadTimings.filesMs` is now fetching and reading the release document, then fetching the
  files it pins and checking their sizes and SHA-256, only. Reading those files (decoding the
  bank, parsing the catalog and the identity groups, checking that they belong together) is the
  new `LoadTimings.readMs`. On an emulated slow machine 0.7.0rc1's `filesMs` was 5.2 s, of which
  about 3.2 s was this reading, not the files.

### Added

- `ModelLoadTimings.failedProvidersMs`: the time spent on providers tried before the one that
  worked, which failed. When WebGPU is listed first and fails, ONNX Runtime's backend start is
  in it (5.3 s of the recognizer's total on that machine).
- `ReleaseLoadOptions.onFetched`, for `loadReleaseData`: called once every pinned file is
  fetched and checked, before any is read. Advisory: what it throws is ignored.

## [0.7.0rc1] - 2026-10-31

A load reports where its time went, so that an extension can see why the first card is slow on
some machine. Additive only: no change to the contract between the frames (`PROTOCOL_VERSION`
stays 1), nothing in the public surface breaks, and the released models are unchanged.

### Added

- `loadRelease` reports where a load's time went (`LoadedRelease.timings`, `LoadTimings` and
  `ModelLoadTimings`; `Embedder.setup` and `Detector.setup`, of type `SessionSetup`; all
  exported from `browser/src/index.ts`): the release's files, then each
  model's session create, first run and total, in whole ms. The worker passes it on in the
  release status (`release.loadTimings`, optional), so an extension can read it in the compute
  frame (`frame.core?.status().release?.loadTimings`) and see why the first card is slow on some
  machine. Measured only; nothing decides on it, and nothing in it leaves the compute frame.

## [0.6.2] - 2026-10-31

The first analysis after a release loads gets 15 s before it is given up on. No change to the
contract between the frames (`PROTOCOL_VERSION` stays 1) or to any stable surface.

### Fixed

- `SessionCore`, and so `createSession` and `createWorkerSession`: the first analysis after a
  worker's release loads (also after a restart) is given up on after 15 s
  (`FIRST_ANALYSIS_WATCHDOG_MS`), not 5 s; later ones keep 5 s. The first analysis warms the
  models up, and on a slow machine it took longer than 5 s: the look was given up on, its late
  card dropped, and the busy worker's answers delayed the first card further. A paused video
  under a resting pointer could show nothing until the pointer moved again. A first analysis of
  6 s now shows its card at 6 s; 0.6.1 dropped it and showed the card at 6.5 s.

## [0.6.1] - 2026-10-31

From moving the second extension onto 0.6.0: one less layout read per pointer move in the
content script, and a sentence on why the frame checks `isTrusted`. No change to the contract
between the frames (`PROTOCOL_VERSION` stays 1) or to any stable surface.

### Changed

- `createCaptureControl` measures the picture once per trusted pointer event, not twice: the
  pointer it sends reuses the point just checked with `eligible`. Each measure reads the video's
  box and style, a forced layout on every move.
- `docs/extension-session.md`: Chrome lets a page build a `MessageEvent` with an extension
  frame's window as its `source`, and the `isTrusted` check is what stops it; Firefox refuses to
  build one.

## [0.6.0] - 2026-10-31

A session's policy, apart from the page, so that a browser extension can run it across two
frames: a content script in the video page and a frame of the extension's own. `createSession`
is now built on the same parts. It is release candidate 0.6.0rc2, listed below it, which fixed
the handshake with a newly added compute frame and the shown card's hold on a slow machine; that
candidate built on 0.6.0rc1. Every new module and entry is experimental. Nothing in the public
surface breaks. The contract's `PROTOCOL_VERSION` is 1. The released models are unchanged:
release `201478a00d6ef6ba`.

### Added

- `browser/src/session-core.ts`: `SessionCore`, a session's policy without a page: when a
  picture is captured and analyzed, which reply may be shown, and what is shown at the pointer.
  Its host reports what happens and calls `tick()`; it holds no timers. An optional hold
  (`SHOWN_HOLD`) keeps a shown card through short gaps; `neighborBoxes` gives the other cards'
  boxes. A miss is an analysis of the picture on screen with nothing at the pointer; a reply
  that analyzed nothing (busy, or an error), or an analysis older than `hover.maxAgeMs` when it
  comes back, is not one.
- `browser/src/worker-session.ts`: `createWorkerSession`, a `SessionCore` with the analysis
  workers that serve it: the one restart of a worker that stops after loading, and, with
  `chooseRelease`, rules 10 to 12 of [docs/remote-releases.md](docs/remote-releases.md).
- `browser/src/compute-frame.ts`: `startComputeFrame`, the extension frame's side of the
  two-frame contract: the origin and source rule, the messages, and the pictures it closes.
- `browser/src/compute-messages.ts`: `computeProtocol(tag)`, the contract's messages under an
  extension's own tag, with their parsers and limits (`MAX_FRAME_SIDE`, `MAX_OTHER_BOXES`,
  `MAX_REASON_LENGTH`, `MAX_TEXT_LENGTH`). A `status`'s `error` and `backend` are cut to 200
  characters, by `startComputeFrame` before posting and by the parser; a `capture`'s
  `analysisWidth` must be whole numbers from 1 to `MAX_FRAME_SIDE` (4096); `startComputeFrame`
  asks for at most that width, whatever the release allows.
- The content script's side: `grabFrame` (`browser/src/page-capture.ts`) takes the picture the
  frame asked for, `watchVideo` (`video-events.ts`) turns a video's events into messages,
  `captureAllowed` (`capture-gate.ts`) is the capture gate (never more than `MAX_REST_MS`, 60 s,
  after the last trusted pointer event, a card showing or not; `GateLimits.restMs`), and
  `fractionIn` (`capture.ts`) gives a point in fractions of the picture.
- `GrabDeps.requireConnected` and `GrabDeps.maxSide`, options of `grabFrame`: a same-document
  host analyzes a video out of the page, and a frame of any size.
- Two entries, `dist/compute-session.js` and `dist/page-capture.js`, built from them with no ONNX
  Runtime, WebAssembly or OpenCV inside (`browser/test/bundle-purity.test.ts` checks it). They
  are [experimental](docs/stability.md#experimental) and not part of `browser/src/index.ts`.
- `createCaptureControl` (`browser/src/capture-control.ts`), the content script's half in one
  place: pictures only on the authority of trusted pointer events (hover, or a tap for a bounded
  time that a card showing never extends; at most 60 s after the last trusted pointer event),
  the last trusted point checked against the picture before every capture, full resets when the
  viewer is gone, one capture at a time, stale pictures closed, and the handshake with the
  compute frame. Nothing is sent while the iframe still holds its first `about:blank` page; after
  a minute of that it reports `no-answer`.
- `fromExtensionFrame` and `acceptComputeOut` (`browser/src/capture-control.ts`): a `message`
  event is taken from one of the extension's frames only when it is trusted and comes from that
  frame and the extension's origin; a made-up event that a page dispatches is refused.
  `postWithTransfer` closes a bitmap that could not be posted.
- `PROTOCOL_VERSION` (`browser/src/compute-messages.ts`), the contract's version (1): a `hello
  {version}` message, and `ready` carries `version` and `instance` (16 lowercase hexadecimal
  characters, one per compute frame). `startComputeFrame` answers each `hello` with `ready`, the
  current status and the current shown card, and makes nothing again.
- `startComputeFrame` closes every picture of a message it does not take, even when the session
  or a product hook throws while the message is handled. `SessionCore.frame` closes a picture
  the worker cannot take (posting it throws) and looks again after the back-off.
- [docs/extension-session.md](docs/extension-session.md): the two-frame contract, its messages
  and limits, the handshake, the content script's capture rule, retries, the worker's
  lifecycle, and a sketch of each side. A tap needs the picture to receive pointer events
  (Firefox's native video controls take the touch), and a tap made during a cold start on a slow
  machine may show nothing.
- `FrameScheduler.lookUnanswered(now, { prompt: true })`, `FrameScheduler.pictureReceived()` and
  `FrameScheduler.lookRefused()`: a capture that failed for want of a picture is retried as soon
  as its back-off runs out; a picture received after failed captures starts the back-off over; a
  refused capture is asked again on the next pointer move.

### Changed

- `createSession` (`browser/src/session.ts`) is built on `SessionCore` and
  `createWorkerSession`, and captures a video with `grabFrame` and `watchVideo`. Its options,
  its methods and `SessionStatus` are unchanged. The lines below are what a caller may notice.
- `createSession`, a video the page may not read: `status().lastFrameError` is
  `capture-failed: the video may not be read` and no picture goes to the worker (0.5: the
  worker's `analysis-failed: SecurityError`). It is asked again on the next pointer move.
- `createSession`, a video not ready to draw (`readyState` below 2): reported `capture-failed:
  no picture` and looked at again after a back-off, where 0.5 analyzed an empty frame. A paused
  one is drawn anyway, dated at the time it showed while it last played; if it draws nothing it
  is reported `capture-failed: no picture (the paused video draws nothing)` and looked at again
  after 250 ms.
- `createSession` counts a video's `canplay` and `playing` events as presented frames, so a
  video that becomes ready is looked at.
- `createSession`, a video with no picture size yet (`videoWidth` 0): reported `capture-failed:
  no picture` and retried with the back-off, where 0.5 skipped the look.
- `createSession`, an `<img>` that cannot be captured: no longer retried after a back-off. Once
  the still picture's repeats are used up, it is asked again on the next pointer move in pointer
  mode, and after the image's next `load` in always-on mode.
- `createSession` closes a picture captured for a look asked before a seek; it is never
  analyzed.
- `createSession` checks the 5 s watchdog on its driver tick (every 250 ms), counted from the
  capture request.
- `createSession`'s `onUpdate` is called at most once for each event the session handles; a
  pointer move, the pointer leaving and a seek still call it every time. A presented frame or the
  driver tick now calls it when it changes what is shown at the pointer, for example when a result
  passes the release's `hover.maxAgeMs`.
- `createSession`'s `status().schedule` is computed when `status()` is read.
- `FrameScheduler.pointerMoved` makes the picture due again, at the cadence, when a retry was
  used up without an answer or a capture was refused, and never shortens a back-off still
  waiting. A paused picture whose look was refused while the pointer was outside is looked at
  when the pointer comes back and moves.
- `analysisSize` gives a frame at least one row high: a very wide, very short picture no longer
  gives a height of 0.

### Fixed

- `createSession`: a restarted worker that cannot be made now fails the session
  (`status().state` "failed", error "the recognition worker could not start"); 0.5.1 threw from
  the worker's error handler and stayed "loading". A first worker that cannot be made still makes
  `createSession` throw, as before.

## [0.6.0rc2] - 2026-10-29

Fixes from moving the first extension onto 0.6.0rc1. No change to the contract between the
frames (`PROTOCOL_VERSION` stays 1) or to any stable surface.

### Changed

- `docs/extension-session.md`: a tap needs the picture to receive pointer events (Firefox's
  native video controls take the touch), and a tap made during a cold start on a slow machine
  may show nothing.

### Fixed

- `createCaptureControl` (`browser/src/capture-control.ts`) sends nothing to the compute frame
  while the iframe still holds its first `about:blank` page. 0.6.0rc1 said `hello` to it at once
  when `connect()` was called right after the iframe was appended, and the browser logged an
  error in the video page's console for the message it dropped. It waits for at most a minute,
  then reports `no-answer`.
- The shown card's hold (`SHOWN_HOLD`) no longer counts a reply with nothing analyzed (busy, or an
  error), or an analysis that came back older than `hover.maxAgeMs`, as an analysis with nothing
  at the pointer. On a slow machine two slow analyses of a playing video in a row hid the card for
  a moment while it was still there; the hold now ends for those only after its 5 s.

## [0.6.0rc1] - 2026-10-29

A session's policy, apart from the page, so that a browser extension can run it across two
frames: a content script in the video page and a frame of the extension's own. `createSession`
is now built on the same parts. Every new module and entry is experimental. Nothing in the
public surface breaks. The released models are unchanged: release `201478a00d6ef6ba`.

### Added

- `browser/src/session-core.ts`: `SessionCore`, a session's policy without a page: when a
  picture is captured and analyzed, which reply may be shown, and what is shown at the pointer.
  Its host reports what happens and calls `tick()`; it holds no timers. An optional hold
  (`SHOWN_HOLD`) keeps a shown card through short gaps; `neighborBoxes` gives the other cards'
  boxes.
- `browser/src/worker-session.ts`: `createWorkerSession`, a `SessionCore` with the analysis
  workers that serve it: the one restart of a worker that stops after loading, and, with
  `chooseRelease`, rules 10 to 12 of [docs/remote-releases.md](docs/remote-releases.md).
- `browser/src/compute-frame.ts`: `startComputeFrame`, the extension frame's side of the
  two-frame contract: the origin and source rule, the messages, and the pictures it closes.
- `browser/src/compute-messages.ts`: `computeProtocol(tag)`, the contract's messages under an
  extension's own tag, with their parsers and limits (`MAX_FRAME_SIDE`, `MAX_OTHER_BOXES`,
  `MAX_REASON_LENGTH`, `MAX_TEXT_LENGTH`). A `status`'s `error` and `backend` are cut to 200
  characters, by `startComputeFrame` before posting and by the parser; a `capture`'s
  `analysisWidth` must be whole numbers from 1 to `MAX_FRAME_SIDE` (4096); `startComputeFrame`
  asks for at most that width, whatever the release allows.
- The content script's side: `grabFrame` (`browser/src/page-capture.ts`) takes the picture the
  frame asked for, `watchVideo` (`video-events.ts`) turns a video's events into messages,
  `captureAllowed` (`capture-gate.ts`) is the capture gate (never more than `MAX_REST_MS`, 60 s,
  after the last trusted pointer event, a card showing or not; `GateLimits.restMs`), and
  `fractionIn` (`capture.ts`) gives a point in fractions of the picture.
- `GrabDeps.requireConnected` and `GrabDeps.maxSide`, options of `grabFrame`: a same-document
  host analyzes a video out of the page, and a frame of any size.
- Two entries, `dist/compute-session.js` and `dist/page-capture.js`, built from them with no ONNX
  Runtime, WebAssembly or OpenCV inside (`browser/test/bundle-purity.test.ts` checks it). They
  are [experimental](docs/stability.md#experimental) and not part of `browser/src/index.ts`.
- `createCaptureControl` (`browser/src/capture-control.ts`), the content script's half in one
  place: pictures only on the authority of trusted pointer events (hover, or a tap for a bounded
  time that a card showing never extends; at most 60 s after the last trusted pointer event),
  the last trusted point checked against the picture before every capture, full resets when the
  viewer is gone, one capture at a time, stale pictures closed, and the handshake with the
  compute frame.
- `fromExtensionFrame` and `acceptComputeOut` (`browser/src/capture-control.ts`): a `message`
  event is taken from one of the extension's frames only when it is trusted and comes from that
  frame and the extension's origin; a made-up event that a page dispatches is refused.
  `postWithTransfer` closes a bitmap that could not be posted.
- `PROTOCOL_VERSION` (`browser/src/compute-messages.ts`), the contract's version (1): a `hello
  {version}` message, and `ready` carries `version` and `instance` (16 lowercase hexadecimal
  characters, one per compute frame). `startComputeFrame` answers each `hello` with `ready`, the
  current status and the current shown card, and makes nothing again.
- `startComputeFrame` closes every picture of a message it does not take, even when the session
  or a product hook throws while the message is handled. `SessionCore.frame` closes a picture
  the worker cannot take (posting it throws) and looks again after the back-off.
- [docs/extension-session.md](docs/extension-session.md): the two-frame contract, its messages
  and limits, the handshake, the content script's capture rule, retries, the worker's
  lifecycle, and a sketch of each side.
- `FrameScheduler.lookUnanswered(now, { prompt: true })`, `FrameScheduler.pictureReceived()` and
  `FrameScheduler.lookRefused()`: a capture that failed for want of a picture is retried as soon
  as its back-off runs out; a picture received after failed captures starts the back-off over; a
  refused capture is asked again on the next pointer move.

### Changed

- `createSession` (`browser/src/session.ts`) is built on `SessionCore` and
  `createWorkerSession`, and captures a video with `grabFrame` and `watchVideo`. Its options,
  its methods and `SessionStatus` are unchanged. The lines below are what a caller may notice.
- `createSession`, a video the page may not read: `status().lastFrameError` is
  `capture-failed: the video may not be read` and no picture goes to the worker (0.5: the
  worker's `analysis-failed: SecurityError`). It is asked again on the next pointer move.
- `createSession`, a video not ready to draw (`readyState` below 2): reported `capture-failed:
  no picture` and looked at again after a back-off, where 0.5 analyzed an empty frame. A paused
  one is drawn anyway, dated at the time it showed while it last played; if it draws nothing it
  is reported `capture-failed: no picture (the paused video draws nothing)` and looked at again
  after 250 ms.
- `createSession` counts a video's `canplay` and `playing` events as presented frames, so a
  video that becomes ready is looked at.
- `createSession`, a video with no picture size yet (`videoWidth` 0): reported `capture-failed:
  no picture` and retried with the back-off, where 0.5 skipped the look.
- `createSession`, an `<img>` that cannot be captured: no longer retried after a back-off. Once
  the still picture's repeats are used up, it is asked again on the next pointer move in pointer
  mode, and after the image's next `load` in always-on mode.
- `createSession` closes a picture captured for a look asked before a seek; it is never
  analyzed.
- `createSession` checks the 5 s watchdog on its driver tick (every 250 ms), counted from the
  capture request.
- `createSession`'s `onUpdate` is called at most once for each event the session handles; a
  pointer move, the pointer leaving and a seek still call it every time. A presented frame or the
  driver tick now calls it when it changes what is shown at the pointer, for example when a result
  passes the release's `hover.maxAgeMs`.
- `createSession`'s `status().schedule` is computed when `status()` is read.
- `FrameScheduler.pointerMoved` makes the picture due again, at the cadence, when a retry was
  used up without an answer or a capture was refused, and never shortens a back-off still
  waiting. A paused picture whose look was refused while the pointer was outside is looked at
  when the pointer comes back and moves.
- `analysisSize` gives a frame at least one row high: a very wide, very short picture no longer
  gives a height of 0.

### Fixed

- `createSession`: a restarted worker that cannot be made now fails the session
  (`status().state` "failed", error "the recognition worker could not start"); 0.5.1 threw from
  the worker's error handler and stayed "loading". A first worker that cannot be made still makes
  `createSession` throw, as before.

## [0.5.1] - 2026-10-29

A patch: `createSession` recovers from an analysis worker that stops after the release has
loaded. Nothing in the public surface breaks. The released models are unchanged: release
`201478a00d6ef6ba`.

### Fixed

- A session whose analysis worker stopped with an error after the release had loaded kept
  reporting "ready" and analyzed nothing more: every look timed out and was retried about every
  2 s. The session now restarts the worker once on the same release, without the geometric
  stage, and clears what it was showing; `status().state` is "loading" until the restarted worker
  has loaded, and `status().geometric` reports the stage off with the reason `worker-restarted`.
  If the restarted worker stops too, the state becomes "failed" with the error "the recognition
  worker stopped". A worker that stops before the release has loaded fails the session as before.

## [0.5.0] - 2026-10-29

A maintenance kit for browser extensions built on this runtime: the code that loads a newer
release from a product's own host, the tools that publish and check one, and the gate for a card
update. Every part of the kit is experimental. It is release candidate 0.5.0rc2, listed below
it, which fixed a paused video that could stay unanalyzed after a slow first analysis and added
a guide to showing cards in the viewer's language; that candidate built on 0.5.0rc1. Nothing in
the public surface breaks. The released models are unchanged: release `201478a00d6ef6ba`.

### Added

- A maintenance kit for a browser extension built on this runtime, which serves new cards from
  a host of its own. Every part is [experimental](docs/stability.md#experimental): it may change
  in a minor release.
- `browser/src/remote/`, built to `dist/remote-release.js`: which release a page loads when the
  extension's settings file points to a newer one, the fetch and check of that release, the
  geometric stage under it, and the card table built from its catalog. Anything wrong loads the
  bundled release. [docs/remote-releases.md](docs/remote-releases.md) is the contract it follows.
- `dist/node/verify-release.mjs` checks a release folder or address with the runtime's own
  loader, and with `--sessions` starts both models in Node. `dist/node/package-zip.mjs` writes an
  extension's store or release-page zip in the layout each one needs.
- `cardvision cdn` publishes a product's card pictures, data files, pages, settings file,
  geometric index and releases to its own Cloudflare bucket, and checks what is served. One file,
  `cdn/cdn.config.json`, describes the product; a key that turns a check on is required. A pointer
  only moves to a release that verifies live, and a release folder or a geometric index folder is
  never overwritten; a publish replaces only changed images, `art/index.json`, the page,
  `config.json` and the record of published releases. Publishing needs the new `cdn` extra
  (`boto3`). [docs/cdn.md](docs/cdn.md).
- `cardvision refresh` judges a card update before it goes out: `check` for the preconditions,
  `diff` of two `evaluate hover` runs, `subset` for the new cards' scenes, and `verdict` by a
  rule frozen before the update's data was seen, in the schema `refresh-rule/1`.
  [docs/refresh-rule-template.md](docs/refresh-rule-template.md) is the template, and
  [playbooks/refresh-set.md](playbooks/refresh-set.md) the procedure for each update.
- [docs/languages.md](docs/languages.md): how an extension shows the hovered card in the
  viewer's language (translated text, pictures or both) with the files `cardvision cdn` already
  publishes. Recognition is unchanged. Documentation only.
- `FrameScheduler.lookUnanswered(now)` and `FrameScheduler.lookAnswered()`: a host reports a
  look that came back with the picture not analyzed, and one that came back analyzed (see Fixed).

### Changed

- The package is on PyPI as `cardvision` from 0.4.0: `python -m pip install cardvision`
  installs the command-line tools.
- None of the public surface breaks. The runtime's API (`browser/src/index.ts`), the existing
  commands and the release files are unchanged.

### Fixed

- A paused video could stay unanalyzed after a slow first analysis. When an analysis took
  longer than the session waits for it, the looks sent meanwhile were answered "busy" and the
  late answer was dropped. They used up the paused picture's looks, and a paused video presents
  no new frame, so nothing was analyzed until the video moved. A failed capture could do the
  same. A look given up on, answered "busy" or not captured now makes the same picture due again
  after a back-off (250 ms, 500 ms, 1 s, then about one look every 2 s) while analysis may run.
  An analyzed answer, a seek or a new source starts the back-off over; the pointer leaving does
  not.

## [0.5.0rc2] - 2026-10-29

Second release candidate for 0.5.0. On top of rc1 it fixes a paused video that could stay
unanalyzed after a slow first analysis, and adds a guide to showing cards in the viewer's
language. Nothing in the public surface breaks. The released models are unchanged: release
`201478a00d6ef6ba`.

### Added

- [docs/languages.md](docs/languages.md): how an extension shows the hovered card in the
  viewer's language (translated text, pictures or both) with the files `cardvision cdn` already
  publishes. Recognition is unchanged. Documentation only.
- `FrameScheduler.lookUnanswered(now)` and `FrameScheduler.lookAnswered()`: a host reports a
  look that came back with the picture not analyzed, and one that came back analyzed (see Fixed).

### Fixed

- A paused video could stay unanalyzed after a slow first analysis. When an analysis took
  longer than the session waits for it, the looks sent meanwhile were answered "busy" and the
  late answer was dropped. They used up the paused picture's looks, and a paused video presents
  no new frame, so nothing was analyzed until the video moved. A failed capture could do the
  same. A look given up on, answered "busy" or not captured now makes the same picture due again
  after a back-off (250 ms, 500 ms, 1 s, then about one look every 2 s) while analysis may run.
  An analyzed answer, a seek or a new source starts the back-off over; the pointer leaving does
  not.

## [0.5.0rc1] - 2026-10-28

First release candidate for 0.5.0. It adds a maintenance kit for browser extensions built on
this runtime: the code that loads a newer release from a product's own host, the tools that
publish and check one, and the gate for a card update. Every new part is experimental. Nothing
in the public surface breaks, and the browser runtime behaves exactly as in 0.4.0. The released
models are unchanged: release `201478a00d6ef6ba`.

### Added

- A maintenance kit for a browser extension built on this runtime, which serves new cards from
  a host of its own. Every part is [experimental](docs/stability.md#experimental): it may change
  in a minor release.
- `browser/src/remote/`, built to `dist/remote-release.js`: which release a page loads when the
  extension's settings file points to a newer one, the fetch and check of that release, the
  geometric stage under it, and the card table built from its catalog. Anything wrong loads the
  bundled release. [docs/remote-releases.md](docs/remote-releases.md) is the contract it follows.
- `dist/node/verify-release.mjs` checks a release folder or address with the runtime's own
  loader, and with `--sessions` starts both models in Node. `dist/node/package-zip.mjs` writes an
  extension's store or release-page zip in the layout each one needs.
- `cardvision cdn` publishes a product's card pictures, data files, pages, settings file,
  geometric index and releases to its own Cloudflare bucket, and checks what is served. One file,
  `cdn/cdn.config.json`, describes the product; a key that turns a check on is required. A pointer
  only moves to a release that verifies live, and a release folder or a geometric index folder is
  never overwritten; a publish replaces only changed images, `art/index.json`, the page,
  `config.json` and the record of published releases. Publishing needs the new `cdn` extra
  (`boto3`). [docs/cdn.md](docs/cdn.md).
- `cardvision refresh` judges a card update before it goes out: `check` for the preconditions,
  `diff` of two `evaluate hover` runs, `subset` for the new cards' scenes, and `verdict` by a
  rule frozen before the update's data was seen, in the schema `refresh-rule/1`.
  [docs/refresh-rule-template.md](docs/refresh-rule-template.md) is the template, and
  [playbooks/refresh-set.md](playbooks/refresh-set.md) the procedure for each update.

### Changed

- The package is on PyPI as `cardvision` from 0.4.0: `python -m pip install cardvision`
  installs the command-line tools.
- None of the public surface breaks. The runtime's API (`browser/src/index.ts`), the existing
  commands and the release files are unchanged.

## [0.4.0] - 2026-10-28

The geometric stage's index can take new cards without changing what was there, and a release
can be converted to a binary bank whose files each stay under a browser add-on store's 5 MiB
limit on text files. It is release candidate 0.4.0rc2, listed below it, with one fix to the
quickstart's steps for Windows; that candidate added the binary bank to 0.4.0rc1. Nothing in
the public surface breaks. The released models are unchanged: release `201478a00d6ef6ba`.

### Added

- `cardvision build-features --base OLD` and `pack-features --base MANIFEST` add new cards to the
  geometric stage's index without changing what was there. `build-features --base` copies the
  old index's cards unchanged and in order and takes keypoints only for the new cards, after
  them; over a bank extended with `build-bank --base` it writes the same bytes as a full build.
  `pack-features --base` keeps the old pack's shards byte for byte and puts the new cards in new
  shards named by content (`shard-<16 hex>.bin`), so a page that keeps the index downloads only
  the new shards. Both refuse an old index or pack built with other `features` settings or
  another OpenCV version. `build-features --base` also refuses an old card whose image changed or
  that the bank (or, without one, the catalog) no longer lists; `pack-features --base` also
  refuses a base pack whose shards are named by position. `pack-features --content-names` starts
  such a series, and `--manifest-name` lets successive manifests share one folder. The manifest
  format is unchanged (`schemaVersion` 1), and so is a pack made without the new flags.
- `bank.bin`, a binary form of the bank, and `cardvision convert-release RELEASE --out DIR`,
  which writes a release with smaller files and the same values. The bank becomes `bank.bin`:
  the same fp16 bytes as the JSON bank's base64 text, after a JSON header that holds the bank's
  other fields and its card ids. The catalog is written as compact JSON. The converted release
  has a new id and scores exactly as the original. Every reader of a release, `verify-release`,
  `infer --release`, `evaluate`, the other bank commands and the browser runtime, takes either
  form of the bank, and refuses a `bank.bin` of a format version it does not know. The JSON bank
  is unchanged and stays the default. A geometric index records the SHA-256 of the bank it
  serves, so build it again against the converted release. A converted release needs
  cardvision 0.4.0rc2 or later, in Python and in the browser; older readers refuse it.
  [docs/release-files.md](docs/release-files.md#the-binary-bank-bankbin) has the format.

### Changed

- NOTICE says that its statements describe this repository and its own Riftbound release. A
  product built on this code for another game carries its own notice for that game's data; the
  Riot Games statements do not apply to it.
- `browser/` is type-checked with TypeScript 7.0.2 and tested with vitest 5.0.5. The runtime's
  JavaScript is built as before and does not change. A product that vendors the runtime and
  emits its declaration files with TypeScript 7 sets `rootDir` to `"src"` in that `tsc` run;
  without it, TypeScript 7 stops with error TS5011.

### Fixed

- The quickstart's steps for Windows install Node 24 (`nvm install 24`), the version the checks
  run on. `nvm install --lts` now installs Node 26, which does not start in a fresh Ubuntu 24.04
  under WSL: it needs `libatomic.so.1`, which that Ubuntu does not have.

### Security

- The training lock (`requirements-lock-train.txt`) pins filelock 4.2.4. The 4.1.0 it pinned
  before has six published advisories, all fixed in 4.2.1. Only the training environment
  installs filelock.

## [0.4.0rc2] - 2026-10-27

Second release candidate for 0.4.0. It adds a binary form of the bank, so a browser add-on can
ship a release whose files each stay under a store's 5 MiB limit on text files. Everything
0.4.0rc1 added is unchanged.

### Added

- `bank.bin`, a binary form of the bank, and `cardvision convert-release RELEASE --out DIR`,
  which writes a release with smaller files and the same values. The bank becomes `bank.bin`:
  the same fp16 bytes as the JSON bank's base64 text, after a JSON header that holds the bank's
  other fields and its card ids. The catalog is written as compact JSON. Both files get smaller,
  and the bank is no longer a text file, which a browser add-on store's 5 MiB limit on text
  files needs. The converted release has a new id and scores exactly as the original.
  Every reader of a release, `verify-release`, `infer --release`, `evaluate`, the other bank
  commands and the browser runtime, takes either form of the bank, and refuses a `bank.bin` of a
  format version it does not know. The JSON bank is unchanged and stays the default. A geometric
  index records the SHA-256 of the bank it serves, so build it again against the converted
  release. A converted release needs this version or later, in Python and in the browser;
  older readers refuse it. [docs/release-files.md](docs/release-files.md#the-binary-bank-bankbin)
  has the format.

## [0.4.0rc1] - 2026-10-27

First release candidate for 0.4.0. The geometric stage's index can take new cards without
changing what was there, so a page that keeps the index downloads only the new cards' shards.
Nothing in the public surface breaks, and the browser runtime behaves exactly as in 0.3.0. The
released models are unchanged: release `201478a00d6ef6ba`.

### Added

- `cardvision build-features --base OLD` and `pack-features --base MANIFEST` add new cards to the
  geometric stage's index without changing what was there. `build-features --base` copies the
  old index's cards unchanged and in order and takes keypoints only for the new cards, after
  them; over a bank extended with `build-bank --base` it writes the same bytes as a full build.
  `pack-features --base` keeps the old pack's shards byte for byte and puts the new cards in new
  shards named by content (`shard-<16 hex>.bin`), so a page that keeps the index downloads only
  the new shards. Both refuse an old index or pack built with other `features` settings or
  another OpenCV version. `build-features --base` also refuses an old card whose image changed or
  that the bank (or, without one, the catalog) no longer lists; `pack-features --base` also
  refuses a base pack whose shards are named by position. `pack-features --content-names` starts
  such a series, and `--manifest-name` lets successive manifests share one folder. The manifest
  format is unchanged (`schemaVersion` 1), and so is a pack made without the new flags.

### Changed

- NOTICE says that its statements describe this repository and its own Riftbound release. A
  product built on this code for another game carries its own notice for that game's data; the
  Riot Games statements do not apply to it.

### Security

- The training lock (`requirements-lock-train.txt`) pins filelock 4.2.4. The 4.1.0 it pinned
  before has six published advisories, all fixed in 4.2.1. Only the training environment
  installs filelock.

## [0.3.0] - 2026-10-26

The labeling tool handles cards seen at an angle and stacked cards, `make-composites` can draw
close-ups, and `cardvision next` checks the downloaded models. It is release candidate
0.3.0rc1, listed below it, unchanged. Nothing in the public surface breaks. The released models
are unchanged: release `201478a00d6ef6ba`.

### Added

- The labeling tool's Boxes pass labels a card seen at an angle: Shift+drag a corner of a box and
  its corners come free, so each one moves onto the card's own corner. `s` snaps them to the
  card's edges, and `e` makes the box a rectangle again. The card's top stays where it was. The
  manifest export writes such a box with the shape `quad`; every other box is written as
  before. The labeling guide no longer says to mark a steeply angled card ignore.
- `make-composites --closeups SHARE` draws that share of the scenes as close-ups: one large card,
  sometimes two, tilted 15 to 45 degrees toward the camera and filling 25 to 80 % of the frame's
  height, often with a glow around it, as in a digital client's summon or activation shot or a
  webcam close over a table. Each card's corners and homography are exact, and its `pose` gives
  the tilt. The manifest records the share and ranges under `parameters.closeups`, and `--check`
  checks that each close-up holds a positive face with a convex, clockwise quad. The default, 0,
  draws none: a run without the flag writes the same bytes as before, and with it the scenes
  that are not close-ups stay the same.
- `cardvision export detector --no-fp16-weights` writes and checks the float32 file only, with
  no half-precision copy (`<name>-fp16w.onnx`) and no parity check for one.
- `cardvision next --images DIR` takes the card images' folder from you, as `try --images` does,
  for art kept outside the game folder before a first `try`. It wins over `images/`, `art/` and
  the last `try`'s log, and the `try` line it prints carries the folder. `--json` gives
  `source: "argument"` for it. An empty value, `/`, the home folder or a folder holding the game
  folder is refused. When the folder is not the one the last `try` used, `next` says to run `try`
  again with `--overwrite`.
- The labeling tool's stacking view (`o`, or Options) shades the part of each box that no box
  above it covers and numbers its layer within its stack, to check a stack's order at a glance.
  Nothing it shows is saved.
- In the Boxes pass, `d` then an arrow adds a box of the same size and angle against that side of
  the selected box, for the next card of a stack or a row: only its far edge is left to fit.
- Copy, paste and duplicate (Cmd/Ctrl+C, V, D) take several selected boxes; a group keeps its
  spacing.

### Changed

- `cardvision next` checks the weights' size and SHA-256 against the table `fetch-weights` uses,
  instead of taking the files' presence for done. A file of the wrong size or contents is named
  in the check's `detail` and the step's `notes`. In a download of the release the next step is
  `cardvision fetch-weights DIR --overwrite`; in a folder with no released `release.json` it is a
  download into a new, empty folder, never `--overwrite`; a file that can't be read gets a step
  to check its permissions. A folder whose `release.json` is another JSON document with a
  `schemaVersion` is your own release folder and is not checked; a file missing from it is yours to
  copy in, and `fetch-weights` is never suggested into it or into a folder holding other files with
  the released names. Nothing is downloaded and about 7.7 MB are read, so it stays quick.
- The labeling tool's layer keys `.` and `,` move a box one layer up or down among the boxes it
  overlaps, rather than through every box in the frame. A turned box may run past the frame's
  edge, as a card cut off by the picture's edge does, within the range the export accepts.
- After you update the toolkit, a labeling page newer than the running `labeler/serve.py` says so
  and waits for you to restart the tool, rather than half working.
- [What we tried](docs/what-we-tried.md) has a section on finding a card's four corners with a
  model, and why both attempts were set aside.

### Fixed

- `cardvision next` no longer calls a partial or corrupted weights download done: a file of the
  wrong size or contents now reads `missing`, with the file named.
- The labeling tool's Boxes pass no longer lets a turn or a fit push a turned box's corner more
  than a whole frame outside the picture, where the export would have left the frame out: `r`,
  `R`, `w`, `W`, `e` and the turning knob stop with a word why and leave the box as it was. A box
  already past that limit can now be resized or turned back toward the picture; a change that
  puts a corner further out is still refused.

## [0.3.0rc1] - 2026-10-24

First release candidate for 0.3.0. The labeling tool handles cards seen at an angle and stacked
cards, `make-composites` can draw close-ups, and `cardvision next` checks the downloaded models.
Nothing in the public surface breaks. The released models are unchanged: release
`201478a00d6ef6ba`.

### Added

- The labeling tool's Boxes pass labels a card seen at an angle: Shift+drag a corner of a box and
  its corners come free, so each one moves onto the card's own corner. `s` snaps them to the
  card's edges, and `e` makes the box a rectangle again. The card's top stays where it was. The
  manifest export writes such a box with the shape `quad`; every other box is written as
  before. The labeling guide no longer says to mark a steeply angled card ignore.
- `make-composites --closeups SHARE` draws that share of the scenes as close-ups: one large card,
  sometimes two, tilted 15 to 45 degrees toward the camera and filling 25 to 80 % of the frame's
  height, often with a glow around it, as in a digital client's summon or activation shot or a
  webcam close over a table. Each card's corners and homography are exact, and its `pose` gives
  the tilt. The manifest records the share and ranges under `parameters.closeups`, and `--check`
  checks that each close-up holds a positive face with a convex, clockwise quad. The default, 0,
  draws none: a run without the flag writes the same bytes as before, and with it the scenes
  that are not close-ups stay the same.
- `cardvision export detector --no-fp16-weights` writes and checks the float32 file only, with
  no half-precision copy (`<name>-fp16w.onnx`) and no parity check for one.
- `cardvision next --images DIR` takes the card images' folder from you, as `try --images` does,
  for art kept outside the game folder before a first `try`. It wins over `images/`, `art/` and
  the last `try`'s log, and the `try` line it prints carries the folder. `--json` gives
  `source: "argument"` for it. An empty value, `/`, the home folder or a folder holding the game
  folder is refused. When the folder is not the one the last `try` used, `next` says to run `try`
  again with `--overwrite`.
- The labeling tool's stacking view (`o`, or Options) shades the part of each box that no box
  above it covers and numbers its layer within its stack, to check a stack's order at a glance.
  Nothing it shows is saved.
- In the Boxes pass, `d` then an arrow adds a box of the same size and angle against that side of
  the selected box, for the next card of a stack or a row: only its far edge is left to fit.
- Copy, paste and duplicate (Cmd/Ctrl+C, V, D) take several selected boxes; a group keeps its
  spacing.

### Changed

- `cardvision next` checks the weights' size and SHA-256 against the table `fetch-weights` uses,
  instead of taking the files' presence for done. A file of the wrong size or contents is named
  in the check's `detail` and the step's `notes`. In a download of the release the next step is
  `cardvision fetch-weights DIR --overwrite`; in a folder with no released `release.json` it is a
  download into a new, empty folder, never `--overwrite`; a file that can't be read gets a step
  to check its permissions. A folder whose `release.json` is another JSON document with a
  `schemaVersion` is your own release folder and is not checked; a file missing from it is yours to
  copy in, and `fetch-weights` is never suggested into it or into a folder holding other files with
  the released names. Nothing is downloaded and about 7.7 MB are read, so it stays quick.
- The labeling tool's layer keys `.` and `,` move a box one layer up or down among the boxes it
  overlaps, rather than through every box in the frame. A turned box may run past the frame's
  edge, as a card cut off by the picture's edge does, within the range the export accepts.
- After you update the toolkit, a labeling page newer than the running `labeler/serve.py` says so
  and waits for you to restart the tool, rather than half working.
- [What we tried](docs/what-we-tried.md) has a section on finding a card's four corners with a
  model, and why both attempts were set aside.

### Fixed

- `cardvision next` no longer calls a partial or corrupted weights download done: a file of the
  wrong size or contents now reads `missing`, with the file named.
- The labeling tool's Boxes pass no longer lets a turn or a fit push a turned box's corner more
  than a whole frame outside the picture, where the export would have left the frame out: `r`,
  `R`, `w`, `W`, `e` and the turning knob stop with a word why and leave the box as it was. A box
  already past that limit can now be resized or turned back toward the picture; a change that
  puts a corner further out is still refused.

## [0.2.0] - 2026-10-24

The newcomer release: try the toolkit on your own game in one command, ask it for the next step,
and label with a guide. It collects release candidates 0.2.0rc1 to 0.2.0rc4, listed below it.
The released models are unchanged: the v0.1.0 files, release `201478a00d6ef6ba`.

### Added

- `cardvision try CARDS --images DIR --video FILE`: the steps of the your-game guide in one command
  (import, image check, bank, release folder, `infer`), ending in a `report.html` with the outcome,
  the contact sheet, the annotated frames and the line that opens the demo page (with `npm ci`
  first when `browser/node_modules` is missing). A `No image:` line before the verdict, and a list
  in the report, name the cards in your list that have no image.
- `cardvision next [GAME]`: looks at the game folder, the weights folder and the last `try` run,
  and says what is done and the one next step, with the exact command, the doc to read, the
  playbook for a coding agent, and a `STOP:` line when the step needs the person. `--json` prints
  the same as a stable object. It only reads.
- `cardvision fetch-weights DIR`: download the released model files, check each one's size and
  SHA-256 against the pins, resume, and finish with `verify-release`; `--list` makes no request.
- `cardvision import-catalog`: write a catalog from a CSV, TSV or JSON card list, recognizing
  common header names without `--map`; images are downloaded only with `--download`.
- `cardvision check-catalog`: load a catalog and report its card count, cards without art,
  identity rule and game.
- `cardvision make-composites --card-size WxH`: the card size in millimeters (default `63x88`),
  recorded in the manifest as `parameters.cardAspect`.
- A per-card `extra` object in the catalog, kept as given and read by nothing.
- The Riftbound catalog declares three facets, Domain, Energy and Set, so the labeling tool's
  Names pass filters by them; the labeling tool says when a catalog declares none.
- Newcomer documentation: a start-here page, a guide for your own game, the guide split into
  train, measure and extension pages, and [How to label](docs/labeling.md) with pictures of real
  labeled frames.
- `CHANGELOG.md`, `RELEASING.md` and `docs/stability.md`; a monthly grouped Dependabot update.

### Changed

- `AGENTS.md` is a short router (start with `cardvision next`, one playbook per job, when to stop
  and ask the person); the step-by-step tiers moved into `playbooks/`.
- The quickstart and the setup playbook check `python3 --version` first and say what to do when it
  is older than 3.11.
- `cardvision` with no arguments, and the end of `--help`, list the commands in groups.
- `composites`: a generated folder's manifest that is not a JSON object, or not valid JSON, is
  reported as an error naming the file.
- Runs of `make-composites` without `--card-size` lay out the same scenes as 0.1.0; Pillow 13.0.0
  changes a few pixels of a few composites, which is harmless for training.
- CI runs the Python tests on every core with pytest-xdist; the sign-off check skips commits
  authored by Dependabot.

### Security

- Pillow 13.0.0, which fixes flaws in reading JPEG, TIFF, GIF, EPS and PDF files, is pinned in
  both lock files for every supported Python.

### Removed

- **Breaking:** Python 3.10 is no longer supported; use 3.11 or 3.12. `requires-python` is now
  `>=3.11`. To migrate, create a new virtual environment with Python 3.11 or 3.12 and reinstall.
  On Windows, use Ubuntu 24.04 under WSL (22.04 has Python 3.10).

### Fixed

- `games/riftbound/catalog.json` holds the same cards as the released models' catalog: 20 cards
  it lacked, most of them from Radiance, and the English names of RAD-053, RAD-078 and RAD-123.
- `import-catalog` refuses an id that holds a space, and an import in which none of the listed
  images is found, naming a path it looked for; nothing is written.
- `build-bank` and `build-release` name `--overwrite` when they refuse to replace a different file.
- The demo finds an image whose path has a folder (`HD/x.jpg`), and a video it cannot open gets
  the `ffmpeg` command that converts it to H.264.

## [0.2.0rc4] - 2026-10-22

Fourth release candidate for 0.2.0. The Riftbound catalog gets the released models' cards and
the labeling tool's filters. The released models are unchanged: release `201478a00d6ef6ba`.

### Added

- The Riftbound catalog (`games/riftbound/catalog.json`) declares three facets, Domain, Energy
  and Set, so the labeling tool's Names pass filters by them. The labeling tool says when a
  catalog declares no facets, and where to read how to add them.

### Fixed

- `games/riftbound/catalog.json` now holds the same cards as the released models' `catalog.json`
  (release `201478a00d6ef6ba`): 20 cards it lacked, most of them from Radiance, and the English
  names of RAD-053, RAD-078 and RAD-123, which it had under their Chinese preview names. Labels
  can now name those cards.

## [0.2.0rc3] - 2026-10-22

Third release candidate for 0.2.0. It adds `cardvision next`, a short `AGENTS.md` with one
playbook per job, and a labeling guide. The released models are unchanged: release
`201478a00d6ef6ba`.

### Added

- `cardvision next [GAME]`: looks at the game folder, the weights folder and the last `try` run,
  and says what is done and the one next step, with the exact command, the doc to read, the
  playbook for a coding agent, and a `STOP:` line when the step needs the person (a download,
  their own files, a choice, money or time). `--json` prints the same as a stable object. It
  only reads.
- [How to label](docs/labeling.md): what gets a box and which kind, by one rule (about half or
  more hidden → an ignore box on the visible part), with the cases that make people hesitate and
  links to pictures of real labeled frames. It replaces the rules section of
  `labeler/FORMAT.md`.

### Changed

- `AGENTS.md` is a short router (start with `cardvision next`, one playbook per job, when to stop
  and ask the person). Its step-by-step tiers moved into `playbooks/`: `setup.md`,
  `try-my-game.md`, `make-extension.md`, `train.md` and `measure.md`. A test keeps the agent
  files short and checks that every command and flag they show exists.

## [0.2.0rc2] - 2026-10-21

Second release candidate for 0.2.0, with fixes from the first one's soak. The released models are
unchanged: release `201478a00d6ef6ba`.

### Fixed

- `cardvision try` says when cards in your list have no image: a `No image:` line before the
  verdict, and a list in the report. It tells cards that can't be named (no printing of them has an
  image) from printings with no image of their own (named only where they look like another
  printing). Before, only `import-report.txt` and `try.log` said so.
- From a newcomer's run of the docs: start-here.md says how to write a card list with another name
  and where images go when the image column names a folder; the import's "none of the images"
  error also offers moving the images; the report says the demo runs until Control-C.
- The quickstart and AGENTS.md check `python3 --version` first and say what to do when it is older
  than 3.11 (a Mac with an older python.org installer, for one).
- The 0.2.0rc1 notes said runs of `make-composites` without `--card-size` write the same files as
  0.1.0. They lay out the same scenes; Pillow 13.0.0 changes a few pixels of a few composites.

## [0.2.0rc1] - 2026-10-21

Release candidate for 0.2.0. The released models are unchanged: the v0.1.0 files, release
`201478a00d6ef6ba`.

### Added

- `cardvision make-composites --card-size WxH`: the card size in millimeters (default `63x88`),
  which sets the shape of the layouts, generated backs and card-shaped distractors; the manifest
  records it as `parameters.cardAspect`, and the label check reads it from there. Without the
  flag, a run lays out the same scenes as before with the same library versions. Pillow 13.0.0
  (pinned for every supported Python, see Security) resizes images slightly differently, so a few
  pixels of a few composites differ from 0.1.0's with Pillow 12.3.0, which is harmless for
  training.
- `cardvision try CARDS --images DIR --video FILE`: the steps of the your-game guide in one command
  (import, image check, bank, release folder, `infer`), ending in a `report.html` with the outcome,
  the contact sheet, the annotated frames and the line that opens the demo page (with `npm ci`
  first when `browser/node_modules` is missing).
- `cardvision fetch-weights DIR`: download the released model files, check each one's size and
  SHA-256 against the pins, resume, and finish with `verify-release`; `--list` makes no request.
  An empty DIR, or one inside the repository, is refused.
- `cardvision import-catalog`: write a catalog from a CSV, TSV or JSON card list, with
  `--overwrite` and `--delimiter`; images are downloaded only with `--download`.
- `cardvision check-catalog`: load a catalog and report its card count, cards without art,
  identity rule and game.
- `import-catalog` recognizes more header names without `--map` (such as `Card No.`, `Set Code`,
  `Card #`, `Card Title`, `Picture`); when several match a field, the first in order wins and the report
  names the others.
- A per-card `extra` object in the catalog, kept as given and read by nothing.
- Newcomer documentation: a start-here page, a guide for your own game, and the guide split into
  train, measure and extension pages.
- `CHANGELOG.md`, `RELEASING.md` and `docs/stability.md`; a monthly grouped Dependabot update.

### Changed

- `composites`: a generated folder's manifest that is not a JSON object, or not valid JSON, is
  reported as an error naming the file.
- `cardvision` with no arguments, and the end of `--help`, list the commands in groups.
- CI runs the Python tests on every core with pytest-xdist.
- The sign-off check skips commits authored by Dependabot.

### Security

- Pillow 13.0.0, which fixes flaws in reading JPEG, TIFF, GIF, EPS and PDF files, is now pinned
  in both lock files for every supported Python.

### Removed

- **Breaking:** Python 3.10 is no longer supported; use 3.11 or 3.12. `requires-python` is now
  `>=3.11`. Python 3.10 reaches end of life in October 2026, and Pillow's security fix needs 3.11.
  To migrate, create a new virtual environment with Python 3.11 or 3.12 and reinstall.
  On Windows, use Ubuntu 24.04 under WSL (22.04 has Python 3.10).

### Fixed

- `import-catalog` refuses an id that holds a space, and an import in which none of the listed
  images is found, naming a path it looked for; nothing is written.
- `build-bank` and `build-release` name `--overwrite` when they refuse to replace a different file.
- The demo finds an image whose path has a folder (`HD/x.jpg`), and a video it cannot open gets
  the `ffmpeg` command that converts it to H.264.

## [0.1.0] - 2026-10-19

Initial public release.

- The `cardvision` command-line tools: catalog, bank and release-document building, inference,
  training, evaluation and label-manifest tools.
- The released detector and recognizer (ONNX), the bank, the identity groups, the catalog and the
  accept rule, pinned by one release document (release `201478a00d6ef6ba`).
- The browser runtime, the labeling tool and a hosted demo.
- Apache-2.0 code and weights, CC BY 4.0 labels.

[Unreleased]: https://github.com/ryangswe/tabletopcv/compare/v0.21.0...HEAD
[0.21.0]: https://github.com/ryangswe/tabletopcv/compare/v0.20.0...v0.21.0
[0.20.0]: https://github.com/ryangswe/riftsight-vision/compare/v0.19.0...v0.20.0
[0.19.0]: https://github.com/ryangswe/riftsight-vision/compare/v0.18.1...v0.19.0
[0.18.1]: https://github.com/ryangswe/riftsight-vision/compare/v0.18.0...v0.18.1
[0.18.0]: https://github.com/ryangswe/riftsight-vision/compare/v0.17.0...v0.18.0
[0.17.0]: https://github.com/ryangswe/riftsight-vision/compare/v0.16.1...v0.17.0
[0.16.1]: https://github.com/ryangswe/riftsight-vision/compare/v0.16.0...v0.16.1
[0.16.0]: https://github.com/ryangswe/riftsight-vision/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/ryangswe/riftsight-vision/compare/v0.14.1...v0.15.0
[0.15.0rc1]: https://github.com/ryangswe/riftsight-vision/compare/v0.14.1...v0.15.0rc1
[0.14.1]: https://github.com/ryangswe/riftsight-vision/compare/v0.14.0...v0.14.1
[0.14.0]: https://github.com/ryangswe/riftsight-vision/compare/v0.13.0...v0.14.0
[0.14.0rc2]: https://github.com/ryangswe/riftsight-vision/compare/v0.14.0rc1...v0.14.0rc2
[0.14.0rc1]: https://github.com/ryangswe/riftsight-vision/compare/v0.13.0...v0.14.0rc1
[0.13.0]: https://github.com/ryangswe/riftsight-vision/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/ryangswe/riftsight-vision/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/ryangswe/riftsight-vision/compare/v0.10.1...v0.11.0
[0.10.1]: https://github.com/ryangswe/riftsight-vision/compare/v0.10.0...v0.10.1
[0.10.0]: https://github.com/ryangswe/riftsight-vision/compare/v0.9.1...v0.10.0
[0.10.0rc1]: https://github.com/ryangswe/riftsight-vision/compare/v0.9.1...v0.10.0rc1
[0.9.1]: https://github.com/ryangswe/riftsight-vision/compare/v0.9.0...v0.9.1
[0.9.0]: https://github.com/ryangswe/riftsight-vision/compare/v0.8.0...v0.9.0
[0.9.0rc4]: https://github.com/ryangswe/riftsight-vision/compare/v0.9.0rc3...v0.9.0rc4
[0.9.0rc3]: https://github.com/ryangswe/riftsight-vision/compare/v0.9.0rc2...v0.9.0rc3
[0.9.0rc2]: https://github.com/ryangswe/riftsight-vision/compare/v0.9.0rc1...v0.9.0rc2
[0.9.0rc1]: https://github.com/ryangswe/riftsight-vision/compare/v0.8.0...v0.9.0rc1
[0.8.0]: https://github.com/ryangswe/riftsight-vision/compare/v0.7.0...v0.8.0
[0.8.0rc1]: https://github.com/ryangswe/riftsight-vision/compare/v0.7.0...v0.8.0rc1
[0.7.0]: https://github.com/ryangswe/riftsight-vision/compare/v0.6.2...v0.7.0
[0.7.0rc2]: https://github.com/ryangswe/riftsight-vision/compare/v0.7.0rc1...v0.7.0rc2
[0.7.0rc1]: https://github.com/ryangswe/riftsight-vision/compare/v0.6.2...v0.7.0rc1
[0.6.2]: https://github.com/ryangswe/riftsight-vision/compare/v0.6.1...v0.6.2
[0.6.1]: https://github.com/ryangswe/riftsight-vision/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/ryangswe/riftsight-vision/compare/v0.5.1...v0.6.0
[0.6.0rc2]: https://github.com/ryangswe/riftsight-vision/compare/v0.6.0rc1...v0.6.0rc2
[0.6.0rc1]: https://github.com/ryangswe/riftsight-vision/compare/v0.5.1...v0.6.0rc1
[0.5.1]: https://github.com/ryangswe/riftsight-vision/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/ryangswe/riftsight-vision/compare/v0.4.0...v0.5.0
[0.5.0rc2]: https://github.com/ryangswe/riftsight-vision/compare/v0.5.0rc1...v0.5.0rc2
[0.5.0rc1]: https://github.com/ryangswe/riftsight-vision/compare/v0.4.0...v0.5.0rc1
[0.4.0]: https://github.com/ryangswe/riftsight-vision/compare/v0.3.0...v0.4.0
[0.4.0rc2]: https://github.com/ryangswe/riftsight-vision/compare/v0.4.0rc1...v0.4.0rc2
[0.4.0rc1]: https://github.com/ryangswe/riftsight-vision/compare/v0.3.0...v0.4.0rc1
[0.3.0]: https://github.com/ryangswe/riftsight-vision/compare/v0.2.0...v0.3.0
[0.3.0rc1]: https://github.com/ryangswe/riftsight-vision/compare/v0.2.0...v0.3.0rc1
[0.2.0]: https://github.com/ryangswe/riftsight-vision/compare/v0.1.0...v0.2.0
[0.2.0rc4]: https://github.com/ryangswe/riftsight-vision/compare/v0.2.0rc3...v0.2.0rc4
[0.2.0rc3]: https://github.com/ryangswe/riftsight-vision/compare/v0.2.0rc2...v0.2.0rc3
[0.2.0rc2]: https://github.com/ryangswe/riftsight-vision/compare/v0.2.0rc1...v0.2.0rc2
[0.2.0rc1]: https://github.com/ryangswe/riftsight-vision/compare/v0.1.0...v0.2.0rc1
[0.1.0]: https://github.com/ryangswe/riftsight-vision/releases/tag/v0.1.0
