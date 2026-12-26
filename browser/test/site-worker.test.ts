// SPDX-License-Identifier: Apache-2.0
// Tests for the https://tabletop.cv Cloudflare Worker (`site/worker/index.ts`) and build
// (`site/build.mjs`): canonical 301 apex redirects, private /_chunks/* blocking, byte-identical
// streaming reassembly of >25 MiB ONNX Runtime WebGPU/WASM binaries, route-scoped CSP & security
// headers, Cloudflare 25 MiB per-asset cap, and landing page structural/copy guardrails.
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
    // Canonical apex and localhost preview must NOT redirect.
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

  it("applies strict route-scoped CSP and security headers on /, /demo/, and /inspect/", async () => {
    const assets = makeMemoryAssets({
      "/index.html": { body: "<!doctype html><html></html>", contentType: "text/html; charset=utf-8" },
      "/demo/index.html": { body: "<!doctype html><html></html>", contentType: "text/html; charset=utf-8" },
      "/inspect/index.html": { body: "<!doctype html><html></html>", contentType: "text/html; charset=utf-8" },
    });
    const { ctx } = makeCtx();

    const rootRes = await handleRequest(new Request("https://tabletop.cv/"), { ASSETS: assets }, ctx);
    const rootCsp = rootRes.headers.get("Content-Security-Policy") ?? "";
    expect(rootCsp).toBe(cspForPath("/"));
    expect(rootCsp).not.toContain("'wasm-unsafe-eval'");
    expect(rootCsp).not.toContain("'unsafe-inline'");
    expect(rootCsp).not.toContain("'unsafe-eval'");
    expect(rootCsp).toContain("frame-ancestors 'none'");
    expect(rootRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(rootRes.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(rootRes.headers.get("X-Frame-Options")).toBe("DENY");

    const demoCsp = (await handleRequest(new Request("https://tabletop.cv/demo/"), { ASSETS: assets }, ctx)).headers.get("Content-Security-Policy") ?? "";
    expect(demoCsp).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(demoCsp).toContain("worker-src 'self' blob:");
    expect(demoCsp).toContain("https://huggingface.co/ryangdev/kenbunshoku-onepiece/");

    const inspectCsp = (await handleRequest(new Request("https://tabletop.cv/inspect/"), { ASSETS: assets }, ctx)).headers.get("Content-Security-Policy") ?? "";
    expect(inspectCsp).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(inspectCsp).toContain("worker-src 'self' blob:");
    expect(inspectCsp).toContain("https://huggingface.co/");
  });
});

describe("tabletop.cv landing page & build guardrails", () => {
  const work = mkdtempSync(join(tmpdir(), "tabletopcv-site-test-"));
  afterAll(() => rmSync(work, { recursive: true, force: true }));

  it("enforces taste.md copy restraint, accessible tabs/copy-buttons, and zero inline styles/scripts", () => {
    const html = readFileSync(join(publicDir, "index.html"), "utf-8");
    const h1 = html.match(/<h1[^>]*>([^<]+)<\/h1>/)?.[1]?.trim() ?? "";
    expect(h1).toBe("Open card vision for any TCG.");
    expect(h1.split(/\s+/).length).toBeLessThanOrEqual(8);

    // Zero inline style/script attributes (keeps strict CSP clean) and no spaced percent signs.
    expect(html).not.toMatch(/\sstyle="/i);
    expect(html).not.toMatch(/\sonclick="/i);
    expect(html).not.toMatch(/\d\s+%/);

    // Zero banned AI-slop hype words or hero ML jargon.
    const lower = html.toLowerCase();
    for (const banned of ["supercharge", "revolutionize", "seamless", "game-changer", "cvspat", "sutherland"]) {
      expect(lower, `banned term ${banned}`).not.toContain(banned);
    }

    // Modern Web Guidance accessible tabs & copy buttons + required navigation/footer links.
    expect(html).toContain('role="tablist"');
    expect(html).toContain('focusgroup="tablist nomemory"');
    expect(html).toContain('hidden="until-found"');
    expect(html).toContain('command="--copy"');
    expect(html).toContain('href="/demo/"');
    expect(html).toContain('href="/inspect/"');
    expect(html).toContain('href="/notices.txt"');
    expect(html).toContain("hello@tabletop.cv");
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

  it("builds site/dist under 25 MiB/file and reassembles the real ORT JSEP WASM byte-for-byte", async () => {
    // Minimal synthetic toy folder satisfying pages.mjs copyToy() (no images committed to git).
    const toy = join(work, "toy");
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

    const out = join(work, "dist");
    // @ts-expect-error: plain .mjs build script without declarations
    const { buildSite, CLOUDFLARE_MAX_ASSET_BYTES } = await import("../../site/build.mjs");
    const built = (await buildSite({ toy, out })) as {
      files: Array<{ rel: string; bytes: number; full: string }>;
      chunkManifest: Record<string, { totalBytes: number; sha256: string; parts: string[] }>;
    };

    expect(built.files.every((f) => f.bytes < CLOUDFLARE_MAX_ASSET_BYTES)).toBe(true);
    expect(existsSync(join(out, "index.html"))).toBe(true);
    expect(existsSync(join(out, "demo", "index.html"))).toBe(true);
    expect(existsSync(join(out, "inspect", "index.html"))).toBe(true);
    expect(existsSync(join(out, "notices.txt"))).toBe(true);
    expect(existsSync(join(out, "favicon.svg"))).toBe(true);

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
});
