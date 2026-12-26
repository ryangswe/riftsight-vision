<!-- SPDX-License-Identifier: Apache-2.0 -->

# Stability

What you can build on, what may change, and how you'll hear about it.

## What is kept stable

These are the public surface: changed only as [versioning](#versioning) and
[deprecation](#deprecation) below describe.

- **The `cardvision` commands, their flags and their exit codes** (`next`, `try` and
  `fetch-weights` from v0.2.0): `next`, `try`, `fetch-weights`, `import-catalog`,
  `check-catalog`, `check-bank-art`, `build-bank`, `infer`, `build-release`, `verify-release`,
  `convert-release`, `make-composites`, `fetch-textures`, `train-recognizer`, `train-detector`,
  `export`, `evaluate`, `calibrate`, `check-refresh`, `build-features`, `pack-features`,
  `validate-manifest`, `fetch`, `record-reachable` and `assign-roles`. `cdn`, `refresh`,
  `build-spatial` and `pack` are [experimental](#experimental) and not part of this promise. Report text meant for
  people may be reworded; the object `next --json` prints keeps its fields and ids, and changes
  its `schemaVersion` when its shape changes.
- **The files a release is made of:**
  - the release document (`release.json`);
  - the bank, as JSON or in its binary form (`bank.bin`, format version 1, in
    [release-files.md](release-files.md#the-binary-bank-bankbin));
  - the identity groups;
  - the geometric index;
  - the catalog.
  Each one that carries a `schemaVersion` changes it when its format changes, and the release
  document's readers (Python and browser) refuse a version they do not know rather than guess.
  `bank.bin` carries its format version in its eighth byte, under the same rule.
- **The label manifest format,** `data/manifest.schema.json`.
- **The browser runtime's exports:**
  - From `browser/src/index.ts`: `loadRelease`, `createSession`, `analyzeFrame`, `recognizeImage`,
    `hoverAt`, `toFrameEvidence` (`FrameEvidenceV1`) and the types they use.
  - From `@tabletopcv/core` (`browser/src/core-entry.ts`) and `@tabletopcv/core/wasm`: the lean
    standalone core (`loadRelease`, `loadSpatial`, `analyzeFrame`, `recognizeImage`, `Pipeline`,
    `hoverAt`, `toFrameEvidence`, `EmbeddingRecognizer`, `CardAppearanceScanner`, `scanVideo`,
    `TileMadGate`, `CropDiffCache`, `configureOrt`, `parseRelease`, Pack v1 validators
    `validatePackManifest` / `validatePackCatalog` / `validatePackBankBytes` /
    `validatePackSpatialBytes` / `selectPackBank` / `packOrigins` / `matchStreamTitle` /
    `fetchVerifiedPackBytes`, and their types). Experimental primitives live
    under `@tabletopcv/core/experimental` and unstable low-level helpers under
    `@tabletopcv/core/internal`.
- **The released models of a given release id.** A model release (for example `201478a00d6ef6ba`)
  never changes once published: new weights get a new release id, checked by `verify-release`.

## Experimental

These are the tools a product uses to run its own browser extension and keep it current: they
run a session across the extension's two frames, publish a release, its settings file and card
pictures to a host of its own, and judge a card-data refresh. They are new, and **may change in
a minor release** (0.X.0), not only at 1.0. The changelog names each change.
- **The session modules an extension vendors:** the exports of `dist/compute-session.js`
  (`browser/src/compute-session.ts`) and `dist/page-capture.js`
  (`browser/src/page-capture-entry.ts`), neither part of `browser/src/index.ts`, and the
  two-frame contract they implement, [extension-session.md](extension-session.md): its messages,
  their field limits and the tag rule. Among those exports: `SessionCore` (with `workerStopped`
  and `reloading`, and the optional `rate` of its `pointer` and `presented`),
  `SessionCoreDeps.mediaTimeNow`, `SessionCoreDeps.playbackRate`, `createWorkerSession`,
  `WorkerSessionEnv.mediaTimeNow`, `WorkerSessionEnv.playbackRate`, `startComputeFrame` and its types (`ComputeFrameEnv`,
  `ComputeFrame`, `ComputeFrameWindow`), `DRIVER_TICK_MS`, `computeProtocol`, `MAX_FRAME_SIDE`,
  `MAX_OTHER_BOXES`, `MAX_REASON_LENGTH`, `MAX_TEXT_LENGTH`, `MIN_PLAYBACK_RATE`,
  `MAX_PLAYBACK_RATE`, the messages' optional `rate` field, `grabFrame` with the `GrabDeps`
  options `requireConnected` and `maxSide`, `watchVideo`, `captureAllowed` with `MAX_REST_MS` and
  `GateLimits.restMs`, `slowStartAllowed` with `SLOW_START_GRANT_MS` and `SLOW_START_RETRY_MS`, `createCaptureControl` and its types (`CaptureControlOptions`,
  `CaptureControl`, `CaptureProblem`), its refusal reasons (`NOT_POINTING`, `CAPTURE_PENDING`,
  `PICTURE_CHANGED`), `fromExtensionFrame`,
  `acceptComputeOut`, `postWithTransfer`, `PROTOCOL_VERSION`, and `ComputeFrame.instance`.
  Also experimental,
  in the modules behind them: `withinMaxAge` (`frame-scheduler.ts`) and `progressUpdate`
  (`session-core.ts`).
- **The shared hover host:** `dist/host-content.js`, `dist/host-compute.js` and
  `dist/host-settings.js` (`browser/src/host/`, built from `content-entry.ts`, `compute-entry.ts`
  and `settings-entry.ts`), their exports and declarations (the view adapter and its `ViewFrame`,
  `ProductConfig`, `HostContentEnv`, `HostComputeEnv`, `Switches`, `SettingsCore` and the rest), the
  vendor options `--host` and `--harness` and the files they add, `dist/node/realm-check.mjs`
  (its arguments and exit codes), and the browser test harness (`browser/harness/`: the
  `--product` module fields, `expectedFail`, `unsupported` and the check list) with
  `browser/fixture-extension/`. [extension-session.md](extension-session.md#the-shared-hover-host)
  is the guide. They are not covered by the stability promise until this page names them otherwise.
- **The remote-release module:** the exports of `browser/src/remote/`, built to
  `dist/remote-release.js` (not part of `browser/src/index.ts`), and the settings contract it
  implements, [remote-releases.md](remote-releases.md) (including optional `releases[]` version-
  and `requiresWebGpu`-targeted pointers).
- **The Node tools** `dist/node/verify-release.mjs`, `dist/node/package-zip.mjs`,
  `dist/node/store-upload.mjs` and `dist/node/release-decide.mjs`: their arguments, their output and their exit codes; and the
  store-upload files (`store/store.config.json`, `store/permissions.json`,
  `store/lint-baseline.json`, the release files) and
  the workflow templates ([store-uploads.md](store-uploads.md)).
- **`cardvision cdn`**, its subcommands and flags, and the format of `cdn.config.json`
  ([cdn.md](cdn.md)).
- **`cardvision refresh`**, its steps and flags, and the rule schema `refresh-rule/1`
  ([refresh-rule-template.md](refresh-rule-template.md)).
- **`cardvision build-spatial`**, the binary spatial-patch index (`spatial.bin`, magic `CVSPAT\0\x01`
  and multi-scale `CVSPAT\0\x02` with ViT `patch_tokens` and optional visibility masks),
  `LazyRangeSpatialIndex`, `loadSpatial`, `remote/spatial.ts`, `ProductConfig.capabilities.{spatialStage,focusOnly}`,
  `SPATIAL_OPTIONS`, `FOCUS_ONLY_OPTIONS`, and the browser `SpatialStage` / `parseSpatialIndex` / `Pipeline.setSpatial` API.
- **`tabletopcv pack`** (`build` and `verify`), and the portable Game Pack v1 manifest schema
  (`tabletopcv-pack.json`, [pack-spec.md](pack-spec.md)).
- **4-corner quad detector contract (`13 + C` rows under `arm: "yolox"`):** optional `cls_hand`,
  `nms.polygon: true`, pure-NumPy/TS Polygon NMS and projective homography rectification
  (`cardvision/detect/quad.py`, `browser/src/detector/quad.ts`), `dinov2_224` preprocessing,
  weight-only `int8w` ONNX conversion (`convert-release --weights int8w`), and canonical artwork
  deduplication (`build-bank --dedupe-canonical`).
- **Layer-2 persistent tabletop `BoardGraph`:** opt-in `cardvision/infer/board_graph.py`,
  `@tabletopcv/core/experimental` `BoardGraph` (`DETECTOR_HAND_CLASS`, `ZonePrior`,
  `setDecklistPrior`, `setZonePriors`, `consolidateBidirectional`, `solveGatedAssignment`), and
  `cardvision infer --board-graph` / `--bidirectional` / `--board-decklist` /
  `--board-zone-priors` / `--inspect-out`.
- **`@tabletopcv/core/experimental` and `@tabletopcv/core/internal`:** experimental Layer-2 /
  Spatial / Quad primitives (`@tabletopcv/core/experimental`) and unstable low-level codecs and
  preprocessing helpers (`@tabletopcv/core/internal`).
- **Optional `release.json` `calibration` block and `detector.decode.handThreshold`:** calibrated
  operating-point metadata (`tau`, `delta`, `minRawScore`, `handThreshold`) carried alongside
  existing releases without altering legacy release IDs.

A product vendors the session modules, the remote-release module and the Node tools with the
runtime ([extension.md](extension.md#the-maintenance-kit)), so a version it has vendored keeps
working until the product updates it. `cardvision cdn` and `cardvision refresh` come with the installed
`cardvision` package: pin its version to keep their behavior.

## What may change

Everything else may change in any release:
- Python module internals;
- names inside a work folder;
- the demo page's layout;
- the training recipes' defaults.

## Versioning

- **Before 1.0, a minor version (0.X.0) may break the public surface.** When it does,
  [CHANGELOG.md](../CHANGELOG.md) names each break and how to migrate.
- **A patch version (0.x.Y) never breaks it.**
- **Releases come in batches.** Changes collect on `main` and go out together when they add up to
  something worth installing. A minor version is first tagged as a release candidate (for example
  `v0.2.0rc1`) only when it breaks the public surface or changes behavior you rely on.
  [RELEASING.md](../RELEASING.md) has the steps.
- **Pin a version** (`pip install cardvision==X.Y.Z`, `pip install` from a tag or a commit, or a
  release's files by its release id) if you build on this, and read the changelog before you move.

## Deprecation

Before anything in the public surface is removed or changed incompatibly:
- it keeps working, with a warning, for at least one minor release;
- the changelog's Deprecated section names it, with what to use instead.

Security fixes are the exception: they ship as soon as they are ready, and the changelog says
what changed.

## Supported versions

- **Python: 3.11, 3.12, 3.13 and 3.14.** CI tests each one on every pull request, with the pinned
  versions in the lock files. A supported version is one CI tests; others may work but are not
  promised.
  - **A new Python version joins** once the pinned NumPy and ONNX Runtime publish builds for it and
    the tests pass on it. Python 3.14 joined with NumPy 2.3.2 (for every version) and ONNX Runtime
    1.24.1, the first release with builds for it; 3.11 to 3.13 keep ONNX Runtime 1.23.2. The
    browser runtime's agreement check passed with 1.23.2 on 3.11 to 3.13 and with 1.24.1 on 3.14.
    ONNX Runtime 1.24.1 has one macOS build, for Apple silicon on macOS 14 or later, so on 3.14 a
    Mac needs that. A newer ONNX Runtime changes what the browser runtime is measured against, so
    moving to one is its own change.
  - **A version leaves** when it reaches its end of life upstream (3.11 in October 2027), or
    earlier only when a security fix needs a newer one. The changelog's Deprecated section names it
    at least one release before the release that drops it. Python 3.10 left in v0.2.0.
- **Dependencies:** the lower bounds in `pyproject.toml` are the oldest versions supported, and
  the lock files pin the versions CI tests. Raising a lower bound is a change the changelog names.
- **Browsers:** the browser runtime has been run in Chrome and Firefox (see
  [browser/README.md](../browser/README.md)). It uses WebGPU where the browser offers it and
  WebAssembly otherwise. Other browsers may work but are not checked.
- **Operating systems:** CI runs on Linux and on Windows through WSL 2 (Ubuntu); the docs are
  written and checked on macOS.

## Who maintains it

One person maintains this project.
- Security reports: [SECURITY.md](../SECURITY.md) promises an answer within 7 days.
- Other questions: [SUPPORT.md](../SUPPORT.md).

A fix may take longer than the answer.
