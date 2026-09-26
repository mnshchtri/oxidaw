// Main-thread handle on the recorder Worker: one request in flight at a
// time, each answered by one response.

import type { CapturedInput } from './onset';
import type {
  RecorderRequest,
  RecorderResponse,
  TakeRequest,
  TakeResult,
} from './recorder-protocol';
import RecorderWorker from './recorder-worker.ts?worker';

export class RecorderClient {
  private readonly worker = new RecorderWorker();
  private waiting: ((response: RecorderResponse) => void) | null = null;

  constructor() {
    this.worker.onmessage = (event: MessageEvent<RecorderResponse>) => {
      const settle = this.waiting;
      this.waiting = null;
      settle?.(event.data);
    };
  }

  private async request(body: RecorderRequest): Promise<RecorderResponse> {
    if (this.waiting) throw new Error('the recorder is busy');
    const response = await new Promise<RecorderResponse>((resolve) => {
      this.waiting = resolve;
      this.worker.postMessage(body);
    });
    if (response.type === 'error') throw new Error(response.message);
    return response;
  }

  /** Opens a file per take and starts draining the capture ring. Resolves once it's ready for `CMD_CAPTURE`. */
  async start(
    memory: WebAssembly.Memory,
    shmPtr: number,
    projectId: string,
    sampleRate: number,
    takes: TakeRequest[],
  ): Promise<void> {
    await this.request({ type: 'start', memory, shmPtr, projectId, sampleRate, takes });
  }

  /** Starts a loopback measurement: keeps up to `capacity` frames of input in memory. */
  async calibrate(memory: WebAssembly.Memory, shmPtr: number, capacity: number): Promise<void> {
    await this.request({ type: 'calibrate', memory, shmPtr, capacity });
  }

  /** Ends a measurement and hands over its input. Call once the engine has applied `CMD_CAPTURE` off. */
  async stopCalibration(): Promise<CapturedInput | null> {
    const response = await this.request({ type: 'stop' });
    return response.type === 'calibrated' ? response.input : null;
  }

  /** Finishes the takes. Call once the engine has applied `CMD_CAPTURE` off. */
  async stop(): Promise<TakeResult[]> {
    const response = await this.request({ type: 'stop' });
    return response.type === 'stopped' ? response.takes : [];
  }

  terminate(): void {
    this.worker.terminate();
    this.waiting?.({ type: 'error', message: 'closed' });
    this.waiting = null;
  }
}
