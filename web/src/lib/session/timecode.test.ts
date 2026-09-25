import { describe, expect, it } from 'vitest';
import { formatBarsBeats, formatClock, playheadSeconds } from './timecode';

const fourFour = { tempoBpm: 120, timeSignature: { numerator: 4, denominator: 4 } };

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
    const threeFour = { tempoBpm: 120, timeSignature: { numerator: 3, denominator: 4 } };
    expect(formatBarsBeats(1.5, threeFour)).toBe('2.1.1');
  });
});

describe('playheadSeconds', () => {
  it('is 0 before the engine reports a sample rate', () => {
    expect(playheadSeconds(48_000, null)).toBe(0);
    expect(playheadSeconds(48_000, 48_000)).toBe(1);
  });
});
