import { describe, expect, it } from 'vitest';
import { TempoMap } from '../project/tempo';
import { formatBarsBeats, formatClock, playheadSeconds } from './timecode';

const fourFour = new TempoMap([{ beat: 0, bpm: 120 }], [{ bar: 0, numerator: 4, denominator: 4 }]);

describe('formatClock', () => {
  it('formats minutes, seconds, milliseconds', () => {
    expect(formatClock(0)).toBe('0:00.000');
    expect(formatClock(61.2345)).toBe('1:01.234');
  });
});

describe('formatBarsBeats', () => {
  it('starts at 1.1.1', () => {
    expect(formatBarsBeats(0, fourFour)).toBe('1.1.1');
  });

  it('counts beats and sixteenths at 120 BPM 4/4 (0.5 s per beat)', () => {
    expect(formatBarsBeats(0.5, fourFour)).toBe('1.2.1');
    expect(formatBarsBeats(0.625, fourFour)).toBe('1.2.2');
    expect(formatBarsBeats(2, fourFour)).toBe('2.1.1');
  });

  it('follows the time signature', () => {
    // 3/4 at 120 BPM: 1.5 s per bar.
    const threeFour = new TempoMap(
      [{ beat: 0, bpm: 120 }],
      [{ bar: 0, numerator: 3, denominator: 4 }],
    );
    expect(formatBarsBeats(1.5, threeFour)).toBe('2.1.1');
  });

  it('follows tempo and meter changes', () => {
    // Bar 1 (0-based) switches to 6/8 at beat 4 = 2 s; the tempo halves at
    // beat 5 = 2.5 s, so an eighth note lasts 0.5 s from there.
    const map = new TempoMap(
      [
        { beat: 0, bpm: 120 },
        { beat: 5, bpm: 60 },
      ],
      [
        { bar: 0, numerator: 4, denominator: 4 },
        { bar: 1, numerator: 6, denominator: 8 },
      ],
    );
    expect(formatBarsBeats(2, map)).toBe('2.1.1');
    expect(formatBarsBeats(2.25, map)).toBe('2.2.1');
    expect(formatBarsBeats(2.5, map)).toBe('2.3.1');
    expect(formatBarsBeats(3, map)).toBe('2.4.1');
  });
});

describe('playheadSeconds', () => {
  it('is 0 before the engine reports a sample rate', () => {
    expect(playheadSeconds(48_000, null)).toBe(0);
    expect(playheadSeconds(48_000, 48_000)).toBe(1);
  });
});
