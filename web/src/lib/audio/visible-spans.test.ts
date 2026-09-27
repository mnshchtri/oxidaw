import { describe, expect, it } from 'vitest';
// The vectors oxidaw-render's Rust port checks too (ADR-0018 §2).
import spanVectors from '../../../../crates/oxidaw-render/tests/fixtures/span-vectors.json?raw';
import {
  playbackSpans,
  visibleSpans,
  type FadedClip,
  type PlaybackSpan,
  type StackedClip,
} from './visible-spans';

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

const faded = (start: number, length: number, fades: Partial<FadedClip> = {}): FadedClip => ({
  start,
  length,
  muted: false,
  fadeIn: 0,
  fadeOut: 0,
  ...fades,
});

describe('playbackSpans (ADR-0016 §3)', () => {
  const AUTO = 10;

  it('gives a clip against silence only its own fades', () => {
    expect(playbackSpans([faded(0, 100, { fadeIn: 5, fadeOut: 7 })], AUTO)).toEqual([
      [{ start: 0, end: 100, fadeIn: 5, fadeOut: 7 }],
    ]);
    expect(playbackSpans([faded(0, 100), faded(200, 50)], AUTO)).toEqual([
      [{ start: 0, end: 100, fadeIn: 0, fadeOut: 0 }],
      [{ start: 200, end: 250, fadeIn: 0, fadeOut: 0 }],
    ]);
  });

  it('crossfades inside a clip laid over the middle of another', () => {
    expect(playbackSpans([faded(0, 300), faded(100, 100)], AUTO)).toEqual([
      [
        { start: 0, end: 110, fadeIn: 0, fadeOut: 10 },
        { start: 190, end: 300, fadeIn: 10, fadeOut: 0 },
      ],
      [{ start: 100, end: 200, fadeIn: 10, fadeOut: 10 }],
    ]);
  });

  it('makes a fade over another clip a crossfade of that length', () => {
    const [under, over] = playbackSpans([faded(0, 300), faded(100, 200, { fadeIn: 60 })], AUTO);
    expect(under).toEqual([{ start: 0, end: 160, fadeIn: 0, fadeOut: 60 }]);
    expect(over).toEqual([{ start: 100, end: 300, fadeIn: 60, fadeOut: 0 }]);
  });

  it('clamps a crossfade to half the upper span and to the audio under it', () => {
    // Upper span of 12 frames: at most 6 each side.
    expect(playbackSpans([faded(0, 100), faded(50, 12)], AUTO)[1]).toEqual([
      { start: 50, end: 62, fadeIn: 6, fadeOut: 6 },
    ]);
    // The lower clip ends 4 frames into the upper one.
    expect(playbackSpans([faded(0, 54), faded(50, 100)], AUTO)).toEqual([
      [{ start: 0, end: 54, fadeIn: 0, fadeOut: 4 }],
      [{ start: 50, end: 150, fadeIn: 4, fadeOut: 0 }],
    ]);
  });

  it('crossfades each edge of a comp', () => {
    // Three takes over 0..300; the middle of the first is comped to the top.
    const takes = [faded(0, 300), faded(0, 300), faded(0, 300), faded(100, 100)];
    const spans = playbackSpans(takes, AUTO);
    expect(spans[0]).toEqual([]);
    expect(spans[1]).toEqual([]);
    expect(spans[2]).toEqual([
      { start: 0, end: 110, fadeIn: 0, fadeOut: 10 },
      { start: 190, end: 300, fadeIn: 10, fadeOut: 0 },
    ]);
    expect(spans[3]).toEqual([{ start: 100, end: 200, fadeIn: 10, fadeOut: 10 }]);
  });

  it('keeps a crossfade whole when the clip’s own fade doesn’t fit beside it', () => {
    // The upper clip starts over silence with a long fade-in and ends
    // over the lower one; the crossfade at its end wins.
    const [, upper] = playbackSpans([faded(50, 100), faded(0, 60, { fadeIn: 55 })], AUTO);
    expect(upper).toEqual([{ start: 0, end: 60, fadeIn: 50, fadeOut: 10 }]);
  });

  it('ignores a muted clip, and carries nothing on under a silent one', () => {
    const muted = { ...faded(100, 100), muted: true };
    expect(playbackSpans([faded(0, 300), muted], AUTO)[0]).toEqual([
      { start: 0, end: 300, fadeIn: 0, fadeOut: 0 },
    ]);
    // The punch hole: the clip fades out into it and back in after it.
    const hole = { ...faded(100, 100), silent: true };
    expect(playbackSpans([faded(0, 300), hole], AUTO)[0]).toEqual([
      { start: 0, end: 110, fadeIn: 0, fadeOut: 10 },
      { start: 190, end: 300, fadeIn: 10, fadeOut: 0 },
    ]);
  });

  it('cuts hard when there’s no room for a frame of crossfade', () => {
    expect(playbackSpans([faded(0, 100), faded(50, 1)], AUTO)).toEqual([
      [
        { start: 0, end: 50, fadeIn: 0, fadeOut: 0 },
        { start: 51, end: 100, fadeIn: 0, fadeOut: 0 },
      ],
      [{ start: 50, end: 51, fadeIn: 0, fadeOut: 0 }],
    ]);
  });
});

describe('shared span vectors', () => {
  const { cases } = JSON.parse(spanVectors) as {
    cases: { name: string; autoFrames: number; clips: FadedClip[]; expected: PlaybackSpan[][] }[];
  };

  it.each(cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    expect(playbackSpans(c.clips, c.autoFrames)).toEqual(c.expected);
  });
});
