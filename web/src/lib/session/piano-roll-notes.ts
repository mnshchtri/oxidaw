// Pure note maths for the piano roll. No DOM, no state: the component owns
// both and calls these so the rules stay testable.

import type { MidiNote } from '../project/model';

export type RollNote = MidiNote;

export const MIN_PITCH = 24; // C1
export const MAX_PITCH = 96; // C7
export const GRID_DIVISIONS = [1, 2, 4, 8] as const; // per beat

export function snapBeat(beat: number, division: number): number {
  return Math.round(beat * division) / division;
}

export function clampPitch(pitch: number): number {
  return Math.min(MAX_PITCH, Math.max(MIN_PITCH, Math.round(pitch)));
}

export function moveNote(
  note: RollNote,
  beatDelta: number,
  pitchDelta: number,
  division: number,
  totalBeats: number,
): RollNote {
  const beat = snapBeat(note.beat + beatDelta, division);
  return {
    ...note,
    beat: Math.min(Math.max(0, beat), Math.max(0, totalBeats - note.length)),
    pitch: clampPitch(note.pitch + pitchDelta),
  };
}

export function resizeNote(
  note: RollNote,
  lengthDelta: number,
  division: number,
  totalBeats: number,
): RollNote {
  const min = 1 / division;
  const length = snapBeat(note.length + lengthDelta, division);
  return { ...note, length: Math.min(Math.max(min, length), totalBeats - note.beat) };
}

const NAMES = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];

export function pitchName(pitch: number): string {
  return `${NAMES[pitch % 12]}${Math.floor(pitch / 12) - 1}`;
}

export function isBlackKey(pitch: number): boolean {
  return [1, 3, 6, 8, 10].includes(pitch % 12);
}
