//! Sample-accurate sine oscillator.
//!
//! Deliberately dumb: this type owns only a phase accumulator. It does not
//! smooth its own frequency/gain — parameter smoothing is a separate,
//! reusable concern (see [`crate::smoothing`]) that the caller (typically
//! `oxidaw-engine`) applies *before* calling [`SineOscillator::next_sample`]
//! each sample. That split keeps this type trivially testable in isolation
//! and keeps "smooth every user-facing parameter" (`ARCHITECTURE.md` §1.2)
//! as one implementation instead of one per oscillator/effect that needs it.

use core::f32::consts::TAU;

/// A phase-accumulator sine oscillator.
///
/// Zero heap allocation, no panics, no locks: safe to call
/// [`next_sample`](Self::next_sample) from the real-time audio thread.
#[derive(Debug, Clone, Copy)]
pub struct SineOscillator {
    /// Current phase, normalized to `[0, 1)` (cycles, not radians) so that
    /// wrapping is a single `if`, not a `%` against a `TAU`-scaled value —
    /// cheaper and doesn't lose precision the way repeatedly reducing a
    /// large radian value mod `TAU` would over a long-running oscillator.
    phase: f32,
    sample_rate: f32,
}

impl SineOscillator {
    /// Creates an oscillator for the given sample rate, starting at phase 0.
    ///
    /// # Panics
    /// Never (real-time-safety rule) — but callers should still pass a
    /// finite, positive `sample_rate`; a non-finite/zero value makes
    /// [`next_sample`](Self::next_sample) produce non-finite/silent output
    /// rather than panicking, since even a misbehaving parameter must not
    /// crash the audio thread.
    #[must_use]
    pub fn new(sample_rate: f32) -> Self {
        Self {
            phase: 0.0,
            sample_rate,
        }
    }

    /// Updates the sample rate (e.g. if the audio context's rate changes).
    /// Does not reset phase, to avoid an audible click on a rate change that
    /// doesn't otherwise interrupt playback.
    pub fn set_sample_rate(&mut self, sample_rate: f32) {
        self.sample_rate = sample_rate;
    }

    /// Resets the phase to 0. Useful for tests and for a future
    /// "restart oscillator" command; not called on every parameter change
    /// (that would click).
    pub fn reset_phase(&mut self) {
        self.phase = 0.0;
    }

    /// Advances the oscillator by one sample and returns the next output,
    /// in `[-1.0, 1.0]`, at unity gain (caller applies gain).
    ///
    /// `frequency_hz` is read fresh every sample rather than cached at
    /// construction time — the caller (engine) is expected to pass an
    /// already-smoothed instantaneous value here, per-sample, which is what
    /// gives sample-accurate, click-free frequency modulation without this
    /// type needing to know anything about smoothing, commands, or the
    /// shared-memory ring.
    #[must_use]
    pub fn next_sample(&mut self, frequency_hz: f32) -> f32 {
        if self.sample_rate <= 0.0 || !self.sample_rate.is_finite() {
            return 0.0;
        }
        // Defensive clamp, not a substitute for the engine's own clamp on
        // CMD_SET_FREQUENCY (ARCHITECTURE.md §10.5: engine clamps to
        // [20, 20000] before this ever gets called) — this one only
        // protects against a non-finite or negative value turning into a
        // NaN-poisoned or runaway phase increment.
        let nyquist = self.sample_rate * 0.5;
        let freq = if frequency_hz.is_finite() {
            frequency_hz.clamp(0.0, nyquist)
        } else {
            0.0
        };

        let phase_increment = freq / self.sample_rate;
        let sample = libm::sinf(self.phase * TAU);

        self.phase += phase_increment;
        // Wrap with a single conditional subtract rather than `%= 1.0`:
        // phase_increment is always < 1.0 for any audible frequency below
        // Nyquist, so phase can only ever overshoot 1.0 by less than 1.0 in
        // one step, making a subtract exact and branch-predictable instead
        // of a division.
        if self.phase >= 1.0 {
            self.phase -= 1.0;
        }

        sample
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE_RATE: f32 = 48_000.0;

    #[test]
    fn produces_silence_at_zero_frequency() {
        let mut osc = SineOscillator::new(SAMPLE_RATE);
        for _ in 0..1000 {
            assert_eq!(osc.next_sample(0.0), 0.0);
        }
    }

    #[test]
    fn starts_at_zero_crossing() {
        let mut osc = SineOscillator::new(SAMPLE_RATE);
        // sin(phase=0 * TAU) == 0.0 exactly.
        assert_eq!(osc.next_sample(440.0), 0.0);
    }

    #[test]
    fn stays_in_unity_range() {
        let mut osc = SineOscillator::new(SAMPLE_RATE);
        for _ in 0..SAMPLE_RATE as u32 {
            let s = osc.next_sample(440.0);
            assert!((-1.0..=1.0).contains(&s), "sample {s} out of range");
        }
    }

    #[test]
    fn completes_a_period_at_the_expected_sample_count() {
        // A 100 Hz tone at 48kHz completes one cycle every 480 samples.
        // Track zero-upward-crossings to check the period empirically
        // rather than asserting on raw phase (which is a private impl
        // detail) — a more black-box, less brittle test.
        let mut osc = SineOscillator::new(SAMPLE_RATE);
        let freq = 100.0;
        let expected_period = (SAMPLE_RATE / freq).round() as usize;

        let mut prev = osc.next_sample(freq);
        let mut first_crossing = None;
        let mut second_crossing = None;
        for i in 1..(expected_period * 3) {
            let s = osc.next_sample(freq);
            if prev < 0.0 && s >= 0.0 {
                if first_crossing.is_none() {
                    first_crossing = Some(i);
                } else if second_crossing.is_none() {
                    second_crossing = Some(i);
                    break;
                }
            }
            prev = s;
        }

        let (first, second) = (first_crossing.unwrap(), second_crossing.unwrap());
        let measured_period = second - first;
        assert!(
            (measured_period as isize - expected_period as isize).abs() <= 1,
            "measured period {measured_period}, expected {expected_period}"
        );
    }

    #[test]
    fn frequency_change_takes_effect_next_sample_no_smoothing_here() {
        // This type does NOT smooth — that's the engine's job. Verify a
        // frequency argument change is reflected immediately in the phase
        // increment (i.e. this oscillator really is "dumb" per its module
        // doc), so we don't accidentally duplicate smoothing logic here.
        let mut osc = SineOscillator::new(SAMPLE_RATE);
        let _ = osc.next_sample(0.0);
        let phase_before = osc.phase;
        let _ = osc.next_sample(1000.0);
        let increment = osc.phase - phase_before;
        assert!((increment - 1000.0 / SAMPLE_RATE).abs() < 1e-6);
    }

    #[test]
    fn handles_non_finite_sample_rate_without_panicking() {
        let mut osc = SineOscillator::new(f32::NAN);
        assert_eq!(osc.next_sample(440.0), 0.0);
        let mut osc = SineOscillator::new(0.0);
        assert_eq!(osc.next_sample(440.0), 0.0);
    }

    #[test]
    fn handles_non_finite_frequency_without_panicking() {
        let mut osc = SineOscillator::new(SAMPLE_RATE);
        assert_eq!(osc.next_sample(f32::NAN), 0.0);
        assert_eq!(osc.next_sample(f32::INFINITY), 0.0);
    }
}
