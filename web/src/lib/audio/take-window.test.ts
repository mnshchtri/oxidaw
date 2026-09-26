import { describe, expect, it } from 'vitest';
import { takeClip } from './take-window';

describe('takeClip', () => {
  it('plays a whole take where it landed', () => {
    expect(takeClip(1000, 500)).toEqual({ startFrame: 1000, offsetFrames: 0, lengthFrames: 500 });
  });

  it('trims what compensation moved before the timeline start', () => {
    expect(takeClip(-120, 500)).toEqual({ startFrame: 0, offsetFrames: 120, lengthFrames: 380 });
  });

  it('cuts a punch take to exactly its window', () => {
    // Pre-roll from 1000, punch 2000..3000, recorded until 4000.
    expect(takeClip(1000, 3000, { startFrame: 2000, endFrame: 3000 })).toEqual({
      startFrame: 2000,
      offsetFrames: 1000,
      lengthFrames: 1000,
    });
  });

  it('ends a punch take stopped before punch-out where the take ends', () => {
    expect(takeClip(1000, 1500, { startFrame: 2000, endFrame: 3000 })).toEqual({
      startFrame: 2000,
      offsetFrames: 1000,
      lengthFrames: 500,
    });
  });

  it('cuts after compensation: the window is in timeline frames', () => {
    // The raw take started at 1000; 64 frames of latency put it at 936.
    expect(takeClip(936, 3000, { startFrame: 2000, endFrame: 3000 })).toEqual({
      startFrame: 2000,
      offsetFrames: 1064,
      lengthFrames: 1000,
    });
  });
});
