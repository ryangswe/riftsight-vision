<!-- SPDX-License-Identifier: Apache-2.0 -->

<p align="center">
  <img src=".github/banner.svg" width="100%" alt="TabletopCV: open universal card recognition for tabletop gameplay video">
</p>

<p align="center">
  <a href="https://github.com/ryangswe/tabletopcv/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/ryangswe/tabletopcv?label=release&color=7c3aed&labelColor=2b2540"></a>
  <a href="https://github.com/ryangswe/tabletopcv/actions/workflows/tests.yml"><img alt="Tests" src="https://img.shields.io/github/actions/workflow/status/ryangswe/tabletopcv/tests.yml?branch=main&label=tests&labelColor=2b2540"></a>
  <a href="https://github.com/ryangswe/tabletopcv/actions/workflows/browser.yml"><img alt="Browser runtime tests" src="https://img.shields.io/github/actions/workflow/status/ryangswe/tabletopcv/browser.yml?branch=main&label=browser%20runtime&labelColor=2b2540"></a>
  <a href="LICENSE"><img alt="Code and weights: Apache-2.0" src="https://img.shields.io/badge/code-Apache--2.0-3b82f6?labelColor=2b2540"></a>
  <a href="LICENSE-DATA"><img alt="Labels: CC BY 4.0" src="https://img.shields.io/badge/labels-CC%20BY%204.0-0ea5e9?labelColor=2b2540"></a>
  <a href="docs/stability.md#supported-versions"><img alt="Python 3.11 to 3.14" src="https://img.shields.io/badge/python-3.11%20%7C%203.12%20%7C%203.13%20%7C%203.14-a78bfa?logo=python&logoColor=white&labelColor=2b2540"></a>
  <a href="https://scorecard.dev/viewer/?uri=github.com/ryangswe/tabletopcv"><img alt="OpenSSF Scorecard" src="https://api.scorecard.dev/projects/github.com/ryangswe/tabletopcv/badge"></a>
  <a href="https://tabletop.cv"><img alt="Demo: try it in your browser" src="https://img.shields.io/badge/demo-try%20it%20in%20your%20browser-c026d3?labelColor=2b2540"></a>
</p>

# TabletopCV

**Universal zero-shot trading-card vision for browsers, OBS overlays, VOD indexers, and Python.**
Bring only your game's card images — no GPU, no game-specific training, and no server required to
try a new TCG. Runs locally in browsers (WebGPU + CPU WebAssembly via `@tabletopcv/core`) and in
Python (`tabletopcv` / `cardvision`). Apache-2.0 code and weights.

*(Formerly `riftsight-vision` / `cardvision`. The `cardvision` Python module and CLI command remain
fully supported aliases.)*

**What's inside (`v0.20.0` universal weights, ~33.4 MB total):**

- **`yolox_s_quad_v3_960x544-int8w.onnx`** (9.1 MB) & **`yolox_nano_quad_v3_640x384-fp16w.onnx`** (1.9 MB) — 4-corner quad card & hand detectors with Polygon NMS and projective homography rectification.
- **`universal_dinov2_s_spatial.onnx`** (22.3 MB) — DINOv2-Small dual-output recognizer (`int8w`) producing a global embedding plus `16×16` spatial patch tokens for single-pass occlusion & glare verification (`spatial.bin` v2, zero OpenCV).
- **`@tabletopcv/core`** — standalone browser / Web Worker / Node.js SDK (`loadRelease`, `loadSpatial`, `hoverAt`, `CardAppearanceScanner`, `scanVideo`, `FrameEvidenceV1`, plus `@tabletopcv/core/experimental` `BoardGraph` persistent tabletop tracker).

**It reads cards. It cannot draw them.** This is recognition, not image generation.

**Try it with nothing to install:** <https://tabletop.cv>. Hover the toy game's example table,
drop a screenshot or video of a match, or pick **Your game (files on this computer)** to load a
release folder you built with `tabletopcv try`. Everything runs locally in your browser.

- **New here?** [docs/start-here.md](docs/start-here.md) picks the right page for you.
- **Have a card list and images?** [docs/your-game.md](docs/your-game.md): three lines to card names on your video.
- **Building a web app, OBS overlay, or VOD tool?** See [Starter recipes](#starter-recipes) and [docs/stability.md](docs/stability.md).
- **Prefer to watch?** [Six walkthrough videos](https://www.youtube.com/playlist?list=PLMxsDo8Cxri0) follow the steps on the toy game.

## Measured zero-shot accuracy (`v0.20.0` universal weights)

All figures below use **1-view clean card art banks** with **zero real gameplay video labels**
during training:

| Game | Bank size | Training data for this game | Real footage Top-1 | Rec@≤1 % WL | Notes |
| --- | ---: | --- | ---: | ---: | --- |
| **Pokémon** *(unseen 4th TCG)* | 21,413 cards | **0 %** (zero-shot) | **68.1 %** | **61.8 %** | 335 pos frames across 27 clips; **21/27 (77.8 %)** clip locks, **0** wrong, **0** cross-game FP; `51.0 %` Top-1 / `37.0 %` Rec@≤1 % WL at 50 % occlusion (`1.85×` vs an in-domain oracle) |
| **Riftbound** | 1,534 cards | Digital art only (0 video labels) | **96.4 %** AABB / **89.2 %** OBB | **94.1 %** AABB / **85.3 %** OBB | `n=307`; `93.2 %` @ 0 % WL; 50 % physical occlusion: `52.5 %` (`59.4 %` w/ soft deck prior) |
| **One Piece** | 5,324 cards | Digital art only (0 video labels) | **97.8 %** AABB / **93.3 %** OBB | **97.2 %** AABB / **92.2 %** OBB | `n=179`; `96.1 %` @ 0 % WL; 50 % physical occlusion: `67.0 %` (`77.6 %` w/ soft prior) |
| **Yu-Gi-Oh!** | 14,639 cards | Digital art only (0 video labels) | **78.4 %** OBB | **70.7 %** OBB | `n=222`; 50 % physical occlusion: `28.0 %` (`41.4 %` w/ soft prior) |

Across all five real-world Pokémon stress conditions (`raw_sleeved` 74.5 %, `toploader` 33.8 %,
`slab` 100.0 %, `glare_tilted` 50.0 %, `fingers` 75.3 %), the single universal `v0.20.0` model
matched or outperformed a Pokémon-only in-domain oracle (`pokemon-g05`, 12-view bank). For the
legacy `v0.1.0` Riftbound-specific release (`201478a00d6ef6ba`), see
[docs/model-card.md](docs/model-card.md#evaluation).

## Install

**Python CLI & tooling** (Python 3.11, 3.12, 3.13 or 3.14):

```bash
python -m pip install tabletopcv
```

This installs both `tabletopcv` and `cardvision` commands (`import cardvision` stays unchanged).
Pass `"tabletopcv[video]"` to include OpenCV for video decoding. The toy walkthrough, starter
recipes, and `browser/` live in this repository checkout rather than the wheel.

**Browser / Web Worker / Node.js SDK (`@tabletopcv/core`):**

```bash
npm install @tabletopcv/core
```

Three-tier stability surface ([browser/CORE_README.md](browser/CORE_README.md),
[docs/stability.md](docs/stability.md)):
- `@tabletopcv/core` & `@tabletopcv/core/wasm` — stable public API (`loadRelease`, `loadSpatial`,
  `analyzeFrame`, `hoverAt`, `CardAppearanceScanner`, `scanVideo`, `toFrameEvidence` / `FrameEvidenceV1`).
- `@tabletopcv/core/experimental` — opt-in Layer-2 persistent tabletop `BoardGraph`, multi-scale
  `SpatialStage` / `LazyRangeSpatialIndex`, hand occlusion masking, and 4-corner quad geometry.
- `@tabletopcv/core/internal` — low-level ONNX runners and binary codecs (no semver promise).

## Starter recipes

Copy-pasteable TypeScript starters verified by strict `tsc` against the packed `@tabletopcv/core`
tarball:

| Recipe | What it builds | Core APIs |
| --- | --- | --- |
| [examples/web-hover/](examples/web-hover/) | Interactive hover card tooltip on `<video>` | `loadRelease`, `loadSpatial`, `captureFrame`, `analyzeFrame`, `hoverAt`, split `wasmPaths` |
| [examples/broadcast-scanner/](examples/broadcast-scanner/) | Live OBS / co-stream "Newly Seen Cards" feed | `loadRelease`, `CardAppearanceScanner`, `allowlistMode: "boost"`, `excludeRects`, `suppress` |
| [examples/vod-timeline/](examples/vod-timeline/) | Match VOD timeline JSON with occlusion backfill | `loadRelease`, `analyzeFrame`, `toFrameEvidence` (`FrameEvidenceV1`), `BoardGraph` (`recordHistory: true`) |

## Quickstart

This runs the whole pipeline on a toy game drawn from colored shapes: no card art, no video,
no download beyond the Python packages. You need Python 3.11, 3.12, 3.13 or 3.14 (macOS, Linux, or Ubuntu
under WSL 2 on Windows), and Node 22 or later for the browser part. Paste this into the terminal:

```
git clone https://github.com/ryangswe/tabletopcv.git
cd tabletopcv
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements-lock.txt
python -m pip install --no-deps -e .
export WORK="$HOME/Downloads/cardvision-toy"
mkdir -p "$WORK"
python examples/toy_quickstart.py "$WORK/toy"
```

The last line it prints should be `1 frame, 6 faces, 3 named`. The toy's models are stand-ins
with no skill: they show what the tools do, not how well the released models work.
**[docs/quickstart.md](docs/quickstart.md) is the full walkthrough:** Windows, what each line
means, building a bank, naming the cards, and the demo page in a browser.

## Documentation

| I want to… | Read |
| --- | --- |
| Start here: pick the page for me | [docs/start-here.md](docs/start-here.md) |
| Run the toy quickstart, step by step | [docs/quickstart.md](docs/quickstart.md) |
| Get names on my own game's video, from my card list and images | [docs/your-game.md](docs/your-game.md) |
| Download and verify the universal `v0.20.0` weights | [docs/release-files.md](docs/release-files.md) |
| Make a browser extension for my game | [docs/extension.md](docs/extension.md) |
| Train the models for my game | [docs/train.md](docs/train.md) |
| Measure, with numbers I can state | [docs/measure.md](docs/measure.md) |

Everything else: [docs/reference.md](docs/reference.md). A coding agent starts with [AGENTS.md](AGENTS.md).

## Built with this

Catalogs, banks and weights for specific games live in their authors' own repositories, not
here. If you have built something with TabletopCV, open an issue and it will be listed.

- **[RiftSight](https://riftsight.gg)** — browser extension, deck tracker, and broadcast overlay tools
  for Riftbound gameplay video, powered by TabletopCV's browser runtime.
- **[Kenbunshoku](https://github.com/ryangswe/kenbunshoku)** — browser extension for One Piece
  Card Game videos, built on the browser runtime. Its catalog, bank, weights and labels are on
  Hugging Face ([models](https://huggingface.co/JuicyKaraageNo1/kenbunshoku-onepiece),
  [labels](https://huggingface.co/datasets/JuicyKaraageNo1/kenbunshoku-onepiece-labels)).

## How this was built

I'm a solo software engineer with some machine learning experience; computer vision isn't my
core competency. I built this with heavy use of AI coding tools. It was checked with tests, with
comparisons against the code that trained the released models, with private held-out tests
scored once, and with outside reviews by other AI models and fresh AI sessions, not by people.
[docs/how-this-was-built.md](docs/how-this-was-built.md) says what each check does and does not show.

## Support

One person maintains this. Issues are read once a week; removal and security requests are
handled within 7 days. This repository is a maintained snapshot of what shipped, not a
development trunk ([SUPPORT.md](SUPPORT.md)). To report a card named wrong, see
[Reporting a wrong card](docs/model-card.md#reporting-a-wrong-card): a video id and a time,
never a frame or a screenshot.

If this is useful to you, you can support the work on [Ko-fi](https://ko-fi.com/ryangdev1): a
thank-you that does not buy support beyond what is promised above.

## License

- **Code and weights:** Apache-2.0 ([LICENSE](LICENSE)), for this project's own work.
- **Bank, identity groups and catalog:** Apache-2.0 for this project's own work in the bank and
  identity groups, and for the catalog's selection and arrangement; the card names, ids and
  other card data in a catalog are not licensed here ([NOTICE](NOTICE)).
- **Label manifests:** CC BY 4.0, for the annotations only ([LICENSE-DATA](LICENSE-DATA)).
- **Starting points and attributions:** [NOTICE](NOTICE). Detectors start from Megvii's YOLOX
  weights (Apache-2.0); the universal recognizer starts from Meta's DINOv2-Small weights
  (Apache-2.0); the legacy `v0.1.0` recognizer starts from torchvision's MobileNetV3-Small
  weights.
- **What the grant covers:** this project's own work. Released weights derive from card images
  that this repository does not contain and does not license ([NOTICE](NOTICE),
  [docs/faq.md](docs/faq.md), the [license table](PROVENANCE.md#licenses-by-artifact)).

## Forking

Fork it and change what you need. The repository holds three kinds of files:

- **The library, its tools and documents:** everything not named below. Their tests run in any
  fork: `python -m pytest -m "not maintainer"`.
- **Templates for your own project,** such as `browser/templates/store-release.yml` for uploads
  to the extension stores ([docs/store-uploads.md](docs/store-uploads.md)). Copy one and fill in
  your own settings.
- **How this repository is run:** the workflows under `.github/workflows/`, the release scripts
  in `tests/` and [RELEASING.md](RELEASING.md). The tests marked `maintainer` check them and this
  repository's conventions: a license line on every file, the changelog's format and the version
  written alike in five files. Keep them, change them or drop them.

The workflows that run by themselves (the release, Dependabot's auto-merge and Scorecard) check
the repository's name, so in a fork they do nothing until you change it in their `if:` lines.
Publishing to PyPI runs only by hand and needs your own trusted publisher there. To publish under
another name, rename the project in `pyproject.toml`; the workflow reads the name from there.

## Trademark

The Apache license does not cover the RiftSight name or logo. A fork or a product built on this
must use its own, and may say "based on TabletopCV" ([TRADEMARK.md](TRADEMARK.md)).

## Not endorsed

TabletopCV and RiftSight are fan projects and are not endorsed by Riot Games, The Pokémon
Company, Bandai, or Konami. Card names and card artwork belong to their respective owners.
