// Which parts of a track's clips play (ADR-0013 §2): clips are stacked in
// array order, the last on top, and each hides what's under it. A muted
// clip plays nothing and hides nothing. Frames throughout.

export interface Span {
  start: number;
  /** Exclusive. */
  end: number;
}

export interface StackedClip {
  start: number;
  length: number;
  muted: boolean;
}

/** The visible spans of each clip, in the clips' order; a fully covered clip gets none. */
export function visibleSpans(clips: readonly StackedClip[]): Span[][] {
  const result: Span[][] = clips.map(() => []);
  // Sorted, non-overlapping, non-touching spans covered by clips above.
  let covered: Span[] = [];
  for (let i = clips.length - 1; i >= 0; i--) {
    const { start, length, muted } = clips[i];
    const end = start + length;
    if (muted || length <= 0) continue;
    let from = start;
    for (const c of covered) {
      if (c.end <= from) continue;
      if (c.start >= end) break;
      if (c.start > from) result[i].push({ start: from, end: c.start });
      from = Math.max(from, c.end);
      if (from >= end) break;
    }
    if (from < end) result[i].push({ start: from, end });
    covered = cover(covered, { start, end });
  }
  return result;
}

/** `spans` with `add` merged in, still sorted and non-overlapping. */
function cover(spans: Span[], add: Span): Span[] {
  const out: Span[] = [];
  let merged = { ...add };
  for (const s of spans) {
    if (s.end < merged.start) out.push(s);
    else if (s.start > merged.end) {
      out.push(merged);
      merged = s;
    } else merged = { start: Math.min(s.start, merged.start), end: Math.max(s.end, merged.end) };
  }
  out.push(merged);
  return out;
}

/** A clip in the stack, with what `playbackSpans` needs besides `StackedClip`. */
export interface FadedClip extends StackedClip {
  fadeIn: number;
  fadeOut: number;
  /** Covers what's under it but has no audio: the punch hole (ADR-0015 §3). */
  silent?: boolean;
}

/** A part of a clip that plays, with its fades measured from its own edges. */
export interface PlaybackSpan extends Span {
  fadeIn: number;
  fadeOut: number;
}

/**
 * What the engine plays of each clip (ADR-0016 §3): its visible spans, with
 * automatic crossfades where two of them meet. A span edge that's the
 * clip's own edge gets the clip's fade. Where a newer clip's span meets an
 * older one's, the older clip carries on `X` frames into the newer one and
 * the two fade against each other there, `X` being the newer clip's fade at
 * that edge or `autoFrames`, whichever is longer, but at most half the
 * newer span and no more audio than the older clip has. A crossfade under
 * one frame is a hard cut. A silent clip (the punch hole) fades what it
 * covers out like any newer clip; having no audio, it never carries on
 * under another.
 */
export function playbackSpans(clips: readonly FadedClip[], autoFrames: number): PlaybackSpan[][] {
  const parts: Part[] = [];
  const result: PlaybackSpan[][] = visibleSpans(clips).map((spans, clip) => {
    const { start, length, fadeIn, fadeOut } = clips[clip];
    return spans.map((from) => {
      const span = {
        ...from,
        fadeIn: from.start === start ? fadeIn : 0,
        fadeOut: from.end === start + length ? fadeOut : 0,
      };
      parts.push({ clip, span, from, crossIn: false, crossOut: false });
      return span;
    });
  });

  // Spans on a track never overlap, so at most one starts where another
  // ends. Meetings are measured on the spans as `visibleSpans` gave them.
  const startingAt = new Map(parts.map((part) => [part.from.start, part]));
  for (const left of parts) {
    const right = startingAt.get(left.from.end);
    if (right) crossfade(clips, autoFrames, left, right);
  }

  // A crossfade keeps its length; a clip's own fade at the other edge
  // gives way if both don't fit. Two crossfades always fit, as each is at
  // most half the span.
  for (const { span, crossIn, crossOut } of parts) {
    const length = span.end - span.start;
    if (crossOut && !crossIn) span.fadeIn = Math.min(span.fadeIn, length - span.fadeOut);
    else {
      span.fadeIn = Math.min(span.fadeIn, length);
      span.fadeOut = Math.min(span.fadeOut, length - span.fadeIn);
    }
  }
  return result;
}

interface Part {
  clip: number;
  span: PlaybackSpan;
  /** The span before any crossfade extended it. */
  from: Span;
  crossIn: boolean;
  crossOut: boolean;
}

/** Fades `left` into `right` where they meet, carrying the older clip on under the newer. */
function crossfade(clips: readonly FadedClip[], autoFrames: number, left: Part, right: Part): void {
  const edge = left.from.end;
  // The later clip in the array is on top.
  const upperIsRight = right.clip > left.clip;
  const [upper, lower] = upperIsRight ? [right, left] : [left, right];
  const lowerClip = clips[lower.clip];
  if (lowerClip.silent) return; // nothing to carry on: an edge against silence
  const upperClip = clips[upper.clip];
  const own = upperIsRight ? upperClip.fadeIn : upperClip.fadeOut;
  const audio = upperIsRight ? lowerClip.start + lowerClip.length - edge : edge - lowerClip.start;
  const upperLength = upper.from.end - upper.from.start;
  const x = Math.min(Math.max(own, autoFrames), Math.floor(upperLength / 2), audio);
  if (x < 1) return;
  left.span.fadeOut = x;
  left.crossOut = true;
  right.span.fadeIn = x;
  right.crossIn = true;
  if (upperIsRight) left.span.end = edge + x;
  else right.span.start = edge - x;
}
