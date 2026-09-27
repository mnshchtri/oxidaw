// The open session: the project being edited, its undo history, and
// autosave. One module-level instance, like engineStore, so the toolbar,
// timeline, and mixer all edit the same project without prop-drilling.

import { History, type Edit } from './history.svelte';
import { pruneUnusedAssets, type Project } from './model';
import { loadProject, saveProject } from './storage';

export type SessionStatus = 'idle' | 'loading' | 'ready' | 'missing' | 'error';
export type SaveState = 'saved' | 'pending' | 'saving' | 'error';

const AUTOSAVE_DELAY_MS = 400;

class SessionStore {
  status = $state<SessionStatus>('idle');
  errorMessage = $state<string | null>(null);
  project = $state<Project | null>(null);
  history = $state<History | null>(null);
  saveState = $state<SaveState>('saved');
  /** Called after each successful save; the sync engine listens here. */
  onSaved: ((project: Project) => void) | null = null;

  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private openId: string | null = null;

  async open(id: string): Promise<void> {
    if (this.openId === id && this.status !== 'error') return;
    await this.close();
    this.openId = id;
    this.status = 'loading';
    this.errorMessage = null;
    try {
      const loaded = await loadProject(id);
      if (this.openId !== id) return; // another open() started while this one awaited
      if (!loaded) {
        this.status = 'missing';
        return;
      }
      const pruned = pruneUnusedAssets(loaded);
      this.project = loaded;
      // Hand History the *proxied* project (read back from the $state
      // field), not `loaded`: edits must mutate the proxy for the UI to update.
      this.history = new History(this.project, () => this.changed());
      this.saveState = 'saved';
      if (pruned) this.changed();
      this.status = 'ready';
    } catch (error) {
      this.errorMessage = error instanceof Error ? error.message : String(error);
      this.status = 'error';
    }
  }

  /**
   * Forgets the project, saving it first if a save is scheduled. The reset
   * happens before the save is awaited so that an `open()` racing this
   * close (switching projects) can't have its new session wiped afterwards.
   */
  async close(): Promise<void> {
    const pendingSave = this.flush();
    this.openId = null;
    this.project = null;
    this.history = null;
    this.status = 'idle';
    await pendingSave;
  }

  apply(edit: Edit): void {
    this.history?.push(edit);
  }

  undo(): void {
    this.history?.undo();
  }

  redo(): void {
    this.history?.redo();
  }

  /** Saves now if a save is scheduled. */
  async flush(): Promise<void> {
    if (this.saveTimer === null || !this.project) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    await this.save(this.project);
  }

  private changed(): void {
    if (!this.project) return;
    this.project.updatedAtMs = Math.max(Date.now(), this.project.createdAtMs);
    this.saveState = 'pending';
    if (this.saveTimer !== null) clearTimeout(this.saveTimer);
    const project = this.project;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.save(project);
    }, AUTOSAVE_DELAY_MS);
  }

  // Takes the project explicitly rather than reading `this.project` after
  // an await: by then the session may have closed or switched projects.
  private async save(project: Project): Promise<void> {
    this.saveState = 'saving';
    try {
      await saveProject(project);
      this.onSaved?.(project);
      if (this.project !== project) return; // closed while saving
      // An edit that landed while saving has already set 'pending' and
      // scheduled its own save; don't overwrite that with 'saved'.
      if (this.saveState === 'saving') this.saveState = 'saved';
    } catch (error) {
      if (this.project !== project) return;
      this.errorMessage = error instanceof Error ? error.message : String(error);
      this.saveState = 'error';
    }
  }
}

export const sessionStore = new SessionStore();
