//! Lookahead brickwall limiter: no output sample exceeds the ceiling
//! (`docs/dsp/dynamics.md`).
//!
//! Over a window of `N` samples (1.5 ms), the gain each sample needs is
//! held at its minimum over the last `N`, released smoothly, then averaged
//! over the last `N`; the audio is delayed `N − 1` samples to meet it.
//! Each averaged gain covers the gain a peak needs by the time that peak
//! comes out of the delay, so the gain ramps down before the peak instead
//! of clipping it. The delay is the effect's latency: 71 samples at
//! 48 kHz, not compensated (ADR-0011 §9).

use super::param_descriptor as p;
use crate::effect::{
    db_to_gain, Effect, EffectDescriptor, MemorySpec, ParamDescriptor, ProcessContext, Scale, Unit,
    PARAM_SMOOTHING_MS,
};
use crate::envelope::pole;
use crate::smoothing::OnePoleSmoother;

/// Lookahead window, in seconds.
pub const LOOKAHEAD_SECONDS: f64 = 0.0015;
/// Arena lines, each `N` long: the two delay lines, the released gains
/// being averaged, and the sliding minimum's queue (values, positions).
const LINES: u32 = 5;

/// Parameter indices, in descriptor order.
pub mod param {
    /// Gain before limiting, dB.
    pub const INPUT: usize = 0;
    /// Highest output level, dB.
    pub const CEILING: usize = 1;
    /// Time to recover after a peak, ms.
    pub const RELEASE: usize = 2;
}

static PARAMS: [ParamDescriptor; 3] = [
    p("input", "Input", Unit::Db, 0.0, 24.0, 0.0, Scale::Linear),
    p(
        "ceiling",
        "Ceiling",
        Unit::Db,
        -24.0,
        0.0,
        -1.0,
        Scale::Linear,
    ),
    p(
        "release",
        "Release",
        Unit::Ms,
        1.0,
        1000.0,
        100.0,
        Scale::Log,
    ),
];

static DESCRIPTOR: EffectDescriptor = EffectDescriptor {
    type_id: 4,
    id: "limiter",
    name: "Limiter",
    params: &PARAMS,
    memory: MemorySpec {
        lines: LINES,
        seconds: LOOKAHEAD_SECONDS,
    },
};

/// The limiter.
#[derive(Debug, Clone, Copy)]
pub struct Limiter {
    sample_rate: f32,
    /// Window length `N`: one arena line.
    window: usize,
    input: OnePoleSmoother,
    ceiling: OnePoleSmoother,
    release: f32,
    /// Next write position in every line.
    write: usize,
    /// The sliding minimum's queue: a ring in the arena, `head` its oldest
    /// entry.
    head: usize,
    len: usize,
    /// The held gain after release.
    released: f32,
    /// Sum of the averaged line. `f64`, and recomputed every `N` samples,
    /// so rounding can't build up.
    sum: f64,
    /// Whether the averaged line has been filled with 1s (the arena
    /// starts zeroed, which would read as full gain reduction).
    primed: bool,
}

impl Limiter {
    /// Latency in samples at `sample_rate`: the audio delay.
    #[must_use]
    pub fn latency(sample_rate: f32) -> usize {
        (DESCRIPTOR.memory.len(sample_rate) / LINES as usize).saturating_sub(1)
    }
}

impl Effect for Limiter {
    const DESCRIPTOR: &'static EffectDescriptor = &DESCRIPTOR;

    fn new(sample_rate: f32) -> Self {
        let smoother = |index: usize| {
            OnePoleSmoother::new(
                sample_rate,
                PARAM_SMOOTHING_MS,
                db_to_gain(PARAMS[index].default),
            )
        };
        Self {
            sample_rate,
            window: DESCRIPTOR.memory.len(sample_rate) / LINES as usize,
            input: smoother(param::INPUT),
            ceiling: smoother(param::CEILING),
            release: pole(sample_rate, PARAMS[param::RELEASE].default),
            write: 0,
            head: 0,
            len: 0,
            released: 1.0,
            sum: 0.0,
            primed: false,
        }
    }

    fn set_param(&mut self, index: usize, value: f32) {
        let Some(descriptor) = PARAMS.get(index) else {
            return;
        };
        let value = descriptor.clamp(value);
        match index {
            param::INPUT => self.input.set_target(db_to_gain(value)),
            param::CEILING => self.ceiling.set_target(db_to_gain(value)),
            _ => self.release = pole(self.sample_rate, value),
        }
    }

    fn settle(&mut self) {
        self.input.snap_to(self.input.target());
        self.ceiling.snap_to(self.ceiling.target());
    }

    fn process(&mut self, io: &mut [f32], memory: &mut [f32], _ctx: &ProcessContext) {
        let n = self.window;
        // Not the memory it asked for: pass the audio through rather than
        // index out of bounds.
        if n == 0 || memory.len() < n * LINES as usize {
            return;
        }
        let (delay_left, rest) = memory.split_at_mut(n);
        let (delay_right, rest) = rest.split_at_mut(n);
        let (averaged, rest) = rest.split_at_mut(n);
        let (queue_values, rest) = rest.split_at_mut(n);
        let queue_positions = &mut rest[..n];
        if !self.primed {
            averaged.fill(1.0);
            self.sum = n as f64;
            self.primed = true;
        }
        for frame in io.as_chunks_mut::<2>().0 {
            let input = self.input.advance();
            let ceiling = self.ceiling.advance();
            let [left, right] = [frame[0] * input, frame[1] * input];
            let peak = left.abs().max(right.abs());
            let needed = if peak > ceiling { ceiling / peak } else { 1.0 };

            // Sliding minimum of `needed` over the last N samples: a queue
            // of increasing values, oldest first. The front leaves once it's
            // N samples old (its position comes round again); entries no
            // smaller than the new one can never be the minimum again.
            if self.len > 0 && queue_positions[self.head] as usize == self.write {
                self.head = (self.head + 1) % n;
                self.len -= 1;
            }
            while self.len > 0 && queue_values[(self.head + self.len - 1) % n] >= needed {
                self.len -= 1;
            }
            let back = (self.head + self.len) % n;
            queue_values[back] = needed;
            // Positions are below N, so exact in an `f32`.
            queue_positions[back] = self.write as f32;
            self.len += 1;
            let held = queue_values[self.head];

            // Down at once, up at the release rate: never above `held`.
            self.released = if held < self.released {
                held
            } else {
                held + self.release * (self.released - held)
            };

            self.sum += f64::from(self.released) - f64::from(averaged[self.write]);
            averaged[self.write] = self.released;
            let gain = (self.sum / n as f64) as f32;

            // Write, then read the oldest: a delay of N − 1.
            delay_left[self.write] = left;
            delay_right[self.write] = right;
            let read = (self.write + 1) % n;
            frame[0] = delay_left[read] * gain;
            frame[1] = delay_right[read] * gain;

            self.write = read;
            if self.write == 0 {
                self.sum = averaged.iter().map(|&g| f64::from(g)).sum();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::effects::test_util::{context, RATE};

    fn limiter(params: &[(usize, f32)]) -> (Limiter, Vec<f32>) {
        let mut l = Limiter::new(RATE);
        for &(index, value) in params {
            l.set_param(index, value);
        }
        l.settle();
        (l, vec![0.0; DESCRIPTOR.memory.len(RATE)])
    }

    fn run(l: &mut Limiter, memory: &mut [f32], io: &mut [f32]) {
        for block in io.chunks_mut(256) {
            l.process(block, memory, &context());
        }
    }

    #[test]
    fn the_latency_is_71_samples_at_48k_and_quiet_audio_is_only_delayed() {
        assert_eq!(Limiter::latency(48_000.0), 71);
        let (mut l, mut memory) = limiter(&[]);
        let input: Vec<f32> = (0..2000).map(|i| ((i * 37) % 101) as f32 / 200.0).collect();
        let mut io = input.clone();
        run(&mut l, &mut memory, &mut io);
        let delay = 2 * 71;
        assert!(io[..delay].iter().all(|&s| s == 0.0));
        assert_eq!(io[delay..], input[..input.len() - delay]);
    }

    #[test]
    fn nothing_exceeds_the_ceiling() {
        let (mut l, mut memory) = limiter(&[(param::CEILING, -3.0), (param::INPUT, 12.0)]);
        let ceiling = db_to_gain(-3.0);
        // A loud sine, then an isolated spike: both must be caught.
        let mut io: Vec<f32> = (0..RATE as usize)
            .flat_map(|i| {
                let x = (2.0 * core::f32::consts::PI * 997.0 * i as f32 / RATE).sin() * 0.9;
                [x, -x * 0.5]
            })
            .collect();
        io.extend(core::iter::repeat_n(0.0, 2 * 4800));
        io.extend([4.0, -4.0]);
        io.extend(core::iter::repeat_n(0.0, 2 * 4800));
        run(&mut l, &mut memory, &mut io);
        let max = io.iter().fold(0.0f32, |m, &s| m.max(s.abs()));
        assert!(max <= ceiling * (1.0 + 1e-6), "{max} over {ceiling}");
        // And it does limit rather than just attenuate: the sine comes out
        // near the ceiling.
        assert!(max > ceiling * 0.95, "{max}");
    }

    #[test]
    fn the_gain_recovers_at_the_release_rate() {
        let (mut l, mut memory) = limiter(&[(param::CEILING, -6.0), (param::RELEASE, 10.0)]);
        // A single full-scale spike needs 6 dB; afterwards a quiet signal.
        let mut io = vec![0.1f32; 2 * 4800];
        io[200] = 1.0;
        io[201] = 1.0;
        run(&mut l, &mut memory, &mut io);
        // The gain applied to output frame `m` averages the released gain
        // over frames `m − 71 ..= m`.
        let gain_at = |m: usize| io[2 * m] / 0.1;
        // The spike's need (0.5) is held until frame 171, then released:
        // `1 − 0.5·e^(−k/480)` at frame 171 + k. Centre the average one
        // release time (480 frames) after that.
        let expected = 1.0 - 0.5 * (-1.0f32).exp();
        let got = gain_at(171 + 480 + 36);
        assert!((got - expected).abs() < 0.005, "{got} vs {expected}");
        assert!((gain_at(4000) - 1.0).abs() < 1e-3);
    }

    #[test]
    fn without_its_memory_it_passes_audio_through() {
        let mut l = Limiter::new(RATE);
        let mut io = vec![2.0f32; 64];
        l.process(&mut io, &mut [], &context());
        assert!(io.iter().all(|&s| s == 2.0));
    }
}
