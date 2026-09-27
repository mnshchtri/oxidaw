// Keeping projects in the account (ADR-0017 §3). The browser stays the
// working copy: the session saves to IndexedDB as always, and for a
// project that is in the account, each save marks it dirty and schedules
// an upload two seconds later. Every upload names the revision it
// replaces (`If-Match`); if another browser uploaded first the server
// answers 412, and the conflict dialog lets the person choose.
//
// Which projects are in the account is recorded per project in the `sync`
// store: the account that owns it, the server revision this browser's
// copy is based on (null before the first upload), and whether it has
// changes the server hasn't seen. Work on one project is queued, so a save
// that lands during an upload is uploaded after it rather than lost.
//
// Audio isn't uploaded until 5c: a project opened in another browser has
// its tracks and clips but not their sound.

import { account } from '../account/account.svelte';
import { ApiError, type ApiClient } from '../api/client';
import { migrateProject, type Project } from '../project/model';
import { sessionStore } from '../project/session-store.svelte';
import {
  deleteProject,
  loadProject,
  request,
  saveProject,
  store,
  SYNC_STORE,
} from '../project/storage';

export interface SyncRecord {
  id: string;
  userId: string;
  /** The server revision this copy is based on; null before the first upload. */
  revision: number | null;
  dirty: boolean;
}

export type SyncStatus = 'syncing' | 'synced' | 'offline' | 'conflict' | 'error';

/** A project in the account, as the server lists it. */
export interface RemoteProject {
  id: string;
  name: string;
  revision: number;
  updatedAtMs: number;
  trackCount: number;
}

export const UPLOAD_DELAY_MS = 2000;
const RETRY_FIRST_MS = 5000;
const RETRY_MAX_MS = 5 * 60_000;

/** The revision in an `ETag` such as `"7"`. */
export function revisionFrom(etag: string | null): number | null {
  const match = etag?.match(/^"(\d+)"$/);
  return match ? Number(match[1]) : null;
}

export async function getRecord(id: string): Promise<SyncRecord | undefined> {
  const records = await store('readonly', SYNC_STORE);
  return (await request(records.get(id) as IDBRequest<SyncRecord | undefined>)) ?? undefined;
}

export async function listRecords(): Promise<SyncRecord[]> {
  return request((await store('readonly', SYNC_STORE)).getAll() as IDBRequest<SyncRecord[]>);
}

async function putRecord(record: SyncRecord): Promise<void> {
  await request((await store('readwrite', SYNC_STORE)).put(record));
}

async function deleteRecord(id: string): Promise<void> {
  await request((await store('readwrite', SYNC_STORE)).delete(id));
}

export interface SyncDeps {
  api: ApiClient;
  /** The signed-in account, or null. */
  userId(): string | null;
}

export class Sync {
  /** Per project in the account, what its last upload attempt did. */
  status = $state<Record<string, SyncStatus>>({});
  /** A project whose upload found a newer revision on the server. */
  conflict = $state<{ id: string; revision: number } | null>(null);

  readonly #deps: SyncDeps;
  // Bookkeeping that nothing renders, so plain Maps rather than SvelteMaps.
  /* eslint-disable svelte/prefer-svelte-reactivity */
  readonly #queues = new Map<string, Promise<unknown>>();
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #retryMs = new Map<string, number>();
  /* eslint-enable svelte/prefer-svelte-reactivity */

  constructor(deps: SyncDeps) {
    this.#deps = deps;
  }

  /** Listens for session saves, and uploads when the tab is hidden or back online. */
  attach(): void {
    sessionStore.onSaved = (project) => void this.noteSaved(project.id);
    document.addEventListener('visibilitychange', () => {
      // Hidden may be the last chance: the tab could be closed next.
      if (document.visibilityState === 'hidden') this.#uploadScheduled();
    });
    window.addEventListener('online', () => this.#uploadScheduled());
  }

  /** Runs `task` after every earlier task for the same project. */
  #queue<T>(id: string, task: () => Promise<T>): Promise<T> {
    const previous = this.#queues.get(id) ?? Promise.resolve();
    const next = previous.then(task, task);
    const settled = next.catch(() => undefined);
    this.#queues.set(id, settled);
    void settled.then(() => {
      if (this.#queues.get(id) === settled) this.#queues.delete(id);
    });
    return next;
  }

  #schedule(id: string, delayMs: number): void {
    clearTimeout(this.#timers.get(id));
    this.#timers.set(
      id,
      setTimeout(() => {
        this.#timers.delete(id);
        void this.upload(id);
      }, delayMs),
    );
  }

  #uploadScheduled(): void {
    for (const [id, timer] of this.#timers) {
      clearTimeout(timer);
      this.#timers.delete(id);
      void this.upload(id);
    }
  }

  #mine(record: SyncRecord | undefined): record is SyncRecord {
    return record !== undefined && record.userId === this.#deps.userId();
  }

  /** A project was saved in this browser: upload it soon if it's in the account. */
  noteSaved(id: string): Promise<void> {
    return this.#queue(id, async () => {
      const record = await getRecord(id);
      if (!this.#mine(record)) return;
      if (!record.dirty) await putRecord({ ...record, dirty: true });
      if (this.status[id] === 'conflict') return;
      // An offline project keeps saying so until an upload gets through.
      if (this.status[id] !== 'offline') this.status[id] = 'syncing';
      this.#schedule(id, UPLOAD_DELAY_MS);
    });
  }

  /**
   * Sets the status of an account project from its record, and uploads it
   * if it has changes the server hasn't seen. For a project just opened.
   */
  async watch(id: string): Promise<void> {
    const record = await getRecord(id);
    if (!this.#mine(record) || this.status[id]) return;
    if (record.dirty) await this.upload(id);
    else this.status[id] = 'synced';
  }

  /** Uploads every project of the signed-in account that has unsent changes. */
  async resume(): Promise<void> {
    const user = this.#deps.userId();
    if (!user) return;
    const dirty = (await listRecords()).filter((r) => r.userId === user && r.dirty);
    await Promise.all(dirty.map((r) => this.upload(r.id)));
  }

  /** Uploads a project now if it's in the account and has unsent changes. */
  upload(id: string, { snapshot = false } = {}): Promise<void> {
    return this.#queue(id, async () => {
      clearTimeout(this.#timers.get(id));
      this.#timers.delete(id);
      // It would only 412 again; the conflict dialog decides.
      if (this.status[id] === 'conflict') return;
      const record = await getRecord(id);
      if (!this.#mine(record) || !record.dirty) return;
      const project = await loadProject(id);
      if (!project) return;
      this.status[id] = 'syncing';
      try {
        const { etag } = await this.#deps.api.exchange<unknown>(
          'PUT',
          `/projects/${id}${snapshot ? '?snapshot=true' : ''}`,
          {
            body: project,
            headers: record.revision === null ? {} : { 'If-Match': `"${record.revision}"` },
          },
        );
        await putRecord({ ...record, revision: revisionFrom(etag), dirty: false });
        this.status[id] = 'synced';
        this.#retryMs.delete(id);
      } catch (error) {
        await this.#failed(record, error);
      }
    });
  }

  async #failed(record: SyncRecord, error: unknown): Promise<void> {
    const { id } = record;
    if (!(error instanceof ApiError)) {
      // Offline, or the server is down: try again, less and less often.
      const delay = this.#retryMs.get(id) ?? RETRY_FIRST_MS;
      this.#retryMs.set(id, Math.min(delay * 2, RETRY_MAX_MS));
      this.status[id] = 'offline';
      this.#schedule(id, delay);
      return;
    }
    if (error.status === 412) {
      this.status[id] = 'conflict';
      this.conflict = { id, revision: revisionFrom(error.etag) ?? record.revision ?? 0 };
      return;
    }
    if (error.status === 404 && record.revision !== null) {
      // Deleted from the account in another browser: it's a project in
      // this browser again, rather than being uploaded back.
      await deleteRecord(id);
      delete this.status[id];
      return;
    }
    // Signed out (401), refused (422), or a server error: the record stays
    // dirty, and the next save or sign-in tries again.
    this.status[id] = 'error';
  }

  /** Puts a project from this browser into the signed-in account. */
  async moveToAccount(id: string): Promise<void> {
    const userId = this.#deps.userId();
    if (!userId) throw new Error('sign in to keep projects in your account');
    await this.#queue(id, () => putRecord({ id, userId, revision: null, dirty: true }));
    await this.upload(id);
    if (this.status[id] !== 'synced') {
      // Leave it in this browser only, as it was, rather than half-moved.
      await this.#queue(id, () => deleteRecord(id));
      const failed = this.status[id];
      delete this.status[id];
      throw new Error(
        failed === 'offline' ? "Couldn't reach the server." : "The server didn't accept it.",
      );
    }
  }

  /** The signed-in account's projects on the server. */
  listRemote(): Promise<RemoteProject[]> {
    return this.#deps.api.request<RemoteProject[]>('GET', '/projects');
  }

  /** Replaces this browser's copy with the account's. */
  download(id: string): Promise<void> {
    return this.#queue(id, async () => {
      const userId = this.#deps.userId();
      if (!userId) throw new Error('sign in to open projects in your account');
      const { body, etag } = await this.#deps.api.exchange<unknown>('GET', `/projects/${id}`);
      await saveProject(migrateProject(body) as Project);
      await putRecord({ id, userId, revision: revisionFrom(etag), dirty: false });
      this.status[id] = 'synced';
    });
  }

  /** Resolves the conflict by uploading this browser's copy over the account's. */
  async keepMine(): Promise<void> {
    const conflict = this.conflict;
    if (!conflict) return;
    await this.#queue(conflict.id, async () => {
      const record = await getRecord(conflict.id);
      if (!this.#mine(record)) return;
      await putRecord({ ...record, revision: conflict.revision, dirty: true });
    });
    this.conflict = null;
    delete this.status[conflict.id];
    // Snapshot what's replaced, so the other browser's work is in the
    // history rather than gone.
    await this.upload(conflict.id, { snapshot: true });
  }

  /** Resolves the conflict by replacing this browser's copy with the account's. */
  async useTheirs(): Promise<void> {
    const conflict = this.conflict;
    if (!conflict) return;
    const { id } = conflict;
    const open = sessionStore.project?.id === id;
    // Closing saves pending edits first; the download then overwrites them.
    if (open) await sessionStore.close();
    await this.download(id);
    this.conflict = null;
    if (open) await sessionStore.open(id);
  }

  /**
   * Deletes a project from this browser and, when `inAccount`, from the
   * account too (it may not have been downloaded here).
   */
  async deleteEverywhere(id: string, inAccount: boolean): Promise<void> {
    await this.#queue(id, async () => {
      if (inAccount) {
        try {
          await this.#deps.api.request('DELETE', `/projects/${id}`);
        } catch (error) {
          if (!(error instanceof ApiError && error.status === 404)) throw error;
        }
      }
      clearTimeout(this.#timers.get(id));
      this.#timers.delete(id);
      if (this.#mine(await getRecord(id))) await deleteRecord(id);
      delete this.status[id];
    });
    await deleteProject(id);
  }

  /** Uploads unsent changes; false if some couldn't be. */
  async flushAll(): Promise<boolean> {
    await this.resume();
    const user = this.#deps.userId();
    return !(await listRecords()).some((r) => r.userId === user && r.dirty);
  }

  /**
   * Removes an account's projects from this browser, for signing out. The
   * documents go; imported audio stays in the browser until 5c uploads it,
   * since it isn't in the account yet.
   */
  async forget(userId: string): Promise<void> {
    const records = (await listRecords()).filter((r) => r.userId === userId);
    for (const { id } of records) {
      await this.#queue(id, async () => {
        clearTimeout(this.#timers.get(id));
        this.#timers.delete(id);
        await request((await store('readwrite')).delete(id));
        await deleteRecord(id);
        delete this.status[id];
      });
    }
  }
}

export const sync = new Sync({ api: account.api, userId: () => account.user?.id ?? null });
