//! An 8-line feedback delay network for the reverb (ADR-0011 option 7B,
//! `docs/dsp/reverb.md`).
//!
//! Each line's output is lowpassed (the damping), scaled by its decay gain,
//! mixed through a Householder matrix and fed back with the input. The
//! lines live in caller-provided memory, one after another.

use crate::delay_line::DelayLine;
use crate::denormal::flush;

/// Number of lines.
pub const LINES: usize = 8;

/// The network. `lengths` are in samples; the memory passed to
/// [`process`](Self::process) must hold their sum.
#[derive(Debug, Clone, Copy)]
pub struct Fdn {
    lines: [DelayLine; LINES],
    lengths: [usize; LINES],
    /// Per-line gain for the decay time.
    gains: [f32; LINES],
    /// One-pole lowpass pole and state per line.
    damping: f32,
    lowpass: [f32; LINES],
}

impl Fdn {
    /// A silent network with no decay set (gains 0).
    #[must_use]
    pub fn new(lengths: [usize; LINES]) -> Self {
        Self {
            lines: [DelayLine::default(); LINES],
            lengths,
            gains: [0.0; LINES],
            damping: 0.0,
            lowpass: [0.0; LINES],
        }
    }

    /// Memory needed: the sum of the lengths.
    #[must_use]
    pub fn memory_len(&self) -> usize {
        self.lengths.iter().sum()
    }

    /// Sets the decay: at low frequencies the network loses 60 dB in
    /// `t60_seconds`. Each line gets `10^(−3·length / (t60·rate))`, so every
    /// recirculation path decays at the same rate per second whatever its
    /// length.
    pub fn set_decay(&mut self, sample_rate: f32, t60_seconds: f32) {
        if t60_seconds <= 0.0
            || !t60_seconds.is_finite()
            || sample_rate <= 0.0
            || !sample_rate.is_finite()
        {
            for gain in &mut self.gains {
                *gain = 0.0;
            }
            return;
        }
        let per_sample = -3.0 / (t60_seconds * sample_rate);
        for (gain, &length) in self.gains.iter_mut().zip(&self.lengths) {
            *gain = libm::powf(10.0, per_sample * length as f32);
        }
    }

    /// Sets the damping lowpass's cutoff: above it, each pass loses more,
    /// so the high end dies away first. `f32::INFINITY` turns it off.
    pub fn set_damping(&mut self, sample_rate: f32, cutoff_hz: f32) {
        if sample_rate <= 0.0 || !sample_rate.is_finite() || cutoff_hz <= 0.0 || cutoff_hz.is_nan()
        {
            self.damping = 0.0;
            return;
        }
        self.damping = libm::expf(-core::f32::consts::TAU * cutoff_hz / sample_rate);
    }

    /// One sample: returns the lines' outputs, then feeds back the mix of
    /// them plus `input`.
    #[inline]
    pub fn process(&mut self, memory: &mut [f32], input: &[f32; LINES]) -> [f32; LINES] {
        let mut outputs = [0.0; LINES];
        let mut feedback = [0.0; LINES];
        let mut offset = 0;
        for i in 0..LINES {
            let buf = &memory[offset..offset + self.lengths[i]];
            offset += self.lengths[i];
            outputs[i] = self.lines[i].tap(buf, self.lengths[i]);
            self.lowpass[i] = flush(outputs[i] + self.damping * (self.lowpass[i] - outputs[i]));
            feedback[i] = self.gains[i] * self.lowpass[i];
        }
        // Householder reflection `I − (2/N)·11ᵀ`: orthogonal, so lossless
        // on its own, and every line feeds every other at the cost of one
        // sum.
        let sum: f32 = feedback.iter().sum();
        let reflect = sum * (2.0 / LINES as f32);
        let mut offset = 0;
        for i in 0..LINES {
            let buf = &mut memory[offset..offset + self.lengths[i]];
            offset += self.lengths[i];
            self.lines[i].push(buf, flush(feedback[i] - reflect + input[i]));
        }
        outputs
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_energy_decays_60_db_in_t60() {
        let rate = 48_000.0;
        let lengths = [1499, 1787, 2011, 2203, 2521, 2803, 3163, 3511];
        let mut fdn = Fdn::new(lengths);
        fdn.set_decay(rate, 1.0);
        fdn.set_damping(rate, f32::INFINITY);
        assert_eq!(fdn.damping, 0.0);
        let mut memory = vec![0.0f32; fdn.memory_len()];
        let mut energy = Vec::new();
        let mut input = [1.0; LINES];
        for _ in 0..(rate as usize * 3 / 2) {
            let out = fdn.process(&mut memory, &input);
            input = [0.0; LINES];
            energy.push(out.iter().map(|&y| f64::from(y * y)).sum::<f64>());
        }
        // Schroeder backward integration, then the slope between −5 and
        // −35 dB, extrapolated to 60 dB.
        let mut edc = vec![0.0; energy.len()];
        let mut acc = 0.0;
        for (i, e) in energy.iter().enumerate().rev() {
            acc += e;
            edc[i] = acc;
        }
        let db = |i: usize| 10.0 * (edc[i] / edc[0]).log10();
        let at = |level: f64| (0..edc.len()).find(|&i| db(i) < level).unwrap();
        let t60 = (at(-35.0) - at(-5.0)) as f64 / f64::from(rate) * 2.0;
        assert!((t60 - 1.0).abs() < 0.05, "T60 {t60} s");
    }

    #[test]
    fn invalid_decay_and_damping_times_degrade_gracefully() {
        let lengths = [1499, 1787, 2011, 2203, 2521, 2803, 3163, 3511];
        let mut fdn = Fdn::new(lengths);
        fdn.set_decay(48_000.0, -1.0);
        for &gain in &fdn.gains {
            assert_eq!(gain, 0.0);
        }
        fdn.set_damping(48_000.0, -100.0);
        assert_eq!(fdn.damping, 0.0);
    }
}
