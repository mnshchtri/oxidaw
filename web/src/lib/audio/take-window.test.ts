import { describe, expect, it } from 'vitest';
import { freeLane, loopTakeClips, takeClip } from './take-window';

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

describe('loopTakeClips', () => {
  const region = { startFrame: 1000, endFrame: 2000 };
  const BAR = 400;

  it('makes a clip per pass, dropping the pre-roll and reading compensated audio', () => {
    // Played from 600: 400 frames of pre-roll, then two full passes and a
    // 500-frame last one; the file is 2900 frames.
    const passes = [
      { timelineFrame: 600, fileFrame: 0, frames: 1400 },
      { timelineFrame: 1000, fileFrame: 1400, frames: 1000 },
      { timelineFrame: 1000, fileFrame: 2400, frames: 500 },
    ];
    expect(loopTakeClips(passes, 2900, 30, region, BAR)).toEqual([
      { startFrame: 1000, offsetFrames: 430, lengthFrames: 1000 },
      // The pass's last 30 frames of audio come from the next pass's start.
      { startFrame: 1000, offsetFrames: 1430, lengthFrames: 1000 },
      // The file ends 30 frames early once compensated.
      { startFrame: 1000, offsetFrames: 2430, lengthFrames: 470 },
    ]);
  });

  it('keeps a first pass from where it started inside the region', () => {
    const passes = [
      { timelineFrame: 1500, fileFrame: 0, frames: 500 },
      { timelineFrame: 1000, fileFrame: 500, frames: 1000 },
    ];
    expect(loopTakeClips(passes, 1500, 0, region, BAR)).toEqual([
      { startFrame: 1500, offsetFrames: 0, lengthFrames: 500 },
      { startFrame: 1000, offsetFrames: 500, lengthFrames: 1000 },
    ]);
  });

  it('drops an unfinished last pass shorter than a bar, unless it is the only one', () => {
    const passes = [
      { timelineFrame: 1000, fileFrame: 0, frames: 1000 },
      { timelineFrame: 1000, fileFrame: 1000, frames: 399 },
    ];
    expect(loopTakeClips(passes, 1399, 0, region, BAR)).toHaveLength(1);
    expect(
      loopTakeClips([passes[0], { ...passes[1], frames: 400 }], 1400, 0, region, BAR),
    ).toHaveLength(2);
    expect(
      loopTakeClips([{ timelineFrame: 1000, fileFrame: 0, frames: 100 }], 100, 0, region, BAR),
    ).toEqual([{ startFrame: 1000, offsetFrames: 0, lengthFrames: 100 }]);
  });

  it('gives nothing when Stop came during the pre-roll', () => {
    expect(
      loopTakeClips([{ timelineFrame: 200, fileFrame: 0, frames: 700 }], 700, 0, region, BAR),
    ).toEqual([]);
  });
});

describe('freeLane', () => {
  it('picks the lowest lane with nothing overlapping', () => {
    expect(freeLane([], 0, 10)).toBe(0);
    const taken = [
      { lane: 0, start: 0, end: 10 },
      { lane: 1, start: 10, end: 20 }, // touches, doesn't overlap
      { lane: 2, start: 5, end: 8 },
    ];
    expect(freeLane(taken, 5, 15)).toBe(3);
    expect(freeLane(taken, 12, 15)).toBe(0);
    expect(freeLane(taken, 0, 10)).toBe(1);
  });
});
