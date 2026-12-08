// SPDX-License-Identifier: Apache-2.0
// Bundle node/record-looks.ts and run it: `node scripts/record-looks.mjs JOB.json > RECORDING.json`.
// As scripts/agreement.mjs does, ONNX Runtime Web is left out of the bundle, so that under Node it
// finds its own `.wasm` files, and its WebAssembly-only entry is used.

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

import { pluginsFor } from "./ort-entry.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const outfile = `${root}dist/record-looks.mjs`;
await build({
  entryPoints: [`${root}node/record-looks.ts`],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  external: ["onnxruntime-web", "onnxruntime-web/*"],
  plugins: pluginsFor("wasm"),
  logLevel: "warning",
});
const run = spawnSync(process.execPath, [outfile, ...process.argv.slice(2)], { stdio: "inherit" });
process.exit(run.status ?? 1);
