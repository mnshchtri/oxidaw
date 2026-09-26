//! Three-band EQ: a low shelf, a bell and a high shelf, then an output
//! gain. The quick tone control; `parametric_eq` is the precise one.

use super::Band;
use crate::biquad::FilterKind;
use crate::effect::{
    db_to_gain, Effect, EffectDescriptor, MemorySpec, ParamDescriptor, ProcessContext, Scale, Unit,
    CONTROL_INTERVAL, PARAM_SMOOTHING_MS,
};
use crate::smoothing::OnePoleSmoother;

/// Shelves use a fixed Butterworth Q: the gentlest slope with no bump.
const SHELF_Q: f32 = core::f32::consts::FRAC_1_SQRT_2;

const fn gain(id: &'static str, name: &'static str) -> ParamDescriptor {
    ParamDescriptor {
        id,
        name,
        unit: Unit::Db,
        min: -24.0,
        max: 24.0,
        default: 0.0,
        scale: Scale::Linear,
    }
}

const fn freq(
    id: &'static str,
    name: &'static str,
    min: f32,
    max: f32,
    default: f32,
) -> ParamDescriptor {
    ParamDescriptor {
        id,
        name,
        unit: Unit::Hz,
        min,
        max,
        default,
        scale: Scale::Log,
    }
}

/// Parameter indices, in descriptor order.
pub mod param {
    /// Low shelf gain, dB.
    pub const LOW_GAIN: usize = 0;
    /// Low shelf corner, Hz.
    pub const LOW_FREQ: usize = 1;
    /// Bell gain, dB.
    pub const MID_GAIN: usize = 2;
    /// Bell centre, Hz.
    pub const MID_FREQ: usize = 3;
    /// Bell Q.
    pub const MID_Q: usize = 4;
    /// High shelf gain, dB.
    pub const HIGH_GAIN: usize = 5;
    /// High shelf corner, Hz.
    pub const HIGH_FREQ: usize = 6;
    /// Output gain, dB.
    pub const OUTPUT: usize = 7;
}

static PARAMS: [ParamDescriptor; 8] = [
    gain("low_gain", "Low"),
    freq("low_freq", "Low freq", 20.0, 1000.0, 120.0),
    gain("mid_gain", "Mid"),
    freq("mid_freq", "Mid freq", 100.0, 10_000.0, 1000.0),
    ParamDescriptor {
        id: "mid_q",
        name: "Mid Q",
        unit: Unit::None,
        min: 0.1,
        max: 10.0,
        default: 0.7,
        scale: Scale::Log,
    },
    gain("high_gain", "High"),
    freq("high_freq", "High freq", 1000.0, 20_000.0, 8000.0),
    gain("output", "Output"),
];

static DESCRIPTOR: EffectDescriptor = EffectDescriptor {
    type_id: 1,
    id: "eq3",
    name: "3-Band EQ",
    params: &PARAMS,
    memory: MemorySpec::NONE,
};

/// The 3-band EQ.
#[derive(Debug, Clone, Copy)]
pub struct Eq3 {
    sample_rate: f32,
    /// Low shelf, bell, high shelf.
    bands: [Band; 3],
    /// Linear output gain, smoothed per sample (it multiplies the signal
    /// directly, so control-rate steps would be audible).
    output: OnePoleSmoother,
    /// Samples left until the next control step.
    countdown: usize,
}

impl Effect for Eq3 {
    const DESCRIPTOR: &'static EffectDescriptor = &DESCRIPTOR;

    fn new(sample_rate: f32) -> Self {
        let p = &PARAMS;
        Self {
            sample_rate,
            bands: [
                Band::new(
                    sample_rate,
                    Some(FilterKind::LowShelf),
                    p[param::LOW_FREQ].default,
                    p[param::LOW_GAIN].default,
                    SHELF_Q,
                ),
                Band::new(
                    sample_rate,
                    Some(FilterKind::Peak),
                    p[param::MID_FREQ].default,
                    p[param::MID_GAIN].default,
                    p[param::MID_Q].default,
                ),
                Band::new(
                    sample_rate,
                    Some(FilterKind::HighShelf),
                    p[param::HIGH_FREQ].default,
                    p[param::HIGH_GAIN].default,
                    SHELF_Q,
                ),
            ],
            output: OnePoleSmoother::new(
                sample_rate,
                PARAM_SMOOTHING_MS,
                db_to_gain(p[param::OUTPUT].default),
            ),
            countdown: 0,
        }
    }

    fn set_param(&mut self, index: usize, value: f32) {
        let Some(descriptor) = PARAMS.get(index) else {
            return;
        };
        let value = descriptor.clamp(value);
        let [low, mid, high] = &mut self.bands;
        let (band, field) = match index {
            param::LOW_GAIN => (low, Field::Gain),
            param::LOW_FREQ => (low, Field::Freq),
            param::MID_GAIN => (mid, Field::Gain),
            param::MID_FREQ => (mid, Field::Freq),
            param::MID_Q => (mid, Field::Q),
            param::HIGH_GAIN => (high, Field::Gain),
            param::HIGH_FREQ => (high, Field::Freq),
            _ => {
                self.output.set_target(db_to_gain(value));
                return;
            }
        };
        match field {
            Field::Gain => band.gain.set(value),
            Field::Freq => band.freq.set(value),
            Field::Q => band.q.set(value),
        }
        band.dirty = true;
    }

    fn settle(&mut self) {
        for band in &mut self.bands {
            band.settle();
        }
        self.output.snap_to(self.output.target());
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
            let out_gain = self.output.advance();
            for (channel, sample) in frame.iter_mut().enumerate() {
                let mut x = *sample;
                for band in &mut self.bands {
                    x = band.process(channel, x);
                }
                *sample = x * out_gain;
            }
        }
    }
}

enum Field {
    Gain,
    Freq,
    Q,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::effects::test_util::{measure_db, RATE};

    fn eq(params: &[(usize, f32)]) -> Eq3 {
        let mut eq = Eq3::new(RATE);
        for &(index, value) in params {
            eq.set_param(index, value);
        }
        eq.settle();
        eq
    }

    #[test]
    fn flat_by_default() {
        for freq in [50.0, 1000.0, 12_000.0] {
            let db = measure_db(&mut eq(&[]), freq);
            assert!(db.abs() < 0.01, "{freq} Hz: {db} dB");
        }
    }

    #[test]
    fn each_band_boosts_its_own_region() {
        let db = measure_db(&mut eq(&[(param::LOW_GAIN, 12.0)]), 30.0);
        assert!((db - 12.0).abs() < 0.3, "low shelf: {db}");
        let db = measure_db(&mut eq(&[(param::MID_GAIN, -6.0)]), 1000.0);
        assert!((db + 6.0).abs() < 0.05, "bell: {db}");
        let db = measure_db(
            &mut eq(&[(param::HIGH_GAIN, 9.0), (param::HIGH_FREQ, 4000.0)]),
            18_000.0,
        );
        assert!((db - 9.0).abs() < 0.5, "high shelf: {db}");
        let db = measure_db(&mut eq(&[(param::OUTPUT, -12.0)]), 1000.0);
        assert!((db + 12.0).abs() < 0.01, "output: {db}");
    }

    #[test]
    fn out_of_range_and_unknown_params_are_harmless() {
        let mut e = eq(&[
            (param::MID_FREQ, f32::NAN),
            (param::LOW_GAIN, 1e9),
            (99, 1.0),
        ]);
        let db = measure_db(&mut e, 30.0);
        assert!((db - 24.0).abs() < 0.5, "clamped to +24 dB: {db}");
    }

    #[test]
    fn a_step_change_is_smoothed() {
        let mut e = eq(&[]);
        let mut io = vec![0.5f32; 64];
        e.process(&mut io, &mut [], &crate::effects::test_util::context());
        e.set_param(param::OUTPUT, -24.0);
        let mut io = vec![0.5f32; 2 * 480];
        e.process(&mut io, &mut [], &crate::effects::test_util::context());
        // No jump: the first frame is still close to the old level.
        assert!(io[0] > 0.45, "first sample {}", io[0]);
        assert!(io[io.len() - 1] < 0.1, "last sample {}", io[io.len() - 1]);
    }
}
