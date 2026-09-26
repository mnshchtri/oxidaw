// Loopback latency measurement (ADR-0014 §3): the engine plays clicks at
// known timeline frames, the capture ring timestamps the input with the
// same playhead, so how far each click's onset lands after the frame it
// was scheduled at is one round trip — the amount a take must move earlier.
// Pure functions of the captured input, so they're unit-tested on
// synthetic signals.

/** How far after its click the onset may land; wired round trips are a few to a few tens of ms. */
export const ONSET_WINDOW_SECONDS = 0.5;
/** Clicks that must be found out of those played. */
export const MIN_CLICKS_FOUND = 6;
/** The largest spread between measurements that still counts as one latency. */
export const MAX_SPREAD_SECONDS = 0.001;
/** A window whose peak is below this (-40 dBFS) heard nothing. */
const MIN_PEAK = 0.01;
/** A window whose median is above this fraction of its peak is noise, not a click and silence. */
const MAX_MEDIAN_RATIO = 0.1;

/** The captured input: one level per frame (the louder channel's magnitude) from `startFrame` on. */
export interface CapturedInput {
  startFrame: number;
  levels: Float32Array;
}

export type RoundTrip =
  | {
      ok: true;
      /** The median round trip, in frames. */
      latencyFrames: number;
      /** Largest minus smallest measurement, in frames. */
      spreadFrames: number;
      found: number;
    }
  | {
      ok: false;
      /** `no-signal`: the clicks didn't come back; `noisy`: no clean onset; `inconsistent`: the onsets disagree. */
      reason: 'no-signal' | 'noisy' | 'inconsistent';
      found: number;
      spreadFrames: number | null;
    };

/**
 * Where the click scheduled at `clickFrame` came back: the first frame in
 * the window after it louder than half the window's peak, as frames after
 * `clickFrame`; or why there's no clear onset.
 */
export function findOnset(
  input: CapturedInput,
  clickFrame: number,
  windowFrames: number,
): number | 'silent' | 'noisy' {
  const from = Math.max(0, clickFrame - input.startFrame);
  const to = Math.min(input.levels.length, clickFrame - input.startFrame + windowFrames);
  if (to <= from) return 'silent';
  const window = input.levels.subarray(from, to);
  let peak = 0;
  for (const level of window) peak = Math.max(peak, level);
  if (peak < MIN_PEAK) return 'silent';
  // A click is a burst in silence, so most of the window is near zero.
  const sorted = Float32Array.from(window).sort();
  if (sorted[sorted.length >> 1] > peak * MAX_MEDIAN_RATIO) return 'noisy';
  const threshold = peak / 2;
  const at = window.findIndex((level) => level > threshold);
  return from + at - (clickFrame - input.startFrame);
}

/**
 * Measures the round trip from the clicks scheduled at `clickFrames`
 * (ascending). Each onset is looked for up to `ONSET_WINDOW_SECONDS`
 * after its click, and never past the next one.
 */
export function measureRoundTrip(
  input: CapturedInput,
  clickFrames: readonly number[],
  sampleRate: number,
): RoundTrip {
  const maxWindow = Math.round(ONSET_WINDOW_SECONDS * sampleRate);
  const found: number[] = [];
  let silent = 0;
  clickFrames.forEach((frame, i) => {
    const next = clickFrames[i + 1];
    const windowFrames = next === undefined ? maxWindow : Math.min(maxWindow, next - frame);
    const onset = findOnset(input, frame, windowFrames);
    if (onset === 'silent') silent++;
    else if (onset !== 'noisy') found.push(onset);
  });
  const spreadFrames = found.length ? Math.max(...found) - Math.min(...found) : null;
  if (found.length < MIN_CLICKS_FOUND) {
    // Mostly silent windows mean the clicks never arrived; otherwise they were buried.
    const reason = silent > clickFrames.length - MIN_CLICKS_FOUND ? 'no-signal' : 'noisy';
    return { ok: false, reason, found: found.length, spreadFrames };
  }
  if (spreadFrames! >= MAX_SPREAD_SECONDS * sampleRate) {
    return { ok: false, reason: 'inconsistent', found: found.length, spreadFrames };
  }
  const sorted = [...found].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const latencyFrames =
    sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
  return { ok: true, latencyFrames, spreadFrames: spreadFrames!, found: found.length };
}

/**
 * Collects the input during a measurement, in the recorder Worker: from
 * the first record the transport played on, the louder channel's
 * magnitude per frame, placed by timeline frame (so a dropped record
 * leaves silence, not a shift). Holds at most `capacity` frames.
 */
export class LevelCollector {
  startFrame: number | null = null;
  private readonly levels: Float32Array;
  private end = 0;

  constructor(capacity: number) {
    this.levels = new Float32Array(capacity);
  }

  /** One capture record; `stopped` marks one from while the transport was stopped. */
  push(timelineFrame: number, pcm: Float32Array, frames: number, stopped: boolean): void {
    if (stopped || frames === 0) return;
    this.startFrame ??= timelineFrame;
    const at = timelineFrame - this.startFrame;
    const count = Math.min(frames, this.levels.length - at);
    if (at < 0 || count <= 0) return;
    for (let i = 0; i < count; i++) {
      this.levels[at + i] = Math.max(Math.abs(pcm[i * 2]), Math.abs(pcm[i * 2 + 1]));
    }
    this.end = Math.max(this.end, at + count);
  }

  /** What was collected. */
  result(): CapturedInput | null {
    if (this.startFrame === null) return null;
    return { startFrame: this.startFrame, levels: this.levels.slice(0, this.end) };
  }
}
