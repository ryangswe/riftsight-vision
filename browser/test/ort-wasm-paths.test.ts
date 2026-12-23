// SPDX-License-Identifier: Apache-2.0
// Verifies configureOrt maps a folder string wasmPaths explicitly to the build's single
// { mjs, wasm } file pair (jsep in default build).

import * as ort from "onnxruntime-web/all";
import { afterEach, describe, expect, it } from "vitest";

import { configureOrt } from "../src/ort.js";
import { ORT_WASM_FILES } from "../src/ort-wasm-files.js";

describe("configureOrt wasmPaths", () => {
  const originalPaths = ort.env.wasm.wasmPaths;
  const originalThreads = ort.env.wasm.numThreads;

  afterEach(() => {
    ort.env.wasm.wasmPaths = originalPaths;
    ort.env.wasm.numThreads = originalThreads;
  });

  it("maps a folder string with or without trailing slash to explicit { mjs, wasm }", () => {
    configureOrt({ wasmPaths: "https://cdn.example/rt" });
    expect(ort.env.wasm.wasmPaths).toEqual({
      mjs: `https://cdn.example/rt/${ORT_WASM_FILES.mjs}`,
      wasm: `https://cdn.example/rt/${ORT_WASM_FILES.wasm}`,
    });
    expect(ORT_WASM_FILES.mjs).toBe("ort-wasm-simd-threaded.jsep.mjs");
    expect(ORT_WASM_FILES.wasm).toBe("ort-wasm-simd-threaded.jsep.wasm");

    configureOrt({ wasmPaths: "ext://runtime/" });
    expect(ort.env.wasm.wasmPaths).toEqual({
      mjs: `ext://runtime/${ORT_WASM_FILES.mjs}`,
      wasm: `ext://runtime/${ORT_WASM_FILES.wasm}`,
    });
  });

  it("passes an explicit wasmPaths object through unchanged", () => {
    const custom = { mjs: "/a.mjs", wasm: "/a.wasm" };
    configureOrt({ wasmPaths: custom, wasmThreads: 1 });
    expect(ort.env.wasm.wasmPaths).toBe(custom);
  });
});
