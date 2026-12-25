// SPDX-License-Identifier: Apache-2.0
// Build the standalone publishable npm package for `@cardvision/core` into `dist/npm-core/`
// (or `--out DIR`). Leaves `browser/package.json` (`cardvision-browser`, private) and the
// vendored runtime in `dist/` untouched.
//
// Usage:
//   npm run pack:core
//   node scripts/pack-core.mjs [--out DIR] [--version X.Y.Z]

import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { build } from "esbuild";

import { pluginsFor } from "./ort-entry.mjs";

export const CORE_PACKAGE_NAME = "@cardvision/core";
export const CORE_LICENSE_FILES = ["LICENSE", "LICENSE-DATA", "NOTICE", "PROVENANCE.md", "TRADEMARK.md"];

const PYPROJECT_VERSION = /^version = "([^"]+)"$/m;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const ORT_EXTERNAL = ["onnxruntime-web", "onnxruntime-web/*"];

/** Read the package version from the repository root's `pyproject.toml`, converting PEP 440
 *  release candidates (`0.18.0rc1`) to npm SemVer pre-releases (`0.18.0-rc.1`). */
export function readToolkitVersion(repoRoot) {
  const text = readFileSync(join(repoRoot, "pyproject.toml"), "utf-8");
  const match = PYPROJECT_VERSION.exec(text);
  if (!match) throw new Error("pyproject.toml does not declare a project version");
  const raw = match[1];
  const rc = /^(\d+\.\d+\.\d+)rc(\d+)$/.exec(raw);
  const version = rc ? `${rc[1]}-rc.${rc[2]}` : raw;
  if (!SEMVER.test(version)) throw new Error(`Unsupported version "${raw}" in pyproject.toml`);
  return version;
}

/** Read the exact `onnxruntime-web` version pinned by `browser/package.json`. */
export function readOrtVersion(browserRoot) {
  const pkg = JSON.parse(readFileSync(join(browserRoot, "package.json"), "utf-8"));
  const version = pkg.dependencies?.["onnxruntime-web"];
  if (typeof version !== "string" || !version) {
    throw new Error("browser/package.json must pin dependencies['onnxruntime-web']");
  }
  return version;
}

/** Build the standalone `@cardvision/core` npm package directory into `outDir`. */
export async function packCore(options = {}) {
  const browserRoot = resolve(options.browserRoot ?? fileURLToPath(new URL("..", import.meta.url)));
  const repoRoot = resolve(options.repoRoot ?? join(browserRoot, ".."));
  const outDir = resolve(options.outDir ?? join(browserRoot, "dist", "npm-core"));
  const version = options.version ?? readToolkitVersion(repoRoot);
  if (!SEMVER.test(version)) throw new Error(`Invalid SemVer version "${version}"`);
  const ortVersion = readOrtVersion(browserRoot);

  rmSync(outDir, { recursive: true, force: true });
  const distDir = join(outDir, "dist");
  const wasmDir = join(distDir, "wasm");
  mkdirSync(wasmDir, { recursive: true });

  const shared = {
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    minify: false,
    treeShaking: true,
    sourcemap: false,
    external: ORT_EXTERNAL,
    logLevel: "warning",
  };

  await build({
    ...shared,
    entryPoints: {
      core: join(browserRoot, "src/core-entry.ts"),
      experimental: join(browserRoot, "src/core-experimental-entry.ts"),
      internal: join(browserRoot, "src/core-internal-entry.ts"),
    },
    outdir: distDir,
  });
  await build({
    ...shared,
    entryPoints: { core: join(browserRoot, "src/core-entry.ts") },
    outdir: wasmDir,
    plugins: pluginsFor("wasm"),
  });

  // Emit declarations strictly for src/core-entry.ts and its transitive imports. Build-time
  // checking needs @webgpu/types only because src/load.ts's non-exported loadGeometric helper
  // imports geometric/vote.ts; vote.d.ts is not referenced by core's public declarations and is
  // removed below so consumers never need @webgpu/types.
  const configDir = mkdtempSync(join(tmpdir(), "cardvision-core-types-"));
  const configPath = join(configDir, "tsconfig.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      extends: join(browserRoot, "tsconfig.json"),
      compilerOptions: {
        noEmit: false,
        noEmitOnError: true,
        declaration: true,
        emitDeclarationOnly: true,
        rootDir: join(browserRoot, "src"),
        outDir: join(distDir, "types"),
        typeRoots: [join(browserRoot, "node_modules", "@types"), join(browserRoot, "node_modules")],
        types: ["@webgpu/types"],
      },
      include: [],
      files: [
        join(browserRoot, "src", "core-entry.ts"),
        join(browserRoot, "src", "core-experimental-entry.ts"),
        join(browserRoot, "src", "core-internal-entry.ts"),
      ],
    }),
  );
  try {
    execFileSync(join(browserRoot, "node_modules", ".bin", "tsc"), ["-p", configPath], {
      cwd: browserRoot,
      stdio: "inherit",
    });
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
  // `geometric/match.d.ts` only needs `KnnResult` and `NO_ROW` from `./vote.js`; stripping the
  // unexported WebGPU helper signatures avoids forcing `@webgpu/types` on package consumers.
  writeFileSync(
    join(distDir, "types", "geometric", "vote.d.ts"),
    [
      "export declare const NO_ROW = 4294967295;",
      "export interface KnnResult {",
      "    best: Uint32Array;",
      "    second: Uint32Array;",
      "    dBest: Uint16Array;",
      "    dSecond: Uint16Array;",
      "}",
      "",
    ].join("\n"),
  );

  writeFileSync(
    join(distDir, "core.d.ts"),
    "// Declarations for @cardvision/core, generated by browser/scripts/pack-core.mjs.\nexport * from \"./types/core-entry.js\";\n",
  );
  writeFileSync(
    join(distDir, "experimental.d.ts"),
    "// Declarations for @cardvision/core/experimental, generated by browser/scripts/pack-core.mjs.\nexport * from \"./types/core-experimental-entry.js\";\n",
  );
  writeFileSync(
    join(distDir, "internal.d.ts"),
    "// Declarations for @cardvision/core/internal, generated by browser/scripts/pack-core.mjs.\nexport * from \"./types/core-internal-entry.js\";\n",
  );

  for (const file of CORE_LICENSE_FILES) {
    copyFileSync(join(repoRoot, file), join(outDir, file));
  }
  copyFileSync(join(browserRoot, "CORE_README.md"), join(outDir, "README.md"));

  const manifest = {
    name: CORE_PACKAGE_NAME,
    version,
    description:
      "Standalone game-agnostic card detection, recognition, allowlist/topK scoring, and debounced video appearance scanning for browsers and Node (ONNX Runtime Web).",
    license: "Apache-2.0",
    type: "module",
    sideEffects: false,
    engines: {
      node: ">=22",
    },
    keywords: [
      "card-recognition",
      "trading-card-games",
      "tcg",
      "computer-vision",
      "onnxruntime-web",
      "webgpu",
      "wasm",
      "object-detection",
    ],
    homepage: "https://github.com/ryangswe/riftsight-vision#readme",
    repository: {
      type: "git",
      url: "git+https://github.com/ryangswe/riftsight-vision.git",
      directory: "browser",
    },
    bugs: {
      url: "https://github.com/ryangswe/riftsight-vision/issues",
    },
    publishConfig: {
      access: "public",
    },
    exports: {
      ".": {
        types: "./dist/core.d.ts",
        import: "./dist/core.js",
      },
      "./wasm": {
        types: "./dist/core.d.ts",
        import: "./dist/wasm/core.js",
      },
      "./experimental": {
        types: "./dist/experimental.d.ts",
        import: "./dist/experimental.js",
      },
      "./internal": {
        types: "./dist/internal.d.ts",
        import: "./dist/internal.js",
      },
      "./package.json": "./package.json",
    },
    files: ["dist/", ...CORE_LICENSE_FILES, "README.md"],
    dependencies: {
      "onnxruntime-web": ortVersion,
    },
  };
  writeFileSync(join(outDir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);

  return {
    outDir,
    name: CORE_PACKAGE_NAME,
    version,
    ortVersion,
    coreBytes: statSync(join(distDir, "core.js")).size,
    wasmCoreBytes: statSync(join(wasmDir, "core.js")).size,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      out: { type: "string" },
      version: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    console.log("Usage: node scripts/pack-core.mjs [--out DIR] [--version X.Y.Z]");
    process.exit(0);
  }
  const result = await packCore({ outDir: values.out, version: values.version });
  console.log(
    `Built ${result.name}@${result.version} in ${result.outDir} ` +
      `(dist/core.js ${(result.coreBytes / 1024).toFixed(1)} KB, dist/wasm/core.js ${(result.wasmCoreBytes / 1024).toFixed(1)} KB, onnxruntime-web@${result.ortVersion})`,
  );
}
