//! Four-band parametric EQ. Each band chooses its shape (bell, shelf or
//! cut) and has its own frequency, gain and Q: 16 parameters, the most an
//! effect can have.

use super::Band;
use crate::biquad::FilterKind;
use crate::effect::{
    Effect, EffectDescriptor, MemorySpec, ParamDescriptor, ProcessContext, Scale, Unit,
    CONTROL_INTERVAL,
};

/// Band shapes, in choice-index order. "Off" is first so a zeroed value
/// means "no filter".
pub const SHAPES: &[&str] = &[
    "Off",
    "Bell",
    "Low shelf",
    "High shelf",
    "Low cut",
    "High cut",
];

fn shape(index: f32) -> Option<FilterKind> {
    match index as u32 {
        1 => Some(FilterKind::Peak),
        2 => Some(FilterKind::LowShelf),
        3 => Some(FilterKind::HighShelf),
        4 => Some(FilterKind::HighPass),
        5 => Some(FilterKind::LowPass),
        _ => None,
    }
}

/// Bands.
pub const BANDS: usize = 4;
/// Parameters per band: shape, frequency, gain, Q (in that order).
pub const PARAMS_PER_BAND: usize = 4;

const fn band(
    shape_id: &'static str,
    freq_id: &'static str,
    gain_id: &'static str,
    q_id: &'static str,
    names: [&'static str; 4],
    default_shape: f32,
    default_freq: f32,
) -> [ParamDescriptor; PARAMS_PER_BAND] {
    [
        ParamDescriptor {
            id: shape_id,
            name: names[0],
            unit: Unit::None,
            min: 0.0,
            max: (SHAPES.len() - 1) as f32,
            default: default_shape,
            scale: Scale::Choice(SHAPES),
        },
        ParamDescriptor {
            id: freq_id,
            name: names[1],
            unit: Unit::Hz,
            min: 20.0,
            max: 20_000.0,
            default: default_freq,
            scale: Scale::Log,
        },
        ParamDescriptor {
            id: gain_id,
            name: names[2],
            unit: Unit::Db,
            min: -24.0,
            max: 24.0,
            default: 0.0,
            scale: Scale::Linear,
        },
        ParamDescriptor {
            id: q_id,
            name: names[3],
            unit: Unit::None,
            min: 0.1,
            max: 18.0,
            default: core::f32::consts::FRAC_1_SQRT_2,
            scale: Scale::Log,
        },
    ]
}

const B1: [ParamDescriptor; 4] = band(
    "band1_shape",
    "band1_freq",
    "band1_gain",
    "band1_q",
    ["1 Shape", "1 Freq", "1 Gain", "1 Q"],
    2.0,
    80.0,
);
const B2: [ParamDescriptor; 4] = band(
    "band2_shape",
    "band2_freq",
    "band2_gain",
    "band2_q",
    ["2 Shape", "2 Freq", "2 Gain", "2 Q"],
    1.0,
    400.0,
);
const B3: [ParamDescriptor; 4] = band(
    "band3_shape",
    "band3_freq",
    "band3_gain",
    "band3_q",
    ["3 Shape", "3 Freq", "3 Gain", "3 Q"],
    1.0,
    2500.0,
);
const B4: [ParamDescriptor; 4] = band(
    "band4_shape",
    "band4_freq",
    "band4_gain",
    "band4_q",
    ["4 Shape", "4 Freq", "4 Gain", "4 Q"],
    3.0,
    10_000.0,
);

static PARAMS: [ParamDescriptor; BANDS * PARAMS_PER_BAND] = [
    B1[0], B1[1], B1[2], B1[3], B2[0], B2[1], B2[2], B2[3], B3[0], B3[1], B3[2], B3[3], B4[0],
    B4[1], B4[2], B4[3],
];

static DESCRIPTOR: EffectDescriptor = EffectDescriptor {
    type_id: 2,
    id: "parametric_eq",
    name: "Parametric EQ",
    params: &PARAMS,
    memory: MemorySpec::NONE,
};

/// The parametric EQ.
#[derive(Debug, Clone, Copy)]
pub struct ParametricEq {
    sample_rate: f32,
    bands: [Band; BANDS],
    countdown: usize,
}

impl Effect for ParametricEq {
    const DESCRIPTOR: &'static EffectDescriptor = &DESCRIPTOR;

    fn new(sample_rate: f32) -> Self {
        Self {
            sample_rate,
            // `from_fn` calls the closure with each index 0..BANDS.
            bands: core::array::from_fn(|i| {
                let p = &PARAMS[i * PARAMS_PER_BAND..];
                Band::new(
                    sample_rate,
                    shape(p[0].default),
                    p[1].default,
                    p[2].default,
                    p[3].default,
                )
            }),
            countdown: 0,
        }
    }

    fn set_param(&mut self, index: usize, value: f32) {
        let (Some(descriptor), Some(band)) = (
            PARAMS.get(index),
            self.bands.get_mut(index / PARAMS_PER_BAND),
        ) else {
            return;
        };
        let value = descriptor.clamp(value);
        match index % PARAMS_PER_BAND {
            0 => band.set_kind(shape(value)),
            1 => band.freq.set(value),
            2 => band.gain.set(value),
            _ => band.q.set(value),
        }
        band.dirty = true;
    }

    fn settle(&mut self) {
        for band in &mut self.bands {
            band.settle();
        }
    }

    fn process(&mut self, io: &mut [f32], _memory: &mut [f32], _ctx: &ProcessContext) {
        for frame in io.as_chunks_mut::<2>().0 {
            if self.countdown == 0 {
                for band in &mut self.bands {
                    band.update(self.sample_rate);
                }
                self.countdown = CONTROL_INTERVAL;
            }
            self.countdown -= 1;
            for (channel, sample) in frame.iter_mut().enumerate() {
                let mut x = *sample;
                for band in &mut self.bands {
                    x = band.process(channel, x);
                }
                *sample = x;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::effects::test_util::{measure_db, RATE};

    fn index(band: usize, field: usize) -> usize {
        band * PARAMS_PER_BAND + field
    }

    fn eq(params: &[(usize, f32)]) -> ParametricEq {
        let mut eq = ParametricEq::new(RATE);
        for &(index, value) in params {
            eq.set_param(index, value);
        }
        eq.settle();
        eq
    }

    #[test]
    fn flat_by_default() {
        for freq in [40.0, 400.0, 2500.0, 15_000.0] {
            let db = measure_db(&mut eq(&[]), freq);
            assert!(db.abs() < 0.01, "{freq} Hz: {db} dB");
        }
    }

    #[test]
    fn a_bell_band_matches_its_design() {
        let mut e = eq(&[
            (index(1, 1), 1000.0),
            (index(1, 2), 10.0),
            (index(1, 3), 4.0),
        ]);
        assert!((measure_db(&mut e, 1000.0) - 10.0).abs() < 0.1);
        let mut e = eq(&[
            (index(1, 1), 1000.0),
            (index(1, 2), 10.0),
            (index(1, 3), 4.0),
        ]);
        assert!(
            measure_db(&mut e, 250.0).abs() < 0.5,
            "narrow bell stays narrow"
        );
    }

    #[test]
    fn cuts_ignore_gain_and_off_bands_pass_through() {
        let mut e = eq(&[
            (index(0, 0), 4.0),
            (index(0, 1), 200.0),
            (index(0, 2), 12.0),
        ]);
        assert!(measure_db(&mut e, 50.0) < -20.0, "low cut");
        let mut e = eq(&[(index(2, 0), 0.0), (index(2, 2), 24.0)]);
        assert!(
            measure_db(&mut e, 2500.0).abs() < 0.01,
            "off band ignored its gain"
        );
    }

    #[test]
    fn choice_values_are_rounded() {
        let mut e = eq(&[(index(0, 0), 4.4), (index(0, 1), 200.0)]);
        assert!(measure_db(&mut e, 50.0) < -20.0, "4.4 rounds to low cut");
    }
}
