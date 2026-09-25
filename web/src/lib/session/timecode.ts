// Playhead display formats. Both take seconds, so they work for any source
// of time (engine frames ÷ AudioContext rate today, a seek position later).

import { secondsPerBar, type Project } from '../project/model';

type Meter = Pick<Project, 'tempoBpm' | 'timeSignature'>;

/** `m:ss.mmm` */
export function formatClock(seconds: number): string {
  const totalMs = Math.max(0, Math.floor(seconds * 1000));
  const minutes = Math.floor(totalMs / 60_000);
  const secs = Math.floor((totalMs % 60_000) / 1000);
  const ms = totalMs % 1000;
  return `${minutes}:${String(secs).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

/** `bar.beat.sixteenth`, all 1-based like every DAW's transport readout. */
export function formatBarsBeats(seconds: number, meter: Meter): string {
  const barLength = secondsPerBar(meter);
  const beatLength = barLength / meter.timeSignature.numerator;
  const t = Math.max(0, seconds);
  const bar = Math.floor(t / barLength);
  const intoBar = t - bar * barLength;
  const beat = Math.min(Math.floor(intoBar / beatLength), meter.timeSignature.numerator - 1);
  const intoBeat = intoBar - beat * beatLength;
  const sixteenth = Math.min(Math.floor((intoBeat / beatLength) * 4), 3);
  return `${bar + 1}.${beat + 1}.${sixteenth + 1}`;
}

/** The engine's playhead in seconds, or 0 before the engine has started. */
export function playheadSeconds(playheadFrames: number, sampleRate: number | null): number {
  return sampleRate ? playheadFrames / sampleRate : 0;
}
