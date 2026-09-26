// Which tracks show their take lanes (ADR-0015 §4). A view setting, kept
// per browser like the metronome's: track ids are unique across projects,
// so one list serves them all. Ids of deleted tracks linger harmlessly.

import { SvelteSet } from 'svelte/reactivity';
import { store, stored } from '../audio/local-settings';

const KEY = 'oxidaw.expandedTracks';

function load(): string[] {
  try {
    const ids: unknown = JSON.parse(stored(KEY) ?? '[]');
    return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

class ExpandedTracks {
  private readonly ids = new SvelteSet<string>(load());

  has(trackId: string): boolean {
    return this.ids.has(trackId);
  }

  toggle(trackId: string): void {
    if (this.ids.has(trackId)) this.ids.delete(trackId);
    else this.ids.add(trackId);
    store(KEY, JSON.stringify([...this.ids]));
  }
}

export const expandedTracks = new ExpandedTracks();
