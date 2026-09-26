//! The fade curve for clip fades and crossfades (ADR-0016).
//!
//! Equal power: a fade-in `curve(x)` and a fade-out `curve(1 - x)` over the
//! same frames keep `in² + out² = 1`, so a crossfade between two unrelated
//! takes doesn't dip in the middle. The curve is `sin(π/2 · x)`, computed
//! with a fixed polynomial instead of `libm::sinf` so it's cheap per sample
//! and, being plain multiplies and adds, gives the same bits in the wasm
//! engine and in the native renderer (M6's parity test).

/// Taylor coefficients of `sin(π/2 · x)`: `(π/2)^n / n!` with alternating
/// signs, up to `x⁹`. On `[0, 1]` the truncation error is below 4e-6.
const C1: f32 = core::f32::consts::FRAC_PI_2;
const C3: f32 = -0.645_964_1;
const C5: f32 = 0.079_692_63;
const C7: f32 = -0.004_681_754;
const C9: f32 = 0.000_160_441_2;

/// The equal-power fade gain at `x` (0 = silent, 1 = full level).
/// `x` is clamped to `[0, 1]`, so `curve(0) == 0.0` and `curve(1) == 1.0`
/// exactly, and a NaN gives 0.
#[inline]
#[must_use]
pub fn curve(x: f32) -> f32 {
    // NaN isn't greater than 0 either, so it lands here too; `x <= 0.0`
    // alone would let it through.
    if x.is_nan() || x <= 0.0 {
        return 0.0;
    }
    if x >= 1.0 {
        return 1.0;
    }
    let x2 = x * x;
    // Horner's form: one multiply-add per coefficient. Near 1 the rounding
    // can land a hair above 1; clamping keeps the curve monotonic.
    (x * (C1 + x2 * (C3 + x2 * (C5 + x2 * (C7 + x2 * C9))))).min(1.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ends_are_exact() {
        assert_eq!(curve(0.0), 0.0);
        assert_eq!(curve(1.0), 1.0);
        assert_eq!(curve(-0.5), 0.0);
        assert_eq!(curve(2.0), 1.0);
        assert_eq!(curve(f32::NAN), 0.0);
    }

    #[test]
    fn follows_the_sine_and_rises() {
        let mut previous = 0.0;
        for i in 1..=1000 {
            let x = i as f32 / 1000.0;
            let y = curve(x);
            let exact = (core::f64::consts::FRAC_PI_2 * f64::from(x)).sin() as f32;
            assert!((y - exact).abs() < 1e-5, "curve({x}) = {y}, sin = {exact}");
            assert!(y >= previous, "not monotonic at {x}");
            previous = y;
        }
    }

    #[test]
    fn a_crossfade_keeps_constant_power() {
        for i in 0..=1000 {
            let x = i as f32 / 1000.0;
            let power = curve(x).powi(2) + curve(1.0 - x).powi(2);
            assert!((power - 1.0).abs() < 2e-4, "power {power} at {x}");
        }
    }
}
