import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClient } from '../api/client';
import { createProject, DEFAULT_PROJECT_OPTIONS, type Project } from '../project/model';
import { loadProject, saveProject } from '../project/storage';
import { getRecord, revisionFrom, Sync } from './sync.svelte';

// A small in-memory stand-in for the server's project routes: revisions,
// If-Match, 412 with the current ETag, and 428; and its asset routes, with
// storage as a map of presigned URLs to what was PUT there.
class FakeServer {
  docs = new Map<string, { doc: unknown; revision: number }>();
  offline = false;
  puts: { id: string; ifMatch: string | null; snapshot: boolean }[] = [];
  /** Asset id → whether its upload was completed. */
  assets = new Map<string, boolean>();
  stored = new Map<string, number>();
  /** What happened, in order: `doc`, `asset <id>`, `file <id>`, `complete <id>`. */
  log: string[] = [];
  /** A status every asset request answers with, as a server without storage (503). */
  assetStatus: number | null = null;

  fetch: typeof fetch = async (input, init) => {
    if (this.offline) throw new TypeError('Failed to fetch');
    const url = new URL(String(input), 'http://app');
    const [, , , , id = '', sub, assetId, action] = url.pathname.split('/');
    if (sub === 'assets') return this.#asset(id, init?.method, assetId, action, init?.body);
    if (init?.method === 'PUT') this.log.push('doc');
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const current = this.docs.get(id);
    const etag = (revision: number) => ({ etag: `"${revision}"` });
    switch (init?.method) {
      case 'GET':
        if (url.pathname === '/api/v1/projects') {
          return json([...this.docs.entries()].map(([id, { revision }]) => ({ id, revision })));
        }
        return current ? json(current.doc, 200, etag(current.revision)) : problem(404);
      case 'PUT': {
        const ifMatch = headers['If-Match'] ?? null;
        this.puts.push({ id, ifMatch, snapshot: url.searchParams.has('snapshot') });
        const doc = JSON.parse(String(init.body)) as unknown;
        if (!current) {
          if (ifMatch) return problem(404);
          this.docs.set(id, { doc, revision: 1 });
          return json({ id, revision: 1 }, 201, etag(1));
        }
        if (!ifMatch) return problem(428);
        if (ifMatch !== `"${current.revision}"`) return problem(412, etag(current.revision));
        const revision = current.revision + 1;
        this.docs.set(id, { doc, revision });
        return json({ id, revision }, 200, etag(revision));
      }
      case 'DELETE':
        return this.docs.delete(id) ? new Response(null, { status: 204 }) : problem(404);
      default:
        return problem(405);
    }
  };

  #asset(
    project: string,
    method: string | undefined,
    assetId: string | undefined,
    action: string | undefined,
    body: unknown,
  ): Response {
    if (this.assetStatus) return problem(this.assetStatus);
    if (!this.docs.has(project)) return problem(404);
    if (method === 'POST' && !assetId) {
      const { assetId: id, sizeBytes } = JSON.parse(String(body)) as {
        assetId: string;
        sizeBytes: number;
      };
      this.log.push(`asset ${id}`);
      if (this.assets.get(id)) return json({ status: 'ready' });
      this.assets.set(id, false);
      return json({ status: 'pending', url: `https://s3/${id}?size=${sizeBytes}`, expiresIn: 900 });
    }
    if (method === 'POST' && action === 'complete') {
      this.log.push(`complete ${assetId}`);
      if (!this.stored.has(assetId!)) return problem(409);
      this.assets.set(assetId!, true);
      return json({ status: 'ready' });
    }
    if (method === 'GET' && this.assets.get(assetId!)) {
      return json({ url: `https://s3/${assetId}`, expiresIn: 900 });
    }
    return problem(404);
  }

  /** The `putFile` dependency: the browser's PUT to storage. */
  putFile = (url: string, file: Blob): Promise<void> => {
    const id = new URL(url).pathname.slice(1);
    this.log.push(`file ${id}`);
    this.stored.set(id, file.size);
    return Promise.resolve();
  };

  /** Another browser's upload. */
  editElsewhere(id: string, name: string): void {
    const current = this.docs.get(id)!;
    const doc = { ...(current.doc as Project), name };
    this.docs.set(id, { doc, revision: current.revision + 1 });
  }
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function problem(status: number, headers: Record<string, string> = {}): Response {
  return json({ type: 'about:blank', title: 'Problem', status }, status, {
    'content-type': 'application/problem+json',
    ...headers,
  });
}

let server: FakeServer;
let user: string | null;
let sync: Sync;
/** This browser's stored audio, by asset id. */
let files: Map<string, Blob>;

beforeEach(() => {
  vi.useRealTimers();
  server = new FakeServer();
  user = crypto.randomUUID();
  const api = new ApiClient(
    { token: () => 't', refresh: () => Promise.resolve(null) },
    server.fetch,
  );
  files = new Map();
  sync = new Sync({
    api,
    userId: () => user,
    assetFile: (_project, asset) => Promise.resolve(files.get(asset) ?? null),
    putFile: server.putFile,
  });
});

/** An import: the file stored in this browser, and the asset in the project. */
async function importAudio(project: Project, size = 100): Promise<string> {
  const id = crypto.randomUUID();
  files.set(id, new Blob([new Uint8Array(size)]));
  project.assets.push({
    id,
    name: 'Take',
    fileName: 'take.wav',
    mimeType: 'audio/wav',
    sizeBytes: size,
    sourceSampleRate: 48000,
    channels: 1,
    frames: 10,
  });
  await saveProject(project);
  return id;
}

async function localProject(name: string): Promise<Project> {
  const project = createProject({ ...DEFAULT_PROJECT_OPTIONS, name });
  await saveProject(project);
  return project;
}

/** An edit in this browser, as the session saves it. */
async function editHere(project: Project, name: string): Promise<void> {
  project.name = name;
  project.updatedAtMs += 1;
  await saveProject(project);
  await sync.noteSaved(project.id);
}

describe('revisionFrom', () => {
  it('reads strong revision tags only', () => {
    expect(revisionFrom('"12"')).toBe(12);
    expect(revisionFrom('W/"12"')).toBeNull();
    expect(revisionFrom(null)).toBeNull();
  });
});

describe('Sync', () => {
  it('moves a project to the account and uploads later edits with If-Match', async () => {
    const project = await localProject('Moved');
    await sync.moveToAccount(project.id);
    expect(sync.status[project.id]).toBe('synced');
    expect(server.docs.get(project.id)?.revision).toBe(1);
    expect(await getRecord(project.id)).toMatchObject({ userId: user, revision: 1, dirty: false });

    await editHere(project, 'Edited');
    expect(await getRecord(project.id)).toMatchObject({ dirty: true });
    await sync.upload(project.id);
    expect(server.puts.at(-1)).toEqual({ id: project.id, ifMatch: '"1"', snapshot: false });
    expect((server.docs.get(project.id)?.doc as Project).name).toBe('Edited');
    expect(await getRecord(project.id)).toMatchObject({ revision: 2, dirty: false });
  });

  it('uploads two seconds after the last save', async () => {
    const project = await localProject('Debounced');
    await sync.moveToAccount(project.id);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await editHere(project, 'One');
    await editHere(project, 'Two');
    await vi.advanceTimersByTimeAsync(1900);
    expect(server.puts).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    await vi.waitFor(() => expect(server.puts).toHaveLength(2));
    await vi.waitFor(async () =>
      expect(await getRecord(project.id)).toMatchObject({ dirty: false }),
    );
  });

  it('ignores saves of projects that are not in the account', async () => {
    const project = await localProject('Local only');
    await editHere(project, 'Still local');
    expect(await getRecord(project.id)).toBeUndefined();
    await sync.upload(project.id);
    expect(server.puts).toHaveLength(0);
  });

  it('keeps changes dirty while offline and retries', async () => {
    const project = await localProject('Offline');
    await sync.moveToAccount(project.id);
    server.offline = true;
    await editHere(project, 'Offline edit');
    await sync.upload(project.id);
    expect(sync.status[project.id]).toBe('offline');
    expect(await getRecord(project.id)).toMatchObject({ dirty: true });

    server.offline = false;
    expect(await sync.flushAll()).toBe(true);
    expect(sync.status[project.id]).toBe('synced');
  });

  it('refuses to half-move a project when the server is unreachable', async () => {
    const project = await localProject('Unreachable');
    server.offline = true;
    await expect(sync.moveToAccount(project.id)).rejects.toThrow(/reach/);
    expect(await getRecord(project.id)).toBeUndefined();
    expect(sync.status[project.id]).toBeUndefined();
  });

  it('reports a conflict and keeps this version on request', async () => {
    const project = await localProject('Mine');
    await sync.moveToAccount(project.id);
    server.editElsewhere(project.id, 'Theirs');
    await editHere(project, 'Mine, edited');
    await sync.upload(project.id);
    expect(sync.status[project.id]).toBe('conflict');
    expect(sync.conflict).toEqual({ id: project.id, revision: 2 });

    // No more uploads while it's unresolved.
    await editHere(project, 'Mine, edited again');
    await sync.upload(project.id);
    expect(server.puts.filter((p) => p.ifMatch === '"1"')).toHaveLength(1);

    await sync.keepMine();
    expect(sync.conflict).toBeNull();
    expect(server.puts.at(-1)).toEqual({ id: project.id, ifMatch: '"2"', snapshot: true });
    expect((server.docs.get(project.id)?.doc as Project).name).toBe('Mine, edited again');
    expect(sync.status[project.id]).toBe('synced');
  });

  it('uses the other version on request', async () => {
    const project = await localProject('Mine');
    await sync.moveToAccount(project.id);
    server.editElsewhere(project.id, 'Theirs');
    await editHere(project, 'Mine, edited');
    await sync.upload(project.id);

    await sync.useTheirs();
    expect(sync.conflict).toBeNull();
    expect((await loadProject(project.id))?.name).toBe('Theirs');
    expect(await getRecord(project.id)).toMatchObject({ revision: 2, dirty: false });
  });

  it('downloads a project that is only in the account', async () => {
    const elsewhere = createProject({ ...DEFAULT_PROJECT_OPTIONS, name: 'From elsewhere' });
    server.docs.set(elsewhere.id, { doc: elsewhere, revision: 4 });
    await sync.download(elsewhere.id);
    expect((await loadProject(elsewhere.id))?.name).toBe('From elsewhere');
    expect(await getRecord(elsewhere.id)).toMatchObject({
      userId: user,
      revision: 4,
      dirty: false,
    });
  });

  it('turns a project deleted from the account elsewhere back into a local one', async () => {
    const project = await localProject('Deleted elsewhere');
    await sync.moveToAccount(project.id);
    server.docs.delete(project.id);
    await editHere(project, 'Edited');
    await sync.upload(project.id);
    expect(await getRecord(project.id)).toBeUndefined();
    expect(await loadProject(project.id)).not.toBeNull();
  });

  it('deletes from the account and this browser', async () => {
    const project = await localProject('Doomed');
    await sync.moveToAccount(project.id);
    await sync.deleteEverywhere(project.id, true);
    expect(server.docs.has(project.id)).toBe(false);
    expect(await getRecord(project.id)).toBeUndefined();
    expect(await loadProject(project.id)).toBeNull();
  });

  it('forgets only the signed-out account’s projects', async () => {
    const mine = await localProject('Mine');
    const local = await localProject('Local');
    await sync.moveToAccount(mine.id);
    await sync.forget(user!);
    expect(await loadProject(mine.id)).toBeNull();
    expect(await getRecord(mine.id)).toBeUndefined();
    expect(await loadProject(local.id)).not.toBeNull();
  });

  it('moves a project with its audio: the document first, then the files', async () => {
    const project = await localProject('With audio');
    const asset = await importAudio(project, 123);
    await sync.moveToAccount(project.id);
    expect(server.log).toEqual(['doc', `asset ${asset}`, `file ${asset}`, `complete ${asset}`]);
    expect(server.stored.get(asset)).toBe(123);
    expect(await getRecord(project.id)).toMatchObject({ dirty: false, assets: [asset] });
  });

  it('uploads new audio before the document that uses it, and each file once', async () => {
    const project = await localProject('Growing');
    const first = await importAudio(project);
    await sync.moveToAccount(project.id);
    server.log = [];

    const second = await importAudio(project);
    await editHere(project, 'Two takes');
    await sync.upload(project.id);
    expect(server.log).toEqual([`asset ${second}`, `file ${second}`, `complete ${second}`, 'doc']);
    expect((await getRecord(project.id))?.assets).toEqual([first, second]);
  });

  it('syncs documents only when the server stores no audio', async () => {
    server.assetStatus = 503;
    const project = await localProject('Documents only');
    await importAudio(project);
    await sync.moveToAccount(project.id);
    expect(sync.status[project.id]).toBe('synced');
    expect(await getRecord(project.id)).toMatchObject({ dirty: false, assets: [] });
  });

  it('reports a refused upload and keeps the change to send again', async () => {
    const project = await localProject('Over quota');
    await sync.moveToAccount(project.id);
    server.assetStatus = 507;
    await importAudio(project);
    await editHere(project, 'Too big');
    await sync.upload(project.id);
    expect(sync.status[project.id]).toBe('error');
    expect(sync.problem[project.id]).toBeTruthy();
    expect(await getRecord(project.id)).toMatchObject({ dirty: true, revision: 1 });
    expect(server.puts).toHaveLength(1);

    server.assetStatus = null;
    await sync.upload(project.id);
    expect(sync.status[project.id]).toBe('synced');
    expect(sync.problem[project.id]).toBeUndefined();
  });

  it('finds audio this browser lacks in the account', async () => {
    const project = await localProject('Elsewhere');
    const asset = await importAudio(project);
    await sync.moveToAccount(project.id);
    expect(await sync.assetUrl(project.id, asset)).toBe(`https://s3/${asset}`);
    expect(await sync.assetUrl(project.id, crypto.randomUUID())).toBeNull();

    const local = await localProject('Not in the account');
    expect(await sync.assetUrl(local.id, asset)).toBeNull();
  });

  it('does not upload another account’s projects', async () => {
    const project = await localProject('Theirs');
    await sync.moveToAccount(project.id);
    user = crypto.randomUUID();
    await editHere(project, 'Edited by someone else');
    await sync.upload(project.id);
    expect(server.puts).toHaveLength(1);
  });
});
