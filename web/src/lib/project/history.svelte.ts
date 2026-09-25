// Linear undo/redo over reversible edits (docs/adr/0008, ADR-0007's
// granular-edit rule). Every user change to a project goes through
// `History.push`, which applies it; nothing mutates the project directly.

import type { Project } from './model';

export interface Edit {
  /** Shown in the Undo/Redo button tooltips, e.g. "Add track". */
  label: string;
  apply(project: Project): void;
  revert(project: Project): void;
  /**
   * Consecutive edits with the same key, pushed within MERGE_WINDOW_MS of
   * each other, collapse into one undo step. A fader drag produces dozens
   * of edits, but the user expects one Undo to put the fader back.
   */
  mergeKey?: string;
}

const MERGE_WINDOW_MS = 1000;

interface Entry {
  edit: Edit;
  at: number;
}

export class History {
  private undoStack: Entry[] = [];
  private redoStack: Edit[] = [];

  // Reactive mirrors for the UI. The stacks themselves stay plain arrays:
  // nothing renders their contents, so proxying them would be wasted work.
  canUndo = $state(false);
  canRedo = $state(false);
  undoLabel = $state<string | null>(null);
  redoLabel = $state<string | null>(null);

  constructor(
    private readonly project: Project,
    private readonly onChange: () => void = () => {},
    private readonly now: () => number = () => Date.now(),
  ) {}

  push(edit: Edit): void {
    edit.apply(this.project);
    const at = this.now();
    const top = this.undoStack.at(-1);
    if (
      edit.mergeKey !== undefined &&
      top?.edit.mergeKey === edit.mergeKey &&
      at - top.at <= MERGE_WINDOW_MS
    ) {
      // Keep the older edit's `revert` (the state before the whole
      // gesture) and the newer edit's `apply` (the state after it).
      const first = top.edit;
      top.edit = {
        label: edit.label,
        mergeKey: edit.mergeKey,
        apply: edit.apply,
        revert: first.revert,
      };
      top.at = at;
    } else {
      this.undoStack.push({ edit, at });
    }
    this.redoStack = [];
    this.changed();
  }

  undo(): void {
    const entry = this.undoStack.pop();
    if (!entry) return;
    entry.edit.revert(this.project);
    this.redoStack.push(entry.edit);
    this.changed();
  }

  redo(): void {
    const edit = this.redoStack.pop();
    if (!edit) return;
    edit.apply(this.project);
    // -Infinity (not 0, which is only "long ago" for a wall clock) so a
    // redone edit never merges with the next gesture, whatever `now` returns.
    this.undoStack.push({ edit, at: -Infinity });
    this.changed();
  }

  private changed(): void {
    this.canUndo = this.undoStack.length > 0;
    this.canRedo = this.redoStack.length > 0;
    this.undoLabel = this.undoStack.at(-1)?.edit.label ?? null;
    this.redoLabel = this.redoStack.at(-1)?.label ?? null;
    this.onChange();
  }
}
