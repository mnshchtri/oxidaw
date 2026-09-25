// Playhead display formats. Both take seconds, so they work for any source
// of time (engine frames ÷ AudioContext rate today, a seek position later).

import type { TempoMap } from '../project/tempo';

/** `m:ss.mmm` */
export function formatClock(seconds: number): string {
  const totalMs = Math.max(0, Math.floor(seconds * 1000));
  const minutes = Math.floor(totalMs / 60_000);
  const secs = Math.floor((totalMs % 60_000) / 1000);
  const ms = totalMs % 1000;
  return `${minutes}:${String(secs).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

/**
 * `bar.beat.sixteenth`, all 1-based like every DAW's transport readout.
 * The beat counts the signature's denominator note (eighths in 6/8).
 */
export function formatBarsBeats(seconds: number, map: TempoMap): string {
  const { bar, beat, fraction } = map.barBeat(map.secondsToBeat(Math.max(0, seconds)));
  const sixteenth = Math.min(Math.floor(fraction * 4), 3);
  return `${bar + 1}.${beat + 1}.${sixteenth + 1}`;
}

/** The engine's playhead in seconds, or 0 before the engine has started. */
export function playheadSeconds(playheadFrames: number, sampleRate: number | null): number {
  return sampleRate ? playheadFrames / sampleRate : 0;
}
