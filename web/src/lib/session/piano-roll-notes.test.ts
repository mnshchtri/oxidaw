import { describe, expect, it } from 'vitest';
import {
  MAX_PITCH,
  MIN_PITCH,
  isBlackKey,
  moveNote,
  pitchName,
  resizeNote,
  snapBeat,
} from './piano-roll-notes';

const note = { id: 'n1', pitch: 60, beat: 2, length: 1 };

describe('piano roll notes', () => {
  it('snaps to the grid', () => {
    expect(snapBeat(1.3, 4)).toBe(1.25);
    expect(snapBeat(1.3, 1)).toBe(1);
  });

  it('moves and clamps inside the roll', () => {
    expect(moveNote(note, -10, 0, 4, 16).beat).toBe(0);
    expect(moveNote(note, 100, 0, 4, 16).beat).toBe(15);
    expect(moveNote(note, 0, 100, 4, 16).pitch).toBe(MAX_PITCH);
    expect(moveNote(note, 0, -100, 4, 16).pitch).toBe(MIN_PITCH);
  });

  it('resizes to at least one grid step and no further than the end', () => {
    expect(resizeNote(note, -5, 4, 16).length).toBe(0.25);
    expect(resizeNote(note, 50, 4, 16).length).toBe(14);
  });

  it('names pitches', () => {
    expect(pitchName(60)).toBe('C4');
    expect(isBlackKey(61)).toBe(true);
    expect(isBlackKey(62)).toBe(false);
  });
});
