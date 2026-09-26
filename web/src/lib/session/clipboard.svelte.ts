// The in-app clipboard (ADR-0016 §5): the clips last copied or cut, in
// memory, for this tab and the project they came from. Not the system
// clipboard, so nothing crosses between projects or tabs.

import type { CopiedClip } from '../project/edits';

class Clipboard {
  #projectId: string | null = null;
  #clips = $state.raw<readonly CopiedClip[]>([]);
  /** How many clips the last paste had nowhere to put, for a notice. */
  skipped = $state(0);

  set(projectId: string, clips: readonly CopiedClip[]): void {
    this.#projectId = projectId;
    this.#clips = clips;
  }

  /** The copied clips, if they came from this project. */
  get(projectId: string): readonly CopiedClip[] {
    return this.#projectId === projectId ? this.#clips : [];
  }

  /** Empties it when another project opens. */
  openProject(projectId: string): void {
    if (this.#projectId === projectId) return;
    this.#projectId = null;
    this.#clips = [];
    this.skipped = 0;
  }
}

export const clipboard = new Clipboard();
