import { describe, expect, it } from 'vitest';
// The same vectors crates/oxidaw-project/src/tempo.rs checks, so the two
// implementations can't drift apart (ADR-0010 §2).
import vectorsJson from '../../../../crates/oxidaw-project/tests/fixtures/tempo-vectors.json?raw';
import { framesToBeatAt, type MeterChange, type TempoPoint } from './model';
import { clickFrames, TempoMap } from './tempo';

interface Case {
  name: string;
  sampleRate: number;
  tempoMap: TempoPoint[];
  meterMap: MeterChange[];
  beatToFrame: [number, number][];
  secondsToBeat: [number, number][];
  barToBeat: [number, number][];
  barBeat: [number, number, number][];
  engineSegments: [number, number][];
}

const { cases } = JSON.parse(vectorsJson) as { cases: Case[] };

const fourFour: MeterChange[] = [{ bar: 0, numerator: 4, denominator: 4 }];

describe('shared tempo vectors', () => {
  it('has cases', () => expect(cases.length).toBeGreaterThan(0));

  describe.each(cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const map = new TempoMap(c.tempoMap, c.meterMap);

    it('beat → frame', () => {
      for (const [beat, frame] of c.beatToFrame) {
        expect(map.beatToFrame(beat, c.sampleRate), `beat ${beat}`).toBe(frame);
      }
    });

    it('seconds → beat', () => {
      for (const [seconds, beat] of c.secondsToBeat) {
        expect(map.secondsToBeat(seconds), `${seconds}s`).toBeCloseTo(beat, 9);
      }
    });

    it('bar → beat', () => {
      for (const [bar, beat] of c.barToBeat) expect(map.barToBeat(bar), `bar ${bar}`).toBe(beat);
    });

    it('beat → bar and grid beat', () => {
      for (const [beat, bar, grid] of c.barBeat) {
        const got = map.barBeat(beat);
        expect([got.bar, got.beat], `beat ${beat}`).toEqual([bar, grid]);
      }
    });

    it('engine tempo table', () => {
      const got = map.engineSegments(c.sampleRate).map((s) => [s.startFrame, s.secondsPerBeat]);
      expect(got).toEqual(c.engineSegments);
    });
  });
});

describe('TempoMap', () => {
  it('frame → beat → frame is exact at a constant tempo (the v2 → v3 migration)', () => {
    for (const bpm of [20, 97.3, 120, 133.333, 999]) {
      const map = new TempoMap([{ beat: 0, bpm }], fourFour);
      for (const rate of [44_100, 48_000, 96_000]) {
        for (const frame of [0, 1, 12_345, 96_000, 1_234_567_891, 0xffff_ffff]) {
          const beat = framesToBeatAt(frame, bpm, rate);
          expect(map.beatToFrame(beat, rate), `${bpm} BPM, ${rate} Hz, ${frame}`).toBe(frame);
        }
      }
    }
  });

  it('snaps to the nearest grid beat of the signature in effect', () => {
    const map = new TempoMap(
      [{ beat: 0, bpm: 120 }],
      [
        { bar: 0, numerator: 4, denominator: 4 },
        { bar: 2, numerator: 6, denominator: 8 }, // from beat 8, eighth-note grid
      ],
    );
    expect(map.snapBeat(1.4)).toBe(1);
    expect(map.snapBeat(1.6)).toBe(2);
    expect(map.snapBeat(-3)).toBe(0);
    expect(map.snapBeat(8.3)).toBe(8.5);
    expect(map.snapBeat(7.9)).toBe(8);
  });

  it('finds the bar at or after a position', () => {
    const map = new TempoMap([{ beat: 0, bpm: 120 }], fourFour);
    expect(map.barAtOrAfter(0)).toBe(0);
    expect(map.barAtOrAfter(4)).toBe(1);
    expect(map.barAtOrAfter(4.5)).toBe(2);
  });

  it('splits the timeline into constant tempo-and-meter segments', () => {
    const map = new TempoMap(
      [
        { beat: 0, bpm: 120 },
        { beat: 6, bpm: 60 }, // mid-bar
      ],
      [
        { bar: 0, numerator: 4, denominator: 4 },
        { bar: 2, numerator: 3, denominator: 4 }, // beat 8
      ],
    );
    const segments = map.gridSegments();
    expect(segments.map((s) => [s.startBeat, s.endBeat])).toEqual([
      [0, 6],
      [6, 8],
      [8, Infinity],
    ]);
    // The mid-bar segment's bar line is bar 1's start, before the segment.
    expect(segments[1]).toMatchObject({ barLineBeat: 4, startSeconds: 3, secondsPerBeat: 1 });
    expect(segments[2]).toMatchObject({ barLineBeat: 8, barBeats: 3, startSeconds: 5 });
  });

  it('builds the click grid: one click per grid beat, the bar line accented', () => {
    const map = new TempoMap(
      [
        { beat: 0, bpm: 120 },
        { beat: 6, bpm: 60 }, // mid-bar: bar 1's third click
        { beat: 6.25, bpm: 90 }, // between clicks: the next one is at beat 7
      ],
      [
        { bar: 0, numerator: 4, denominator: 4 },
        { bar: 2, numerator: 6, denominator: 8 }, // from beat 8, eighths
      ],
    );
    const rate = 48_000;
    expect(map.clickSegments(rate)).toEqual([
      { startFrame: 0, clicksPerBar: 4, firstClickInBar: 0, framesPerClick: 24_000 },
      { startFrame: 144_000, clicksPerBar: 4, firstClickInBar: 2, framesPerClick: 48_000 },
      // Beat 7: 3 s + 0.25 beats at 1 s + 0.75 beats at 2/3 s = 3.75 s.
      { startFrame: 180_000, clicksPerBar: 4, firstClickInBar: 3, framesPerClick: 32_000 },
      // Beat 8: one more beat at 2/3 s.
      { startFrame: 212_000, clicksPerBar: 6, firstClickInBar: 0, framesPerClick: 16_000 },
    ]);
  });

  it('leaves out a segment too short to hold a click', () => {
    const map = new TempoMap(
      [
        { beat: 0, bpm: 120 },
        { beat: 1.25, bpm: 60 },
        { beat: 1.5, bpm: 120 },
      ],
      fourFour,
    );
    expect(map.clickSegments(48_000).map((s) => s.startFrame)).toEqual([0, 54_000]);
  });

  it('lists click frames from a position, across segments', () => {
    const segments = [
      { startFrame: 0, clicksPerBar: 4, firstClickInBar: 0, framesPerClick: 1000.5 },
      { startFrame: 3000, clicksPerBar: 3, firstClickInBar: 0, framesPerClick: 700 },
    ];
    // 1000.5 × 1 rounds up; the first segment stops where the second starts.
    expect(clickFrames(segments, 1500, 4)).toEqual([2001, 3000, 3700, 4400]);
    expect(clickFrames(segments, 0, 2)).toEqual([0, 1001]);
    expect(clickFrames([], 0, 2)).toEqual([]);
  });

  it('counts in one bar of the meter and tempo at the playhead', () => {
    const map = new TempoMap(
      [
        { beat: 0, bpm: 120 },
        { beat: 8, bpm: 60 },
      ],
      [
        { bar: 0, numerator: 4, denominator: 4 },
        { bar: 2, numerator: 6, denominator: 8 },
      ],
    );
    expect(map.countInFrames(0, 48_000)).toBe(96_000);
    expect(map.countInFrames(-1, 48_000)).toBe(96_000);
    // 6/8 is three quarter notes a bar, at 1 s each.
    expect(map.countInFrames(9, 48_000)).toBe(144_000);
  });
});
