import { describe, expect, it, vi } from 'vitest';
import { ApiClient, ApiError, problemFrom } from './client';

const problem = (status: number, title: string, detail?: string) =>
  new Response(JSON.stringify({ type: 'about:blank', title, status, detail }), {
    status,
    headers: { 'content-type': 'application/problem+json' },
  });

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('problemFrom', () => {
  it('reads problem details', async () => {
    const error = await problemFrom(problem(409, 'Conflict', 'that email already has an account'));
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(409);
    expect(error.title).toBe('Conflict');
    expect(error.message).toBe('that email already has an account');
  });

  it('copes without them', async () => {
    const error = await problemFrom(
      new Response('<html>', { status: 502, statusText: 'Bad Gateway' }),
    );
    expect(error.status).toBe(502);
    expect(error.title).toBe('Bad Gateway');
    expect(error.detail).toBeNull();
  });
});

describe('ApiClient', () => {
  it('sends the bearer token and JSON', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(json({ ok: true }));
    const client = new ApiClient(
      { token: () => 'abc', refresh: () => Promise.resolve(null) },
      fetch,
    );
    await expect(client.request('PUT', '/things/1', { body: { a: 1 } })).resolves.toEqual({
      ok: true,
    });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('/api/v1/things/1');
    expect(init?.method).toBe('PUT');
    expect(init?.body).toBe('{"a":1}');
    expect(init?.headers).toMatchObject({
      Authorization: 'Bearer abc',
      'Content-Type': 'application/json',
    });
  });

  it('refreshes once on a 401 and retries with the new token', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(problem(401, 'Unauthorized'))
      .mockResolvedValueOnce(json({ id: 1 }));
    const refresh = vi.fn().mockResolvedValue('fresh');
    const client = new ApiClient({ token: () => 'stale', refresh }, fetch);
    await expect(client.request('GET', '/me')).resolves.toEqual({ id: 1 });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[1]![1]?.headers).toMatchObject({ Authorization: 'Bearer fresh' });
  });

  it('gives up when the refresh fails, and on a second 401', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(() =>
        Promise.resolve(problem(401, 'Unauthorized', 'sign in to continue')),
      );
    const noSession = new ApiClient(
      { token: () => null, refresh: () => Promise.resolve(null) },
      fetch,
    );
    await expect(noSession.request('GET', '/me')).rejects.toMatchObject({ status: 401 });
    expect(fetch).toHaveBeenCalledTimes(1);

    fetch.mockClear();
    const refresh = vi.fn().mockResolvedValue('fresh');
    const stillRefused = new ApiClient({ token: () => 'stale', refresh }, fetch);
    await expect(stillRefused.request('GET', '/me')).rejects.toMatchObject({ status: 401 });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('answers undefined for a 204', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response(null, { status: 204 }));
    const client = new ApiClient({ token: () => 't', refresh: () => Promise.resolve(null) }, fetch);
    await expect(client.request('DELETE', '/things/1')).resolves.toBeUndefined();
  });
});
