// SPDX-License-Identifier: Apache-2.0
// The recognizer's model: preprocessed crops in, one embedding per crop out.

import { createSession, float32Tensor, type InferenceSession, type SessionSetup } from "./ort.js";
import type { ExecutionProvider } from "./providers.js";

/**
 * Most crops one model run takes. A frame can ask for every proposal at once (up to the
 * detector's maximum) and then for three turned looks of each one retried; in a single run that
 * would be tens of megabytes of input and its activations, on a GPU that may be integrated. An
 * embedding depends on its own crop alone, so running in parts gives the same values.
 */
export const EMBED_MAX_BATCH = 32;

/** Single-pass output when a recognizer exposes both `embeddings` and mid-layer `spatial` `[N, C, H, W]`. */
export interface SpatialBatchResult {
  embeddings: Float32Array;
  spatial: Float32Array;
  channels: number;
  gridH: number;
  gridW: number;
}

/** What the frame recognition needs from an embedding model. Tests supply their own. */
export interface BatchEmbedder {
  /** `n` preprocessed crops, concatenated, to `n` embeddings, concatenated in the same order. */
  embedBatch(data: Float32Array, n: number): Promise<Float32Array>;
  /** Optional single-pass batch embedding + mid-layer spatial feature map `[n, C, H, W]`. */
  embedBatchWithSpatial?(data: Float32Array, n: number): Promise<SpatialBatchResult>;
}

/**
 * Run `n` concatenated crops through `run`, at most `maxBatch` at a time, and concatenate the
 * outputs in crop order (`n * dim` values). A batch that fits is one run.
 */
export async function embedInChunks(
  run: (data: Float32Array, n: number) => Promise<Float32Array>,
  data: Float32Array,
  n: number,
  dim: number,
  maxBatch: number = EMBED_MAX_BATCH,
): Promise<Float32Array> {
  if (n <= maxBatch) return run(data, n);
  const plane = data.length / n;
  const out = new Float32Array(n * dim);
  for (let start = 0; start < n; start += maxBatch) {
    const count = Math.min(maxBatch, n - start);
    // A copy, not a view: each run gets a tensor that starts at the start of its own buffer.
    const part = await run(data.slice(start * plane, (start + count) * plane), count);
    if (part.length !== count * dim) throw new Error(`unexpected embedding size ${part.length} for ${count} crops`);
    out.set(part, start * dim);
  }
  return out;
}

/** The recognizer's tensor names and sizes, as a release document states them. */
export interface EmbedderSettings {
  inputName: string;
  outputName: string;
  /** Side of the square input, in pixels (the preprocessing contract's size). */
  inputSize: number;
  /** Length of one embedding. */
  dim: number;
}

export const SPATIAL_OUTPUT_NAME = "spatial";
export const PATCH_TOKENS_OUTPUT_NAME = "patch_tokens";

type SpatialLayout = { name: string; layout: "nchw" | "npc"; shape: readonly [number, number, number] };

export class Embedder implements BatchEmbedder {
  private constructor(
    private readonly session: InferenceSession,
    /** The execution provider that initialized. */
    readonly ep: ExecutionProvider,
    private readonly settings: EmbedderSettings,
    /** How long the session took to create and to run once, on `ep`. */
    readonly setup: SessionSetup,
    /** Spatial shape `[C, H, W]` when the ONNX model exposes `spatial` or `patch_tokens`, else null. */
    readonly spatialShape: readonly [number, number, number] | null,
    private readonly spatialLayout: SpatialLayout | null,
  ) {}

  /**
   * Create a session on the first of `providers` that initializes and returns embeddings of
   * the stated size for one blank crop. That first run also pays the one-off allocation and
   * shader compilation, away from the first real frame. Returns null when no provider does.
   */
  static async create(modelBytes: Uint8Array, settings: EmbedderSettings, providers: readonly ExecutionProvider[]): Promise<Embedder | null> {
    const n = settings.inputSize;
    let detected: SpatialLayout | null = null;
    const opened = await createSession(modelBytes, providers, async (session) => {
      const out = await session.run({ [settings.inputName]: float32Tensor(new Float32Array(3 * n * n), [1, 3, n, n]) });
      if (out[settings.outputName]?.data.length !== settings.dim) return false;
      const sp = out[SPATIAL_OUTPUT_NAME];
      if (sp && sp.dims.length === 4 && sp.dims[1]! > 0 && sp.dims[2]! > 0 && sp.dims[3]! > 0) {
        detected = { name: SPATIAL_OUTPUT_NAME, layout: "nchw", shape: [sp.dims[1]!, sp.dims[2]!, sp.dims[3]!] };
      } else {
        const pt = out[PATCH_TOKENS_OUTPUT_NAME];
        if (pt && pt.dims.length === 3 && pt.dims[1]! > 0 && pt.dims[2]! > 0) {
          const side = Math.round(Math.sqrt(pt.dims[1]!));
          if (side * side === pt.dims[1]!) {
            detected = { name: PATCH_TOKENS_OUTPUT_NAME, layout: "npc", shape: [pt.dims[2]!, side, side] };
          }
        }
      }
      return true;
    });
    const layout = detected as SpatialLayout | null;
    return opened
      ? new Embedder(opened.session, opened.ep, settings, { createMs: opened.createMs, firstRunMs: opened.firstRunMs }, layout ? layout.shape : null, layout)
      : null;
  }

  /** Embed `n` preprocessed crops (concatenated channel-first tensors). The model normalizes
   *  its output to unit length. */
  async embedBatch(data: Float32Array, n: number): Promise<Float32Array> {
    return embedInChunks((chunk, count) => this.run(chunk, count), data, n, this.settings.dim);
  }

  /** Single-pass embedding + mid-layer `spatial` feature map `[n, C, H, W]` (zero second ONNX run). */
  async embedBatchWithSpatial(data: Float32Array, n: number): Promise<SpatialBatchResult> {
    if (this.spatialShape === null) {
      throw new Error(`recognizer model has no "${SPATIAL_OUTPUT_NAME}" output`);
    }
    const [channels, gridH, gridW] = this.spatialShape;
    const spatialStride = channels * gridH * gridW;
    if (n <= EMBED_MAX_BATCH) return this.runWithSpatial(data, n, channels, gridH, gridW);
    const plane = data.length / n;
    const embeddings = new Float32Array(n * this.settings.dim);
    const spatial = new Float32Array(n * spatialStride);
    for (let start = 0; start < n; start += EMBED_MAX_BATCH) {
      const count = Math.min(EMBED_MAX_BATCH, n - start);
      const part = await this.runWithSpatial(data.slice(start * plane, (start + count) * plane), count, channels, gridH, gridW);
      embeddings.set(part.embeddings, start * this.settings.dim);
      spatial.set(part.spatial, start * spatialStride);
    }
    return { embeddings, spatial, channels, gridH, gridW };
  }

  private async run(data: Float32Array, n: number): Promise<Float32Array> {
    const { inputName, outputName, inputSize, dim } = this.settings;
    const out = await this.session.run({ [inputName]: float32Tensor(data, [n, 3, inputSize, inputSize]) });
    const embeddings = out[outputName]!.data as Float32Array;
    if (embeddings.length !== n * dim) throw new Error(`unexpected embedding size ${embeddings.length} for ${n} crops`);
    return embeddings;
  }

  private async runWithSpatial(
    data: Float32Array,
    n: number,
    channels: number,
    gridH: number,
    gridW: number,
  ): Promise<SpatialBatchResult> {
    const { inputName, outputName, inputSize, dim } = this.settings;
    const layout = this.spatialLayout!;
    const out = await this.session.run({ [inputName]: float32Tensor(data, [n, 3, inputSize, inputSize]) });
    const embeddings = out[outputName]!.data as Float32Array;
    if (embeddings.length !== n * dim) throw new Error(`unexpected embedding size ${embeddings.length} for ${n} crops`);
    const raw = out[layout.name]!.data as Float32Array;
    const cells = gridH * gridW;
    const expected = n * channels * cells;
    if (raw.length !== expected) throw new Error(`unexpected spatial size ${raw.length} for ${n} crops`);
    if (layout.layout === "nchw") {
      return { embeddings, spatial: raw, channels, gridH, gridW };
    }
    // Transpose ViT patch_tokens [n, cells, channels] -> [n, channels, gridH, gridW].
    const spatial = new Float32Array(expected);
    const cropStride = channels * cells;
    for (let i = 0; i < n; i++) {
      const srcCrop = i * cropStride;
      const dstCrop = i * cropStride;
      for (let p = 0; p < cells; p++) {
        const srcCell = srcCrop + p * channels;
        for (let c = 0; c < channels; c++) {
          spatial[dstCrop + c * cells + p] = raw[srcCell + c]!;
        }
      }
    }
    return { embeddings, spatial, channels, gridH, gridW };
  }

  async release(): Promise<void> {
    await this.session.release().catch(() => undefined);
  }
}
