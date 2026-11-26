import { describe, expect, it } from 'vitest';
import type { Note } from '../project/model';
import {
  applyDrag,
  GRIDS,
  hitTest,
  isBlackKey,
  keyToPitch,
  MAX_PITCH,
  moveNote,
  pitchName,
  pitchToY,
  resizeNote,
  snapToGrid,
  velocityAt,
  xToBeat,
  beatToX,
  yToPitch,
  type RollView,
} from './piano-roll-math';

const view: RollView = { pxPerBeat: 80, rowPx: 12 };

function note(pitch: number, startBeat: number, lengthBeats: number): Note {
  return { id: `${pitch}@${startBeat}`, pitch, startBeat, lengthBeats, velocity: 0.8 };
}

describe('pitch and beat geometry', () => {
  it('puts the highest pitch in the top row and round-trips rows', () => {
    expect(pitchToY(MAX_PITCH, view)).toBe(0);
    expect(pitchToY(0, view)).toBe(127 * 12);
    for (const pitch of [0, 1, 60, 126, 127]) {
      const y = pitchToY(pitch, view);
      expect(yToPitch(y, view)).toBe(pitch);
      expect(yToPitch(y + 11.9, view)).toBe(pitch);
    }
  });

  it('clamps a pointer above or below the keyboard', () => {
    expect(yToPitch(-50, view)).toBe(127);
    expect(yToPitch(99_999, view)).toBe(0);
  });

  it('converts between beats and pixels both ways', () => {
    expect(beatToX(2.5, view)).toBe(200);
    expect(xToBeat(200, view)).toBe(2.5);
  });
});

describe('snapping', () => {
  it('rounds to the nearest grid line and never goes before beat 0', () => {
    expect(snapToGrid(1.3, 0.5)).toBe(1.5);
    expect(snapToGrid(1.2, 0.5)).toBe(1);
    expect(snapToGrid(-3, 0.25)).toBe(0);
  });

  it('leaves the beat alone with no grid', () => {
    expect(snapToGrid(1.337, 0)).toBe(1.337);
    expect(snapToGrid(-1, 0)).toBe(0);
  });

  it('offers quarter-beat subdivisions from 1/4 to 1/32', () => {
    expect(GRIDS.map((g) => g.beats)).toEqual([1, 0.5, 0.25, 0.125]);
  });
});

describe('keys', () => {
  it('names pitches with middle C as C4', () => {
    expect(pitchName(60)).toBe('C4');
    expect(pitchName(61)).toBe('C♯4');
    expect(pitchName(0)).toBe('C-1');
    expect(pitchName(127)).toBe('G9');
  });

  it('knows the black keys', () => {
    expect([60, 61, 62, 63, 64].map(isBlackKey)).toEqual([false, true, false, true, false]);
  });

  it('maps the home row to the white keys and the row above to the black', () => {
    expect(keyToPitch('KeyA', 4)).toBe(60);
    expect(keyToPitch('KeyW', 4)).toBe(61);
    expect(keyToPitch('KeyJ', 4)).toBe(71);
    expect(keyToPitch('KeyK', 4)).toBe(72);
    expect(keyToPitch('KeyL', 3)).toBe(62);
  });

  it('ignores other keys and anything past the top of the keyboard', () => {
    expect(keyToPitch('KeyQ', 4)).toBeNull();
    expect(keyToPitch('Space', 4)).toBeNull();
    expect(keyToPitch('KeyL', 8)).toBe(122);
    expect(keyToPitch('KeyL', 9)).toBeNull(); // 134
  });
});

describe('hit testing', () => {
  const notes = [note(60, 0, 1), note(64, 1, 2), note(60, 0.5, 1)];

  it('finds the note under a point, the later one when they overlap', () => {
    expect(hitTest(notes, 0.25, 60, view)?.note).toBe(notes[0]);
    expect(hitTest(notes, 0.75, 60, view)?.note).toBe(notes[2]);
    expect(hitTest(notes, 1.5, 64, view)?.note).toBe(notes[1]);
  });

  it('misses another pitch, and the beat a note ends on', () => {
    expect(hitTest(notes, 0.25, 61, view)).toBeNull();
    expect(hitTest(notes, 3, 64, view)).toBeNull();
    expect(hitTest(notes, 0.99, 64, view)).toBeNull();
  });

  it("calls the last few pixels a note's resize handle", () => {
    // A one-beat note is 80 px: the handle is the last 6 px, 0.075 beat.
    expect(hitTest([note(60, 0, 1)], 0.5, 60, view)?.zone).toBe('body');
    expect(hitTest([note(60, 0, 1)], 0.95, 60, view)?.zone).toBe('resize');
  });

  it('keeps a narrow note grabbable by shrinking the handle', () => {
    // 1/16 beat is 5 px: the handle is half of that, 2.5 px.
    const tiny = [note(60, 0, 1 / 16)];
    expect(hitTest(tiny, 0.005, 60, view)?.zone).toBe('body');
    expect(hitTest(tiny, 0.06, 60, view)?.zone).toBe('resize');
  });
});

describe('drag math', () => {
  it('moves a note by beats and rows, snapping its start', () => {
    expect(moveNote({ startBeat: 1, pitch: 60 }, 0.6, 2, 0.5)).toEqual({
      startBeat: 1.5,
      pitch: 62,
    });
  });

  it('stops a note at beat 0 and at the ends of the keyboard', () => {
    expect(moveNote({ startBeat: 0.5, pitch: 1 }, -4, -5, 0.25)).toEqual({
      startBeat: 0,
      pitch: 0,
    });
    expect(moveNote({ startBeat: 0, pitch: 126 }, 0, 9, 0.25).pitch).toBe(127);
  });

  it('resizes by snapping the end, never below one grid step', () => {
    expect(resizeNote({ startBeat: 1, lengthBeats: 1 }, 0.9, 0.5)).toBe(2);
    expect(resizeNote({ startBeat: 1, lengthBeats: 1 }, -5, 0.5)).toBe(0.5);
    expect(resizeNote({ startBeat: 1, lengthBeats: 1 }, -5, 0)).toBe(1 / 16);
  });
});

describe('velocity lane', () => {
  it('is loud at the top and quiet at the bottom, never silent', () => {
    expect(velocityAt(0, 60)).toBe(1);
    expect(velocityAt(30, 60)).toBe(0.5);
    expect(velocityAt(60, 60)).toBe(0.01);
    expect(velocityAt(-10, 60)).toBe(1);
  });
});

describe('applyDrag', () => {
  const a = note(60, 1, 1);
  const b = note(64, 2, 0.5);
  const c = note(72, 4, 1);

  it('moves the selected group together, snapping the anchor and keeping the spacing', () => {
    const out = applyDrag(
      [a, b, c],
      { mode: 'move', anchor: a.id, origin: [a, b], deltaBeats: 0.6, deltaPitch: 3 },
      0.5,
    );
    expect(out[0]).toMatchObject({ startBeat: 1.5, pitch: 63 });
    expect(out[1]).toMatchObject({ startBeat: 2.5, pitch: 67 });
    expect(out[2]).toBe(c);
  });

  it('stops the whole group at beat 0 and at the ends of the keyboard', () => {
    const left = applyDrag(
      [a, b],
      { mode: 'move', anchor: b.id, origin: [a, b], deltaBeats: -10, deltaPitch: 0 },
      0.25,
    );
    expect(left.map((n) => n.startBeat)).toEqual([0, 1]);
    const up = applyDrag(
      [a, c],
      { mode: 'move', anchor: a.id, origin: [a, c], deltaBeats: 0, deltaPitch: 99 },
      0.25,
    );
    expect(up.map((n) => n.pitch)).toEqual([115, 127]);
  });

  it('is a function of where the drag is now, not of how it got there', () => {
    const drag = { mode: 'move' as const, anchor: a.id, origin: [a], deltaBeats: 0, deltaPitch: 0 };
    expect(applyDrag([a], drag, 0.25)).toEqual([a]);
  });

  it('resizes every selected note by the anchor’s snapped change', () => {
    const out = applyDrag(
      [a, b],
      { mode: 'resize', anchor: a.id, origin: [a, b], deltaBeats: 0.9 },
      0.5,
    );
    expect(out[0].lengthBeats).toBe(2);
    expect(out[1].lengthBeats).toBe(1.5);
  });

  it('never resizes below the shortest note', () => {
    const out = applyDrag(
      [a, b],
      { mode: 'resize', anchor: a.id, origin: [a, b], deltaBeats: -50 },
      0.5,
    );
    expect(out[0].lengthBeats).toBe(0.5);
    expect(out[1].lengthBeats).toBe(1 / 16);
  });

  it('adds a note being drawn, as long as the drag stretches it', () => {
    const fresh = note(67, 3, 0.25);
    const out = applyDrag([a], { mode: 'create', note: fresh, deltaBeats: 0.8 }, 0.25);
    expect(out).toHaveLength(2);
    expect(out[1]).toMatchObject({ id: fresh.id, startBeat: 3, lengthBeats: 1 });
    // A click with no drag keeps one grid step.
    expect(applyDrag([], { mode: 'create', note: fresh, deltaBeats: 0 }, 0.25)[0].lengthBeats).toBe(
      0.25,
    );
  });

  it('sets one note’s velocity', () => {
    const out = applyDrag([a, b], { mode: 'velocity', id: b.id, velocity: 0.3 }, 0.25);
    expect(out[0].velocity).toBe(0.8);
    expect(out[1].velocity).toBe(0.3);
  });
});
