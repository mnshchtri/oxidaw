import { describe, expect, it } from 'vitest';
import { findOnset, LevelCollector, measureRoundTrip, type CapturedInput } from './onset';

const RATE = 48_000;
/** Eight clicks half a second apart, from frame 96 000. */
const CLICKS = Array.from({ length: 8 }, (_, i) => 96_000 + i * 24_000);

/** Input from frame 90 000 with a decaying burst `latency(i)` frames after click i (none for `null`). */
function captured(latency: (i: number) => number | null, noise = 0): CapturedInput {
  const startFrame = 90_000;
  const levels = new Float32Array(8 * 24_000 + 30_000);
  // A fixed pseudo-random sequence, so the test is repeatable.
  let seed = 1;
  for (let f = 0; f < levels.length; f++) {
    seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
    levels[f] = (noise * seed) / 2 ** 31;
  }
  CLICKS.forEach((click, i) => {
    const l = latency(i);
    if (l === null) return;
    const at = click + l - startFrame;
    for (let f = 0; f < 1440; f++)
      levels[at + f] = Math.max(levels[at + f], 0.8 * Math.exp(-f / 288));
  });
  return { startFrame, levels };
}

describe('onset detection (ADR-0014 §3)', () => {
  it('finds a clean loopback to the frame', () => {
    const input = captured(() => 517);
    expect(findOnset(input, CLICKS[0], 24_000)).toBe(517);
    expect(measureRoundTrip(input, CLICKS, RATE)).toEqual({
      ok: true,
      latencyFrames: 517,
      spreadFrames: 0,
      found: 8,
    });
  });

  it('takes the median, and tolerates low noise and two missing clicks', () => {
    const input = captured((i) => (i === 2 || i === 5 ? null : 500 + (i % 3) * 10), 0.002);
    const result = measureRoundTrip(input, CLICKS, RATE);
    expect(result).toMatchObject({ ok: true, found: 6, spreadFrames: 10 });
    expect(result.ok && result.latencyFrames).toBe(505);
  });

  it('reports no signal when the clicks never come back', () => {
    expect(
      measureRoundTrip(
        captured(() => null),
        CLICKS,
        RATE,
      ),
    ).toMatchObject({
      ok: false,
      reason: 'no-signal',
      found: 0,
    });
    // Three missing is one too many.
    const three = captured((i) => (i < 3 ? null : 500));
    expect(measureRoundTrip(three, CLICKS, RATE)).toMatchObject({
      ok: false,
      reason: 'no-signal',
      found: 5,
    });
  });

  it('reports noise that buries the clicks', () => {
    expect(
      measureRoundTrip(
        captured(() => 500, 0.5),
        CLICKS,
        RATE,
      ),
    ).toMatchObject({
      ok: false,
      reason: 'noisy',
    });
  });

  it('rejects onsets that disagree by a millisecond or more', () => {
    const input = captured((i) => 500 + (i % 2) * 48);
    expect(measureRoundTrip(input, CLICKS, RATE)).toEqual({
      ok: false,
      reason: 'inconsistent',
      found: 8,
      spreadFrames: 48,
    });
    const justUnder = captured((i) => 500 + (i % 2) * 47);
    expect(measureRoundTrip(justUnder, CLICKS, RATE).ok).toBe(true);
  });

  it('looks no further than the next click', () => {
    // Click 0's own onset is missing; click 1's must not be taken for it.
    const input = captured((i) => (i === 0 ? null : 500));
    expect(findOnset(input, CLICKS[0], 24_000)).toBe('silent');
  });
});

describe('LevelCollector', () => {
  it('keeps the louder channel by timeline frame, skipping stopped records', () => {
    const collector = new LevelCollector(8);
    const pcm = new Float32Array([0.1, -0.5, -0.3, 0.2, 0, 0]);
    collector.push(0, pcm, 3, true);
    expect(collector.result()).toBeNull();
    collector.push(1000, pcm, 3, false);
    // A dropped record leaves silence; frames past the capacity are cut.
    collector.push(1005, pcm, 3, false);
    expect(collector.result()).toEqual({
      startFrame: 1000,
      levels: new Float32Array([0.5, 0.3, 0, 0, 0, 0.5, 0.3, 0]),
    });
  });
});
