// Exporting the open session in this browser (ADR-0018 §5): the render
// Worker renders a copy of the project with a fresh engine while the
// session keeps playing, and the result is downloaded as
// `<project name>.wav`. Cancel terminates the Worker.

import type { Project } from '../project/model';
import { compileEngine, createEngineMemory } from './engine-loader';
import type { ExportFormat } from './export-encode';
import type { RenderRequest, RenderResponse } from './render-protocol';
import { sessionAudio } from './session-audio.svelte';
// Vite's `?worker` import bundles the Worker and returns its constructor.
import RenderWorker from './render-worker.ts?worker';

export type ExportState =
  | { status: 'idle' }
  | { status: 'rendering'; progress: number }
  | { status: 'done'; fileName: string }
  | { status: 'error'; message: string };

class ExportStore {
  state = $state<ExportState>({ status: 'idle' });

  private worker: Worker | null = null;
  /** Rejects the running render's promise, so `start` finishes after a cancel. */
  private abort: (() => void) | null = null;
  /** Bumped by each start and cancel, so a cancelled start can tell. */
  private run = 0;

  get busy(): boolean {
    return this.state.status === 'rendering';
  }

  /** Renders `project` and downloads it; one export at a time. */
  async start(project: Project, format: ExportFormat, tailSeconds: number): Promise<void> {
    if (this.busy) return;
    const run = ++this.run;
    this.state = { status: 'rendering', progress: 0 };
    try {
      // A plain copy: the session's project is a `$state` proxy, which
      // `postMessage` can't clone, and it may change while this renders.
      const plain = JSON.parse(JSON.stringify(project)) as Project;
      const assets = sessionAudio.renderAssets(plain);
      const memory = createEngineMemory();
      if (!memory) throw new Error('Exporting needs shared memory, which this page lacks.');
      const module = await compileEngine();
      if (run !== this.run) return; // cancelled meanwhile
      const request: RenderRequest = {
        module,
        memory,
        project: plain,
        assets,
        format,
        tailSeconds,
      };
      const bytes = await this.render(
        request,
        assets.map((a) => a.pcm.buffer),
      );
      const fileName = `${project.name}.wav`;
      download(bytes, fileName);
      this.state = { status: 'done', fileName };
    } catch (error) {
      if (run !== this.run) return;
      this.state = {
        status: 'error',
        message: error instanceof Error ? error.message : String(error),
      };
    } finally {
      if (run === this.run) this.stop();
    }
  }

  cancel(): void {
    this.run += 1;
    this.state = { status: 'idle' };
    this.stop();
  }

  private stop(): void {
    this.worker?.terminate();
    this.worker = null;
    this.abort?.();
    this.abort = null;
  }

  /** Forgets a finished or failed export. */
  dismiss(): void {
    if (!this.busy) this.state = { status: 'idle' };
  }

  private render(
    request: RenderRequest,
    transfer: Transferable[],
  ): Promise<Uint8Array<ArrayBuffer>> {
    const worker = new RenderWorker();
    this.worker = worker;
    return new Promise((resolve, reject) => {
      this.abort = () => reject(new Error('cancelled'));
      worker.onmessage = (event: MessageEvent<RenderResponse>) => {
        const message = event.data;
        if (message.type === 'progress') {
          if (this.worker === worker) {
            this.state = { status: 'rendering', progress: message.frames / message.totalFrames };
          }
        } else if (message.type === 'done') {
          resolve(message.bytes);
        } else {
          reject(new Error(message.message));
        }
      };
      worker.onerror = (event) => reject(new Error(event.message || 'the render Worker failed'));
      worker.postMessage(request, transfer);
    });
  }
}

function download(bytes: Uint8Array<ArrayBuffer>, fileName: string): void {
  const url = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.click();
  // Revoked on the next task: the download has started by then.
  setTimeout(() => URL.revokeObjectURL(url));
}

export const exportStore = new ExportStore();
