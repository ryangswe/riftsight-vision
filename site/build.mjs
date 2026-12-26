// SPDX-License-Identifier: Apache-2.0
// Build the complete https://tabletop.cv Cloudflare Workers Static Assets bundle into `site/dist/`:
//   /             — TabletopCV showcase landing page (`site/public/`, Palette #1 Holo Violet + Rose)
//   /brand.css    — Shared brand tokens, self-hosted variable @font-face rules, and top nav bar
//   /fonts/*      — Self-hosted Latin variable .woff2 fonts (Bricolage Grotesque, Inter, Martian Mono)
//   /demo/        — Hosted dual-tier WebGPU/WASM hover demo (One Piece first, Local, Toy practice)
//   /inspect/     — Hosted Vision Debug Inspector (4-corner quads, hands, BoardGraph, local spatial)
//   /media/*      — Optional deploy-time real match stills, card art thumbs, and 0:54 Hero Reel (--media)
//   /lib/         — Shared ONNX Runtime Web JS loader (and <=25 MiB binaries)
//   /_chunks/     — <14 MiB chunks + manifest for >25 MiB `ort-wasm-simd-threaded.jsep.wasm`
//                   streamed as a single byte-identical `application/wasm` response by `worker/index.ts`
//   /notices.txt  — Generated third-party license notices (ORT + Google + long.js + SIL OFL 1.1 fonts)
//   /favicon.svg  — Generated Palette #1 lock-on mark (no non-banner .svg committed in git)
//   /og-image.png — Generated 1200x630 Palette #1 Open Graph card via @resvg/resvg-wasm (no .png in git)
//
// Usage:
//   node site/build.mjs --toy /tmp/tabletopcv-toy [--media DIR] [--out site/dist]

import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const siteRoot = fileURLToPath(new URL(".", import.meta.url));
const repoRoot = dirname(siteRoot);
const browserRoot = join(repoRoot, "browser");
const publicDir = join(siteRoot, "public");

// Cloudflare Workers Static Assets hard limit is 25 MiB per file; split above 20 MiB to keep margin.
export const CLOUDFLARE_MAX_ASSET_BYTES = 25 * 1024 * 1024;
const SPLIT_THRESHOLD_BYTES = 20 * 1024 * 1024;
const MAX_CHUNK_BYTES = 14 * 1024 * 1024;

const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" role="img" aria-label="TabletopCV"><title>TabletopCV</title><rect width="64" height="64" rx="14" fill="#14121B"/><path d="M22 12 48 17 43 53 14 46Z" fill="#C4B5FD" stroke="#C4B5FD" stroke-width="5" stroke-linejoin="round"/><g fill="#F7F4FA" stroke="#14121B" stroke-width="2.5"><circle cx="22" cy="12" r="5"/><circle cx="48" cy="17" r="5"/><circle cx="43" cy="53" r="5"/><circle cx="14" cy="46" r="5"/></g></svg>\n`;

const FONT_ASSETS = [
  {
    pkg: "@fontsource-variable/bricolage-grotesque",
    label: "Bricolage Grotesque (Variable, SIL OFL 1.1)",
    file: "bricolage-grotesque-latin-opsz-normal.woff2",
  },
  {
    pkg: "@fontsource-variable/inter",
    label: "Inter (Variable, SIL OFL 1.1)",
    file: "inter-latin-wght-normal.woff2",
  },
  {
    pkg: "@fontsource-variable/martian-mono",
    label: "Martian Mono (Variable, SIL OFL 1.1)",
    file: "martian-mono-latin-wght-normal.woff2",
  },
];

let resvgInitPromise = null;

function darkBrandHeader(activeRoute, repoUrl) {
  const demoCurrent = activeRoute === "demo" ? ' aria-current="page"' : "";
  const inspectCurrent = activeRoute === "inspect" ? ' aria-current="page"' : "";
  return `<header class="tcv-header tcv-header--dark">
  <div class="tcv-header-inner">
    <a class="tcv-brand" href="/" aria-label="TabletopCV home">
      <svg viewBox="0 0 64 64" aria-hidden="true">
        <rect width="64" height="64" rx="14" fill="#171521" stroke="#F7F4FA" stroke-opacity="0.2" stroke-width="2"/>
        <path d="M22 12 48 17 43 53 14 46Z" fill="#C4B5FD" stroke="#C4B5FD" stroke-width="5" stroke-linejoin="round"/>
        <g fill="#F7F4FA" stroke="#14121B" stroke-width="2.5">
          <circle cx="22" cy="12" r="5"/><circle cx="48" cy="17" r="5"/><circle cx="43" cy="53" r="5"/><circle cx="14" cy="46" r="5"/>
        </g>
      </svg>
      <span>tabletop<i class="tcv-node" aria-hidden="true"></i>cv</span>
    </a>
    <nav class="tcv-nav" aria-label="Primary">
      <a href="/demo/"${demoCurrent}>Demo</a>
      <a href="/inspect/"${inspectCurrent}>Inspector</a>
      <a class="tcv-wide" href="${repoUrl}#documentation" rel="noopener noreferrer">Docs</a>
      <a href="${repoUrl}" rel="noopener noreferrer">GitHub</a>
    </nav>
  </div>
</header>`;
}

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

function buildOgSvg() {
  // Reuse the exact Bricolage Grotesque vector glyph paths from .github/banner.svg so og-image.png
  // renders crisply on every OS with loadSystemFonts: false and zero committed binary assets.
  const banner = readFileSync(join(repoRoot, ".github", "banner.svg"), "utf-8");
  const pathTags = banner.match(/<path transform="translate\((?:150 176|458\.758 176|66 240)\)[^>]+\/>/g);
  if (!pathTags || pathTags.length !== 3) {
    throw new Error(".github/banner.svg: expected 3 vector typography paths for og-image.png generation");
  }
  const [wordLeft, wordRight, tagline] = pathTags;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
<defs>
<radialGradient id="og-violet" cx="560" cy="40" r="480" gradientUnits="userSpaceOnUse">
  <stop offset="0" stop-color="#A78BFA" stop-opacity="0.38"/><stop offset="1" stop-color="#A78BFA" stop-opacity="0"/>
</radialGradient>
<radialGradient id="og-rose" cx="30" cy="600" r="440" gradientUnits="userSpaceOnUse">
  <stop offset="0" stop-color="#FF6B9D" stop-opacity="0.26"/><stop offset="1" stop-color="#FF6B9D" stop-opacity="0"/>
</radialGradient>
<pattern id="og-hatch" width="10" height="10" patternUnits="userSpaceOnUse" patternTransform="rotate(-45)">
  <rect width="10" height="10" fill="#08070C" fill-opacity="0.55"/>
  <rect width="3.5" height="10" fill="#FF6B9D" fill-opacity="0.58"/>
</pattern>
</defs>
<rect width="1200" height="630" fill="#0E0D14"/>
<g fill="none" stroke="#F7F4FA" stroke-opacity="0.08" stroke-width="1.5">
  <rect x="615" y="64" width="540" height="502" rx="22"/>
  <path d="M615 470H1155"/>
</g>
<path d="M0 0H602L546 630H0Z" fill="#F7F4FA"/>
<path d="M0 0H602L546 630H0Z" fill="url(#og-violet)"/>
<path d="M0 0H602L546 630H0Z" fill="url(#og-rose)"/>

<!-- Left paper typography: Palette #1 mark + wordmark + tagline (exact vector outlines) -->
<g transform="translate(0 126)">
  <g transform="translate(64 124)">
    <rect width="64" height="64" rx="14" fill="#14121B"/>
    <path d="M22 12 48 17 43 53 14 46Z" fill="#C4B5FD" stroke="#C4B5FD" stroke-width="5" stroke-linejoin="round"/>
    <g fill="#F7F4FA" stroke="#14121B" stroke-width="2.5">
      <circle cx="22" cy="12" r="5"/><circle cx="48" cy="17" r="5"/><circle cx="43" cy="53" r="5"/><circle cx="14" cy="46" r="5"/>
    </g>
  </g>
  ${wordLeft}
  <circle cx="443.8" cy="167.5" r="8.5" fill="#C4B5FD" stroke="#14121B" stroke-width="3.5"/>
  ${wordRight}
  ${tagline}
</g>

<!-- Right dark camera stage: 3 tilted cards with 4-corner quads, heavy top edge, and hand hatch -->
<g transform="translate(18 118) scale(0.92)">
  <g transform="translate(742 222) rotate(-8)">
    <rect x="-71.5" y="-100" width="143" height="200" rx="7" fill="#ECE6F2"/>
    <rect x="-62.5" y="-91" width="125" height="182" rx="3" fill="none" stroke="#14121B" stroke-opacity="0.22" stroke-width="1.5"/>
    <circle cx="0" cy="-22" r="34" fill="#14121B" fill-opacity="0.78"/>
    <rect x="-50" y="38" width="100" height="7" rx="3.5" fill="#14121B" fill-opacity="0.5"/>
    <rect x="-50" y="54" width="64" height="7" rx="3.5" fill="#14121B" fill-opacity="0.28"/>
  </g>
  <g transform="translate(918 238) rotate(3)">
    <rect x="-71.5" y="-100" width="143" height="200" rx="7" fill="#ECE6F2"/>
    <rect x="-62.5" y="-91" width="125" height="182" rx="3" fill="none" stroke="#14121B" stroke-opacity="0.22" stroke-width="1.5"/>
    <path d="M-44 14 0 -62 44 14Z" fill="#14121B" fill-opacity="0.78"/>
    <rect x="-50" y="38" width="100" height="7" rx="3.5" fill="#14121B" fill-opacity="0.5"/>
    <rect x="-50" y="54" width="64" height="7" rx="3.5" fill="#14121B" fill-opacity="0.28"/>
  </g>
  <g transform="translate(1112 196) rotate(6)">
    <rect x="-100" y="-71.5" width="200" height="143" rx="7" fill="#ECE6F2"/>
    <rect x="-91" y="-62.5" width="182" height="125" rx="3" fill="none" stroke="#14121B" stroke-opacity="0.22" stroke-width="1.5"/>
    <rect x="-78" y="-46" width="92" height="13" rx="2" fill="#14121B" fill-opacity="0.78"/>
    <rect x="-78" y="-23" width="92" height="13" rx="2" fill="#14121B" fill-opacity="0.78"/>
    <rect x="-78" y="0" width="92" height="13" rx="2" fill="#14121B" fill-opacity="0.78"/>
    <rect x="-78" y="23" width="92" height="13" rx="2" fill="#14121B" fill-opacity="0.78"/>
    <rect x="32" y="-44" width="46" height="7" rx="3.5" fill="#14121B" fill-opacity="0.5"/>
    <rect x="32" y="-28" width="30" height="7" rx="3.5" fill="#14121B" fill-opacity="0.28"/>
  </g>
  <!-- Lock Violet quad -->
  <polygon points="657.3,132.9 798.9,113.0 826.7,311.1 685.1,331.0" fill="none" stroke="#08070C" stroke-opacity="0.78" stroke-width="8" stroke-linejoin="round"/>
  <polygon points="657.3,132.9 798.9,113.0 826.7,311.1 685.1,331.0" fill="#C4B5FD" fill-opacity="0.12" stroke="#C4B5FD" stroke-width="3.5" stroke-linejoin="round"/>
  <line x1="657.3" y1="132.9" x2="798.9" y2="113.0" stroke="#C4B5FD" stroke-width="7.5" stroke-linecap="round"/>
  <g fill="#C4B5FD" stroke="#0E0D14" stroke-width="2.5">
    <circle cx="657.3" cy="132.9" r="6"/><circle cx="798.9" cy="113.0" r="6"/><circle cx="826.7" cy="311.1" r="6"/><circle cx="685.1" cy="331.0" r="6"/>
  </g>
  <!-- Hold Rose dashed quad + hand hatch -->
  <polygon points="851.8,134.4 994.6,141.9 984.2,341.6 841.4,334.1" fill="none" stroke="#08070C" stroke-opacity="0.78" stroke-width="8" stroke-linejoin="round"/>
  <polygon points="851.8,134.4 994.6,141.9 984.2,341.6 841.4,334.1" fill="#FF6B9D" fill-opacity="0.12" stroke="#FF6B9D" stroke-width="3.5" stroke-linejoin="round" stroke-dasharray="10 6"/>
  <line x1="851.8" y1="134.4" x2="994.6" y2="141.9" stroke="#FF6B9D" stroke-width="7.5" stroke-linecap="round"/>
  <g fill="#FF6B9D" stroke="#0E0D14" stroke-width="2.5">
    <circle cx="851.8" cy="134.4" r="6"/><circle cx="994.6" cy="141.9" r="6"/><circle cx="984.2" cy="341.6" r="6"/><circle cx="841.4" cy="334.1" r="6"/>
  </g>
  <polygon points="948,262 1054,250 1094,560 962,560" fill="url(#og-hatch)" stroke="#FF6B9D" stroke-width="2.5" stroke-dasharray="6 6"/>
  <!-- Rotated Cyan quad -->
  <polygon points="1020.0,114.4 1218.9,135.3 1204.0,277.6 1005.1,256.7" fill="none" stroke="#08070C" stroke-opacity="0.78" stroke-width="8" stroke-linejoin="round"/>
  <polygon points="1020.0,114.4 1218.9,135.3 1204.0,277.6 1005.1,256.7" fill="#5CE1E6" fill-opacity="0.12" stroke="#5CE1E6" stroke-width="3.5" stroke-linejoin="round"/>
  <line x1="1218.9" y1="135.3" x2="1204.0" y2="277.6" stroke="#5CE1E6" stroke-width="7.5" stroke-linecap="round"/>
  <g fill="#5CE1E6" stroke="#0E0D14" stroke-width="2.5">
    <circle cx="1020.0" cy="114.4" r="6"/><circle cx="1218.9" cy="135.3" r="6"/><circle cx="1204.0" cy="277.6" r="6"/><circle cx="1005.1" cy="256.7" r="6"/>
  </g>
</g>
</svg>`;
}

async function renderOgPng(browserRequire) {
  const resvgPkgDir = dirname(browserRequire.resolve("@resvg/resvg-wasm"));
  const { initWasm, Resvg } = await import(pathToFileURL(join(resvgPkgDir, "index.mjs")).href);
  if (!resvgInitPromise) {
    resvgInitPromise = initWasm(readFileSync(join(resvgPkgDir, "index_bg.wasm")));
  }
  await resvgInitPromise;
  const rendered = new Resvg(buildOgSvg(), {
    fitTo: { mode: "width", value: 1200 },
    font: { loadSystemFonts: false },
  }).render();
  return rendered.asPng();
}

function copySafeMediaFile(mediaRoot, relPath, outMediaDir) {
  if (typeof relPath !== "string" || relPath.trim() === "") {
    throw new Error(`Invalid media path: ${JSON.stringify(relPath)}`);
  }
  const cleanRel = relPath.replace(/^\/+/, "");
  const srcFull = resolve(mediaRoot, cleanRel);
  const resolvedRoot = resolve(mediaRoot);
  if (!(srcFull === resolvedRoot || srcFull.startsWith(resolvedRoot + sep))) {
    throw new Error(`Media path escapes --media directory: ${relPath}`);
  }
  if (!existsSync(srcFull)) {
    throw new Error(`Missing media asset referenced by manifest.json: ${srcFull}`);
  }
  const dstFull = join(outMediaDir, cleanRel);
  mkdirSync(dirname(dstFull), { recursive: true });
  copyFileSync(srcFull, dstFull);
  return `/media/${cleanRel.split(sep).join("/")}`;
}

function bundleDeployMedia(mediaDir, out) {
  const manifestPath = join(mediaDir, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`--media ${mediaDir}: missing manifest.json`);
  }
  const raw = JSON.parse(readFileSync(manifestPath, "utf-8"));
  if (!raw || !Array.isArray(raw.games) || raw.games.length === 0) {
    throw new Error(`--media ${mediaDir}: manifest.json must include a non-empty games[] array`);
  }

  const outMediaDir = join(out, "media");
  mkdirSync(outMediaDir, { recursive: true });

  const rewritten = {
    ...(raw.reel ? { reel: copySafeMediaFile(mediaDir, raw.reel, outMediaDir) } : {}),
    ...(raw.reelPoster ? { reelPoster: copySafeMediaFile(mediaDir, raw.reelPoster, outMediaDir) } : {}),
    defaultGame: typeof raw.defaultGame === "string" ? raw.defaultGame : raw.games[0].id,
    games: raw.games.map((game) => {
      const still = copySafeMediaFile(mediaDir, game.still, outMediaDir);
      const cards = (Array.isArray(game.cards) ? game.cards : []).map((card) => ({
        ...card,
        ...(card.thumb ? { thumb: copySafeMediaFile(mediaDir, card.thumb, outMediaDir) } : {}),
      }));
      return {
        ...game,
        still,
        cards,
      };
    }),
  };

  writeFileSync(join(outMediaDir, "manifest.json"), `${JSON.stringify(rewritten, null, 2)}\n`, "utf-8");

  const defaultGame = rewritten.games.find((g) => g.id === rewritten.defaultGame) ?? rewritten.games[0];
  const defaultCard = defaultGame.cards[defaultGame.defaultCard ?? 0] ?? defaultGame.cards[0] ?? null;
  return { rewritten, defaultGame, defaultCard };
}

export async function buildSite({ toy, media = null, out = join(siteRoot, "dist") }) {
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
  mkdirSync(join(out, "fonts"), { recursive: true });
  mkdirSync(join(out, "inspect"), { recursive: true });

  // 1. Copy self-hosted variable Latin .woff2 fonts & collect SIL OFL 1.1 notices.
  const fontNotices = [];
  for (const font of FONT_ASSETS) {
    const pkgDir = dirname(browserRequire.resolve(`${font.pkg}/package.json`));
    copyFileSync(join(pkgDir, "files", font.file), join(out, "fonts", font.file));
    const licenseText = readFileSync(join(pkgDir, "LICENSE"), "utf-8").trimEnd();
    fontNotices.push(`${"-".repeat(78)}\n${font.label}\nPackage: ${font.pkg}\n\n${licenseText}\n`);
  }

  // 2. Copy showcase landing page (/), shared brand.css, favicon.svg, og-image.png, and notices.txt.
  for (const name of ["brand.css", "site.css", "site.js"]) {
    copyFileSync(join(publicDir, name), join(out, name));
  }
  let indexHtml = readFileSync(join(publicDir, "index.html"), "utf-8");
  if (media) {
    const { defaultGame, defaultCard } = bundleDeployMedia(media, out);
    indexHtml = replaceOnce(
      indexHtml,
      "<!-- TABLETOPCV_MEDIA_META -->",
      '<meta name="tabletopcv-media" content="/media/manifest.json">',
      "index.html",
    );
    indexHtml = replaceOnce(
      indexHtml,
      '<div class="frame" id="stage-frame">',
      '<div class="frame" id="stage-frame" data-has-media="true">',
      "index.html",
    );
    const widthAttr = typeof defaultGame.width === "number" ? ` width="${defaultGame.width}"` : "";
    const heightAttr = typeof defaultGame.height === "number" ? ` height="${defaultGame.height}"` : "";
    indexHtml = replaceOnce(
      indexHtml,
      "<!-- TABLETOPCV_HERO_STILL -->",
      `<img class="stage-still" id="stage-still" src="${escapeAttr(defaultGame.still)}"${widthAttr}${heightAttr} fetchpriority="high" decoding="async" alt="${escapeAttr(`${defaultGame.label} real tabletop gameplay frame`)}">`,
      "index.html",
    );
    indexHtml = replaceOnce(
      indexHtml,
      "<!-- TABLETOPCV_HERO_THUMB -->",
      defaultCard?.thumb
        ? `<img class="thumb-img" src="${escapeAttr(defaultCard.thumb)}" alt="${escapeAttr(`${defaultCard.name} (${defaultCard.cardId ?? ""})`.trim())}">`
        : "",
      "index.html",
    );
  } else {
    indexHtml = replaceOnce(indexHtml, "  <!-- TABLETOPCV_MEDIA_META -->\n", "", "index.html");
    indexHtml = replaceOnce(indexHtml, "                <!-- TABLETOPCV_HERO_STILL -->\n", "", "index.html");
    indexHtml = replaceOnce(indexHtml, "                <!-- TABLETOPCV_HERO_THUMB -->\n", "", "index.html");
  }
  writeFileSync(join(out, "index.html"), indexHtml, "utf-8");
  writeFileSync(join(out, "favicon.svg"), FAVICON_SVG, "utf-8");
  writeFileSync(join(out, "og-image.png"), await renderOgPng(browserRequire));
  writeFileSync(join(out, "notices.txt"), `${notices.noticesFor(browserRoot).trimEnd()}\n\n${fontNotices.join("\n")}`, "utf-8");

  // 3. Build hosted /demo/ reusing browser/scripts/pages.mjs with real One Piece models FIRST.
  const demoDir = join(out, "demo");
  await pages.buildPages({ games: "one-piece,local,toy", toy, out: demoDir });

  // Unify /demo/index.html on the shared Palette #1 brand header, self-hosted fonts, and favicon.
  let demoHtml = readFileSync(join(demoDir, "index.html"), "utf-8");
  demoHtml = replaceOnce(demoHtml, "<title>Card recognition demo</title>", "<title>Live demo — TabletopCV</title>", "demo/index.html");
  demoHtml = replaceOnce(
    demoHtml,
    "style-src 'self'; base-uri 'none'",
    "style-src 'self'; font-src 'self'; base-uri 'none'",
    "demo/index.html",
  );
  demoHtml = replaceOnce(
    demoHtml,
    '<link rel="icon" href="data:,">\n<link rel="stylesheet" href="theme.css">',
    '<link rel="icon" href="/favicon.svg" type="image/svg+xml">\n<link rel="stylesheet" href="/brand.css">\n<link rel="stylesheet" href="theme.css">',
    "demo/index.html",
  );
  demoHtml = replaceOnce(
    demoHtml,
    "<body>\n<header class=\"page-head\">",
    `<body>\n${darkBrandHeader("demo", pages.REPOSITORY_URL)}\n<header class="page-head">`,
    "demo/index.html",
  );
  demoHtml = replaceOnce(
    demoHtml,
    pages.HOSTED_LINKS,
    `<span class="page-links"><a class="quiet" href="/inspect/">Replay inspector</a><a class="quiet" href="/notices.txt">Third-party notices</a></span>`,
    "demo/index.html",
  );
  writeFileSync(join(demoDir, "index.html"), demoHtml, "utf-8");

  // 4. Bundle hosted /inspect/ (Vision Debug Inspector) with shared Palette #1 header & fonts.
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
    '<link rel="icon" href="data:,">\n<link rel="stylesheet" href="theme.css">',
    '<link rel="icon" href="/favicon.svg" type="image/svg+xml">\n<link rel="stylesheet" href="/brand.css">\n<link rel="stylesheet" href="theme.css">',
    "inspect/index.html",
  );
  inspectHtml = replaceOnce(
    inspectHtml,
    '<body class="inspector-body">\n<header class="page-head">',
    `<body class="inspector-body">\n${darkBrandHeader("inspect", pages.REPOSITORY_URL)}\n<header class="page-head">`,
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
    `<span class="page-links">\n    <a class="quiet" href="/demo/">Live demo</a>\n    <a class="quiet" href="/notices.txt">Third-party notices</a>\n  </span>`,
    "inspect/index.html",
  );
  writeFileSync(join(out, "inspect", "index.html"), inspectHtml, "utf-8");

  // 5. Share ONNX Runtime Web assets across /lib/ and /demo/lib/, chunking >20 MiB WASM binaries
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

  // 6. Enforce Cloudflare Workers Static Assets 25 MiB per-file limit across the entire output tree.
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
    else if (tok === "--media" && argv[i + 1]) args.media = argv[++i];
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
