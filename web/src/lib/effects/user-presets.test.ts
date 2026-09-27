import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { ApiClient } from '../api/client';
import { deleteUserPreset, listUserPresets, saveUserPreset } from './preset-storage';
import { FACTORY_PRESETS, type Preset, type UserPreset } from './presets';
import { UserPresets } from './user-presets.svelte';

// The server's preset routes, in memory.
class FakeServer {
  presets = new Map<string, UserPreset>();
  down = false;

  fetch: typeof fetch = async (input, init) => {
    if (this.down) throw new TypeError('Failed to fetch');
    const id = new URL(String(input), 'http://app').pathname.split('/')[4];
    if (init?.method === 'GET') return json([...this.presets.values()]);
    if (init?.method === 'PUT') {
      const preset = JSON.parse(String(init.body)) as Preset;
      const stored = { ...preset, id: id!, updatedAtMs: 1 };
      const status = this.presets.has(id!) ? 200 : 201;
      this.presets.set(id!, stored);
      return json(stored, status);
    }
    if (init?.method === 'DELETE') {
      return this.presets.delete(id!) ? new Response(null, { status: 204 }) : json({}, 404);
    }
    return json({}, 405);
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const PRESET = FACTORY_PRESETS[0]!;
let server: FakeServer;
let user: string | null;
let presets: UserPresets;

beforeEach(async () => {
  for (const p of await listUserPresets()) await deleteUserPreset(p.id);
  server = new FakeServer();
  user = null;
  const api = new ApiClient(
    { token: () => 't', refresh: () => Promise.resolve(null) },
    server.fetch,
  );
  presets = new UserPresets({ api, userId: () => user });
});

describe('UserPresets', () => {
  it('keeps presets in this browser when signed out', async () => {
    await presets.load();
    await presets.save({ ...PRESET, name: 'Local' });
    expect(presets.list.map((p) => p.name)).toEqual(['Local']);
    expect((await listUserPresets()).map((p) => p.name)).toEqual(['Local']);
    expect(server.presets.size).toBe(0);
  });

  it('lists the account’s presets when signed in, and this browser’s apart', async () => {
    await saveUserPreset({ ...PRESET, name: 'From before' });
    server.presets.set('a', { ...PRESET, name: 'In the account', id: 'a', updatedAtMs: 1 });
    user = 'ada';
    await presets.load();
    expect(presets.list.map((p) => p.name)).toEqual(['In the account']);
    expect(presets.browser.map((p) => p.name)).toEqual(['From before']);
    expect(presets.all).toHaveLength(2);

    // Signing out shows this browser's again.
    user = null;
    await presets.load();
    expect(presets.list.map((p) => p.name)).toEqual(['From before']);
    expect(presets.browser).toEqual([]);
  });

  it('saves, renames and deletes in the account when signed in', async () => {
    user = 'ada';
    await presets.load();
    await presets.save({ ...PRESET, name: 'Mine' });
    const id = presets.list[0]!.id;
    expect(server.presets.get(id)?.name).toBe('Mine');
    expect(await listUserPresets()).toEqual([]);

    await presets.rename(id, ' Renamed ');
    expect(server.presets.get(id)?.name).toBe('Renamed');
    // The id and save time aren't part of the uploaded document.
    expect(Object.keys(server.presets.get(id)!).sort()).toEqual(
      ['effects', 'id', 'name', 'schemaVersion', 'updatedAtMs'].sort(),
    );
    await presets.remove(id);
    expect(server.presets.size).toBe(0);
    expect(presets.list).toEqual([]);
  });

  it('moves a browser preset to the account under the same id', async () => {
    const local = await saveUserPreset({ ...PRESET, name: 'Moving' });
    user = 'ada';
    await presets.load();
    await presets.moveToAccount(local.id);
    expect(server.presets.get(local.id)?.name).toBe('Moving');
    expect(await listUserPresets()).toEqual([]);
    expect(presets.browser).toEqual([]);
    expect(presets.list.map((p) => p.id)).toEqual([local.id]);
  });

  it('reports a failed save and keeps the lists as they were', async () => {
    user = 'ada';
    await presets.load();
    server.down = true;
    await presets.save({ ...PRESET, name: 'Lost?' });
    expect(presets.error).toBeTruthy();
    expect(presets.list).toEqual([]);
    server.down = false;
    await presets.save({ ...PRESET, name: 'Kept' });
    expect(presets.error).toBeNull();
  });
});
