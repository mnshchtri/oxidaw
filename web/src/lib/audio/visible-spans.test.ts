import { describe, expect, it } from 'vitest';
import { visibleSpans, type StackedClip } from './visible-spans';

const clip = (start: number, length: number, muted = false): StackedClip => ({
  start,
  length,
  muted,
});

describe('visibleSpans', () => {
  it('plays clips that don’t overlap in full', () => {
    expect(visibleSpans([clip(0, 100), clip(200, 50)])).toEqual([
      [{ start: 0, end: 100 }],
      [{ start: 200, end: 250 }],
    ]);
  });

  it('lets the later clip hide the part of the earlier one it covers', () => {
    expect(visibleSpans([clip(0, 100), clip(60, 100)])).toEqual([
      [{ start: 0, end: 60 }],
      [{ start: 60, end: 160 }],
    ]);
  });

  it('splits a clip around one nested on top of it', () => {
    expect(visibleSpans([clip(0, 100), clip(40, 20)])).toEqual([
      [
        { start: 0, end: 40 },
        { start: 60, end: 100 },
      ],
      [{ start: 40, end: 60 }],
    ]);
  });

  it('hides a clip that’s fully covered, even by several clips', () => {
    expect(visibleSpans([clip(10, 80), clip(0, 50), clip(50, 50)])).toEqual([
      [],
      [{ start: 0, end: 50 }],
      [{ start: 50, end: 100 }],
    ]);
  });

  it('shows gaps between covering clips', () => {
    expect(visibleSpans([clip(0, 100), clip(10, 10), clip(50, 10), clip(90, 30)])[0]).toEqual([
      { start: 0, end: 10 },
      { start: 20, end: 50 },
      { start: 60, end: 90 },
    ]);
  });

  it('a muted clip neither plays nor hides', () => {
    expect(visibleSpans([clip(0, 100), clip(20, 40, true)])).toEqual([
      [{ start: 0, end: 100 }],
      [],
    ]);
  });
});
