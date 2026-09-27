// User effect presets (ADR-0011 §7) kept in this browser's IndexedDB: all
// of them when signed out, and the ones not moved to the account when
// signed in (ADR-0017 §5).

import { PRESET_STORE, request, store } from '../project/storage';
import { validatePreset, type Preset, type UserPreset } from './presets';

/** Every user preset, by name. Invalid records (e.g. from a newer app) are skipped. */
export async function listUserPresets(): Promise<UserPreset[]> {
  const all = await request(
    (await store('readonly', PRESET_STORE)).getAll() as IDBRequest<UserPreset[]>,
  );
  return all.filter((p) => validatePreset(p) === null).sort((a, b) => a.name.localeCompare(b.name));
}

/** Saves `preset` under `id` (a new one when omitted) and returns the stored record. */
export async function saveUserPreset(preset: Preset, id?: string): Promise<UserPreset> {
  // A JSON round trip strips Svelte's $state proxies, which structured
  // clone rejects.
  const plain = JSON.parse(JSON.stringify(preset)) as Preset;
  const problem = validatePreset(plain);
  if (problem) throw new Error(`refusing to save invalid preset: ${problem}`);
  const record: UserPreset = { ...plain, id: id ?? crypto.randomUUID(), updatedAtMs: Date.now() };
  await request((await store('readwrite', PRESET_STORE)).put(record));
  return record;
}

export async function deleteUserPreset(id: string): Promise<void> {
  await request((await store('readwrite', PRESET_STORE)).delete(id));
}
