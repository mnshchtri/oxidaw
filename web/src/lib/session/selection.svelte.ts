// What's selected in the timeline: a set of clips, or one tempo point or
// meter change (ADR-0010 §6, ADR-0013 §5). Delete/Backspace removes it
// (SessionView). Clips are identified by id alone, since a move can take
// them to another track; tempo and meter entries by their position, like
// their edits.

export type Selected =
  | { kind: 'clips'; ids: readonly string[] }
  | { kind: 'tempo'; beat: number }
  | { kind: 'meter'; bar: number };

class Selection {
  current = $state<Selected | null>(null);

  /** The selected clips' ids; empty when the selection is something else. */
  get clipIds(): readonly string[] {
    return this.current?.kind === 'clips' ? this.current.ids : [];
  }

  hasClip(id: string): boolean {
    return this.clipIds.includes(id);
  }

  /** Selects just these clips (none clears the selection). */
  selectClips(ids: readonly string[]): void {
    this.current = ids.length > 0 ? { kind: 'clips', ids: [...ids] } : null;
  }

  /** Adds a clip to the selection, or takes it out if it's already in. */
  toggleClip(id: string): void {
    const ids = this.clipIds;
    this.selectClips(ids.includes(id) ? ids.filter((i) => i !== id) : [...ids, id]);
  }
}

export const selection = new Selection();
