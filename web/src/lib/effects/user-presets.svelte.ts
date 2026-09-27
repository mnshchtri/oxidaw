// The user presets the rack shows, kept in step with every save, rename
// and delete. Signed out, they're this browser's (IndexedDB). Signed in,
// *Yours* is the account's (ADR-0017 §5), and presets saved in this
// browser before signing in are listed apart, each movable to the account.
//
// The account's list is fetched when a menu opens and not cached: saving
// a preset while signed in needs the server, and a failure shows in the menu.

import { account } from '../account/account.svelte';
import type { ApiClient } from '../api/client';
import { deleteUserPreset, listUserPresets, saveUserPreset } from './preset-storage';
import type { Preset, UserPreset } from './presets';

export interface PresetDeps {
  api: ApiClient;
  /** The signed-in account, or null. */
  userId(): string | null;
}

export class UserPresets {
  /** *Yours*: the account's presets when signed in, else this browser's. */
  list = $state<UserPreset[]>([]);
  /** Signed in, the presets only this browser has; empty when signed out. */
  browser = $state<UserPreset[]>([]);
  /** The last failure, shown in the menu; cleared by the next success. */
  error = $state<string | null>(null);

  readonly #deps: PresetDeps;
  // The account the lists were loaded for; undefined before the first load.
  #loadedFor: string | null | undefined = undefined;

  constructor(deps: PresetDeps) {
    this.#deps = deps;
  }

  /** Every user preset, for menus that don't separate them. */
  get all(): UserPreset[] {
    return [...this.list, ...this.browser];
  }

  /** Loads the lists, again only after signing in or out. */
  async load(): Promise<void> {
    const user = this.#deps.userId();
    if (this.#loadedFor === user) return;
    this.#loadedFor = user;
    await this.#run(async () => {
      const local = await listUserPresets();
      if (user === null) {
        this.list = local;
        this.browser = [];
        return;
      }
      this.list = sortByName(await this.#deps.api.request<UserPreset[]>('GET', '/presets'));
      this.browser = local;
    });
  }

  async save(preset: Preset): Promise<void> {
    await this.#run(async () => {
      const saved = await this.#store(preset, crypto.randomUUID(), this.#signedIn());
      this.list = sortByName([...this.list, saved]);
    });
  }

  async rename(id: string, name: string): Promise<void> {
    const inList = this.list.find((p) => p.id === id);
    const preset = inList ?? this.browser.find((p) => p.id === id);
    if (!preset) return;
    await this.#run(async () => {
      const renamed = { ...stripped(preset), name: name.trim() };
      // A browser-only preset stays in the browser.
      const saved = await this.#store(renamed, id, inList !== undefined && this.#signedIn());
      if (inList) this.list = sortByName(this.list.map((p) => (p.id === id ? saved : p)));
      else this.browser = sortByName(this.browser.map((p) => (p.id === id ? saved : p)));
    });
  }

  async remove(id: string): Promise<void> {
    const inList = this.list.some((p) => p.id === id);
    await this.#run(async () => {
      if (inList && this.#signedIn()) await this.#deps.api.request('DELETE', `/presets/${id}`);
      else await deleteUserPreset(id);
      this.list = this.list.filter((p) => p.id !== id);
      this.browser = this.browser.filter((p) => p.id !== id);
    });
  }

  /** Moves a browser-only preset into the signed-in account, keeping its id. */
  async moveToAccount(id: string): Promise<void> {
    const preset = this.browser.find((p) => p.id === id);
    if (!preset || !this.#signedIn()) return;
    await this.#run(async () => {
      const saved = await this.#store(stripped(preset), id, true);
      await deleteUserPreset(id);
      this.browser = this.browser.filter((p) => p.id !== id);
      this.list = sortByName([...this.list, saved]);
    });
  }

  #signedIn(): boolean {
    return this.#deps.userId() !== null && this.#loadedFor === this.#deps.userId();
  }

  #store(preset: Preset, id: string, inAccount: boolean): Promise<UserPreset> {
    if (!inAccount) return saveUserPreset(preset, id);
    // A JSON round trip strips Svelte's $state proxies.
    const body = JSON.parse(JSON.stringify(preset)) as Preset;
    return this.#deps.api.request<UserPreset>('PUT', `/presets/${id}`, { body });
  }

  async #run(action: () => Promise<void>): Promise<void> {
    try {
      await action();
      this.error = null;
    } catch (e) {
      this.error = e instanceof Error ? e.message : String(e);
    }
  }
}

/** The preset document without the id and save time it's stored under. */
function stripped({ schemaVersion, name, effects }: UserPreset): Preset {
  return { schemaVersion, name, effects };
}

function sortByName(list: UserPreset[]): UserPreset[] {
  return list.sort((a, b) => a.name.localeCompare(b.name));
}

export const userPresets = new UserPresets({
  api: account.api,
  userId: () => account.user?.id ?? null,
});
