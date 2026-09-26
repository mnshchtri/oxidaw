//! The built-in effects (ADR-0011 §1) and the catalog of their
//! descriptors.
//!
//! Adding an effect: write the module, give it an unused `type_id`, add it
//! to [`CATALOG`] and to the engine's `EffectKind` enum, then run
//! `UPDATE_CATALOG=1 cargo test -p oxidaw-dsp --test catalog` to
//! regenerate `crates/oxidaw-project/effect-catalog.json`.

pub mod chorus;
pub mod compressor;
pub mod delay;
pub mod distortion;
pub mod eq3;
pub mod gate;
pub mod limiter;
pub mod parametric_eq;
pub mod reverb;

use crate::biquad::{Coefficients, FilterKind, StereoBiquad};
use crate::effect::{ControlParam, Effect, EffectDescriptor, ParamDescriptor, Scale, Unit};

pub use chorus::Chorus;
pub use compressor::Compressor;
pub use delay::Delay;
pub use distortion::Distortion;
pub use eq3::Eq3;
pub use gate::Gate;
pub use limiter::Limiter;
pub use parametric_eq::ParametricEq;
pub use reverb::Reverb;

/// Every effect type, in the order the UI lists them.
pub const CATALOG: &[&EffectDescriptor] = &[
    Eq3::DESCRIPTOR,
    ParametricEq::DESCRIPTOR,
    Compressor::DESCRIPTOR,
    Limiter::DESCRIPTOR,
    Gate::DESCRIPTOR,
    Delay::DESCRIPTOR,
    Chorus::DESCRIPTOR,
    Reverb::DESCRIPTOR,
    Distortion::DESCRIPTOR,
];

/// The descriptor with `type_id`, if any.
#[must_use]
pub fn descriptor(type_id: u32) -> Option<&'static EffectDescriptor> {
    CATALOG.iter().copied().find(|d| d.type_id == type_id)
}

/// A parameter descriptor in one line, for the effects whose tables
/// would otherwise be mostly field names.
const fn param_descriptor(
    id: &'static str,
    name: &'static str,
    unit: Unit,
    min: f32,
    max: f32,
    default: f32,
    scale: Scale,
) -> ParamDescriptor {
    ParamDescriptor {
        id,
        name,
        unit,
        min,
        max,
        default,
        scale,
    }
}

/// One EQ band: a stereo biquad whose frequency, gain and Q are smoothed at
/// the control rate. Shared by both EQs.
#[derive(Debug, Clone, Copy)]
struct Band {
    filter: StereoBiquad,
    /// `None` = band switched off (passes through untouched).
    kind: Option<FilterKind>,
    freq: ControlParam,
    gain: ControlParam,
    q: ControlParam,
    /// Set when a parameter changes; cleared once the smoothed values have
    /// settled and the last design used them.
    dirty: bool,
}

impl Band {
    fn new(sample_rate: f32, kind: Option<FilterKind>, freq: f32, gain: f32, q: f32) -> Self {
        let mut band = Self {
            filter: StereoBiquad::default(),
            kind,
            freq: ControlParam::new(sample_rate, freq, true),
            gain: ControlParam::new(sample_rate, gain, false),
            q: ControlParam::new(sample_rate, q, true),
            dirty: true,
        };
        band.update(sample_rate);
        band
    }

    fn set_kind(&mut self, kind: Option<FilterKind>) {
        if kind != self.kind {
            // A band coming back on starts from silence rather than from
            // whatever it held when it was switched off.
            if self.kind.is_none() {
                self.filter.reset();
            }
            self.kind = kind;
            self.dirty = true;
        }
    }

    fn settle(&mut self) {
        self.freq.settle();
        self.gain.settle();
        self.q.settle();
        self.dirty = true;
    }

    /// One control step: advance the smoothers and, if anything moved,
    /// redesign the filter.
    fn update(&mut self, sample_rate: f32) {
        let freq = self.freq.advance();
        let gain = self.gain.advance();
        let q = self.q.advance();
        if !self.dirty {
            return;
        }
        let coefficients = match self.kind {
            Some(kind) => Coefficients::design(kind, sample_rate, freq, q, gain),
            None => Coefficients::IDENTITY,
        };
        self.filter.set_coefficients(coefficients);
        self.dirty = !(self.freq.is_settled() && self.gain.is_settled() && self.q.is_settled());
    }

    #[inline]
    fn process(&mut self, channel: usize, x: f32) -> f32 {
        if self.kind.is_some() {
            self.filter.process(channel, x)
        } else {
            x
        }
    }
}

#[cfg(test)]
pub(crate) mod test_util {
    //! Shared by the effects' tests: measure steady-state gain at a
    //! frequency by running a sine through an effect.

    use crate::effect::{Effect, ProcessContext};

    pub const RATE: f32 = 48_000.0;

    pub fn context() -> ProcessContext {
        ProcessContext {
            sample_rate: RATE,
            seconds_per_beat: 0.5,
        }
    }

    /// Gain in dB of `effect` for a sine at `freq`: the RMS ratio of the
    /// left channel over the last half second of 1.5 s.
    pub fn measure_db<E: Effect>(effect: &mut E, freq: f32) -> f64 {
        measure_db_with(effect, &mut [], freq)
    }

    /// [`measure_db`] for an effect that needs `memory`.
    pub fn measure_db_with<E: Effect>(effect: &mut E, memory: &mut [f32], freq: f32) -> f64 {
        let frames = RATE as usize * 3 / 2;
        let mut io = vec![0.0f32; frames * 2];
        for (n, frame) in io.as_chunks_mut::<2>().0.iter_mut().enumerate() {
            let x = (2.0 * core::f64::consts::PI * f64::from(freq) * n as f64 / f64::from(RATE))
                .sin() as f32
                * 0.25;
            frame[0] = x;
            frame[1] = x;
        }
        let input = io.clone();
        for block in io.chunks_mut(256) {
            effect.process(block, memory, &context());
        }
        let power = |samples: &[f32]| -> f64 {
            samples[RATE as usize * 2..]
                .iter()
                .step_by(2)
                .map(|&s| f64::from(s) * f64::from(s))
                .sum()
        };
        10.0 * (power(&io) / power(&input)).log10()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn type_ids_and_ids_are_unique_and_params_fit_the_table() {
        for (i, a) in CATALOG.iter().enumerate() {
            assert!(a.params.len() <= crate::effect::MAX_PARAMS, "{}", a.id);
            assert!(a.type_id != 0, "type id 0 means an empty table slot");
            for b in &CATALOG[i + 1..] {
                assert_ne!(a.type_id, b.type_id);
                assert_ne!(a.id, b.id);
            }
            for (j, p) in a.params.iter().enumerate() {
                assert!(
                    p.min <= p.default && p.default <= p.max,
                    "{}.{}",
                    a.id,
                    p.id
                );
                assert!(a.params[j + 1..].iter().all(|q| q.id != p.id));
            }
        }
        assert_eq!(descriptor(2).map(|d| d.id), Some("parametric_eq"));
        assert!(descriptor(0).is_none());
    }
}
