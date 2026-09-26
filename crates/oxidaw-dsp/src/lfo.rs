//! A sine low-frequency oscillator for modulation effects.

/// A sine LFO. The phase is kept in cycles (`0..1`) as an `f64`, so a slow
/// rate doesn't lose its increment to rounding.
#[derive(Debug, Clone, Copy)]
pub struct Lfo {
    phase: f64,
    increment: f64,
}

impl Lfo {
    /// An LFO at phase 0 running at `rate_hz`.
    #[must_use]
    pub fn new(sample_rate: f32, rate_hz: f32) -> Self {
        let mut lfo = Self {
            phase: 0.0,
            increment: 0.0,
        };
        lfo.set_rate(sample_rate, rate_hz);
        lfo
    }

    /// Changes the rate; the phase carries on, so there's no jump.
    pub fn set_rate(&mut self, sample_rate: f32, rate_hz: f32) {
        self.increment = f64::from(rate_hz) / f64::from(sample_rate);
    }

    /// `sin(2π(phase + offset))`, with `offset` in cycles: 0.25 is a
    /// quarter period ahead.
    #[inline]
    #[must_use]
    pub fn sine(&self, offset: f32) -> f32 {
        libm::sinf(core::f32::consts::TAU * (self.phase as f32 + offset))
    }

    /// Moves one sample on.
    #[inline]
    pub fn advance(&mut self) {
        self.phase += self.increment;
        if self.phase >= 1.0 {
            self.phase -= 1.0;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_period_at_the_rate_and_offsets_shift_it() {
        let mut lfo = Lfo::new(48_000.0, 2.0);
        assert_eq!(lfo.sine(0.0), 0.0);
        assert!((lfo.sine(0.25) - 1.0).abs() < 1e-6);
        // 2 Hz: a quarter period is 6000 samples.
        for _ in 0..6000 {
            lfo.advance();
        }
        assert!((lfo.sine(0.0) - 1.0).abs() < 1e-4);
        assert!((lfo.sine(0.5) + 1.0).abs() < 1e-4);
        for _ in 0..18_000 {
            lfo.advance();
        }
        assert!(lfo.sine(0.0).abs() < 1e-3, "back to the start");
    }
}
