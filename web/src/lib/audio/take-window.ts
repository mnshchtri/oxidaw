// Where a recorded take's clip sits on the timeline (ADR-0012 §4,
// ADR-0015 §3). The file always holds the whole take; the clip is a window
// onto it.

export interface TakeClip {
  /** Timeline frame of the clip's start, never before 0. */
  startFrame: number;
  /** Frames of the file before the clip's start. */
  offsetFrames: number;
  lengthFrames: number;
}

/**
 * The clip for a take of `frames` frames whose first sample lands on
 * timeline frame `startFrame` (after latency compensation, so it may be
 * negative). Frames before the timeline starts are trimmed, and a punch
 * `window` (`endFrame` exclusive) trims both ends. The clip keeps at least
 * one frame; the caller drops takes that miss the window.
 */
export function takeClip(
  startFrame: number,
  frames: number,
  window?: { startFrame: number; endFrame: number },
): TakeClip {
  const from = Math.max(0, startFrame, window?.startFrame ?? 0);
  const to = Math.min(startFrame + frames, window?.endFrame ?? Infinity);
  const offsetFrames = Math.min(from - startFrame, frames - 1);
  return {
    startFrame: Math.max(0, startFrame + offsetFrames),
    offsetFrames,
    lengthFrames: Math.max(1, to - startFrame - offsetFrames),
  };
}
