//! 4× oversampling for the distortion (ADR-0011 option 8B): two cascaded
//! 2× stages, each a polyphase IIR half-band filter made of two chains of
//! first-order allpasses (`docs/dsp/distortion.md`).
//!
//! A half-band lowpass `H(z) = ½·(A₀(z²) + z⁻¹·A₁(z²))`, where `A₀` and
//! `A₁` are allpass chains, splits into two branches that each run at the
//! *low* rate: upsampling runs both on the input and interleaves their
//! outputs; downsampling runs each on every other input sample and
//! averages them. The coefficients come from Laurent de Soras' elliptic
//! design (HIIR); `docs/dsp/distortion.md` shows how they were computed.

/// The first stage (1× ↔ 2×) is the steep one: flat to 0.225 of the 2×
/// rate (21.6 kHz at 48 kHz), 87 dB down from 0.275.
const STEEP: [f32; 8] = [
    0.051_769_65,
    0.187_460_27,
    0.362_656_12,
    0.535_496_8,
    0.682_535_6,
    0.798_410_6,
    0.888_716_2,
    0.964_007_1,
];

/// The second stage (2× ↔ 4×) only has to keep the images of the first
/// stage's band out: flat to 0.13 of the 4× rate, 76 dB down from 0.37.
const GENTLE: [f32; 4] = [0.070_765_95, 0.257_853_1, 0.513_167_6, 0.817_317_37];

/// The state of a pair of allpass chains: coefficients at even indices go
/// in branch 0, odd ones in branch 1. `x` and `y` are each section's last
/// input and output. The coefficients themselves are passed in rather
/// than stored, which keeps every distortion instance (and so the engine's
/// effect slots) about 200 bytes smaller.
#[derive(Debug, Clone, Copy)]
struct Branches<const N: usize> {
    x: [f32; N],
    y: [f32; N],
}

impl<const N: usize> Default for Branches<N> {
    fn default() -> Self {
        Self {
            x: [0.0; N],
            y: [0.0; N],
        }
    }
}

impl<const N: usize> Branches<N> {
    /// Runs `a` through branch 0 and `b` through branch 1.
    #[inline]
    pub fn process(&mut self, coefs: &[f32; N], mut a: f32, mut b: f32) -> (f32, f32) {
        // Since N is always even (4 or 8) and both branches are completely
        // independent, we process them as interleaved pairs. This eliminates
        // the modulo branching (`i % 2`), simplifies CPU branch prediction,
        // and enhances Instruction-Level Parallelism (ILP).
        let mut i = 0;
        while i < N {
            // Branch 0 (Even)
            let c_even = coefs[i];
            let x_even = &mut self.x[i];
            let y_even = &mut self.y[i];
            let out_even = (a - *y_even) * c_even + *x_even;
            *x_even = a;
            *y_even = out_even;
            a = out_even;

            // Branch 1 (Odd)
            let c_odd = coefs[i + 1];
            let x_odd = &mut self.x[i + 1];
            let y_odd = &mut self.y[i + 1];
            let out_odd = (b - *y_odd) * c_odd + *x_odd;
            *x_odd = b;
            *y_odd = out_odd;
            b = out_odd;

            i += 2;
        }
        (a, b)
    }
    }
}

/// One channel's 4× up- and downsampler. The shaper runs between
/// [`up`](Self::up) and [`down`](Self::down).
#[derive(Debug, Clone, Copy, Default)]
pub struct Oversampler4x {
    up_steep: Branches<8>,
    up_gentle: Branches<4>,
    down_gentle: Branches<4>,
    down_steep: Branches<8>,
}

impl Oversampler4x {
    /// One input sample to four at 4× the rate.
    #[inline]
    pub fn up(&mut self, x: f32) -> [f32; 4] {
        let (a, b) = self.up_steep.process(&STEEP, x, x);
        let (a0, a1) = self.up_gentle.process(&GENTLE, a, a);
        let (b0, b1) = self.up_gentle.process(&GENTLE, b, b);
        [a0, a1, b0, b1]
    }

    /// Four samples at 4× the rate back to one.
    #[inline]
    pub fn down(&mut self, x: [f32; 4]) -> f32 {
        let half = |branches: &mut Branches<4>, first: f32, second: f32| {
            let (a, b) = branches.process(&GENTLE, second, first);
            0.5 * (a + b)
        };
        let first = half(&mut self.down_gentle, x[0], x[1]);
        let second = half(&mut self.down_gentle, x[2], x[3]);
        let (a, b) = self.down_steep.process(&STEEP, second, first);
        crate::denormal::flush(0.5 * (a + b))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::f64::consts::TAU;

    const RATE: f64 = 48_000.0;

    /// Amplitude of `freq` in `signal` at `rate` (a single DFT bin).
    fn amplitude(signal: &[f32], rate: f64, freq: f64) -> f64 {
        let (mut re, mut im) = (0.0, 0.0);
        for (n, &s) in signal.iter().enumerate() {
            let phase = TAU * freq * n as f64 / rate;
            re += f64::from(s) * phase.cos();
            im += f64::from(s) * phase.sin();
        }
        2.0 * (re * re + im * im).sqrt() / signal.len() as f64
    }

    fn sine(freq: f64, frames: usize) -> Vec<f32> {
        (0..frames)
            .map(|n| (TAU * freq * n as f64 / RATE).sin() as f32)
            .collect()
    }

    #[test]
    fn upsampling_keeps_the_band_and_rejects_the_images() {
        for freq in [1000.0, 10_000.0, 20_000.0] {
            let mut os = Oversampler4x::default();
            let up: Vec<f32> = sine(freq, 48_000)
                .into_iter()
                .flat_map(|x| os.up(x))
                .collect();
            // Skip the start-up transient; a whole number of cycles is left.
            let up = &up[4 * 4800..];
            let wanted = amplitude(up, 4.0 * RATE, freq);
            assert!((wanted - 1.0).abs() < 0.01, "{freq} Hz: {wanted}");
            for image in [RATE - freq, RATE + freq, 2.0 * RATE - freq] {
                let db = 20.0 * amplitude(up, 4.0 * RATE, image).log10();
                assert!(db < -70.0, "{freq} Hz: image at {image} Hz is {db} dB");
            }
        }
    }

    #[test]
    fn down_after_up_is_a_short_delay() {
        let mut os = Oversampler4x::default();
        let input = sine(1000.0, 4800);
        let output: Vec<f32> = input
            .iter()
            .map(|&x| {
                let up = os.up(x);
                os.down(up)
            })
            .collect();
        assert!((amplitude(&output[2400..], RATE, 1000.0) - 1.0).abs() < 1e-3);
        // At 1 kHz the round trip is a fraction of a sample late plus a few
        // whole ones: find the best alignment.
        let error = |delay: usize| -> f32 {
            (2400..4800)
                .map(|n| (output[n] - input[n - delay]).abs())
                .fold(0.0, f32::max)
        };
        let best = (0..8).map(error).fold(f32::INFINITY, f32::min);
        assert!(best < 0.2, "{best}");
    }

    #[test]
    fn downsampling_rejects_what_would_alias() {
        // Tones above 26.4 kHz at the 4× rate would otherwise fold into the
        // audible band.
        for freq in [30_000.0, 50_000.0, 60_000.0, 80_000.0, 90_000.0] {
            let mut os = Oversampler4x::default();
            let up: Vec<f32> = (0..4 * 48_000)
                .map(|n| (TAU * freq * n as f64 / (4.0 * RATE)).sin() as f32)
                .collect();
            let down: Vec<f32> = up
                .as_chunks::<4>()
                .0
                .iter()
                .map(|&chunk| os.down(chunk))
                .collect();
            let alias = (freq % RATE).min(RATE - freq % RATE);
            let db = 20.0 * amplitude(&down[4800..], RATE, alias).log10();
            assert!(db < -70.0, "{freq} Hz aliases to {alias} Hz at {db} dB");
        }
    }
}
