//! Deterministic denormal flushing (ADR-0011 §1).
//!
//! A recursive filter fed silence decays towards zero forever, and once its
//! state drops below the smallest normal float (~1e-38 for `f32`) every
//! multiply on it can cost ~100× more on x86. CPUs fix that with FTZ/DAZ
//! mode bits, but wasm has no such mode, and turning it on only in the
//! native renderer would make M6's parity test fail on exactly these tails.
//! So feedback state is flushed in code instead, the same way on both
//! targets: anything below `1e-20` (~-400 dB, far below audibility) becomes
//! exactly zero.

/// Magnitude below which feedback state is treated as silence.
pub const DENORMAL_THRESHOLD: f32 = 1e-20;

/// `x`, or `0.0` when `|x| < 1e-20` or non-finite. Call it on every value written back
/// into feedback state (filter memories, delay feedback, reverb lines).
#[inline]
#[must_use]
pub fn flush(x: f32) -> f32 {
    if !x.is_finite() || x.abs() < DENORMAL_THRESHOLD {
        0.0
    } else {
        x
    }
}

/// [`flush`] for `f64` state, with the same threshold or non-finite.
#[inline]
#[must_use]
pub fn flush_f64(x: f64) -> f64 {
    if !x.is_finite() || x.abs() < DENORMAL_THRESHOLD as f64 {
        0.0
    } else {
        x
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zeroes_tiny_values_and_keeps_the_rest() {
        assert_eq!(flush(1e-21), 0.0);
        assert_eq!(flush(-1e-21), 0.0);
        assert_eq!(flush(f32::MIN_POSITIVE / 2.0), 0.0);
        assert_eq!(flush(1e-19), 1e-19);
        assert_eq!(flush(-0.5), -0.5);
        assert_eq!(flush(f32::NAN), 0.0);
        assert_eq!(flush(f32::INFINITY), 0.0);
        assert_eq!(flush_f64(1e-300), 0.0);
        assert_eq!(flush_f64(0.25), 0.25);
        assert_eq!(flush_f64(f64::NAN), 0.0);
        assert_eq!(flush_f64(f64::INFINITY), 0.0);
    }
}
