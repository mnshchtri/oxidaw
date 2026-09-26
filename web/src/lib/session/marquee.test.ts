import { describe, expect, it } from 'vitest';
import { boxBetween, marqueeSelection, touching } from './marquee';

describe('marquee (ADR-0016 §6)', () => {
  const box = (left: number, top: number, right: number, bottom: number) => ({
    left,
    top,
    right,
    bottom,
  });
  const clips = [
    { id: 'a', box: box(0, 0, 100, 40) },
    { id: 'b', box: box(120, 0, 200, 40) },
    { id: 'c', box: box(50, 60, 150, 100) },
  ];

  it('builds the rectangle from corners dragged in any direction', () => {
    expect(boxBetween({ x: 30, y: 80 }, { x: 10, y: 5 })).toEqual(box(10, 5, 30, 80));
  });

  it('selects every clip the rectangle touches, edges included', () => {
    expect(touching(clips, box(90, 30, 110, 70))).toEqual(['a', 'c']);
    expect(touching(clips, box(100, 40, 120, 60))).toEqual(['a', 'b', 'c']);
    expect(touching(clips, box(101, 41, 119, 59))).toEqual([]);
  });

  it('replaces the selection, or adds to it with a modifier', () => {
    expect(marqueeSelection(['x', 'a'], ['a', 'b'], false)).toEqual(['a', 'b']);
    expect(marqueeSelection(['x', 'a'], ['a', 'b'], true)).toEqual(['x', 'a', 'b']);
  });
});
