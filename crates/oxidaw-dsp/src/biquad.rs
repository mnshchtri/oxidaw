//! Second-order IIR filter ("biquad"): RBJ Audio EQ Cookbook designs, run
//! in transposed direct form II. The derivation and the reasons for each
//! choice are in `docs/dsp/biquad.md`.
//!
//! Coefficients and state are `f64`. A 20 Hz shelf at 96 kHz puts the
//! poles within ~1e-3 of the unit circle, where `f32` coefficients round
//! the response audibly and `f32` state adds a noise floor; `f64` costs
//! next to nothing in wasm (it's a native type there) and the output is
//! still converted to `f32` once per sample.

use core::f64::consts::PI;

use crate::denormal::flush_f64;

/// The filter shapes the EQs use.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FilterKind {
    /// Bell: `gain_db` at `freq`, bandwidth set by `q`.
    Peak,
    /// Shelf below `freq`: `gain_db` at DC, unity at Nyquist.
    LowShelf,
    /// Shelf above `freq`: unity at DC, `gain_db` at Nyquist.
    HighShelf,
    /// 12 dB/octave high-pass ("low cut"); `gain_db` is ignored.
    HighPass,
    /// 12 dB/octave low-pass ("high cut"); `gain_db` is ignored.
    LowPass,
}

/// Normalised coefficients (`a0 = 1`) of
/// `H(z) = (b0 + b1 z⁻¹ + b2 z⁻²) / (1 + a1 z⁻¹ + a2 z⁻²)`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Coefficients {
    /// Feed-forward coefficients.
    pub b: [f64; 3],
    /// Feedback coefficients `a1`, `a2`.
    pub a: [f64; 2],
}

impl Coefficients {
    /// A filter that passes its input unchanged.
    pub const IDENTITY: Self = Self {
        b: [1.0, 0.0, 0.0],
        a: [0.0, 0.0],
    };

    /// Designs `kind` at `freq` Hz with quality `q` and `gain_db`, for
    /// `sample_rate`. Out-of-range inputs are clamped rather than rejected
    /// (this runs on the audio thread): `freq` to `[1 Hz, 0.49 × rate]`,
    /// `q` to `[0.05, 50]`, `gain_db` to `±48`. A non-finite input gives
    /// [`IDENTITY`](Self::IDENTITY).
    #[must_use]
    pub fn design(kind: FilterKind, sample_rate: f32, freq: f32, q: f32, gain_db: f32) -> Self {
        let rate = f64::from(sample_rate);
        if rate <= 0.0
            || !rate.is_finite()
            || !freq.is_finite()
            || !q.is_finite()
            || !gain_db.is_finite()
        {
            return Self::IDENTITY;
        }
        // `max`/`min` for the runtime upper bound, as in
        // `ParamDescriptor::clamp` (no `clamp` assertion in the wasm).
        let f0 = f64::from(freq).max(1.0).min(0.49 * rate);
        let q = f64::from(q).clamp(0.05, 50.0);
        let gain_db = f64::from(gain_db).clamp(-48.0, 48.0);

        let w0 = 2.0 * PI * f0 / rate;
        let (sin, cos) = (libm::sin(w0), libm::cos(w0));
        let alpha = sin / (2.0 * q);
        // Shelves and bells scale by A = 10^(dB/40), the square root of
        // the linear gain: the cookbook splits the gain between the zeros
        // and the poles.
        let a = libm::pow(10.0, gain_db / 40.0);
        let two_sqrt_a_alpha = 2.0 * libm::sqrt(a) * alpha;

        let (b, a_full) = match kind {
            FilterKind::Peak => (
                [1.0 + alpha * a, -2.0 * cos, 1.0 - alpha * a],
                [1.0 + alpha / a, -2.0 * cos, 1.0 - alpha / a],
            ),
            FilterKind::LowShelf => (
                [
                    a * ((a + 1.0) - (a - 1.0) * cos + two_sqrt_a_alpha),
                    2.0 * a * ((a - 1.0) - (a + 1.0) * cos),
                    a * ((a + 1.0) - (a - 1.0) * cos - two_sqrt_a_alpha),
                ],
                [
                    (a + 1.0) + (a - 1.0) * cos + two_sqrt_a_alpha,
                    -2.0 * ((a - 1.0) + (a + 1.0) * cos),
                    (a + 1.0) + (a - 1.0) * cos - two_sqrt_a_alpha,
                ],
            ),
            FilterKind::HighShelf => (
                [
                    a * ((a + 1.0) + (a - 1.0) * cos + two_sqrt_a_alpha),
                    -2.0 * a * ((a - 1.0) + (a + 1.0) * cos),
                    a * ((a + 1.0) + (a - 1.0) * cos - two_sqrt_a_alpha),
                ],
                [
                    (a + 1.0) - (a - 1.0) * cos + two_sqrt_a_alpha,
                    2.0 * ((a - 1.0) - (a + 1.0) * cos),
                    (a + 1.0) - (a - 1.0) * cos - two_sqrt_a_alpha,
                ],
            ),
            FilterKind::HighPass => (
                [(1.0 + cos) / 2.0, -(1.0 + cos), (1.0 + cos) / 2.0],
                [1.0 + alpha, -2.0 * cos, 1.0 - alpha],
            ),
            FilterKind::LowPass => (
                [(1.0 - cos) / 2.0, 1.0 - cos, (1.0 - cos) / 2.0],
                [1.0 + alpha, -2.0 * cos, 1.0 - alpha],
            ),
        };
        let a0 = a_full[0];
        Self {
            b: [b[0] / a0, b[1] / a0, b[2] / a0],
            a: [a_full[1] / a0, a_full[2] / a0],
        }
    }

    /// Magnitude response in dB at `freq` Hz, evaluated analytically from
    /// the coefficients (`|H(e^{jω})|`). For tests and, later, drawing
    /// the EQ curve.
    #[must_use]
    pub fn magnitude_db(&self, sample_rate: f32, freq: f32) -> f64 {
        let w = 2.0 * PI * f64::from(freq) / f64::from(sample_rate);
        // z⁻¹ = e^{-jω} = cos ω − j sin ω, and z⁻² = cos 2ω − j sin 2ω.
        let (c1, s1) = (libm::cos(w), libm::sin(w));
        let (c2, s2) = (libm::cos(2.0 * w), libm::sin(2.0 * w));
        let num_re = self.b[0] + self.b[1] * c1 + self.b[2] * c2;
        let num_im = -(self.b[1] * s1 + self.b[2] * s2);
        let den_re = 1.0 + self.a[0] * c1 + self.a[1] * c2;
        let den_im = -(self.a[0] * s1 + self.a[1] * s2);
        let num = num_re * num_re + num_im * num_im;
        let den = den_re * den_re + den_im * den_im;
        // 10·log10 of the power ratio is 20·log10 of the magnitude ratio.
        10.0 * libm::log10(num / den)
    }
}

/// A stereo biquad: one set of coefficients, independent state per
/// channel. Changing the coefficients keeps the state, which is what makes
/// a smoothed parameter sweep continuous (TDF-II tolerates that well; see
/// the doc).
#[derive(Debug, Clone, Copy)]
pub struct StereoBiquad {
    coefficients: Coefficients,
    /// `[s1, s2]` per channel.
    state: [[f64; 2]; 2],
}

impl Default for StereoBiquad {
    fn default() -> Self {
        Self {
            coefficients: Coefficients::IDENTITY,
            state: [[0.0; 2]; 2],
        }
    }
}

impl StereoBiquad {
    /// Replaces the coefficients, keeping the state.
    pub fn set_coefficients(&mut self, coefficients: Coefficients) {
        self.coefficients = coefficients;
    }

    /// The current coefficients.
    #[must_use]
    pub fn coefficients(&self) -> Coefficients {
        self.coefficients
    }

    /// Clears the state (silence in, silence out from the next sample).
    pub fn reset(&mut self) {
        self.state = [[0.0; 2]; 2];
    }

    /// Filters one sample of `channel` (0 or 1; anything else is treated
    /// as 1, never a panic).
    ///
    /// Transposed direct form II: two state variables per channel, and
    /// the output depends on the input through `b0` only, so a coefficient
    /// change can't make the state blow up the way direct form I's stored
    /// outputs can.
    #[inline]
    pub fn process(&mut self, channel: usize, x: f32) -> f32 {
        let Coefficients { b, a } = self.coefficients;
        let s = &mut self.state[channel.min(1)];
        let x = f64::from(x);
        let y = b[0] * x + s[0];
        s[0] = flush_f64(b[1] * x - a[0] * y + s[1]);
        s[1] = flush_f64(b[2] * x - a[1] * y);
        y as f32
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const RATE: f32 = 48_000.0;

    fn close(actual: f64, expected: f64, tolerance: f64) -> bool {
        (actual - expected).abs() <= tolerance
    }

    #[test]
    fn peak_has_its_gain_at_the_centre_and_unity_far_away() {
        for gain in [-12.0, -3.0, 6.0, 18.0] {
            let c = Coefficients::design(FilterKind::Peak, RATE, 1000.0, 1.0, gain);
            assert!(close(c.magnitude_db(RATE, 1000.0), f64::from(gain), 1e-9));
            assert!(close(c.magnitude_db(RATE, 20.0), 0.0, 0.05));
            assert!(close(c.magnitude_db(RATE, 20_000.0), 0.0, 0.1));
        }
    }

    #[test]
    fn shelves_reach_their_gain_at_the_far_end_and_half_of_it_at_the_corner() {
        let low = Coefficients::design(FilterKind::LowShelf, RATE, 200.0, 0.707, 12.0);
        assert!(close(low.magnitude_db(RATE, 5.0), 12.0, 0.01));
        assert!(close(low.magnitude_db(RATE, 200.0), 6.0, 1e-9));
        assert!(close(low.magnitude_db(RATE, 20_000.0), 0.0, 0.01));

        let high = Coefficients::design(FilterKind::HighShelf, RATE, 5000.0, 0.707, -9.0);
        assert!(close(high.magnitude_db(RATE, 20.0), 0.0, 0.01));
        assert!(close(high.magnitude_db(RATE, 5000.0), -4.5, 1e-9));
        assert!(close(high.magnitude_db(RATE, 23_900.0), -9.0, 0.05));
    }

    #[test]
    fn butterworth_cuts_are_three_db_down_at_the_corner() {
        let q = core::f32::consts::FRAC_1_SQRT_2;
        let hp = Coefficients::design(FilterKind::HighPass, RATE, 100.0, q, 0.0);
        assert!(close(hp.magnitude_db(RATE, 100.0), -3.0103, 1e-3));
        // Two octaves below: 12 dB/octave, so about -24 dB.
        assert!(close(hp.magnitude_db(RATE, 25.0), -24.1, 0.2));
        assert!(close(hp.magnitude_db(RATE, 10_000.0), 0.0, 0.01));

        let lp = Coefficients::design(FilterKind::LowPass, RATE, 8000.0, q, 0.0);
        assert!(close(lp.magnitude_db(RATE, 8000.0), -3.0103, 1e-3));
        assert!(close(lp.magnitude_db(RATE, 50.0), 0.0, 0.01));
    }

    #[test]
    fn filtering_a_sine_matches_the_analytic_response() {
        let c = Coefficients::design(FilterKind::Peak, RATE, 2000.0, 2.0, 9.0);
        for freq in [500.0f32, 2000.0, 6000.0] {
            let mut filter = StereoBiquad::default();
            filter.set_coefficients(c);
            // RMS over whole cycles after the transient, not the peak
            // sample: at 6 kHz there are only 8 samples per cycle, and
            // they miss the true peak by a phase-dependent amount.
            let (mut sum_in, mut sum_out) = (0.0f64, 0.0f64);
            for n in 0..48_000 {
                let x = (2.0 * core::f64::consts::PI * f64::from(freq) * f64::from(n)
                    / f64::from(RATE))
                .sin() as f32;
                let y = filter.process(0, x);
                if n >= 24_000 {
                    sum_in += f64::from(x * x);
                    sum_out += f64::from(y * y);
                }
            }
            let measured = 10.0 * (sum_out / sum_in).log10();
            assert!(
                close(measured, c.magnitude_db(RATE, freq), 0.05),
                "{freq} Hz: measured {measured} dB, expected {}",
                c.magnitude_db(RATE, freq)
            );
        }
    }

    #[test]
    fn channels_are_independent() {
        let mut filter = StereoBiquad::default();
        filter.set_coefficients(Coefficients::design(
            FilterKind::LowPass,
            RATE,
            100.0,
            0.7,
            0.0,
        ));
        let _ = filter.process(0, 1.0);
        assert_eq!(filter.process(1, 0.0), 0.0);
    }

    #[test]
    fn bad_input_gives_identity_and_decay_flushes_to_zero() {
        assert_eq!(
            Coefficients::design(FilterKind::Peak, RATE, f32::NAN, 1.0, 0.0),
            Coefficients::IDENTITY
        );
        assert_eq!(
            Coefficients::design(FilterKind::Peak, 0.0, 1000.0, 1.0, 0.0),
            Coefficients::IDENTITY
        );

        let mut filter = StereoBiquad::default();
        filter.set_coefficients(Coefficients::design(
            FilterKind::LowPass,
            RATE,
            20.0,
            5.0,
            0.0,
        ));
        let _ = filter.process(0, 1.0);
        for _ in 0..2_000_000 {
            let _ = filter.process(0, 0.0);
        }
        assert_eq!(filter.state[0], [0.0, 0.0], "tail should have been flushed");
    }
}
