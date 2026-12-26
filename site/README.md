<!-- SPDX-License-Identifier: Apache-2.0 -->

# `tabletop.cv` — TabletopCV Showcase Site & Hosted Runtime

Cloudflare Workers Static Assets project serving:

- `/` — TabletopCV landing page (interactive tabletop preview, verified zero-shot benchmarks, accessible tabbed quickstarts).
- `/demo/` — Hosted dual-tier WebGPU / WebAssembly hover demo (bundled Toy practice table, One Piece via Hugging Face, or local release folders with zero uploads).
- `/inspect/` — Hosted Vision Debug Inspector (4-corner quads, hand occlusion boxes, `BoardGraph` persistent board memory, rectified crops, and Top-5 bank inspection — works locally on any release folder or preset).
- `/notices.txt` — Generated third-party license notices.

## Build locally

`site/dist/` is generated at build time and gitignored (no binary assets, images, or model files live in git).

```bash
# 1. Generate the toy game fixture outside the repo (once)
python tests/test_browser_fixtures.py --demo /tmp/tabletopcv-toy

# 2. Build site/dist/ (bundles landing page, /demo/, /inspect/, and chunked WebGPU/WASM ORT assets)
node site/build.mjs --toy /tmp/tabletopcv-toy

# 3. Preview locally with Cloudflare Wrangler (tests Worker redirects, CSP, and chunked WASM streaming)
cd site && wrangler dev
```

Every file written into `site/dist/` is verified to stay strictly under Cloudflare Workers Static Assets' 25 MiB per-file limit (`ort-wasm-simd-threaded.jsep.wasm` is split into `<14 MiB` chunks under `_chunks/` and streamed as a single byte-identical `application/wasm` response by `worker/index.ts`).

## Deploy

Deployments replace the live `tabletop-cv` Worker across `tabletop.cv`, `www.tabletop.cv`, `tabletopcv.com`, and `www.tabletopcv.com`:

```bash
cd site && wrangler deploy
```
