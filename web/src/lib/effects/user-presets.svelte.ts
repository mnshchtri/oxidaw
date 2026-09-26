// The user presets the rack shows, loaded from IndexedDB on first use and
// kept in step with every save, rename and delete.

import { deleteUserPreset, listUserPresets, saveUserPreset } from './preset-storage';
import type { Preset, UserPreset } from './presets';

class UserPresets {
  list = $state<UserPreset[]>([]);
  /** The last storage failure, shown in the menu; cleared by the next success. */
  error = $state<string | null>(null);
  #loaded = false;

  /** Loads the list once; later calls do nothing. */
  async load(): Promise<void> {
    if (this.#loaded) return;
    this.#loaded = true;
    await this.#run(async () => {
      this.list = await listUserPresets();
    });
  }

  async save(preset: Preset): Promise<void> {
    await this.#run(async () => {
      const saved = await saveUserPreset(preset);
      this.list = sortByName([...this.list, saved]);
    });
  }

  async rename(id: string, name: string): Promise<void> {
    const preset = this.list.find((p) => p.id === id);
    if (!preset) return;
    await this.#run(async () => {
      const saved = await saveUserPreset({ ...preset, name: name.trim() }, id);
      this.list = sortByName(this.list.map((p) => (p.id === id ? saved : p)));
    });
  }

  async remove(id: string): Promise<void> {
    await this.#run(async () => {
      await deleteUserPreset(id);
      this.list = this.list.filter((p) => p.id !== id);
    });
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

function sortByName(list: UserPreset[]): UserPreset[] {
  return list.sort((a, b) => a.name.localeCompare(b.name));
}

export const userPresets = new UserPresets();
