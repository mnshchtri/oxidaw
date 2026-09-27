import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/svelte';
import { createProject, DEFAULT_PROJECT_OPTIONS } from '../project/model';
import type { Project } from '../project/model';
import { serverExports, type ServerJob } from './server-jobs.svelte';

// The dialog's server half, against a stand-in for the export routes. The
// store is the real one, so the poll, the status and the download are the
// code the browser runs; only the server is a map.
class FakeServer {
  jobs = new Map<string, ServerJob>();
  #next = 1;

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input), 'http://app');
    const [, , , , id = '', sub] = url.pathname.split('/');
    const method = init?.method ?? 'GET';
    if (method === 'POST' && sub === 'exports') {
      const body = JSON.parse(String(init?.body)) as { format: string; tailSeconds: number };
      const job: ServerJob = {
        id: `job-${this.#next++}`,
        projectId: PROJECT_ID,
        revision: 1,
        format: body.format,
        tailSeconds: body.tailSeconds,
        status: 'pending',
        attempts: 1,
        createdAtMs: 1,
      };
      this.jobs.set(job.id, job);
      return json(job, 202);
    }
    if (method === 'GET' && sub === 'exports') {
      return json([...this.jobs.values()]);
    }
    if (url.pathname.endsWith('/download')) {
      return json({
        url: 'http://storage/exports/o1/job-1.wav?sig=1',
        expiresIn: 900,
        filename: 'Fixture song.wav',
      });
    }
    if (method === 'DELETE') {
      return this.jobs.delete(id) ? new Response(null, { status: 204 }) : json({}, 404);
    }
    if (method === 'GET') return json(this.jobs.get(id));
    return new Response(null, { status: 405 });
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const PROJECT_ID = '11111111-2222-3333-4444-555555555555';

// The dialog reads three singletons. The store is the real one, on the real
// client: the stand-in account hands out a client over whatever fetch
// `holder` points at, so each test can put a different server behind it.
// `probe` says which way the world is: whether the server offers exports,
// whether anyone is signed in, and whether this project is in the account.
const probe = vi.hoisted(() => ({
  exports: true,
  signedIn: true,
  synced: true,
  downloads: [] as { href: string; download: string }[],
}));
const holder = vi.hoisted(() => ({ fetch: null as typeof fetch | null }));

vi.mock('../account/account.svelte', async () => {
  const { ApiClient } = await import('../api/client');
  return {
    account: {
      api: new ApiClient({ token: () => 't', refresh: async () => null }, (...args) =>
        holder.fetch!(...args),
      ),
      get exports() {
        return probe.exports;
      },
      get user() {
        return probe.signedIn ? { id: 'u1', email: 'ada@example.com' } : null;
      },
    },
  };
});

vi.mock('../sync/sync.svelte', () => ({
  sync: {
    get status() {
      return probe.synced ? { [PROJECT_ID]: 'synced' } : {};
    },
  },
}));

// The browser render needs shared memory, which happy-dom doesn't have; the
// dialog is only asked about the server here.
vi.mock('../audio/session-audio.svelte', () => ({
  sessionAudio: { canPlay: false },
}));

vi.mock('../audio/export.svelte', () => ({
  exportStore: {
    state: { status: 'idle' },
    busy: false,
    start: vi.fn(),
    cancel: vi.fn(),
    dismiss: vi.fn(),
  },
}));

// Imported after the mocks above, so the dialog picks them up.
const { default: ExportMenu } = await import('../session/ExportMenu.svelte');

let server: FakeServer;
let project: Project;

function open() {
  return render(ExportMenu, { props: { project } });
}

/** Opens the dialog on the server's half, which is what most of these do. */
async function chooseServer() {
  const view = open();
  await fireEvent.click(view.getByTestId('export-button'));
  await fireEvent.click(view.getByTestId('export-where-server'));
  return view;
}

describe('ExportMenu, on the server', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    probe.exports = true;
    probe.signedIn = true;
    probe.synced = true;
    probe.downloads = [];
    server = new FakeServer();
    holder.fetch = server.fetch;
    project = {
      ...createProject({ ...DEFAULT_PROJECT_OPTIONS, name: 'Fixture song' }),
      id: PROJECT_ID,
    };
  });

  afterEach(() => {
    cleanup();
    // The store is a module singleton, so its poll has to stop between
    // tests or it answers for the next one's server.
    serverExports.stop();
    vi.useRealTimers();
  });

  it('offers the server beside the browser for a project in the account', async () => {
    const view = open();
    await fireEvent.click(view.getByTestId('export-button'));
    // Both places, and the browser one is the default, so the dialog is
    // exactly as it was before a server existed.
    expect(view.getByTestId('export-where-browser')).toBeTruthy();
    expect(view.getByTestId('export-where-server')).toBeTruthy();
    expect((view.getByTestId('export-start') as HTMLButtonElement).textContent?.trim()).toBe(
      'Export in this browser',
    );
  });

  it('leaves a project that is not in the account to the browser', async () => {
    probe.synced = false;
    const view = open();
    await fireEvent.click(view.getByTestId('export-button'));
    expect(view.queryByTestId('export-where-server')).toBeNull();
  });

  it('leaves a signed-out or storage-less server to the browser', async () => {
    probe.signedIn = false;
    const signedOut = open();
    await fireEvent.click(signedOut.getByTestId('export-button'));
    expect(signedOut.queryByTestId('export-where-server')).toBeNull();
    cleanup();

    probe.signedIn = true;
    probe.exports = false;
    const noStorage = open();
    await fireEvent.click(noStorage.getByTestId('export-button'));
    expect(noStorage.queryByTestId('export-where-server')).toBeNull();
  });

  it('renders on the server and lists the job while it goes', async () => {
    const view = await chooseServer();
    // FLAC is the reason to use the server: it isn't in the browser's list.
    const select = view.getByTestId('export-format') as HTMLSelectElement;
    expect([...select.options].map((option) => option.value)).toEqual([
      'wav16',
      'wav24',
      'wav32f',
      'flac16',
      'flac24',
    ]);
    // Switching where keeps the format: every browser format is a server
    // one, so the choice doesn't have to be made again.
    expect(select.value).toBe('wav24');
    await fireEvent.submit((view.getByTestId('export-start') as HTMLElement).closest('form')!);

    await vi.waitFor(() => expect(view.getAllByTestId('server-export')).toHaveLength(1));
    const job = view.getAllByTestId('server-export')[0];
    expect(job.getAttribute('data-status')).toBe('pending');
    expect(job.textContent).toContain('wav24');
    expect(job.textContent).toContain('Queued');
    // The job went to the server with the format the dialog was showing.
    expect([...server.jobs.values()][0]).toMatchObject({ format: 'wav24', tailSeconds: 2 });

    // The dialog says it's going, and offers to stop watching.
    expect(view.getByTestId('server-export-waiting')).toBeTruthy();
    expect(view.queryByTestId('export-start')).toBeNull();
  });

  it('shows the finished job with a download that follows the signed url', async () => {
    const view = await chooseServer();
    await fireEvent.submit((view.getByTestId('export-start') as HTMLElement).closest('form')!);
    await vi.waitFor(() => expect(view.getAllByTestId('server-export')).toHaveLength(1));
    const id = [...server.jobs.keys()][0];

    const onClick = (event: Event) => {
      // Only the link the store clicks; the button's own click lands here
      // too, on its way to the handler.
      if (!(event.target instanceof HTMLAnchorElement)) return;
      probe.downloads.push({ href: event.target.href, download: event.target.download });
      event.preventDefault();
    };
    document.addEventListener('click', onClick);

    server.jobs.get(id)!.status = 'done';
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() =>
      expect(view.getAllByTestId('server-export')[0].getAttribute('data-status')).toBe('done'),
    );
    expect(view.getAllByTestId('server-export')[0].textContent).toContain('Ready');
    expect(view.getByTestId('server-export-done')).toBeTruthy();

    await fireEvent.click(view.getByTestId('server-export-download'));
    await vi.waitFor(() =>
      expect(probe.downloads).toEqual([
        { href: 'http://storage/exports/o1/job-1.wav?sig=1', download: 'Fixture song.wav' },
      ]),
    );
    document.removeEventListener('click', onClick);
  });

  it('says why a job failed', async () => {
    const view = await chooseServer();
    await fireEvent.submit((view.getByTestId('export-start') as HTMLElement).closest('form')!);
    await vi.waitFor(() => expect(view.getAllByTestId('server-export')).toHaveLength(1));
    const id = [...server.jobs.keys()][0];
    server.jobs.get(id)!.status = 'failed';
    server.jobs.get(id)!.error = 'nothing to render: no clip plays';
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(view.getByTestId('server-export-error')).toBeTruthy());
    expect(view.getByTestId('server-export-error').textContent).toContain('no clip plays');
    expect(view.getAllByTestId('server-export')[0].getAttribute('data-status')).toBe('failed');
  });

  it('deletes a finished job and its file', async () => {
    const view = await chooseServer();
    await fireEvent.submit((view.getByTestId('export-start') as HTMLElement).closest('form')!);
    await vi.waitFor(() => expect(view.getAllByTestId('server-export')).toHaveLength(1));
    const id = [...server.jobs.keys()][0];
    server.jobs.get(id)!.status = 'done';
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(view.getByTestId('server-export-delete')).toBeTruthy());
    await fireEvent.click(view.getByTestId('server-export-delete'));
    await vi.waitFor(() => expect(view.queryAllByTestId('server-export')).toHaveLength(0));
    expect(server.jobs.size).toBe(0);
  });
});
