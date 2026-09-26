//! Chorus and flanger: a short delay swept by an LFO, mixed with the dry
//! signal. A long delay with no feedback is a chorus; a 1–3 ms delay with
//! feedback is a flanger (ADR-0011 §1, one type for both).

use super::param_descriptor as p;
use crate::delay_line::DelayLine;
use crate::denormal::flush;
use crate::effect::{
    Effect, EffectDescriptor, MemorySpec, ParamDescriptor, ProcessContext, Scale, Unit,
    PARAM_SMOOTHING_MS,
};
use crate::lfo::Lfo;
use crate::smoothing::OnePoleSmoother;

/// Parameter indices, in descriptor order.
pub mod param {
    /// LFO rate, Hz.
    pub const RATE: usize = 0;
    /// How far the LFO sweeps the delay, ms.
    pub const DEPTH: usize = 1;
    /// Shortest delay (the sweep goes up from it), ms.
    pub const DELAY: usize = 2;
    /// Share of the output fed back, %; negative inverts it.
    pub const FEEDBACK: usize = 3;
    /// LFO phase difference between the channels: 100 % is half a cycle.
    pub const SPREAD: usize = 4;
    /// Wet share of the output, %.
    pub const MIX: usize = 5;
}

static PARAMS: [ParamDescriptor; 6] = [
    p("rate", "Rate", Unit::Hz, 0.05, 10.0, 0.8, Scale::Log),
    p("depth", "Depth", Unit::Ms, 0.0, 10.0, 2.0, Scale::Linear),
    p("delay", "Delay", Unit::Ms, 0.5, 30.0, 7.0, Scale::Log),
    p(
        "feedback",
        "Feedback",
        Unit::Percent,
        -95.0,
        95.0,
        0.0,
        Scale::Linear,
    ),
    p(
        "spread",
        "Spread",
        Unit::Percent,
        0.0,
        100.0,
        50.0,
        Scale::Linear,
    ),
    p("mix", "Mix", Unit::Percent, 0.0, 100.0, 50.0, Scale::Linear),
];

static DESCRIPTOR: EffectDescriptor = EffectDescriptor {
    type_id: 7,
    id: "chorus",
    name: "Chorus / Flanger",
    params: &PARAMS,
    // The longest delay plus the deepest sweep, with room for the
    // interpolation's neighbours.
    memory: MemorySpec {
        lines: 2,
        seconds: 0.045,
    },
};

/// The chorus.
#[derive(Debug, Clone, Copy)]
pub struct Chorus {
    sample_rate: f32,
    lfo: Lfo,
    /// Both in samples, smoothed: a jump would be a jump in the read
    /// point.
    depth: OnePoleSmoother,
    delay: OnePoleSmoother,
    feedback: OnePoleSmoother,
    /// Phase offset of the right channel's LFO, in cycles.
    spread: OnePoleSmoother,
    mix: OnePoleSmoother,
    lines: [DelayLine; 2],
}

impl Effect for Chorus {
    const DESCRIPTOR: &'static EffectDescriptor = &DESCRIPTOR;

    fn new(sample_rate: f32) -> Self {
        let smoother = || OnePoleSmoother::new(sample_rate, PARAM_SMOOTHING_MS, 0.0);
        let mut chorus = Self {
            sample_rate,
            lfo: Lfo::new(sample_rate, PARAMS[param::RATE].default),
            depth: smoother(),
            delay: smoother(),
            feedback: smoother(),
            spread: smoother(),
            mix: smoother(),
            lines: [DelayLine::default(); 2],
        };
        for (index, descriptor) in PARAMS.iter().enumerate() {
            chorus.set_param(index, descriptor.default);
        }
        chorus.settle();
        chorus
    }

    fn set_param(&mut self, index: usize, value: f32) {
        let Some(descriptor) = PARAMS.get(index) else {
            return;
        };
        let value = descriptor.clamp(value);
        // `× rate / 1000` rather than `× 0.001 × rate`: 0.001 isn't exact in
        // an `f32`, and a whole number of samples should stay whole.
        let samples = value * self.sample_rate / 1000.0;
        match index {
            param::RATE => self.lfo.set_rate(self.sample_rate, value),
            param::DEPTH => self.depth.set_target(samples),
            param::DELAY => self.delay.set_target(samples),
            param::FEEDBACK => self.feedback.set_target(value / 100.0),
            param::SPREAD => self.spread.set_target(value / 200.0),
            _ => self.mix.set_target(value / 100.0),
        }
    }

    fn settle(&mut self) {
        for smoother in [
            &mut self.depth,
            &mut self.delay,
            &mut self.feedback,
            &mut self.spread,
            &mut self.mix,
        ] {
            smoother.snap_to(smoother.target());
        }
    }

    fn process(&mut self, io: &mut [f32], memory: &mut [f32], _ctx: &ProcessContext) {
        let len = memory.len() / 2;
        if len < 4 {
            return;
        }
        let (left, right) = memory.split_at_mut(len);
        for frame in io.as_chunks_mut::<2>().0 {
            let depth = self.depth.advance();
            let delay = self.delay.advance();
            let feedback = self.feedback.advance();
            let spread = self.spread.advance();
            let mix = self.mix.advance();
            // The sweep goes from `delay` up to `delay + depth`, so the
            // delay never drops below what was asked for.
            let sweep = |lfo: f32| delay + depth * 0.5 * (1.0 + lfo);
            let delays = [sweep(self.lfo.sine(0.0)), sweep(self.lfo.sine(spread))];
            self.lfo.advance();
            let [in_l, in_r] = *frame;
            let wet = [
                self.lines[0].read(left, delays[0]),
                self.lines[1].read(right, delays[1]),
            ];
            self.lines[0].push(left, flush(in_l + feedback * wet[0]));
            self.lines[1].push(right, flush(in_r + feedback * wet[1]));
            frame[0] = in_l + mix * (wet[0] - in_l);
            frame[1] = in_r + mix * (wet[1] - in_r);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::effects::test_util::{context, RATE};

    fn chorus(params: &[(usize, f32)]) -> (Chorus, Vec<f32>) {
        let mut c = Chorus::new(RATE);
        for &(index, value) in [(param::MIX, 100.0)].iter().chain(params) {
            c.set_param(index, value);
        }
        c.settle();
        (c, vec![0.0; DESCRIPTOR.memory.len(RATE)])
    }

    fn left_impulse_response(c: &mut Chorus, memory: &mut [f32], frames: usize) -> Vec<f32> {
        let mut io = vec![0.0f32; 2 * frames];
        io[0] = 1.0;
        io[1] = 1.0;
        c.process(&mut io, memory, &context());
        io.iter().step_by(2).copied().collect()
    }

    #[test]
    fn without_depth_it_is_a_fixed_delay_with_feedback() {
        let (mut c, mut memory) = chorus(&[
            (param::DEPTH, 0.0),
            (param::DELAY, 5.0),
            (param::FEEDBACK, -50.0),
        ]);
        let out = left_impulse_response(&mut c, &mut memory, 1000);
        assert_eq!(out[240], 1.0);
        assert_eq!(out[480], -0.5);
        assert_eq!(out[720], 0.25);
        let rest: f32 = out.iter().map(|x| x.abs()).sum();
        assert!((rest - 1.875).abs() < 1e-6, "{rest}");
    }

    #[test]
    fn the_lfo_sweeps_the_delay_between_delay_and_delay_plus_depth() {
        // 1 Hz, 5..9 ms. Impulses every 100 ms: each echo lands at the
        // delay the LFO gave when it was read.
        let (mut c, mut memory) =
            chorus(&[(param::RATE, 1.0), (param::DELAY, 5.0), (param::DEPTH, 4.0)]);
        let frames = 48_000;
        let mut io = vec![0.0f32; 2 * frames];
        for k in 0..10 {
            io[2 * 4800 * k] = 1.0;
        }
        c.process(&mut io, &mut memory, &context());
        for k in 0..10 {
            let start = 4800 * k;
            let window = &io[2 * start..2 * (start + 600)];
            let peak = (0..600)
                .max_by(|&a, &b| window[2 * a].abs().total_cmp(&window[2 * b].abs()))
                .unwrap();
            // The delay read at the echo's arrival: 5 + 2·(1 + sin) ms.
            let t = (start + peak) as f32 / RATE;
            let expected = 0.005 + 0.002 * (1.0 + (core::f32::consts::TAU * t).sin());
            let got = peak as f32 / RATE;
            assert!(
                (got - expected).abs() < 2.0 / RATE,
                "impulse {k}: {got} vs {expected}"
            );
        }
    }

    #[test]
    fn spread_offsets_the_right_channel() {
        let (mut c, mut memory) = chorus(&[
            (param::RATE, 1.0),
            (param::DELAY, 5.0),
            (param::DEPTH, 4.0),
            (param::SPREAD, 100.0),
        ]);
        // A quarter second in, the left LFO is at its top and the right,
        // half a cycle behind, at its bottom: 9 ms against 5 ms.
        let mut io = vec![0.0f32; 2 * 13_000];
        io[2 * 12_000] = 1.0;
        io[2 * 12_000 + 1] = 1.0;
        c.process(&mut io, &mut memory, &context());
        let peak = |ch: usize| {
            (12_000..13_000)
                .max_by(|&a, &b| io[2 * a + ch].abs().total_cmp(&io[2 * b + ch].abs()))
                .unwrap()
                - 12_000
        };
        assert!((peak(0) as i32 - 432).abs() <= 2, "left {}", peak(0));
        assert!((peak(1) as i32 - 240).abs() <= 2, "right {}", peak(1));
    }
}
