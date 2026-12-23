// SPDX-License-Identifier: Apache-2.0
// The ONNX Runtime WebAssembly pair loaded by the `--runtime wasm` (WebAssembly-only) build.
// Swapped in by scripts/ort-entry.mjs so the wasm-only bundle contains no `jsep` references.

export const ORT_WASM_FILES = {
  mjs: "ort-wasm-simd-threaded.mjs",
  wasm: "ort-wasm-simd-threaded.wasm",
} as const;
