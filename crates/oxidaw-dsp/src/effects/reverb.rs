//! Reverb: a predelay, a four-stage allpass diffuser per channel, then an
//! 8-line feedback delay network with a set decay time and damping
//! (ADR-0011 option 7B, `docs/dsp/reverb.md`).

use super::param_descriptor as p;
use crate::delay_line::DelayLine;
use crate::denormal::flush;
use crate::effect::{
    ControlParam, Effect, EffectDescriptor, MemorySpec, ParamDescriptor, ProcessContext, Scale,
    Unit, CONTROL_INTERVAL, PARAM_SMOOTHING_MS,
};
use crate::fdn::{Fdn, LINES};
use crate::smoothing::OnePoleSmoother;

/// Longest predelay, in seconds.
const MAX_PREDELAY: f32 = 0.2;
/// FDN line lengths, ms: spread over a bit more than an octave so the
/// modes interleave, none a multiple of another.
const FDN_MS: [f32; LINES] = [31.3, 37.9, 43.1, 49.7, 56.3, 63.1, 71.9, 83.3];
/// Diffuser allpass lengths, ms, per channel: slightly different on the
/// right so the channels decorrelate.
const DIFFUSER_MS: [[f32; 4]; 2] = [[4.77, 3.59, 12.73, 9.31], [4.93, 3.71, 12.41, 9.61]];
/// Diffuser allpass gain.
const DIFFUSION: f32 = 0.6;
/// Output taps' signs: two orthogonal patterns, so the channels share the
/// tail's energy without being the same signal.
const TAPS: [[f32; LINES]; 2] = [
    [1.0, -1.0, 1.0, -1.0, 1.0, -1.0, 1.0, -1.0],
    [1.0, 1.0, -1.0, -1.0, 1.0, 1.0, -1.0, -1.0],
];
/// Output level: brings the wet signal to roughly the input's loudness at
/// the default decay (`docs/dsp/reverb.md`).
const OUTPUT_GAIN: f32 = 0.35;

/// Parameter indices, in descriptor order.
pub mod param {
    /// Gap before the reverb starts, ms.
    pub const PREDELAY: usize = 0;
    /// Time for the tail to fall 60 dB (RT60), ms.
    pub const DECAY: usize = 1;
    /// Above this the tail dies away faster, Hz.
    pub const DAMPING: usize = 2;
    /// Stereo width of the tail, %.
    pub const WIDTH: usize = 3;
    /// Wet share of the output, %.
    pub const MIX: usize = 4;
}

static PARAMS: [ParamDescriptor; 5] = [
    p(
        "predelay",
        "Predelay",
        Unit::Ms,
        0.0,
        200.0,
        10.0,
        Scale::Linear,
    ),
    p(
        "decay",
        "Decay",
        Unit::Ms,
        200.0,
        20_000.0,
        2000.0,
        Scale::Log,
    ),
    p(
        "damping",
        "Damping",
        Unit::Hz,
        1000.0,
        20_000.0,
        6000.0,
        Scale::Log,
    ),
    p(
        "width",
        "Width",
        Unit::Percent,
        0.0,
        100.0,
        100.0,
        Scale::Linear,
    ),
    p("mix", "Mix", Unit::Percent, 0.0, 100.0, 25.0, Scale::Linear),
];

static DESCRIPTOR: EffectDescriptor = EffectDescriptor {
    type_id: 8,
    id: "reverb",
    name: "Reverb",
    params: &PARAMS,
    // One line holding everything: 2 × 200 ms of predelay, 2 × ~31 ms of
    // diffusers and ~437 ms of FDN lines, 900 ms in all, rounded up.
    memory: MemorySpec {
        lines: 1,
        seconds: 1.0,
    },
};

/// A Schroeder allpass: flat magnitude, smeared phase. `buf` is its line.
#[derive(Debug, Clone, Copy, Default)]
struct Allpass {
    line: DelayLine,
}

impl Allpass {
    #[inline]
    fn process(&mut self, buf: &mut [f32], x: f32) -> f32 {
        let delayed = self.line.tap(buf, buf.len());
        let w = flush(x + DIFFUSION * delayed);
        self.line.push(buf, w);
        delayed - DIFFUSION * w
    }
}

/// The reverb.
#[derive(Debug, Clone, Copy)]
pub struct Reverb {
    sample_rate: f32,
    predelay_len: usize,
    diffuser_lens: [[usize; 4]; 2],
    predelay_lines: [DelayLine; 2],
    diffusers: [[Allpass; 4]; 2],
    fdn: Fdn,
    /// In samples.
    predelay: OnePoleSmoother,
    decay: ControlParam,
    damping: ControlParam,
    /// Damping at its maximum: the lowpass is off.
    damping_off: bool,
    width: OnePoleSmoother,
    mix: OnePoleSmoother,
    countdown: usize,
}

fn samples(sample_rate: f32, ms: f32) -> usize {
    libm::ceilf(ms * 0.001 * sample_rate).max(1.0) as usize
}

impl Reverb {
    /// One control step: the network's gains and damping from the
    /// smoothed parameters. Damping at its maximum is off.
    fn design(&mut self) {
        let decay = self.decay.advance();
        let damping = self.damping.advance();
        self.fdn.set_decay(self.sample_rate, decay / 1000.0);
        let cutoff = if self.damping_off {
            f32::INFINITY
        } else {
            damping
        };
        self.fdn.set_damping(self.sample_rate, cutoff);
    }

    /// Arena `f32`s the layout uses at this rate; at most the descriptor's.
    fn layout_len(&self) -> usize {
        2 * self.predelay_len
            + self.diffuser_lens.iter().flatten().sum::<usize>()
            + self.fdn.memory_len()
    }
}

impl Effect for Reverb {
    const DESCRIPTOR: &'static EffectDescriptor = &DESCRIPTOR;

    fn new(sample_rate: f32) -> Self {
        let percent = |index: usize| {
            OnePoleSmoother::new(
                sample_rate,
                PARAM_SMOOTHING_MS,
                PARAMS[index].default / 100.0,
            )
        };
        let mut reverb = Self {
            sample_rate,
            // Two more than the longest predelay: the interpolated read's
            // neighbours.
            predelay_len: samples(sample_rate, MAX_PREDELAY * 1000.0) + 2,
            diffuser_lens: DIFFUSER_MS.map(|lens| lens.map(|ms| samples(sample_rate, ms))),
            predelay_lines: [DelayLine::default(); 2],
            diffusers: [[Allpass::default(); 4]; 2],
            fdn: Fdn::new(FDN_MS.map(|ms| samples(sample_rate, ms))),
            predelay: OnePoleSmoother::new(sample_rate, PARAM_SMOOTHING_MS, 0.0),
            decay: ControlParam::new(sample_rate, PARAMS[param::DECAY].default, true),
            damping: ControlParam::new(sample_rate, PARAMS[param::DAMPING].default, true),
            damping_off: false,
            width: percent(param::WIDTH),
            mix: percent(param::MIX),
            countdown: 0,
        };
        reverb.set_param(param::PREDELAY, PARAMS[param::PREDELAY].default);
        reverb.settle();
        reverb
    }

    fn set_param(&mut self, index: usize, value: f32) {
        let Some(descriptor) = PARAMS.get(index) else {
            return;
        };
        let value = descriptor.clamp(value);
        match index {
            param::PREDELAY => self.predelay.set_target(value * self.sample_rate / 1000.0),
            param::DECAY => self.decay.set(value),
            param::DAMPING => {
                // Decided here, not from the smoothed value: `exp(ln(max))`
                // can come back a hair under `max`.
                self.damping_off = value >= descriptor.max;
                self.damping.set(value);
            }
            param::WIDTH => self.width.set_target(value / 100.0),
            _ => self.mix.set_target(value / 100.0),
        }
    }

    fn settle(&mut self) {
        self.predelay.snap_to(self.predelay.target());
        self.decay.settle();
        self.damping.settle();
        self.width.snap_to(self.width.target());
        self.mix.snap_to(self.mix.target());
        // Design the network now, not at the first control step.
        self.design();
        self.countdown = CONTROL_INTERVAL;
    }

    fn process(&mut self, io: &mut [f32], memory: &mut [f32], _ctx: &ProcessContext) {
        if memory.len() < self.layout_len() {
            return;
        }
        let (predelay_left, rest) = memory.split_at_mut(self.predelay_len);
        let (predelay_right, rest) = rest.split_at_mut(self.predelay_len);
        let (diffuser_memory, rest) = rest.split_at_mut(self.diffuser_lens.iter().flatten().sum());
        let fdn_memory = rest;
        let predelay_memory = [predelay_left, predelay_right];

        for frame in io.as_chunks_mut::<2>().0 {
            if self.countdown == 0 {
                self.design();
                self.countdown = CONTROL_INTERVAL;
            }
            self.countdown -= 1;
            // Two samples at least: the interpolated read needs a
            // neighbour on each side.
            let predelay = self.predelay.advance() + 2.0;

            let mut input = [0.0; LINES];
            let mut offset = 0;
            for ch in 0..2 {
                self.predelay_lines[ch].push(predelay_memory[ch], frame[ch]);
                let mut x = self.predelay_lines[ch].read(predelay_memory[ch], predelay);
                for (stage, allpass) in self.diffusers[ch].iter_mut().enumerate() {
                    let len = self.diffuser_lens[ch][stage];
                    x = allpass.process(&mut diffuser_memory[offset..offset + len], x);
                    offset += len;
                }
                // Left into the even lines, right into the odd ones.
                for line in (ch..LINES).step_by(2) {
                    input[line] = x;
                }
            }
            let lines = self.fdn.process(fdn_memory, &input);
            let [left, right] = TAPS
                .map(|taps| OUTPUT_GAIN * taps.iter().zip(&lines).map(|(t, y)| t * y).sum::<f32>());
            // Mid/side: width scales the side.
            let mid = 0.5 * (left + right);
            let side = 0.5 * (left - right) * self.width.advance();
            let wet = [mid + side, mid - side];
            let mix = self.mix.advance();
            for (sample, wet) in frame.iter_mut().zip(wet) {
                *sample += mix * (wet - *sample);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::effects::test_util::{context, RATE};

    fn reverb(params: &[(usize, f32)]) -> (Reverb, Vec<f32>) {
        let mut r = Reverb::new(RATE);
        for &(index, value) in [(param::MIX, 100.0), (param::PREDELAY, 0.0)]
            .iter()
            .chain(params)
        {
            r.set_param(index, value);
        }
        r.settle();
        (r, vec![0.0; DESCRIPTOR.memory.len(RATE)])
    }

    /// Stereo impulse response, `seconds` long.
    fn impulse_response(r: &mut Reverb, memory: &mut [f32], seconds: f32) -> Vec<f32> {
        let mut io = vec![0.0f32; 2 * (seconds * RATE) as usize];
        io[0] = 1.0;
        io[1] = 1.0;
        for block in io.chunks_mut(128) {
            r.process(block, memory, &context());
        }
        io
    }

    /// RT60 from the Schroeder integral, fitted between −5 and −35 dB.
    fn rt60(io: &[f32]) -> f64 {
        let energy: Vec<f64> = io
            .as_chunks::<2>()
            .0
            .iter()
            .map(|[l, r]| f64::from(l * l + r * r))
            .collect();
        let mut edc = vec![0.0; energy.len()];
        let mut acc = 0.0;
        for (i, e) in energy.iter().enumerate().rev() {
            acc += e;
            edc[i] = acc;
        }
        let at = |level: f64| {
            (0..edc.len())
                .find(|&i| 10.0 * (edc[i] / edc[0]).log10() < level)
                .unwrap()
        };
        (at(-35.0) - at(-5.0)) as f64 / f64::from(RATE) * 2.0
    }

    #[test]
    fn the_layout_fits_the_memory_at_every_rate() {
        for rate in [22_050.0, 44_100.0, 48_000.0, 96_000.0, 192_000.0] {
            let r = Reverb::new(rate);
            assert!(r.layout_len() <= DESCRIPTOR.memory.len(rate), "{rate}");
        }
    }

    #[test]
    fn the_tail_decays_at_the_set_rt60() {
        for decay in [500.0, 2000.0] {
            let (mut r, mut memory) = reverb(&[(param::DECAY, decay), (param::DAMPING, 20_000.0)]);
            let io = impulse_response(&mut r, &mut memory, decay / 1000.0 * 1.5);
            let t = rt60(&io);
            let expected = f64::from(decay) / 1000.0;
            assert!((t - expected).abs() < expected * 0.1, "{decay} ms: {t} s");
        }
    }

    #[test]
    fn damping_shortens_the_high_end() {
        // Energy above half the band late in the tail, with and without
        // damping, relative to the whole tail.
        let late_highs = |damping: f32| {
            let (mut r, mut memory) = reverb(&[(param::DAMPING, damping)]);
            let io = impulse_response(&mut r, &mut memory, 1.0);
            // A first difference is a crude highpass.
            let tail = &io[io.len() / 2..];
            let highs: f64 = tail
                .windows(3)
                .step_by(2)
                .map(|w| f64::from((w[2] - w[0]).powi(2)))
                .sum();
            let all: f64 = tail.iter().map(|&x| f64::from(x * x)).sum();
            highs / all
        };
        assert!(late_highs(1000.0) < 0.2 * late_highs(20_000.0));
    }

    #[test]
    fn predelay_holds_the_tail_back_and_width_zero_is_mono() {
        let (mut r, mut memory) = reverb(&[(param::PREDELAY, 50.0), (param::WIDTH, 0.0)]);
        let io = impulse_response(&mut r, &mut memory, 0.3);
        let first = io.iter().position(|&x| x.abs() > 1e-6).unwrap() / 2;
        // 50 ms plus the two-sample minimum and the diffusers' shortest
        // path through the network.
        assert!(first >= 2400, "{first}");
        assert!(io.as_chunks::<2>().0.iter().all(|[l, r]| l == r));
    }

    #[test]
    fn the_wet_level_is_near_the_input_level() {
        let (mut r, mut memory) = reverb(&[]);
        // White-ish noise: a linear congruential generator.
        let mut seed = 1u32;
        let mut io: Vec<f32> = (0..2 * RATE as usize * 3)
            .map(|_| {
                seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                (seed >> 8) as f32 / (1 << 24) as f32 - 0.5
            })
            .collect();
        let input_power: f64 = io.iter().map(|&x| f64::from(x * x)).sum();
        for block in io.chunks_mut(128) {
            r.process(block, &mut memory, &context());
        }
        let tail = &io[io.len() / 3..];
        let power: f64 = tail.iter().map(|&x| f64::from(x * x)).sum::<f64>() * 1.5;
        let db = 10.0 * (power / input_power).log10();
        assert!(db.abs() < 6.0, "{db} dB");
    }
}
