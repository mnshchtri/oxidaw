// What's selected in the timeline: one clip, tempo point, or meter change
// (ADR-0010 §6). Delete/Backspace removes it (SessionView). Tempo and meter
// entries are identified by their position, like their edits.

export type Selected =
  | { kind: 'clip'; trackId: string; clipId: string }
  | { kind: 'tempo'; beat: number }
  | { kind: 'meter'; bar: number };

class Selection {
  current = $state<Selected | null>(null);

  /** The selected clip's id, or null when the selection is something else. */
  get clipId(): string | null {
    return this.current?.kind === 'clip' ? this.current.clipId : null;
  }
}

export const selection = new Selection();
