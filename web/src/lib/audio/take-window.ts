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

/** A loop pass as the recorder Worker reports it (`TakePass`). */
export interface RecordedPass {
  timelineFrame: number;
  fileFrame: number;
  frames: number;
}

/**
 * The clips of a loop recording (ADR-0015 §3), one per pass, in pass
 * order. `compensationFrames` moves the whole file earlier first, so each
 * pass's audio is read that much later in the file; the windows are then
 * cut to the loop region (`endFrame` exclusive), which drops the pre-roll.
 * An unfinished last pass shorter than `minLastFrames` (a bar) is only the
 * time it took to reach Stop and is dropped, unless it's the only pass.
 */
export function loopTakeClips(
  passes: readonly RecordedPass[],
  fileFrames: number,
  compensationFrames: number,
  region: { startFrame: number; endFrame: number },
  minLastFrames: number,
): TakeClip[] {
  const clips: TakeClip[] = [];
  passes.forEach((pass, i) => {
    const start = Math.max(pass.timelineFrame, region.startFrame);
    const end = Math.min(pass.timelineFrame + pass.frames, region.endFrame);
    const offsetFrames = pass.fileFrame + compensationFrames + (start - pass.timelineFrame);
    const lengthFrames = Math.min(end - start, fileFrames - offsetFrames);
    if (lengthFrames <= 0) return;
    const last = i === passes.length - 1;
    const unfinished = end < region.endFrame;
    if (last && unfinished && clips.length > 0 && lengthFrames < minLastFrames) return;
    clips.push({ startFrame: start, offsetFrames, lengthFrames });
  });
  return clips;
}

/** A clip's lane and where it is on the timeline (any unit, `end` exclusive). */
export interface LaneSpan {
  lane: number;
  start: number;
  end: number;
}

/** The lowest lane with no clip in `taken` overlapping `[start, end)` (ADR-0015 §4). */
export function freeLane(taken: readonly LaneSpan[], start: number, end: number): number {
  const busy = new Set(taken.filter((t) => t.start < end && start < t.end).map((t) => t.lane));
  let lane = 0;
  while (busy.has(lane)) lane++;
  return lane;
}
