// SPDX-License-Identifier: Apache-2.0
// Build the complete https://tabletop.cv Cloudflare Workers Static Assets bundle into `site/dist/`:
//   /            — TabletopCV showcase landing page (`site/public/`)
//   /demo/       — Hosted dual-tier WebGPU/WASM hover demo (Toy, One Piece HF, Local folder)
//   /inspect/    — Hosted Vision Debug Inspector (4-corner quads, hands, BoardGraph, local spatial)
//   /lib/        — Shared ONNX Runtime Web JS loader (and <=25 MiB binaries)
//   /_chunks/    — <14 MiB chunks + manifest for >25 MiB `ort-wasm-simd-threaded.jsep.wasm`
//                  streamed as a single byte-identical `application/wasm` response by `worker/index.ts`
//   /notices.txt — Generated third-party license notices
//   /favicon.svg — Generated minimal geometric icon (no .svg binary committed in git)
//
// Usage:
//   node site/build.mjs --toy /tmp/tabletopcv-toy [--out site/dist]

import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const siteRoot = fileURLToPath(new URL(".", import.meta.url));
const repoRoot = dirname(siteRoot);
const browserRoot = join(repoRoot, "browser");
const publicDir = join(siteRoot, "public");

// Cloudflare Workers Static Assets hard limit is 25 MiB per file; split above 20 MiB to keep margin.
export const CLOUDFLARE_MAX_ASSET_BYTES = 25 * 1024 * 1024;
const SPLIT_THRESHOLD_BYTES = 20 * 1024 * 1024;
const MAX_CHUNK_BYTES = 14 * 1024 * 1024;

const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#f4f5f7" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect width="24" height="24" rx="5" fill="#090a0d" stroke="none"/><path d="M4.5 8.5V6A1.5 1.5 0 0 1 6 4.5h2.5M15.5 4.5H18A1.5 1.5 0 0 1 19.5 6v2.5M19.5 15.5V18a1.5 1.5 0 0 1-1.5 1.5h-2.5M8.5 19.5H6A1.5 1.5 0 0 1 4.5 18v-2.5"/><rect x="8.5" y="7" width="7" height="10" rx="1" stroke="#a78bfa"/></svg>\n`;

function replaceOnce(html, needle, replacement, label) {
  const idx = html.indexOf(needle);
  if (idx < 0 || html.indexOf(needle, idx + 1) >= 0) {
    throw new Error(`${label}: expected exactly one occurrence of ${JSON.stringify(needle)}`);
  }
  return html.slice(0, idx) + replacement + html.slice(idx + needle.length);
}

function escapeAttr(text) {
  return text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function walkFiles(dir) {
  const out = [];
  const visit = (cur) => {
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) visit(full);
      else out.push({ full, rel: relative(dir, full).split(sep).join("/"), bytes: statSync(full).size });
    }
  };
  visit(dir);
  return out.sort((a, b) => (a.rel < b.rel ? -1 : 1));
}

export async function buildSite({ toy, out = join(siteRoot, "dist") }) {
  if (!toy) {
    throw new Error("--toy FOLDER is required (generate with: python tests/test_browser_fixtures.py --demo /tmp/tabletopcv-toy)");
  }

  const browserRequire = createRequire(join(browserRoot, "package.json"));
  const { build } = browserRequire("esbuild");
  const pages = await import(pathToFileURL(join(browserRoot, "scripts", "pages.mjs")).href);
  const notices = await import(pathToFileURL(join(browserRoot, "scripts", "notices.mjs")).href);

  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, "lib"), { recursive: true });
  mkdirSync(join(out, "_chunks"), { recursive: true });
  mkdirSync(join(out, "inspect"), { recursive: true });

  // 1. Copy showcase landing page (/) and generate favicon.svg + third-party notices.
  for (const name of ["index.html", "site.css", "site.js"]) {
    copyFileSync(join(publicDir, name), join(out, name));
  }
  writeFileSync(join(out, "favicon.svg"), FAVICON_SVG, "utf-8");
  writeFileSync(join(out, "notices.txt"), notices.noticesFor(browserRoot), "utf-8");

  // 2. Build hosted /demo/ reusing browser/scripts/pages.mjs cleanly.
  const demoDir = join(out, "demo");
  await pages.buildPages({ games: "toy,one-piece,local", toy, out: demoDir });

  // Update /demo/index.html navigation links & title for tabletop.cv (without mutating pages.mjs).
  let demoHtml = readFileSync(join(demoDir, "index.html"), "utf-8");
  demoHtml = replaceOnce(demoHtml, "<title>Card recognition demo</title>", "<title>Live demo — TabletopCV</title>", "demo/index.html");
  demoHtml = replaceOnce(
    demoHtml,
    pages.HOSTED_LINKS,
    `<span class="page-links"><a class="quiet" href="/">TabletopCV</a><a class="quiet" href="/inspect/">Inspector</a><a class="quiet" href="${pages.REPOSITORY_URL}">GitHub</a><a class="quiet" href="/notices.txt">Third-party notices</a></span>`,
    "demo/index.html",
  );
  writeFileSync(join(demoDir, "index.html"), demoHtml, "utf-8");

  // 3. Bundle hosted /inspect/ (Vision Debug Inspector).
  const shared = {
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    minify: true,
    sourcemap: false,
    logLevel: "warning",
    legalComments: "linked",
  };
  await build({
    ...shared,
    entryPoints: { inspect: join(browserRoot, "demo", "inspect.ts") },
    outdir: join(out, "inspect"),
  });
  for (const name of ["theme.css", "demo.css", "inspect.css"]) {
    copyFileSync(join(browserRoot, "demo", name), join(out, "inspect", name));
  }

  const inspectPresets = [
    {
      label: "Toy game (practice)",
      releaseUrl: "/demo/games/toy/release/release.json",
      imagesBase: "/demo/games/toy/images/",
      sampleFile: "/demo/games/toy/table.png",
      sampleName: "table.png",
    },
    {
      label: "One Piece (Kenbunshoku)",
      releaseUrl: `${pages.ONE_PIECE_PAGE}/resolve/${pages.ONE_PIECE_REVISION}/release.json`,
    },
  ];
  let inspectHtml = readFileSync(join(browserRoot, "demo", "inspect.html"), "utf-8");
  inspectHtml = replaceOnce(
    inspectHtml,
    "<title>Vision Debug Inspector — CardVision</title>",
    `<meta name="tabletopcv-inspect-presets" content="${escapeAttr(JSON.stringify(inspectPresets))}">\n<title>Vision Debug Inspector — TabletopCV</title>`,
    "inspect/index.html",
  );
  inspectHtml = replaceOnce(
    inspectHtml,
    "Inspect raw detector boxes, exact ONNX input crops, Top-5 bank matches, allowlist boost deltas, spatial patch scores, and explicit rejection reasons. Local developer tool only.",
    "Inspect 4-corner card quads, hand occlusion boxes, persistent board tracks, rectified crops, and Top-5 bank matches. Runs 100% in your browser — nothing is uploaded.",
    "inspect/index.html",
  );
  inspectHtml = replaceOnce(
    inspectHtml,
    `<span class="page-links">\n    <a class="quiet" href="./">Demo page</a>\n    <a class="quiet" href="score.html">Scoring page</a>\n  </span>`,
    `<span class="page-links">\n    <a class="quiet" href="/">TabletopCV</a>\n    <a class="quiet" href="/demo/">Demo</a>\n    <a class="quiet" href="${pages.REPOSITORY_URL}">GitHub</a>\n    <a class="quiet" href="/notices.txt">Third-party notices</a>\n  </span>`,
    "inspect/index.html",
  );
  writeFileSync(join(out, "inspect", "index.html"), inspectHtml, "utf-8");

  // 4. Share ONNX Runtime Web assets across /lib/ and /demo/lib/, chunking >20 MiB WASM binaries
  //    into <14 MiB static parts so every uploaded file stays strictly under Cloudflare's 25 MiB cap.
  const ortDist = dirname(browserRequire.resolve("onnxruntime-web"));
  const demoLibFiles = readdirSync(join(demoDir, "lib")).filter((f) => f.startsWith("ort-wasm-"));
  const chunkManifest = {};

  for (const name of demoLibFiles.sort()) {
    const srcPath = join(ortDist, name);
    const size = statSync(srcPath).size;
    if (name.endsWith(".wasm") && size > SPLIT_THRESHOLD_BYTES) {
      const body = readFileSync(srcPath);
      const sha256 = createHash("sha256").update(body).digest("hex");
      const parts = [];
      let offset = 0;
      let idx = 0;
      while (offset < body.length) {
        const end = Math.min(body.length, offset + MAX_CHUNK_BYTES);
        const partName = `${name}.part${idx}`;
        writeFileSync(join(out, "_chunks", partName), body.subarray(offset, end));
        parts.push(`/_chunks/${partName}`);
        offset = end;
        idx += 1;
      }
      const entry = {
        contentType: "application/wasm",
        totalBytes: body.length,
        sha256,
        parts,
      };
      chunkManifest[`/lib/${name}`] = entry;
      chunkManifest[`/demo/lib/${name}`] = entry;
      // Remove the >25 MiB raw copy from /demo/lib/ — Worker streams it from /_chunks/.
      unlinkSync(join(demoDir, "lib", name));
    } else {
      copyFileSync(srcPath, join(out, "lib", name));
    }
  }

  writeFileSync(join(out, "_chunks", "manifest.json"), `${JSON.stringify(chunkManifest, null, 2)}\n`, "utf-8");

  // 5. Enforce Cloudflare Workers Static Assets 25 MiB per-file limit across the entire output tree.
  const allFiles = walkFiles(out);
  const oversized = allFiles.filter((f) => f.bytes >= CLOUDFLARE_MAX_ASSET_BYTES);
  if (oversized.length > 0) {
    throw new Error(
      `Cloudflare 25 MiB asset limit exceeded: ${oversized.map((f) => `${f.rel} (${(f.bytes / 1048576).toFixed(2)} MiB)`).join(", ")}`,
    );
  }

  return { out, files: allFiles, chunkManifest };
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === "--toy" && argv[i + 1]) args.toy = argv[++i];
    else if (tok === "--out" && argv[i + 1]) args.out = argv[++i];
    else throw new Error(`Unknown or incomplete argument: ${tok}`);
  }
  return args;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = parseArgs(process.argv.slice(2));
  const result = await buildSite(args);
  const maxFile = result.files.reduce((best, cur) => (cur.bytes > best.bytes ? cur : best), { rel: "", bytes: 0 });
  const chunked = Object.keys(result.chunkManifest);
  console.log(
    `Built tabletop.cv site in ${result.out}: ${result.files.length} files, largest asset ${maxFile.rel} (${(maxFile.bytes / 1048576).toFixed(2)} MiB < 25 MiB cap); chunked WASM routes: ${chunked.join(", ") || "none"}`,
  );
}
