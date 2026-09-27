import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClient } from '../api/client';
import { createProject, DEFAULT_PROJECT_OPTIONS, type Project } from '../project/model';
import { loadProject, saveProject } from '../project/storage';
import { getRecord, revisionFrom, Sync } from './sync.svelte';

// A small in-memory stand-in for the server's project routes: revisions,
// If-Match, 412 with the current ETag, and 428.
class FakeServer {
  docs = new Map<string, { doc: unknown; revision: number }>();
  offline = false;
  puts: { id: string; ifMatch: string | null; snapshot: boolean }[] = [];

  fetch: typeof fetch = async (input, init) => {
    if (this.offline) throw new TypeError('Failed to fetch');
    const url = new URL(String(input), 'http://app');
    const id = url.pathname.split('/')[4] ?? '';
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

beforeEach(() => {
  vi.useRealTimers();
  server = new FakeServer();
  user = crypto.randomUUID();
  const api = new ApiClient(
    { token: () => 't', refresh: () => Promise.resolve(null) },
    server.fetch,
  );
  sync = new Sync({ api, userId: () => user });
});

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

  it('does not upload another account’s projects', async () => {
    const project = await localProject('Theirs');
    await sync.moveToAccount(project.id);
    user = crypto.randomUUID();
    await editHere(project, 'Edited by someone else');
    await sync.upload(project.id);
    expect(server.puts).toHaveLength(1);
  });
});
