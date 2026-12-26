// SPDX-License-Identifier: Apache-2.0
// Request handler for https://tabletop.cv Cloudflare Worker (Workers Static Assets + canonical
// apex redirect + streaming reassembly of >25 MiB ONNX Runtime WebGPU/WASM binary + route CSP).
// Kept separate from `index.ts` because workerd rejects non-handler named exports on the entrypoint.

export interface AssetsBinding {
  fetch(input: Request | URL | string, init?: RequestInit): Promise<Response>;
}

export interface WorkerEnv {
  ASSETS: AssetsBinding;
}

export interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

export interface ChunkManifestEntry {
  readonly contentType: string;
  readonly totalBytes: number;
  readonly sha256: string;
  readonly parts: readonly string[];
}

export type ChunkManifest = Readonly<Record<string, ChunkManifestEntry>>;

export const CANONICAL_HOST = "tabletop.cv";
export const REDIRECT_HOSTS: ReadonlySet<string> = new Set([
  "www.tabletop.cv",
  "tabletopcv.com",
  "www.tabletopcv.com",
]);

const CHUNK_MANIFEST_PATH = "/_chunks/manifest.json";

const ONE_PIECE_HF_FOLDER =
  "https://huggingface.co/ryangdev/kenbunshoku-onepiece/resolve/5526f531863381745780f4377f1cae767077ca77/";

/** Return the canonical 301 Location URL if `url` hits a secondary alias hostname, else `null`. */
export function redirectTarget(url: URL): string | null {
  const host = url.hostname.toLowerCase();
  if (!REDIRECT_HOSTS.has(host)) return null;
  return `https://${CANONICAL_HOST}${url.pathname}${url.search}`;
}

/** Route-scoped Content-Security-Policy header for `pathname`. */
export function cspForPath(pathname: string): string {
  if (pathname === "/demo" || pathname.startsWith("/demo/")) {
    return [
      "default-src 'none'",
      "script-src 'self' 'wasm-unsafe-eval'",
      "worker-src 'self' blob:",
      `connect-src 'self' ${ONE_PIECE_HF_FOLDER} https://*.hf.co`,
      "img-src 'self' blob: data:",
      "media-src 'self' blob:",
      "style-src 'self'",
      "font-src 'self'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join("; ");
  }
  if (pathname === "/inspect" || pathname.startsWith("/inspect/")) {
    return [
      "default-src 'none'",
      "script-src 'self' 'wasm-unsafe-eval'",
      "worker-src 'self' blob:",
      "connect-src 'self' https://huggingface.co/ https://*.hf.co https://*.r2.dev https://assets.riftsight.gg",
      "img-src 'self' blob: data:",
      "media-src 'self' blob:",
      "style-src 'self'",
      "font-src 'self'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join("; ");
  }
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "media-src 'self'",
    "font-src 'self'",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

function withSecurityHeaders(response: Response, pathname: string): Response {
  const headers = new Headers(response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");

  const contentType = (headers.get("content-type") ?? "").toLowerCase();
  if (contentType.includes("text/html")) {
    headers.set("Content-Security-Policy", cspForPath(pathname));
    if (!headers.has("Cache-Control")) {
      headers.set("Cache-Control", "public, max-age=300");
    }
  } else if (pathname.startsWith("/fonts/")) {
    headers.set("Cache-Control", "public, max-age=31536000, immutable");
  } else if (pathname === "/media/manifest.json") {
    headers.set("Cache-Control", "public, max-age=60");
  } else if (
    pathname.startsWith("/lib/") ||
    pathname.startsWith("/demo/lib/") ||
    pathname.startsWith("/media/") ||
    pathname.endsWith(".wasm")
  ) {
    headers.set("Cache-Control", "public, max-age=86400");
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function readChunkManifest(assets: AssetsBinding, origin: string): Promise<ChunkManifest | null> {
  const res = await assets.fetch(new URL(CHUNK_MANIFEST_PATH, origin).href);
  if (!res.ok) return null;
  try {
    return (await res.json()) as ChunkManifest;
  } catch {
    return null;
  }
}

async function serveChunkedAsset(
  entry: ChunkManifestEntry,
  method: string,
  origin: string,
  assets: AssetsBinding,
  ctx: WorkerExecutionContext,
): Promise<Response> {
  const headers = new Headers({
    "Content-Type": entry.contentType,
    "Content-Length": String(entry.totalBytes),
    "Cache-Control": "public, max-age=31536000, immutable",
    "ETag": `"${entry.sha256.slice(0, 32)}"`,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Resource-Policy": "same-origin",
  });

  if (method === "HEAD") {
    return new Response(null, { status: 200, headers });
  }

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const pipeAll = (async () => {
    const writer = writable.getWriter();
    try {
      for (const partPath of entry.parts) {
        const partRes = await assets.fetch(new URL(partPath, origin).href);
        if (!partRes.ok || !partRes.body) {
          throw new Error(`Missing chunk ${partPath} (HTTP ${partRes.status})`);
        }
        const reader = partRes.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) await writer.write(value);
        }
      }
      await writer.close();
    } catch (error) {
      try {
        await writer.abort(error);
      } catch {
        // Readable side already closed or cancelled by the client.
      }
    }
  })();

  ctx.waitUntil(pipeAll);
  return new Response(readable, { status: 200, headers });
}

export async function handleRequest(
  request: Request,
  env: WorkerEnv,
  ctx: WorkerExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);

  // 1. Canonical 301 redirect from www.tabletop.cv / tabletopcv.com / www.tabletopcv.com
  const target = redirectTarget(url);
  if (target !== null) {
    return new Response(null, {
      status: 301,
      headers: {
        Location: target,
        "Cache-Control": "public, max-age=3600",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  // 2. Keep internal chunk storage private to the Worker.
  if (url.pathname === "/_chunks" || url.pathname.startsWith("/_chunks/")) {
    return new Response("Not Found", {
      status: 404,
      headers: { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff" },
    });
  }

  // 3. Stream reassembled >25 MiB ONNX Runtime WebGPU/WASM binaries from chunked static assets.
  if ((request.method === "GET" || request.method === "HEAD") && url.pathname.endsWith(".wasm")) {
    const manifest = await readChunkManifest(env.ASSETS, url.origin);
    const entry = manifest?.[url.pathname];
    if (entry) {
      return serveChunkedAsset(entry, request.method, url.origin, env.ASSETS, ctx);
    }
  }

  // 4. Serve static assets with route-scoped security headers.
  const assetResponse = await env.ASSETS.fetch(request);
  return withSecurityHeaders(assetResponse, url.pathname);
}
