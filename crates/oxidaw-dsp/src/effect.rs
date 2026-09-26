//! The `Effect` trait and the descriptors that describe each effect's
//! parameters (ADR-0011 §1).
//!
//! Descriptors are `const` data: the engine clamps with them, a test turns
//! them into `effect-catalog.json` for `oxidaw-project` and the web app
//! (see `tests/catalog.rs`), and the UI generates its panels from that
//! file. One definition, three consumers.

use crate::smoothing::OnePoleSmoother;

/// Most parameters an effect may have: the effect table stores 16 values
/// per instance (layout v3).
pub const MAX_PARAMS: usize = 16;

/// Smoothing time for every continuous parameter, as elsewhere in the
/// engine (`ARCHITECTURE.md` §1.2).
pub const PARAM_SMOOTHING_MS: f32 = 5.0;

/// Filter coefficients are recomputed from the smoothed parameters every
/// this many samples, not every sample: a trig-heavy design per sample
/// would dominate the cost of an EQ, and 32 samples (0.7 ms at 48 kHz) is
/// far below what a sweep can be heard to step at.
pub const CONTROL_INTERVAL: usize = 32;

/// What a parameter's value measures. Only affects formatting in the UI.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Unit {
    /// Decibels.
    Db,
    /// Hertz.
    Hz,
    /// Milliseconds.
    Ms,
    /// Percent, `0..=100`.
    Percent,
    /// A ratio such as `4:1`.
    Ratio,
    /// A plain number (a Q, a choice index).
    None,
}

impl Unit {
    /// The id used in `effect-catalog.json`.
    #[must_use]
    pub const fn id(self) -> &'static str {
        match self {
            Self::Db => "dB",
            Self::Hz => "Hz",
            Self::Ms => "ms",
            Self::Percent => "%",
            Self::Ratio => "ratio",
            Self::None => "none",
        }
    }
}

/// How the UI maps a control's travel to the value.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scale {
    /// Evenly spaced.
    Linear,
    /// Evenly spaced in `ln(value)`, for frequencies, times and Q. `min`
    /// must be positive.
    Log,
    /// An index into these labels. `min` is 0 and `max` is `len - 1`; the
    /// value is always a whole number.
    Choice(&'static [&'static str]),
}

/// One parameter of an effect.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ParamDescriptor {
    /// Stable id, stored in projects and presets. Never rename one without
    /// a migration (ADR-0011 §4).
    pub id: &'static str,
    /// Label shown in the UI.
    pub name: &'static str,
    /// Unit of the value.
    pub unit: Unit,
    /// Smallest value.
    pub min: f32,
    /// Largest value.
    pub max: f32,
    /// Value of a new instance, and of a parameter missing from a project.
    pub default: f32,
    /// Control mapping.
    pub scale: Scale,
}

impl ParamDescriptor {
    /// `value` made valid for this parameter: clamped to the range, rounded
    /// for a choice, and the default for NaN. What every `set_param` does
    /// first, since values come from another thread.
    #[must_use]
    pub fn clamp(&self, value: f32) -> f32 {
        if value.is_nan() {
            return self.default;
        }
        // `max`/`min` rather than `f32::clamp`: `clamp` asserts `min <= max`
        // and, when the bounds aren't constants, keeps that panic's message
        // and float formatting in the wasm, with the build machine's paths.
        let value = value.max(self.min).min(self.max);
        match self.scale {
            Scale::Choice(_) => libm::roundf(value),
            Scale::Linear | Scale::Log => value,
        }
    }
}

/// How much effect memory (the arena, ADR-0011 option 3) an instance
/// needs: `lines` buffers of `seconds` each, at the engine's sample rate.
/// A formula rather than a function so the main thread, which hands out
/// the memory, can evaluate it from the catalog too.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MemorySpec {
    /// Number of equally long buffers.
    pub lines: u32,
    /// Length of each, in seconds.
    pub seconds: f64,
}

impl MemorySpec {
    /// No effect memory.
    pub const NONE: Self = Self {
        lines: 0,
        seconds: 0.0,
    };

    /// `f32`s needed at `sample_rate`: `lines × ceil(seconds × rate)`.
    /// Computed in `f64` so TypeScript gets the same number.
    #[must_use]
    pub fn len(&self, sample_rate: f32) -> usize {
        let per_line = libm::ceil(self.seconds * f64::from(sample_rate));
        self.lines as usize * per_line as usize
    }
}

/// Everything static about an effect type.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct EffectDescriptor {
    /// Number in the effect table's `type_id` field. Never reuse one.
    pub type_id: u32,
    /// Stable id, stored in projects (`"eq3"`).
    pub id: &'static str,
    /// Name shown in the UI.
    pub name: &'static str,
    /// Parameters, in `set_param` index order. At most [`MAX_PARAMS`].
    pub params: &'static [ParamDescriptor],
    /// Arena memory per instance.
    pub memory: MemorySpec,
}

/// Per-block context for [`Effect::process`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ProcessContext {
    /// The engine's sample rate, in Hz.
    pub sample_rate: f32,
    /// Length of a quarter note at the start of the block, from the
    /// engine's tempo table (for tempo-synced effects).
    pub seconds_per_beat: f32,
}

/// An audio effect. Implementations are plain structs, held by value in
/// the engine's fixed pool: no allocation, no trait objects (ADR-0011
/// option 1).
///
/// Every method must be real-time safe: no allocation, no panics, no
/// unbounded loops.
pub trait Effect: Sized {
    /// This effect's descriptor.
    const DESCRIPTOR: &'static EffectDescriptor;

    /// A new instance at `sample_rate` with every parameter at its default,
    /// already settled (no ramp from zero).
    fn new(sample_rate: f32) -> Self;

    /// Sets parameter `index` to `value`, a plain value in its unit. The
    /// effect clamps it (see [`ParamDescriptor::clamp`]) and smooths it.
    /// An unknown index is ignored.
    fn set_param(&mut self, index: usize, value: f32);

    /// Jumps every smoothed parameter to its target. Called once when the
    /// engine creates an instance with the effect table's values, so the
    /// first block doesn't sweep from the defaults.
    fn settle(&mut self);

    /// Processes `io` in place: interleaved stereo, `io.len() / 2` frames.
    /// `memory` is this instance's arena region, `DESCRIPTOR.memory.len()`
    /// long and zeroed when the instance was created.
    fn process(&mut self, io: &mut [f32], memory: &mut [f32], ctx: &ProcessContext);
}

/// A parameter smoothed at the control rate (once every
/// [`CONTROL_INTERVAL`] samples), optionally in the log domain.
///
/// Frequencies and Q are smoothed in `ln` so a sweep from 100 Hz to 10 kHz
/// spends as long in each octave; a linear ramp would rush through the
/// low octaves, which is where the ear notices.
#[derive(Debug, Clone, Copy)]
pub struct ControlParam {
    smoother: OnePoleSmoother,
    log: bool,
}

impl ControlParam {
    /// A parameter starting at `value`. `log` needs `value > 0`.
    #[must_use]
    pub fn new(sample_rate: f32, value: f32, log: bool) -> Self {
        let control_rate = sample_rate / CONTROL_INTERVAL as f32;
        let encoded = encode(value, log);
        Self {
            smoother: OnePoleSmoother::new(control_rate, PARAM_SMOOTHING_MS, encoded),
            log,
        }
    }

    /// Sets the value to move towards.
    pub fn set(&mut self, value: f32) {
        self.smoother.set_target(encode(value, self.log));
    }

    /// Jumps to the target.
    pub fn settle(&mut self) {
        let target = self.smoother.target();
        self.smoother.snap_to(target);
    }

    /// Advances one control step and returns the value. Within `1e-4` of
    /// the target (in the encoded domain: 0.01 % of a frequency, 0.0001 dB)
    /// it snaps there, because an `f32` exponential approach can stall a
    /// few ulps short and would otherwise never report settled.
    pub fn advance(&mut self) -> f32 {
        let target = self.smoother.target();
        let value = if (self.smoother.current() - target).abs() < 1e-4 {
            self.smoother.snap_to(target);
            target
        } else {
            self.smoother.advance()
        };
        decode(value, self.log)
    }

    /// Whether the value has reached its target, so a caller can skip
    /// redesigning a filter.
    #[must_use]
    pub fn is_settled(&self) -> bool {
        self.smoother.current() == self.smoother.target()
    }
}

fn encode(value: f32, log: bool) -> f32 {
    if log {
        libm::logf(value.max(f32::MIN_POSITIVE))
    } else {
        value
    }
}

fn decode(value: f32, log: bool) -> f32 {
    if log {
        libm::expf(value)
    } else {
        value
    }
}

/// Decibels to linear gain.
#[inline]
#[must_use]
pub fn db_to_gain(db: f32) -> f32 {
    libm::powf(10.0, db / 20.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    const Q: ParamDescriptor = ParamDescriptor {
        id: "q",
        name: "Q",
        unit: Unit::None,
        min: 0.1,
        max: 10.0,
        default: 0.7,
        scale: Scale::Log,
    };

    #[test]
    fn clamp_bounds_rounds_choices_and_defaults_nan() {
        assert_eq!(Q.clamp(20.0), 10.0);
        assert_eq!(Q.clamp(0.0), 0.1);
        assert_eq!(Q.clamp(f32::NAN), 0.7);
        assert_eq!(Q.clamp(f32::INFINITY), 10.0);
        let choice = ParamDescriptor {
            scale: Scale::Choice(&["a", "b", "c"]),
            min: 0.0,
            max: 2.0,
            default: 0.0,
            ..Q
        };
        assert_eq!(choice.clamp(1.4), 1.0);
        assert_eq!(choice.clamp(1.6), 2.0);
    }

    #[test]
    fn memory_spec_rounds_each_line_up() {
        let spec = MemorySpec {
            lines: 2,
            seconds: 0.5,
        };
        assert_eq!(spec.len(48_000.0), 48_000);
        assert_eq!(spec.len(44_100.5), 2 * 22_051);
        assert_eq!(MemorySpec::NONE.len(96_000.0), 0);
    }

    #[test]
    fn log_params_sweep_evenly_per_octave_and_settle() {
        let mut p = ControlParam::new(48_000.0, 100.0, true);
        p.set(400.0);
        // Halfway in the log domain is 200 Hz, one octave, not 250 Hz.
        let mut crossed_at = None;
        for step in 0..1000 {
            let v = p.advance();
            if crossed_at.is_none() && v >= 200.0 {
                crossed_at = Some(step);
            }
        }
        assert!(crossed_at.is_some());
        assert!(p.is_settled());
        p.set(1000.0);
        assert!(!p.is_settled());
        p.settle();
        assert!((p.advance() - 1000.0).abs() < 1e-2);
    }
}
