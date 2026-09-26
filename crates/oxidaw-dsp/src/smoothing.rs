//! Per-sample parameter smoothing ("no zipper noise",
//! `ARCHITECTURE.md` §1.2).
//!
//! `ARCHITECTURE.md` §10.5 is explicit that the command ring carries
//! *targets*, not ramps: the UI sends "gain should now be 0.6", not a
//! sequence of interpolated values, and the engine is responsible for
//! turning a step change into something that doesn't click. A one-pole
//! (exponential) smoother is the standard, cheap way to do that: every
//! sample it moves a fixed fraction of the remaining distance to the
//! target, which is a single multiply-add, needs no history buffer beyond
//! the current value, and asymptotically approaches the target without
//! overshoot — appropriate for both gain and frequency here.

/// A one-pole exponential smoother: each call to [`advance`](Self::advance)
/// moves the current value a fixed fraction of the way toward the last value
/// passed to [`set_target`](Self::set_target).
#[derive(Debug, Clone, Copy)]
pub struct OnePoleSmoother {
    current: f32,
    target: f32,
    /// Per-sample coefficient in `(0, 1]`, derived from the configured time
    /// constant and sample rate. Precomputed in [`set_time_constant`], not
    /// recomputed every sample, since it only changes when the sample rate
    /// or smoothing time does (both rare, unlike the target).
    coefficient: f32,
}

impl OnePoleSmoother {
    /// Creates a smoother starting at `initial_value` (no ramp-in from 0 on
    /// first use), with the given smoothing time constant.
    ///
    /// `time_constant_ms` is the time to close ~63% of the gap to a new
    /// target (the standard RC-circuit definition of a time constant) — not
    /// the time to fully reach it, since an exponential approach never
    /// mathematically reaches its target, only gets arbitrarily close.
    #[must_use]
    pub fn new(sample_rate: f32, time_constant_ms: f32, initial_value: f32) -> Self {
        let mut s = Self {
            current: initial_value,
            target: initial_value,
            coefficient: 1.0,
        };
        s.set_time_constant(sample_rate, time_constant_ms);
        s
    }

    /// Recomputes the per-sample coefficient for a new sample rate and/or
    /// time constant. `coefficient = 1 - exp(-1 / (time_constant_samples))`
    /// is the discrete-time one-pole filter coefficient that gives an
    /// analog RC circuit's exponential-decay shape at the audio sample
    /// rate.
    pub fn set_time_constant(&mut self, sample_rate: f32, time_constant_ms: f32) {
        if sample_rate <= 0.0 || !sample_rate.is_finite() {
            self.coefficient = 1.0; // Degrade to "jump immediately", never NaN/negative.
            return;
        }
        if time_constant_ms <= 0.0 || !time_constant_ms.is_finite() {
            self.coefficient = 1.0; // 0 (or invalid) time constant == no smoothing, i.e. jump.
            return;
        }
        let time_constant_samples = (time_constant_ms / 1000.0) * sample_rate;
        // exp() is a libm call, same reasoning as the oscillator's sin():
        // core has no transcendental functions, this crate is no_std.
        self.coefficient = 1.0 - libm::expf(-1.0 / time_constant_samples);
    }

    /// Sets the value this smoother moves toward. Cheap (no allocation, no
    /// recomputation) — safe to call from the command-drain loop once per
    /// applied command.
    pub fn set_target(&mut self, target: f32) {
        self.target = target;
    }

    /// Immediately jumps to `value`, bypassing smoothing. Used at
    /// initialization so the very first block doesn't ramp up from a
    /// default of 0.
    pub fn snap_to(&mut self, value: f32) {
        self.current = value;
        self.target = value;
    }

    /// Advances by one sample toward the target and returns the new
    /// current value.
    #[must_use]
    pub fn advance(&mut self) -> f32 {
        self.current += (self.target - self.current) * self.coefficient;
        self.current
    }

    /// The current (smoothed) value without advancing — useful for
    /// telemetry/tests that want to observe state without perturbing it.
    #[must_use]
    pub fn current(&self) -> f32 {
        self.current
    }

    /// The value this smoother is moving towards.
    #[must_use]
    pub fn target(&self) -> f32 {
        self.target
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn starts_at_initial_value_with_no_ramp() {
        let mut s = OnePoleSmoother::new(48_000.0, 5.0, 0.5);
        assert_eq!(s.current(), 0.5);
        assert_eq!(s.advance(), 0.5); // already at target == initial_value
    }

    #[test]
    fn approaches_target_monotonically_without_overshoot() {
        let mut s = OnePoleSmoother::new(48_000.0, 5.0, 0.0);
        s.set_target(1.0);
        let mut prev = 0.0;
        // 5ms time constant @ 48kHz = 240 samples/tau; 3000 samples is
        // 12.5 time constants, i.e. converged to well under f32 epsilon of
        // the target — a tighter iteration count would still be
        // mathematically "approaching" but not usefully close to 1.0.
        for _ in 0..3000 {
            let v = s.advance();
            assert!(v >= prev, "smoother went backwards: {prev} -> {v}");
            assert!(v <= 1.0, "smoother overshot: {v}");
            prev = v;
        }
        assert!(prev > 0.999, "didn't converge close enough: {prev}");
    }

    #[test]
    fn snap_to_bypasses_smoothing() {
        let mut s = OnePoleSmoother::new(48_000.0, 5.0, 0.0);
        s.set_target(1.0);
        let _ = s.advance();
        assert!(s.current() < 1.0);
        s.snap_to(1.0);
        assert_eq!(s.current(), 1.0);
        assert_eq!(s.advance(), 1.0); // stays, target was also reset
    }

    #[test]
    fn invalid_time_constant_degrades_to_immediate_jump_not_nan() {
        let mut s = OnePoleSmoother::new(48_000.0, 0.0, 0.0);
        s.set_target(1.0);
        assert_eq!(s.advance(), 1.0);

        let mut s = OnePoleSmoother::new(0.0, 5.0, 0.0);
        s.set_target(1.0);
        assert_eq!(s.advance(), 1.0);
    }
}
