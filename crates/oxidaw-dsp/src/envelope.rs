//! Envelope followers for the dynamics effects (ADR-0011 §3,
//! `docs/dsp/dynamics.md`).
//!
//! A follower is a one-pole lowpass whose time constant depends on the
//! direction: `attack` while the input is above the output, `release`
//! while it's below. Fed `|x|` it's a peak follower; fed `x²` and
//! square-rooted, an RMS one.

use crate::denormal::flush;

/// The per-sample pole for a time constant: after `ms` milliseconds the
/// output has covered 63 % (`1 − 1/e`) of a step. 0 ms gives 0, which
/// makes the follower jump straight to its input.
#[must_use]
pub fn pole(sample_rate: f32, ms: f32) -> f32 {
    let samples = ms * 0.001 * sample_rate;
    if samples <= 0.0 || samples.is_nan() {
        0.0
    } else {
        libm::expf(-1.0 / samples)
    }
}

/// An attack/release one-pole follower.
#[derive(Debug, Clone, Copy)]
pub struct Follower {
    attack: f32,
    release: f32,
    value: f32,
}

impl Follower {
    /// A follower at 0 with the given times, in ms.
    #[must_use]
    pub fn new(sample_rate: f32, attack_ms: f32, release_ms: f32) -> Self {
        Self {
            attack: pole(sample_rate, attack_ms),
            release: pole(sample_rate, release_ms),
            value: 0.0,
        }
    }

    /// Changes the attack time.
    pub fn set_attack(&mut self, sample_rate: f32, ms: f32) {
        self.attack = pole(sample_rate, ms);
    }

    /// Changes the release time.
    pub fn set_release(&mut self, sample_rate: f32, ms: f32) {
        self.release = pole(sample_rate, ms);
    }

    /// The current output.
    #[must_use]
    pub fn value(&self) -> f32 {
        self.value
    }

    /// Advances one sample towards `x` and returns the new output.
    #[inline]
    pub fn next(&mut self, x: f32) -> f32 {
        let pole = if x > self.value {
            self.attack
        } else {
            self.release
        };
        self.value = flush(x + pole * (self.value - x));
        self.value
    }
}

/// Converts a linear amplitude to dB, with silence at −200 dB rather than
/// −∞ so the gain computers stay finite.
#[inline]
#[must_use]
pub fn gain_to_db(x: f32) -> f32 {
    20.0 * libm::log10f(x.max(1e-10))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_step_reaches_63_percent_after_one_time_constant() {
        let mut f = Follower::new(48_000.0, 10.0, 100.0);
        let mut y = 0.0;
        for _ in 0..480 {
            y = f.next(1.0);
        }
        assert!((y - (1.0 - (-1.0f32).exp())).abs() < 1e-3, "attack {y}");
        for _ in 0..4800 {
            y = f.next(0.0);
        }
        assert!((y - 0.632 * (-1.0f32).exp()).abs() < 1e-3, "release {y}");
    }

    #[test]
    fn zero_time_jumps_and_silence_is_finite() {
        let mut f = Follower::new(48_000.0, 0.0, 0.0);
        assert_eq!(f.next(0.5), 0.5);
        assert_eq!(f.next(0.25), 0.25);
        assert_eq!(pole(48_000.0, f32::NAN), 0.0);
        assert_eq!(gain_to_db(0.0), -200.0);
        assert!((gain_to_db(0.5) + 6.0206).abs() < 1e-3);
    }
}
