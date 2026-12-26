// SPDX-License-Identifier: Apache-2.0
// End-to-end packaging check for the standalone `@tabletopcv/core` npm package:
// builds into a temp folder via `scripts/pack-core.mjs`, runs `npm pack`, extracts the real
// `.tgz` into an isolated consumer project (with `types: []` — no `@webgpu/types`, no
// `@types/node`), runs strict `tsc --noEmit` with `@ts-expect-error` probes against both
// `@tabletopcv/core` and `@tabletopcv/core/wasm`, and imports both entries in Node ESM.
// No network.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

// @ts-expect-error: plain .mjs build script without declarations
import { CORE_LICENSE_FILES, CORE_PACKAGE_NAME, packCore, readOrtVersion, readToolkitVersion } from "../scripts/pack-core.mjs";

const browserRoot = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = join(browserRoot, "..");
const tscBin = join(browserRoot, "node_modules", ".bin", "tsc");

const consumerSource = `import {
  analyzeFrame,
  CardAppearanceScanner,
  configureOrt,
  CropDiffCache,
  EmbeddingRecognizer,
  FRAME_EVIDENCE_SCHEMA_VERSION,
  hoverAt,
  loadRelease,
  loadSpatial,
  ortWebVersion,
  packOrigins,
  Pipeline,
  recognizeImage,
  scanVideo,
  TileMadGate,
  toFrameEvidence,
  validatePackManifest,
  type AllowlistOptions,
  type CardAppearance,
  type FrameEvidenceV1,
  type LoadOptions,
  type NormalizedRect,
  type PackManifestV1,
  type ReleaseCalibration,
  type ScannerOptions,
  type TopKCandidate,
} from "@tabletopcv/core";
import { CardAppearanceScanner as WasmScanner, loadRelease as loadWasmRelease, ortWebVersion as wasmOrtVersion } from "@tabletopcv/core/wasm";
import {
  BoardGraph,
  boardTrackHintsFromStep,
  observationsFromAnalysis,
  SpatialStage,
  quadIou,
  type BoardGraphConfig,
  type BoardStepResult,
} from "@tabletopcv/core/experimental";
import { letterboxBgr, parseBank } from "@tabletopcv/core/internal";

const opts: LoadOptions = {
  wasmPaths: {
    mjs: "/ort/ort-wasm-simd-threaded.jsep.mjs",
    wasm: "https://cdn.example.com/ort/ort-wasm-simd-threaded.jsep.wasm",
  },
};
const allowlist: AllowlistOptions = {
  allowlist: ["CARD-1"],
  allowlistMode: "boost",
  allowlistBoost: 0.06,
  expandIdentityGroups: true,
};
const rect: NormalizedRect = { x: 0.1, y: 0.1, width: 0.2, height: 0.2 };
const scannerOpts: ScannerOptions = { ...allowlist, topK: 3, excludeRects: [rect], confirmFrames: 2 };
const boardCfg: BoardGraphConfig = { recordHistory: false, maxRemovedTracks: 128 };
const cal: ReleaseCalibration = { tau: 0.62, delta: 0.05, minRawScore: 0.5, handThreshold: 0.55 };

export async function smoke(pipeline: Pipeline, candidate: TopKCandidate, appearance: CardAppearance): Promise<string> {
  configureOrt(opts);
  const scanner = new CardAppearanceScanner(pipeline, scannerOpts);
  const wasmScanner = new WasmScanner(pipeline, scannerOpts);
  const graph = new BoardGraph(boardCfg);
  const step: BoardStepResult = graph.step(0, []);
  void boardTrackHintsFromStep(step);
  void observationsFromAnalysis;
  void SpatialStage;
  void quadIou;
  void letterboxBgr;
  void parseBank;
  void cal;
  void FRAME_EVIDENCE_SCHEMA_VERSION;
  void toFrameEvidence;
  const _evType: FrameEvidenceV1 | null = null;
  void _evType;
  void loadRelease;
  void loadWasmRelease;
  void loadSpatial;
  void analyzeFrame;
  void recognizeImage;
  void validatePackManifest;
  void packOrigins;
  const _packType: PackManifestV1 | null = null;
  void _packType;
  void scanVideo;
  void hoverAt;
  void EmbeddingRecognizer;
  void TileMadGate;
  void CropDiffCache;
  return [ortWebVersion(), wasmOrtVersion(), candidate.cardId, appearance.cardId, String(scanner.active().length), String(wasmScanner.suggestions().length)].join(":");
}

// Confirm real types resolved (not collapsed to any):
// @ts-expect-error: allowlistMode is "filter" | "boost", not "invalid"
const badMode: AllowlistOptions = { allowlistMode: "invalid" };
// @ts-expect-error: wasmPaths is string | { mjs?: string; wasm?: string }, not number
const badWasmPaths: LoadOptions = { wasmPaths: 123 };
// @ts-expect-error: CardAppearanceScanner does not take a string as its first argument
const badScanner = new CardAppearanceScanner("not-a-pipeline");
export { badMode, badWasmPaths, badScanner };
`;

function collectFiles(dir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...collectFiles(join(dir, entry.name), rel));
    else out.push(rel);
  }
  return out.sort();
}

describe("@tabletopcv/core npm package", () => {
  const work = mkdtempSync(join(tmpdir(), "cardvision-pack-core-"));
  afterAll(() => rmSync(work, { recursive: true, force: true }));

  it("packs cleanly, passes strict consumer tsc without @webgpu/types, and imports in Node ESM", async () => {
    const outDir = join(work, "npm-core");
    const expectedVersion = readToolkitVersion(repoRoot) as string;
    const expectedOrt = readOrtVersion(browserRoot) as string;

    const built = await packCore({ browserRoot, repoRoot, outDir });
    expect(built.name).toBe(CORE_PACKAGE_NAME);
    expect(built.version).toBe(expectedVersion);
    expect(built.ortVersion).toBe(expectedOrt);

    const manifest = JSON.parse(readFileSync(join(outDir, "package.json"), "utf-8")) as {
      name: string;
      version: string;
      license: string;
      type: string;
      sideEffects: boolean;
      publishConfig: { access: string };
      dependencies: Record<string, string>;
      exports: Record<string, unknown>;
    };
    expect(manifest.name).toBe("@tabletopcv/core");
    expect(manifest.version).toBe(expectedVersion);
    expect(manifest.license).toBe("Apache-2.0");
    expect(manifest.type).toBe("module");
    expect(manifest.sideEffects).toBe(false);
    expect(manifest.publishConfig.access).toBe("public");
    expect(manifest.dependencies).toEqual({ "onnxruntime-web": expectedOrt });
    expect(Object.keys(manifest.exports)).toEqual([".", "./wasm", "./experimental", "./internal", "./package.json"]);

    // Verify license files & README are present, and no extension/WASM files leaked in.
    for (const file of [...CORE_LICENSE_FILES, "README.md"]) {
      expect(existsSync(join(outDir, file)), file).toBe(true);
    }
    const stagedFiles = collectFiles(outDir);
    expect(stagedFiles.some((f) => f.endsWith(".wasm"))).toBe(false);
    for (const forbiddenDir of ["dist/types/host/", "dist/types/remote/", "dist/types/worker-host.d.ts", "dist/types/layout-entry.d.ts"]) {
      expect(stagedFiles.some((f) => f === forbiddenDir || f.startsWith(forbiddenDir)), forbiddenDir).toBe(false);
    }

    // Verify both JS entries keep onnxruntime-web external and hold no extension/OpenCV markers.
    const defaultJs = readFileSync(join(outDir, "dist", "core.js"), "utf-8");
    const wasmJs = readFileSync(join(outDir, "dist", "wasm", "core.js"), "utf-8");
    expect(defaultJs).toContain('"onnxruntime-web/all"');
    expect(defaultJs).toContain("ort-wasm-simd-threaded.jsep.wasm");
    expect(wasmJs).toContain('"onnxruntime-web/wasm"');
    expect(wasmJs).toContain("ort-wasm-simd-threaded.wasm");
    expect(wasmJs).not.toContain("ort-wasm-simd-threaded.jsep.wasm");
    for (const [label, text] of [
      ["dist/core.js", defaultJs],
      ["dist/wasm/core.js", wasmJs],
    ] as const) {
      for (const forbidden of ["opencv", "chrome.", "createCaptureControl", "startComputeFrame", "startHostContent", "startHostCompute"]) {
        expect(text, `${label} must not contain ${forbidden}`).not.toContain(forbidden);
      }
    }

    // Verify declarations contain no undeclared WebGPU global references.
    for (const rel of stagedFiles.filter((f) => f.endsWith(".d.ts"))) {
      const text = readFileSync(join(outDir, rel), "utf-8");
      for (const globalName of ["GPUDevice", "GPUAdapter", "GPUQueue", "GPUBuffer"]) {
        expect(text, `${rel} must not reference ${globalName}`).not.toContain(globalName);
      }
    }

    // Run `npm pack --json` into a temp folder (offline, temp npm cache).
    const packDir = join(work, "tarballs");
    const npmCache = join(work, "npm-cache");
    mkdirSync(packDir, { recursive: true });
    mkdirSync(npmCache, { recursive: true });
    const packed = spawnSync("npm", ["pack", "--json", "--pack-destination", packDir, outDir], {
      encoding: "utf-8",
      env: { ...process.env, npm_config_cache: npmCache },
    });
    expect(packed.status, packed.stderr).toBe(0);
    const [info] = JSON.parse(packed.stdout) as Array<{ filename: string; size: number; files: Array<{ path: string }> }>;
    expect(info).toBeDefined();
    expect(info!.filename).toBe(`tabletopcv-core-${expectedVersion}.tgz`);
    expect(info!.size).toBeGreaterThan(10_000);
    expect(info!.size).toBeLessThan(400_000);
    const packedPaths = new Set(info!.files.map((f) => f.path));
    expect(packedPaths.has("dist/core.js")).toBe(true);
    expect(packedPaths.has("dist/wasm/core.js")).toBe(true);
    expect(packedPaths.has("dist/experimental.js")).toBe(true);
    expect(packedPaths.has("dist/internal.js")).toBe(true);
    expect(packedPaths.has("dist/core.d.ts")).toBe(true);
    expect(packedPaths.has("dist/experimental.d.ts")).toBe(true);
    expect(packedPaths.has("dist/internal.d.ts")).toBe(true);
    expect(packedPaths.has("LICENSE")).toBe(true);
    expect(packedPaths.has("README.md")).toBe(true);

    // Extract the actual tarball into a fresh isolated consumer project.
    const consumer = join(work, "consumer");
    const installedPkg = join(consumer, "node_modules", "@tabletopcv", "core");
    mkdirSync(installedPkg, { recursive: true });
    const untar = spawnSync("tar", ["-xzf", join(packDir, info!.filename), "--strip-components=1", "-C", installedPkg], {
      encoding: "utf-8",
    });
    expect(untar.status, untar.stderr).toBe(0);
    symlinkSync(join(browserRoot, "node_modules", "onnxruntime-web"), join(consumer, "node_modules", "onnxruntime-web"), "dir");

    writeFileSync(join(consumer, "package.json"), JSON.stringify({ name: "core-consumer-smoke", private: true, type: "module" }));
    writeFileSync(join(consumer, "smoke.ts"), consumerSource);

    // Also typecheck all three copy-pasteable starter recipes under examples/ against the real
    // packed `@tabletopcv/core` tarball so docs and starter code can never drift from the SDK.
    const starterFiles = [
      ["examples/web-hover/main.ts", "starter-web-hover.ts"],
      ["examples/broadcast-scanner/scanner.ts", "starter-broadcast-scanner.ts"],
      ["examples/vod-timeline/timeline.ts", "starter-vod-timeline.ts"],
    ] as const;
    for (const [relSrc, destName] of starterFiles) {
      const fullSrc = join(repoRoot, relSrc);
      expect(existsSync(fullSrc), relSrc).toBe(true);
      writeFileSync(join(consumer, destName), readFileSync(fullSrc, "utf-8"));
    }

    writeFileSync(
      join(consumer, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          lib: ["ES2022", "DOM", "DOM.Iterable"],
          types: [],
          strict: true,
          noUncheckedIndexedAccess: true,
          skipLibCheck: true,
          noEmit: true,
        },
        include: ["smoke.ts", ...starterFiles.map(([, destName]) => destName)],
      }),
    );

    const typecheck = spawnSync(tscBin, ["-p", join(consumer, "tsconfig.json")], { encoding: "utf-8" });
    expect(typecheck.status, typecheck.stdout + typecheck.stderr).toBe(0);

    // Verify real Node ESM dynamic import of all 4 entry points (., ./wasm, ./experimental, ./internal)
    // and confirm the lean stable entry does NOT leak experimental/internal/session symbols.
    const runtimeCheck = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        [
          'const core = await import("@tabletopcv/core");',
          'const wasm = await import("@tabletopcv/core/wasm");',
          'const exp = await import("@tabletopcv/core/experimental");',
          'const internal = await import("@tabletopcv/core/internal");',
          'const required = ["loadRelease", "analyzeFrame", "recognizeImage", "loadSpatial", "validatePackManifest", "packOrigins", "fetchVerifiedPackBytes", "Pipeline", "EmbeddingRecognizer", "CardAppearanceScanner", "scanVideo", "TileMadGate", "CropDiffCache", "configureOrt", "ortWebVersion", "hoverAt", "toFrameEvidence"];',
          'for (const name of required) {',
          '  if (typeof core[name] !== "function") throw new Error("core missing " + name);',
          '  if (typeof wasm[name] !== "function") throw new Error("wasm missing " + name);',
          "}",
          'for (const name of ["BoardGraph", "observationsFromAnalysis", "boardTrackHintsFromStep", "SpatialStage", "LazyRangeSpatialIndex", "quadIou", "warpQuadRgba"]) {',
          '  if (typeof exp[name] !== "function") throw new Error("experimental missing " + name);',
          "}",
          'for (const name of ["letterboxBgr", "parseBank", "Detector", "Embedder", "decodeQuadDetections"]) {',
          '  if (typeof internal[name] !== "function") throw new Error("internal missing " + name);',
          "}",
          'for (const leaked of ["createSession", "BoardGraph", "SpatialStage", "letterboxBgr"]) {',
          '  if (core[leaked] !== undefined) throw new Error(leaked + " leaked into stable @tabletopcv/core");',
          "}",
          'console.log(JSON.stringify({ coreOrt: core.ortWebVersion(), wasmOrt: wasm.ortWebVersion(), coreKeys: Object.keys(core).length }));',
        ].join("\n"),
      ],
      { cwd: consumer, encoding: "utf-8" },
    );
    expect(runtimeCheck.status, runtimeCheck.stdout + runtimeCheck.stderr).toBe(0);
    const versions = JSON.parse(runtimeCheck.stdout.trim()) as { coreOrt: string; wasmOrt: string; coreKeys: number };
    expect(versions.coreOrt).toBe(expectedOrt);
    expect(versions.wasmOrt).toBe(expectedOrt);
    expect(versions.coreKeys).toBeLessThanOrEqual(45);
  }, 30_000);
});
