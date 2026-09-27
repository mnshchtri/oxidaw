// Main-thread handle on the decode Worker: turns its request/response
// messages into promises.

import type { DecodedAudio } from './decoder';
import type { DecodeRequest, DecodeResponse } from './decode-protocol';
// Vite's `?worker` import bundles the Worker script (and its own imports,
// including the decoder .wasm URL) and returns a constructor for it.
import DecodeWorker from './decode-worker.ts?worker';

// `Omit` over a union type distributes only when written as a conditional
// type, hence this helper: it removes `id` from each member separately.
type WithoutId<T> = T extends unknown ? Omit<T, 'id'> : never;

/** The asset's file isn't stored in this browser. */
export class MissingAudioError extends Error {}

export class DecodeClient {
  private readonly worker = new DecodeWorker();
  private nextId = 1;
  private readonly pending = new Map<number, (response: DecodeResponse) => void>();

  constructor() {
    this.worker.onmessage = (event: MessageEvent<DecodeResponse>) => {
      this.pending.get(event.data.id)?.(event.data);
      this.pending.delete(event.data.id);
    };
  }

  private request(body: WithoutId<DecodeRequest>): Promise<DecodeResponse> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.worker.postMessage({ ...body, id });
    });
  }

  private async decode(body: WithoutId<DecodeRequest>): Promise<DecodedAudio> {
    const response = await this.request(body);
    if (!response.ok) {
      throw response.missing ? new MissingAudioError(response.error) : new Error(response.error);
    }
    if (!response.audio) throw new Error('decoder returned no audio');
    return response.audio;
  }

  import(
    projectId: string,
    assetId: string,
    file: File,
    extension: string | null,
    targetRate: number,
  ): Promise<DecodedAudio> {
    return this.decode({ type: 'import', projectId, assetId, file, extension, targetRate });
  }

  load(
    projectId: string,
    assetId: string,
    extension: string | null,
    targetRate: number,
    url?: string,
  ): Promise<DecodedAudio> {
    return this.decode({ type: 'load', projectId, assetId, extension, targetRate, url });
  }

  async collectGarbage(projectId: string, keep: string[]): Promise<void> {
    const response = await this.request({ type: 'gc', projectId, keep });
    if (!response.ok) throw new Error(response.error);
  }

  /** Stops the Worker. Outstanding requests fail with "closed". */
  terminate(): void {
    this.worker.terminate();
    for (const [id, settle] of this.pending) settle({ id, ok: false, error: 'closed' });
    this.pending.clear();
  }
}
