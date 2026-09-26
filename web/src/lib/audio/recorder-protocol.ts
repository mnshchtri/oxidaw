// Messages between the main thread (recorder-client.ts) and the recorder
// Worker (recorder-worker.ts), ADR-0012 §4. One recording at a time: the
// Worker answers `start` with `started` (or `error`) and `stop` with
// `stopped` (or `error`).

import type { TakeChannels } from './take-recorder';

export interface TakeRequest {
  /** The asset the take becomes; its file is `projects/<projectId>/audio/<assetId>`. */
  assetId: string;
  channels: TakeChannels;
}

export interface TakeResult {
  assetId: string;
  /** Timeline frame of the first sample, before latency compensation; `null` if nothing was recorded. */
  startFrame: number | null;
  frames: number;
  channels: 1 | 2;
  sizeBytes: number;
  dropout: boolean;
}

export type RecorderRequest =
  | {
      type: 'start';
      /** The engine's shared memory, which holds the control block and the capture ring. */
      memory: WebAssembly.Memory;
      shmPtr: number;
      projectId: string;
      sampleRate: number;
      takes: TakeRequest[];
    }
  /** Drain what's left, finish the files and report. Send once the engine has stopped capturing. */
  | { type: 'stop' };

export type RecorderResponse =
  | { type: 'started' }
  | { type: 'stopped'; takes: TakeResult[] }
  | { type: 'error'; message: string };
