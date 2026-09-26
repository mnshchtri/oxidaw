//! Noise gate: opens when the stereo-linked peak crosses the threshold,
//! stays open for the hold time once it falls 3 dB below, then closes to
//! the range (`docs/dsp/dynamics.md`).

use super::param_descriptor as p;
use crate::effect::{
    db_to_gain, Effect, EffectDescriptor, MemorySpec, ParamDescriptor, ProcessContext, Scale, Unit,
};
use crate::envelope::Follower;

/// How far below the threshold the level must fall before the gate starts
/// to close, so a level hovering at the threshold doesn't chatter.
pub const HYSTERESIS_DB: f32 = 3.0;
/// Release of the level detector (its attack is instant). Short, since
/// the hold time is what bridges the gaps between a waveform's peaks.
pub const DETECTOR_RELEASE_MS: f32 = 10.0;

/// Parameter indices, in descriptor order.
pub mod param {
    /// Level that opens the gate, dB.
    pub const THRESHOLD: usize = 0;
    /// Gain while closed, dB.
    pub const RANGE: usize = 1;
    /// Time to open, ms.
    pub const ATTACK: usize = 2;
    /// Time the gate stays open after the level drops, ms.
    pub const HOLD: usize = 3;
    /// Time to close, ms.
    pub const RELEASE: usize = 4;
}

static PARAMS: [ParamDescriptor; 5] = [
    p(
        "threshold",
        "Threshold",
        Unit::Db,
        -80.0,
        0.0,
        -40.0,
        Scale::Linear,
    ),
    p("range", "Range", Unit::Db, -80.0, 0.0, -80.0, Scale::Linear),
    p("attack", "Attack", Unit::Ms, 0.05, 50.0, 0.5, Scale::Log),
    p("hold", "Hold", Unit::Ms, 0.0, 500.0, 50.0, Scale::Linear),
    p(
        "release",
        "Release",
        Unit::Ms,
        5.0,
        2000.0,
        100.0,
        Scale::Log,
    ),
];

static DESCRIPTOR: EffectDescriptor = EffectDescriptor {
    type_id: 5,
    id: "gate",
    name: "Gate",
    params: &PARAMS,
    memory: MemorySpec::NONE,
};

/// The gate.
#[derive(Debug, Clone, Copy)]
pub struct Gate {
    sample_rate: f32,
    /// Linear levels that open and close it.
    open_level: f32,
    close_level: f32,
    range_db: f32,
    hold_samples: u32,
    detector: Follower,
    open: bool,
    /// Samples of hold left.
    hold_left: u32,
    /// Gain in dB: rising (opening) is the attack, falling the release.
    /// Smoothed in dB so the release fades evenly down to the range.
    gain_db: Follower,
}

impl Effect for Gate {
    const DESCRIPTOR: &'static EffectDescriptor = &DESCRIPTOR;

    fn new(sample_rate: f32) -> Self {
        let mut gate = Self {
            sample_rate,
            open_level: 0.0,
            close_level: 0.0,
            range_db: 0.0,
            hold_samples: 0,
            detector: Follower::new(sample_rate, 0.0, DETECTOR_RELEASE_MS),
            // A new gate starts open, so the first note isn't cut into.
            open: true,
            hold_left: 0,
            gain_db: Follower::new(
                sample_rate,
                PARAMS[param::ATTACK].default,
                PARAMS[param::RELEASE].default,
            ),
        };
        for (index, descriptor) in PARAMS.iter().enumerate() {
            gate.set_param(index, descriptor.default);
        }
        gate
    }

    fn set_param(&mut self, index: usize, value: f32) {
        let Some(descriptor) = PARAMS.get(index) else {
            return;
        };
        let value = descriptor.clamp(value);
        match index {
            param::THRESHOLD => {
                self.open_level = db_to_gain(value);
                self.close_level = db_to_gain(value - HYSTERESIS_DB);
            }
            param::RANGE => self.range_db = value,
            param::ATTACK => self.gain_db.set_attack(self.sample_rate, value),
            // Whole samples; `as` saturates, and the value is clamped anyway.
            param::HOLD => self.hold_samples = (value * 0.001 * self.sample_rate) as u32,
            _ => self.gain_db.set_release(self.sample_rate, value),
        }
    }

    // Nothing to settle: the gain follower already moves at the attack and
    // release, which is the smoothing.
    fn settle(&mut self) {}

    fn process(&mut self, io: &mut [f32], _memory: &mut [f32], _ctx: &ProcessContext) {
        for frame in io.as_chunks_mut::<2>().0 {
            let level = self.detector.next(frame[0].abs().max(frame[1].abs()));
            if level >= self.open_level {
                self.open = true;
                self.hold_left = self.hold_samples;
            } else if self.open && level < self.close_level {
                if self.hold_left > 0 {
                    self.hold_left -= 1;
                } else {
                    self.open = false;
                }
            }
            let target = if self.open { 0.0 } else { self.range_db };
            let gain_db = self.gain_db.next(target);
            // Fully open is the common case: skip the `powf`.
            if gain_db != 0.0 {
                let gain = db_to_gain(gain_db);
                frame[0] *= gain;
                frame[1] *= gain;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::effects::test_util::{context, RATE};
    use crate::envelope::gain_to_db;

    fn gate(params: &[(usize, f32)]) -> Gate {
        let mut g = Gate::new(RATE);
        for &(index, value) in params {
            g.set_param(index, value);
        }
        g
    }

    /// Runs `frames` frames of a constant `level` and returns the gain of
    /// the last one, in dB.
    fn run(g: &mut Gate, level: f32, frames: usize) -> f32 {
        let mut io = vec![level; 2 * frames];
        for block in io.chunks_mut(256) {
            g.process(block, &mut [], &context());
        }
        gain_to_db(io[io.len() - 1] / level)
    }

    #[test]
    fn passes_above_the_threshold_and_closes_to_the_range_below() {
        let mut g = gate(&[(param::THRESHOLD, -30.0), (param::RANGE, -40.0)]);
        assert_eq!(run(&mut g, db_to_gain(-20.0), 4800), 0.0);
        let closed = run(&mut g, db_to_gain(-50.0), RATE as usize * 2);
        assert!((closed + 40.0).abs() < 0.01, "{closed}");
        // And opens again.
        let open = run(&mut g, db_to_gain(-20.0), 4800);
        assert!(open.abs() < 0.01, "{open}");
    }

    #[test]
    fn hysteresis_keeps_it_open_just_below_the_threshold() {
        let mut g = gate(&[(param::THRESHOLD, -30.0)]);
        run(&mut g, db_to_gain(-20.0), 480);
        // 2 dB under: still within the 3 dB hysteresis.
        assert_eq!(run(&mut g, db_to_gain(-32.0), RATE as usize), 0.0);
        let closed = run(&mut g, db_to_gain(-34.0), RATE as usize * 2);
        assert!(closed < -79.0, "{closed}");
    }

    #[test]
    fn stays_open_for_the_hold_time() {
        let mut g = gate(&[(param::THRESHOLD, -30.0), (param::HOLD, 100.0)]);
        run(&mut g, db_to_gain(-20.0), 480);
        // The detector takes about 15 ms to fall below −33 dB, then 100 ms of
        // hold.
        assert_eq!(run(&mut g, db_to_gain(-60.0), 4800), 0.0);
        let closing = run(&mut g, db_to_gain(-60.0), 4800);
        assert!(closing < -1.0, "{closing}");
    }

    #[test]
    fn the_attack_opens_it_in_about_the_attack_time() {
        let mut g = gate(&[(param::THRESHOLD, -30.0), (param::ATTACK, 10.0)]);
        run(&mut g, db_to_gain(-60.0), RATE as usize * 2);
        // From −80 dB, one time constant later 63 % of the way to 0 dB.
        let opening = run(&mut g, 1.0, 480);
        assert!((opening + 80.0 / 1f32.exp()).abs() < 0.1, "{opening}");
    }
}
