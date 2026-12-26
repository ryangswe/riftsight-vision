// SPDX-License-Identifier: Apache-2.0
// Tests for the https://tabletop.cv Cloudflare Worker (`site/worker/handler.ts`, `site/worker/index.ts`)
// and build (`site/build.mjs`): workerd default-only export guard, canonical 301 redirects,
// private /_chunks/* blocking, byte-identical streaming reassembly of >25 MiB ORT JSEP WASM,
// route-scoped CSP & security headers, brand palette & OG/font generation, --media injection,
// and landing page structural/copy guardrails.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { CANONICAL_HOST, cspForPath, handleRequest, redirectTarget, type AssetsBinding, type WorkerExecutionContext } from "../../site/worker/handler.js";
import * as workerEntrypoint from "../../site/worker/index.js";

const browserRoot = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = dirname(browserRoot);
const siteRoot = join(repoRoot, "site");
const publicDir = join(siteRoot, "public");

function makeMemoryAssets(files: Record<string, { body: Uint8Array | string; contentType: string }>): AssetsBinding {
  return {
    async fetch(input: Request | URL | string): Promise<Response> {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      let key = url.pathname;
      if (key.endsWith("/")) key += "index.html";
      const entry = files[key];
      if (!entry) return new Response("Not Found", { status: 404 });
      const body = typeof entry.body === "string" ? new TextEncoder().encode(entry.body) : entry.body;
      const bytes = new Uint8Array(body);
      return new Response(bytes, { status: 200, headers: { "Content-Type": entry.contentType } });
    },
  };
}

function makeCtx(): { ctx: WorkerExecutionContext; flush: () => Promise<void> } {
  const pending: Promise<unknown>[] = [];
  return {
    ctx: {
      waitUntil(promise: Promise<unknown>): void {
        pending.push(promise);
      },
    },
    async flush(): Promise<void> {
      await Promise.all(pending);
    },
  };
}

function writeSyntheticToy(toy: string): void {
  mkdirSync(join(toy, "release"), { recursive: true });
  mkdirSync(join(toy, "art"), { recursive: true });
  writeFileSync(join(toy, "art", "c1.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeFileSync(join(toy, "table.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeFileSync(join(toy, "table.webm"), Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
  writeFileSync(join(toy, "release", "catalog.json"), JSON.stringify({ game: "toy", cards: [{ id: "T1", name: "One", art: "c1.png" }] }));
  writeFileSync(join(toy, "release", "detector.onnx"), "det");
  writeFileSync(join(toy, "release", "recognizer.onnx"), "rec");
  writeFileSync(join(toy, "release", "bank.json"), "{}");
  writeFileSync(join(toy, "release", "groups.json"), "{}");
  writeFileSync(
    join(toy, "release", "release.json"),
    JSON.stringify({
      detector: { path: "detector.onnx" },
      recognizer: { path: "recognizer.onnx" },
      bank: { path: "bank.json" },
      identity: { groups: { path: "groups.json" } },
      catalog: { path: "catalog.json" },
    }),
  );
}

describe("tabletop.cv Cloudflare Worker", () => {
  it("exports only the default ExportedHandler from site/worker/index.ts (workerd requirement)", () => {
    expect(Object.keys(workerEntrypoint)).toEqual(["default"]);
    expect(typeof workerEntrypoint.default.fetch).toBe("function");
  });

  it("301 redirects all alias hosts to https://tabletop.cv preserving path and query", async () => {
    const assets = makeMemoryAssets({});
    const { ctx } = makeCtx();
    for (const host of ["www.tabletop.cv", "tabletopcv.com", "www.tabletopcv.com"]) {
      const req = new Request(`https://${host}/demo/?game=toy#top`);
      expect(redirectTarget(new URL(req.url))).toBe(`https://${CANONICAL_HOST}/demo/?game=toy`);
      const res = await handleRequest(req, { ASSETS: assets }, ctx);
      expect(res.status).toBe(301);
      expect(res.headers.get("Location")).toBe(`https://${CANONICAL_HOST}/demo/?game=toy`);
    }
    for (const host of ["tabletop.cv", "localhost", "127.0.0.1"]) {
      expect(redirectTarget(new URL(`http://${host}/demo/`))).toBeNull();
    }
  });

  it("blocks direct requests to /_chunks/* with 404", async () => {
    const assets = makeMemoryAssets({
      "/_chunks/manifest.json": { body: "{}", contentType: "application/json" },
      "/_chunks/part0": { body: "secret", contentType: "application/octet-stream" },
    });
    const { ctx } = makeCtx();
    for (const path of ["/_chunks", "/_chunks/", "/_chunks/manifest.json", "/_chunks/part0"]) {
      const res = await handleRequest(new Request(`https://tabletop.cv${path}`), { ASSETS: assets }, ctx);
      expect(res.status, path).toBe(404);
    }
  });

  it("streams chunked >25 MiB WASM binaries byte-identically on GET and reports exact Content-Length on HEAD", async () => {
    const part0 = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const part1 = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x42]);
    const expected = new Uint8Array([...part0, ...part1]);
    const sha256 = createHash("sha256").update(expected).digest("hex");
    const manifest = {
      "/lib/ort-wasm-simd-threaded.jsep.wasm": {
        contentType: "application/wasm",
        totalBytes: expected.length,
        sha256,
        parts: ["/_chunks/jsep.part0", "/_chunks/jsep.part1"],
      },
      "/demo/lib/ort-wasm-simd-threaded.jsep.wasm": {
        contentType: "application/wasm",
        totalBytes: expected.length,
        sha256,
        parts: ["/_chunks/jsep.part0", "/_chunks/jsep.part1"],
      },
    };
    const assets = makeMemoryAssets({
      "/_chunks/manifest.json": { body: JSON.stringify(manifest), contentType: "application/json" },
      "/_chunks/jsep.part0": { body: part0, contentType: "application/octet-stream" },
      "/_chunks/jsep.part1": { body: part1, contentType: "application/octet-stream" },
    });

    for (const route of ["/lib/ort-wasm-simd-threaded.jsep.wasm", "/demo/lib/ort-wasm-simd-threaded.jsep.wasm"]) {
      const { ctx: headCtx } = makeCtx();
      const headRes = await handleRequest(new Request(`https://tabletop.cv${route}`, { method: "HEAD" }), { ASSETS: assets }, headCtx);
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get("Content-Type")).toBe("application/wasm");
      expect(headRes.headers.get("Content-Length")).toBe(String(expected.length));
      expect(headRes.headers.get("Cache-Control")).toContain("immutable");

      const { ctx: getCtx, flush } = makeCtx();
      const getRes = await handleRequest(new Request(`https://tabletop.cv${route}`), { ASSETS: assets }, getCtx);
      expect(getRes.status).toBe(200);
      const got = new Uint8Array(await getRes.arrayBuffer());
      await flush();
      expect(got).toEqual(expected);
      expect(createHash("sha256").update(got).digest("hex")).toBe(sha256);
    }
  });

  it("applies strict route-scoped CSP (including font-src 'self') and security headers on /, /demo/, and /inspect/", async () => {
    const assets = makeMemoryAssets({
      "/index.html": { body: "<!doctype html><html></html>", contentType: "text/html; charset=utf-8" },
      "/demo/index.html": { body: "<!doctype html><html></html>", contentType: "text/html; charset=utf-8" },
      "/inspect/index.html": { body: "<!doctype html><html></html>", contentType: "text/html; charset=utf-8" },
      "/fonts/inter-latin-wght-normal.woff2": { body: "woff", contentType: "font/woff2" },
      "/media/manifest.json": { body: "{}", contentType: "application/json" },
      "/media/reel-web.mp4": { body: "mp4", contentType: "video/mp4" },
    });
    const { ctx } = makeCtx();

    const rootRes = await handleRequest(new Request("https://tabletop.cv/"), { ASSETS: assets }, ctx);
    const rootCsp = rootRes.headers.get("Content-Security-Policy") ?? "";
    expect(rootCsp).toBe(cspForPath("/"));
    expect(rootCsp).not.toContain("'wasm-unsafe-eval'");
    expect(rootCsp).not.toContain("'unsafe-inline'");
    expect(rootCsp).not.toContain("'unsafe-eval'");
    expect(rootCsp).toContain("font-src 'self'");
    expect(rootCsp).toContain("frame-ancestors 'none'");
    expect(rootRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(rootRes.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(rootRes.headers.get("X-Frame-Options")).toBe("DENY");

    const demoCsp = (await handleRequest(new Request("https://tabletop.cv/demo/"), { ASSETS: assets }, ctx)).headers.get("Content-Security-Policy") ?? "";
    expect(demoCsp).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(demoCsp).toContain("worker-src 'self' blob:");
    expect(demoCsp).toContain("font-src 'self'");
    expect(demoCsp).toContain("https://huggingface.co/ryangdev/kenbunshoku-onepiece/");

    const inspectCsp = (await handleRequest(new Request("https://tabletop.cv/inspect/"), { ASSETS: assets }, ctx)).headers.get("Content-Security-Policy") ?? "";
    expect(inspectCsp).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(inspectCsp).toContain("worker-src 'self' blob:");
    expect(inspectCsp).toContain("font-src 'self'");
    expect(inspectCsp).toContain("https://huggingface.co/");

    const fontRes = await handleRequest(new Request("https://tabletop.cv/fonts/inter-latin-wght-normal.woff2"), { ASSETS: assets }, ctx);
    expect(fontRes.headers.get("Cache-Control")).toContain("immutable");

    const mediaManifestRes = await handleRequest(new Request("https://tabletop.cv/media/manifest.json"), { ASSETS: assets }, ctx);
    expect(mediaManifestRes.headers.get("Cache-Control")).toBe("public, max-age=60");

    const mediaVideoRes = await handleRequest(new Request("https://tabletop.cv/media/reel-web.mp4"), { ASSETS: assets }, ctx);
    expect(mediaVideoRes.headers.get("Cache-Control")).toBe("public, max-age=86400");
  });
});

describe("tabletop.cv brand system, landing page & build guardrails", () => {
  const work = mkdtempSync(join(tmpdir(), "tabletopcv-site-test-"));
  afterAll(() => rmSync(work, { recursive: true, force: true }));

  it("enforces brand palette tokens, concise jargon-free copy, OG metadata, accessible tabs/copy-buttons, and zero inline styles/scripts", () => {
    const html = readFileSync(join(publicDir, "index.html"), "utf-8");
    expect(html).toContain(
      '<h1 id="hero-title">Open card vision for <span class="lockon">any TCG.<b aria-hidden="true"><i></i><i></i><i></i><i></i></b></span></h1>',
    );

    // Zero inline style/script attributes (keeps strict CSP clean) and no spaced percent signs.
    expect(html).not.toMatch(/\sstyle="/i);
    expect(html).not.toMatch(/\sonclick="/i);
    expect(html).not.toMatch(/\d\s+%/);

    // Zero banned AI-slop hype words, ML jargon, or retired lime green.
    const lower = html.toLowerCase();
    for (const banned of ["supercharge", "revolutionize", "seamless", "game-changer", "cvspat", "sutherland", "#c4f042", "#7c3aed"]) {
      expect(lower, `banned term ${banned}`).not.toContain(banned);
    }

    // Modern Web Guidance accessible tabs, dark-mode toggle & copy buttons + OG/Twitter metadata + required links.
    expect(html).toContain('<meta name="color-scheme" content="light dark">');
    expect(html).toContain('<script src="/theme-init.js"></script>');
    expect(html).toContain('id="theme-toggle"');
    expect(html).toContain('role="tablist"');
    expect(html).toContain('focusgroup="tablist nomemory"');
    expect(html).toContain('hidden="until-found"');
    expect(html).toContain('command="--copy"');
    expect(html).toContain('property="og:image" content="https://tabletop.cv/og-image.png"');
    expect(html).toContain('name="twitter:card" content="summary_large_image"');
    expect(html).toContain('href="/demo/"');
    expect(html).toContain('href="/inspect/"');
    expect(html).toContain('href="/notices.txt"');
    expect(html).toContain("support@tabletop.cv");
    expect(html).not.toContain("hello@");
    expect(html).toContain('id="community-projects"');
  });

  it("matches live Cloudflare Worker configuration in site/wrangler.jsonc", () => {
    const raw = readFileSync(join(siteRoot, "wrangler.jsonc"), "utf-8").replace(/^\s*\/\/.*$/gm, "");
    const cfg = JSON.parse(raw) as {
      name: string;
      workers_dev: boolean;
      observability: { enabled: boolean; traces: { enabled: boolean } };
      routes: Array<{ pattern: string; custom_domain: boolean }>;
      assets: { directory: string; binding: string; run_worker_first: boolean };
    };
    expect(cfg.name).toBe("tabletop-cv");
    expect(cfg.workers_dev).toBe(false);
    expect(cfg.observability).toEqual({ enabled: true, traces: { enabled: true } });
    expect(cfg.routes.map((r) => r.pattern)).toEqual([
      "tabletop.cv",
      "www.tabletop.cv",
      "tabletopcv.com",
      "www.tabletopcv.com",
    ]);
    expect(cfg.routes.every((r) => r.custom_domain === true)).toBe(true);
    expect(cfg.assets).toEqual({ directory: "./dist", binding: "ASSETS", run_worker_first: true });
  });

  it("builds site/dist with fonts, 1200x630 og-image.png, One Piece first on /demo/, and byte-identical chunked JSEP WASM", async () => {
    const toy = join(work, "toy");
    writeSyntheticToy(toy);
    const out = join(work, "dist");

    // @ts-expect-error: plain .mjs build script without declarations
    const { buildSite, CLOUDFLARE_MAX_ASSET_BYTES } = await import("../../site/build.mjs");
    const built = (await buildSite({ toy, out })) as {
      files: Array<{ rel: string; bytes: number; full: string }>;
      chunkManifest: Record<string, { totalBytes: number; sha256: string; parts: string[] }>;
    };

    expect(built.files.every((f) => f.bytes < CLOUDFLARE_MAX_ASSET_BYTES)).toBe(true);
    expect(existsSync(join(out, "index.html"))).toBe(true);
    expect(existsSync(join(out, "brand.css"))).toBe(true);
    expect(existsSync(join(out, "theme-init.js"))).toBe(true);
    expect(existsSync(join(out, "demo", "index.html"))).toBe(true);
    expect(existsSync(join(out, "inspect", "index.html"))).toBe(true);
    expect(existsSync(join(out, "notices.txt"))).toBe(true);
    expect(existsSync(join(out, "favicon.svg"))).toBe(true);
    expect(existsSync(join(out, "og-image.png"))).toBe(true);
    expect(existsSync(join(out, "fonts", "bricolage-grotesque-latin-opsz-normal.woff2"))).toBe(true);
    expect(existsSync(join(out, "fonts", "inter-latin-wght-normal.woff2"))).toBe(true);
    expect(existsSync(join(out, "fonts", "martian-mono-latin-wght-normal.woff2"))).toBe(true);

    // Verify generated og-image.png is a valid 1200x630 PNG (IHDR header check).
    const ogBytes = readFileSync(join(out, "og-image.png"));
    expect(ogBytes.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(ogBytes.readUInt32BE(16)).toBe(1200);
    expect(ogBytes.readUInt32BE(20)).toBe(630);

    // Verify SIL OFL font licenses are appended into notices.txt.
    const noticesText = readFileSync(join(out, "notices.txt"), "utf-8");
    expect(noticesText).toContain("Bricolage Grotesque");
    expect(noticesText).toContain("Inter");
    expect(noticesText).toContain("Martian Mono");
    expect(noticesText).toContain("SIL OPEN FONT LICENSE");

    // Verify /demo/ puts real One Piece models FIRST (not Toy practice) and shares the brand header.
    const demoHtml = readFileSync(join(out, "demo", "index.html"), "utf-8");
    const gamesMatch = demoHtml.match(/<meta name="cardvision-games" content="([^"]+)">/);
    expect(gamesMatch).toBeTruthy();
    const gamesList = JSON.parse(
      gamesMatch![1]!.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"),
    ) as Array<{ id: string }>;
    expect(gamesList.map((g) => g.id)).toEqual(["one-piece", "local", "toy"]);
    expect(demoHtml).toContain("tcv-header--dark");
    expect(demoHtml).toContain("font-src 'self'");

    // Verify chunked JSEP WASM reassembles byte-for-byte identically to onnxruntime-web's real file.
    const ortDist = dirname(createRequire(join(browserRoot, "package.json")).resolve("onnxruntime-web"));
    const realJsep = readFileSync(join(ortDist, "ort-wasm-simd-threaded.jsep.wasm"));
    const realSha = createHash("sha256").update(realJsep).digest("hex");
    const entry = built.chunkManifest["/lib/ort-wasm-simd-threaded.jsep.wasm"];
    expect(entry).toBeDefined();
    expect(entry!.totalBytes).toBe(realJsep.length);
    expect(entry!.sha256).toBe(realSha);

    const reassembled = Buffer.concat(entry!.parts.map((p) => readFileSync(join(out, p.slice(1)))));
    expect(reassembled.length).toBe(realJsep.length);
    expect(createHash("sha256").update(reassembled).digest("hex")).toBe(realSha);
  }, 30_000);

  it("injects deploy-time real match stills, card thumbs, and reel via --media without committing binaries", async () => {
    const toy = join(work, "toy-media");
    const mediaDir = join(work, "media-in");
    const out = join(work, "dist-media");
    writeSyntheticToy(toy);

    mkdirSync(join(mediaDir, "games", "riftbound", "thumbs"), { recursive: true });
    writeFileSync(join(mediaDir, "reel-web.mp4"), Buffer.from("mp4-demo"));
    writeFileSync(join(mediaDir, "reel-poster.webp"), Buffer.from("webp-poster"));
    writeFileSync(join(mediaDir, "games", "riftbound", "still.webp"), Buffer.from("webp-still"));
    writeFileSync(join(mediaDir, "games", "riftbound", "thumbs", "OGN-251.webp"), Buffer.from("webp-thumb"));
    writeFileSync(
      join(mediaDir, "manifest.json"),
      JSON.stringify({
        reel: "reel-web.mp4",
        reelPoster: "reel-poster.webp",
        defaultGame: "riftbound",
        games: [
          {
            id: "riftbound",
            label: "Riftbound",
            still: "games/riftbound/still.webp",
            width: 1920,
            height: 1080,
            defaultCard: 0,
            hands: [{ quad: [[0.4, 0.5], [0.5, 0.5], [0.55, 0.9], [0.42, 0.9]] }],
            cards: [
              {
                index: 1,
                name: "Jinx, Loose Cannon",
                cardId: "OGN-251",
                state: "locked",
                angleDeg: 0,
                stateLabel: "Locked",
                thumb: "games/riftbound/thumbs/OGN-251.webp",
                quad: [[0.1, 0.2], [0.25, 0.2], [0.25, 0.55], [0.1, 0.55]],
                showTag: true,
              },
            ],
          },
        ],
      }),
    );

    // @ts-expect-error: plain .mjs build script without declarations
    const { buildSite } = await import("../../site/build.mjs");
    await buildSite({ toy, media: mediaDir, out });

    expect(existsSync(join(out, "media", "manifest.json"))).toBe(true);
    expect(existsSync(join(out, "media", "reel-web.mp4"))).toBe(true);
    expect(existsSync(join(out, "media", "games", "riftbound", "still.webp"))).toBe(true);
    expect(existsSync(join(out, "media", "games", "riftbound", "thumbs", "OGN-251.webp"))).toBe(true);

    const html = readFileSync(join(out, "index.html"), "utf-8");
    expect(html).toContain('<meta name="tabletopcv-media" content="/media/manifest.json">');
    expect(html).toContain('<div class="frame" id="stage-frame" data-has-media="true">');
    expect(html).toContain('src="/media/games/riftbound/still.webp"');
    expect(html).toContain('fetchpriority="high"');
    expect(html).toContain('src="/media/games/riftbound/thumbs/OGN-251.webp"');

    const manifestOut = JSON.parse(readFileSync(join(out, "media", "manifest.json"), "utf-8")) as {
      reel: string;
      games: Array<{ still: string; cards: Array<{ thumb: string }> }>;
    };
    expect(manifestOut.reel).toBe("/media/reel-web.mp4");
    expect(manifestOut.games[0]!.still).toBe("/media/games/riftbound/still.webp");
    expect(manifestOut.games[0]!.cards[0]!.thumb).toBe("/media/games/riftbound/thumbs/OGN-251.webp");
  }, 30_000);
});
