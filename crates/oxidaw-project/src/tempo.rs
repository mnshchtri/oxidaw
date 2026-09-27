//! Converting between musical and absolute time through a project's tempo
//! and meter maps (docs/adr/0010-tempo-map.md).
//!
//! Positions are `f64` quarter-note beats from the start of the song; tempo
//! is quarter-note BPM and holds as a step until the next point. The
//! TypeScript mirror is `web/src/lib/project/tempo.ts`. Both evaluate the
//! same expressions in the same order, and both are checked against
//! `tests/fixtures/tempo-vectors.json`, so they place clips on the same
//! frame.

use crate::{MeterChange, TempoPoint};

/// Slack for floating-point error when a position is floored to a bar or
/// beat: 3.999_999_999_9 beats should read as beat 4, not the end of beat 3.
const EPSILON_BEATS: f64 = 1e-9;

/// A stretch of constant tempo.
#[derive(Debug, Clone, Copy, PartialEq)]
struct TempoSegment {
    beat: f64,
    seconds: f64,
    seconds_per_beat: f64,
}

/// A stretch of constant time signature.
#[derive(Debug, Clone, Copy, PartialEq)]
struct MeterSegment {
    bar: u32,
    beat: f64,
    /// Quarter notes per bar: `numerator × 4 / denominator`.
    bar_beats: f64,
    /// Quarter notes per grid beat (the denominator's note): `4 / denominator`.
    grid_beats: f64,
    numerator: u8,
}

/// A position as a transport shows it. All fields are 0-based.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BarBeat {
    /// Bar index.
    pub bar: u32,
    /// Grid beat within the bar (counted in the time signature's denominator note).
    pub beat: u32,
    /// How far into that beat, `0.0..1.0`.
    pub fraction: f64,
}

/// A project's tempo and meter maps, pre-computed for lookups.
#[derive(Debug, Clone, PartialEq)]
pub struct TempoMap {
    tempo: Vec<TempoSegment>,
    meter: Vec<MeterSegment>,
}

impl TempoMap {
    /// Builds the lookup tables. Expects maps that passed
    /// [`crate::Project::validate`]: non-empty, starting at 0, strictly
    /// increasing.
    pub fn new(tempo_map: &[TempoPoint], meter_map: &[MeterChange]) -> Self {
        let mut tempo: Vec<TempoSegment> = Vec::with_capacity(tempo_map.len());
        for point in tempo_map {
            // Each segment starts where the previous one's tempo ends.
            let seconds = tempo.last().map_or(0.0, |prev| {
                prev.seconds + (point.beat - prev.beat) * prev.seconds_per_beat
            });
            tempo.push(TempoSegment {
                beat: point.beat,
                seconds,
                seconds_per_beat: 60.0 / point.bpm,
            });
        }
        let mut meter: Vec<MeterSegment> = Vec::with_capacity(meter_map.len());
        for change in meter_map {
            let beat = meter.last().map_or(0.0, |prev| {
                prev.beat + f64::from(change.bar - prev.bar) * prev.bar_beats
            });
            let (numerator, denominator) =
                (f64::from(change.numerator), f64::from(change.denominator));
            meter.push(MeterSegment {
                bar: change.bar,
                beat,
                bar_beats: numerator * 4.0 / denominator,
                grid_beats: 4.0 / denominator,
                numerator: change.numerator,
            });
        }
        Self { tempo, meter }
    }

    /// Seconds from the start of the song to `beat`.
    pub fn beat_to_seconds(&self, beat: f64) -> f64 {
        let seg = self.tempo[last_at_or_before(&self.tempo, |s| s.beat <= beat)];
        seg.seconds + (beat - seg.beat) * seg.seconds_per_beat
    }

    /// The beat at `seconds` from the start of the song.
    pub fn seconds_to_beat(&self, seconds: f64) -> f64 {
        let seg = self.tempo[last_at_or_before(&self.tempo, |s| s.seconds <= seconds)];
        seg.beat + (seconds - seg.seconds) / seg.seconds_per_beat
    }

    /// The frame (at `sample_rate`) that `beat` falls on, rounded to the
    /// nearest frame; negative positions clamp to frame 0.
    pub fn beat_to_frame(&self, beat: f64, sample_rate: u32) -> u64 {
        let frame = (self.beat_to_seconds(beat) * f64::from(sample_rate)).round();
        // `as` from f64 to an integer saturates (and maps NaN to 0), so this
        // can't wrap; the max(0.0) just makes the intent explicit.
        frame.max(0.0) as u64
    }

    /// The tempo map as the engine's tempo table wants it (ADR-0011 §3):
    /// `(start_frame, seconds_per_beat)` per tempo point, starts rounded
    /// the way [`Self::beat_to_frame`] rounds a clip's. Points past the
    /// `u32` frame range can't be published and are left out. Mirrors
    /// `engineSegments` in `tempo.ts` (ADR-0018 §2).
    pub fn engine_segments(&self, sample_rate: u32) -> Vec<(u64, f64)> {
        self.tempo
            .iter()
            .map(|segment| {
                let frame = (segment.seconds * f64::from(sample_rate)).round().max(0.0) as u64;
                (frame, segment.seconds_per_beat)
            })
            .filter(|&(frame, _)| frame <= u64::from(u32::MAX))
            .collect()
    }

    /// The beat at which `bar` (0-based) starts.
    pub fn bar_to_beat(&self, bar: u32) -> f64 {
        let seg = self.meter[last_at_or_before(&self.meter, |s| s.bar <= bar)];
        seg.beat + f64::from(bar - seg.bar) * seg.bar_beats
    }

    /// `beat` as bar, grid beat and fraction. Positions before the start
    /// read as the start.
    pub fn bar_beat(&self, beat: f64) -> BarBeat {
        let beat = beat.max(0.0);
        let seg = self.meter[last_at_or_before(&self.meter, |s| s.beat <= beat + EPSILON_BEATS)];
        let bars = ((beat - seg.beat) / seg.bar_beats + EPSILON_BEATS)
            .floor()
            .max(0.0);
        let into_bar = (beat - (seg.beat + bars * seg.bar_beats)).max(0.0);
        let grid = ((into_bar / seg.grid_beats + EPSILON_BEATS).floor())
            .min(f64::from(seg.numerator) - 1.0)
            .max(0.0);
        let fraction = (into_bar / seg.grid_beats - grid).clamp(0.0, 1.0 - f64::EPSILON);
        BarBeat {
            // Saturating casts: a position past u32::MAX bars isn't reachable.
            bar: seg.bar.saturating_add(bars as u32),
            beat: grid as u32,
            fraction,
        }
    }
}

/// Index of the last element for which `at_or_before` holds, or 0 if none
/// does. `at_or_before` must be true for a prefix of `items` (they're sorted).
fn last_at_or_before<T>(items: &[T], at_or_before: impl Fn(&T) -> bool) -> usize {
    // `partition_point` is a binary search for the first element where the
    // predicate turns false, i.e. the length of the true prefix.
    items.partition_point(at_or_before).saturating_sub(1)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    const VECTORS: &str = include_str!("../tests/fixtures/tempo-vectors.json");

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Case {
        name: String,
        sample_rate: u32,
        tempo_map: Vec<TempoPoint>,
        meter_map: Vec<MeterChange>,
        /// `[beat, frame]`
        beat_to_frame: Vec<(f64, u64)>,
        /// `[seconds, beat]`
        seconds_to_beat: Vec<(f64, f64)>,
        /// `[bar, beat]`
        bar_to_beat: Vec<(u32, f64)>,
        /// `[beat, bar, gridBeat]`
        bar_beat: Vec<(f64, u32, u32)>,
        /// `[startFrame, secondsPerBeat]`
        engine_segments: Vec<(u64, f64)>,
    }

    #[derive(Deserialize)]
    struct Vectors {
        cases: Vec<Case>,
    }

    #[test]
    fn shared_vectors() {
        let vectors: Vectors = serde_json::from_str(VECTORS).expect("vectors parse");
        assert!(!vectors.cases.is_empty());
        for case in &vectors.cases {
            let map = TempoMap::new(&case.tempo_map, &case.meter_map);
            let name = &case.name;
            for &(beat, frame) in &case.beat_to_frame {
                assert_eq!(
                    map.beat_to_frame(beat, case.sample_rate),
                    frame,
                    "{name}: beat {beat}"
                );
            }
            for &(seconds, beat) in &case.seconds_to_beat {
                let got = map.seconds_to_beat(seconds);
                assert!(
                    (got - beat).abs() < 1e-9,
                    "{name}: {seconds}s → {got}, want {beat}"
                );
            }
            for &(bar, beat) in &case.bar_to_beat {
                assert_eq!(map.bar_to_beat(bar), beat, "{name}: bar {bar}");
            }
            for &(beat, bar, grid) in &case.bar_beat {
                let got = map.bar_beat(beat);
                assert_eq!((got.bar, got.beat), (bar, grid), "{name}: beat {beat}");
            }
            assert_eq!(
                map.engine_segments(case.sample_rate),
                case.engine_segments,
                "{name}: engine segments"
            );
        }
    }

    #[test]
    fn frame_to_beat_to_frame_is_exact_at_a_constant_tempo() {
        // The v2 → v3 migration relies on this: a clip's frame survives the
        // trip through beats.
        for bpm in [20.0, 97.3, 120.0, 133.333, 999.0] {
            let map = TempoMap::new(
                &[TempoPoint { beat: 0.0, bpm }],
                &[MeterChange {
                    bar: 0,
                    numerator: 4,
                    denominator: 4,
                }],
            );
            for rate in [44_100_u32, 48_000, 96_000] {
                for frame in [0_u64, 1, 12_345, 96_000, 1_234_567_891, u64::from(u32::MAX)] {
                    let beat = crate::frames_to_beat_at(frame, bpm, rate);
                    assert_eq!(
                        map.beat_to_frame(beat, rate),
                        frame,
                        "{bpm} BPM, {rate} Hz, frame {frame}"
                    );
                }
            }
        }
    }
}
