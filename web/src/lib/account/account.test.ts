import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import { Account, accountErrorMessage } from './account.svelte';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const problem = (status: number, detail: string) =>
  new Response(JSON.stringify({ type: 'about:blank', title: 'Error', status, detail }), {
    status,
    headers: { 'content-type': 'application/problem+json' },
  });

const ADA = { id: 'u1', email: 'ada@example.com' };
const session = (token: string) => json({ accessToken: token, expiresIn: 900, user: ADA });

/** A pretend server: `routes` maps "METHOD path" to a response maker. */
function server(routes: Record<string, (init?: RequestInit) => Response>) {
  return vi.fn<typeof fetch>((input, init) => {
    const key = `${init?.method ?? 'GET'} ${String(input)}`;
    const route = routes[key];
    return route
      ? Promise.resolve(route(init))
      : Promise.resolve(new Response(null, { status: 404 }));
  });
}

describe('Account', () => {
  it('stays hidden without a server that offers accounts', async () => {
    for (const meta of [
      () => new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } }),
      () => new Response(null, { status: 404 }),
      () => json({ version: '0.1.0', accounts: false }),
    ]) {
      const account = new Account(server({ 'GET /api/v1/meta': meta }), null);
      await account.init();
      expect(account.available).toBe(false);
    }
    const offline = new Account(
      vi.fn<typeof fetch>().mockRejectedValue(new TypeError('offline')),
      null,
    );
    await offline.init();
    expect(offline.available).toBe(false);
  });

  it('resumes a session from the refresh cookie', async () => {
    const fetch = server({
      'GET /api/v1/meta': () => json({ version: '0.1.0', accounts: true }),
      'POST /api/v1/auth/refresh': () => session('t1'),
      'GET /api/v1/me': () => json(ADA),
    });
    const account = new Account(fetch, null);
    await account.init();
    expect(account.available).toBe(true);
    expect(account.user).toEqual(ADA);
    const refreshCall = fetch.mock.calls.find(([url]) => url === '/api/v1/auth/refresh')!;
    expect(refreshCall[1]?.headers).toEqual({ 'X-Oxidaw-Request': '1' });
    await account.api.request('GET', '/me');
    expect(fetch.mock.calls.at(-1)![1]?.headers).toMatchObject({ Authorization: 'Bearer t1' });
  });

  it('is signed out when there is no session to resume', async () => {
    const account = new Account(
      server({
        'GET /api/v1/meta': () => json({ version: '0.1.0', accounts: true }),
        'POST /api/v1/auth/refresh': () => problem(401, 'sign in to continue'),
      }),
      null,
    );
    await account.init();
    expect(account.available).toBe(true);
    expect(account.user).toBeNull();
  });

  it('signs in, up and out', async () => {
    const fetch = server({
      'POST /api/v1/auth/login': () => session('t1'),
      'POST /api/v1/auth/register': () => problem(409, 'that email already has an account'),
      'POST /api/v1/auth/logout': () => new Response(null, { status: 204 }),
    });
    const account = new Account(fetch, null);
    await expect(account.register('ada@example.com', 'long enough')).rejects.toBeInstanceOf(
      ApiError,
    );
    expect(account.user).toBeNull();
    await account.login('ada@example.com', 'long enough');
    expect(account.user).toEqual(ADA);
    const login = fetch.mock.calls.find(([url]) => url === '/api/v1/auth/login')!;
    expect(JSON.parse(login[1]!.body as string)).toEqual({
      email: 'ada@example.com',
      password: 'long enough',
    });
    await account.logout();
    expect(account.user).toBeNull();
    const logout = fetch.mock.calls.find(([url]) => url === '/api/v1/auth/logout')!;
    expect(logout[1]?.headers).toEqual({ 'X-Oxidaw-Request': '1' });
  });

  it('shares one refresh between concurrent callers, under the lock', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const fetch = server({ 'POST /api/v1/auth/refresh': () => session('t2') });
    const lock = vi.fn((_name: string, callback: () => Promise<unknown>) => gate.then(callback));
    const account = new Account(fetch, lock);
    const both = Promise.all([account.refresh(), account.refresh()]);
    release();
    expect(await both).toEqual(['t2', 't2']);
    expect(lock).toHaveBeenCalledTimes(1);
    expect(lock.mock.calls[0]![0]).toBe('oxidaw-refresh');
    expect(fetch).toHaveBeenCalledTimes(1);
    // A later refresh is a new request.
    await account.refresh();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('keeps the user when a refresh fails for want of a network', async () => {
    const fetch = server({ 'POST /api/v1/auth/login': () => session('t1') });
    const account = new Account(fetch, null);
    await account.login('ada@example.com', 'long enough');
    fetch.mockRejectedValueOnce(new TypeError('offline'));
    expect(await account.refresh()).toBeNull();
    expect(account.user).toEqual(ADA);
  });
});

describe('accountErrorMessage', () => {
  it('says what went wrong', () => {
    expect(accountErrorMessage(new ApiError(401, 'Unauthorized', 'wrong email or password'))).toBe(
      'Wrong email or password.',
    );
    expect(accountErrorMessage(new ApiError(429, 'Too Many Requests', null))).toMatch(/Too many/);
    expect(accountErrorMessage(new TypeError('Failed to fetch'))).toMatch(/Couldn't reach/);
  });
});
