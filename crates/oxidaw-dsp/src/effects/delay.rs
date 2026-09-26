//! Delay: a stereo or ping-pong echo with feedback, a low and high cut on
//! the echoes, and an optional tempo-synced time (ADR-0011 §5).

use super::{param_descriptor as p, Band};
use crate::biquad::FilterKind;
use crate::delay_line::DelayLine;
use crate::denormal::flush;
use crate::effect::{
    Effect, EffectDescriptor, MemorySpec, ParamDescriptor, ProcessContext, Scale, Unit,
    CONTROL_INTERVAL, PARAM_SMOOTHING_MS,
};
use crate::smoothing::OnePoleSmoother;

/// Longest delay, in seconds; synced times are clamped to it.
pub const MAX_SECONDS: f64 = 2.0;
/// How long a change of time takes to glide to the new one. The read
/// point slides, so the echoes bend in pitch like a tape delay's instead of
/// clicking.
pub const GLIDE_MS: f32 = 50.0;
/// Q of the cut filters: Butterworth, no resonance.
const CUT_Q: f32 = core::f32::consts::FRAC_1_SQRT_2;

/// Note values for the sync choice, and their length in quarter notes.
pub const SYNC: [(&str, f32); 13] = [
    ("Off", 0.0),
    ("1/32", 0.125),
    ("1/16T", 0.25 * 2.0 / 3.0),
    ("1/16", 0.25),
    ("1/16.", 0.375),
    ("1/8T", 0.5 * 2.0 / 3.0),
    ("1/8", 0.5),
    ("1/8.", 0.75),
    ("1/4T", 2.0 / 3.0),
    ("1/4", 1.0),
    ("1/4.", 1.5),
    ("1/2", 2.0),
    ("1/1", 4.0),
];
const SYNC_LABELS: [&str; 13] = {
    let mut labels = [""; 13];
    let mut i = 0;
    while i < SYNC.len() {
        labels[i] = SYNC[i].0;
        i += 1;
    }
    labels
};

/// Parameter indices, in descriptor order.
pub mod param {
    /// Delay time when not synced, ms.
    pub const TIME: usize = 0;
    /// Index into [`super::SYNC`]; 0 = off.
    pub const SYNC: usize = 1;
    /// Share of each echo fed back, %.
    pub const FEEDBACK: usize = 2;
    /// 0 = stereo, 1 = ping-pong.
    pub const MODE: usize = 3;
    /// Highpass on the echoes, Hz; the minimum is off.
    pub const LOW_CUT: usize = 4;
    /// Lowpass on the echoes, Hz; the maximum is off.
    pub const HIGH_CUT: usize = 5;
    /// Echoes' share of the output, %.
    pub const MIX: usize = 6;
}

static PARAMS: [ParamDescriptor; 7] = [
    p("time", "Time", Unit::Ms, 1.0, 2000.0, 375.0, Scale::Log),
    p(
        "sync",
        "Sync",
        Unit::None,
        0.0,
        (SYNC.len() - 1) as f32,
        0.0,
        Scale::Choice(&SYNC_LABELS),
    ),
    p(
        "feedback",
        "Feedback",
        Unit::Percent,
        0.0,
        95.0,
        35.0,
        Scale::Linear,
    ),
    p(
        "mode",
        "Mode",
        Unit::None,
        0.0,
        1.0,
        0.0,
        Scale::Choice(&["Stereo", "Ping-pong"]),
    ),
    p(
        "low_cut",
        "Low cut",
        Unit::Hz,
        20.0,
        2000.0,
        20.0,
        Scale::Log,
    ),
    p(
        "high_cut",
        "High cut",
        Unit::Hz,
        1000.0,
        20_000.0,
        8000.0,
        Scale::Log,
    ),
    p("mix", "Mix", Unit::Percent, 0.0, 100.0, 30.0, Scale::Linear),
];

static DESCRIPTOR: EffectDescriptor = EffectDescriptor {
    type_id: 6,
    id: "delay",
    name: "Delay",
    params: &PARAMS,
    // Two lines, with 10 ms to spare for the interpolation's neighbours.
    memory: MemorySpec {
        lines: 2,
        seconds: MAX_SECONDS + 0.01,
    },
};

/// The delay.
#[derive(Debug, Clone, Copy)]
pub struct Delay {
    sample_rate: f32,
    time_ms: f32,
    /// Quarter notes when synced, 0 when not.
    sync_beats: f32,
    /// The delay in samples, gliding.
    delay: OnePoleSmoother,
    /// Jump to the delay at the next block, which is the first moment the
    /// tempo is known.
    snap: bool,
    feedback: OnePoleSmoother,
    mix: OnePoleSmoother,
    ping_pong: bool,
    low_cut: Band,
    high_cut: Band,
    lines: [DelayLine; 2],
    countdown: usize,
}

impl Delay {
    fn set_cut(band: &mut Band, kind: FilterKind, value: f32, off_at: f32) {
        band.set_kind((value != off_at).then_some(kind));
        band.freq.set(value);
        band.dirty = true;
    }
}

impl Effect for Delay {
    const DESCRIPTOR: &'static EffectDescriptor = &DESCRIPTOR;

    fn new(sample_rate: f32) -> Self {
        let percent = |index: usize| {
            OnePoleSmoother::new(
                sample_rate,
                PARAM_SMOOTHING_MS,
                PARAMS[index].default / 100.0,
            )
        };
        let mut delay = Self {
            sample_rate,
            time_ms: PARAMS[param::TIME].default,
            sync_beats: 0.0,
            delay: OnePoleSmoother::new(sample_rate, GLIDE_MS, 0.0),
            snap: true,
            feedback: percent(param::FEEDBACK),
            mix: percent(param::MIX),
            ping_pong: false,
            low_cut: Band::new(sample_rate, None, 20.0, 0.0, CUT_Q),
            high_cut: Band::new(sample_rate, None, 20_000.0, 0.0, CUT_Q),
            lines: [DelayLine::default(); 2],
            countdown: 0,
        };
        for (index, descriptor) in PARAMS.iter().enumerate() {
            delay.set_param(index, descriptor.default);
        }
        delay.settle();
        delay
    }

    fn set_param(&mut self, index: usize, value: f32) {
        let Some(descriptor) = PARAMS.get(index) else {
            return;
        };
        let value = descriptor.clamp(value);
        match index {
            param::TIME => self.time_ms = value,
            param::SYNC => self.sync_beats = SYNC[value as usize].1,
            param::FEEDBACK => self.feedback.set_target(value / 100.0),
            param::MODE => self.ping_pong = value != 0.0,
            param::LOW_CUT => Self::set_cut(
                &mut self.low_cut,
                FilterKind::HighPass,
                value,
                descriptor.min,
            ),
            param::HIGH_CUT => Self::set_cut(
                &mut self.high_cut,
                FilterKind::LowPass,
                value,
                descriptor.max,
            ),
            _ => self.mix.set_target(value / 100.0),
        }
    }

    fn settle(&mut self) {
        self.snap = true;
        self.feedback.snap_to(self.feedback.target());
        self.mix.snap_to(self.mix.target());
        self.low_cut.settle();
        self.high_cut.settle();
    }

    fn process(&mut self, io: &mut [f32], memory: &mut [f32], ctx: &ProcessContext) {
        let len = memory.len() / 2;
        if len < 4 {
            return;
        }
        let (left, right) = memory.split_at_mut(len);
        // `× rate / 1000`: 0.001 isn't exact in an `f32`, and a whole
        // number of samples should stay whole (an exact, uninterpolated
        // read).
        let samples = if self.sync_beats > 0.0 {
            self.sync_beats * ctx.seconds_per_beat * self.sample_rate
        } else {
            self.time_ms * self.sample_rate / 1000.0
        };
        let samples = samples.min(MAX_SECONDS as f32 * self.sample_rate);
        self.delay.set_target(samples);
        if self.snap {
            self.delay.snap_to(samples);
            self.snap = false;
        }
        for frame in io.as_chunks_mut::<2>().0 {
            if self.countdown == 0 {
                self.low_cut.update(self.sample_rate);
                self.high_cut.update(self.sample_rate);
                self.countdown = CONTROL_INTERVAL;
            }
            self.countdown -= 1;
            let delay = self.delay.advance();
            let feedback = self.feedback.advance();
            let mix = self.mix.advance();
            let echo = [
                self.lines[0].read(left, delay),
                self.lines[1].read(right, delay),
            ];
            let echo = [0, 1].map(|ch| {
                self.high_cut
                    .process(ch, self.low_cut.process(ch, echo[ch]))
            });
            let [in_l, in_r] = *frame;
            let (push_l, push_r) = if self.ping_pong {
                // The input enters on the left; each echo crosses over.
                (0.5 * (in_l + in_r) + feedback * echo[1], feedback * echo[0])
            } else {
                (in_l + feedback * echo[0], in_r + feedback * echo[1])
            };
            self.lines[0].push(left, flush(push_l));
            self.lines[1].push(right, flush(push_r));
            frame[0] = in_l + mix * (echo[0] - in_l);
            frame[1] = in_r + mix * (echo[1] - in_r);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::effects::test_util::{context, RATE};

    fn delay(params: &[(usize, f32)]) -> (Delay, Vec<f32>) {
        let mut d = Delay::new(RATE);
        // Open filters, echoes only: the impulse response is the echoes.
        for &(index, value) in [(param::HIGH_CUT, 20_000.0), (param::MIX, 100.0)]
            .iter()
            .chain(params)
        {
            d.set_param(index, value);
        }
        d.settle();
        (d, vec![0.0; DESCRIPTOR.memory.len(RATE)])
    }

    /// The left channel's response to a unit impulse on both channels.
    fn impulse(d: &mut Delay, memory: &mut [f32], frames: usize, ctx: &ProcessContext) -> Vec<f32> {
        let mut io = vec![0.0f32; 2 * frames];
        io[0] = 1.0;
        io[1] = 1.0;
        for block in io.chunks_mut(256) {
            d.process(block, memory, ctx);
        }
        io.iter().step_by(2).copied().collect()
    }

    #[test]
    fn echoes_land_at_the_delay_and_repeat_at_the_feedback() {
        let (mut d, mut memory) = delay(&[(param::TIME, 10.0), (param::FEEDBACK, 50.0)]);
        let out = impulse(&mut d, &mut memory, 1900, &context());
        assert_eq!(out[0], 0.0, "no dry signal at 100 % mix");
        assert_eq!(out[480], 1.0);
        assert_eq!(out[960], 0.5);
        assert_eq!(out[1440], 0.25);
        let rest: f32 = out.iter().map(|x| x.abs()).sum();
        assert!((rest - 1.75).abs() < 1e-6, "nothing else: {rest}");
    }

    #[test]
    fn a_synced_time_follows_the_tempo() {
        // 1/8 at 120 BPM is 250 ms; at 150 BPM, 200 ms.
        let (mut d, mut memory) = delay(&[(param::SYNC, 6.0)]);
        let out = impulse(&mut d, &mut memory, 13_000, &context());
        assert_eq!(out[12_000], 1.0);
        let (mut d, mut memory) = delay(&[(param::SYNC, 6.0)]);
        let fast = ProcessContext {
            seconds_per_beat: 0.4,
            ..context()
        };
        let out = impulse(&mut d, &mut memory, 13_000, &fast);
        assert_eq!(out[9600], 1.0);
        // 1/1 at 30 BPM would be 8 s: clamped to 2 s.
        let (mut d, mut memory) = delay(&[(param::SYNC, 12.0)]);
        let slow = ProcessContext {
            seconds_per_beat: 2.0,
            ..context()
        };
        let out = impulse(&mut d, &mut memory, 96_001, &slow);
        assert_eq!(out[96_000], 1.0);
    }

    #[test]
    fn ping_pong_alternates_sides() {
        let (mut d, mut memory) = delay(&[
            (param::TIME, 10.0),
            (param::FEEDBACK, 50.0),
            (param::MODE, 1.0),
        ]);
        let mut io = vec![0.0f32; 2 * 1500];
        io[0] = 1.0;
        io[1] = 1.0;
        d.process(&mut io, &mut memory, &context());
        let (l, r) = (|i: usize| io[2 * i], |i: usize| io[2 * i + 1]);
        assert_eq!((l(480), r(480)), (1.0, 0.0));
        assert_eq!((l(960), r(960)), (0.0, 0.5));
        assert_eq!((l(1440), r(1440)), (0.25, 0.0));
    }

    #[test]
    fn the_cuts_filter_the_echoes() {
        let (mut d, mut memory) = delay(&[(param::HIGH_CUT, 1000.0), (param::FEEDBACK, 0.0)]);
        let db = crate::effects::test_util::measure_db_with(&mut d, &mut memory, 8000.0);
        // Second-order lowpass at 1 kHz: about −36 dB three octaves up.
        assert!(db < -30.0, "{db}");
        let (mut d, mut memory) = delay(&[(param::FEEDBACK, 0.0)]);
        let db = crate::effects::test_util::measure_db_with(&mut d, &mut memory, 1000.0);
        assert!(db.abs() < 0.01, "open: {db}");
    }

    #[test]
    fn a_time_change_glides() {
        let (mut d, mut memory) = delay(&[(param::TIME, 10.0)]);
        impulse(&mut d, &mut memory, 256, &context());
        d.set_param(param::TIME, 20.0);
        let mut io = vec![0.0f32; 2 * 256];
        d.process(&mut io, &mut memory, &context());
        let now = d.delay.current();
        assert!(now > 480.0 && now < 960.0, "{now}");
    }
}
