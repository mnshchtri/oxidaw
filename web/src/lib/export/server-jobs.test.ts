import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClient } from '../api/client';
import { ServerExports, type ServerJob } from './server-jobs.svelte';

// The server's export routes, as a small in-memory stand-in: it queues the
// job, moves it along as the polls come in, and hands out a presigned URL
// once it's done. Storage is a map of job id to what the polls see.
class FakeServer {
  jobs = new Map<string, ServerJob>();
  order: string[] = [];
  /** Answers to the next requests, so a test can fail one. */
  status: number | null = null;
  detail = 'gone wrong';
  deleted: string[] = [];
  polls = 0;

  #next = 1;

  #job(status: ServerJob['status'], overrides: Partial<ServerJob> = {}): ServerJob {
    const id = `job-${this.#next++}`;
    const job: ServerJob = {
      id,
      projectId: 'p1',
      revision: 3,
      format: 'wav24',
      tailSeconds: 2,
      status,
      attempts: 1,
      createdAtMs: 1_700_000_000_000,
      ...overrides,
    };
    this.jobs.set(id, job);
    return job;
  }

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input), 'http://app');
    // /api/v1/projects/{id}/exports, or /api/v1/exports/{id}[/download].
    const [, , , , id = '', sub] = url.pathname.split('/');
    const method = init?.method ?? 'GET';
    this.order.push(`${method} ${url.pathname}`);
    if (this.status !== null) {
      return problem(this.status, this.detail);
    }
    if (method === 'POST' && sub === 'exports') {
      const body = JSON.parse(String(init?.body)) as { format: string; tailSeconds: number };
      return json(
        this.#job('pending', { format: body.format, tailSeconds: body.tailSeconds }),
        202,
      );
    }
    if (sub === 'exports' && method === 'GET') return json([...this.jobs.values()]);
    if (method === 'GET' && url.pathname.endsWith('/download')) {
      const job = this.jobs.get(id);
      if (job?.status !== 'done') return problem(409, 'not ready');
      return json({
        url: `http://storage/exports/o1/${id}.wav?sig=1`,
        expiresIn: 900,
        filename: 'Fixture song.wav',
      });
    }
    if (method === 'GET') {
      this.polls += 1;
      return json(this.jobs.get(id));
    }
    if (method === 'DELETE') {
      this.deleted.push(id);
      return this.jobs.delete(id)
        ? new Response(null, { status: 204 })
        : problem(404, 'no such job');
    }
    return problem(405, 'not a route');
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function problem(status: number, detail: string): Response {
  return new Response(JSON.stringify({ title: 'Problem', detail }), {
    status,
    headers: { 'content-type': 'application/problem+json' },
  });
}

function store(server: FakeServer): ServerExports {
  return new ServerExports(
    new ApiClient({ token: () => 't', refresh: async () => null }, server.fetch),
  );
}

describe('ServerExports', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });

  it('queues a job and watches it until it is done', async () => {
    const server = new FakeServer();
    const exports = store(server);
    await exports.render('p1', 'flac24', 2.5);

    // The job the server queued is in the list, newest first, and the
    // dialog says it's rendering.
    expect(exports.jobs).toHaveLength(1);
    expect(exports.jobs[0]).toMatchObject({
      format: 'flac24',
      tailSeconds: 2.5,
      status: 'pending',
    });
    expect(exports.state).toMatchObject({ status: 'rendering' });
    expect(exports.busy).toBe(true);
    // A second render doesn't queue while one is going.
    await exports.render('p1', 'wav16', 0);
    expect(server.order.filter((line) => line.startsWith('POST'))).toHaveLength(1);

    // The first poll is soon, and the job is running by now.
    server.jobs.get(exports.jobs[0].id)!.status = 'running';
    await vi.advanceTimersByTimeAsync(1000);
    expect(exports.jobs[0].status).toBe('running');

    // Then it settles, and the watching stops: no more polls come out.
    server.jobs.get(exports.jobs[0].id)!.status = 'done';
    server.jobs.get(exports.jobs[0].id)!.outputBytes = 1_234;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(exports.state).toMatchObject({ status: 'done' });
    expect(exports.busy).toBe(false);
    expect(server.polls).toBe(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.polls).toBe(2);
  });

  it('waits longer between polls as a job takes longer', async () => {
    const server = new FakeServer();
    const exports = store(server);
    await exports.render('p1', 'wav16', 0);
    const id = exports.jobs[0].id;
    // Pending, so the watch keeps its backoff going.
    const at = async (ms: number) => {
      const before = server.polls;
      await vi.advanceTimersByTimeAsync(ms);
      return server.polls - before;
    };
    expect(await at(400)).toBe(1);
    expect(await at(400)).toBe(0);
    expect(await at(800)).toBe(1);
    expect(await at(1600)).toBe(1);
    expect(await at(3200)).toBe(1);
    // The waits cap, so a queued job is checked every four seconds.
    await vi.advanceTimersByTimeAsync(4000);
    expect(server.polls).toBe(5);
    server.jobs.get(id)!.status = 'done';
    await vi.advanceTimersByTimeAsync(4000);
    expect(exports.state).toMatchObject({ status: 'done' });
  });

  it('says why a render failed, in the servers words', async () => {
    const server = new FakeServer();
    const exports = store(server);
    await exports.render('p1', 'wav24', 0);
    server.jobs.get(exports.jobs[0].id)!.status = 'failed';
    server.jobs.get(exports.jobs[0].id)!.error = "these files haven't been uploaded: take-1.wav";
    await vi.advanceTimersByTimeAsync(1000);
    expect(exports.state).toEqual({
      status: 'error',
      message: "these files haven't been uploaded: take-1.wav",
    });
  });

  it('hands back the servers three unfinished exports', async () => {
    const server = new FakeServer();
    server.status = 429;
    server.detail = 'too many requests';
    const exports = store(server);
    await exports.render('p1', 'wav24', 0);
    expect(exports.state).toEqual({ status: 'error', message: 'too many requests' });
    // Nothing was queued, so nothing is being watched.
    expect(exports.jobs).toHaveLength(0);
    expect(exports.busy).toBe(false);
  });

  it('reads the projects jobs when the dialog opens', async () => {
    const server = new FakeServer();
    const exports = store(server);
    // A job from an earlier session, already finished.
    const job = {
      id: 'old',
      projectId: 'p1',
      revision: 1,
      format: 'wav16',
      tailSeconds: 0,
      status: 'done' as const,
      attempts: 1,
      createdAtMs: 1,
    };
    server.jobs.set('old', job);
    await exports.load('p1');
    expect(exports.jobs).toEqual([job]);
    expect(exports.problem).toBeNull();
  });

  it('keeps a list problem to itself, without failing the render', async () => {
    const server = new FakeServer();
    const exports = store(server);
    server.status = 503;
    server.detail = "this server doesn't render exports";
    await exports.load('p1');
    expect(exports.problem).toContain("doesn't render exports");
    expect(exports.state).toEqual({ status: 'idle' });
  });

  it('downloads a finished job through the presigned url', async () => {
    const server = new FakeServer();
    const exports = store(server);
    const done: ServerJob = {
      id: 'done-1',
      projectId: 'p1',
      revision: 1,
      format: 'wav24',
      tailSeconds: 2,
      status: 'done',
      attempts: 1,
      createdAtMs: 1,
    };
    server.jobs.set('done-1', done);
    await exports.load('p1');

    const clicks: { href: string; download: string }[] = [];
    const onClick = (event: Event) => {
      const link = event.target as HTMLAnchorElement;
      clicks.push({ href: link.href, download: link.download });
      event.preventDefault();
    };
    document.addEventListener('click', onClick);
    await exports.download(done);
    document.removeEventListener('click', onClick);
    expect(clicks).toEqual([
      { href: 'http://storage/exports/o1/done-1.wav?sig=1', download: 'Fixture song.wav' },
    ]);
  });

  it('wont offer a download before the file is there', async () => {
    const server = new FakeServer();
    const exports = store(server);
    const pending: ServerJob = {
      id: 'pending-1',
      projectId: 'p1',
      revision: 1,
      format: 'wav24',
      tailSeconds: 2,
      status: 'pending',
      attempts: 1,
      createdAtMs: 1,
    };
    let clicks = 0;
    const onClick = () => clicks++;
    document.addEventListener('click', onClick);
    await exports.download(pending);
    document.removeEventListener('click', onClick);
    expect(clicks).toBe(0);
    expect(server.order).toHaveLength(0);
  });

  it('deletes a job and takes it off the list', async () => {
    const server = new FakeServer();
    const exports = store(server);
    await exports.render('p1', 'wav24', 0);
    const job = exports.jobs[0];
    server.jobs.get(job.id)!.status = 'done';
    await vi.advanceTimersByTimeAsync(1000);
    await exports.forget(exports.jobs[0]);
    expect(server.deleted).toEqual([job.id]);
    expect(exports.jobs).toEqual([]);
  });

  it('stops watching when the dialog says so', async () => {
    const server = new FakeServer();
    const exports = store(server);
    await exports.render('p1', 'wav24', 0);
    exports.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.polls).toBe(0);
    // The job is still on the server, and still in the list as it was.
    expect(exports.jobs[0].status).toBe('pending');
    expect(exports.state).toEqual({ status: 'idle' });
  });
});
