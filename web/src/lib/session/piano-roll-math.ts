// The piano roll's geometry and gestures as pure functions (ADR-0019 §3),
// so the panel is wiring and the arithmetic is tested on its own. Pitches
// are MIDI numbers 0–127 with higher pitches higher up the screen; time is
// quarter-note beats, so the grid follows the tempo map the same way the
// timeline does.

import type { Note } from '../project/model';

export const MIN_PITCH = 0;
export const MAX_PITCH = 127;

/** How a view maps pitch and beats to pixels. */
export interface RollView {
  /** Pixels per quarter-note beat. */
  pxPerBeat: number;
  /** Height of one pitch row. */
  rowPx: number;
}

export function clamp(value: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, value));
}

/** Top edge of a pitch's row, in px from the top of the grid (pitch 127 is row 0). */
export function pitchToY(pitch: number, view: RollView): number {
  return (MAX_PITCH - pitch) * view.rowPx;
}

/** The pitch whose row holds `y`; clamped to the keyboard. */
export function yToPitch(y: number, view: RollView): number {
  return clamp(MAX_PITCH - Math.floor(y / view.rowPx), MIN_PITCH, MAX_PITCH);
}

export function beatToX(beat: number, view: RollView): number {
  return beat * view.pxPerBeat;
}

export function xToBeat(x: number, view: RollView): number {
  return x / view.pxPerBeat;
}

/** Total height of the grid, all 128 rows. */
export function gridHeight(view: RollView): number {
  return (MAX_PITCH - MIN_PITCH + 1) * view.rowPx;
}

/**
 * `beat` snapped to a grid of `grid` beats (nearest line), never before 0.
 * `grid` of 0 or less means no snapping, which only keeps the lower bound.
 */
export function snapToGrid(beat: number, grid: number): number {
  const b = Math.max(0, beat);
  return grid > 0 ? Math.max(0, Math.round(b / grid) * grid) : b;
}

/** Whether a pitch is a black key. */
export function isBlackKey(pitch: number): boolean {
  return [1, 3, 6, 8, 10].includes(((pitch % 12) + 12) % 12);
}

const NAMES = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];

/** "C4" for 60: the octave numbering where MIDI 60 is middle C. */
export function pitchName(pitch: number): string {
  return `${NAMES[((pitch % 12) + 12) % 12]}${Math.floor(pitch / 12) - 1}`;
}

/** What part of a note a pointer is on. */
export type NoteZone = 'body' | 'resize';

export interface NoteHit {
  note: Note;
  zone: NoteZone;
}

/** Width of the resize handle at a note's right end, in px (a short note keeps half of itself to grab). */
export const RESIZE_PX = 6;

/**
 * The note under (`beat`, `pitch`), the later one in the list when they
 * overlap (it's drawn on top). The last `RESIZE_PX` of a note is its resize
 * handle, shrunk on a narrow note so the body stays grabbable.
 */
export function hitTest(
  notes: readonly Note[],
  beat: number,
  pitch: number,
  view: RollView,
): NoteHit | null {
  for (let i = notes.length - 1; i >= 0; i--) {
    const note = notes[i];
    if (note.pitch !== pitch) continue;
    if (beat < note.startBeat || beat >= note.startBeat + note.lengthBeats) continue;
    const widthPx = note.lengthBeats * view.pxPerBeat;
    const handlePx = Math.min(RESIZE_PX, widthPx / 2);
    const intoPx = (beat - note.startBeat) * view.pxPerBeat;
    return { note, zone: intoPx >= widthPx - handlePx ? 'resize' : 'body' };
  }
  return null;
}

/**
 * Where a dragged note ends up: moved `deltaBeats` (snapped as a start, so
 * it lands on a grid line) and `deltaPitch` rows, kept inside beat 0 and
 * the keyboard.
 */
export function moveNote(
  origin: Pick<Note, 'startBeat' | 'pitch'>,
  deltaBeats: number,
  deltaPitch: number,
  grid: number,
): { startBeat: number; pitch: number } {
  return {
    startBeat: snapToGrid(origin.startBeat + deltaBeats, grid),
    pitch: clamp(origin.pitch + deltaPitch, MIN_PITCH, MAX_PITCH),
  };
}

/**
 * The length of a note resized by `deltaBeats`: its end snaps to the grid,
 * and it never gets shorter than one grid step (or `MIN_NOTE_BEATS` with no
 * grid).
 */
export function resizeNote(
  origin: Pick<Note, 'startBeat' | 'lengthBeats'>,
  deltaBeats: number,
  grid: number,
): number {
  const min = grid > 0 ? grid : MIN_NOTE_BEATS;
  const end = snapToGrid(origin.startBeat + origin.lengthBeats + deltaBeats, grid);
  return Math.max(min, end - origin.startBeat);
}

/** The shortest note with snapping off, in beats (a 64th note). */
export const MIN_NOTE_BEATS = 1 / 16;

/** Grid choices in beats: bar subdivisions of a quarter-note beat. */
export const GRIDS = [
  { label: '1/4', beats: 1 },
  { label: '1/8', beats: 1 / 2 },
  { label: '1/16', beats: 1 / 4 },
  { label: '1/32', beats: 1 / 8 },
] as const;

/** A velocity from a pointer `y` in a lane `heightPx` tall: the bottom is quiet, the top loud. */
export function velocityAt(y: number, heightPx: number): number {
  if (heightPx <= 0) return 0;
  return clamp(1 - y / heightPx, 0.01, 1);
}

// The computer keyboard as a piano (the layout most DAWs share): the home
// row plays the white keys from C, the row above the black keys between.

const KEY_SEMITONES: Record<string, number> = {
  KeyA: 0,
  KeyW: 1,
  KeyS: 2,
  KeyE: 3,
  KeyD: 4,
  KeyF: 5,
  KeyT: 6,
  KeyG: 7,
  KeyY: 8,
  KeyH: 9,
  KeyU: 10,
  KeyJ: 11,
  KeyK: 12,
  KeyO: 13,
  KeyL: 14,
};

/** The octaves Z and X move between (4 is middle C); keys that would pass G9 play nothing. */
export const MIN_OCTAVE = 0;
export const MAX_OCTAVE = 9;

/** The pitch a physical key plays in `octave` (C4 = octave 4 → 60), or `null` for any other key. */
export function keyToPitch(code: string, octave: number): number | null {
  const semitone = KEY_SEMITONES[code];
  if (semitone === undefined) return null;
  const pitch = (octave + 1) * 12 + semitone;
  return pitch <= MAX_PITCH ? pitch : null;
}

/**
 * A gesture on the notes, kept as a description rather than applied step by
 * step: the panel draws `applyDrag(notes, drag)` while the pointer is down,
 * and commits the same function's result as one undo step on release, so the
 * preview and the edit can't disagree. Everything is relative to `origin`
 * (the notes as they were at the press), so a drag can wander and come back.
 */
export type NoteDrag =
  | {
      mode: 'move';
      /** The note the pointer is on; the grid snaps its start, and the rest follow. */
      anchor: string;
      origin: readonly Note[];
      deltaBeats: number;
      deltaPitch: number;
    }
  | {
      mode: 'resize';
      anchor: string;
      origin: readonly Note[];
      deltaBeats: number;
    }
  | {
      /** A note being drawn: it exists only in the drag until released. */
      mode: 'create';
      note: Note;
      deltaBeats: number;
    }
  | { mode: 'velocity'; id: string; velocity: number };

/** `notes` with `drag` applied. Notes the drag doesn't mention are returned as they are. */
export function applyDrag(notes: readonly Note[], drag: NoteDrag, grid: number): Note[] {
  switch (drag.mode) {
    case 'move': {
      const anchor = drag.origin.find((n) => n.id === drag.anchor);
      if (!anchor || drag.origin.length === 0) return [...notes];
      // The anchor lands on a grid line; the rest keep their spacing from it.
      // Nothing may leave beat 0 or the keyboard, so the whole group stops.
      let dBeats = snapToGrid(anchor.startBeat + drag.deltaBeats, grid) - anchor.startBeat;
      dBeats = Math.max(dBeats, -Math.min(...drag.origin.map((n) => n.startBeat)));
      const dPitch = clamp(
        drag.deltaPitch,
        MIN_PITCH - Math.min(...drag.origin.map((n) => n.pitch)),
        MAX_PITCH - Math.max(...drag.origin.map((n) => n.pitch)),
      );
      const moved = new Map(drag.origin.map((n) => [n.id, n]));
      return notes.map((n) => {
        const from = moved.get(n.id);
        return from
          ? { ...n, startBeat: Math.max(0, from.startBeat + dBeats), pitch: from.pitch + dPitch }
          : n;
      });
    }
    case 'resize': {
      const anchor = drag.origin.find((n) => n.id === drag.anchor);
      if (!anchor) return [...notes];
      const dLength = resizeNote(anchor, drag.deltaBeats, grid) - anchor.lengthBeats;
      const sized = new Map(drag.origin.map((n) => [n.id, n]));
      return notes.map((n) => {
        const from = sized.get(n.id);
        return from
          ? { ...n, lengthBeats: Math.max(MIN_NOTE_BEATS, from.lengthBeats + dLength) }
          : n;
      });
    }
    case 'create':
      return [
        ...notes,
        { ...drag.note, lengthBeats: resizeNote(drag.note, drag.deltaBeats, grid) },
      ];
    case 'velocity':
      return notes.map((n) => (n.id === drag.id ? { ...n, velocity: drag.velocity } : n));
  }
}
