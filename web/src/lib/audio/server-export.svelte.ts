// Server-side export (ADR-0018 §6c): submits a render job to oxidaw-server,
// polls for completion, then downloads the file via a presigned URL.
// Only available when the project is in the account and the server has
// object storage.

import { account } from '../account/account.svelte';
import { API_BASE, ApiError } from '../api/client';
import type { Project } from '../project/model';
import type { ExportFormat } from './export-encode';

export type ServerExportState =
  | { status: 'idle' }
  | { status: 'submitting' }
  | { status: 'queued'; jobId: string }
  | { status: 'rendering'; jobId: string }
  | { status: 'done'; fileName: string }
  | { status: 'error'; message: string };

/** The server's render job status, as returned by GET /exports/{id}. */
interface ServerJob {
  id: string;
  status: 'pending' | 'running' | 'done' | 'failed';
  error: string | null;
  output_bytes: number | null;
  finished_at_ms: number | null;
}

const POLL_INTERVAL_MS = 2000;
const MAX_POLLS = 600; // 20 minutes

class ServerExportStore {
  state = $state<ServerExportState>({ status: 'idle' });

  private pollTimer: ReturnType<typeof setTimeout> | null = null;

  /** Whether the server export is available for the signed-in user. */
  get available(): boolean {
    return account.available === true && account.audio === true && account.user !== null;
  }

  get busy(): boolean {
    return (
      this.state.status === 'submitting' ||
      this.state.status === 'queued' ||
      this.state.status === 'rendering'
    );
  }

  /** Submits a render job and starts polling. One at a time. */
  async start(project: Project, format: ExportFormat, tailSeconds: number): Promise<void> {
    if (this.busy) return;
    this.cancel();
    this.state = { status: 'submitting' };
    try {
      const jobId = await this.submit(project, format, tailSeconds);
      this.state = { status: 'queued', jobId };
      this.poll(project, jobId);
    } catch (error) {
      this.state = {
        status: 'error',
        message: this.errorMessage(error, 'submit'),
      };
    }
  }

  /** Cancels polling (does not delete the server-side job). */
  cancel(): void {
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.busy) this.state = { status: 'idle' };
  }

  /** Forgets a finished or failed export. */
  dismiss(): void {
    if (!this.busy) this.state = { status: 'idle' };
  }

  private async submit(
    project: Project,
    format: ExportFormat,
    tailSeconds: number,
  ): Promise<string> {
    const response = await account.api.request<{ id: string }>(
      'POST',
      '/projects/' + project.id + '/exports',
      {
        body: { format, tailSeconds },
      },
    );
    return response.id;
  }

  private poll(project: Project, jobId: string, attempt = 0): void {
    if (attempt >= MAX_POLLS) {
      this.state = { status: 'error', message: 'The render took too long. Try again.' };
      return;
    }
    this.pollTimer = setTimeout(async () => {
      try {
        const job = await account.api.request<ServerJob>('GET', '/exports/' + jobId);
        switch (job.status) {
          case 'pending':
            this.state = { status: 'queued', jobId };
            this.poll(project, jobId, attempt + 1);
            break;
          case 'running':
            this.state = { status: 'rendering', jobId };
            this.poll(project, jobId, attempt + 1);
            break;
          case 'done':
            await this.download(project, jobId);
            break;
          case 'failed':
            this.state = {
              status: 'error',
              message: job.error ?? 'The server render failed.',
            };
            break;
        }
      } catch (error) {
        this.state = {
          status: 'error',
          message: this.errorMessage(error, 'poll'),
        };
      }
    }, POLL_INTERVAL_MS);
  }

  private async download(project: Project, jobId: string): Promise<void> {
    try {
      const { url } = await account.api.request<{ url: string; expires_in: number }>(
        'GET',
        '/exports/' + jobId + '/download',
      );
      const response = await fetch(url, { credentials: 'omit' });
      if (!response.ok) throw new Error('Download failed: HTTP ' + response.status);
      const blob = await response.blob();
      const fileName = project.name + '.' + this.extensionFor(blob.type);
      this.saveBlob(blob, fileName);
      this.state = { status: 'done', fileName };
    } catch (error) {
      this.state = {
        status: 'error',
        message: this.errorMessage(error, 'download'),
      };
    }
  }

  private extensionFor(mimeType: string): string {
    if (mimeType.includes('flac')) return 'flac';
    return 'wav';
  }

  private saveBlob(blob: Blob, fileName: string): void {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  private errorMessage(error: unknown, phase: string): string {
    if (error instanceof ApiError) {
      if (error.status === 429) return 'Too many render jobs. Wait a moment and try again.';
      if (error.detail) return error.detail;
      return error.title;
    }
    if (error instanceof Error) return error.message;
    return "Couldn't " + phase + ' the server render. Check your connection and try again.';
  }
}

export const serverExportStore = new ServerExportStore();
