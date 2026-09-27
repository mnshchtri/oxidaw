//! Which parts of a track's clips play (ADR-0013 §2, ADR-0016 §3), ported
//! expression for expression from `web/src/lib/audio/visible-spans.ts`.
//! Clips are stacked in slice order, the last on top, and each hides what's
//! under it. A muted clip plays nothing and hides nothing. Frames
//! throughout, as `i64` so the crossfade arithmetic can't overflow.
//!
//! `tests/fixtures/span-vectors.json` is checked here and by Vitest, so
//! the two ports can't drift apart.

use std::collections::HashMap;

/// A stretch of frames; `end` is exclusive.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Span {
    /// First frame.
    pub start: i64,
    /// One past the last frame.
    pub end: i64,
}

/// A clip in the stack.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FadedClip {
    /// Timeline frame the clip starts at.
    pub start: i64,
    /// Length in frames.
    pub length: i64,
    /// Plays nothing and hides nothing.
    pub muted: bool,
    /// The clip's own fade-in, in frames.
    pub fade_in: i64,
    /// The clip's own fade-out, in frames.
    pub fade_out: i64,
    /// Covers what's under it but has no audio: the punch hole (ADR-0015 §3).
    pub silent: bool,
}

/// A part of a clip that plays, with its fades measured from its own edges.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PlaybackSpan {
    /// First frame.
    pub start: i64,
    /// One past the last frame.
    pub end: i64,
    /// Fade-in from `start`, in frames.
    pub fade_in: i64,
    /// Fade-out to `end`, in frames.
    pub fade_out: i64,
}

/// The visible spans of each clip, in the clips' order; a fully covered
/// clip gets none.
#[must_use]
pub fn visible_spans(clips: &[FadedClip]) -> Vec<Vec<Span>> {
    let mut result = vec![Vec::new(); clips.len()];
    // Sorted, non-overlapping, non-touching spans covered by clips above.
    let mut covered: Vec<Span> = Vec::new();
    for (i, clip) in clips.iter().enumerate().rev() {
        let (start, length) = (clip.start, clip.length);
        let end = start + length;
        if clip.muted || length <= 0 {
            continue;
        }
        let mut from = start;
        for c in &covered {
            if c.end <= from {
                continue;
            }
            if c.start >= end {
                break;
            }
            if c.start > from {
                result[i].push(Span {
                    start: from,
                    end: c.start,
                });
            }
            from = from.max(c.end);
            if from >= end {
                break;
            }
        }
        if from < end {
            result[i].push(Span { start: from, end });
        }
        covered = cover(&covered, Span { start, end });
    }
    result
}

/// `spans` with `add` merged in, still sorted and non-overlapping.
fn cover(spans: &[Span], add: Span) -> Vec<Span> {
    let mut out = Vec::with_capacity(spans.len() + 1);
    let mut merged = add;
    for &s in spans {
        if s.end < merged.start {
            out.push(s);
        } else if s.start > merged.end {
            out.push(merged);
            merged = s;
        } else {
            merged = Span {
                start: s.start.min(merged.start),
                end: s.end.max(merged.end),
            };
        }
    }
    out.push(merged);
    out
}

/// One visible span while crossfades are worked out.
struct Part {
    clip: usize,
    /// Index of the span in `result[clip]`.
    index: usize,
    /// The span before any crossfade extended it.
    from: Span,
    cross_in: bool,
    cross_out: bool,
}

/// What the engine plays of each clip: its visible spans, with automatic
/// crossfades where two of them meet. See `playbackSpans` in
/// `visible-spans.ts` for the rules; this is the same code.
#[must_use]
pub fn playback_spans(clips: &[FadedClip], auto_frames: i64) -> Vec<Vec<PlaybackSpan>> {
    let mut parts = Vec::new();
    let mut result: Vec<Vec<PlaybackSpan>> = visible_spans(clips)
        .into_iter()
        .enumerate()
        .map(|(clip, spans)| {
            let c = clips[clip];
            spans
                .into_iter()
                .enumerate()
                .map(|(index, from)| {
                    parts.push(Part {
                        clip,
                        index,
                        from,
                        cross_in: false,
                        cross_out: false,
                    });
                    PlaybackSpan {
                        start: from.start,
                        end: from.end,
                        fade_in: if from.start == c.start { c.fade_in } else { 0 },
                        fade_out: if from.end == c.start + c.length {
                            c.fade_out
                        } else {
                            0
                        },
                    }
                })
                .collect()
        })
        .collect();

    // Spans on a track never overlap, so at most one starts where another
    // ends. Meetings are measured on the spans as `visible_spans` gave them.
    let starting_at: HashMap<i64, usize> = parts
        .iter()
        .enumerate()
        .map(|(i, part)| (part.from.start, i))
        .collect();
    for left in 0..parts.len() {
        if let Some(&right) = starting_at.get(&parts[left].from.end) {
            crossfade(clips, auto_frames, &mut parts, &mut result, left, right);
        }
    }

    // A crossfade keeps its length; a clip's own fade at the other edge
    // gives way if both don't fit.
    for part in &parts {
        let span = &mut result[part.clip][part.index];
        let length = span.end - span.start;
        if part.cross_out && !part.cross_in {
            span.fade_in = span.fade_in.min(length - span.fade_out);
        } else {
            span.fade_in = span.fade_in.min(length);
            span.fade_out = span.fade_out.min(length - span.fade_in);
        }
    }
    result
}

/// Fades part `left` into part `right` where they meet, carrying the older
/// clip on under the newer.
fn crossfade(
    clips: &[FadedClip],
    auto_frames: i64,
    parts: &mut [Part],
    result: &mut [Vec<PlaybackSpan>],
    left: usize,
    right: usize,
) {
    let edge = parts[left].from.end;
    // The later clip in the slice is on top.
    let upper_is_right = parts[right].clip > parts[left].clip;
    let (upper, lower) = if upper_is_right {
        (right, left)
    } else {
        (left, right)
    };
    let lower_clip = clips[parts[lower].clip];
    if lower_clip.silent {
        return; // nothing to carry on: an edge against silence
    }
    let upper_clip = clips[parts[upper].clip];
    let own = if upper_is_right {
        upper_clip.fade_in
    } else {
        upper_clip.fade_out
    };
    let audio = if upper_is_right {
        lower_clip.start + lower_clip.length - edge
    } else {
        edge - lower_clip.start
    };
    let upper_length = parts[upper].from.end - parts[upper].from.start;
    // `div_euclid` floors like `Math.floor`; lengths are positive anyway.
    let x = own
        .max(auto_frames)
        .min(upper_length.div_euclid(2))
        .min(audio);
    if x < 1 {
        return;
    }
    let (l, r) = (&parts[left], &parts[right]);
    let (l_clip, l_index, r_clip, r_index) = (l.clip, l.index, r.clip, r.index);
    result[l_clip][l_index].fade_out = x;
    result[r_clip][r_index].fade_in = x;
    parts[left].cross_out = true;
    parts[right].cross_in = true;
    if upper_is_right {
        result[l_clip][l_index].end = edge + x;
    } else {
        result[r_clip][r_index].start = edge - x;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Vectors {
        cases: Vec<Case>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Case {
        name: String,
        auto_frames: i64,
        clips: Vec<ClipIn>,
        expected: Vec<Vec<SpanOut>>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct ClipIn {
        start: i64,
        length: i64,
        muted: bool,
        fade_in: i64,
        fade_out: i64,
        silent: bool,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct SpanOut {
        start: i64,
        end: i64,
        fade_in: i64,
        fade_out: i64,
    }

    #[test]
    fn matches_the_shared_vectors() {
        let vectors: Vectors =
            serde_json::from_str(include_str!("../tests/fixtures/span-vectors.json")).unwrap();
        assert!(vectors.cases.len() > 30);
        for case in vectors.cases {
            let clips: Vec<FadedClip> = case
                .clips
                .iter()
                .map(|c| FadedClip {
                    start: c.start,
                    length: c.length,
                    muted: c.muted,
                    fade_in: c.fade_in,
                    fade_out: c.fade_out,
                    silent: c.silent,
                })
                .collect();
            let expected: Vec<Vec<PlaybackSpan>> = case
                .expected
                .iter()
                .map(|spans| {
                    spans
                        .iter()
                        .map(|s| PlaybackSpan {
                            start: s.start,
                            end: s.end,
                            fade_in: s.fade_in,
                            fade_out: s.fade_out,
                        })
                        .collect()
                })
                .collect();
            assert_eq!(
                playback_spans(&clips, case.auto_frames),
                expected,
                "{}",
                case.name
            );
        }
    }
}
