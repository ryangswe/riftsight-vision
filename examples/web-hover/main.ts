// SPDX-License-Identifier: Apache-2.0
// Minimal interactive hover overlay on a <video> element using `@tabletopcv/core`.
// Typechecked in CI against the packed `@tabletopcv/core` tarball (`browser/test/pack-core.test.ts`).

import {
  analyzeFrame,
  captureFrame,
  hoverAt,
  loadRelease,
  loadSpatial,
  type FrameAnalysis,
  type LoadedRelease,
  type LoadOptions,
} from "@tabletopcv/core";

export interface HoverStarterConfig {
  /** URL of your game's pinned `release.json`. */
  releaseUrl: string;
  /** Optional URL of `spatial.json` (or `spatial.bin`) for single-pass occlusion/glare verification. */
  spatialUrl?: string;
  /** Optional ONNX Runtime Web asset paths (folder URL or split `{ mjs, wasm }` map). */
  wasmPaths?: LoadOptions["wasmPaths"];
}

export async function mountVideoHover(
  video: HTMLVideoElement,
  tooltip: HTMLElement,
  status: HTMLElement,
  config: HoverStarterConfig,
): Promise<{ dispose: () => Promise<void> }> {
  const loaded: LoadedRelease = await loadRelease(config.releaseUrl, {
    ...(config.wasmPaths !== undefined ? { wasmPaths: config.wasmPaths } : {}),
    onProgress(p) {
      status.textContent =
        p.phase === "downloading"
          ? `Downloading release${p.bytes !== null ? ` (${(p.bytes / 1e6).toFixed(1)} MB)` : ""}…`
          : "Preparing ONNX Runtime sessions…";
    },
  });

  if (config.spatialUrl) {
    const { stage, mode } = await loadSpatial(loaded, config.spatialUrl);
    loaded.pipeline.setSpatial(stage);
    status.textContent = `Ready (${loaded.release.game}, ${loaded.cards.length} cards, spatial: ${mode}). Hover a card.`;
  } else {
    status.textContent = `Ready (${loaded.release.game}, ${loaded.cards.length} cards). Hover a card.`;
  }

  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("2D canvas context unavailable");

  let lastAnalysis: FrameAnalysis | null = null;
  let busy = false;
  let pendingPointer: { clientX: number; clientY: number } | null = null;

  function renderTooltip(analysis: FrameAnalysis, clientX: number, clientY: number): void {
    const rect = video.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) return;
    const fx = ((clientX - rect.left) / rect.width) * analysis.frame.width;
    const fy = ((clientY - rect.top) / rect.height) * analysis.frame.height;
    const hit = hoverAt(analysis, fx, fy);
    if (hit.cardId && hit.name) {
      tooltip.textContent = `${hit.name} (${hit.cardId})`;
      tooltip.style.left = `${Math.round(clientX - rect.left + 12)}px`;
      tooltip.style.top = `${Math.round(clientY - rect.top + 12)}px`;
      tooltip.style.display = "block";
    } else {
      tooltip.style.display = "none";
    }
  }

  async function sampleAtPointer(clientX: number, clientY: number): Promise<void> {
    if (video.videoWidth === 0 || video.videoHeight === 0) return;
    if (busy) {
      pendingPointer = { clientX, clientY };
      return;
    }
    busy = true;
    try {
      const rect = video.getBoundingClientRect();
      // `captureFrame` draws the video at `runtime.analysisWidth` and returns a transferable
      // ImageBitmap (handy if you move inference into a Web Worker). On the main thread, read
      // RGBA pixels from `canvas` and release the bitmap immediately.
      const captured = await captureFrame(video, canvas, ctx!, loaded.release.runtime.analysisWidth);
      const frame = ctx!.getImageData(0, 0, canvas.width, canvas.height);
      captured.bitmap.close();

      const focus =
        rect.width > 0 && rect.height > 0
          ? {
              x: ((clientX - rect.left) / rect.width) * frame.width,
              y: ((clientY - rect.top) / rect.height) * frame.height,
            }
          : null;

      lastAnalysis = await analyzeFrame(loaded, frame, captured.videoTimeSec, {
        focus,
        focusOnly: true,
        tracks: false,
      });
      renderTooltip(lastAnalysis, clientX, clientY);
    } finally {
      busy = false;
      const next = pendingPointer;
      pendingPointer = null;
      if (next) void sampleAtPointer(next.clientX, next.clientY);
    }
  }

  const onPointerMove = (e: PointerEvent): void => {
    if (lastAnalysis) renderTooltip(lastAnalysis, e.clientX, e.clientY);
    void sampleAtPointer(e.clientX, e.clientY);
  };
  const onPointerLeave = (): void => {
    tooltip.style.display = "none";
  };

  video.addEventListener("pointermove", onPointerMove);
  video.addEventListener("pointerleave", onPointerLeave);

  return {
    async dispose() {
      video.removeEventListener("pointermove", onPointerMove);
      video.removeEventListener("pointerleave", onPointerLeave);
      await loaded.dispose();
    },
  };
}

// Auto-mount when loaded by `index.html`:
if (typeof document !== "undefined") {
  const video = document.getElementById("video");
  const tooltip = document.getElementById("tooltip");
  const status = document.getElementById("status");
  if (video instanceof HTMLVideoElement && tooltip && status) {
    void mountVideoHover(video, tooltip, status, {
      releaseUrl: "/release/release.json",
      spatialUrl: "/release/spatial.json",
      // Example split wasmPaths for static hosts with a 25 MiB per-file limit:
      wasmPaths: {
        mjs: "/ort/ort-wasm-simd-threaded.jsep.mjs",
        wasm: "https://cdn.example.com/ort/ort-wasm-simd-threaded.jsep.wasm",
      },
    });
  }
}
