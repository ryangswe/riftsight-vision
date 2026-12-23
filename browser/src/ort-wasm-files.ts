// SPDX-License-Identifier: Apache-2.0
// The ONNX Runtime WebAssembly pair loaded by the default ("all") build: `jsep` serves both
// WebGPU and CPU WebAssembly, eliminating the duplicate 13 MiB plain WASM binary.
// scripts/ort-entry.mjs swaps this module for ort-wasm-files-wasm.ts in the `--runtime wasm` build.

export const ORT_WASM_FILES = {
  mjs: "ort-wasm-simd-threaded.jsep.mjs",
  wasm: "ort-wasm-simd-threaded.jsep.wasm",
} as const;
