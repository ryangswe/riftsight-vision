<!-- SPDX-License-Identifier: Apache-2.0 -->

# `tabletop.cv` — TabletopCV Showcase Site & Hosted Runtime

Cloudflare Workers Static Assets project serving:

- `/` — TabletopCV showcase landing page (`site/public/`, Palette #1 Holo Violet + Rose, self-hosted variable `Bricolage Grotesque` / `Inter` / `Martian Mono`)
- `/demo/` — Hosted dual-tier WebGPU/WASM card hover demo (One Piece first, Local folder, Toy practice)
- `/inspect/` — Hosted Vision Debug Inspector (4-corner quads, hand occlusion, BoardGraph, local `spatial.json` auto-attach)
- `/lib/` & `/demo/lib/` — ONNX Runtime Web assets, streaming `ort-wasm-simd-threaded.jsep.wasm` (`26.51 MiB`) sequentially from `<14 MiB` static chunks under `/_chunks/` so every asset stays under Cloudflare's `25 MiB` per-file cap
- `/favicon.svg`, `/og-image.png`, `/fonts/*`, `/notices.txt` — generated at build time (zero binary assets committed to git)

## Build locally

Run from the repository root (after `cd browser && npm ci`):

```bash
python tests/test_browser_fixtures.py --demo /tmp/tabletopcv-toy
node site/build.mjs --toy /tmp/tabletopcv-toy
```

To bundle deploy-time real match stills, card thumbnails, and the `0:54` Hero Reel (kept outside git):

```bash
node site/build.mjs --toy /tmp/tabletopcv-toy --media "/path/to/media-dir"
```

Preview locally with Wrangler:

```bash
cd site && CLOUDFLARE_API_TOKEN= wrangler dev --local
```

## Deploy

Only deploy with explicit owner approval from a clean, merged `main`:

```bash
cd site && wrangler deploy --dry-run
cd site && wrangler deploy
```

`site/wrangler.jsonc` targets the live `tabletop-cv` Worker across `tabletop.cv`, `www.tabletop.cv`,
`tabletopcv.com`, and `www.tabletopcv.com` (`301` canonical redirects to `https://tabletop.cv`).
