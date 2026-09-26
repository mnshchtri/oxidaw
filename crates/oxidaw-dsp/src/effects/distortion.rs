//! Distortion: drive into a waveshaper at 4× the sample rate, then a tone
//! lowpass and an output level (ADR-0011 option 8B,
//! `docs/dsp/distortion.md`).
//!
//! Shaping creates harmonics far above the input; at the base rate those
//! past Nyquist would fold back as inharmonic aliases. At 4× they have
//! room to exist, and the downsampler's half-band filters remove them.

use super::{param_descriptor as p, Band};
use crate::biquad::FilterKind;
use crate::denormal::flush;
use crate::effect::{
    db_to_gain, Effect, EffectDescriptor, MemorySpec, ParamDescriptor, ProcessContext, Scale, Unit,
    CONTROL_INTERVAL, PARAM_SMOOTHING_MS,
};
use crate::oversample::Oversampler4x;
use crate::smoothing::OnePoleSmoother;

/// Parameter indices, in descriptor order.
pub mod param {
    /// Gain into the shaper, dB.
    pub const DRIVE: usize = 0;
    /// Index into the shapes: soft, hard, tube, fold.
    pub const SHAPE: usize = 1;
    /// Lowpass after the shaper, Hz; the maximum is off.
    pub const TONE: usize = 2;
    /// Gain after the shaper, dB.
    pub const OUTPUT: usize = 3;
    /// Wet share of the output, %.
    pub const MIX: usize = 4;
}

/// The waveshapers, in choice order.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Shape {
    /// `tanh`: rounds the peaks off, odd harmonics falling fast.
    Soft,
    /// Clips at ±1: a buzzier edge, odd harmonics falling slowly.
    Hard,
    /// `tanh` with a bias, so the halves clip differently: adds even
    /// harmonics. The DC it leaves is blocked after downsampling.
    Tube,
    /// A sine fold: past ±1 the wave turns back instead of flattening.
    Fold,
}

impl Shape {
    const ALL: [Self; 4] = [Self::Soft, Self::Hard, Self::Tube, Self::Fold];

    #[inline]
    fn apply(self, x: f32) -> f32 {
        match self {
            Self::Soft => libm::tanhf(x),
            Self::Hard => x.clamp(-1.0, 1.0),
            Self::Tube => libm::tanhf(x + TUBE_BIAS) - TUBE_BIAS_TANH,
            Self::Fold => libm::sinf(core::f32::consts::FRAC_PI_2 * x),
        }
    }
}

const TUBE_BIAS: f32 = 0.3;
/// `tanh(TUBE_BIAS)`, so silence stays silent.
const TUBE_BIAS_TANH: f32 = 0.291_312_6;
/// Corner of the DC blocker after the shaper.
const DC_BLOCK_HZ: f32 = 10.0;

static PARAMS: [ParamDescriptor; 5] = [
    p("drive", "Drive", Unit::Db, 0.0, 48.0, 12.0, Scale::Linear),
    p(
        "shape",
        "Shape",
        Unit::None,
        0.0,
        3.0,
        0.0,
        Scale::Choice(&["Soft", "Hard", "Tube", "Fold"]),
    ),
    p(
        "tone",
        "Tone",
        Unit::Hz,
        500.0,
        20_000.0,
        20_000.0,
        Scale::Log,
    ),
    p(
        "output",
        "Output",
        Unit::Db,
        -24.0,
        12.0,
        0.0,
        Scale::Linear,
    ),
    p(
        "mix",
        "Mix",
        Unit::Percent,
        0.0,
        100.0,
        100.0,
        Scale::Linear,
    ),
];

static DESCRIPTOR: EffectDescriptor = EffectDescriptor {
    type_id: 9,
    id: "distortion",
    name: "Distortion",
    params: &PARAMS,
    memory: MemorySpec {
        lines: 0,
        seconds: 0.0,
    },
};

/// The distortion.
#[derive(Debug, Clone, Copy)]
pub struct Distortion {
    sample_rate: f32,
    shape: Shape,
    drive: OnePoleSmoother,
    output: OnePoleSmoother,
    mix: OnePoleSmoother,
    oversamplers: [Oversampler4x; 2],
    /// One-pole DC blocker: pole, and last input and output per channel.
    dc_pole: f32,
    dc_x: [f32; 2],
    dc_y: [f32; 2],
    tone: Band,
    countdown: usize,
}

impl Effect for Distortion {
    const DESCRIPTOR: &'static EffectDescriptor = &DESCRIPTOR;

    fn new(sample_rate: f32) -> Self {
        let smoother = || OnePoleSmoother::new(sample_rate, PARAM_SMOOTHING_MS, 0.0);
        let mut distortion = Self {
            sample_rate,
            shape: Shape::Soft,
            drive: smoother(),
            output: smoother(),
            mix: smoother(),
            oversamplers: [Oversampler4x::default(); 2],
            dc_pole: libm::expf(-core::f32::consts::TAU * DC_BLOCK_HZ / sample_rate),
            dc_x: [0.0; 2],
            dc_y: [0.0; 2],
            tone: Band::new(
                sample_rate,
                None,
                20_000.0,
                0.0,
                core::f32::consts::FRAC_1_SQRT_2,
            ),
            countdown: 0,
        };
        for (index, descriptor) in PARAMS.iter().enumerate() {
            distortion.set_param(index, descriptor.default);
        }
        distortion.settle();
        distortion
    }

    fn set_param(&mut self, index: usize, value: f32) {
        let Some(descriptor) = PARAMS.get(index) else {
            return;
        };
        let value = descriptor.clamp(value);
        match index {
            param::DRIVE => self.drive.set_target(db_to_gain(value)),
            param::SHAPE => self.shape = Shape::ALL[value as usize],
            param::TONE => {
                self.tone
                    .set_kind((value != descriptor.max).then_some(FilterKind::LowPass));
                self.tone.freq.set(value);
                self.tone.dirty = true;
            }
            param::OUTPUT => self.output.set_target(db_to_gain(value)),
            _ => self.mix.set_target(value / 100.0),
        }
    }

    fn settle(&mut self) {
        for smoother in [&mut self.drive, &mut self.output, &mut self.mix] {
            smoother.snap_to(smoother.target());
        }
        self.tone.settle();
    }

    fn process(&mut self, io: &mut [f32], _memory: &mut [f32], _ctx: &ProcessContext) {
        for frame in io.as_chunks_mut::<2>().0 {
            if self.countdown == 0 {
                self.tone.update(self.sample_rate);
                self.countdown = CONTROL_INTERVAL;
            }
            self.countdown -= 1;
            let drive = self.drive.advance();
            let output = self.output.advance();
            let mix = self.mix.advance();
            for (ch, sample) in frame.iter_mut().enumerate() {
                let dry = *sample;
                let shape = self.shape;
                let up = self.oversamplers[ch]
                    .up(dry * drive)
                    .map(|x| shape.apply(x));
                let shaped = self.oversamplers[ch].down(up);
                // `y = x − x₋₁ + p·y₋₁`: a highpass a decade below hearing.
                let blocked = flush(shaped - self.dc_x[ch] + self.dc_pole * self.dc_y[ch]);
                self.dc_x[ch] = shaped;
                self.dc_y[ch] = blocked;
                let wet = self.tone.process(ch, blocked) * output;
                *sample = dry + mix * (wet - dry);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::effects::test_util::{context, RATE};
    use core::f64::consts::TAU;

    fn distortion(params: &[(usize, f32)]) -> Distortion {
        let mut d = Distortion::new(RATE);
        for &(index, value) in params {
            d.set_param(index, value);
        }
        d.settle();
        d
    }

    /// One second of the left output for a sine at `freq`, after a second
    /// to settle.
    fn run(d: &mut Distortion, freq: f64, amplitude: f64) -> Vec<f32> {
        let frames = RATE as usize * 2;
        let mut io: Vec<f32> = (0..frames)
            .flat_map(|n| {
                let x = (amplitude * (TAU * freq * n as f64 / f64::from(RATE)).sin()) as f32;
                [x, x]
            })
            .collect();
        for block in io.chunks_mut(256) {
            d.process(block, &mut [], &context());
        }
        io[2 * RATE as usize..].iter().step_by(2).copied().collect()
    }

    /// Amplitude of `freq` in `signal` (a single DFT bin; `signal` holds a
    /// whole number of cycles of everything that matters).
    fn amplitude(signal: &[f32], freq: f64) -> f64 {
        let (mut re, mut im) = (0.0, 0.0);
        for (n, &s) in signal.iter().enumerate() {
            let phase = TAU * freq * n as f64 / f64::from(RATE);
            re += f64::from(s) * phase.cos();
            im += f64::from(s) * phase.sin();
        }
        2.0 * (re * re + im * im).sqrt() / signal.len() as f64
    }

    /// Power of everything that isn't DC or a harmonic of `freq` below
    /// Nyquist, relative to the total, in dB.
    fn alias_db(signal: &[f32], freq: f64) -> f64 {
        let mean = signal.iter().map(|&s| f64::from(s)).sum::<f64>() / signal.len() as f64;
        let total: f64 = signal
            .iter()
            .map(|&s| (f64::from(s) - mean).powi(2))
            .sum::<f64>()
            / signal.len() as f64;
        let harmonics: f64 = (1..)
            .map(|k| k as f64 * freq)
            .take_while(|&f| f < f64::from(RATE) / 2.0)
            .map(|f| amplitude(signal, f).powi(2) / 2.0)
            .sum();
        10.0 * ((total - harmonics).max(1e-30) / total).log10()
    }

    /// The shaper's output at the base rate, without oversampling, for
    /// comparison.
    fn naive(shape: Shape, drive_db: f32, freq: f64) -> Vec<f32> {
        (RATE as usize..RATE as usize * 2)
            .map(|n| {
                let x = (TAU * freq * n as f64 / f64::from(RATE)).sin() as f32 * 0.5;
                shape.apply(x * db_to_gain(drive_db))
            })
            .collect()
    }

    #[test]
    fn oversampling_keeps_aliases_far_below_the_harmonics() {
        // 5501 Hz: its harmonics above 24 kHz would fold to frequencies
        // that are not harmonics, where they can be measured.
        let freq = 5501.0;
        for (shape, drive, limit) in [
            (Shape::Soft, 12.0, -90.0),
            (Shape::Tube, 12.0, -90.0),
            // A hard clip's harmonics fall only as 1/n: some are still
            // above 96 kHz at 4× and fold back.
            (Shape::Hard, 12.0, -45.0),
            (Shape::Fold, 12.0, -80.0),
        ] {
            let mut d = distortion(&[(param::DRIVE, drive), (param::SHAPE, shape as u8 as f32)]);
            let oversampled = alias_db(&run(&mut d, freq, 0.5), freq);
            let naive = alias_db(&naive(shape, drive, freq), freq);
            assert!(oversampled < limit, "{shape:?}: {oversampled} dB");
            assert!(
                oversampled < naive - 20.0,
                "{shape:?}: {oversampled} dB against {naive} dB without"
            );
        }
    }

    #[test]
    fn soft_shaping_is_nearly_clean_at_low_level_and_odd_only() {
        let freq = 1000.0;
        let mut d = distortion(&[(param::DRIVE, 0.0)]);
        let out = run(&mut d, freq, 0.01);
        assert!((amplitude(&out, freq) - 0.01).abs() < 1e-4);
        let mut d = distortion(&[(param::DRIVE, 24.0)]);
        let out = run(&mut d, freq, 0.5);
        let fundamental = amplitude(&out, freq);
        let db = |f: f64| 20.0 * (amplitude(&out, f) / fundamental).log10();
        assert!(db(3.0 * freq) > -20.0, "3rd {}", db(3.0 * freq));
        assert!(db(2.0 * freq) < -80.0, "2nd {}", db(2.0 * freq));
    }

    #[test]
    fn tube_adds_even_harmonics_and_no_dc() {
        let freq = 1000.0;
        let mut d = distortion(&[(param::DRIVE, 18.0), (param::SHAPE, 2.0)]);
        let out = run(&mut d, freq, 0.5);
        let fundamental = amplitude(&out, freq);
        let second = 20.0 * (amplitude(&out, 2.0 * freq) / fundamental).log10();
        assert!(second > -40.0, "2nd {second}");
        let mean = out.iter().map(|&s| f64::from(s)).sum::<f64>() / out.len() as f64;
        assert!(mean.abs() < 1e-3, "DC {mean}");
    }

    #[test]
    fn hard_clipping_holds_the_peak_and_the_tone_darkens_it() {
        let mut d = distortion(&[(param::DRIVE, 24.0), (param::SHAPE, 1.0)]);
        let out = run(&mut d, 100.0, 0.5);
        let peak = out.iter().fold(0.0f32, |m, &s| m.max(s.abs()));
        // The half-band filters ring a little on the clipped edges.
        assert!(peak > 0.95 && peak < 1.2, "{peak}");
        let bright = amplitude(&out, 4900.0);
        let mut d = distortion(&[
            (param::DRIVE, 24.0),
            (param::SHAPE, 1.0),
            (param::TONE, 1000.0),
        ]);
        let dark = amplitude(&run(&mut d, 100.0, 0.5), 4900.0);
        assert!(20.0 * (dark / bright).log10() < -20.0);
    }

    #[test]
    fn output_and_mix_scale_the_wet_signal() {
        let freq = 1000.0;
        let mut d = distortion(&[(param::DRIVE, 0.0), (param::OUTPUT, -6.0)]);
        let wet = amplitude(&run(&mut d, freq, 0.01), freq);
        assert!((20.0 * (wet / 0.01).log10() + 6.0).abs() < 0.05);
        let mut d = distortion(&[(param::DRIVE, 36.0), (param::MIX, 0.0)]);
        let dry = run(&mut d, freq, 0.5);
        assert!((amplitude(&dry, freq) - 0.5).abs() < 1e-4);
        assert!(amplitude(&dry, 3.0 * freq) < 1e-5);
    }
}
