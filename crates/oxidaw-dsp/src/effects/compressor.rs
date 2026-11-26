//! Compressor: a feed-forward, stereo-linked design with a soft knee, the
//! gain computed in dB and smoothed with separate attack and release
//! (`docs/dsp/dynamics.md`).

use super::param_descriptor as p;
use crate::effect::{
    db_to_gain, Effect, EffectDescriptor, MemorySpec, ParamDescriptor, ProcessContext, Scale, Unit,
    PARAM_SMOOTHING_MS,
};
use crate::envelope::{gain_to_db, Follower};
use crate::smoothing::OnePoleSmoother;

/// Averaging time of the RMS detector.
pub const RMS_MS: f32 = 10.0;

/// Parameter indices, in descriptor order.
pub mod param {
    /// Level where compression starts, dB.
    pub const THRESHOLD: usize = 0;
    /// Input dB above the threshold per output dB.
    pub const RATIO: usize = 1;
    /// Time to apply gain reduction, ms.
    pub const ATTACK: usize = 2;
    /// Time to let it go, ms.
    pub const RELEASE: usize = 3;
    /// Width of the soft knee around the threshold, dB.
    pub const KNEE: usize = 4;
    /// Gain after compression, dB.
    pub const MAKEUP: usize = 5;
    /// Compressed share of the output (parallel compression), %.
    pub const MIX: usize = 6;
    /// 0 = peak, 1 = RMS.
    pub const DETECTOR: usize = 7;
}

static PARAMS: [ParamDescriptor; 8] = [
    p(
        "threshold",
        "Threshold",
        Unit::Db,
        -60.0,
        0.0,
        -18.0,
        Scale::Linear,
    ),
    p("ratio", "Ratio", Unit::Ratio, 1.0, 20.0, 4.0, Scale::Log),
    p("attack", "Attack", Unit::Ms, 0.1, 100.0, 10.0, Scale::Log),
    p(
        "release",
        "Release",
        Unit::Ms,
        10.0,
        2000.0,
        150.0,
        Scale::Log,
    ),
    p("knee", "Knee", Unit::Db, 0.0, 24.0, 6.0, Scale::Linear),
    p("makeup", "Makeup", Unit::Db, 0.0, 24.0, 0.0, Scale::Linear),
    p(
        "mix",
        "Mix",
        Unit::Percent,
        0.0,
        100.0,
        100.0,
        Scale::Linear,
    ),
    p(
        "detector",
        "Detector",
        Unit::None,
        0.0,
        1.0,
        0.0,
        Scale::Choice(&["Peak", "RMS"]),
    ),
];

static DESCRIPTOR: EffectDescriptor = EffectDescriptor {
    type_id: 3,
    id: "compressor",
    name: "Compressor",
    params: &PARAMS,
    memory: MemorySpec::NONE,
};

/// The static curve: the gain change in dB (≤ 0) for an input level of
/// `level` dB. Below the knee nothing happens; above it the output rises
/// `1/ratio` dB per input dB; inside the `knee`-dB-wide knee a quadratic
/// joins the two (Giannoulis, Massberg and Reiss 2012).
#[must_use]
pub fn static_gain_db(level: f32, threshold: f32, ratio: f32, knee: f32) -> f32 {
    let over = level - threshold;
    let slope = 1.0 / ratio - 1.0;
    if 2.0 * over <= -knee {
        0.0
    } else if 2.0 * over < knee {
        let x = over + knee / 2.0;
        slope * x * x / (2.0 * knee)
    } else {
        slope * over
    }
}

/// The compressor.
#[derive(Debug, Clone, Copy)]
pub struct Compressor {
    sample_rate: f32,
    // The curve's parameters are smoothed per sample: a jump in any of them
    // is a jump in gain, and the attack can be too fast to hide it.
    threshold: OnePoleSmoother,
    ratio: OnePoleSmoother,
    knee: OnePoleSmoother,
    /// Makeup, in dB.
    makeup: OnePoleSmoother,
    /// Wet share, `0..=1`.
    mix: OnePoleSmoother,
    rms_detector: bool,
    /// Mean square of the input, for the RMS detector. Runs in peak mode
    /// too, so switching detectors doesn't start from silence.
    mean_square: Follower,
    /// Gain reduction in dB (≥ 0): rising is the attack, falling the
    /// release.
    reduction: Follower,
}

impl Effect for Compressor {
    const DESCRIPTOR: &'static EffectDescriptor = &DESCRIPTOR;

    fn new(sample_rate: f32) -> Self {
        let smoother = |index: usize| {
            OnePoleSmoother::new(sample_rate, PARAM_SMOOTHING_MS, PARAMS[index].default)
        };
        Self {
            sample_rate,
            threshold: smoother(param::THRESHOLD),
            ratio: smoother(param::RATIO),
            knee: smoother(param::KNEE),
            makeup: smoother(param::MAKEUP),
            mix: OnePoleSmoother::new(
                sample_rate,
                PARAM_SMOOTHING_MS,
                PARAMS[param::MIX].default / 100.0,
            ),
            rms_detector: PARAMS[param::DETECTOR].default != 0.0,
            mean_square: Follower::new(sample_rate, RMS_MS, RMS_MS),
            reduction: Follower::new(
                sample_rate,
                PARAMS[param::ATTACK].default,
                PARAMS[param::RELEASE].default,
            ),
        }
    }

    fn set_param(&mut self, index: usize, value: f32) {
        let Some(descriptor) = PARAMS.get(index) else {
            return;
        };
        let value = descriptor.clamp(value);
        match index {
            param::THRESHOLD => self.threshold.set_target(value),
            param::RATIO => self.ratio.set_target(value),
            param::ATTACK => self.reduction.set_attack(self.sample_rate, value),
            param::RELEASE => self.reduction.set_release(self.sample_rate, value),
            param::KNEE => self.knee.set_target(value),
            param::MAKEUP => self.makeup.set_target(value),
            param::MIX => self.mix.set_target(value / 100.0),
            _ => self.rms_detector = value != 0.0,
        }
    }

    fn settle(&mut self) {
        for smoother in [
            &mut self.threshold,
            &mut self.ratio,
            &mut self.knee,
            &mut self.makeup,
            &mut self.mix,
        ] {
            smoother.snap_to(smoother.target());
        }
    }

    fn process(&mut self, io: &mut [f32], _memory: &mut [f32], _ctx: &ProcessContext) {
        for frame in io.as_chunks_mut::<2>().0 {
            let [left, right] = *frame;
            let mean_square = self.mean_square.next(0.5 * (left * left + right * right));
            let level = if self.rms_detector {
                libm::sqrtf(mean_square)
            } else {
                left.abs().max(right.abs())
            };
            let target = -static_gain_db(
                gain_to_db(level),
                self.threshold.advance(),
                self.ratio.advance(),
                self.knee.advance(),
            );
            let reduction = self.reduction.next(target);
            let gain = db_to_gain(self.makeup.advance() - reduction);
            let mix = self.mix.advance();
            for sample in frame {
                *sample += mix * (*sample * gain - *sample);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::effects::test_util::{context, RATE};

    fn compressor(params: &[(usize, f32)]) -> Compressor {
        let mut c = Compressor::new(RATE);
        for &(index, value) in params {
            c.set_param(index, value);
        }
        c.settle();
        c
    }

    /// Output over input in dB, for a constant input at `level_db`, once
    /// the envelope has settled.
    fn settled_gain_db(c: &mut Compressor, level_db: f32) -> f32 {
        let x = db_to_gain(level_db);
        let mut io = vec![x; 2 * RATE as usize];
        for block in io.chunks_mut(256) {
            c.process(block, &mut [], &context());
        }
        gain_to_db(io[io.len() - 1] / x)
    }

    #[test]
    fn the_static_curve_matches_its_formula() {
        // Hard knee, 4:1 at −20 dB.
        assert_eq!(static_gain_db(-30.0, -20.0, 4.0, 0.0), 0.0);
        assert_eq!(static_gain_db(-20.0, -20.0, 4.0, 0.0), 0.0);
        assert!((static_gain_db(-8.0, -20.0, 4.0, 0.0) + 9.0).abs() < 1e-5);
        // Soft 10 dB knee: untouched below −25 dB, the straight line above
        // −15 dB, a quarter of the full reduction at the threshold.
        assert_eq!(static_gain_db(-25.0, -20.0, 4.0, 10.0), 0.0);
        assert!((static_gain_db(-15.0, -20.0, 4.0, 10.0) + 3.75).abs() < 1e-5);
        assert!((static_gain_db(-20.0, -20.0, 4.0, 10.0) + 0.9375).abs() < 1e-5);
        // Continuous at the knee's edges.
        for edge in [-25.0f32, -15.0] {
            let below = static_gain_db(edge - 1e-4, -20.0, 4.0, 10.0);
            let above = static_gain_db(edge + 1e-4, -20.0, 4.0, 10.0);
            assert!((below - above).abs() < 1e-3, "{edge}");
        }
        // 1:1 never compresses.
        assert_eq!(static_gain_db(0.0, -40.0, 1.0, 6.0), 0.0);
    }

    #[test]
    fn a_steady_level_is_compressed_by_the_static_curve() {
        let params = [
            (param::THRESHOLD, -24.0),
            (param::RATIO, 3.0),
            (param::KNEE, 6.0),
        ];
        for level in [-40.0, -26.0, -24.0, -12.0, -3.0] {
            let expected = static_gain_db(level, -24.0, 3.0, 6.0);
            let got = settled_gain_db(&mut compressor(&params), level);
            assert!(
                (got - expected).abs() < 0.05,
                "{level} dB: {got} vs {expected}"
            );
        }
    }

    #[test]
    fn makeup_and_mix() {
        let got = settled_gain_db(
            &mut compressor(&[(param::THRESHOLD, -20.0), (param::MAKEUP, 6.0)]),
            -40.0,
        );
        assert!((got - 6.0).abs() < 0.01, "makeup: {got}");
        let got = settled_gain_db(
            &mut compressor(&[(param::THRESHOLD, -60.0), (param::MIX, 0.0)]),
            -6.0,
        );
        assert!(got.abs() < 1e-4, "dry: {got}");
    }

    #[test]
    fn the_rms_detector_reads_a_sine_3_db_below_its_peak() {
        let params = [
            (param::THRESHOLD, -30.0),
            (param::RATIO, 20.0),
            (param::KNEE, 0.0),
            (param::DETECTOR, 1.0),
        ];
        let db = crate::effects::test_util::measure_db(&mut compressor(&params), 1000.0);
        // The test sine peaks at 0.25 (−12 dB), so its RMS is 3 dB lower;
        // at 20:1 the output keeps 1/20 of the excess over −30 dB.
        let rms = f64::from(gain_to_db(0.25 / core::f32::consts::SQRT_2));
        let expected = -(rms + 30.0) * 0.95;
        assert!((db - expected).abs() < 0.1, "{db} vs {expected}");
    }

    #[test]
    fn the_attack_reaches_63_percent_of_the_reduction_in_one_attack_time() {
        let mut c = compressor(&[
            (param::THRESHOLD, -20.0),
            (param::RATIO, 20.0),
            (param::KNEE, 0.0),
            (param::ATTACK, 5.0),
        ]);
        // 20 dB over the threshold: 19 dB of reduction when settled.
        let mut io = vec![1.0f32; 2 * 240];
        c.process(&mut io, &mut [], &context());
        let reduction = -gain_to_db(io[io.len() - 1]);
        let expected = 19.0 * (1.0 - (-1.0f32).exp());
        assert!((reduction - expected).abs() < 0.1, "{reduction}");
    }

    #[test]
    fn verify_threshold_and_ratio_relationships() {
        // Using a hard knee (0.0 dB knee width) to make the threshold boundary exact.
        let threshold_db = -20.0;
        let knee_db = 0.0;

        // 1. Ratio 4:1
        let ratio_4 = 4.0;
        // Below threshold (-30 dB): No compression (0 dB reduction)
        assert_eq!(static_gain_db(-30.0, threshold_db, ratio_4, knee_db), 0.0);
        // At threshold (-20 dB): No compression (0 dB reduction)
        assert_eq!(static_gain_db(-20.0, threshold_db, ratio_4, knee_db), 0.0);
        // Above threshold (-12 dB): Overshoot is 8 dB.
        // Expected output level = threshold + (overshoot / ratio) = -20 + (8 / 4) = -18 dB.
        // Gain reduction = output - input = -18 - (-12) = -6 dB.
        let gr_at_12 = static_gain_db(-12.0, threshold_db, ratio_4, knee_db);
        assert!(
            (gr_at_12 + 6.0).abs() < 1e-5,
            "Expected -6 dB gain reduction, got {gr_at_12}"
        );
        // Above threshold (0 dB): Overshoot is 20 dB.
        // Expected output level = -20 + (20 / 4) = -15 dB.
        // Gain reduction = -15 - 0 = -15 dB.
        let gr_at_0 = static_gain_db(0.0, threshold_db, ratio_4, knee_db);
        assert!(
            (gr_at_0 + 15.0).abs() < 1e-5,
            "Expected -15 dB gain reduction, got {gr_at_0}"
        );

        // 2. Ratio 2:1
        let ratio_2 = 2.0;
        // Above threshold (-10 dB): Overshoot is 10 dB.
        // Expected output level = -20 + (10 / 2) = -15 dB.
        // Gain reduction = -15 - (-10) = -5 dB.
        let gr_at_10 = static_gain_db(-10.0, threshold_db, ratio_2, knee_db);
        assert!(
            (gr_at_10 + 5.0).abs() < 1e-5,
            "Expected -5 dB gain reduction, got {gr_at_10}"
        );
    }
}
