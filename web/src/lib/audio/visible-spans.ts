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
