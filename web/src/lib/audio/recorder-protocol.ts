// Messages between the main thread (recorder-client.ts) and the recorder
// Worker (recorder-worker.ts), ADR-0012 §4. One recording at a time: the
// Worker answers `start` with `started` (or `error`) and `stop` with
// `stopped` (or `error`). A loopback measurement (ADR-0014 §3) is the same
// with `calibrate` for `start`, answered on `stop` with `calibrated`: the
// input stays in memory and no files are written.

import type { CapturedInput } from './onset';
import type { TakeChannels, TakePass } from './take-recorder';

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
  /** Where each loop pass is in the file; one for a take without Loop. */
  passes: TakePass[];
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
  | {
      type: 'calibrate';
      memory: WebAssembly.Memory;
      shmPtr: number;
      /** Frames of input to keep at most. */
      capacity: number;
    }
  /** Drain what's left, finish the files and report. Send once the engine has stopped capturing. */
  | { type: 'stop' };

export type RecorderResponse =
  | { type: 'started' }
  | { type: 'stopped'; takes: TakeResult[] }
  /** `input` is `null` if the transport never played while capturing. */
  | { type: 'calibrated'; input: CapturedInput | null }
  | { type: 'error'; message: string };
