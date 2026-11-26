// What a clip drag would do (ADR-0013 §4): turns the pointer's travel into
// the edit that's previewed while dragging and applied on release. Pure,
// so the Timeline only tracks the pointer. The fade and gain handles
// (ADR-0016 §4) are dragged the same way.

import {
  changeClipsGain,
  moveClips,
  setClipFade,
  trimClipEnd,
  trimClipStart,
  type ClipTiming,
} from '../project/edits';
import type { Edit } from '../project/history.svelte';
import type { Project } from '../project/model';

/** Which part of a clip was pressed: its outer edges trim, its handles fade or change gain, the rest moves. */
export type ClipZone = 'move' | 'trim-start' | 'trim-end' | 'fade-in' | 'fade-out' | 'gain';

/** Gain-handle travel: dB per px up, and with Shift. */
export const GAIN_DB_PER_PX = 0.25;
export const FINE_GAIN_DB_PER_PX = 0.05;

export interface ClipDrag {
  zone: ClipZone;
  /** The pressed clip; snapping applies to its start (or the trimmed edge). */
  anchorId: string;
  /** The clips a move or gain drag takes along (the selection); a trim or fade changes only the anchor. */
  ids: readonly string[];
  /** The anchor's row among the tracks of its kind (audio or instrument) when the drag started. */
  fromRow: number;
}

export interface DragPosition {
  /** Travel since the press, in px. */
  dx: number;
  dy: number;
  /** Shift: finer gain steps. */
  fine?: boolean;
  /** The row, among the tracks of the anchor's kind, under the pointer. */
  row: number;
  /** Take lanes to move by (ADR-0015 §4); 0 unless the pointer is over a take lane. */
  laneDelta?: number;
  pxPerFrame: number;
  /** Rounds a beat to the grid; `null` when snapping is off (or bypassed with Alt). */
  snapBeat: ((beat: number) => number) | null;
}

/** The edit the drag would make; `null` when it changes nothing. */
export function dragEdit(
  project: Project,
  drag: ClipDrag,
  at: DragPosition,
  timing: ClipTiming,
): Edit | null {
  const anchor = project.tracks.flatMap((t) => t.clips).find((c) => c.id === drag.anchorId);
  if (!anchor) return null;
  // Fades don't snap: they're lengths, not positions on the grid.
  switch (drag.zone) {
    case 'fade-in':
      return setClipFade(project, anchor.id, 'in', anchor.fadeInFrames + at.dx / at.pxPerFrame);
    case 'fade-out':
      return setClipFade(project, anchor.id, 'out', anchor.fadeOutFrames - at.dx / at.pxPerFrame);
    case 'gain':
      return changeClipsGain(
        project,
        drag.ids,
        -at.dy * (at.fine ? FINE_GAIN_DB_PER_PX : GAIN_DB_PER_PX),
      );
  }
  const start = timing.beatToFrame(anchor.startBeat);
  const edge = drag.zone === 'trim-end' ? start + anchor.lengthFrames : start;
  const frame = Math.max(0, edge + at.dx / at.pxPerFrame);
  const unsnapped = timing.frameToBeat(frame);
  const beat = at.snapBeat ? at.snapBeat(unsnapped) : unsnapped;
  switch (drag.zone) {
    case 'move':
      return moveClips(
        project,
        drag.ids,
        beat - anchor.startBeat,
        at.row - drag.fromRow,
        at.laneDelta ?? 0,
        timing,
      );
    case 'trim-start':
      return trimClipStart(project, drag.anchorId, beat, timing);
    case 'trim-end':
      return trimClipEnd(project, drag.anchorId, beat, timing);
  }
}
