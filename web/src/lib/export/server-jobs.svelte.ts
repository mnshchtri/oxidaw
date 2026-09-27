// Server-side exports (ADR-0018 §6): the dialog hands the project to the
// server, the server renders it while the account goes on working, and the
// file comes back through a presigned URL. The job is the server's record of
// that, so this store is mostly a poll: it queues the job, watches it until
// it settles, and hands back the download.
import { account } from '../account/account.svelte';
import { ApiError, type ApiClient } from '../api/client';

/** A render job as the server reports it. */
export interface ServerJob {
  id: string;
  projectId: string;
  /** The project revision this renders, so a later save can't change it. */
  revision: number;
  format: string;
  tailSeconds: number;
  status: 'pending' | 'running' | 'done' | 'failed';
  /** Why it failed, when it did. The server's own words. */
  error?: string;
  attempts: number;
  outputBytes?: number;
  createdAtMs: number;
  startedAtMs?: number;
  finishedAtMs?: number;
}

/** What the dialog says about the render it just asked for. */
export type ServerExportState =
  | { status: 'idle' }
  | { status: 'rendering'; job: ServerJob }
  | { status: 'done'; job: ServerJob }
  | { status: 'error'; message: string };

/** The formats the server renders; the browser's are WAV only. */
export const SERVER_EXPORT_FORMATS: readonly { id: string; label: string }[] = [
  { id: 'wav16', label: 'WAV 16-bit' },
  { id: 'wav24', label: 'WAV 24-bit' },
  { id: 'wav32f', label: 'WAV 32-bit float' },
  { id: 'flac16', label: 'FLAC 16-bit' },
  { id: 'flac24', label: 'FLAC 24-bit' },
];

/** How long to wait before the first look at a queued job. */
const POLL_FIRST_MS = 400;
/** The most the waits grow to. A render is seconds, a queue can be minutes. */
const POLL_MAX_MS = 4000;
/**
 * How long to keep watching one job. A stuck worker is the server's to
 * reclaim, not this tab's to poll: past this the job stays in the list and
 * the next open reads it again.
 */
const WATCH_LIMIT_MS = 10 * 60_000;

/** What the dialog calls each status. */
export const JOB_LABELS: Record<ServerJob['status'], string> = {
  pending: 'Queued',
  running: 'Rendering',
  done: 'Ready',
  failed: 'Failed',
};

function message(error: unknown): string {
  // The server's detail says which files are missing, or that the account
  // already has three running, which is more use than any generic text.
  if (error instanceof ApiError) return error.message;
  return "Couldn't reach the server. Try again when you're back online.";
}

export class ServerExports {
  /** This project's jobs, newest first. */
  jobs = $state<ServerJob[]>([]);
  /** What the dialog says about the render just asked for. */
  state = $state<ServerExportState>({ status: 'idle' });
  /** Why the list couldn't be read, when it couldn't. */
  problem = $state<string | null>(null);

  readonly #api: ApiClient;
  // Bookkeeping that nothing renders, so plain fields rather than $state.
  #watched: string | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #delay = POLL_FIRST_MS;
  #run = 0;
  #until = 0;

  constructor(api: ApiClient) {
    this.#api = api;
  }

  /** True while the job just asked for hasn't settled. */
  get busy(): boolean {
    return this.state.status === 'rendering';
  }

  /** Clears what the last render said, when it isn't still running. */
  dismiss(): void {
    if (!this.busy) this.state = { status: 'idle' };
  }

  /**
   * Stops watching a job: no more polls, and the dialog is free again. The
   * job itself carries on on the server, and is on the list next time.
   */
  stop(): void {
    this.#run += 1;
    this.#watched = null;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    if (this.busy) this.state = { status: 'idle' };
  }

  /** Reads the project's jobs, so a reopened dialog isn't a blank one. */
  async load(projectId: string): Promise<void> {
    try {
      this.jobs = await this.#api.request<ServerJob[]>('GET', `/projects/${projectId}/exports`);
      this.problem = null;
    } catch (error) {
      this.problem = message(error);
    }
  }

  /** Asks the server to render, and watches the job until it settles. */
  async render(projectId: string, format: string, tailSeconds: number): Promise<void> {
    if (this.busy) return;
    const run = ++this.#run;
    try {
      const job = await this.#api.request<ServerJob>('POST', `/projects/${projectId}/exports`, {
        body: { format, tailSeconds },
      });
      if (run !== this.#run) return;
      this.#show(job);
      this.state = { status: 'rendering', job };
      // A new render watches from the start: fast at first, since a render
      // that starts at all is usually quick.
      this.#watched = job.id;
      this.#delay = POLL_FIRST_MS;
      this.#until = Date.now() + WATCH_LIMIT_MS;
      this.#watch(projectId, run);
    } catch (error) {
      if (run !== this.#run) return;
      this.state = { status: 'error', message: message(error) };
    }
  }

  /** Downloads a finished job through the server's presigned URL. */
  async download(job: ServerJob): Promise<void> {
    if (job.status !== 'done') return;
    try {
      const { url, filename } = await this.#api.request<{
        url: string;
        filename: string;
        expiresIn: number;
      }>('GET', `/exports/${job.id}/download`);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      // In the document, so the click counts everywhere; a link that isn't
      // connected is ignored by some browsers.
      document.body.append(link);
      link.click();
      link.remove();
    } catch (error) {
      this.state = { status: 'error', message: message(error) };
    }
  }

  /** Deletes a job and its file, and takes it off the list. */
  async forget(job: ServerJob): Promise<void> {
    try {
      await this.#api.request<void>('DELETE', `/exports/${job.id}`);
      this.jobs = this.jobs.filter((other) => other.id !== job.id);
    } catch (error) {
      this.state = { status: 'error', message: message(error) };
    }
  }

  /** Puts a job at the head of the list, or refreshes the one already there. */
  #show(job: ServerJob): void {
    const known = this.jobs.some((other) => other.id === job.id);
    this.jobs = known
      ? this.jobs.map((other) => (other.id === job.id ? job : other))
      : [job, ...this.jobs];
  }

  /** Looks at the watched job, and again until it settles or the watch runs out. */
  #watch(projectId: string, run: number): void {
    if (run !== this.#run) return;
    if (Date.now() > this.#until) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#poll(projectId, run);
    }, this.#delay);
    // A render usually settles in seconds; a queued one can wait for a
    // worker, and there is nothing to see by looking harder.
    this.#delay = Math.min(this.#delay * 2, POLL_MAX_MS);
  }

  async #poll(projectId: string, run: number): Promise<void> {
    const watched = this.#watched;
    if (watched === null || run !== this.#run) return;
    let job: ServerJob;
    try {
      job = await this.#api.request<ServerJob>('GET', `/exports/${watched}`);
    } catch (error) {
      if (run !== this.#run) return;
      this.state = { status: 'error', message: message(error) };
      this.#watched = null;
      return;
    }
    if (run !== this.#run) return;
    this.#show(job);
    if (job.status === 'done') {
      this.#watched = null;
      this.state = { status: 'done', job };
      return;
    }
    if (job.status === 'failed') {
      // The server's own reason, which names the file it wanted.
      this.#watched = null;
      this.state = { status: 'error', message: job.error ?? 'The render failed.' };
      return;
    }
    this.#watch(projectId, run);
  }
}

export const serverExports = new ServerExports(account.api);
