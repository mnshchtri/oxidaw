// Messages between the page and the render Worker (ADR-0018 §5).

import type { Project } from '../project/model';
import type { ExportFormat } from './export-encode';

/** An asset's decoded PCM at the project rate, copied out of the session's sample bank. */
export interface RenderAsset {
  id: string;
  channels: number;
  /** Interleaved; transferred, so the page's copy is gone after posting. */
  pcm: Float32Array<ArrayBuffer>;
}

export interface RenderRequest {
  /** The engine, compiled on the page like the worklet's. */
  module: WebAssembly.Module;
  /** A fresh shared memory for it (`createEngineMemory`). */
  memory: WebAssembly.Memory;
  /** A plain document, not the session's `$state` proxy. */
  project: Project;
  assets: RenderAsset[];
  format: ExportFormat;
  tailSeconds: number;
}

export type RenderResponse =
  | { type: 'progress'; frames: number; totalFrames: number }
  | { type: 'done'; bytes: Uint8Array<ArrayBuffer> }
  | { type: 'error'; message: string };
