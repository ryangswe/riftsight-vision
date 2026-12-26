<!-- SPDX-License-Identifier: Apache-2.0 -->

# Web hover overlay (`@tabletopcv/core`)

Minimal browser starter showing interactive card hover tooltips on a `<video>` element using
`@tabletopcv/core`:

- `loadRelease` with optional split `{ mjs, wasm }` `wasmPaths` (lets static hosts with per-file
  size limits like Cloudflare Pages' 25 MiB cap serve the `.mjs` glue same-origin and fetch the
  `.wasm` binary from object storage / R2).
- Optional `loadSpatial` attaching a multi-scale `spatial.bin` v2 index (`spatial.json`) via HTTP
  206 Range requests.
- `captureFrame` + `analyzeFrame` (with `focusOnly: true` so only the card cluster under the
  pointer is embedded) + `hoverAt`.

## Use it

1. Install the SDK in your web app:

   ```bash
   npm install @tabletopcv/core
   ```

2. Build a release folder for your game with `tabletopcv try` (see
   [docs/your-game.md](../../docs/your-game.md)) and host it under `/release/` (containing
   `release.json`, the ONNX models, `bank.bin`, `bank.identity-groups.json`, `catalog.json`, and
   optionally `spatial.json` + `spatial.bin`).
3. Copy `index.html` and `main.ts` into your bundler project (Vite, esbuild, etc.) and host the
   matching `onnxruntime-web` `.mjs` / `.wasm` files from `node_modules/onnxruntime-web/dist/`.

`main.ts` is typechecked by `browser/test/pack-core.test.ts` against the packed `@tabletopcv/core`
tarball on every CI run.
