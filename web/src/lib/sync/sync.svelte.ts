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
// Imported audio goes to the account too (§4), each file once: the record
// lists the assets the account has. An upload sends the audio before the
// document, so another browser never opens a document whose audio isn't
// there yet; a project new to the account is the exception, since its
// audio can only be stored once the project exists. A browser opening a
// project whose audio it doesn't have fetches it from the account.

import { account } from '../account/account.svelte';
import { ApiError, type ApiClient } from '../api/client';
import { assetFile } from '../audio/opfs';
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
  /** Assets the account has; missing in records from before audio synced. */
  assets?: string[];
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
  /** An asset's stored file, or null if this browser doesn't have it. */
  assetFile?(projectId: string, assetId: string): Promise<Blob | null>;
  /** Sends a file to a presigned storage URL. */
  putFile?(url: string, file: Blob): Promise<void>;
}

interface AssetUpload {
  status: 'pending' | 'ready';
  url?: string;
}

async function putFile(url: string, file: Blob): Promise<void> {
  // Presigned: no credentials, and the URL only accepts this many bytes.
  const response = await fetch(url, { method: 'PUT', body: file, credentials: 'omit' });
  if (!response.ok) throw new Error(`storing the audio failed (${response.status})`);
}

export class Sync {
  /** Per project in the account, what its last upload attempt did. */
  status = $state<Record<string, SyncStatus>>({});
  /** A project whose upload found a newer revision on the server. */
  conflict = $state<{ id: string; revision: number } | null>(null);
  /** Why a project's last upload failed, when the server said. */
  problem = $state<Record<string, string>>({});

  readonly #deps: SyncDeps;
  // Bookkeeping that nothing renders, so plain Maps rather than SvelteMaps.
  /* eslint-disable svelte/prefer-svelte-reactivity */
  readonly #queues = new Map<string, Promise<unknown>>();
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #retryMs = new Map<string, number>();
  /* eslint-enable svelte/prefer-svelte-reactivity */

  // False once the server says it doesn't store audio (503).
  #audio = true;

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
      let current = record;
      try {
        if (current.revision !== null) current = await this.#uploadAssets(current, project);
        const { etag } = await this.#deps.api.exchange<unknown>(
          'PUT',
          `/projects/${id}${snapshot ? '?snapshot=true' : ''}`,
          {
            body: project,
            headers: current.revision === null ? {} : { 'If-Match': `"${current.revision}"` },
          },
        );
        current = { ...current, revision: revisionFrom(etag) };
        // New to the account: the project exists now, so its audio can follow.
        if (record.revision === null) {
          await putRecord(current);
          current = await this.#uploadAssets(current, project);
        }
        await putRecord({ ...current, dirty: false });
        this.status[id] = 'synced';
        delete this.problem[id];
        this.#retryMs.delete(id);
      } catch (error) {
        await this.#failed(current, error);
      }
    });
  }

  /**
   * Uploads the project's audio the account doesn't have yet, recording
   * each file once it's stored. Audio this browser doesn't have is skipped:
   * it came from the account, or its import never finished.
   */
  async #uploadAssets(record: SyncRecord, project: Project): Promise<SyncRecord> {
    const { api } = this.#deps;
    const readFile = this.#deps.assetFile ?? assetFile;
    const sent = [...(record.assets ?? [])];
    for (const { id: assetId } of project.assets) {
      if (!this.#audio || sent.includes(assetId)) continue;
      const file = await readFile(project.id, assetId);
      if (!file) continue;
      const path = `/projects/${project.id}/assets`;
      let upload: AssetUpload;
      try {
        upload = await api.request<AssetUpload>('POST', path, {
          body: { assetId, sizeBytes: file.size },
        });
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 503)) throw error;
        // Documents only on this server; the audio stays in the browser.
        this.#audio = false;
        continue;
      }
      if (upload.status === 'pending' && upload.url) {
        await (this.#deps.putFile ?? putFile)(upload.url, file);
        await api.request('POST', `${path}/${assetId}/complete`);
      }
      sent.push(assetId);
      record = { ...record, assets: [...sent] };
      await putRecord(record);
    }
    return record;
  }

  /**
   * Where to download an asset of an account project from, or null if the
   * account doesn't have it (the other browser hasn't uploaded it yet).
   */
  async assetUrl(projectId: string, assetId: string): Promise<string | null> {
    if (!this.#mine(await getRecord(projectId))) return null;
    try {
      const { url } = await this.#deps.api.request<{ url: string }>(
        'GET',
        `/projects/${projectId}/assets/${assetId}`,
      );
      return url;
    } catch (error) {
      if (error instanceof ApiError && (error.status === 404 || error.status === 503)) return null;
      throw error;
    }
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
    // Signed out (401), refused (422), over quota (507), or a server error:
    // the record stays dirty, and the next save or sign-in tries again.
    this.status[id] = 'error';
    this.problem[id] = error.message;
  }

  /** Puts a project from this browser into the signed-in account. */
  async moveToAccount(id: string): Promise<void> {
    const userId = this.#deps.userId();
    if (!userId) throw new Error('sign in to keep projects in your account');
    await this.#queue(id, () => putRecord({ id, userId, revision: null, dirty: true, assets: [] }));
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
      const project = migrateProject(body) as Project;
      await saveProject(project);
      // Its audio is the account's to send, not this browser's; what isn't
      // stored here is fetched when the project opens.
      const assets = project.assets.map((a) => a.id);
      await putRecord({ id, userId, revision: revisionFrom(etag), dirty: false, assets });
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
   * Removes an account's projects from this browser, for signing out: the
   * documents and their audio, which the account keeps.
   */
  async forget(userId: string): Promise<void> {
    const records = (await listRecords()).filter((r) => r.userId === userId);
    for (const { id, assets = [] } of records) {
      await this.#queue(id, async () => {
        clearTimeout(this.#timers.get(id));
        this.#timers.delete(id);
        const project = await loadProject(id);
        // Audio the account doesn't have (a server that stores documents
        // only) stays, so signing back in finds it.
        if (project?.assets.every((a) => assets.includes(a.id))) await deleteProject(id);
        else await request((await store('readwrite')).delete(id));
        await deleteRecord(id);
        delete this.status[id];
      });
    }
  }
}

export const sync = new Sync({ api: account.api, userId: () => account.user?.id ?? null });
