// Local project storage (docs/adr/0008): one IndexedDB object store of
// project documents, keyed by project id. Imported audio lives in OPFS
// (../audio/opfs.ts, ADR-0009); only JSON documents are stored here.

import { deleteProjectFiles } from '../audio/opfs';
import { migrateProject, validateProject, type Project } from './model';

const DB_NAME = 'oxidaw';
const DB_VERSION = 1;
const STORE = 'projects';

export interface ProjectSummary {
  id: string;
  name: string;
  updatedAtMs: number;
  trackCount: number;
}

/** Wraps an IDBRequest in a promise — IndexedDB predates promises. */
function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(STORE, { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbPromise = null; // let a later call retry instead of caching the failure
      reject(req.error ?? new Error('could not open IndexedDB'));
    };
  });
  return dbPromise;
}

async function store(mode: IDBTransactionMode): Promise<IDBObjectStore> {
  const db = await openDb();
  return db.transaction(STORE, mode).objectStore(STORE);
}

export async function listProjects(): Promise<ProjectSummary[]> {
  const all = await request((await store('readonly')).getAll() as IDBRequest<Project[]>);
  return all
    .map((p) => ({
      id: p.id,
      name: p.name,
      updatedAtMs: p.updatedAtMs,
      trackCount: p.tracks.length,
    }))
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs);
}

/** Loads and validates a project. Resolves `null` when there is no project with that id. */
export async function loadProject(id: string): Promise<Project | null> {
  const stored = await request((await store('readonly')).get(id) as IDBRequest<unknown>);
  if (!stored) return null;
  // Older documents are upgraded in memory; the next save writes them back
  // in the current schema.
  const project = migrateProject(stored) as Project;
  const problem = validateProject(project);
  if (problem) throw new Error(`stored project is invalid: ${problem}`);
  return project;
}

export async function saveProject(project: Project): Promise<void> {
  // The session's project is a Svelte $state proxy, which IndexedDB's
  // structured clone rejects. A JSON round trip yields a plain
  // document, exactly what the Rust side will read.
  const plain = JSON.parse(JSON.stringify(project)) as Project;
  const problem = validateProject(plain);
  if (problem) throw new Error(`refusing to save invalid project: ${problem}`);
  await request((await store('readwrite')).put(plain));
}

export async function deleteProject(id: string): Promise<void> {
  await request((await store('readwrite')).delete(id));
  await deleteProjectFiles(id);
}

/**
 * Asks the browser not to evict local projects under storage pressure.
 * Browsers may say no (normal); it's best-effort, and the hub states that
 * projects live in this browser only.
 */
export async function requestPersistentStorage(): Promise<boolean> {
  try {
    return (await navigator.storage?.persist?.()) ?? false;
  } catch {
    return false;
  }
}
